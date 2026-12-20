/**
 * Layer 3 (Gaze): Velocity-scaled flight look-ahead direction blended on the unit sphere S^2
 * with weighted landmark FocusTargets (static or dynamic f(t), asymmetric ease-in / linger-out
 * C2 envelopes, screen-space framing bias, probabilistic "over" compositing).
 * Falls back cleanly to a time-locked legacy look spline when `layers.gaze === false` or during gaze BeatLocks.
 *
 * Smoothness (camera-rig M5): the gaze target itself is smooth before Layer 4 springs. The look-ahead reads
 * interpolated curvature and smoothed speed, the flight heading gets a soft pitch cap and a zero-phase pass, each
 * focus target is rate-gated (fades when it sweeps past at close range), the meadow view never dives at the grass
 * (AGL look-down limit), and the final direction gets a light zero-phase pass.
 */
import {
  asymmetricWindow,
  clamp,
  DEG2RAD,
  lerp,
  slerpDir,
  smoothstep01,
  softLimit,
  v3Dot,
  v3Normalize,
} from './math.ts';
import { evalLegacyHermite1D, type SpatialPath } from './path.ts';
import type { FocusTarget, GazeParams, MutableV3, V3, Waypoint } from './types.ts';

export const DEFAULT_MEADOW_GAZE_PARAMS: GazeParams = {
  leadTimeS: 0.45,
  minLeadDistM: 3.5,
  maxLeadDistM: 10.0,
  horizonPitchDeg: -4.0,
  flightSmoothS: 0.22,
  maxFlightPitchUpDeg: 3.0,
  maxFlightPitchDownDeg: 20.0,
  targetRateDeg: 40.0,
  groundLookMinM: 6.0,
  finalSmoothS: 0.1,
};

export const DEFAULT_DUNGEON_GAZE_PARAMS: GazeParams = {
  leadTimeS: 0.42,
  minLeadDistM: 3.2,
  maxLeadDistM: 9.0,
  horizonPitchDeg: -1.5,
  flightSmoothS: 0.22,
  maxFlightPitchUpDeg: 6.0,
  maxFlightPitchDownDeg: 26.0,
  targetRateDeg: 45.0,
  groundLookMinM: 0,
  finalSmoothS: 0.1,
};

/** Island bounds (m) inside which meadow ground height is meaningful for the look-down limit. */
const ISLAND_HALF_M = 58;

export interface GazeResult {
  /** Desired unit forward direction [x, y, z] per 60 Hz sample (length = count * 3). */
  readonly desiredDirs: Float64Array;
  /** Exact authored/legacy unit forward direction [x, y, z] per sample (used inside gaze BeatLocks & A/B off). */
  readonly lockedDirs: Float64Array;
}

/** Rotates unit direction `dir` by yawRad around world +Y (+yaw = aim left) and pitchRad upward. */
function applyFramingBias(dir: V3, yawRad: number, pitchRad: number, out: MutableV3): MutableV3 {
  let x = dir[0];
  let y = dir[1];
  let z = dir[2];
  if (Math.abs(yawRad) > 1e-6) {
    const cy = Math.cos(yawRad);
    const sy = Math.sin(yawRad);
    const nx = x * cy + z * sy;
    const nz = -x * sy + z * cy;
    x = nx;
    z = nz;
  }
  if (Math.abs(pitchRad) > 1e-6) {
    const horiz = Math.hypot(x, z);
    const basePitch = Math.atan2(y, Math.max(horiz, 1e-6));
    const newPitch = clamp(basePitch + pitchRad, -1.42, 1.42);
    const cosP = Math.cos(newPitch);
    const invH = horiz > 1e-6 ? cosP / horiz : 0;
    x *= invH;
    y = Math.sin(newPitch);
    z *= invH;
  }
  out[0] = x;
  out[1] = y;
  out[2] = z;
  return v3Normalize(out, out);
}

/** Soft-knee pitch clamp (keeps yaw): pitch above upRad / below -downRad eases into the cap. */
function softClampPitch(dir: MutableV3, upRad: number, downRad: number): void {
  const horiz = Math.hypot(dir[0], dir[2]);
  if (horiz < 1e-6) return;
  const p = Math.atan2(dir[1], horiz);
  const lim = p >= 0 ? softLimit(p, upRad, 0.6) : -softLimit(-p, downRad, 0.6);
  if (Math.abs(lim - p) < 1e-9) return;
  const k = Math.cos(lim) / horiz;
  dir[0] *= k;
  dir[1] = Math.sin(lim);
  dir[2] *= k;
}

/** Zero-phase (forward + backward) exponential smoothing of a scalar series. */
function smoothScalarZeroPhase(src: Float64Array, sampleRate: number, tauS: number): Float64Array {
  const n = src.length;
  const out = new Float64Array(src);
  if (tauS <= 1e-4 || n < 3) return out;
  const a = 1 - Math.exp(-1 / (sampleRate * tauS * 0.5));
  for (let i = 1; i < n; i++) out[i] = out[i - 1] + (out[i] - out[i - 1]) * a;
  for (let i = n - 2; i >= 0; i--) out[i] = out[i + 1] + (out[i] - out[i + 1]) * a;
  return out;
}

/** Zero-phase smoothing of unit direction samples (component-wise, renormalized). */
function smoothDirsZeroPhase(dirs: Float64Array, sampleRate: number, tauS: number): void {
  const n = dirs.length / 3;
  if (tauS <= 1e-4 || n < 3) return;
  const a = 1 - Math.exp(-1 / (sampleRate * tauS * 0.5));
  for (let i = 1; i < n; i++) {
    for (let k = 0; k < 3; k++) dirs[i * 3 + k] += (dirs[(i - 1) * 3 + k] - dirs[i * 3 + k]) * (1 - a);
  }
  for (let i = n - 2; i >= 0; i--) {
    for (let k = 0; k < 3; k++) dirs[i * 3 + k] += (dirs[(i + 1) * 3 + k] - dirs[i * 3 + k]) * (1 - a);
  }
  for (let i = 0; i < n; i++) {
    const l = Math.hypot(dirs[i * 3], dirs[i * 3 + 1], dirs[i * 3 + 2]) || 1;
    dirs[i * 3] /= l;
    dirs[i * 3 + 1] /= l;
    dirs[i * 3 + 2] /= l;
  }
}

interface LookKey {
  t: number;
  look: V3;
}

function collectLookKeys(waypoints: readonly Waypoint[]): LookKey[] {
  const lookKeys: LookKey[] = [];
  for (let i = 0; i < waypoints.length; i++) {
    const lk = waypoints[i].look;
    if (lk) lookKeys.push({ t: waypoints[i].t, look: lk });
  }
  return lookKeys;
}

/** Evaluates time-locked legacy look point across pre-collected look keys (zero per-sample allocation). */
function sampleLegacyLookPoint(lookKeys: readonly LookKey[], t: number, out: MutableV3): boolean {
  if (lookKeys.length === 0) return false;
  if (lookKeys.length === 1 || t <= lookKeys[0].t) {
    out[0] = lookKeys[0].look[0];
    out[1] = lookKeys[0].look[1];
    out[2] = lookKeys[0].look[2];
    return true;
  }
  const last = lookKeys.length - 1;
  if (t >= lookKeys[last].t) {
    out[0] = lookKeys[last].look[0];
    out[1] = lookKeys[last].look[1];
    out[2] = lookKeys[last].look[2];
    return true;
  }
  let i1 = 0;
  for (let i = 0; i < last; i++) {
    if (t >= lookKeys[i].t && t <= lookKeys[i + 1].t) {
      i1 = i;
      break;
    }
  }
  const i2 = i1 + 1;
  const k0 = i1 > 0 ? lookKeys[i1 - 1] : null;
  const k1 = lookKeys[i1];
  const k2 = lookKeys[i2];
  const k3 = i2 < last ? lookKeys[i2 + 1] : null;
  const u = clamp((t - k1.t) / Math.max(1e-4, k2.t - k1.t), 0, 1);
  for (let axis = 0; axis < 3; axis++) {
    out[axis] = evalLegacyHermite1D(
      k0 ? k0.look[axis] : null,
      k1.look[axis],
      k2.look[axis],
      k3 ? k3.look[axis] : null,
      k0 ? k0.t : null,
      k1.t,
      k2.t,
      k3 ? k3.t : null,
      u,
    );
  }
  return true;
}

/**
 * Computes desired gaze directions and exact locked reference directions for every 60 Hz sample in a shot.
 */
export function buildGazeDirections(
  path: SpatialPath,
  waypoints: readonly Waypoint[],
  positions: Float64Array,
  arcLengths: Float64Array,
  speeds: Float64Array,
  focusTargets: readonly FocusTarget[],
  zone: 'meadow' | 'dungeon',
  sampleRate: number,
  enabled: boolean,
  overrides?: Partial<GazeParams>,
  sampleGroundY?: (x: number, z: number) => number,
): GazeResult {
  const count = arcLengths.length;
  const tStart = waypoints[0].t;
  const tEnd = waypoints[waypoints.length - 1].t;
  const baseDefaults = zone === 'meadow' ? DEFAULT_MEADOW_GAZE_PARAMS : DEFAULT_DUNGEON_GAZE_PARAMS;
  const p: GazeParams = { ...baseDefaults, ...overrides };

  const desiredDirs = new Float64Array(count * 3);
  const lockedDirs = new Float64Array(count * 3);

  const legacyPoint: MutableV3 = [0, 0, 0];
  const legacyDir: MutableV3 = [0, 0, -1];
  const lookKeys = collectLookKeys(waypoints);

  // Exact authored/legacy reference directions (BeatLocks and A/B gaze=false).
  for (let i = 0; i < count; i++) {
    const t = i === count - 1 ? tEnd : tStart + i / sampleRate;
    if (sampleLegacyLookPoint(lookKeys, t, legacyPoint)) {
      legacyDir[0] = legacyPoint[0] - positions[i * 3];
      legacyDir[1] = legacyPoint[1] - positions[i * 3 + 1];
      legacyDir[2] = legacyPoint[2] - positions[i * 3 + 2];
      v3Normalize(legacyDir, legacyDir);
    } else {
      path.sampleTangent(arcLengths[i], legacyDir);
    }
    lockedDirs[i * 3] = legacyDir[0];
    lockedDirs[i * 3 + 1] = legacyDir[1];
    lockedDirs[i * 3 + 2] = legacyDir[2];
  }
  if (!enabled) {
    desiredDirs.set(lockedDirs);
    return { desiredDirs, lockedDirs };
  }

  // 1. Curvature-bounded anticipatory flight heading (never spans > ~49 deg of turn arc).
  const sampleTan: MutableV3 = [0, 0, -1];
  const endTan: MutableV3 = [0, 0, -1];
  const flightDir: MutableV3 = [0, 0, -1];
  const smoothKappa = path.buildSmoothedCurvature(1.8);
  const lutS = path.lutS;
  const lutN = lutS.length;
  path.sampleTangent(path.totalLength, endTan);
  const horizonPitchRad = p.horizonPitchDeg * DEG2RAD;
  const upCap = p.maxFlightPitchUpDeg * DEG2RAD;
  const downCap = p.maxFlightPitchDownDeg * DEG2RAD;
  // Look-ahead reads a smoothed speed so the lead distance does not step with the finite-difference speed.
  const leadSpeed = smoothScalarZeroPhase(speeds, sampleRate, 0.3);
  // 5-tap forward tangent kernel weights (triangular look-ahead: peaks around 0.5 * leadDist)
  const TAN_FRACS = [0.0, 0.25, 0.5, 0.75, 1.0] as const;
  const TAN_WEIGHTS = [0.1, 0.22, 0.34, 0.22, 0.12] as const;
  /** Max integrated turn angle (rad) spanned by flight look-ahead: prevents antipodal cancellation on hairpins. */
  const MAX_LEAD_ARC_RAD = 0.85;
  const flightDirs = new Float64Array(count * 3);
  let kappaCursor = 0;

  for (let i = 0; i < count; i++) {
    const sNow = arcLengths[i];
    while (kappaCursor + 1 < lutN - 1 && lutS[kappaCursor + 1] < sNow) kappaCursor++;
    const ds = lutS[kappaCursor + 1] - lutS[kappaCursor];
    const fk = ds > 1e-9 ? clamp((sNow - lutS[kappaCursor]) / ds, 0, 1) : 0;
    const localKappa = lerp(smoothKappa[kappaCursor], smoothKappa[kappaCursor + 1], fk);
    const curvCap = MAX_LEAD_ARC_RAD / Math.max(localKappa, 1e-4);
    const leadDist = Math.min(
      clamp(p.minLeadDistM + leadSpeed[i] * p.leadTimeS, p.minLeadDistM, p.maxLeadDistM),
      Math.max(1.2, curvCap),
    );
    let fx = 0;
    let fy = 0;
    let fz = 0;
    for (let tap = 0; tap < 5; tap++) {
      const sTap = sNow + leadDist * TAN_FRACS[tap];
      if (sTap <= path.totalLength) {
        path.sampleTangent(sTap, sampleTan);
      } else {
        sampleTan[0] = endTan[0];
        sampleTan[1] = endTan[1];
        sampleTan[2] = endTan[2];
      }
      const w = TAN_WEIGHTS[tap];
      fx += sampleTan[0] * w;
      fy += sampleTan[1] * w;
      fz += sampleTan[2] * w;
    }
    if (Math.hypot(fx, fy, fz) < 1e-4) {
      path.sampleTangent(sNow, flightDir);
    } else {
      flightDir[0] = fx;
      flightDir[1] = fy;
      flightDir[2] = fz;
      v3Normalize(flightDir, flightDir);
    }
    if (Math.abs(horizonPitchRad) > 1e-5) applyFramingBias(flightDir, 0, horizonPitchRad, flightDir);
    // Climbs and dives keep the horizon in frame; authored targets below may still look up or down.
    softClampPitch(flightDir, upCap, downCap);
    flightDirs[i * 3] = flightDir[0];
    flightDirs[i * 3 + 1] = flightDir[1];
    flightDirs[i * 3 + 2] = flightDir[2];
  }
  smoothDirsZeroPhase(flightDirs, sampleRate, p.flightSmoothS);

  // 2. Mix weighted FocusTargets in direction space (S^2) via sequential geodesic slerp from the flight heading.
  // Composing sequentially (ordered by target list / timeline) avoids antipodal vector cancellation when
  // an outgoing west target overlaps an incoming east target, sweeping naturally through flightDir.
  const tgtDir: MutableV3 = [0, 0, -1];
  const finalDir: MutableV3 = [0, 0, -1];
  const dt = 1 / sampleRate;
  for (let i = 0; i < count; i++) {
    const t = i === count - 1 ? tEnd : tStart + i / sampleRate;
    const px = positions[i * 3];
    const py = positions[i * 3 + 1];
    const pz = positions[i * 3 + 2];
    // Camera velocity (central difference) for the per-target sweep-rate gate.
    const iA = Math.max(0, i - 1);
    const iB = Math.min(count - 1, i + 1);
    const span = Math.max(dt, (iB - iA) * dt);
    const vx = (positions[iB * 3] - positions[iA * 3]) / span;
    const vy = (positions[iB * 3 + 1] - positions[iA * 3 + 1]) / span;
    const vz = (positions[iB * 3 + 2] - positions[iA * 3 + 2]) / span;
    finalDir[0] = flightDirs[i * 3];
    finalDir[1] = flightDirs[i * 3 + 1];
    finalDir[2] = flightDirs[i * 3 + 2];

    for (let k = 0; k < focusTargets.length; k++) {
      const ft = focusTargets[k];
      const env = asymmetricWindow(t, ft.tIn, ft.tOut, ft.fadeIn, ft.fadeOut);
      if (env <= 1e-5) continue;

      const pt = typeof ft.point === 'function' ? ft.point(t) : ft.point;
      tgtDir[0] = pt[0] - px;
      tgtDir[1] = pt[1] - py;
      tgtDir[2] = pt[2] - pz;
      const dist = Math.hypot(tgtDir[0], tgtDir[1], tgtDir[2]);
      if (dist < 0.15) continue;
      tgtDir[0] /= dist;
      tgtDir[1] /= dist;
      tgtDir[2] /= dist;

      // Soft backward attenuation (> 110 deg behind flight direction) prevents jarring neck-snaps on soft glances during fast flight.
      let backGuard = 1.0;
      if (!ft.allowBackward && ft.weight < 0.99 && speeds[i] > 1.5) {
        flightDir[0] = flightDirs[i * 3];
        flightDir[1] = flightDirs[i * 3 + 1];
        flightDir[2] = flightDirs[i * 3 + 2];
        const align = v3Dot(flightDir, tgtDir);
        // cos(110 deg) ~= -0.342, cos(145 deg) ~= -0.819
        backGuard = smoothstep01((align - -0.82) / (-0.34 - -0.82));
      }

      // Sweep-rate gate: the target direction turns at |v_perp| / d; scale the weight to stay inside the budget.
      const vAlong = vx * tgtDir[0] + vy * tgtDir[1] + vz * tgtDir[2];
      const vPerp = Math.sqrt(Math.max(0, vx * vx + vy * vy + vz * vz - vAlong * vAlong));
      const sweep = vPerp / dist;
      const budget = (ft.maxRateDeg ?? p.targetRateDeg) * DEG2RAD;
      const rateGate = sweep > budget ? budget / sweep : 1;

      const w = clamp(ft.weight * env * backGuard * rateGate, 0, 1);
      if (w <= 1e-5) continue;

      if (ft.framingBias) {
        applyFramingBias(
          tgtDir,
          (ft.framingBias.yawDeg ?? 0) * DEG2RAD,
          (ft.framingBias.pitchDeg ?? 0) * DEG2RAD,
          tgtDir,
        );
      }

      slerpDir(finalDir, tgtDir, w, finalDir);
    }

    // 3. Look-down limit (meadow): the view ray meets flat ground no closer than groundLookMinM.
    if (p.groundLookMinM > 0 && sampleGroundY && Math.abs(px) < ISLAND_HALF_M && Math.abs(pz) < ISLAND_HALF_M) {
      const agl = Math.max(0.05, py - sampleGroundY(px, pz));
      softClampPitch(finalDir, Math.PI * 0.45, Math.atan2(agl, p.groundLookMinM));
    }

    desiredDirs[i * 3] = finalDir[0];
    desiredDirs[i * 3 + 1] = finalDir[1];
    desiredDirs[i * 3 + 2] = finalDir[2];
  }
  smoothDirsZeroPhase(desiredDirs, sampleRate, p.finalSmoothS);

  return { desiredDirs, lockedDirs };
}
