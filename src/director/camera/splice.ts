/**
 * cam-10 lab (wave 10): sample-level splice of two baked firefly tracks.
 *
 * Preserves the accepted firefly flight from 0 to 15.0 s verbatim. Because the rig is non-local (Catmull-Rom
 * tangents, arc-length pacing between pins, dwell zones, focus-target fades and zero-phase smoothers all reach
 * backward in time), a new spec alone cannot keep those frames:
 *   - meadow samples 0..joinIdx (t <= joinT) come bit-for-bit from the KEPT bake (today's firefly.ts);
 *   - samples joinIdx+1..joinIdx+blendN crossfade KEPT -> NEW with a C2 smootherstep weight (pos lerp, quat slerp,
 *     fov / bank / speed lerp), so position, velocity and acceleration are continuous at the join;
 *   - everything after (and the whole dungeon shot) is the NEW bake.
 * Pure and deterministic (no Math.random / Date). Used by TrailerDirector (`?cam10`) and tools/trailer/check_path.mjs.
 */
import { bakeCameraTrack } from './bake.ts';
import { lerp, quatAngle, quatSlerp, RAD2DEG, smootherstep01 } from './math.ts';
import type { BakedTrack, CameraRigLayers, MutableQ4, TrackDiagnostics, TrackSpec } from './types.ts';

export interface SpliceOptions {
  /** Last trailer time (s) that is 100 % the kept bake. */
  readonly joinT: number;
  /** Crossfade length (s) after joinT, kept -> new. */
  readonly blendS: number;
}

/** The wave-10 contract: 0..15.0 s kept, 0.5 s crossfade, the new flight owns 15.5 s onward. */
export const CAM10_SPLICE: SpliceOptions = { joinT: 15.0, blendS: 0.5 };

export function bakeSplicedTrack(
  keptSpec: TrackSpec,
  newSpec: TrackSpec,
  layers: CameraRigLayers,
  opts: SpliceOptions = CAM10_SPLICE,
): BakedTrack {
  const kept = bakeCameraTrack(keptSpec, layers);
  const next = bakeCameraTrack(newSpec, layers);
  const a = kept.shots[0];
  const b = next.shots[0];
  if (a.zone !== 'meadow' || b.zone !== 'meadow' || a.tStart !== b.tStart || a.sampleRate !== b.sampleRate) {
    throw new Error('splice: both tracks must start with a meadow shot at the same tStart and sample rate');
  }
  const rate = a.sampleRate;
  const joinIdx = Math.round((opts.joinT - a.tStart) * rate);
  const blendN = Math.max(1, Math.round(opts.blendS * rate));
  if (a.count <= joinIdx + blendN || b.count <= joinIdx + blendN) {
    throw new Error('splice: a meadow shot ends inside the join window');
  }

  // In place on the new bake's buffers: its sample() closure reads these arrays.
  for (let i = 0; i <= joinIdx; i++) {
    b.pos[i * 3] = a.pos[i * 3];
    b.pos[i * 3 + 1] = a.pos[i * 3 + 1];
    b.pos[i * 3 + 2] = a.pos[i * 3 + 2];
    b.quat[i * 4] = a.quat[i * 4];
    b.quat[i * 4 + 1] = a.quat[i * 4 + 1];
    b.quat[i * 4 + 2] = a.quat[i * 4 + 2];
    b.quat[i * 4 + 3] = a.quat[i * 4 + 3];
    b.fov[i] = a.fov[i];
    b.bank[i] = a.bank[i];
    b.speed[i] = a.speed[i];
  }
  const qa: MutableQ4 = [0, 0, 0, 1];
  const qb: MutableQ4 = [0, 0, 0, 1];
  const qo: MutableQ4 = [0, 0, 0, 1];
  for (let k = 1; k <= blendN; k++) {
    const i = joinIdx + k;
    const w = smootherstep01(k / blendN);
    for (let c = 0; c < 3; c++) b.pos[i * 3 + c] = lerp(a.pos[i * 3 + c], b.pos[i * 3 + c], w);
    for (let c = 0; c < 4; c++) {
      qa[c] = a.quat[i * 4 + c];
      qb[c] = b.quat[i * 4 + c];
    }
    quatSlerp(qa, qb, w, qo);
    // Keep the packed track hemisphere-continuous with the previous sample.
    const p = (i - 1) * 4;
    const dot = qo[0] * b.quat[p] + qo[1] * b.quat[p + 1] + qo[2] * b.quat[p + 2] + qo[3] * b.quat[p + 3];
    const s = dot < 0 ? -1 : 1;
    for (let c = 0; c < 4; c++) b.quat[i * 4 + c] = s * qo[c];
    b.fov[i] = lerp(a.fov[i], b.fov[i], w);
    b.bank[i] = lerp(a.bank[i], b.bank[i], w);
    b.speed[i] = lerp(a.speed[i], b.speed[i], w);
  }

  return { ...next, diagnostics: { ...next.diagnostics, ...motionStats(next) } };
}

/** Recomputes the motion part of TrackDiagnostics after the splice (beat checks stay: no lock sits in the window). */
function motionStats(track: BakedTrack): Partial<TrackDiagnostics> {
  let minSpeed = Infinity;
  let maxSpeed = 0;
  let maxRate = 0;
  let maxRateAt = 0;
  let maxAccel = 0;
  let maxBank = 0;
  let minFov = Infinity;
  let maxFov = -Infinity;
  const qA: MutableQ4 = [0, 0, 0, 1];
  const qB: MutableQ4 = [0, 0, 0, 1];
  for (const s of track.shots) {
    const dt = 1 / s.sampleRate;
    let prevRate = 0;
    for (let i = 0; i < s.count; i++) {
      minSpeed = Math.min(minSpeed, s.speed[i]);
      maxSpeed = Math.max(maxSpeed, s.speed[i]);
      maxBank = Math.max(maxBank, Math.abs(s.bank[i]));
      minFov = Math.min(minFov, s.fov[i]);
      maxFov = Math.max(maxFov, s.fov[i]);
      if (i > 0) {
        for (let c = 0; c < 4; c++) {
          qA[c] = s.quat[(i - 1) * 4 + c];
          qB[c] = s.quat[i * 4 + c];
        }
        const rate = quatAngle(qA, qB) / dt;
        if (rate > maxRate) {
          maxRate = rate;
          maxRateAt = s.tStart + i * dt;
        }
        if (i > 1) maxAccel = Math.max(maxAccel, Math.abs(rate - prevRate) / dt);
        prevRate = rate;
      }
    }
  }
  return {
    minSpeed: Number.isFinite(minSpeed) ? minSpeed : 0,
    maxSpeed,
    maxAngularRateDegS: maxRate * RAD2DEG,
    maxAngularRateAtT: maxRateAt,
    maxAngularAccelRadS2: maxAccel,
    maxBankDeg: maxBank * RAD2DEG,
    minFov: Number.isFinite(minFov) ? minFov : 60,
    maxFov: Number.isFinite(maxFov) ? maxFov : 60,
  };
}
