/**
 * Layer 1 (Path): 3D Centripetal Catmull-Rom (alpha = 0.5, per-key tension, reflected phantom ends),
 * legacy per-axis overshoot-safe Hermite (for A/B comparison with `layers.path = false`),
 * 5-point Gauss-Legendre arc-length table P(s), unit tangent T(s), and smoothed 3D curvature kappa(s).
 */
import { clamp, lerp } from './math.ts';
import type { MutableV3, V3, Waypoint } from './types.ts';

/** 5-point Gauss-Legendre quadrature nodes and weights on [0, 1]. */
const GL5_X = [0.046910077030668, 0.2307653449471585, 0.5, 0.7692346550528415, 0.953089922969332] as const;
const GL5_W = [0.1184634425280945, 0.2393143352496832, 0.2844444444444444, 0.2393143352496832, 0.1184634425280945] as const;

const SUBSTEPS_PER_SEG = 32;

// ------------------------------------------------------------------------------------------------
// Legacy per-axis Hermite (exact mirror of TrailerDirector.ts for A/B `layers.path = false`)
// ------------------------------------------------------------------------------------------------

function hermiteTangent1D(vPrev: number | null, vCurr: number, vNext: number | null): [number, number] {
  let m1 = vCurr;
  if (vPrev !== null) {
    if (vPrev * vCurr <= 0) {
      m1 = 0;
    } else {
      const avg = 0.5 * (vPrev + vCurr);
      const cap = 2.0 * Math.min(Math.abs(vPrev), Math.abs(vCurr));
      m1 = Math.sign(avg) * Math.min(Math.abs(avg), cap);
    }
  }
  let m2 = vCurr;
  if (vNext !== null) {
    if (vCurr * vNext <= 0) {
      m2 = 0;
    } else {
      const avg = 0.5 * (vCurr + vNext);
      const cap = 2.0 * Math.min(Math.abs(vCurr), Math.abs(vNext));
      m2 = Math.sign(avg) * Math.min(Math.abs(avg), cap);
    }
  }
  return [m1, m2];
}

export function evalLegacyHermite1D(
  p0: number | null,
  p1: number,
  p2: number,
  p3: number | null,
  t0: number | null,
  t1: number,
  t2: number,
  t3: number | null,
  u: number,
): number {
  const span = Math.max(1e-3, t2 - t1);
  const vCurr = (p2 - p1) / span;
  const vPrev = p0 !== null && t0 !== null ? (p1 - p0) / Math.max(1e-3, t1 - t0) : null;
  const vNext = p3 !== null && t3 !== null ? (p3 - p2) / Math.max(1e-3, t3 - t2) : null;
  const [m1, m2] = hermiteTangent1D(vPrev, vCurr, vNext);
  const u2 = u * u;
  const u3 = u2 * u;
  return (
    (2 * u3 - 3 * u2 + 1) * p1 +
    (u3 - 2 * u2 + u) * span * m1 +
    (-2 * u3 + 3 * u2) * p2 +
    (u3 - u2) * span * m2
  );
}

// ------------------------------------------------------------------------------------------------
// Centripetal Catmull-Rom (Yuksel et al. 2011; alpha = 0.5, cusp-free, 3D vector-space tangents)
// ------------------------------------------------------------------------------------------------

interface CubicSegment {
  /** Polynomial P(u) = a*u^3 + b*u^2 + c*u + d for u in [0, 1] per axis. */
  ax: number; bx: number; cx: number; dx: number;
  ay: number; by: number; cy: number; dy: number;
  az: number; bz: number; cz: number; dz: number;
}

function reflectPhantom(pEnd: V3, pAdj: V3): V3 {
  return [2 * pEnd[0] - pAdj[0], 2 * pEnd[1] - pAdj[1], 2 * pEnd[2] - pAdj[2]];
}

/**
 * Computes centripetal Catmull-Rom cubic coefficients for segment P1 -> P2 given neighbors P0, P3.
 * Uses chordal-root knot intervals dt_i = ||P_{i+1} - P_i||^0.5 and per-endpoint tension in [0, 1].
 */
function buildCentripetalSegment(p0: V3, p1: V3, p2: V3, p3: V3, tension1: number, tension2: number): CubicSegment {
  const d01 = Math.max(1e-5, Math.hypot(p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]));
  const d12 = Math.max(1e-5, Math.hypot(p2[0] - p1[0], p2[1] - p1[1], p2[2] - p1[2]));
  const d23 = Math.max(1e-5, Math.hypot(p3[0] - p2[0], p3[1] - p2[1], p3[2] - p2[2]));

  const dt0 = Math.sqrt(d01);
  const dt1 = Math.sqrt(d12);
  const dt2 = Math.sqrt(d23);

  const s1 = 1 - clamp(tension1, 0, 1);
  const s2 = 1 - clamp(tension2, 0, 1);

  // Non-uniform centripetal tangent formula (Barry-Goldman / Cem Yuksel):
  // m1 = dt1 * ((P1 - P0)/dt0 - (P2 - P0)/(dt0 + dt1) + (P2 - P1)/dt1)
  // scaled by (1 - tension) blended toward chord (P2 - P1) as tension -> 1.
  const tangent = (c0: number, c1: number, c2: number, c3: number): [number, number] => {
    const chord = c2 - c1;
    const rawM1 = dt1 * ((c1 - c0) / dt0 - (c2 - c0) / (dt0 + dt1) + chord / dt1);
    const rawM2 = dt1 * (chord / dt1 - (c3 - c1) / (dt1 + dt2) + (c3 - c2) / dt2);
    return [lerp(chord, rawM1, s1), lerp(chord, rawM2, s2)];
  };

  const [m1x, m2x] = tangent(p0[0], p1[0], p2[0], p3[0]);
  const [m1y, m2y] = tangent(p0[1], p1[1], p2[1], p3[1]);
  const [m1z, m2z] = tangent(p0[2], p1[2], p2[2], p3[2]);

  return {
    ax: 2 * p1[0] - 2 * p2[0] + m1x + m2x,
    bx: -3 * p1[0] + 3 * p2[0] - 2 * m1x - m2x,
    cx: m1x,
    dx: p1[0],
    ay: 2 * p1[1] - 2 * p2[1] + m1y + m2y,
    by: -3 * p1[1] + 3 * p2[1] - 2 * m1y - m2y,
    cy: m1y,
    dy: p1[1],
    az: 2 * p1[2] - 2 * p2[2] + m1z + m2z,
    bz: -3 * p1[2] + 3 * p2[2] - 2 * m1z - m2z,
    cz: m1z,
    dz: p1[2],
  };
}

function buildLegacyHermiteSegment(
  k0: Waypoint | null,
  k1: Waypoint,
  k2: Waypoint,
  k3: Waypoint | null,
): CubicSegment {
  const span = Math.max(1e-3, k2.t - k1.t);
  const axis = (i: 0 | 1 | 2): [number, number, number, number] => {
    const p1 = k1.pos[i];
    const p2 = k2.pos[i];
    const vCurr = (p2 - p1) / span;
    const vPrev = k0 ? (p1 - k0.pos[i]) / Math.max(1e-3, k1.t - k0.t) : null;
    const vNext = k3 ? (k3.pos[i] - p2) / Math.max(1e-3, k3.t - k2.t) : null;
    const [m1Rate, m2Rate] = hermiteTangent1D(vPrev, vCurr, vNext);
    const m1 = m1Rate * span;
    const m2 = m2Rate * span;
    return [2 * p1 - 2 * p2 + m1 + m2, -3 * p1 + 3 * p2 - 2 * m1 - m2, m1, p1];
  };
  const [ax, bx, cx, dx] = axis(0);
  const [ay, by, cy, dy] = axis(1);
  const [az, bz, cz, dz] = axis(2);
  return { ax, bx, cx, dx, ay, by, cy, dy, az, bz, cz, dz };
}

function evalSegPos(seg: CubicSegment, u: number, out: MutableV3): MutableV3 {
  out[0] = ((seg.ax * u + seg.bx) * u + seg.cx) * u + seg.dx;
  out[1] = ((seg.ay * u + seg.by) * u + seg.cy) * u + seg.dy;
  out[2] = ((seg.az * u + seg.bz) * u + seg.cz) * u + seg.dz;
  return out;
}

function evalSegDeriv1(seg: CubicSegment, u: number, out: MutableV3): MutableV3 {
  out[0] = (3 * seg.ax * u + 2 * seg.bx) * u + seg.cx;
  out[1] = (3 * seg.ay * u + 2 * seg.by) * u + seg.cy;
  out[2] = (3 * seg.az * u + 2 * seg.bz) * u + seg.cz;
  return out;
}

function evalSegDeriv2(seg: CubicSegment, u: number, out: MutableV3): MutableV3 {
  out[0] = 6 * seg.ax * u + 2 * seg.bx;
  out[1] = 6 * seg.ay * u + 2 * seg.by;
  out[2] = 6 * seg.az * u + 2 * seg.bz;
  return out;
}

function integrateSegArcLength(seg: CubicSegment, u0: number, u1: number): number {
  const du = u1 - u0;
  let sum = 0;
  for (let q = 0; q < 5; q++) {
    const u = u0 + du * GL5_X[q];
    const vx = (3 * seg.ax * u + 2 * seg.bx) * u + seg.cx;
    const vy = (3 * seg.ay * u + 2 * seg.by) * u + seg.cy;
    const vz = (3 * seg.az * u + 2 * seg.bz) * u + seg.cz;
    sum += GL5_W[q] * Math.hypot(vx, vy, vz);
  }
  return sum * du;
}

// ------------------------------------------------------------------------------------------------
// Arc-length parameterized spatial path P(s)
// ------------------------------------------------------------------------------------------------

export interface SpatialPath {
  readonly totalLength: number;
  readonly segmentCount: number;
  /** Cumulative arc length at each waypoint i in [0..waypoints.length - 1]. */
  readonly keyArcLengths: Float64Array;
  /** LUT arc lengths (length = segmentCount * SUBSTEPS_PER_SEG + 1). */
  readonly lutS: Float64Array;
  /** Raw 3D curvature kappa(s) at each LUT entry (1/m). */
  readonly lutKappa: Float64Array;
  /** Evaluate position P(s) at arc length s in [0, totalLength]. */
  samplePos(s: number, out: MutableV3): MutableV3;
  /** Evaluate unit tangent T(s) = dP/ds at arc length s. */
  sampleTangent(s: number, out: MutableV3): MutableV3;
  /** Evaluate raw spline directly at waypoint-time t (used when Layer 2 pacing is OFF). */
  sampleAtRawTime(t: number, out: MutableV3): MutableV3;
  /** Map an authored timestamp t (between shot start & end) to its raw arc length s. */
  rawTimeToArcLength(t: number): number;
  /** Compute Gaussian-smoothed curvature profile over the LUT (window sigmaM metres). */
  buildSmoothedCurvature(sigmaM: number): Float64Array;
}

export function buildSpatialPath(waypoints: readonly Waypoint[], centripetal: boolean): SpatialPath {
  const n = waypoints.length;
  if (n < 2) {
    throw new Error('ShotSpec must have at least 2 waypoints');
  }
  const segCount = n - 1;
  const segments: CubicSegment[] = new Array(segCount);

  for (let i = 0; i < segCount; i++) {
    const k1 = waypoints[i];
    const k2 = waypoints[i + 1];
    if (centripetal) {
      const p0 = i > 0 ? waypoints[i - 1].pos : reflectPhantom(k1.pos, k2.pos);
      const p3 = i + 2 < n ? waypoints[i + 2].pos : reflectPhantom(k2.pos, k1.pos);
      segments[i] = buildCentripetalSegment(p0, k1.pos, k2.pos, p3, k1.tension ?? 0, k2.tension ?? 0);
    } else {
      const k0 = i > 0 ? waypoints[i - 1] : null;
      const k3 = i + 2 < n ? waypoints[i + 2] : null;
      segments[i] = buildLegacyHermiteSegment(k0, k1, k2, k3);
    }
  }

  const lutCount = segCount * SUBSTEPS_PER_SEG + 1;
  const lutS = new Float64Array(lutCount);
  const lutKappa = new Float64Array(lutCount);
  const keyArcLengths = new Float64Array(n);

  const d1: MutableV3 = [0, 0, 0];
  const d2: MutableV3 = [0, 0, 0];

  const segKappa = (seg: CubicSegment, u: number): number => {
    evalSegDeriv1(seg, u, d1);
    evalSegDeriv2(seg, u, d2);
    const speed = Math.hypot(d1[0], d1[1], d1[2]);
    if (speed < 1e-4) return 0;
    const cx = d1[1] * d2[2] - d1[2] * d2[1];
    const cy = d1[2] * d2[0] - d1[0] * d2[2];
    const cz = d1[0] * d2[1] - d1[1] * d2[0];
    return Math.hypot(cx, cy, cz) / (speed * speed * speed);
  };

  let accS = 0;
  lutS[0] = 0;
  lutKappa[0] = segKappa(segments[0], 0);
  keyArcLengths[0] = 0;

  let idx = 0;
  for (let segIdx = 0; segIdx < segCount; segIdx++) {
    const seg = segments[segIdx];
    for (let step = 1; step <= SUBSTEPS_PER_SEG; step++) {
      const u0 = (step - 1) / SUBSTEPS_PER_SEG;
      const u1 = step / SUBSTEPS_PER_SEG;
      accS += integrateSegArcLength(seg, u0, u1);
      idx++;
      lutS[idx] = accS;
      lutKappa[idx] = segKappa(seg, u1);
    }
    keyArcLengths[segIdx + 1] = accS;
  }

  const totalLength = accS;

  const arcToSegU = (s: number): [number, number] => {
    const clampedS = clamp(s, 0, totalLength);
    if (clampedS <= 0 || totalLength <= 1e-9) return [0, 0];
    if (clampedS >= totalLength) return [segCount - 1, 1];
    // Binary search LUT
    let lo = 0;
    let hi = lutCount - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (lutS[mid] <= clampedS) lo = mid;
      else hi = mid;
    }
    const ds = lutS[hi] - lutS[lo];
    const frac = ds > 1e-9 ? (clampedS - lutS[lo]) / ds : 0;
    const globalU = (lo + frac) / SUBSTEPS_PER_SEG;
    const segIdx = Math.min(segCount - 1, Math.floor(globalU));
    return [segIdx, globalU - segIdx];
  };

  const timeToSegU = (t: number): [number, number] => {
    if (t <= waypoints[0].t) return [0, 0];
    if (t >= waypoints[n - 1].t) return [segCount - 1, 1];
    let segIdx = 0;
    for (let i = 0; i < segCount; i++) {
      if (t >= waypoints[i].t && t <= waypoints[i + 1].t) {
        segIdx = i;
        break;
      }
    }
    const span = Math.max(1e-6, waypoints[segIdx + 1].t - waypoints[segIdx].t);
    return [segIdx, clamp((t - waypoints[segIdx].t) / span, 0, 1)];
  };

  return {
    totalLength,
    segmentCount: segCount,
    keyArcLengths,
    lutS,
    lutKappa,
    samplePos(s: number, out: MutableV3): MutableV3 {
      const [segIdx, u] = arcToSegU(s);
      return evalSegPos(segments[segIdx], u, out);
    },
    sampleTangent(s: number, out: MutableV3): MutableV3 {
      const [segIdx, u] = arcToSegU(s);
      evalSegDeriv1(segments[segIdx], u, out);
      const len = Math.hypot(out[0], out[1], out[2]);
      if (len < 1e-8) {
        // Fallback: finite difference over small arc step
        const sA = Math.max(0, s - 0.05);
        const sB = Math.min(totalLength, s + 0.05);
        const pA: MutableV3 = [0, 0, 0];
        const pB: MutableV3 = [0, 0, 0];
        const [iA, uA] = arcToSegU(sA);
        const [iB, uB] = arcToSegU(sB);
        evalSegPos(segments[iA], uA, pA);
        evalSegPos(segments[iB], uB, pB);
        out[0] = pB[0] - pA[0];
        out[1] = pB[1] - pA[1];
        out[2] = pB[2] - pA[2];
        const fl = Math.hypot(out[0], out[1], out[2]);
        if (fl > 1e-8) {
          out[0] /= fl;
          out[1] /= fl;
          out[2] /= fl;
        } else {
          out[0] = 0;
          out[1] = 0;
          out[2] = -1;
        }
        return out;
      }
      out[0] /= len;
      out[1] /= len;
      out[2] /= len;
      return out;
    },
    sampleAtRawTime(t: number, out: MutableV3): MutableV3 {
      const [segIdx, u] = timeToSegU(t);
      return evalSegPos(segments[segIdx], u, out);
    },
    rawTimeToArcLength(t: number): number {
      const [segIdx, u] = timeToSegU(t);
      const exactStep = segIdx * SUBSTEPS_PER_SEG + u * SUBSTEPS_PER_SEG;
      const i0 = Math.min(lutCount - 1, Math.floor(exactStep));
      const i1 = Math.min(lutCount - 1, i0 + 1);
      return lerp(lutS[i0], lutS[i1], exactStep - i0);
    },
    buildSmoothedCurvature(sigmaM: number): Float64Array {
      const out = new Float64Array(lutCount);
      if (sigmaM <= 1e-4 || totalLength <= 1e-6) {
        out.set(lutKappa);
        return out;
      }
      const inv2Sig2 = 1 / (2 * sigmaM * sigmaM);
      const cutR = sigmaM * 3;
      for (let i = 0; i < lutCount; i++) {
        const si = lutS[i];
        let wSum = 0;
        let kSum = 0;
        for (let j = i; j >= 0; j--) {
          const ds = si - lutS[j];
          if (ds > cutR) break;
          const w = Math.exp(-ds * ds * inv2Sig2);
          wSum += w;
          kSum += w * lutKappa[j];
        }
        for (let j = i + 1; j < lutCount; j++) {
          const ds = lutS[j] - si;
          if (ds > cutR) break;
          const w = Math.exp(-ds * ds * inv2Sig2);
          wSum += w;
          kSum += w * lutKappa[j];
        }
        out[i] = wSum > 0 ? kSum / wSum : lutKappa[i];
      }
      return out;
    },
  };
}

/** Evaluates authored FOV along waypoints using legacy overshoot-safe Hermite (smooth, overshoot-free). */
export function sampleAuthoredFov(waypoints: readonly Waypoint[], t: number, defaultFov = 60): number {
  const n = waypoints.length;
  if (t <= waypoints[0].t) return waypoints[0].fov ?? defaultFov;
  if (t >= waypoints[n - 1].t) return waypoints[n - 1].fov ?? defaultFov;
  let i1 = 0;
  for (let i = 0; i < n - 1; i++) {
    if (t >= waypoints[i].t && t <= waypoints[i + 1].t) {
      i1 = i;
      break;
    }
  }
  const i2 = i1 + 1;
  const k0 = i1 > 0 ? waypoints[i1 - 1] : null;
  const k1 = waypoints[i1];
  const k2 = waypoints[i2];
  const k3 = i2 + 1 < n ? waypoints[i2 + 1] : null;
  const u = clamp((t - k1.t) / Math.max(1e-4, k2.t - k1.t), 0, 1);
  return evalLegacyHermite1D(
    k0 ? (k0.fov ?? defaultFov) : null,
    k1.fov ?? defaultFov,
    k2.fov ?? defaultFov,
    k3 ? (k3.fov ?? defaultFov) : null,
    k0 ? k0.t : null,
    k1.t,
    k2.t,
    k3 ? k3.t : null,
    u,
  );
}
