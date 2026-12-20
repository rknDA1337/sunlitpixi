import {
  Camera3D,
  Container3D,
  CylinderGeometry,
  FlatMaterial,
  type Geometry3D,
  type Material3D,
  Mesh3D,
  SphereGeometry,
  Vector3,
} from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import type { AudioHooks } from '../engine/AudioHooks';
import type { InkFilterEffect } from '../shaders/inkFilterEffect';
import { lerp } from '../engine/mathUtils';
import { getModelGeometry, hasModel } from '../engine/ModelLibrary';
import { makeToon } from '../look/materials';
import { EMISSIVE, PALETTE } from '../look/palette';
import type { ComicPopupManager } from './ComicPopup';
import { localColorBit, setLocalKeep } from './creatureMaterials';
import { makeDngMetal } from '../look/pbr/pbrMetal';
import { PAINTED, type PaintedPbrOptions, makePaintedPbr, makeSoftDisc } from '../look/pbr/pbrPainted';
import { SLICE } from '../look/pbr/sliceFlag';
import { addContactCaster } from '../look/pbr/dngContact';

interface BonePart {
  mesh: Mesh3D | Container3D;
  restPos: [number, number, number];
  vel: [number, number, number];
  angVel: [number, number, number];
}

/** M5: skull turn toward the camera (rad clamp, smoothing rate). */
const HEAD_LOOK = { maxYaw: 1.15, rate: 5 } as const;
/**
 * Trailer bonk (wave 3, `bonkFromCamera`): the hit pushes away from the lens and `across` toward screen right (the
 * swipe's direction), so the bones scatter across the frame; BONK sits `bonkUp` m up, `bonkSide` m to screen left and
 * `bonkNear` m toward the camera (beside the skull, in frame at 3-6 m), plaque height `bonkHeight`.
 */
const TRAILER_BONK = { across: 0.6, bonkUp: 1.95, bonkSide: 0.62, bonkNear: 0.45, bonkHeight: 0.95 } as const;
const V_A = new Vector3();
const V_B = new Vector3();
/** The view camera (found once from the scene root). */
let viewCamera: Container3D | null = null;
function viewCameraPosition(from: Container3D, out: Vector3): Vector3 | null {
  if (!viewCamera) {
    let top = from;
    while (top.parent) top = top.parent as Container3D;
    viewCamera = (top.children.find((c) => c instanceof Camera3D) as Container3D | undefined) ?? null;
  }
  return viewCamera ? viewCamera.getGlobalPosition(out) : null;
}

export interface SkeletonOptions {
  parent: Container3D;
  position: { x: number; y: number; z: number };
  patrolRadius?: number;
  withPotHelmet?: boolean;
  audio: AudioHooks;
  popups: ComicPopupManager;
  inkFilter: InkFilterEffect;
}

// ------------------------------------------------------------------------------------------------
// Model (tools/blender/creatures/skeleton.py): rigid parts, each mesh baked around its pivot.
// Pivots below mirror PIVOTS in the Blender script (skeleton root space, head-space for head parts).
// ------------------------------------------------------------------------------------------------
const MODEL = 'creatures/skeleton';
const PART_NAMES = [
  'SkelSkull',
  'SkelJaw',
  'SkelEye',
  'SkelHelmet',
  'SkelRibcage',
  'SkelPelvis',
  'SkelArm',
  'SkelFemur',
  'SkelShin',
  'SkelShieldWood',
  'SkelShieldIron',
] as const;
type PartName = (typeof PART_NAMES)[number];

const HEAD_Y = 1.66;
const JAW_Y = -0.2;
const JAW_Z = 0.05;
const EYE = { x: 0.115, y: -0.005, z: 0.165 };
const HELMET_Y = 0.22;
/**
 * Alert "!" (wave 3): its centre sits `above` m over the head's origin in root space (the dot's foot ~6 cm over the
 * helmet), `height` m tall; both scale with the root (the rider is 0.45).
 */
const ALERT = { above: 0.68, height: 0.56 } as const;
const RIBCAGE_Y = 1.05;
const PELVIS_Y = 0.72;
const ARM = { x: 0.36, y: 1.03 };
const FEMUR = { x: 0.15, y: 0.47 };
const SHIN = { x: 0.15, y: 0.17 };
const SHIELD = { x: -0.5, y: 1.0, z: 0.18 };
/** Joint anchors in part-local y: shoulder (arm top), hip (femur top), knee (femur bottom / shin top). */
const ARM_TOP = 0.18;
const FEMUR_TOP = 0.15;
const FEMUR_BOT = -0.15;
const SHIN_TOP = 0.135;
/** Rider seat in rider-local space (see poseRide): the crystal snail's saddle top. */
const RIDER_SEAT = { y: (0.795 - 0.55) / 0.45, z: (-0.065 + 0.1) / 0.45 };
/** How much local colour each material keeps under coloured light (see creatureMaterials.ts). */
// [amount, value floor, shadow keep, cool shadow]: bone is warm ivory in the light, cool blue-lilac in shadow.
const LOCAL_KEEP = { bone: [0.85, 0.58, 1, 0.6], iron: [0.8, 0, 1, 0], wood: [0.5, 0.2, 1, 0] } as const;
/**
 * SLICE only (pbr-8 r3, lead 03:2x: warm ivory at naveA, not white, not lilac): the painted bone's keep. In the dim nave
 * the keep counts nearly all the bone as its shadow side, so the value floor sets the value (floor 0.5 x the albedo, toon
 * 0.58) and the cool shadow (toon 0.6) turned it lilac: 0.1 here, and a stronger keep (0.95) holds the ivory hue against
 * the navy fill. A/B shots/pbr/w8g/skel5 (v3).
 */
const BONE_KEEP_PBR = [0.95, 0.5, 1, 0.1] as const;
/**
 * SLICE only (pbr-8 r3): the soft floor contact disc (radius m, opacity, lift m). With the slice on, main.ts spawns the
 * nave walkers on the floor top (NAVE.floorTop above floorY; at floorY the disc and the feet were under the floor), so the
 * disc mesh at 0.02 m needs no lift.
 */
const SOFT_DISC = { radius: 0.62, opacity: 0.85, lift: 0 } as const;
/** Eye glow: a hero glow (blooms), so the eyes read from the F5 distance (8-12 m). */
const EYE_GLOW = EMISSIVE.glow;
/**
 * Eye colours (wave 6, lead item 8, docs/wave6-magic-brief.md): marigold, not cyan, so the eyes stand apart from the
 * dungeon's amethyst magic. On alert the eyes flare orange while the flare is strong (`EYE_FLARE_ON`, ~0.45 s).
 */
const EYE_COLOR = PALETTE.emberGold; // #FFC94A marigold
const EYE_FLARE_COLOR = 0xff6b2b;
const EYE_FLARE_ON = 0.3;

/** Index of each part in `parts` (bonk scatters all of them; patrol poses them). */
const enum P {
  Head,
  Ribcage,
  Pelvis,
  ArmL,
  ArmR,
  FemurL,
  FemurR,
  ShinL,
  ShinR,
  Shield,
}

interface SkeletonKit {
  geo: Record<PartName, Geometry3D>;
  bone: ToonMaterial | Material3D;
  iron: ToonMaterial | Material3D;
  wood: ToonMaterial | Material3D;
  eye: ToonMaterial;
  eyeFlare: ToonMaterial;
  shadowGeo: Geometry3D;
  shadowMat: FlatMaterial;
}

let kit: SkeletonKit | null = null;

/**
 * One geometry per part and one material per family, shared by every skeleton: the view instances
 * equal geometry + material pairs, so three skeletons cost the draws of one.
 */
/**
 * Wave 8 item 7 (pbr-8, lead-approved, SLICE only): the PBR twin of a local-keep toon (the toon stays as its ref):
 * painted PBR (pbrPainted.ts) for bone / shield wood, dng-8's makeDngMetal v3 for the iron; same local colour keep.
 */
function slicePbr(ref: ToonMaterial, label: string, keep: readonly number[], paint?: PaintedPbrOptions): Material3D {
  const m = paint ? makePaintedPbr(ref, { ...paint, label, postBits: [localColorBit] }) : makeDngMetal('iron', ref, { label, extraBits: [localColorBit] });
  if (!paint) m.enablePass('outline');
  m.data.localKeep = [...keep];
  return m;
}

function skeletonKit(): SkeletonKit {
  if (kit) return kit;
  const has = hasModel(MODEL);
  const fallback = new SphereGeometry({ radius: 0.12, widthSegments: 10, heightSegments: 8 });
  const geo = {} as Record<PartName, Geometry3D>;
  for (const n of PART_NAMES) geo[n] = has ? getModelGeometry(MODEL, n) : fallback;
  const disc = SLICE.on ? makeSoftDisc(SOFT_DISC.radius, SOFT_DISC.opacity, SOFT_DISC.lift) : null;
  kit = {
    geo,
    // Local colour keep: bone stays cream, iron stays blue-grey, wood stays warm under the nave's coloured lights.
    bone: ((t) => (SLICE.on ? slicePbr(t, 'skeleton-bone', BONE_KEEP_PBR, PAINTED.bone) : t))(
      setLocalKeep(makeToon('bone', { vertexColors: true, zone: 'dungeon', postBits: [localColorBit], label: 'skeleton-bone' }), ...LOCAL_KEEP.bone),
    ),
    iron: ((t) => (SLICE.on ? slicePbr(t, 'skeleton-iron', LOCAL_KEEP.iron) : t))(
      setLocalKeep(makeToon('iron', { vertexColors: true, zone: 'dungeon', postBits: [localColorBit], label: 'skeleton-iron' }), ...LOCAL_KEEP.iron),
    ),
    wood: ((t) => (SLICE.on ? slicePbr(t, 'skeleton-wood', LOCAL_KEEP.wood, PAINTED.shieldWood) : t))(
      setLocalKeep(makeToon('wood', { vertexColors: true, zone: 'dungeon', postBits: [localColorBit], label: 'skeleton-wood' }), ...LOCAL_KEEP.wood),
    ),
    eye: makeToon('crystal', {
      vertexColors: true,
      zone: 'dungeon',
      color: EYE_COLOR,
      emissive: { color: EYE_COLOR, strength: EYE_GLOW },
      label: 'skeleton-eye',
    }),
    eyeFlare: makeToon('crystal', {
      vertexColors: true,
      zone: 'dungeon',
      color: EYE_FLARE_COLOR,
      emissive: { color: EYE_FLARE_COLOR, strength: EYE_GLOW },
      label: 'skeleton-eye-flare',
    }),
    // wave 8 item 7 r3 (SLICE only, lead 03:2x): a soft radial floor contact disc (pbrPainted.makeSoftDisc); flag off: the
    // shipped hard disc (r 0.55 m at 0.45)
    shadowGeo: disc?.geometry ?? new CylinderGeometry({ radiusTop: 0.55, radiusBottom: 0.55, height: 0.02, radialSegments: 16 }),
    shadowMat: disc?.material ?? new FlatMaterial({ baseColor: PALETTE.dungeonDeep, alphaMode: 'blend', alpha: 0.45 }),
  };
  return kit;
}

/**
 * Modular rigid-body skeleton with zero skeletal skinning:
 * - Spring-hop patrol with a marching walk cycle, clacking jaw, glowing marigold eyes in deep sockets
 * - Alert "!" pop + subtle edge speed-lines when spotting player
 * - Scatter physics on bonk -> magnetic snap-back with backwards-skull gag!
 */
export class SkeletonEntity {
  readonly root: Container3D;
  private readonly headGroup: Container3D;
  private readonly jaw: Mesh3D;
  private readonly eyeL: Mesh3D;
  private readonly eyeR: Mesh3D;
  private readonly parts: BonePart[] = [];

  private readonly homePos: Vector3;
  private readonly patrolRadius: number;
  private readonly audio: AudioHooks;
  private readonly popups: ComicPopupManager;
  private readonly inkFilter: InkFilterEffect;

  private state: 'patrol' | 'scattered' | 'reassembling' | 'cheer' = 'patrol';
  private stateTimer = 0;
  private alerted = false;
  private backwardsHeadGag = 0;
  /** 1 right after the "!" alert, decays to 0: the eyes flare wide. */
  private eyeFlare = 0;
  // Seeded from the home position (not Math.random) so frozen captures and the trailer repeat exactly.
  private patrolAngle: number;
  private readonly startPatrolAngle: number;
  private phase: number;
  private lastStepIndex = -1;
  private rand: () => number;
  private readonly randSeed: number;
  /** Trailer mark (parent-local x, z, yaw): the walker stands here instead of patrolling, until `reset()`. */
  private staged: { x: number; z: number; yaw: number } | null = null;
  /** World-space scratch: the rider skeleton is parented to a snail, so root.position is local. */
  private readonly worldPos = new Vector3();
  private readonly viewPos = new Vector3();
  private readonly viewLocal = new Vector3();

  constructor(opts: SkeletonOptions) {
    this.audio = opts.audio;
    this.popups = opts.popups;
    this.inkFilter = opts.inkFilter;
    this.homePos = new Vector3(opts.position.x, opts.position.y, opts.position.z);
    this.patrolRadius = opts.patrolRadius ?? 2.6;
    this.patrolAngle = hash01(opts.position.x, opts.position.z, 1) * Math.PI * 2;
    this.startPatrolAngle = this.patrolAngle;
    this.phase = hash01(opts.position.x, opts.position.z, 2) * 10;
    this.randSeed = Math.floor(hash01(opts.position.x, opts.position.z, 3) * 2 ** 31);
    this.rand = mulberry32(this.randSeed);

    this.root = new Container3D({
      label: 'skeleton',
      position: { ...opts.position },
      parent: opts.parent,
    });
    // debug handle for the capture harness (`root.creature.bonkFromCamera()` etc.); not part of the API
    Object.defineProperty(this.root, 'creature', { value: this });
    // dng-8 (wave 8, Neon j3 item 4; SLICE only, `dngContact=0` off): the nave floor darkens under this root (dngContact.ts)
    addContactCaster(this.root);

    const k = skeletonKit();
    const mesh = (name: PartName, material: ToonMaterial | Material3D, label: string) => new Mesh3D({ geometry: k.geo[name], material, label });

    // Soft blob shadow under the feet (grounds the hop in the dark nave).
    this.root.addChild(new Mesh3D({ geometry: k.shadowGeo, material: k.shadowMat, position: { x: 0, y: 0.02, z: 0 }, label: 'skeleton-shadow' }));

    const addPart = (m: Mesh3D | Container3D, rx: number, ry: number, rz: number) => {
      m.position.set(rx, ry, rz);
      this.root.addChild(m);
      this.parts.push({ mesh: m, restPos: [rx, ry, rz], vel: [0, 0, 0], angVel: [0, 0, 0] });
    };

    // Head group: skull + jaw + two glowing eyes (+ optional dented pot helmet, jauntily tilted).
    this.headGroup = new Container3D({ label: 'skeleton-head' });
    const skull = mesh('SkelSkull', k.bone, 'skeleton-skull');
    this.jaw = mesh('SkelJaw', k.bone, 'skeleton-jaw');
    this.jaw.position.set(0, JAW_Y, JAW_Z);
    this.eyeL = mesh('SkelEye', k.eye, 'skeleton-eye');
    this.eyeL.position.set(-EYE.x, EYE.y, EYE.z);
    this.eyeR = mesh('SkelEye', k.eye, 'skeleton-eye');
    this.eyeR.position.set(EYE.x, EYE.y, EYE.z);
    this.headGroup.addChild(skull, this.jaw, this.eyeL, this.eyeR);
    if (opts.withPotHelmet) {
      const helmet = mesh('SkelHelmet', k.iron, 'skeleton-helmet');
      helmet.position.set(0, HELMET_Y, 0);
      helmet.rotation.set(-0.1, 0, 0.13);
      this.headGroup.addChild(helmet);
    }
    addPart(this.headGroup, 0, HEAD_Y, 0); // P.Head

    addPart(mesh('SkelRibcage', k.bone, 'skeleton-ribcage'), 0, RIBCAGE_Y, 0); // P.Ribcage
    addPart(mesh('SkelPelvis', k.bone, 'skeleton-pelvis'), 0, PELVIS_Y, 0); // P.Pelvis
    // Limbs: one symmetric mesh per bone, used on both sides.
    addPart(mesh('SkelArm', k.bone, 'skeleton-arm'), -ARM.x, ARM.y, 0); // P.ArmL
    addPart(mesh('SkelArm', k.bone, 'skeleton-arm'), ARM.x, ARM.y, 0); // P.ArmR
    addPart(mesh('SkelFemur', k.bone, 'skeleton-femur'), -FEMUR.x, FEMUR.y, 0); // P.FemurL
    addPart(mesh('SkelFemur', k.bone, 'skeleton-femur'), FEMUR.x, FEMUR.y, 0); // P.FemurR
    addPart(mesh('SkelShin', k.bone, 'skeleton-shin'), -SHIN.x, SHIN.y, 0); // P.ShinL
    addPart(mesh('SkelShin', k.bone, 'skeleton-shin'), SHIN.x, SHIN.y, 0); // P.ShinR

    // Round shield on the left arm: banded wood planks + iron rim, bands, rivets and boss.
    const shield = new Container3D({ label: 'skeleton-shield' });
    shield.addChild(mesh('SkelShieldWood', k.wood, 'skeleton-shield-wood'), mesh('SkelShieldIron', k.iron, 'skeleton-shield-iron'));
    addPart(shield, SHIELD.x, SHIELD.y, SHIELD.z); // P.Shield
  }

  get position(): Vector3 {
    return this.root.position;
  }

  /** World position of a point `up` metres above the skeleton's feet (follows the rider's snail and scale). */
  private worldAbove(up: number): Vector3 {
    return this.root.toGlobal({ x: 0, y: up, z: 0 }, this.worldPos);
  }

  /** Swipe hit from world direction (fromDirX, fromDirZ): star, sparks, BONK, and the bones scatter along it. */
  bonk(fromDirX: number, fromDirZ: number): boolean {
    return this.scatter(fromDirX, fromDirZ, null);
  }

  /**
   * Trailer hook: a bonk whose hit direction comes from the view camera, so the bones scatter across and away from
   * the lens, and BONK sits beside the skull, in frame at 3-6 m. False if the skeleton is already down.
   * Scatter + reassembly take 2.65 s: start it at least that long before the finale's burst (cheer mode).
   */
  bonkFromCamera(): boolean {
    const here = this.root.getGlobalPosition(this.worldPos);
    const view = viewCameraPosition(this.root, this.viewPos);
    let ax = 0;
    let az = -1;
    if (view) {
      const len = Math.hypot(here.x - view.x, here.z - view.z);
      if (len > 1e-3) {
        ax = (here.x - view.x) / len;
        az = (here.z - view.z) / len;
      }
    }
    // screen right of a view looking along (ax, az)
    const rx = -az;
    const rz = ax;
    const dx = ax + rx * TRAILER_BONK.across;
    const dz = az + rz * TRAILER_BONK.across;
    const k = this.root.scale.y;
    const w = this.worldAbove(TRAILER_BONK.bonkUp);
    const bonkAt = {
      x: w.x - rx * TRAILER_BONK.bonkSide * k - ax * TRAILER_BONK.bonkNear * k,
      y: w.y,
      z: w.z - rz * TRAILER_BONK.bonkSide * k - az * TRAILER_BONK.bonkNear * k,
    };
    return this.scatter(dx, dz, bonkAt);
  }

  private scatter(fromDirX: number, fromDirZ: number, bonkAt: { x: number; y: number; z: number } | null): boolean {
    if (this.state === 'scattered') return false;
    this.state = 'scattered';
    this.stateTimer = 0;
    this.lastStepIndex = -1;
    const w = bonkAt ?? this.worldAbove(2.2);
    const hit = this.worldAbove(1.9);
    this.audio.emit('skeleton_scatter', { x: hit.x, y: hit.y - 0.6, z: hit.z });
    this.popups.spawn('BONK!', w.x, w.y, w.z, TRAILER_BONK.bonkHeight * this.root.scale.y);
    // M5 swipe impact: a 4-point hit star on the skull and a short spark trail along the swipe
    this.popups.spawnImpact(hit.x, hit.y, hit.z, fromDirX, fromDirZ, this.phase + 1);
    this.inkFilter.pulseSpeedLines(0.45);

    // the parts move in root space: turn the world hit direction into it (patrol yaw, a rider's snail)
    const here = this.root.getGlobalPosition(this.worldPos);
    this.root.toLocal(here, undefined, V_A);
    this.root.toLocal({ x: here.x + fromDirX, y: here.y, z: here.z + fromDirZ }, undefined, V_B);
    let lx = V_B.x - V_A.x;
    let lz = V_B.z - V_A.z;
    const ll = Math.hypot(lx, lz);
    const wl = Math.hypot(fromDirX, fromDirZ);
    if (ll > 1e-6) {
      lx = (lx / ll) * wl;
      lz = (lz / ll) * wl;
    }

    const r = this.rand;
    for (const p of this.parts) {
      p.vel[0] = lx * 3.2 + (r() - 0.5) * 4.5;
      p.vel[1] = 3.2 + r() * 3.8;
      p.vel[2] = lz * 3.2 + (r() - 0.5) * 4.5;
      p.angVel[0] = (r() - 0.5) * 10;
      p.angVel[1] = (r() - 0.5) * 10;
      p.angVel[2] = (r() - 0.5) * 10;
    }
    return true;
  }

  /**
   * Trailer hook: rest pose, seeded patrol start and seeded bonk tumble, patrol state, head forward, alert cleared,
   * trailer mark cleared. A walker then patrols from its seeded angle (0.65 rad/s around its home).
   */
  reset(): void {
    this.state = 'patrol';
    this.stateTimer = 0;
    this.alerted = false;
    this.backwardsHeadGag = 0;
    this.eyeFlare = 0;
    this.lastStepIndex = -1;
    this.staged = null;
    this.patrolAngle = this.startPatrolAngle;
    this.rand = mulberry32(this.randSeed);
    for (const p of this.parts) {
      p.mesh.position.set(p.restPos[0], p.restPos[1], p.restPos[2]);
      p.mesh.rotation.set(0, 0, 0);
      p.vel.fill(0);
      p.angVel.fill(0);
    }
    this.headGroup.rotation.set(0, 0, 0);
    if (this.patrolRadius > 0.1) {
      const a = this.patrolAngle;
      this.root.position.set(this.homePos.x + Math.cos(a) * this.patrolRadius, this.homePos.y, this.homePos.z + Math.sin(a) * this.patrolRadius);
      this.root.rotation.y = Math.atan2(-Math.sin(a), Math.cos(a));
    } else {
      this.root.position.copyFrom(this.homePos);
    }
  }

  /**
   * Trailer hook: hold this walker on a mark (parent-local x, z; facing `yaw`, rad, as `root.rotation.y`) instead of
   * patrolling: it stands with an idle bob and its skull still turns to the camera. A bonk scatters it there and it
   * reassembles on the mark. `reset()` releases it.
   */
  stageAt(x: number, z: number, yaw: number): void {
    this.staged = { x, z, yaw };
    this.root.position.set(x, this.homePos.y, z);
    this.root.rotation.y = yaw;
  }

  setCheerMode(active: boolean): void {
    this.state = active ? 'cheer' : 'patrol';
    this.stateTimer = 0;
    if (!active) this.root.position.y = this.homePos.y;
  }

  private isChainVisible(): boolean {
    let cur: Container3D | null = this.root;
    while (cur) {
      if (!cur.visible) return false;
      cur = cur.parent;
    }
    return true;
  }

  update(time: number, dt: number, playerPos: Vector3): void {
    if (!this.isChainVisible()) {
      this.lastStepIndex = -1;
      if (this.state === 'patrol' && !this.staged && this.patrolRadius > 0.1) {
        this.patrolAngle += dt * 0.65;
      }
      return;
    }
    const here = this.root.getGlobalPosition(this.worldPos);
    const dist = Math.hypot(playerPos.x - here.x, playerPos.z - here.z);

    if (this.state === 'patrol') {
      // Patrol hop (a trailer mark holds the walker in place)
      if (this.staged) {
        this.root.position.set(this.staged.x, this.homePos.y, this.staged.z);
        this.root.rotation.y = this.staged.yaw;
      } else if (this.patrolRadius > 0.1) {
        this.patrolAngle += dt * 0.65;
        const nx = this.homePos.x + Math.cos(this.patrolAngle) * this.patrolRadius;
        const nz = this.homePos.z + Math.sin(this.patrolAngle) * this.patrolRadius;
        const dx = nx - this.root.position.x;
        const dz = nz - this.root.position.z;
        this.root.position.set(nx, this.homePos.y, nz);
        this.root.rotation.y = Math.atan2(dx, dz);
      }
      this.poseWalk(time, false);
      // Emit crisp bony stone footsteps in sync with each foot plant (sin(s) zero-crossings) while patrolling
      if (!this.staged && this.patrolRadius > 0.1) {
        const stepIdx = Math.floor((time * 6.5 + this.phase) / Math.PI);
        if (this.lastStepIndex >= 0 && stepIdx !== this.lastStepIndex && dist < 26) {
          const footPos = this.root.getGlobalPosition(this.worldPos);
          this.audio.emit('skeleton_step', { x: footPos.x, y: footPos.y + 0.08, z: footPos.z });
        }
        this.lastStepIndex = stepIdx;
      } else {
        this.lastStepIndex = -1;
      }

      // Backwards head gag recovery
      if (this.backwardsHeadGag > 0) {
        this.backwardsHeadGag -= dt;
        if (this.backwardsHeadGag <= 0.4) {
          this.headGroup.rotation.y = lerp(this.headGroup.rotation.y, 0, 1 - Math.exp(-12 * dt));
        }
      } else {
        // M5: the skull turns toward the camera within ~14 m (clamped), so the glowing eyes read from the F5 view
        // even while the body walks away on its patrol circle
        const view = viewCameraPosition(this.root, this.viewPos);
        let want = 0;
        if (view) {
          this.root.toLocal(view, undefined, this.viewLocal);
          const d = Math.hypot(this.viewLocal.x, this.viewLocal.z) * this.root.scale.y;
          const w = 1 - Math.min(1, Math.max(0, (d - 11) / 3));
          want = Math.max(-HEAD_LOOK.maxYaw, Math.min(HEAD_LOOK.maxYaw, Math.atan2(this.viewLocal.x, this.viewLocal.z))) * w;
        }
        this.headGroup.rotation.y = lerp(this.headGroup.rotation.y, want, 1 - Math.exp(-HEAD_LOOK.rate * dt));
      }

      if (dist < 6.5 && !this.alerted) {
        this.alerted = true;
        const headWorld = this.headGroup.getGlobalPosition(new Vector3());
        this.audio.emit('skeleton_alert', { x: headWorld.x, y: headWorld.y, z: headWorld.z });
        // small graphic "!" just above the pot helmet (a marker, not a plaque) and only a hint of speed lines. It
        // rides on the root at the head's point (seated riders sit lower), so it stays over a rider whose snail walks
        // on; it does not follow the skull itself, which a swipe right after the alert sends flying.
        const head = this.root.toLocal(headWorld, undefined, this.worldPos);
        const local = { x: head.x, y: head.y + ALERT.above, z: head.z };
        this.popups.spawn('!', 0, 0, 0, ALERT.height * this.root.scale.y, 0.95, { node: this.root, local });
        this.inkFilter.pulseSpeedLines(0.14);
        this.eyeFlare = 1;
      } else if (dist > 9.0) {
        this.alerted = false;
      }
      this.updateEyes(time, dt);
      return;
    }

    if (this.state === 'scattered') {
      this.stateTimer += dt;
      // bones land on the real floor (the rider's root sits on its snail, above the ground)
      const floorY = 0.14 - (this.patrolRadius <= 0.1 ? this.root.position.y / this.root.scale.y : 0);
      for (const p of this.parts) {
        p.vel[1] -= 13.5 * dt;
        p.mesh.position.x += p.vel[0] * dt;
        p.mesh.position.y += p.vel[1] * dt;
        p.mesh.position.z += p.vel[2] * dt;
        p.mesh.rotation.x += p.angVel[0] * dt;
        p.mesh.rotation.y += p.angVel[1] * dt;
        p.mesh.rotation.z += p.angVel[2] * dt;

        if (p.mesh.position.y < floorY) {
          p.mesh.position.y = floorY;
          p.vel[1] = Math.abs(p.vel[1]) * 0.42;
          p.vel[0] *= 0.65;
          p.vel[2] *= 0.65;
          p.angVel[0] *= 0.6;
          p.angVel[1] *= 0.6;
          p.angVel[2] *= 0.6;
        }
      }

      if (this.stateTimer >= 2.0) {
        this.state = 'reassembling';
        this.stateTimer = 0;
        const w = this.worldAbove(2.1);
        this.audio.emit('skeleton_reassemble', { x: w.x, y: w.y - 0.6, z: w.z });
        this.popups.spawn('CLACK!', w.x, w.y, w.z, 0.8 * this.root.scale.y);
      }
      this.updateEyes(time, dt);
      return;
    }

    if (this.state === 'reassembling') {
      this.stateTimer += dt;
      const k = 1 - Math.exp(-10 * dt);
      for (const p of this.parts) {
        p.mesh.position.x = lerp(p.mesh.position.x, p.restPos[0], k);
        p.mesh.position.y = lerp(p.mesh.position.y, p.restPos[1], k);
        p.mesh.position.z = lerp(p.mesh.position.z, p.restPos[2], k);
        p.mesh.rotation.x = lerp(p.mesh.rotation.x, 0, k);
        p.mesh.rotation.y = lerp(p.mesh.rotation.y, 0, k);
        p.mesh.rotation.z = lerp(p.mesh.rotation.z, 0, k);
      }

      if (this.stateTimer >= 0.65) {
        this.state = 'patrol';
        this.headGroup.rotation.y = Math.PI; // Backwards skull gag!
        this.backwardsHeadGag = 1.25;
      }
      this.updateEyes(time, dt);
      return;
    }

    if (this.state === 'cheer') {
      const bounce = Math.abs(Math.sin(time * 9.0 + this.phase));
      // the rider bounces in its saddle (a hop off it would leave the snail); walkers jump
      this.root.position.y = this.homePos.y + bounce * (this.patrolRadius <= 0.1 ? 0.06 : 0.35);
      this.poseWalk(time, true);
      this.jaw.position.y = JAW_Y - bounce * 0.08;
      this.updateEyes(time, dt);
    }
  }

  /** Eyes: idle blink, alert flare (wide and orange, decays over ~0.6 s). */
  private updateEyes(time: number, dt: number): void {
    this.eyeFlare = Math.max(0, this.eyeFlare - dt * 1.6);
    const k = skeletonKit();
    const mat = this.eyeFlare > EYE_FLARE_ON ? k.eyeFlare : k.eye;
    if (this.eyeL.material !== mat) {
      this.eyeL.material = mat;
      this.eyeR.material = mat;
    }
    const wide = 1 + 0.45 * this.eyeFlare;
    const blink = this.state === 'patrol' && Math.sin(time * 2.1 + this.phase) > 0.96 ? 0.15 : 1.0;
    this.eyeL.scale.set(wide, wide * blink, wide);
    this.eyeR.scale.set(wide, wide * blink, wide);
  }

  /**
   * Walk cycle on the rest pose: torso bob, head wobble, jaw clack, arms and legs swing about their
   * joints (shoulder, hip, knee stay attached). The rider (no patrol) only bobs and sways its arms.
   * Cheer: same bob, the sword arm waves overhead.
   */
  private poseWalk(time: number, cheer: boolean): void {
    if (this.patrolRadius <= 0.1) {
      this.poseRide(time, cheer);
      return;
    }
    const s = time * 6.5 + this.phase;
    const hop = Math.abs(Math.sin(s));
    const marching = this.patrolRadius > 0.1 && !cheer && !this.staged;
    const swing = Math.sin(s);
    const P_ = this.parts;

    const torsoLift = hop * 0.07;
    P_[P.Ribcage].mesh.position.set(0, RIBCAGE_Y + torsoLift, 0);
    P_[P.Ribcage].mesh.rotation.set(0, swing * 0.06, 0);
    P_[P.Pelvis].mesh.position.set(0, PELVIS_Y + hop * 0.03, 0);
    P_[P.Pelvis].mesh.rotation.set(0, -swing * 0.05, 0);
    this.headGroup.position.set(0, HEAD_Y + hop * 0.1, 0);
    this.headGroup.rotation.z = swing * 0.07;
    this.jaw.position.y = JAW_Y - hop * 0.055;

    // Arms swing opposite to the legs; the shield arm only sways (it holds the shield up).
    const armSwing = marching ? 0.45 : 0.12;
    this.swingAbout(P_[P.ArmR].mesh, ARM.x, ARM.y + torsoLift, 0, ARM_TOP, -swing * armSwing);
    if (cheer) {
      // wave overhead (rotate about z, hand up and out)
      const a = 2.5 + Math.sin(time * 14) * 0.3;
      const m = P_[P.ArmR].mesh;
      m.rotation.set(0, 0, a);
      m.position.set(ARM.x + ARM_TOP * Math.sin(a), ARM.y + torsoLift + ARM_TOP - ARM_TOP * Math.cos(a), 0);
    }
    const shieldSwing = swing * 0.1;
    this.swingAbout(P_[P.ArmL].mesh, -ARM.x, ARM.y + torsoLift, 0, ARM_TOP, shieldSwing);
    P_[P.Shield].mesh.position.set(SHIELD.x, SHIELD.y + torsoLift, SHIELD.z - shieldSwing * 0.25);
    P_[P.Shield].mesh.rotation.set(shieldSwing * 0.5, 0, 0);

    // Legs: femur about the hip, shin about the knee (follows the femur's knee point).
    const legSwing = marching ? 0.42 : 0;
    this.poseLeg(P_[P.FemurL].mesh, P_[P.ShinL].mesh, -FEMUR.x, -swing * legSwing);
    this.poseLeg(P_[P.FemurR].mesh, P_[P.ShinR].mesh, FEMUR.x, swing * legSwing);
  }

  /**
   * The proud snail rider: seated on the crystal snail's saddle (tools/blender/creatures/snail.py prints the seat:
   * snail-local y 0.795, z -0.065; main.ts puts the rider root at (0, 0.55, -0.1), scale 0.45), legs astride the
   * shell, chin up, a fist raised high, the shield arm forward. A slow sway follows the snail's crawl.
   */
  private poseRide(time: number, cheer = false): void {
    const s = time * 3.2 + this.phase;
    const sway = Math.sin(s);
    const bob = Math.abs(Math.sin(s)) * 0.025;
    const P_ = this.parts;
    const seatY = RIDER_SEAT.y;
    const z = RIDER_SEAT.z;
    const pelvisY = seatY + 0.07;
    const ribY = pelvisY + (RIBCAGE_Y - PELVIS_Y) + bob;
    P_[P.Pelvis].mesh.position.set(0, pelvisY, z);
    P_[P.Pelvis].mesh.rotation.set(-0.08, 0, 0);
    P_[P.Ribcage].mesh.position.set(0, ribY, z - 0.02);
    P_[P.Ribcage].mesh.rotation.set(-0.1, sway * 0.04, sway * 0.03);
    this.headGroup.position.set(0, ribY + (HEAD_Y - RIBCAGE_Y) + bob * 0.6, z - 0.05);
    this.headGroup.rotation.x = -0.16; // chin up
    this.headGroup.rotation.z = sway * 0.05;
    this.jaw.position.y = JAW_Y - Math.max(0, Math.sin(time * 5.0 + this.phase)) * 0.04;

    // sword arm: a fist raised high and out to the side ("Onward!"), pumping slowly; shield arm forward
    const armY = ribY + (ARM.y - RIBCAGE_Y);
    const fist = cheer ? 2.5 + Math.sin(time * 14 + this.phase) * 0.25 : 2.38 + Math.sin(time * 2.2 + this.phase) * 0.08;
    const armR = P_[P.ArmR].mesh;
    armR.rotation.set(0, 0, fist);
    armR.position.set(ARM.x + ARM_TOP * Math.sin(fist), armY + ARM_TOP - ARM_TOP * Math.cos(fist), z - 0.02);
    this.swingAbout(P_[P.ArmL].mesh, -ARM.x, armY, z - 0.02, ARM_TOP, -0.55);
    P_[P.Shield].mesh.position.set(SHIELD.x + 0.02, armY + (SHIELD.y - ARM.y) + 0.06, z + SHIELD.z + 0.12);
    P_[P.Shield].mesh.rotation.set(-0.1, -0.15, 0);

    // legs astride the shell: femurs out to the sides about the hips, shins hang from the knees
    const hipY = pelvisY - (PELVIS_Y - (FEMUR.y + FEMUR_TOP));
    for (const [femur, shin, side] of [[P_[P.FemurL].mesh, P_[P.ShinL].mesh, -1], [P_[P.FemurR].mesh, P_[P.ShinR].mesh, 1]] as const) {
      const a = side * (1.15 + sway * side * 0.05);
      femur.rotation.set(0, 0, a);
      femur.position.set(side * FEMUR.x + FEMUR_TOP * Math.sin(a), hipY - FEMUR_TOP * Math.cos(a), z + 0.02);
      const kneeX = femur.position.x - FEMUR_BOT * Math.sin(a);
      const kneeY = femur.position.y + FEMUR_BOT * Math.cos(a);
      const dangle = -side * 0.18 + Math.sin(time * 2.6 + side + this.phase) * 0.08;
      shin.rotation.set(0.15, 0, dangle);
      shin.position.set(kneeX + SHIN_TOP * Math.sin(dangle), kneeY - SHIN_TOP * Math.cos(dangle), z + 0.04);
    }
  }

  /** Rotate a part by `angle` about x around the joint at part-local (0, anchorY, 0). */
  private swingAbout(m: Mesh3D | Container3D, px: number, py: number, pz: number, anchorY: number, angle: number): void {
    m.rotation.set(angle, 0, 0);
    m.position.set(px, py + anchorY - anchorY * Math.cos(angle), pz - anchorY * Math.sin(angle));
  }

  private poseLeg(femur: Mesh3D | Container3D, shin: Mesh3D | Container3D, x: number, angle: number): void {
    this.swingAbout(femur, x, FEMUR.y, 0, FEMUR_TOP, angle);
    // knee point = femur pivot + R(angle) * (0, FEMUR_BOT, 0); the shin's top sits 1.5 cm into it (rest overlap)
    const kneeY = femur.position.y + FEMUR_BOT * Math.cos(angle);
    const kneeZ = femur.position.z + FEMUR_BOT * Math.sin(angle);
    const restGap = FEMUR.y + FEMUR_BOT - (SHIN.y + SHIN_TOP);
    const shinAngle = angle * 0.5 + Math.max(0, angle) * 0.6; // the trailing leg bends its knee
    shin.rotation.set(shinAngle, 0, 0);
    shin.position.set(x, kneeY - restGap - SHIN_TOP * Math.cos(shinAngle), kneeZ - SHIN_TOP * Math.sin(shinAngle));
  }
}

/** Deterministic 0..1 hash of a position (seed picks an independent stream). */
function hash01(x: number, z: number, seed: number): number {
  const v = Math.sin(x * 12.9898 + z * 78.233 + seed * 37.719) * 43758.5453;
  return v - Math.floor(v);
}

/** Small seeded PRNG (bonk scatter): same hit, same tumble, so captures repeat. */
function mulberry32(seed: number): () => number {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
