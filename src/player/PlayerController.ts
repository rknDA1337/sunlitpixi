import { Quaternion, Vector3 } from '@pixi/3d';
import { DemoEngine } from '../engine/DemoEngine';
import { clamp, lerp } from '../engine/mathUtils';
import { classifyFootstepSurface, sampleDungeonStairTread, sampleRimExposure } from '../audio/surfaces';
import { sampleMeadowHeight } from '../world/Heightfield';
import { resolveMeadowCollision, type MeadowCollisionResult } from '../world/meadow/MeadowCollision';
import type { DungeonHandles } from '../world/DungeonWorld';
import type { PortalSystemHandles } from '../world/PortalSystem';
import type { SkeletonEntity } from '../entities/SkeletonEntity';
import type { SnailEntity } from '../entities/SnailEntity';
import type { TreasureChest } from '../entities/TreasureChest';
import type { ChestFinaleSequence } from '../director/ChestFinaleSequence';
import type { SwipeEffect } from './SwipeEffect';
import { FpsCameraFeel, type FpsFeelDebugState, type FpsFeelOutput } from './FpsCameraFeel';
import { MouseLook, type MouseDelta } from './MouseLook';
import { triggerPortalWhoosh } from '../look/whoosh';
import { WIND, noteSwipe } from '../world/meadow/wind';

// Camera rotation scratch. Build as yaw * pitch * roll so pitch never induces roll when facing east/west.
const Q_YAW = new Quaternion();
const Q_PITCH = new Quaternion();
const Q_ROLL = new Quaternion();
const Q_CAM = new Quaternion();
const AXIS_Y = { x: 0, y: 1, z: 0 };
const AXIS_X = { x: 1, y: 0, z: 0 };
const AXIS_Z = { x: 0, y: 0, z: 1 };

const GRAVITY_UP = 18.0;
const GRAVITY_UP_RELEASE = 22.0;
const GRAVITY_DOWN = 26.0;
const JUMP_VEL = 6.8;
const TERMINAL_VEL = -32.0;
/** Max downward step/slope snap per tick while grounded (sticks smoothly to -23.8° dungeon stairs at full sprint & steps down dais/sill). */
const STEP_DOWN_SNAP = 0.52;
const COYOTE_TIME = 0.10;
const JUMP_BUFFER_TIME = 0.12;

const GROUND_ACCEL = 17.0;
const GROUND_DECEL = 28.0;
const AIR_ACCEL = 11.5;
const AIR_DRAG = 1.2;
const FLY_DAMP = 10.0;

export interface PlayerDeps {
  engine: DemoEngine;
  dungeon: DungeonHandles;
  portal: PortalSystemHandles;
  skeletons: SkeletonEntity[];
  snails: SnailEntity[];
  chest: TreasureChest;
  finale: ChestFinaleSequence;
  swipe: SwipeEffect;
}

/**
 * First-person playable controller with grounded momentum, procedural camera feel,
 * Free-Fly toggle (V), crescent magic swipe (Click / F), inspect zoom (RMB / Z), and chest interaction (E).
 */
export class PlayerController {
  readonly position = new Vector3(0, 2.0, 34);
  private readonly hitScratch = new Vector3();
  readonly prevPosition = new Vector3(0, 2.0, 34);
  yaw = 0;
  pitch = -0.04;

  private readonly standEyeHeight = 1.7;
  private readonly crouchEyeHeight = 1.02;
  private currentEyeHeight = 1.7;
  private crouchFactor = 0;
  private prevFloorY = 0;
  private vx = 0;
  private vz = 0;
  private velY = 0;
  private flyVx = 0;
  private flyVy = 0;
  private flyVz = 0;
  private flySpeedMult = 1.0;
  private grounded = true;
  private coyoteTimer = 0;
  private jumpBufferTimer = 0;
  private eyeSmoothOffsetY = 0;
  private lastStairTread = -1;
  private stairStepCooldown = 0;
  private lastFloorWorldY = 0;
  private skipInterp = false;
  private keyOrderCounter = 0;
  private readonly keyPressOrder = new Map<string, number>();
  private readonly keys = new Set<string>();
  private readonly deps: PlayerDeps;
  private readonly feel = new FpsCameraFeel();
  private readonly mouse: MouseLook;
  private readonly mouseDeltaScratch: MouseDelta = { dx: 0, dy: 0 };
  private readonly interpPosScratch = new Vector3();
  private readonly meadowCol: MeadowCollisionResult = {
    floorY: 0,
    onPier: false,
    onCliffCap: false,
    collided: false,
  };

  constructor(deps: PlayerDeps) {
    this.deps = deps;
    const groundY = sampleMeadowHeight(this.position.x, this.position.z);
    this.prevFloorY = groundY;
    this.lastFloorWorldY = groundY;
    this.position.y = groundY + this.standEyeHeight;
    this.prevPosition.copyFrom(this.position);
    this.feel.reset(this.yaw, this.pitch);
    this.mouse = new MouseLook(deps.engine.app.canvas, {
      isActive: () => {
        const mode = this.deps.engine.cameraMode;
        return mode === 'fps' || mode === 'fly';
      },
      onLockedPrimaryDown: () => {
        if (!this.tryInteract()) this.performSwipe();
      },
    });
    this.applyCameraImmediate();
    this.bindInput();
  }

  teleportTo(x: number, y: number, z: number, yaw = 0, pitch = -0.05): void {
    this.position.set(x, y, z);
    this.prevPosition.copyFrom(this.position);
    this.yaw = yaw;
    this.pitch = pitch;
    this.vx = 0;
    this.vz = 0;
    this.velY = 0;
    this.flyVx = 0;
    this.flyVy = 0;
    this.flyVz = 0;
    this.crouchFactor = 0;
    this.currentEyeHeight = this.standEyeHeight;
    this.prevFloorY = y - this.standEyeHeight;
    this.lastFloorWorldY = this.prevFloorY;
    this.skipInterp = true;
    this.grounded = false;
    this.coyoteTimer = 0;
    this.jumpBufferTimer = 0;
    this.eyeSmoothOffsetY = 0;
    this.lastStairTread = -1;
    this.stairStepCooldown = 0;
    this.feel.reset(yaw, pitch);
    this.deps.engine.setPlayerFovOffset(0);
    this.applyCameraImmediate();
  }

  performSwipe(): number {
    const { engine, swipe, skeletons, snails, dungeon } = this.deps;
    const empowered = dungeon.runeWall?.isEmpowered() ?? false;
    engine.audio.emit('swipe');
    if (empowered) engine.audio.emit('vault_empowered_swipe');
    swipe.trigger(this.position, this.yaw, this.pitch);
    // (wave 5, nature) The meadow answers the swipe: grass wind ring + petal swirl read WIND.swipe.
    noteSwipe(this.position.x, this.position.y, this.position.z, this.yaw);
    if (empowered) dungeon.triggerRunePulse(this.position, 1);

    const fx = -Math.sin(this.yaw);
    const fz = -Math.cos(this.yaw);
    const skReach = empowered ? 5.8 : 3.4;
    const skHeight = empowered ? 3.2 : 2.2;
    const snReach = empowered ? 4.8 : 3.0;
    let hitCount = 0;

    for (const sk of skeletons) {
      // World position: the rider skeleton is parented to its snail, so `sk.position` is local for it.
      const p = sk.root.toGlobal({ x: 0, y: 0, z: 0 }, this.hitScratch);
      const dx = p.x - this.position.x;
      const dy = Math.abs(p.y + 1.0 - this.position.y);
      const dz = p.z - this.position.z;
      const dist = Math.hypot(dx, dz);
      if (dist < skReach && dy < skHeight) {
        sk.bonk(fx, fz);
        hitCount++;
      }
    }

    for (const sn of snails) {
      const dist = Math.hypot(sn.position.x - this.position.x, sn.position.z - this.position.z);
      if (dist < snReach) {
        sn.startle();
        hitCount++;
      }
    }

    this.feel.onSwipe(hitCount, empowered);
    return hitCount;
  }

  getInteractPrompt(): string | null {
    const { chest, finale, dungeon, engine } = this.deps;
    if (engine.cameraMode !== 'fps') return null;
    const dist = Math.hypot(chest.root.position.x - this.position.x, chest.root.position.z - this.position.z);
    if (dist < 6.8 && !finale.isPlaying && !chest.relic.visible) {
      return 'Open Chest';
    }
    if (
      engine.telemetry.zone === 'dungeon' &&
      dungeon.runeWall &&
      !dungeon.runeWall.started &&
      chest.relic.visible &&
      Math.hypot(this.position.x - chest.root.position.x, this.position.z - (chest.root.position.z - 6.5)) < 5.0
    ) {
      return 'Awaken Vault';
    }
    if (dist < 6.8 && !finale.isPlaying) {
      return 'Open Chest';
    }
    return null;
  }

  tryInteract(): boolean {
    const { chest, finale, dungeon, engine } = this.deps;
    const dist = Math.hypot(chest.root.position.x - this.position.x, chest.root.position.z - this.position.z);
    if (dist < 6.8 && !finale.isPlaying && !chest.relic.visible) {
      finale.start();
      return true;
    }
    if (
      engine.telemetry.zone === 'dungeon' &&
      dungeon.runeWall &&
      !dungeon.runeWall.started &&
      chest.relic.visible &&
      Math.hypot(this.position.x - chest.root.position.x, this.position.z - (chest.root.position.z - 6.5)) < 5.0
    ) {
      dungeon.runeWall.trigger();
      return true;
    }
    if (dist < 6.8 && !finale.isPlaying) {
      finale.start();
      return true;
    }
    return false;
  }

  getMouseSensitivity(): number {
    return this.mouse.getSensitivity();
  }

  setMouseSensitivity(value: number): void {
    this.mouse.setSensitivity(value);
  }

  resetMouseSensitivity(): void {
    this.mouse.resetSensitivity();
  }

  onMouseSensitivityChange(cb: (value: number) => void): () => void {
    return this.mouse.onSensitivityChange(cb);
  }

  getFeelDebug(): FpsFeelDebugState & {
    flySpeedMult: number;
    zooming: boolean;
    grounded: boolean;
    onPier: boolean;
    onCliffCap: boolean;
    horizSpeed: number;
    sensitivity: number;
    pointerLocked: boolean;
    rejectedSpikes: number;
  } {
    return {
      ...this.feel.getDebugState(),
      flySpeedMult: this.flySpeedMult,
      zooming: this.isZooming(),
      grounded: this.grounded,
      onPier: this.meadowCol.onPier,
      onCliffCap: this.meadowCol.onCliffCap,
      horizSpeed: Math.hypot(this.vx, this.vz),
      ...this.mouse.getDebugState(),
    };
  }

  private isZooming(): boolean {
    return this.mouse.isZoomMouseHeld() || this.keys.has('KeyZ');
  }

  update(dt: number): void {
    const { engine, dungeon, portal, swipe } = this.deps;
    const mode = engine.cameraMode;
    if (mode !== 'fps' && mode !== 'fly') return;

    this.skipInterp = false;
    this.prevPosition.copyFrom(this.position);

    const k = this.keys;
    let moveX = 0;
    let moveZ = 0;

    // Last-input-priority SOCD resolution for crisp counter-strafing
    const fwdHeld = k.has('KeyW') || k.has('ArrowUp');
    const backHeld = k.has('KeyS') || k.has('ArrowDown');
    if (fwdHeld && backHeld) {
      const fwdOrd = Math.max(this.keyPressOrder.get('KeyW') ?? 0, this.keyPressOrder.get('ArrowUp') ?? 0);
      const backOrd = Math.max(this.keyPressOrder.get('KeyS') ?? 0, this.keyPressOrder.get('ArrowDown') ?? 0);
      moveZ = fwdOrd >= backOrd ? 1 : -1;
    } else if (fwdHeld) {
      moveZ = 1;
    } else if (backHeld) {
      moveZ = -1;
    }

    const rightHeld = k.has('KeyD') || k.has('ArrowRight');
    const leftHeld = k.has('KeyA') || k.has('ArrowLeft');
    if (rightHeld && leftHeld) {
      const rightOrd = Math.max(this.keyPressOrder.get('KeyD') ?? 0, this.keyPressOrder.get('ArrowRight') ?? 0);
      const leftOrd = Math.max(this.keyPressOrder.get('KeyA') ?? 0, this.keyPressOrder.get('ArrowLeft') ?? 0);
      moveX = rightOrd >= leftOrd ? 1 : -1;
    } else if (rightHeld) {
      moveX = 1;
    } else if (leftHeld) {
      moveX = -1;
    }

    const crouchHeld = k.has('ControlLeft') || k.has('ControlRight') || k.has('KeyC');
    const crouching = mode === 'fps' && crouchHeld;
    const shiftHeld = k.has('ShiftLeft') || k.has('ShiftRight');
    const sprinting = (mode === 'fly' || !crouching) && shiftHeld && moveZ >= 0;
    const sprintMult = sprinting ? 1.85 : 1.0;

    const sinY = Math.sin(this.yaw);
    const cosY = Math.cos(this.yaw);
    // Forward is (-sinY, -cosY), Right is (cosY, -sinY)
    let wishX = -sinY * moveZ + cosY * moveX;
    let wishZ = -cosY * moveZ - sinY * moveX;
    const wishLen = Math.hypot(wishX, wishZ);
    if (wishLen > 0.001) {
      wishX /= wishLen;
      wishZ /= wishLen;
    } else {
      wishX = 0;
      wishZ = 0;
    }

    let floorWorldY = this.prevFloorY;
    let floorDy = 0;
    let movedDist = 0;
    let actualVx = 0;
    let actualVz = 0;

    if (mode === 'fly') {
      const flySpeed = 11.0 * sprintMult * this.flySpeedMult;
      let wishY = 0;
      if (k.has('Space') || k.has('KeyE')) wishY += flySpeed;
      if (k.has('KeyQ') || crouchHeld) wishY -= flySpeed;

      const kFly = 1 - Math.exp(-FLY_DAMP * dt);
      this.flyVx += (wishX * flySpeed - this.flyVx) * kFly;
      this.flyVy += (wishY - this.flyVy) * kFly;
      this.flyVz += (wishZ * flySpeed - this.flyVz) * kFly;

      this.position.x += this.flyVx * dt;
      this.position.y += this.flyVy * dt;
      this.position.z += this.flyVz * dt;

      actualVx = this.flyVx;
      actualVz = this.flyVz;
      movedDist = Math.hypot(this.flyVx, this.flyVz) * dt;
      this.crouchFactor = 0;
      this.currentEyeHeight = this.standEyeHeight;
      this.grounded = false;
      this.eyeSmoothOffsetY = 0;
      this.vx = 0;
      this.vz = 0;
      floorWorldY = -Infinity;
    } else {
      // Water wading drag on shallow stream/spring
      const currentSurface = classifyFootstepSurface(engine.telemetry.zone, {
        x: this.position.x,
        y: this.position.y - this.currentEyeHeight,
        z: this.position.z,
      });
      const surfaceDrag = currentSurface === 'water' ? 0.84 : 1.0;
      const maxSpeed = (crouching ? 3.5 : 6.2 * sprintMult) * surfaceDrag;

      const targetVx = wishX * maxSpeed;
      const targetVz = wishZ * maxSpeed;
      const rate = this.grounded ? (wishLen > 0.001 ? GROUND_ACCEL : GROUND_DECEL) : wishLen > 0.001 ? AIR_ACCEL : AIR_DRAG;
      const blend = 1 - Math.exp(-rate * dt);
      this.vx += (targetVx - this.vx) * blend;
      this.vz += (targetVz - this.vz) * blend;
      if (wishLen <= 0.001 && Math.hypot(this.vx, this.vz) < 0.02) {
        this.vx = 0;
        this.vz = 0;
      }

      // Smooth crouch height driven by feel spring
      const targetCrouch = crouching ? 1 : 0;
      this.crouchFactor += (targetCrouch - this.crouchFactor) * (1 - Math.exp(-13.5 * dt));
      if (this.crouchFactor < 0.001) this.crouchFactor = 0;
      else if (this.crouchFactor > 0.999) this.crouchFactor = 1;
      const prevEyeHeight = this.currentEyeHeight;
      this.currentEyeHeight = lerp(this.standEyeHeight, this.crouchEyeHeight, this.crouchFactor);

      // Jump buffer + coyote time
      if (k.has('Space') && this.grounded) {
        this.jumpBufferTimer = JUMP_BUFFER_TIME;
      } else {
        this.jumpBufferTimer = Math.max(0, this.jumpBufferTimer - dt);
      }

      const wasGrounded = this.grounded;
      const jumped = this.jumpBufferTimer > 0 && (this.grounded || this.coyoteTimer > 0);
      if (jumped) {
        engine.audio.emit(currentSurface === 'stone' ? 'footstep_stone' : 'footstep_grass', {
          surface: currentSurface,
          jump: 1,
        });
        this.velY = JUMP_VEL;
        this.grounded = false;
        this.coyoteTimer = 0;
        this.jumpBufferTimer = 0;
        this.lastStairTread = -1;
        this.feel.onJump();
      }

      const g = this.velY > 0 ? (k.has('Space') ? GRAVITY_UP : GRAVITY_UP_RELEASE) : GRAVITY_DOWN;
      this.velY = Math.max(TERMINAL_VEL, this.velY - g * dt);

      const prevX = this.position.x;
      const prevZ = this.position.z;
      this.position.x += this.vx * dt;
      this.position.y += this.velY * dt + (this.currentEyeHeight - prevEyeHeight);
      this.position.z += this.vz * dt;

      if (engine.telemetry.zone === 'meadow') {
        const res = resolveMeadowCollision(this.position, prevX, prevZ, this.currentEyeHeight, this.meadowCol);
        floorWorldY = res.floorY;
      } else {
        floorWorldY = dungeon.resolveCollision(this.position, this.currentEyeHeight);
        this.meadowCol.onPier = false;
        this.meadowCol.onCliffCap = false;
        this.meadowCol.collided = false;
      }

      // Measure actual horizontal motion after collision so wall-pushing never fakes speed or head-bob
      const dx = this.position.x - prevX;
      const dz = this.position.z - prevZ;
      movedDist = Math.hypot(dx, dz);
      if (dt > 1e-5) {
        actualVx = dx / dt;
        actualVz = dz / dt;
        if (movedDist < Math.hypot(this.vx, this.vz) * dt * 0.45) {
          this.vx = lerp(this.vx, actualVx, 0.65);
          this.vz = lerp(this.vz, actualVz, 0.65);
        }
      }

      const targetEyeY = floorWorldY + this.currentEyeHeight;
      const preSnapVelY = this.velY;
      floorDy = floorWorldY - this.prevFloorY;
      let snappedStep = false;
      let snapStepAmt = floorDy;
      if (this.position.y <= targetEyeY) {
        const snapUp = targetEyeY - this.position.y;
        if (wasGrounded && !jumped && floorDy > 0.12) {
          snappedStep = true;
        } else if (!wasGrounded && preSnapVelY > -1.0 && snapUp > 0.08) {
          snappedStep = true;
          snapStepAmt = snapUp;
        }
        this.position.y = targetEyeY;
        this.velY = 0;
        this.grounded = true;
        this.coyoteTimer = COYOTE_TIME;
      } else if (wasGrounded && !jumped && this.velY <= 0 && this.position.y - targetEyeY <= STEP_DOWN_SNAP) {
        if (floorDy < -0.12) snappedStep = true;
        this.position.y = targetEyeY;
        this.velY = 0;
        this.grounded = true;
        this.coyoteTimer = COYOTE_TIME;
      } else {
        this.grounded = false;
        this.coyoteTimer = jumped ? 0 : Math.max(0, this.coyoteTimer - dt);
      }

      if (snappedStep) {
        this.eyeSmoothOffsetY = clamp(this.eyeSmoothOffsetY - snapStepAmt, -0.55, 0.55);
      }
      this.prevFloorY = floorWorldY;
      this.eyeSmoothOffsetY *= Math.exp(-18 * dt);
      if (Math.abs(this.eyeSmoothOffsetY) < 0.0005) this.eyeSmoothOffsetY = 0;

      if (!wasGrounded && this.grounded && preSnapVelY < -1.8) {
        this.feel.onLand(-preSnapVelY);
        if (preSnapVelY < -2.6) {
          const footPos = { x: this.position.x, y: floorWorldY, z: this.position.z };
          const surface = classifyFootstepSurface(engine.telemetry.zone, footPos);
          const impact = clamp((-preSnapVelY - 2.4) / 10.5, 0.25, 1.0);
          engine.audio.emit(surface === 'stone' ? 'footstep_stone' : 'footstep_grass', {
            surface,
            land: 1,
            impact,
          });
        }
      }
    }

    // Check swept portal crossing
    const yawRef = { yaw: this.yaw };
    if (portal.checkCrossing(this.prevPosition, this.position, yawRef)) {
      this.yaw = yawRef.yaw;
      this.feel.syncAim(this.yaw, this.pitch);
      this.prevFloorY = this.position.y - this.currentEyeHeight;
      this.skipInterp = true;
      this.lastStairTread = -1;
      this.stairStepCooldown = 0;
      triggerPortalWhoosh({ direction: this.deps.engine.telemetry.zone === 'dungeon' ? 'enter' : 'exit' });
    }

    // Evaluate procedural camera feel
    const localRightSpeed = actualVx * cosY - actualVz * sinY;
    const localFwdSpeed = actualVx * -sinY + actualVz * -cosY;
    const horizSpeed = Math.hypot(actualVx, actualVz);
    const rimExposure =
      engine.telemetry.zone === 'meadow' ? sampleRimExposure(this.position.x, this.position.z) : 0;

    const feelOut = this.feel.update({
      dt,
      mode,
      zone: engine.telemetry.zone,
      targetYaw: this.yaw,
      targetPitch: this.pitch,
      localRightSpeed,
      localFwdSpeed,
      horizSpeed,
      velY: this.velY,
      movedDist,
      floorDy,
      grounded: this.grounded,
      sprinting: sprinting && horizSpeed > 5.0,
      crouching,
      zooming: this.isZooming(),
      rimExposure,
      gustLevel: WIND.gustLevel,
      frozen: engine.isFrozen,
    });

    // Phase-locked footsteps in FPS mode
    if (mode === 'fps') {
      this.stairStepCooldown = Math.max(0, this.stairStepCooldown - dt);
      const footPos = { x: this.position.x, y: floorWorldY, z: this.position.z };
      const tread = this.grounded ? sampleDungeonStairTread(engine.telemetry.zone, footPos) : -1;

      if (this.grounded && movedDist > 0.001) {
        if (tread >= 0 && this.lastStairTread >= 0 && tread !== this.lastStairTread && this.stairStepCooldown <= 0) {
          engine.audio.emit('footstep_stone', {
            surface: 'stone',
            sprint: sprinting ? 1 : 0,
            crouch: crouching ? 1 : 0,
            stair: tread > this.lastStairTread ? -1 : 1,
          });
          this.stairStepCooldown = crouching ? 0.26 : sprinting ? 0.145 : 0.19;
        } else if (tread < 0 && feelOut.stepTriggered !== 0) {
          const surface = classifyFootstepSurface(engine.telemetry.zone, footPos);
          engine.audio.emit(surface === 'stone' ? 'footstep_stone' : 'footstep_grass', {
            surface,
            sprint: sprinting ? 1 : 0,
            crouch: crouching ? 1 : 0,
          });
        }
        this.lastStairTread = tread;
      } else if (this.grounded) {
        this.lastStairTread = tread;
      }
    }

    this.lastFloorWorldY = mode === 'fps' ? floorWorldY : -Infinity;
    this.applyCameraAt(this.position, feelOut, this.lastFloorWorldY);
    swipe.followPosition(engine.view3d.camera.position);
  }

  /**
   * Drains raw mouse deltas and steps aim + fixed-step position interpolation at render rate
   * for zero-latency mouse look and tear-free motion across 120Hz/144Hz/240Hz displays.
   */
  renderUpdate(dt: number, alpha: number): void {
    const { engine, swipe } = this.deps;
    const mode = engine.cameraMode;
    if (mode !== 'fps' && mode !== 'fly') return;

    if (this.mouse.consumeDelta(this.mouseDeltaScratch)) {
      const sens = this.mouse.getRadiansPerPx() * this.feel.sensitivityScale(DemoEngine.BASE_FOV);
      this.yaw -= this.mouseDeltaScratch.dx * sens;
      this.pitch = clamp(this.pitch - this.mouseDeltaScratch.dy * sens, -1.35, 1.35);
    }

    const feelOut = this.feel.stepAim(this.yaw, this.pitch, mode, dt, engine.isFrozen);

    let renderPos = this.position;
    if (!this.skipInterp && !engine.isFrozen && alpha < 0.999) {
      const a = clamp(alpha, 0, 1);
      this.interpPosScratch.set(
        lerp(this.prevPosition.x, this.position.x, a),
        lerp(this.prevPosition.y, this.position.y, a),
        lerp(this.prevPosition.z, this.position.z, a),
      );
      renderPos = this.interpPosScratch;
    }

    this.applyCameraAt(renderPos, feelOut, mode === 'fps' ? this.lastFloorWorldY : -Infinity);
    swipe.followPosition(engine.view3d.camera.position);
  }

  private applyCameraImmediate(): void {
    const cam = this.deps.engine.view3d.camera;
    cam.position.set(this.position.x, this.position.y, this.position.z);
    Q_YAW.setFromAxisAngle(AXIS_Y, this.yaw);
    Q_PITCH.setFromAxisAngle(AXIS_X, this.pitch);
    Q_YAW.multiply(Q_PITCH, Q_CAM);
    cam.quaternion = Q_CAM;
  }

  private applyCameraAt(pos: Vector3, feelOut: FpsFeelOutput, floorWorldY: number): void {
    const { engine, dungeon } = this.deps;
    const cam = engine.view3d.camera;
    const tremor = !engine.isFrozen ? (dungeon.runeWall?.cameraTremor ?? 0) : 0;
    const tx = tremor > 0 ? Math.sin(performance.now() * 0.043) * tremor : 0;
    const ty = tremor > 0 ? Math.cos(performance.now() * 0.059) * tremor * 0.7 : 0;

    const sinY = Math.sin(feelOut.yaw);
    const cosY = Math.cos(feelOut.yaw);
    const offX = cosY * feelOut.offsetRight - sinY * feelOut.offsetFwd;
    const offZ = -sinY * feelOut.offsetRight - cosY * feelOut.offsetFwd;

    const rawY = pos.y + feelOut.offsetUp + this.eyeSmoothOffsetY + ty;
    const camY = Number.isFinite(floorWorldY) ? Math.max(floorWorldY + 0.35, rawY) : rawY;
    cam.position.set(pos.x + offX + tx, camY, pos.z + offZ);

    Q_YAW.setFromAxisAngle(AXIS_Y, feelOut.yaw);
    Q_PITCH.setFromAxisAngle(AXIS_X, feelOut.pitch);
    Q_ROLL.setFromAxisAngle(AXIS_Z, feelOut.roll);
    Q_YAW.multiply(Q_PITCH, Q_CAM).multiply(Q_ROLL, Q_CAM);
    cam.quaternion = Q_CAM;

    engine.setPlayerFovOffset(feelOut.fovOffsetDeg);
  }

  private bindInput(): void {
    const canvas = this.deps.engine.app.canvas;

    canvas.addEventListener(
      'wheel',
      (e) => {
        if (this.deps.engine.cameraMode !== 'fly') return;
        this.flySpeedMult = clamp(this.flySpeedMult * Math.exp(-e.deltaY * 0.0012), 0.3, 3.0);
      },
      { passive: true },
    );

    const reconcileModifiers = (e: KeyboardEvent): void => {
      if (!e.isTrusted) return;
      if (!e.shiftKey) {
        this.keys.delete('ShiftLeft');
        this.keys.delete('ShiftRight');
      }
      if (!e.ctrlKey) {
        this.keys.delete('ControlLeft');
        this.keys.delete('ControlRight');
      }
    };

    window.addEventListener('keydown', (e) => {
      reconcileModifiers(e);
      if (!this.keys.has(e.code)) {
        this.keyPressOrder.set(e.code, ++this.keyOrderCounter);
      }
      this.keys.add(e.code);
      if (e.metaKey || e.altKey || e.repeat) return;
      if (e.code === 'Space' && this.deps.engine.cameraMode === 'fps') {
        this.jumpBufferTimer = JUMP_BUFFER_TIME;
      }
      if (e.code === 'KeyF') this.performSwipe();
      if (e.code === 'KeyE' && this.deps.engine.cameraMode !== 'fly') this.tryInteract();
    });

    window.addEventListener('keyup', (e) => {
      reconcileModifiers(e);
      this.keys.delete(e.code);
    });

    window.addEventListener('blur', () => {
      this.keys.clear();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.keys.clear();
    });
  }
}
