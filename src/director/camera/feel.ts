/**
 * Layer 4 (Feel):
 *  - Zero-phase bidirectional position micro-smoothing (rounds C1 Catmull-Rom knots to C2 with zero lag)
 *  - Exact analytical critically damped quaternion spring in so(3)
 *  - Soft-knee yaw/pitch angular-velocity & angular-acceleration limiter
 *  - Anticipatory lateral-acceleration aerodynamic bank spring (attenuated during lateral orbits)
 *  - Speed-coupled FOV breathing spring
 *  - Deterministic seeded 3-octave quintic fBm hover/flight drift
 *  - Exact BeatLock masking guaranteeing 0.000 m / 0.000 deg error at pinned beats.
 */
import { createBehaviorOffset, evaluateShotBehaviors } from './behaviors.ts';
import {
  asymmetricWindow,
  clamp,
  DEG2RAD,
  fbm1D,
  lerp,
  lookRotation,
  quatConj,
  quatForward,
  quatFromAxisAngle,
  quatMul,
  quatNormalize,
  quatRotateVec,
  quatSlerp,
  quatToRotVec,
  rotVecToQuat,
  smootherstep01,
  softLimit,
  stepQuatSpring,
  stepScalarSpring,
  type QuatSpringState,
  type ScalarSpringState,
} from './math.ts';
import type {
  BeatLock,
  CameraBehavior,
  FeelDetailFlags,
  FeelParams,
  FireflyBreathParams,
  MutableQ4,
  MutableV3,
} from './types.ts';

export const DEFAULT_MEADOW_FEEL_PARAMS: FeelParams = {
  posSmoothTauS: 0.11,
  orientOmega: 8.5,
  maxYawRate: 1.15,
  maxPitchRate: 0.78,
  maxAngAccel: 4.2,
  bankLeadS: 0.12,
  bankLatAccelRef: 8.5,
  maxBankRad: 0.105,
  bankOmega: 6.0,
  fovCruiseSpeed: 8.5,
  fovSpeedGain: 2.6,
  fovDeltaMin: -1.5,
  fovDeltaMax: 2.8,
  fovFloor: 50.0,
  fovCeiling: 65.5,
  fovOmega: 4.5,
  driftSeed: 1337,
  driftFreqHz: 0.34,
  driftPosAmp: [0.13, 0.17, 0.13],
  driftRotDeg: [0.38, 0.32, 0.22],
  driftScale: 1.0,
};

export const DEFAULT_DUNGEON_FEEL_PARAMS: FeelParams = {
  ...DEFAULT_MEADOW_FEEL_PARAMS,
  posSmoothTauS: 0.07,
  orientOmega: 9.5,
  maxYawRate: 1.15,
  maxPitchRate: 0.75,
  maxAngAccel: 4.4,
  bankLeadS: 0.1,
  bankLatAccelRef: 7.5,
  maxBankRad: 0.082,
  bankOmega: 6.5,
  fovCruiseSpeed: 7.0,
  fovSpeedGain: 2.0,
  fovDeltaMin: -1.2,
  fovDeltaMax: 2.0,
  fovFloor: 53.0,
  fovCeiling: 66.0,
  driftSeed: 2777,
  driftFreqHz: 0.32,
  driftPosAmp: [0.06, 0.08, 0.06],
  driftRotDeg: [0.22, 0.2, 0.14],
  driftScale: 0.45,
};

export interface FeelInputs {
  readonly tStart: number;
  readonly tEnd: number;
  readonly sampleRate: number;
  readonly zone: 'meadow' | 'dungeon';
  readonly rawPositions: Float64Array;
  readonly desiredDirs: Float64Array;
  readonly lockedDirs: Float64Array;
  readonly baseFovs: Float64Array;
  readonly speeds: Float64Array;
  readonly beatLocks: readonly BeatLock[];
  readonly enabled: boolean;
  readonly detail?: FeelDetailFlags;
  readonly overrides?: Partial<FeelParams>;
  readonly behaviors?: readonly CameraBehavior[];
  readonly fireflyBreath?: FireflyBreathParams;
  readonly sampleGroundY?: (x: number, z: number) => number;
  readonly minGroundClearanceM?: number;
}

export interface FeelOutputs {
  readonly pos: Float32Array;
  readonly quat: Float32Array;
  readonly fov: Float32Array;
  readonly bank: Float32Array;
  readonly speed: Float32Array;
}

interface ChannelLocks {
  pos: Float64Array;
  gaze: Float64Array;
  bank: Float64Array;
  fov: Float64Array;
  drift: Float64Array;
}

function buildChannelLocks(
  count: number,
  tStart: number,
  tEnd: number,
  sampleRate: number,
  beatLocks: readonly BeatLock[],
): ChannelLocks {
  const pos = new Float64Array(count);
  const gaze = new Float64Array(count);
  const bank = new Float64Array(count);
  const fov = new Float64Array(count);
  const drift = new Float64Array(count);

  for (let i = 0; i < count; i++) {
    const t = i === count - 1 ? tEnd : tStart + i / sampleRate;
    for (let k = 0; k < beatLocks.length; k++) {
      const bl = beatLocks[k];
      const w = asymmetricWindow(t, bl.tStart, bl.tEnd, bl.rampIn, bl.rampOut);
      if (w <= 0) continue;
      const ch = bl.channels;
      if ((ch?.pos ?? true) && w > pos[i]) pos[i] = w;
      if ((ch?.gaze ?? true) && w > gaze[i]) gaze[i] = w;
      if ((ch?.bank ?? true) && w > bank[i]) bank[i] = w;
      if ((ch?.fov ?? true) && w > fov[i]) fov[i] = w;
      if ((ch?.drift ?? true) && w > drift[i]) drift[i] = w;
    }
  }
  return { pos, gaze, bank, fov, drift };
}

/**
 * Zero-phase bidirectional exponential filter (`filtfilt`) on 3D positions.
 * Rounds C1 spline curvature jumps into C2 arcs with ZERO phase lag; endpoints & locked beats stay exact.
 */
function smoothPositionsZeroPhase(
  raw: Float64Array,
  posLocks: Float64Array,
  sampleRate: number,
  tauS: number,
): Float64Array {
  const count = posLocks.length;
  const out = new Float64Array(raw.length);
  out.set(raw);
  if (tauS <= 1e-4 || count < 4) return out;

  const dt = 1 / sampleRate;
  // Two-pass forward+backward filter uses half tau per pass so total effective impulse width equals tauS.
  const alpha = 1 - Math.exp(-dt / Math.max(dt * 0.5, tauS * 0.5));
  const fwd = new Float64Array(raw.length);
  const bwd = new Float64Array(raw.length);

  for (let axis = 0; axis < 3; axis++) {
    let acc = raw[axis];
    fwd[axis] = acc;
    for (let i = 1; i < count; i++) {
      acc += (raw[i * 3 + axis] - acc) * alpha;
      fwd[i * 3 + axis] = acc;
    }
    acc = fwd[(count - 1) * 3 + axis];
    bwd[(count - 1) * 3 + axis] = acc;
    for (let i = count - 2; i >= 0; i--) {
      acc += (fwd[i * 3 + axis] - acc) * alpha;
      bwd[i * 3 + axis] = acc;
    }
  }

  // Blend smoothed positions with raw spline under BeatLock + shot-endpoint anchor ramp (0.25 s).
  const edgeSteps = Math.max(1, Math.round(0.25 * sampleRate));
  for (let i = 0; i < count; i++) {
    const edgeA = smootherstep01(i / edgeSteps);
    const edgeB = smootherstep01((count - 1 - i) / edgeSteps);
    const allow = (1 - posLocks[i]) * Math.min(edgeA, edgeB);
    out[i * 3] = lerp(raw[i * 3], bwd[i * 3], allow);
    out[i * 3 + 1] = lerp(raw[i * 3 + 1], bwd[i * 3 + 1], allow);
    out[i * 3 + 2] = lerp(raw[i * 3 + 2], bwd[i * 3 + 2], allow);
  }
  return out;
}

/** Runs Layer 4 over a single shot's pre-baked positions, gaze directions, and base FOVs. */
export function applyFeelLayer(input: FeelInputs): FeelOutputs {
  const { tStart, tEnd, sampleRate, zone, rawPositions, desiredDirs, lockedDirs, baseFovs, speeds, beatLocks } = input;
  const count = speeds.length;
  const dt = 1 / sampleRate;

  const baseParams = zone === 'meadow' ? DEFAULT_MEADOW_FEEL_PARAMS : DEFAULT_DUNGEON_FEEL_PARAMS;
  const p: FeelParams = { ...baseParams, ...input.overrides };

  const usePosSmooth = input.enabled && (input.detail?.posSmooth ?? true);
  const useOrientSpring = input.enabled && (input.detail?.orientSpring ?? true);
  const useAngularClamp = input.enabled && (input.detail?.angularClamp ?? true);
  const useBank = input.enabled && (input.detail?.bank ?? true);
  const useSpeedFov = input.enabled && (input.detail?.speedFov ?? true);
  const useDrift = input.enabled && (input.detail?.drift ?? true);
  const hasBehaviors = (input.behaviors !== undefined && input.behaviors.length > 0) || input.fireflyBreath !== undefined;
  const useBehaviors = input.enabled && (input.detail?.behaviors ?? true) && hasBehaviors;

  const locks = buildChannelLocks(count, tStart, tEnd, sampleRate, beatLocks);

  // 1. Position: optional zero-phase smoothing, then deterministic multi-octave fBm translational drift.
  const smoothPos = usePosSmooth
    ? smoothPositionsZeroPhase(rawPositions, locks.pos, sampleRate, p.posSmoothTauS)
    : rawPositions;

  // Compute velocities & accelerations of the smoothed flight path (for aerodynamic banking & drift modulation).
  const vel = new Float64Array(count * 3);
  const acc = new Float64Array(count * 3);
  for (let i = 0; i < count; i++) {
    const i0 = Math.max(0, i - 1);
    const i1 = Math.min(count - 1, i + 1);
    const span = Math.max(dt, (i1 - i0) * dt);
    vel[i * 3] = (smoothPos[i1 * 3] - smoothPos[i0 * 3]) / span;
    vel[i * 3 + 1] = (smoothPos[i1 * 3 + 1] - smoothPos[i0 * 3 + 1]) / span;
    vel[i * 3 + 2] = (smoothPos[i1 * 3 + 2] - smoothPos[i0 * 3 + 2]) / span;
  }
  for (let i = 0; i < count; i++) {
    const i0 = Math.max(0, i - 1);
    const i1 = Math.min(count - 1, i + 1);
    const span = Math.max(dt, (i1 - i0) * dt);
    acc[i * 3] = (vel[i1 * 3] - vel[i0 * 3]) / span;
    acc[i * 3 + 1] = (vel[i1 * 3 + 1] - vel[i0 * 3 + 1]) / span;
    acc[i * 3 + 2] = (vel[i1 * 3 + 2] - vel[i0 * 3 + 2]) / span;
  }

  const outPos = new Float32Array(count * 3);
  const outQuat = new Float32Array(count * 4);
  const outFov = new Float32Array(count);
  const outBank = new Float32Array(count);
  const outSpeed = new Float32Array(count);

  // Pre-build initial orientation quaternion at i = 0
  const initDir: MutableV3 = [
    locks.gaze[0] >= 0.999 ? lockedDirs[0] : desiredDirs[0],
    locks.gaze[0] >= 0.999 ? lockedDirs[1] : desiredDirs[1],
    locks.gaze[0] >= 0.999 ? lockedDirs[2] : desiredDirs[2],
  ];
  const initQuat: MutableQ4 = [0, 0, 0, 1];
  lookRotation(initDir, initQuat);

  const orientState: QuatSpringState = {
    q: [initQuat[0], initQuat[1], initQuat[2], initQuat[3]],
    w: [0, 0, 0],
  };
  let prevYawRate = 0;
  let prevPitchRate = 0;

  const bankSpring: ScalarSpringState = { x: 0, v: 0 };
  const fovSpring: ScalarSpringState = { x: 0, v: 0 };

  // Scratch vectors/quaternions for the bake loop
  const qTarget: MutableQ4 = [0, 0, 0, 1];
  const qLocked: MutableQ4 = [0, 0, 0, 1];
  const qPrev: MutableQ4 = [0, 0, 0, 1];
  const qConjPrev: MutableQ4 = [0, 0, 0, 1];
  const qDelta: MutableQ4 = [0, 0, 0, 1];
  const qStep: MutableQ4 = [0, 0, 0, 1];
  const qLevel: MutableQ4 = [0, 0, 0, 1];
  const qDrift: MutableQ4 = [0, 0, 0, 1];
  const qDriftYaw: MutableQ4 = [0, 0, 0, 1];
  const qDriftPitch: MutableQ4 = [0, 0, 0, 1];
  const qRoll: MutableQ4 = [0, 0, 0, 1];
  const qFinal: MutableQ4 = [0, 0, 0, 1];
  const qPrevStored: MutableQ4 = [initQuat[0], initQuat[1], initQuat[2], initQuat[3]];

  const rotVec: MutableV3 = [0, 0, 0];
  const camRight: MutableV3 = [1, 0, 0];
  const camFwd: MutableV3 = [0, 0, -1];
  const clampedOmega: MutableV3 = [0, 0, 0];
  const stepVec: MutableV3 = [0, 0, 0];
  const tmpDesiredDir: MutableV3 = [0, 0, -1];
  const tmpLockedDir: MutableV3 = [0, 0, -1];
  const UNIT_X: MutableV3 = [1, 0, 0];
  const behOut = useBehaviors ? createBehaviorOffset() : null;
  const behPosScratch: MutableV3 = [0, 0, 0];
  const behRight: MutableV3 = [1, 0, 0];
  const behFwd: MutableV3 = [0, 0, -1];

  const bankLeadSteps = Math.max(0, Math.round(p.bankLeadS * sampleRate));
  const minClear = input.minGroundClearanceM ?? 0;

  for (let i = 0; i < count; i++) {
    const t = i === count - 1 ? tEnd : tStart + i / sampleRate;
    const speedI = speeds[i];
    outSpeed[i] = speedI;

    // 2. Translational multi-octave fBm drift (richer on hovers, subtler on fast swoops, 0 at BeatLocks).
    const driftMask = useDrift ? (1 - locks.drift[i]) * p.driftScale : 0;
    let px = smoothPos[i * 3];
    let py = smoothPos[i * 3 + 1];
    let pz = smoothPos[i * 3 + 2];
    if (driftMask > 1e-5) {
      // Hover boost: 1.0x at hover, eases down to 0.55x at fast cruise (> 12 m/s).
      const hoverScale = lerp(1.0, 0.55, clamp(speedI / 12.0, 0, 1));
      const amp = driftMask * hoverScale;
      const ft = t * p.driftFreqHz;
      px += fbm1D(ft, p.driftSeed + 11) * p.driftPosAmp[0] * amp;
      py += fbm1D(ft * 1.13, p.driftSeed + 29) * p.driftPosAmp[1] * amp;
      pz += fbm1D(ft * 0.91, p.driftSeed + 53) * p.driftPosAmp[2] * amp;
      // Ground safety clamp so downward buoyancy drift never dips below terrain clearance inside the island.
      if (zone === 'meadow' && input.sampleGroundY && minClear > 0 && Math.abs(px) < 58 && Math.abs(pz) < 58) {
        const floorY = input.sampleGroundY(px, pz) + minClear;
        if (py < floorY) py = floorY;
      }
    }
    outPos[i * 3] = px;
    outPos[i * 3 + 1] = py;
    outPos[i * 3 + 2] = pz;

    // 3. Orientation: target quaternion + so(3) critically damped spring + soft-knee rate/accel clamp + BeatLock.
    tmpDesiredDir[0] = desiredDirs[i * 3];
    tmpDesiredDir[1] = desiredDirs[i * 3 + 1];
    tmpDesiredDir[2] = desiredDirs[i * 3 + 2];
    tmpLockedDir[0] = lockedDirs[i * 3];
    tmpLockedDir[1] = lockedDirs[i * 3 + 1];
    tmpLockedDir[2] = lockedDirs[i * 3 + 2];
    lookRotation(tmpDesiredDir, qTarget);
    lookRotation(tmpLockedDir, qLocked);

    if (i === 0) {
      quatSlerp(qTarget, qLocked, locks.gaze[0], qLevel);
      orientState.q[0] = qLevel[0];
      orientState.q[1] = qLevel[1];
      orientState.q[2] = qLevel[2];
      orientState.q[3] = qLevel[3];
    } else if (!useOrientSpring && !useAngularClamp) {
      quatSlerp(qTarget, qLocked, locks.gaze[i], qLevel);
      orientState.q[0] = qLevel[0];
      orientState.q[1] = qLevel[1];
      orientState.q[2] = qLevel[2];
      orientState.q[3] = qLevel[3];
    } else {
      qPrev[0] = orientState.q[0];
      qPrev[1] = orientState.q[1];
      qPrev[2] = orientState.q[2];
      qPrev[3] = orientState.q[3];

      // Pre-blend target toward locked target inside BeatLock ramps so the spring aims cleanly at the beat.
      if (locks.gaze[i] > 0) {
        quatSlerp(qTarget, qLocked, locks.gaze[i], qTarget);
      }

      if (useOrientSpring) {
        stepQuatSpring(orientState, qTarget, p.orientOmega, dt);
      } else {
        orientState.q[0] = qTarget[0];
        orientState.q[1] = qTarget[1];
        orientState.q[2] = qTarget[2];
        orientState.q[3] = qTarget[3];
      }

      if (useAngularClamp && locks.gaze[i] < 0.999) {
        quatConj(qPrev, qConjPrev);
        quatMul(orientState.q, qConjPrev, qDelta);
        quatToRotVec(qDelta, rotVec);
        const wx = rotVec[0] / dt;
        const wy = rotVec[1] / dt;
        const wz = rotVec[2] / dt;

        // Project onto world +Y (yaw) and camera local +X (pitch); discard twist around forward to eliminate roll holonomy.
        quatRotateVec(qPrev, UNIT_X, camRight);
        let yawRate = wy;
        let pitchRate = wx * camRight[0] + wy * camRight[1] + wz * camRight[2];

        // Angular acceleration cap
        const maxDv = p.maxAngAccel * dt;
        yawRate = clamp(yawRate, prevYawRate - maxDv, prevYawRate + maxDv);
        pitchRate = clamp(pitchRate, prevPitchRate - maxDv, prevPitchRate + maxDv);

        // Soft-knee angular rate ceiling (linear up to 80%, smooth tanh to 100%)
        yawRate = softLimit(yawRate, p.maxYawRate, 0.8);
        pitchRate = softLimit(pitchRate, p.maxPitchRate, 0.8);

        prevYawRate = yawRate;
        prevPitchRate = pitchRate;

        clampedOmega[0] = camRight[0] * pitchRate;
        clampedOmega[1] = yawRate + camRight[1] * pitchRate;
        clampedOmega[2] = camRight[2] * pitchRate;

        stepVec[0] = clampedOmega[0] * dt;
        stepVec[1] = clampedOmega[1] * dt;
        stepVec[2] = clampedOmega[2] * dt;
        rotVecToQuat(stepVec, qStep);
        quatMul(qStep, qPrev, qLevel);
        // Re-orthonormalize against world up so horizon stays strictly level before banking
        quatForward(qLevel, camFwd);
        lookRotation(camFwd, qLevel);

        orientState.q[0] = qLevel[0];
        orientState.q[1] = qLevel[1];
        orientState.q[2] = qLevel[2];
        orientState.q[3] = qLevel[3];
        orientState.w[0] = clampedOmega[0];
        orientState.w[1] = clampedOmega[1];
        orientState.w[2] = clampedOmega[2];
      } else {
        // Re-level horizon after unclamped spring
        quatForward(orientState.q, camFwd);
        lookRotation(camFwd, qLevel);
        orientState.q[0] = qLevel[0];
        orientState.q[1] = qLevel[1];
        orientState.q[2] = qLevel[2];
        orientState.q[3] = qLevel[3];
        prevYawRate = orientState.w[1];
        prevPitchRate = 0;
      }

      // Exact BeatLock convergence (guarantees 0.000 deg error when locks.gaze[i] === 1).
      if (locks.gaze[i] > 0) {
        quatSlerp(qLevel, qLocked, locks.gaze[i], qLevel);
        orientState.q[0] = qLevel[0];
        orientState.q[1] = qLevel[1];
        orientState.q[2] = qLevel[2];
        orientState.q[3] = qLevel[3];
        const damp = 1 - locks.gaze[i];
        orientState.w[0] *= damp;
        orientState.w[1] *= damp;
        orientState.w[2] *= damp;
        prevYawRate *= damp;
        prevPitchRate *= damp;
      }
    }

    // 3b. Optional additive creature behaviors (zero-cost bypass when shot authors none).
    let behYawRad = 0;
    let behPitchRad = 0;
    let behRollRad = 0;
    let behFovDelta = 0;
    if (behOut) {
      behPosScratch[0] = px;
      behPosScratch[1] = py;
      behPosScratch[2] = pz;
      evaluateShotBehaviors(t, speedI, behPosScratch, qLevel, input.behaviors, input.fireflyBreath, behOut);

      const posAllow = 1 - locks.pos[i];
      if (posAllow > 1e-5 && (behOut.rightM !== 0 || behOut.upM !== 0 || behOut.fwdM !== 0)) {
        quatRotateVec(qLevel, UNIT_X, behRight);
        quatForward(qLevel, behFwd);
        px += (behRight[0] * behOut.rightM + behFwd[0] * behOut.fwdM) * posAllow;
        py += (behRight[1] * behOut.rightM + behOut.upM + behFwd[1] * behOut.fwdM) * posAllow;
        pz += (behRight[2] * behOut.rightM + behFwd[2] * behOut.fwdM) * posAllow;
        if (zone === 'meadow' && input.sampleGroundY && minClear > 0 && Math.abs(px) < 58 && Math.abs(pz) < 58) {
          const floorY = input.sampleGroundY(px, pz) + minClear;
          if (py < floorY) py = floorY;
        }
        outPos[i * 3] = px;
        outPos[i * 3 + 1] = py;
        outPos[i * 3 + 2] = pz;
      }

      const gazeAllow = 1 - locks.gaze[i];
      behYawRad = behOut.yawRad * gazeAllow;
      behPitchRad = behOut.pitchRad * gazeAllow;
      behRollRad = behOut.rollRad * (1 - locks.bank[i]);
      behFovDelta = behOut.fovDeltaDeg * (1 - locks.fov[i]);
    }

    // 4. Micro-gaze drift (subtle yaw/pitch/roll organic breathing, 0 at BeatLocks) + behavior glance/flinch.
    let driftRollRad = 0;
    if (driftMask > 1e-5 || behYawRad !== 0 || behPitchRad !== 0) {
      let dYaw = behYawRad;
      let dPitch = behPitchRad;
      if (driftMask > 1e-5) {
        const ft = t * (p.driftFreqHz * 0.85);
        dYaw += fbm1D(ft, p.driftSeed + 97) * p.driftRotDeg[0] * DEG2RAD * driftMask;
        dPitch += fbm1D(ft * 1.19, p.driftSeed + 131) * p.driftRotDeg[1] * DEG2RAD * driftMask;
        driftRollRad = fbm1D(ft * 0.77, p.driftSeed + 173) * p.driftRotDeg[2] * DEG2RAD * driftMask;
      }
      quatFromAxisAngle(0, 1, 0, dYaw, qDriftYaw);
      quatFromAxisAngle(1, 0, 0, dPitch, qDriftPitch);
      quatMul(qDriftYaw, qDriftPitch, qDrift);
      quatMul(qLevel, qDrift, qFinal);
    } else {
      qFinal[0] = qLevel[0];
      qFinal[1] = qLevel[1];
      qFinal[2] = qLevel[2];
      qFinal[3] = qLevel[3];
    }

    // 5. Aerodynamic bank roll from anticipatory lateral centripetal acceleration + spring.
    let bankRad = 0;
    if (useBank) {
      const leadIdx = Math.min(count - 1, i + bankLeadSteps);
      const vx = vel[leadIdx * 3];
      const vz = vel[leadIdx * 3 + 2];
      const ax = acc[leadIdx * 3];
      const az = acc[leadIdx * 3 + 2];
      const vXZ = Math.hypot(vx, vz);
      // Signed lateral acceleration: negative on left turns -> positive bankRad (left wing down).
      const aLat = vXZ > 0.35 ? (vx * az - vz * ax) / vXZ : 0;
      const speedGate = clamp(vXZ / 4.5, 0, 1);

      // Attenuate banking during lateral parallax/orbit shots (where gaze points sideways across velocity).
      quatForward(qLevel, camFwd);
      const fwdXZLen = Math.hypot(camFwd[0], camFwd[2]);
      const align =
        vXZ > 0.35 && fwdXZLen > 1e-4
          ? clamp((camFwd[0] * vx + camFwd[2] * vz) / (fwdXZLen * vXZ), 0, 1)
          : 1;
      const orbitGate = lerp(0.25, 1.0, align * align);

      const rawTargetBank = p.maxBankRad * Math.tanh(-aLat / Math.max(0.5, p.bankLatAccelRef)) * speedGate * orbitGate;
      const targetBank = rawTargetBank * (1 - locks.bank[i]);
      stepScalarSpring(bankSpring, targetBank, p.bankOmega, dt);
      bankRad = clamp(bankSpring.x * (1 - locks.bank[i]), -p.maxBankRad, p.maxBankRad);
    } else {
      bankSpring.x = 0;
      bankSpring.v = 0;
    }

    if (behRollRad !== 0) {
      bankRad = clamp(bankRad + behRollRad, -p.maxBankRad, p.maxBankRad);
    }

    const totalRoll = bankRad + driftRollRad * (1 - locks.bank[i]);
    if (Math.abs(totalRoll) > 1e-7) {
      quatFromAxisAngle(0, 0, 1, totalRoll, qRoll);
      quatMul(qFinal, qRoll, qFinal);
      quatNormalize(qFinal);
    }
    outBank[i] = bankRad;

    // Enforce hemisphere continuity with previous sample so runtime slerp/nlerp never takes the long arc.
    if (i > 0) {
      const dot =
        qFinal[0] * qPrevStored[0] +
        qFinal[1] * qPrevStored[1] +
        qFinal[2] * qPrevStored[2] +
        qFinal[3] * qPrevStored[3];
      if (dot < 0) {
        qFinal[0] = -qFinal[0];
        qFinal[1] = -qFinal[1];
        qFinal[2] = -qFinal[2];
        qFinal[3] = -qFinal[3];
      }
    }
    qPrevStored[0] = qFinal[0];
    qPrevStored[1] = qFinal[1];
    qPrevStored[2] = qFinal[2];
    qPrevStored[3] = qFinal[3];

    outQuat[i * 4] = qFinal[0];
    outQuat[i * 4 + 1] = qFinal[1];
    outQuat[i * 4 + 2] = qFinal[2];
    outQuat[i * 4 + 3] = qFinal[3];

    // 6. Speed-coupled FOV breathing spring (0 delta inside BeatLocks).
    let fovDelta = 0;
    if (useSpeedFov) {
      const speedNorm = (speedI - p.fovCruiseSpeed) / Math.max(1.0, p.fovCruiseSpeed);
      const rawDelta = clamp(speedNorm * p.fovSpeedGain, p.fovDeltaMin, p.fovDeltaMax);
      stepScalarSpring(fovSpring, rawDelta * (1 - locks.fov[i]), p.fovOmega, dt);
      fovDelta = fovSpring.x * (1 - locks.fov[i]);
    } else {
      fovSpring.x = 0;
      fovSpring.v = 0;
    }
    if (behFovDelta !== 0) {
      fovDelta += behFovDelta;
    }
    const fovOut = locks.fov[i] >= 0.999
      ? baseFovs[i]
      : clamp(baseFovs[i] + fovDelta, p.fovFloor, p.fovCeiling);
    outFov[i] = fovOut;
  }

  return {
    pos: outPos,
    quat: outQuat,
    fov: outFov,
    bank: outBank,
    speed: outSpeed,
  };
}
