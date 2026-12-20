/**
 * Additive living-creature behaviors evaluated inside Layer 4 (Feel):
 *  - hover-inspect: buoyant figure-8 hover weave with curious head-tilt and micro-FOV lean-in
 *  - curious-glance: world-subject attention flick with underdamped arrival overshoot & settle
 *  - hesitate: asymmetric check-and-commit hover breath before a decision (e.g. portal)
 *  - startle: C2-onset damped-spring recoil or golden-burst buoyant shockwave
 *  - fireflyBreath: speed-coupled non-periodic multi-harmonic hovering buoyancy cadence
 *
 * Pure, deterministic, zero allocations in the 60 Hz sample loop, and completely dormant unless
 * explicitly authored on a ShotSpec.
 */
import {
  asymmetricWindow,
  clamp,
  DEG2RAD,
  lerp,
  quatForward,
  quatRotateVec,
  smootherstep01,
  smoothstep01,
  softLimit,
  v3Dot,
} from './math.ts';
import type {
  CameraBehavior,
  FireflyBreathParams,
  MutableV3,
  Q4,
  V3,
} from './types.ts';

/** Camera-relative translational, angular, and FOV offsets accumulated for one 60 Hz sample. */
export interface BehaviorOffset {
  rightM: number;
  upM: number;
  fwdM: number;
  yawRad: number;
  pitchRad: number;
  rollRad: number;
  fovDeltaDeg: number;
}

/** Allocates a reusable BehaviorOffset accumulator (reused per sample during baking). */
export function createBehaviorOffset(): BehaviorOffset {
  return {
    rightM: 0,
    upM: 0,
    fwdM: 0,
    yawRad: 0,
    pitchRad: 0,
    rollRad: 0,
    fovDeltaDeg: 0,
  };
}

/**
 * C2-onset damped impulse kernel over u in [0, 1]:
 * f(0) = f'(0) = f''(0) = 0, reaches peak 1.0 at u = peakFrac, then decays smoothly to exact 0 at u = 1.
 */
function c2Impulse(u: number, peakFrac: number, ringAmp: number): number {
  if (u <= 0 || u >= 1) return 0;
  const p = clamp(peakFrac, 0.12, 0.75);
  const r = u / p;
  const base = r * r * r * Math.exp(3 * (1 - r));
  let ring = 1;
  if (ringAmp > 0 && u > p) {
    const post = (u - p) / Math.max(0.05, 1 - p);
    ring = 1 + ringAmp * Math.sin(post * Math.PI * 2.5) * Math.exp(-3.2 * post);
  }
  // C2 tail taper guarantees exact 0 value, slope, and curvature at u = 1.
  const tail = 1 - smootherstep01((u - 0.72) / 0.28);
  return base * ring * tail;
}

/**
 * C2 asymmetric bell curve over u in [0, 1] peaking at 1.0 at u = peakFrac.
 * Used for natural hesitation breaths (brisk check, smooth release into commitment).
 */
function asymmetricBell(u: number, peakFrac: number): number {
  if (u <= 0 || u >= 1) return 0;
  const p = clamp(peakFrac, 0.15, 0.85);
  if (u <= p) return smootherstep01(u / p);
  return 1 - smootherstep01((u - p) / (1 - p));
}

const SCRATCH_RIGHT: MutableV3 = [1, 0, 0];
const SCRATCH_UP: MutableV3 = [0, 1, 0];
const SCRATCH_FWD: MutableV3 = [0, 0, -1];
const UNIT_X: V3 = [1, 0, 0];
const UNIT_Y: V3 = [0, 1, 0];

/**
 * Evaluates all active behaviors and speed-coupled firefly breathing at trailer time t.
 * Writes camera-relative offsets into `out` (zero heap allocations per sample).
 */
export function evaluateShotBehaviors(
  t: number,
  speed: number,
  camPos: V3,
  qLevel: Q4,
  behaviors: readonly CameraBehavior[] | undefined,
  breath: FireflyBreathParams | undefined,
  out: BehaviorOffset,
): BehaviorOffset {
  out.rightM = 0;
  out.upM = 0;
  out.fwdM = 0;
  out.yawRad = 0;
  out.pitchRad = 0;
  out.rollRad = 0;
  out.fovDeltaDeg = 0;

  // 1. Speed-coupled non-periodic firefly buoyancy & hover breath cadence.
  if (breath) {
    let gate = 1;
    if (breath.activeAfterT !== undefined) {
      const ramp = Math.max(1e-3, breath.rampInS ?? 0.6);
      gate = smootherstep01((t - breath.activeAfterT) / ramp);
    }
    if (gate > 1e-5) {
      const cruiseSpd = Math.max(1.0, breath.cruiseSpeed ?? 11.0);
      const hoverFactor = lerp(1.0, breath.cruiseScale ?? 0.28, smoothstep01(speed / cruiseSpd));
      const amp = gate * hoverFactor;

      const f0 = breath.baseFreqHz ?? 0.37;
      const seed = breath.seed ?? 71;
      const w0 = Math.PI * 2 * f0;
      // Golden-ratio irrational overtones (1, phi, phi^2) prevent mechanical periodic loops.
      const p1 = t * w0 + seed * 0.17;
      const p2 = t * w0 * 1.618034 + seed * 0.43;
      const p3 = t * w0 * 2.618034 + seed * 0.79;

      const rawVert = 0.56 * Math.sin(p1) + 0.30 * Math.sin(p2) + 0.14 * Math.sin(p3);
      // Asymmetric wingbeat buoyancy: slightly brisker rise, softer buoyant pause near the crest.
      const bias = clamp(breath.liftBias ?? 0.22, 0, 0.4);
      const shapedVert = rawVert + bias * (1 - rawVert * rawVert) * 0.5;
      const rawSide = 0.60 * Math.cos(p1 * 0.78 + 1.1) + 0.40 * Math.sin(p2 * 0.89 + 2.4);
      const rawFwd = 0.65 * Math.sin(p1 * 0.62 + 0.7) + 0.35 * Math.cos(p2 * 0.73 + 1.9);

      out.upM += shapedVert * breath.upAmpM * amp;
      out.rightM += rawSide * breath.sideAmpM * amp;
      if (breath.fwdAmpM) out.fwdM += rawFwd * breath.fwdAmpM * amp;
      if (breath.fovAmpDeg) {
        out.fovDeltaDeg += (0.65 * Math.sin(p1 * 0.55 + 0.4) + 0.35 * Math.cos(p2 * 0.61)) * breath.fovAmpDeg * amp;
      }
    }
  }

  if (!behaviors || behaviors.length === 0) return out;

  // Lazy camera basis for curious-glance world projections.
  let basisReady = false;

  for (let i = 0; i < behaviors.length; i++) {
    const b = behaviors[i];

    if (b.kind === 'hover-inspect') {
      const env = asymmetricWindow(t, b.tStart, b.tEnd, b.fadeIn, b.fadeOut);
      if (env <= 1e-5) continue;
      const span = Math.max(0.25, b.tEnd - b.tStart);
      const cycles = b.cycles ?? 1.0;
      const phase = ((t - b.tStart) / span) * Math.PI * 2 * cycles + (b.phaseRad ?? 0);
      // Lissajous figure-8 weave: horizontal 1x sine, vertical 2x sine for natural insect hover-inspection.
      if (b.rightAmpM) out.rightM += Math.sin(phase) * b.rightAmpM * env;
      if (b.upAmpM) out.upM += (0.65 * Math.sin(phase * 2.0 + 0.35) + 0.35 * Math.cos(phase)) * b.upAmpM * env;
      if (b.fwdAmpM) out.fwdM += Math.sin(phase - 0.8) * b.fwdAmpM * env;
      if (b.tiltDeg) out.rollRad += b.tiltDeg * DEG2RAD * env;
      if (b.fovDeltaDeg) out.fovDeltaDeg += b.fovDeltaDeg * env;
      continue;
    }

    if (b.kind === 'hesitate') {
      const u = (t - b.tStart) / Math.max(0.1, b.duration);
      if (u <= 0 || u >= 1) continue;
      const env = asymmetricBell(u, b.peakFrac ?? 0.45);
      if (env <= 1e-5) continue;
      if (b.backM) out.fwdM -= b.backM * env;
      if (b.upM) out.upM += b.upM * env;
      if (b.rightM) out.rightM += b.rightM * env;
      if (b.tiltDeg) out.rollRad += b.tiltDeg * DEG2RAD * env;
      if (b.pitchDeg) out.pitchRad += b.pitchDeg * DEG2RAD * env;
      if (b.fovDeltaDeg) out.fovDeltaDeg += b.fovDeltaDeg * env;
      continue;
    }

    if (b.kind === 'startle') {
      const u = (t - b.tStart) / Math.max(0.1, b.duration);
      if (u <= 0 || u >= 1) continue;
      const env = c2Impulse(u, b.peakFrac ?? 0.24, b.ringAmp ?? 0.1);
      if (Math.abs(env) <= 1e-5) continue;
      if (b.backM) out.fwdM -= b.backM * env;
      if (b.upM) out.upM += b.upM * env;
      if (b.rightM) out.rightM += b.rightM * env;
      if (b.yawDeg) out.yawRad += b.yawDeg * DEG2RAD * env;
      if (b.pitchDeg) out.pitchRad += b.pitchDeg * DEG2RAD * env;
      if (b.rollDeg) out.rollRad += b.rollDeg * DEG2RAD * env;
      if (b.fovDeltaDeg) out.fovDeltaDeg += b.fovDeltaDeg * env;
      continue;
    }

    if (b.kind === 'curious-glance') {
      const env = asymmetricWindow(t, b.tStart, b.tEnd, b.fadeIn, b.fadeOut);
      if (env <= 1e-5) continue;
      if (!basisReady) {
        quatRotateVec(qLevel, UNIT_X, SCRATCH_RIGHT);
        quatRotateVec(qLevel, UNIT_Y, SCRATCH_UP);
        quatForward(qLevel, SCRATCH_FWD);
        basisReady = true;
      }
      const pt = typeof b.target === 'function' ? b.target(t) : b.target;
      const dx = pt[0] - camPos[0];
      const dy = pt[1] - camPos[1];
      const dz = pt[2] - camPos[2];
      const dist = Math.hypot(dx, dy, dz);
      if (dist < 0.25) continue;
      const invD = 1 / dist;
      const tx = dx * invD;
      const ty = dy * invD;
      const tz = dz * invD;

      const fDot = tx * SCRATCH_FWD[0] + ty * SCRATCH_FWD[1] + tz * SCRATCH_FWD[2];
      const fwdGuard = smoothstep01((fDot - 0.15) / 0.55);
      if (fwdGuard <= 1e-5) continue;

      const rDot = v3Dot([tx, ty, tz], SCRATCH_RIGHT);
      const uDot = v3Dot([tx, ty, tz], SCRATCH_UP);
      // Right-handed camera (-Z forward, +X right): +yaw turns left (-X), +pitch tilts up (+Y).
      const relYaw = -Math.atan2(rDot, Math.max(0.05, fDot));
      const relPitch = Math.atan2(uDot, Math.max(0.05, Math.hypot(fDot, rDot)));

      // Underdamped arrival overshoot: peaks gently right as the eye lands at tStart, then settles onto hold.
      const overSpan = Math.max(0.2, b.fadeIn * 0.9 + (b.tEnd - b.tStart) * 0.65);
      const uOver = (t - (b.tStart - b.fadeIn * 0.25)) / overSpan;
      let overBump = 0;
      if (uOver > 0 && uOver < 1) {
        const rise = smootherstep01(uOver / 0.25);
        const fall = 1 - smootherstep01((uOver - 0.55) / 0.45);
        overBump = Math.sin(uOver * Math.PI * 1.5) * rise * fall;
      }
      const overFrac = clamp(b.overshoot ?? 0.16, 0, 0.35);
      const w = clamp(b.strength * env * (1 + overFrac * overBump) * fwdGuard, 0, 0.8);
      const maxRad = (b.maxAngleDeg ?? 14) * DEG2RAD;

      out.yawRad += softLimit(relYaw * w, maxRad, 0.75);
      out.pitchRad += softLimit(relPitch * w, maxRad * 0.75, 0.75);
      if (b.headTiltDeg) out.rollRad += b.headTiltDeg * DEG2RAD * env * fwdGuard;
      if (b.fovDeltaDeg) out.fovDeltaDeg += b.fovDeltaDeg * env * fwdGuard;
    }
  }

  return out;
}