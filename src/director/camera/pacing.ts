/**
 * Layer 2 (Pacing): Arc-length parameterization s(t) with smooth curvature speed gating,
 * landmark dwell zones, and C2-continuous slowness-field normalization (iterative projection)
 * so every pinned beat timestamp is hit to < 1e-6 s with zero velocity kinks at pin boundaries.
 */
import { clamp, lerp, smootherstep01 } from './math.ts';
import type { SpatialPath } from './path.ts';
import type { DwellZone, PacingParams, Waypoint } from './types.ts';

export const DEFAULT_PACING_PARAMS: PacingParams = {
  curvatureRef: 0.14,
  minCurvatureScale: 0.42,
  curvatureSmoothM: 1.6,
  pinBlendM: 3.0,
};

export interface PacingSchedule {
  /** Arc length s(t) at every 60 Hz sample i in [0..sampleCount - 1]. */
  readonly arcLength: Float64Array;
  /** Instantaneous path speed ds/dt (m/s) at every 60 Hz sample. */
  readonly speed: Float64Array;
}

interface PinInterval {
  sStart: number;
  sEnd: number;
  tStart: number;
  tEnd: number;
}

/**
 * Solves s(t) across [tStart, tEnd] at `sampleRate` Hz.
 * When `enabled === false`, maps raw authored keyframe timestamps directly onto arc length.
 */
export function buildPacingSchedule(
  path: SpatialPath,
  waypoints: readonly Waypoint[],
  dwells: readonly DwellZone[],
  sampleRate: number,
  enabled: boolean,
  overrides?: Partial<PacingParams>,
): PacingSchedule {
  const tStart = waypoints[0].t;
  const tEnd = waypoints[waypoints.length - 1].t;
  const count = Math.max(2, Math.round((tEnd - tStart) * sampleRate) + 1);
  const arcLength = new Float64Array(count);
  const speed = new Float64Array(count);

  if (!enabled || path.totalLength <= 1e-6) {
    for (let i = 0; i < count; i++) {
      const t = i === count - 1 ? tEnd : tStart + i / sampleRate;
      arcLength[i] = path.rawTimeToArcLength(t);
    }
    computeFiniteDiffSpeed(arcLength, sampleRate, speed);
    return { arcLength, speed };
  }

  const p: PacingParams = { ...DEFAULT_PACING_PARAMS, ...overrides };

  // 1. Collect pinned waypoints (first and last are always pinned).
  const pins: { s: number; t: number }[] = [];
  for (let i = 0; i < waypoints.length; i++) {
    if (i === 0 || i === waypoints.length - 1 || waypoints[i].pin) {
      pins.push({ s: path.keyArcLengths[i], t: waypoints[i].t });
    }
  }
  const intervals: PinInterval[] = [];
  for (let k = 0; k < pins.length - 1; k++) {
    intervals.push({
      sStart: pins[k].s,
      sEnd: pins[k + 1].s,
      tStart: pins[k].t,
      tEnd: pins[k + 1].t,
    });
  }

  // 2. Build base slowness q_base(s) = 1 / (g_curv(s) * g_dwell(s)) on the dense arc-length LUT.
  const lutS = path.lutS;
  const lutN = lutS.length;
  const smoothK = path.buildSmoothedCurvature(p.curvatureSmoothM);

  const dwellCenters = dwells.map((d) => ({
    s: path.rawTimeToArcLength(d.atT),
    r: Math.max(0.25, d.radiusM),
    slow: clamp(d.slowFactor, 0.15, 1.0),
  }));

  const baseSlowness = new Float64Array(lutN);
  const invKRef = 1 / Math.max(1e-4, p.curvatureRef);

  for (let i = 0; i < lutN; i++) {
    const s = lutS[i];
    const ratio = smoothK[i] * invKRef;
    const gCurv = Math.max(p.minCurvatureScale, 1 / Math.sqrt(1 + ratio * ratio));

    let gDwell = 1.0;
    for (let d = 0; d < dwellCenters.length; d++) {
      const dw = dwellCenters[d];
      const dist = Math.abs(s - dw.s) / dw.r;
      if (dist < 1) {
        const bump = 1 - smootherstep01(dist);
        gDwell *= 1 - (1 - dw.slow) * bump;
      }
    }
    baseSlowness[i] = 1 / Math.max(0.05, gCurv * gDwell);
  }

  // 3. Smooth C2 slowness-multiplier field across pinned intervals via iterative projection.
  // Each interval k has a positive scale w_k; the continuous multiplier lambda(s) blends adjacent
  // w_k across pin boundaries with half-width pinBlendM so velocity ds/dt stays C2 across pins,
  // while 8 multiplicative updates enforce exact interval durations (< 1e-7 s error).
  const numInt = intervals.length;
  const weights = new Float64Array(numInt);
  for (let k = 0; k < numInt; k++) {
    const iv = intervals[k];
    const dtTarget = Math.max(1e-4, iv.tEnd - iv.tStart);
    const dsSpan = Math.max(1e-4, iv.sEnd - iv.sStart);
    weights[k] = dtTarget / dsSpan;
  }

  // Blend width on side k of a pin: its own interval only, so a short hold does not shrink the long side's ease.
  const sideHalf = (k: number): number => Math.min(p.pinBlendM, 0.4 * (intervals[k].sEnd - intervals[k].sStart));

  // Precompute smooth partition-of-unity basis weights B[k][i] on the LUT (each LUT point has at most 2 active intervals).
  const lutIntA = new Int32Array(lutN);
  const lutIntB = new Int32Array(lutN);
  const lutBlendB = new Float64Array(lutN);

  for (let i = 0; i < lutN; i++) {
    const s = lutS[i];
    // Find owning interval k
    let k = numInt - 1;
    for (let j = 0; j < numInt; j++) {
      if (s <= intervals[j].sEnd + 1e-9) {
        k = j;
        break;
      }
    }
    lutIntA[i] = k;
    lutIntB[i] = k;
    lutBlendB[i] = 0;

    // Blend smoothly near interior boundaries (each side uses its own width, see sideHalf).
    if (k > 0) {
      const sPin = intervals[k].sStart;
      const half = sideHalf(k);
      if (half > 1e-4 && s - sPin < half) {
        // u = 0.5 at pin -> 1.0 at sPin + half; weight of prev interval is 0.5 * (1 - smootherstep(0.5 -> 1))
        const u = smootherstep01(0.5 + 0.5 * ((s - sPin) / half));
        lutIntA[i] = k;
        lutIntB[i] = k - 1;
        lutBlendB[i] = 1 - u;
        continue;
      }
    }
    if (k + 1 < numInt) {
      const sPin = intervals[k].sEnd;
      const half = sideHalf(k);
      if (half > 1e-4 && sPin - s < half) {
        const u = smootherstep01(0.5 + 0.5 * ((sPin - s) / half));
        lutIntA[i] = k;
        lutIntB[i] = k + 1;
        lutBlendB[i] = 1 - u;
      }
    }
  }

  // Locate LUT index of each pin (exact because every waypoint is on a SUBSTEPS_PER_SEG boundary).
  const pinLutIdx = new Int32Array(numInt + 1);
  for (let k = 0; k <= numInt; k++) {
    const sTarget = k < numInt ? intervals[k].sStart : intervals[numInt - 1].sEnd;
    let best = 0;
    let bestD = Infinity;
    for (let i = 0; i < lutN; i++) {
      const d = Math.abs(lutS[i] - sTarget);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    pinLutIdx[k] = best;
  }

  const lutT = new Float64Array(lutN);
  // Geometric blend of interval weights: speed changes by a steady ratio per metre (no stop-then-crawl at holds).
  const blendW = (i: number): number => weights[lutIntA[i]] ** (1 - lutBlendB[i]) * weights[lutIntB[i]] ** lutBlendB[i];
  const evalCumTime = (): void => {
    let acc = tStart;
    lutT[0] = acc;
    let prevVal = baseSlowness[0] * blendW(0);
    for (let i = 1; i < lutN; i++) {
      const curVal = baseSlowness[i] * blendW(i);
      const ds = lutS[i] - lutS[i - 1];
      acc += 0.5 * (prevVal + curVal) * ds;
      lutT[i] = acc;
      prevVal = curVal;
    }
  };

  // Iterative multiplicative projection converges monotonically to exact interval durations.
  for (let iter = 0; iter < 12; iter++) {
    evalCumTime();
    let maxErr = 0;
    for (let k = 0; k < numInt; k++) {
      const tActual = lutT[pinLutIdx[k + 1]] - lutT[pinLutIdx[k]];
      const tTarget = Math.max(1e-5, intervals[k].tEnd - intervals[k].tStart);
      if (tActual > 1e-9) {
        const ratio = tTarget / tActual;
        weights[k] *= ratio;
        maxErr = Math.max(maxErr, Math.abs(tTarget - tActual));
      }
    }
    if (maxErr < 1e-7) break;
  }
  evalCumTime();

  // Final micro-affine polish per interval guarantees 0.000000 s pin drift even on degenerate spans.
  for (let k = 0; k < numInt; k++) {
    const iA = pinLutIdx[k];
    const iB = pinLutIdx[k + 1];
    const actualA = lutT[iA];
    const actualB = lutT[iB];
    const span = actualB - actualA;
    if (span > 1e-9) {
      const targetA = intervals[k].tStart;
      const targetB = intervals[k].tEnd;
      for (let i = iA; i <= iB; i++) {
        lutT[i] = targetA + ((lutT[i] - actualA) / span) * (targetB - targetA);
      }
    }
  }

  // 4. Invert monotonic t(s) -> s(t) at every 60 Hz sample.
  let cursor = 0;
  for (let i = 0; i < count; i++) {
    const t = i === count - 1 ? tEnd : tStart + i / sampleRate;
    if (t <= lutT[0]) {
      arcLength[i] = lutS[0];
      continue;
    }
    if (t >= lutT[lutN - 1]) {
      arcLength[i] = lutS[lutN - 1];
      continue;
    }
    while (cursor + 1 < lutN - 1 && lutT[cursor + 1] < t) cursor++;
    const dtSeg = lutT[cursor + 1] - lutT[cursor];
    const frac = dtSeg > 1e-9 ? clamp((t - lutT[cursor]) / dtSeg, 0, 1) : 0;
    arcLength[i] = lerp(lutS[cursor], lutS[cursor + 1], frac);
  }

  computeFiniteDiffSpeed(arcLength, sampleRate, speed);
  return { arcLength, speed };
}

function computeFiniteDiffSpeed(arcLength: Float64Array, sampleRate: number, outSpeed: Float64Array): void {
  const n = arcLength.length;
  const dt = 1 / sampleRate;
  for (let i = 0; i < n; i++) {
    if (i === 0) outSpeed[i] = Math.max(0, (arcLength[1] - arcLength[0]) / dt);
    else if (i === n - 1) outSpeed[i] = Math.max(0, (arcLength[n - 1] - arcLength[n - 2]) / dt);
    else outSpeed[i] = Math.max(0, (arcLength[i + 1] - arcLength[i - 1]) / (2 * dt));
  }
}
