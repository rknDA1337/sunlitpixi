import {
  clamp,
  DEG2RAD,
  fbm1D,
  lerp,
  smootherstep01,
  softLimit,
  stepScalarSpring,
  type ScalarSpringState,
} from '../director/camera/math.ts';

export interface FpsFeelInput {
  dt: number;
  mode: 'fps' | 'fly';
  zone: 'meadow' | 'dungeon';
  targetYaw: number;
  targetPitch: number;
  localRightSpeed: number;
  localFwdSpeed: number;
  horizSpeed: number;
  velY: number;
  movedDist: number;
  floorDy: number;
  grounded: boolean;
  sprinting: boolean;
  crouching: boolean;
  zooming: boolean;
  rimExposure: number;
  gustLevel: number;
  frozen: boolean;
}

export interface FpsFeelOutput {
  yaw: number;
  pitch: number;
  roll: number;
  offsetRight: number;
  offsetUp: number;
  offsetFwd: number;
  fovOffsetDeg: number;
  crouchFactor: number;
  /** -1 = left foot, +1 = right foot, 0 = no step this tick */
  stepTriggered: -1 | 0 | 1;
}

export interface FpsFeelDebugState {
  bobWeight: number;
  gaitPhase: number;
  fovOffsetDeg: number;
  zoomFactor: number;
  rollDeg: number;
  landDipM: number;
  crouchFactor: number;
  idleBreathM: number;
}

/**
 * Procedural AAA first-person camera feel engine:
 *  - Critically damped aim micro-filter & inertial turn roll
 *  - Strafe banking spring
 *  - Distance-driven, footstep-locked Lissajous figure-8 head bob (zero wall-push bobbing, smooth stop)
 *  - Human idle breathing + multi-octave fBm micro-drift + alpine rim wind sway
 *  - Landing compression, jump lift, crouch transition & gentle slope pitch anticipation
 *  - Dynamic FOV spring (walk/sprint/crouch/fall/RMB-or-Z inspect zoom) + swipe recoil/hit-punch
 */
export class FpsCameraFeel {
  private readonly yawSpring: ScalarSpringState = { x: 0, v: 0 };
  private readonly pitchSpring: ScalarSpringState = { x: 0, v: 0 };
  private readonly turnRollSpring: ScalarSpringState = { x: 0, v: 0 };
  private readonly strafeRollSpring: ScalarSpringState = { x: 0, v: 0 };
  private readonly bobWeightSpring: ScalarSpringState = { x: 0, v: 0 };
  private readonly crouchSpring: ScalarSpringState = { x: 0, v: 0 };
  private readonly slopePitchSpring: ScalarSpringState = { x: 0, v: 0 };
  private readonly fovSpring: ScalarSpringState = { x: 0, v: 0 };
  private readonly zoomSpring: ScalarSpringState = { x: 0, v: 0 };

  // Impulse springs (landing, jump, swipe recoil)
  private readonly landYSpring: ScalarSpringState = { x: 0, v: 0 };
  private readonly landPitchSpring: ScalarSpringState = { x: 0, v: 0 };
  private readonly landRollSpring: ScalarSpringState = { x: 0, v: 0 };
  private readonly swipeYawSpring: ScalarSpringState = { x: 0, v: 0 };
  private readonly swipePitchSpring: ScalarSpringState = { x: 0, v: 0 };
  private readonly swipeRollSpring: ScalarSpringState = { x: 0, v: 0 };
  private readonly swipeFwdSpring: ScalarSpringState = { x: 0, v: 0 };
  private readonly fovImpulseSpring: ScalarSpringState = { x: 0, v: 0 };

  private gaitPhase = 0;
  private stepSign: -1 | 1 = 1;
  private wasMoving = false;
  private idleTime = 0;
  private prevTargetYaw = 0;
  private hitShakeAge = 10;
  private hitShakeAmp = 0;
  private bodyYaw = 0;
  private bodyPitch = 0;
  private bodyRoll = 0;
  private lastYawRate = 0;

  private readonly out: FpsFeelOutput = {
    yaw: 0,
    pitch: 0,
    roll: 0,
    offsetRight: 0,
    offsetUp: 0,
    offsetFwd: 0,
    fovOffsetDeg: 0,
    crouchFactor: 0,
    stepTriggered: 0,
  };

  reset(yaw: number, pitch: number): void {
    this.yawSpring.x = yaw;
    this.yawSpring.v = 0;
    this.pitchSpring.x = pitch;
    this.pitchSpring.v = 0;
    this.prevTargetYaw = yaw;

    this.turnRollSpring.x = 0;
    this.turnRollSpring.v = 0;
    this.strafeRollSpring.x = 0;
    this.strafeRollSpring.v = 0;
    this.bobWeightSpring.x = 0;
    this.bobWeightSpring.v = 0;
    this.crouchSpring.x = 0;
    this.crouchSpring.v = 0;
    this.slopePitchSpring.x = 0;
    this.slopePitchSpring.v = 0;
    this.fovSpring.x = 0;
    this.fovSpring.v = 0;
    this.zoomSpring.x = 0;
    this.zoomSpring.v = 0;

    this.landYSpring.x = 0;
    this.landYSpring.v = 0;
    this.landPitchSpring.x = 0;
    this.landPitchSpring.v = 0;
    this.landRollSpring.x = 0;
    this.landRollSpring.v = 0;
    this.swipeYawSpring.x = 0;
    this.swipeYawSpring.v = 0;
    this.swipePitchSpring.x = 0;
    this.swipePitchSpring.v = 0;
    this.swipeRollSpring.x = 0;
    this.swipeRollSpring.v = 0;
    this.swipeFwdSpring.x = 0;
    this.swipeFwdSpring.v = 0;
    this.fovImpulseSpring.x = 0;
    this.fovImpulseSpring.v = 0;

    this.gaitPhase = 0;
    this.stepSign = 1;
    this.wasMoving = false;
    this.hitShakeAge = 10;
    this.hitShakeAmp = 0;

    this.out.yaw = yaw;
    this.out.pitch = pitch;
    this.out.roll = 0;
    this.out.offsetRight = 0;
    this.out.offsetUp = 0;
    this.out.offsetFwd = 0;
    this.out.fovOffsetDeg = 0;
    this.out.crouchFactor = 0;
    this.hitShakeAge = 10;
    this.hitShakeAmp = 0;
    this.bodyYaw = 0;
    this.bodyPitch = 0;
    this.bodyRoll = 0;
    this.lastYawRate = 0;
    this.out.stepTriggered = 0;
  }

  syncAim(yaw: number, pitch: number): void {
    this.yawSpring.x = yaw;
    this.yawSpring.v = 0;
    this.pitchSpring.x = pitch;
    this.pitchSpring.v = 0;
    this.prevTargetYaw = yaw;
  }

  onJump(): void {
    this.landPitchSpring.v += 11.0 * DEG2RAD;
    this.landYSpring.v -= 0.22;
    this.wasMoving = false;
  }

  onLand(impactVel: number): void {
    const impact = clamp((impactVel - 1.8) / 11.0, 0.08, 1.0);
    const dip = lerp(0.035, 0.16, impact);
    const pitchDip = lerp(1.1, 3.8, impact) * DEG2RAD;
    const rollKick = lerp(0.25, 0.85, impact) * DEG2RAD * this.stepSign;
    this.landYSpring.v -= dip * 13.0;
    this.landPitchSpring.v -= pitchDip * 14.0;
    this.landRollSpring.v += rollKick * 12.0;
    this.fovImpulseSpring.v -= lerp(0.5, 1.4, impact) * 14.0;
    this.wasMoving = false;
  }

  onSwipe(hitCount: number, empowered: boolean): void {
    const mult = (empowered ? 1.35 : 1.0) * (hitCount > 0 ? 1.25 : 1.0);
    this.swipeYawSpring.v -= 1.8 * DEG2RAD * 18.0 * mult;
    this.swipePitchSpring.v -= 1.1 * DEG2RAD * 18.0 * mult;
    this.swipeRollSpring.v -= 2.2 * DEG2RAD * 18.0 * mult;
    this.swipeFwdSpring.v += 0.04 * 18.0 * mult;
    this.fovImpulseSpring.v += 1.6 * 16.0 * mult;
    if (hitCount > 0) {
      this.hitShakeAge = 0;
      this.hitShakeAmp = empowered ? 1.35 : 1.0;
    }
  }

  sensitivityScale(baseFovDeg = 62): number {
    const curFov = clamp(baseFovDeg + this.out.fovOffsetDeg, 24, 90);
    return Math.tan(curFov * 0.5 * DEG2RAD) / Math.tan(baseFovDeg * 0.5 * DEG2RAD);
  }

  getDebugState(): FpsFeelDebugState {
    const breath = this.computeBreathOffset(this.idleTime);
    return {
      bobWeight: this.bobWeightSpring.x,
      gaitPhase: this.gaitPhase,
      fovOffsetDeg: this.out.fovOffsetDeg,
      zoomFactor: this.zoomSpring.x,
      rollDeg: this.out.roll / DEG2RAD,
      landDipM: this.landYSpring.x,
      crouchFactor: this.crouchSpring.x,
      idleBreathM: breath,
    };
  }

  private computeBreathOffset(t: number): number {
    const w = Math.PI * 2 * 0.23;
    const raw = 0.68 * Math.sin(t * w) + 0.32 * Math.sin(t * w * 1.618034 + 0.8);
    // Asymmetric soft exhale/crest
    return (raw + 0.16 * (1 - raw * raw) * 0.5) * 0.0085;
  }

  getLastOutput(): FpsFeelOutput {
    return this.out;
  }

  /**
   * Steps aim micro-filtering and inertial turn roll at full render frame rate
   * so mouse look has minimal latency (~10.5 ms) regardless of fixed physics rate.
   */
  stepAim(targetYaw: number, targetPitch: number, mode: 'fps' | 'fly', rawDt: number, frozen: boolean): FpsFeelOutput {
    const dt = frozen ? 0 : Math.min(Math.max(rawDt, 0), 0.05);
    const out = this.out;

    if (dt <= 1e-6) {
      this.yawSpring.x = targetYaw;
      this.yawSpring.v = 0;
      this.pitchSpring.x = targetPitch;
      this.pitchSpring.v = 0;
      this.prevTargetYaw = targetYaw;
      this.lastYawRate = 0;
      out.yaw = targetYaw + this.bodyYaw;
      out.pitch = clamp(targetPitch + this.bodyPitch, -1.42, 1.42);
      out.roll = this.turnRollSpring.x + this.bodyRoll;
      return out;
    }

    stepScalarSpring(this.yawSpring, targetYaw, 95.0, dt);
    stepScalarSpring(this.pitchSpring, targetPitch, 95.0, dt);

    const yawRate = (targetYaw - this.prevTargetYaw) / dt;
    this.prevTargetYaw = targetYaw;
    this.lastYawRate = yawRate;
    const maxTurnRoll = mode === 'fly' ? 1.8 * DEG2RAD : 0.45 * DEG2RAD;
    const targetTurnRoll = softLimit(yawRate * 0.12, 1.0, 0.75) * maxTurnRoll;
    stepScalarSpring(this.turnRollSpring, targetTurnRoll, 10.5, dt);

    out.yaw = this.yawSpring.x + this.bodyYaw;
    out.pitch = clamp(this.pitchSpring.x + this.bodyPitch, -1.42, 1.42);
    out.roll = this.turnRollSpring.x + this.bodyRoll;
    return out;
  }

  update(inp: FpsFeelInput): FpsFeelOutput {
    const dt = inp.frozen ? 0 : Math.min(Math.max(inp.dt, 0), 0.05);
    const out = this.out;
    out.stepTriggered = 0;

    if (dt <= 1e-6) {
      out.yaw = inp.targetYaw + this.bodyYaw;
      out.pitch = clamp(inp.targetPitch + this.bodyPitch, -1.42, 1.42);
      return out;
    }

    // 1. Zoom spring (Right-Click / Z)
    stepScalarSpring(this.zoomSpring, inp.zooming ? 1 : 0, 12.0, dt);
    const zoomK = clamp(this.zoomSpring.x, 0, 1);
    const zoomAtten = lerp(1.0, 0.35, zoomK);

    // 3. Strafe banking spring
    const strafeRef = inp.mode === 'fly' ? 11.0 : inp.sprinting ? 10.5 : 6.2;
    const maxStrafeRoll =
      inp.mode === 'fly'
        ? 3.2 * DEG2RAD
        : (inp.crouching ? 0.5 : inp.sprinting ? 1.6 : 1.0) * DEG2RAD;
    // Strafe left (-rightSpeed) -> positive +Z roll (left side down)
    const targetStrafeRoll = clamp(-inp.localRightSpeed / strafeRef, -1, 1) * maxStrafeRoll * zoomAtten;
    stepScalarSpring(this.strafeRollSpring, targetStrafeRoll, 8.5, dt);

    // 4. Crouch spring + subtle pitch tuck during crouch/stand transitions
    const prevCrouch = this.crouchSpring.x;
    stepScalarSpring(this.crouchSpring, inp.mode === 'fps' && inp.crouching ? 1 : 0, 13.5, dt);
    const crouchVel = (this.crouchSpring.x - prevCrouch) / dt;
    const crouchPitchTuck = clamp(crouchVel * 0.18, -0.75, 0.55) * DEG2RAD;

    // 5. Distance-driven, footstep-locked Lissajous figure-8 head bob
    let bobY = 0;
    let bobX = 0;
    let bobRoll = 0;
    let bobPitch = 0;

    if (inp.mode === 'fps') {
      const targetBobW = inp.grounded ? clamp(inp.horizSpeed / 2.2, 0, 1) : 0;
      stepScalarSpring(this.bobWeightSpring, targetBobW, 9.0, dt);
      const bw = clamp(this.bobWeightSpring.x, 0, 1) * zoomAtten;

      if (inp.grounded && inp.movedDist > 1e-4) {
        if (!this.wasMoving) {
          // Prime half-stride so the first step lands naturally soon after WASD press
          const rem = this.gaitPhase % Math.PI;
          if (rem < Math.PI * 0.45) this.gaitPhase += Math.PI * 0.48;
          this.wasMoving = true;
        }
        const strideLen = inp.crouching ? 1.95 : inp.sprinting ? 3.25 : 2.45;
        const prevStepIdx = Math.floor(this.gaitPhase / Math.PI);
        this.gaitPhase += (inp.movedDist / strideLen) * Math.PI;
        const nextStepIdx = Math.floor(this.gaitPhase / Math.PI);
        if (nextStepIdx > prevStepIdx) {
          this.stepSign = this.stepSign === 1 ? -1 : 1;
          out.stepTriggered = this.stepSign;
        }
      } else if (!inp.grounded || inp.horizSpeed < 0.15) {
        this.wasMoving = false;
      }

      if (bw > 1e-4) {
        const phi = this.gaitPhase;
        const cf = this.crouchSpring.x;
        const sp = inp.sprinting ? 1 : 0;
        const ampY = lerp(lerp(0.024, 0.044, sp), 0.013, cf);
        const ampX = lerp(lerp(0.016, 0.026, sp), 0.010, cf);
        const ampRoll = lerp(lerp(0.28, 0.52, sp), 0.14, cf) * DEG2RAD;
        const ampPitch = lerp(lerp(0.22, 0.42, sp), 0.10, cf) * DEG2RAD;

        // Asymmetric cushioned heel-strike vertical wave
        const vertWave = -0.82 * Math.cos(2 * phi) - 0.18 * Math.sin(2 * phi);
        bobY = vertWave * ampY * bw;
        bobX = Math.sin(phi) * ampX * bw;
        bobRoll = Math.cos(phi) * ampRoll * bw;
        bobPitch = -Math.cos(2 * phi) * ampPitch * bw;
      }
    } else {
      stepScalarSpring(this.bobWeightSpring, 0, 10.0, dt);
      this.wasMoving = false;
    }

    // 6. Idle breathing + fBm micro-postural drift + alpine rim wind cue
    this.idleTime += dt;
    const moveSilence = 1 - smootherstep01(inp.horizSpeed / 2.8);
    const turnSilence = 1 - smootherstep01(Math.abs(this.lastYawRate) / 1.8);
    const idleMask = moveSilence * turnSilence * lerp(1.0, 0.2, zoomK) * (inp.mode === 'fly' ? 0.4 : 1.0);

    let idleY = 0;
    let idleX = 0;
    let idleYaw = 0;
    let idlePitch = 0;
    let idleRoll = 0;
    if (idleMask > 1e-4) {
      const t = this.idleTime;
      const w = Math.PI * 2 * 0.23;
      idleY = this.computeBreathOffset(t) * idleMask;
      idlePitch = (0.68 * Math.sin(t * w - 0.35) + 0.32 * Math.sin(t * w * 1.618034)) * 0.14 * DEG2RAD * idleMask;

      const ft = t * 0.20;
      idleYaw = fbm1D(ft, 401) * 0.10 * DEG2RAD * idleMask;
      idleRoll = fbm1D(ft * 0.91, 709) * 0.08 * DEG2RAD * idleMask;
      idleX = fbm1D(ft * 1.13, 919) * 0.005 * idleMask;
    }

    let windRoll = 0;
    if (inp.zone === 'meadow' && inp.rimExposure > 0.25 && inp.gustLevel > 0.2) {
      const windAmp = clamp((inp.rimExposure - 0.25) / 0.75, 0, 1) * clamp((inp.gustLevel - 0.2) / 0.8, 0, 1);
      windRoll = fbm1D(this.idleTime * 0.75, 1301) * 0.14 * DEG2RAD * windAmp * zoomAtten;
    }

    // 7. Slope pitch anticipation (gentle additive pitch, never mutates player aim)
    let targetSlopePitch = 0;
    if (inp.mode === 'fps' && inp.grounded && inp.movedDist > 0.002) {
      const fwdMove = inp.localFwdSpeed * dt;
      if (Math.abs(fwdMove) > 1e-4) {
        const slope = clamp(inp.floorDy / Math.max(0.01, inp.movedDist), -0.65, 0.65);
        const dirSign = Math.sign(fwdMove);
        targetSlopePitch = clamp(slope * dirSign * 0.045, -1.3 * DEG2RAD, 1.3 * DEG2RAD) * zoomAtten;
      }
    }
    stepScalarSpring(this.slopePitchSpring, targetSlopePitch, 5.0, dt);

    // 8. Impulse springs (landing compression, jump lift, swipe recoil, hit-punch)
    stepScalarSpring(this.landYSpring, 0, 14.0, dt);
    stepScalarSpring(this.landPitchSpring, 0, 13.0, dt);
    stepScalarSpring(this.landRollSpring, 0, 11.0, dt);
    stepScalarSpring(this.swipeYawSpring, 0, 22.0, dt);
    stepScalarSpring(this.swipePitchSpring, 0, 22.0, dt);
    stepScalarSpring(this.swipeRollSpring, 0, 20.0, dt);
    stepScalarSpring(this.swipeFwdSpring, 0, 22.0, dt);
    stepScalarSpring(this.fovImpulseSpring, 0, 14.0, dt);

    let hitShakeX = 0;
    let hitShakeY = 0;
    if (this.hitShakeAge < 0.18) {
      this.hitShakeAge += dt;
      const env = Math.exp(-this.hitShakeAge * 24.0) * this.hitShakeAmp;
      hitShakeX = Math.sin(this.hitShakeAge * 145.0) * 0.012 * env;
      hitShakeY = Math.cos(this.hitShakeAge * 185.0) * 0.012 * env;
    }

    // 9. Dynamic FOV spring
    let targetFov = 0;
    if (inp.mode === 'fly') {
      const flyFrac = clamp((inp.horizSpeed - 6.0) / 14.0, 0, 1);
      targetFov = flyFrac * 3.5;
    } else {
      const sprintFrac = inp.sprinting ? clamp((inp.horizSpeed - 5.5) / 5.5, 0, 1) : 0;
      const walkFrac = !inp.sprinting && !inp.crouching ? clamp(inp.horizSpeed / 6.2, 0, 1) : 0;
      const fallRush = !inp.grounded && inp.velY < -4.0 ? clamp((-inp.velY - 4.0) / 16.0, 0, 1) * 2.5 : 0;
      targetFov =
        sprintFrac * 5.2 +
        walkFrac * 0.8 -
        this.crouchSpring.x * 2.0 +
        fallRush;
    }
    targetFov = lerp(targetFov, -26.0, zoomK);
    stepScalarSpring(this.fovSpring, targetFov, inp.zooming ? 8.5 : 6.5, dt);

    // 10. Compose final output (aim springs are stepped at render rate in stepAim)
    this.bodyYaw = idleYaw + this.swipeYawSpring.x;
    this.bodyPitch =
      bobPitch +
      idlePitch +
      crouchPitchTuck +
      this.slopePitchSpring.x +
      this.landPitchSpring.x +
      this.swipePitchSpring.x;
    this.bodyRoll =
      this.strafeRollSpring.x +
      bobRoll +
      idleRoll +
      windRoll +
      this.landRollSpring.x +
      this.swipeRollSpring.x;

    out.yaw = this.yawSpring.x + this.bodyYaw;
    out.pitch = clamp(this.pitchSpring.x + this.bodyPitch, -1.42, 1.42);
    out.roll = this.turnRollSpring.x + this.bodyRoll;

    out.offsetRight = bobX + idleX + hitShakeX;
    out.offsetUp = bobY + idleY + this.landYSpring.x + hitShakeY;
    out.offsetFwd = this.swipeFwdSpring.x;
    out.fovOffsetDeg = clamp(this.fovSpring.x + this.fovImpulseSpring.x, -28.0, 10.0);
    out.crouchFactor = this.crouchSpring.x;
    return out;
  }
}
