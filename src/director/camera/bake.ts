/**
 * Track baker & O(1) allocation-free runtime sampler (camera rig plan, wave 5).
 * Runs Layers 1..4 once at fixed 60 Hz per continuous shot into packed Float32Array SOA buffers,
 * computes TrackDiagnostics (beat accuracy, peak angular rate, bank, speed, bake ms), and exposes
 * cut-safe continuous sampling at any trailer time t.
 */
import { applyFeelLayer } from './feel.ts';
import { buildGazeDirections } from './gaze.ts';
import {
  clamp,
  lerp,
  quatAngle,
  quatForward,
  quatSlerp,
  RAD2DEG,
  v3Dot,
  v3Normalize,
} from './math.ts';
import { buildPacingSchedule } from './pacing.ts';
import { buildSpatialPath, sampleAuthoredFov } from './path.ts';
import type {
  BakedShot,
  BakedTrack,
  BeatCheckResult,
  CameraPose,
  CameraRigLayers,
  MutableQ4,
  MutableV3,
  RigPresetName,
  ShotSpec,
  TrackDiagnostics,
  TrackSpec,
} from './types.ts';

export const RIG_PRESETS: Record<RigPresetName, CameraRigLayers> = {
  full: { path: true, pacing: true, gaze: true, feel: true },
  option1: { path: true, pacing: false, gaze: true, feel: true },
  legacy: { path: false, pacing: false, gaze: false, feel: false },
  pathOnly: { path: true, pacing: false, gaze: false, feel: false },
  noFeel: { path: true, pacing: true, gaze: true, feel: false },
};

/** Stable cache key for a layer configuration (pure, deterministic). */
export function rigLayersKey(layers: CameraRigLayers): string {
  const d = layers.feelDetail;
  return [
    layers.path ? 1 : 0,
    layers.pacing ? 1 : 0,
    layers.gaze ? 1 : 0,
    layers.feel ? 1 : 0,
    d?.posSmooth ?? true ? 1 : 0,
    d?.orientSpring ?? true ? 1 : 0,
    d?.angularClamp ?? true ? 1 : 0,
    d?.bank ?? true ? 1 : 0,
    d?.speedFov ?? true ? 1 : 0,
    d?.drift ?? true ? 1 : 0,
    d?.behaviors ?? true ? 1 : 0,
  ].join('');
}

/** Allocates a reusable CameraPose buffer (allocate once in TrailerDirector, zero per-frame garbage). */
export function createCameraPose(): CameraPose {
  return {
    pos: [0, 0, 0],
    quat: [0, 0, 0, 1],
    fov: 62,
    bankRad: 0,
    speed: 0,
    shotIndex: 0,
  };
}

function bakeSingleShot(
  shot: ShotSpec,
  sampleRate: number,
  layers: CameraRigLayers,
  sampleGroundY?: (x: number, z: number) => number,
): BakedShot {
  const wps = shot.waypoints;
  const tStart = wps[0].t;
  const tEnd = wps[wps.length - 1].t;

  // Layer 1: Spatial path P(s)
  const path = buildSpatialPath(wps, layers.path);

  // Layer 2: Arc-length pacing s(t)
  const pacing = buildPacingSchedule(
    path,
    wps,
    shot.dwells ?? [],
    sampleRate,
    layers.pacing,
    shot.pacing,
  );

  const count = pacing.arcLength.length;
  const rawPositions = new Float64Array(count * 3);
  const baseFovs = new Float64Array(count);
  const tmpPos: MutableV3 = [0, 0, 0];

  for (let i = 0; i < count; i++) {
    const t = i === count - 1 ? tEnd : tStart + i / sampleRate;
    if (layers.pacing) {
      path.samplePos(pacing.arcLength[i], tmpPos);
    } else {
      path.sampleAtRawTime(t, tmpPos);
    }
    rawPositions[i * 3] = tmpPos[0];
    rawPositions[i * 3 + 1] = tmpPos[1];
    rawPositions[i * 3 + 2] = tmpPos[2];
    baseFovs[i] = sampleAuthoredFov(wps, t, 60);
  }

  // Layer 3: Gaze direction (flight look-ahead + FocusTargets vs legacy look spline)
  const gaze = buildGazeDirections(
    path,
    wps,
    rawPositions,
    pacing.arcLength,
    pacing.speed,
    shot.focusTargets ?? [],
    shot.zone,
    sampleRate,
    layers.gaze,
    shot.gaze,
    shot.zone === 'meadow' ? sampleGroundY : undefined,
  );

  // Layer 4: Feel (position C2 smoothing, so(3) spring, angular clamp, bank, speed FOV, fBm drift, BeatLocks)
  const feel = applyFeelLayer({
    tStart,
    tEnd,
    sampleRate,
    zone: shot.zone,
    rawPositions,
    desiredDirs: gaze.desiredDirs,
    lockedDirs: gaze.lockedDirs,
    baseFovs,
    speeds: pacing.speed,
    beatLocks: shot.beatLocks ?? [],
    enabled: layers.feel,
    detail: layers.feelDetail,
    overrides: shot.feel,
    behaviors: shot.behaviors,
    fireflyBreath: shot.fireflyBreath,
    sampleGroundY,
    minGroundClearanceM: shot.minGroundClearanceM,
  });

  return {
    id: shot.id,
    zone: shot.zone,
    tStart,
    tEnd,
    sampleRate,
    count,
    pos: feel.pos,
    quat: feel.quat,
    fov: feel.fov,
    bank: feel.bank,
    speed: feel.speed,
  };
}

function sampleBakedShot(shot: BakedShot, shotIndex: number, t: number, out: CameraPose): CameraPose {
  const localT = clamp(t - shot.tStart, 0, shot.tEnd - shot.tStart);
  const f = localT * shot.sampleRate;
  const maxIdx = shot.count - 1;
  const i0 = Math.min(maxIdx, Math.floor(f));
  const i1 = Math.min(maxIdx, i0 + 1);
  const alpha = i0 === i1 ? 0 : f - i0;

  const p = shot.pos;
  const q = shot.quat;
  const p0 = i0 * 3;
  const p1 = i1 * 3;
  out.pos[0] = lerp(p[p0], p[p1], alpha);
  out.pos[1] = lerp(p[p0 + 1], p[p1 + 1], alpha);
  out.pos[2] = lerp(p[p0 + 2], p[p1 + 2], alpha);

  const q0 = i0 * 4;
  const q1 = i1 * 4;
  if (alpha <= 1e-6) {
    out.quat[0] = q[q0];
    out.quat[1] = q[q0 + 1];
    out.quat[2] = q[q0 + 2];
    out.quat[3] = q[q0 + 3];
  } else {
    quatSlerp(
      [q[q0], q[q0 + 1], q[q0 + 2], q[q0 + 3]],
      [q[q1], q[q1 + 1], q[q1 + 2], q[q1 + 3]],
      alpha,
      out.quat,
    );
  }

  out.fov = lerp(shot.fov[i0], shot.fov[i1], alpha);
  out.bankRad = lerp(shot.bank[i0], shot.bank[i1], alpha);
  out.speed = lerp(shot.speed[i0], shot.speed[i1], alpha);
  out.shotIndex = shotIndex;
  return out;
}

/**
 * Bakes a full multi-shot TrackSpec into packed 60 Hz arrays.
 * Deterministic: never touches Math.random or Date; timing metric is informational only (outside samples).
 */
export function bakeCameraTrack(spec: TrackSpec, layers: CameraRigLayers): BakedTrack {
  const sampleRate = spec.sampleRate ?? 60;
  const tBegin = typeof performance !== 'undefined' ? performance.now() : 0;

  const bakedShots: BakedShot[] = spec.shots.map((shot) =>
    bakeSingleShot(shot, sampleRate, layers, spec.sampleGroundY),
  );

  const bakeMs = typeof performance !== 'undefined' ? performance.now() - tBegin : 0;

  const tStart = bakedShots[0].tStart;
  const tEnd = bakedShots[bakedShots.length - 1].tEnd;

  // Cut-safe lookup: at an exact cut boundary t === shot[k].tEnd === shot[k+1].tStart, selects the NEW shot (k+1),
  // matching TrailerDirector's `t < portalT ? meadow : dungeon` rule.
  const sample = (t: number, out: CameraPose): CameraPose => {
    const last = bakedShots.length - 1;
    if (t <= tStart) return sampleBakedShot(bakedShots[0], 0, tStart, out);
    if (t >= tEnd) return sampleBakedShot(bakedShots[last], last, tEnd, out);
    for (let k = 0; k < bakedShots.length; k++) {
      const s = bakedShots[k];
      if (t < s.tEnd || k === last) {
        return sampleBakedShot(s, k, t, out);
      }
    }
    return sampleBakedShot(bakedShots[last], last, tEnd, out);
  };

  // Compute TrackDiagnostics (summary metrics + automated BeatLock verification).
  let totalSamples = 0;
  let memoryBytes = 0;
  let minSpeed = Infinity;
  let maxSpeed = 0;
  let maxAngularRateRadS = 0;
  let maxAngularRateAtT = 0;
  let maxAngularAccelRadS2 = 0;
  let maxBankRad = 0;
  let minFov = Infinity;
  let maxFov = -Infinity;

  const qA: MutableQ4 = [0, 0, 0, 1];
  const qB: MutableQ4 = [0, 0, 0, 1];

  for (let sIdx = 0; sIdx < bakedShots.length; sIdx++) {
    const s = bakedShots[sIdx];
    totalSamples += s.count;
    memoryBytes += s.pos.byteLength + s.quat.byteLength + s.fov.byteLength + s.bank.byteLength + s.speed.byteLength;
    const dt = 1 / s.sampleRate;
    let prevRate = 0;
    for (let i = 0; i < s.count; i++) {
      const sp = s.speed[i];
      if (sp < minSpeed) minSpeed = sp;
      if (sp > maxSpeed) maxSpeed = sp;
      const b = Math.abs(s.bank[i]);
      if (b > maxBankRad) maxBankRad = b;
      const f = s.fov[i];
      if (f < minFov) minFov = f;
      if (f > maxFov) maxFov = f;
      if (i > 0) {
        const i0 = (i - 1) * 4;
        const i1 = i * 4;
        qA[0] = s.quat[i0]; qA[1] = s.quat[i0 + 1]; qA[2] = s.quat[i0 + 2]; qA[3] = s.quat[i0 + 3];
        qB[0] = s.quat[i1]; qB[1] = s.quat[i1 + 1]; qB[2] = s.quat[i1 + 2]; qB[3] = s.quat[i1 + 3];
        const rate = quatAngle(qA, qB) / dt;
        if (rate > maxAngularRateRadS) {
          maxAngularRateRadS = rate;
          maxAngularRateAtT = s.tStart + i * dt;
        }
        if (i > 1) {
          const accel = Math.abs(rate - prevRate) / dt;
          if (accel > maxAngularAccelRadS2) maxAngularAccelRadS2 = accel;
        }
        prevRate = rate;
      }
    }
  }

  // Verify every BeatLock.verifyAt directly against the owning shot (avoiding boundary ambiguity at portalT).
  const beatChecks: BeatCheckResult[] = [];
  const checkPose = createCameraPose();
  const actualFwd: MutableV3 = [0, 0, -1];
  const wantDir: MutableV3 = [0, 0, -1];

  for (let sIdx = 0; sIdx < spec.shots.length; sIdx++) {
    const shotSpec = spec.shots[sIdx];
    const baked = bakedShots[sIdx];
    for (const bl of shotSpec.beatLocks ?? []) {
      const v = bl.verifyAt;
      if (!v) continue;
      sampleBakedShot(baked, sIdx, v.t, checkPose);
      const posErrorM = v.pos
        ? Math.hypot(checkPose.pos[0] - v.pos[0], checkPose.pos[1] - v.pos[1], checkPose.pos[2] - v.pos[2])
        : 0;
      let lookErrorDeg = 0;
      if (v.look) {
        quatForward(checkPose.quat, actualFwd);
        wantDir[0] = v.look[0] - checkPose.pos[0];
        wantDir[1] = v.look[1] - checkPose.pos[1];
        wantDir[2] = v.look[2] - checkPose.pos[2];
        v3Normalize(wantDir, wantDir);
        lookErrorDeg = Math.acos(clamp(v3Dot(actualFwd, wantDir), -1, 1)) * RAD2DEG;
      }
      const fovErrorDeg = v.fov !== undefined ? Math.abs(checkPose.fov - v.fov) : 0;
      const bankDeg = Math.abs(checkPose.bankRad) * RAD2DEG;
      const pass =
        posErrorM <= 0.015 &&
        lookErrorDeg <= 0.25 &&
        fovErrorDeg <= 0.05 &&
        bankDeg <= (v.maxBankDeg ?? 0.05);
      beatChecks.push({ id: bl.id, t: v.t, posErrorM, lookErrorDeg, fovErrorDeg, bankDeg, pass });
    }
  }

  const diagnostics: TrackDiagnostics = {
    trackId: spec.id,
    sampleRate,
    totalSamples,
    memoryBytes,
    bakeMs,
    minSpeed: Number.isFinite(minSpeed) ? minSpeed : 0,
    maxSpeed,
    maxAngularRateDegS: maxAngularRateRadS * RAD2DEG,
    maxAngularRateAtT,
    maxAngularAccelRadS2,
    maxBankDeg: maxBankRad * RAD2DEG,
    minFov: Number.isFinite(minFov) ? minFov : 60,
    maxFov: Number.isFinite(maxFov) ? maxFov : 60,
    beatChecks,
  };

  return {
    id: spec.id,
    tStart,
    tEnd,
    layers: { ...layers, feelDetail: layers.feelDetail ? { ...layers.feelDetail } : undefined },
    shots: bakedShots,
    diagnostics,
    sample,
  };
}
