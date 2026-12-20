import {
  Camera3D,
  Container3D,
  CylinderGeometry,
  FlatMaterial,
  type Geometry3D,
  type Material3D,
  Mesh3D,
  ParticleContainer3D,
  Quaternion,
  type ShaderBit,
  SphereGeometry,
  Vector3,
} from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import type { AudioHooks } from '../engine/AudioHooks';
import { clamp, lerp, smoothstep } from '../engine/mathUtils';
import { getModelGeometry, hasModel } from '../engine/ModelLibrary';
import { createSoftDotTexture } from '../geometry/ProceduralTextures';
import { makeToon, type ToonZone } from '../look/materials';
import { PALETTE, SKY } from '../look/palette';
import { makeGemMaterial } from './chest/chestMaterials';
import type { ComicPopupManager } from './ComicPopup';
import { localColorBit, setLocalKeep } from './creatureMaterials';
import { type PaintedPbrOptions, makePaintedPbr, makeSoftDisc } from '../look/pbr/pbrPainted';
import { SLICE } from '../look/pbr/sliceFlag';
import { vcLumaPct } from '../look/pbr/vcRef';

export type SnailGardenKind = 'flower' | 'mushroom' | 'cottage' | 'crystal';

export interface SnailOptions {
  parent: Container3D;
  position: { x: number; y: number; z: number };
  garden: SnailGardenKind;
  patrolRadius?: number;
  audio: AudioHooks;
  popups: ComicPopupManager;
}

// ------------------------------------------------------------------------------------------------
// Model (tools/blender/creatures/snail.py). Pivots mirror the Blender script (snail root space).
// ------------------------------------------------------------------------------------------------
const MODEL = 'creatures/snail';
const PART_NAMES = [
  'SnailBody',
  'SnailBodyCrystal',
  'SnailStalk',
  'SnailStalkCrystal',
  'SnailShell',
  'SnailShellCrystal',
  'SnailMoss',
  'SnailMossCrystal',
  'SnailFlowers',
  'SnailToadstools',
  'SnailCottage',
  'SnailCottageGlow',
  'SnailCrystals',
  'SnailSaddle',
] as const;
type PartName = (typeof PART_NAMES)[number];

const SHELL_PIVOT = { x: 0, y: 0.115, z: -0.06 };
const STALK_BASE = { x: 0.062, y: 0.385, z: 0.375 };
/** Scratch turns for the ground tilt (allocated once). */
const Q_YAW = new Quaternion();
const Q_TILT = new Quaternion();
const Q_A = new Quaternion();
const Q_B = new Quaternion();
const Q_C = new Quaternion();
const AXIS_X = { x: 1, y: 0, z: 0 } as const;
const AXIS_Y = { x: 0, y: 1, z: 0 } as const;
const AXIS_Z = { x: 0, y: 0, z: 1 } as const;
const V_VIEW = new Vector3();
const V_LOCAL = new Vector3();
/**
 * Snails notice you (M5): within `near` m of the camera both eye stalks turn toward it (yaw clamped to `maxYaw`) and
 * crane back to look up at it (lean = elevation x `leanGain`, clamped to `maxLean`); past `far` m they idle.
 * `rate` smooths the attention weight, `follow` the stalk aim.
 */
const NOTICE = { near: 3.4, far: 4.6, maxYaw: 1.25, maxLean: 0.55, leanGain: 0.8, rate: 4, follow: 9 } as const;
/**
 * Trailer glide (wave 3, `setGlideWatch(true)`): a gliding camera spends ~2 s inside the walking range, so the trailer
 * widens it and the stalks react and track faster. Same yaw clamp: the glide must pass the snail's front side.
 */
const GLIDE_NOTICE = { near: 5.5, far: 7.0, rate: 8, follow: 14 } as const;
/**
 * Tuck-and-peek after a nearby swipe (s after `startle()`): both stalks snap in, hide until `hide`, the left stalk
 * peeks half out and glances left-right until `peek`, then both pop out (the right one `lagR` later) and look again.
 */
const TUCK = { total: 1.6, hide: 0.62, peek: 1.12, lagR: 0.1, body: 1.1, peekScale: 0.55, tucked: 0.12 } as const;
/** Stalk length spring: snaps in, overshoots a little on the way out. */
const STALK_SPRING = { stiffness: 260, damping: 13 } as const;
/** The view camera (found once from the scene root); snails look at it, so a trailer or custom camera works too. */
let viewCamera: Container3D | null = null;
/** Ground-tilt probes (snail-local metres): head/tail along the foot, left/right across it. */
const TILT_PROBE = { along: 0.3, across: 0.16 } as const;

/** Root scale (the model is authored at 1 = 0.62 m tall). The rider skeleton scales with its snail. */
const SNAIL_SCALE = { meadow: 1.3, crystal: 1.15 } as const;

/** Chimney top in the shell group's space (tools/blender/creatures/snail.py prints it). */
const CHIMNEY_TOP = { x: 0.036, y: 0.88, z: -0.079 } as const;
/** Storybook chimney smoke: opaque cream puffs that grow, drift back and shrink away (shell-group metres, s). */
const SMOKE = { count: 6, period: 4.6, rise: 0.3, driftX: 0.13, driftZ: -0.15, wobble: 0.03, r0: 0.02, r1: 0.066 } as const;

/** Cottage windows: lit from within (blooms softly at dusk-gold). */
const WINDOW_GLOW = 2.6;
/** Crystal garden: albedo glow (cyan and magenta facets keep their own hue). */
const CRYSTAL_GLOW = 0.55;
/** Dungeon local-colour keep [amount, value floor, shadow keep, cool shadow] (see creatureMaterials). */
const LOCAL_KEEP_DUNGEON = [0.55, 0.3, 1, 0.25] as const;
/**
 * Wave 8 (pbr-8, lead-approved, SLICE only; Neon's values): painted PBR twins (pbrPainted.ts) of the shell and of the
 * body + eyestalks; the painted colours stay as authored (no `to`), the props (toadstools, cottage, saddle, flowers,
 * moss, windows, crystals) keep their toon. Shell: glazed ceramic (roughness 0.35, a brighter capped highlight, the
 * Fresnel sheen; the painted spiral bands give the relief through the crevice term: no object-space varying for a
 * bump map, and a world-space one would swim on the moving shell). Body: damp organic (roughness 0.42). `gain`
 * keeps the toon's value in the sun (A/B shots/pbr/w8g/snail3: snail mean luma 124 -> 125). The glaze: sheen 2 (a pale
 * sky gloss toward the rim, shell value +4 %, A/B snail7) and `glaze` 0.6 (the highlight stays pale past the soft cap;
 * peak <= 1.12 + 0.6 x 0.6 = 1.48).
 */
const SNAIL_PBR = {
  shell: { from: [0.69, 0.35, 0.13], gain: 1.2, roughness: 0.35, crevice: 0.35, highlightMax: 0.6, sheen: 2, glaze: 0.6 },
  body: { from: [0.815, 0.72, 0.396], gain: 1.12, roughness: 0.42, crevice: 0.3, highlightMax: 0.15 },
} as const satisfies Record<string, PaintedPbrOptions>;
/** SLICE only: the soft contact darkening under the foot (pbrPainted.makeSoftDisc: radius m, opacity, lift m). The shadow
 * mesh scale (0.62, 1, 1.12) narrows it to ~0.5 m half-width, so r 0.8 is the size that reads past the foot (nave floor
 * -12 % around the foot, A/B shots/pbr/w8g/snail10). */
const SNAIL_DISC = { radius: 0.8, opacity: 0.85, lift: 0.01 } as const;

interface ZoneMaterials {
  /** Body, stalks, eyes, toadstools, cottage, saddle: one painted (vertex colour) toon material. */
  creature: ToonMaterial;
  /** Tiny flowers: no ink outline (a 2.8 cm contour would swallow them). */
  creatureNoOutline: ToonMaterial;
  /** Glossy shell: tighter, stronger specular and a brighter rim than the body (SLICE: painted PBR glaze). */
  shell: ToonMaterial | Material3D;
  /** Body + eyestalks: `creature`, or its painted PBR twin with the slice on (the props keep `creature`). */
  body: ToonMaterial | Material3D;
  /** Soft moss cushion (foliage family: softer bands, no outline). */
  moss: ToonMaterial;
}

interface SnailKit {
  geo: Record<PartName, Geometry3D>;
  zone: Partial<Record<ToonZone, ZoneMaterials>>;
  windowGlow: ToonMaterial;
  crystals: ToonMaterial;
  shadowGeo: Geometry3D;
  shadowMat: FlatMaterial;
  smokeGeo: Geometry3D;
  smokeMat: ToonMaterial;
}

let kit: SnailKit | null = null;

/** Shared geometry + materials for every snail (the view instances equal pairs: four snails cost the draws of one). */
function snailKit(): SnailKit {
  if (kit) return kit;
  const has = hasModel(MODEL);
  const fallback = new SphereGeometry({ radius: 0.15, widthSegments: 10, heightSegments: 8 });
  const geo = {} as Record<PartName, Geometry3D>;
  for (const n of PART_NAMES) geo[n] = has ? getModelGeometry(MODEL, n) : fallback;
  const disc = SLICE.on ? makeSoftDisc(SNAIL_DISC.radius, SNAIL_DISC.opacity, SNAIL_DISC.lift) : null;
  kit = {
    geo,
    zone: {},
    windowGlow: makeToon('ember', { vertexColors: true, emissive: { color: PALETTE.emberGold, strength: WINDOW_GLOW }, label: 'snail-window' }),
    crystals: makeGemMaterial(CRYSTAL_GLOW, false, 'snail-crystals'),
    shadowGeo: disc?.geometry ?? new CylinderGeometry({ radiusTop: 0.5, radiusBottom: 0.5, height: 0.02, radialSegments: 16 }),
    shadowMat: disc?.material ?? new FlatMaterial({ baseColor: PALETTE.dungeonDeep, alphaMode: 'blend', alpha: 0.32 }),
    smokeGeo: new SphereGeometry({ radius: 1, widthSegments: 12, heightSegments: 8 }),
    smokeMat: makeToon('cloud', { color: SKY.cloudLit, label: 'snail-smoke' }),
  };
  return kit;
}

/**
 * Trail sparkles (nature, wave 3 M2; borrowed from creatures): soft additive glow quads instead of the old flat emissive
 * spheres, which read as hard cream discs with a bloom rim. Every snail of one glow colour shares one quad pool, so
 * all their sparkles draw in one call. A halo plus a small hot core; the boost bit pushes both into HDR so they still
 * bloom softly. Depth tested, no depth write, no outline, no shadow (ParticleContainer3D defaults).
 */
const SPARKLE = { halo: 0.22, haloAlpha: 0.8, core: 0.075, coreAlpha: 0.95, slotsPerSnail: 12, capacity: 96 } as const;
const sparkleBoostBit: ShaderBit = {
  name: 'snailSparkleBoost',
  gpu: { fragment: { material: /* wgsl */ `
  albedo *= 1.8;
` } },
  gl: { fragment: { material: /* glsl */ `
  albedo *= 1.8;
` } },
};
type SparkleKind = 'meadow' | 'dungeon';
const SPARKLE_COLOR: Record<SparkleKind, { halo: number; core: number }> = {
  meadow: { halo: PALETTE.emberGold, core: 0xfff1c4 },
  dungeon: { halo: PALETTE.crystalCyan, core: 0xe4fbff },
};
const sparklePools: Partial<Record<SparkleKind, { pc: ParticleContainer3D; next: number }>> = {};

/** The shared quad pool for one glow colour (made under the first snail's parent) and this snail's first slot. */
function claimSparkleSlots(kind: SparkleKind, parent: Container3D): { pc: ParticleContainer3D; base: number } {
  let pool = sparklePools[kind];
  if (!pool) {
    const pc = new ParticleContainer3D({
      texture: createSoftDotTexture(64),
      capacity: SPARKLE.capacity,
      blendMode: 'add',
      extraBits: [sparkleBoostBit],
      label: `snail-sparkles-${kind}`,
      parent,
    });
    pool = sparklePools[kind] = { pc, next: 0 };
  }
  const base = pool.next % SPARKLE.capacity;
  pool.next += SPARKLE.slotsPerSnail;
  return { pc: pool.pc, base };
}

function zoneMaterials(zone: ToonZone): ZoneMaterials {
  const k = snailKit();
  const existing = k.zone[zone];
  if (existing) return existing;
  // Dungeon: keep the crystal snail's lilac body and indigo shell under the orange brazier and the cyan pools.
  const dungeon = zone === 'dungeon';
  const keep = (mat: ToonMaterial): ToonMaterial => (dungeon ? setLocalKeep(mat, ...LOCAL_KEEP_DUNGEON) : mat);
  const postBits = dungeon ? [localColorBit] : undefined;
  const shell = keep(makeToon('creature', { vertexColors: true, zone, postBits, specularSize: 0.16, rimIntensity: 0.5, label: `snail-shell-${zone}` }));
  // glossy: strong specular (zParams.w) on the shell only
  const zp = shell.data.zParams as ArrayLike<number>;
  shell.data.zParams = [zp[0], zp[1], zp[2], 1.0];
  const creature = keep(makeToon('creature', { vertexColors: true, zone, postBits, label: `snail-${zone}` }));
  const pbr = (ref: ToonMaterial, o: PaintedPbrOptions, part: PartName, label: string): Material3D => {
    const p = makePaintedPbr(ref, { ...o, ref: vcLumaPct(k.geo[part], 0.9, 0.5), zone: dungeon ? 'dungeon' : 'meadow', label, postBits });
    if (dungeon) p.data.localKeep = [...LOCAL_KEEP_DUNGEON];
    return p;
  };
  const m: ZoneMaterials = {
    creature,
    body: SLICE.on ? pbr(creature, SNAIL_PBR.body, dungeon ? 'SnailBodyCrystal' : 'SnailBody', `snail-body-${zone}`) : creature,
    creatureNoOutline: makeToon('creature', { vertexColors: true, zone, outline: false, label: `snail-flowers-${zone}` }),
    shell: SLICE.on ? pbr(shell, SNAIL_PBR.shell, dungeon ? 'SnailShellCrystal' : 'SnailShell', `snail-shell-${zone}`) : shell,
    moss: makeToon('foliage', { vertexColors: true, zone, label: `snail-moss-${zone}` }),
  };
  k.zone[zone] = m;
  return m;
}

/**
 * Overgrown garden/crystal snail with zero rigging:
 * - Glossy spiral ridged shell carrying a mossy miniature diorama (flowers, spotted toadstools, a tiny
 *   timber cottage with glowing windows, or a crystal garden with a saddle for the skeleton rider)
 * - Squishy crawl pulse, springy eyestalks that tuck in with a cute shell hop when approached or tapped
 * - Drops collectible glowing sparkle motes along its trail
 */
export class SnailEntity {
  readonly root: Container3D;
  private readonly body: Mesh3D;
  private readonly shellGroup: Container3D;
  private readonly eyeStalkL: Mesh3D;
  private readonly eyeStalkR: Mesh3D;
  private readonly sparkles: { pos: Vector3; active: boolean; age: number }[] = [];
  private readonly sparklePc: ParticleContainer3D;
  private readonly sparkleBase: number;
  private readonly sparkleColor: { halo: number; core: number };
  private readonly smoke: Mesh3D[] = [];

  private readonly centerX: number;
  private readonly centerZ: number;
  private readonly baseY: number;
  private readonly patrolRadius: number;
  private readonly audio: AudioHooks;
  private readonly popups: ComicPopupManager;
  private readonly sampleY?: (x: number, z: number) => number;

  // Seeded from the home position (not Math.random) so frozen captures and the trailer repeat exactly.
  private angle: number;
  private readonly startAngle: number;
  private glideWatch = false;
  private readonly phase: number;
  private tuckTimer = 0;
  private hopPhase = 0;
  /** Attention weight 0..1 (eye stalks aimed at the camera). */
  private notice = 0;
  private readonly stalkLen = [1, 1];
  private readonly stalkVel = [0, 0];
  private readonly stalkYaw = [0, 0];
  private readonly stalkLean = [0, 0];
  private sparkleSpawnTimer = 0;
  private nextSparkle = 0;

  constructor(opts: SnailOptions, sampleY?: (x: number, z: number) => number) {
    this.audio = opts.audio;
    this.popups = opts.popups;
    this.sampleY = sampleY;
    this.centerX = opts.position.x;
    this.centerZ = opts.position.z;
    this.baseY = opts.position.y;
    this.patrolRadius = opts.patrolRadius ?? 2.2;
    this.angle = hash01(opts.position.x, opts.position.z, 5) * Math.PI * 2;
    this.startAngle = this.angle;
    this.phase = hash01(opts.position.x, opts.position.z, 6) * 10;

    this.root = new Container3D({
      label: `snail-${opts.garden}`,
      position: { ...opts.position },
      parent: opts.parent,
    });
    // debug handle for the capture harness (`root.creature.reset()` etc.); not part of the API
    Object.defineProperty(this.root, 'creature', { value: this });

    const crystal = opts.garden === 'crystal';
    // Storybook scale: the shell garden rides clear of the meadow grass (blades reach ~0.45 m) and reads at 10 m.
    this.root.scale.set(crystal ? SNAIL_SCALE.crystal : SNAIL_SCALE.meadow);
    const k = snailKit();
    const m = zoneMaterials(crystal ? 'dungeon' : 'meadow');
    const mesh = (name: PartName, material: ToonMaterial | Material3D, label: string) => new Mesh3D({ geometry: k.geo[name], material, label });

    // Soft blob shadow
    this.root.addChild(new Mesh3D({ geometry: k.shadowGeo, material: k.shadowMat, position: { x: 0, y: 0.015, z: -0.02 }, scale: { x: 0.62, y: 1, z: 1.12 }, label: 'snail-shadow' }));

    // Squishy body (head, feelers and painted face included)
    this.body = mesh(crystal ? 'SnailBodyCrystal' : 'SnailBody', m.body, 'snail-body');
    this.root.addChild(this.body);

    // Twin eyestalks (one mesh, pivot at the stalk base on the head)
    const stalk = crystal ? 'SnailStalkCrystal' : 'SnailStalk';
    this.eyeStalkL = mesh(stalk, m.body, 'snail-stalk');
    this.eyeStalkL.position.set(-STALK_BASE.x, STALK_BASE.y, STALK_BASE.z);
    this.eyeStalkR = mesh(stalk, m.body, 'snail-stalk');
    this.eyeStalkR.position.set(STALK_BASE.x, STALK_BASE.y, STALK_BASE.z);
    this.root.addChild(this.eyeStalkL, this.eyeStalkR);

    // Glossy shell + mossy miniature diorama on top
    this.shellGroup = new Container3D({ label: 'snail-shell', position: { ...SHELL_PIVOT }, parent: this.root });
    this.shellGroup.addChild(
      mesh(crystal ? 'SnailShellCrystal' : 'SnailShell', m.shell, 'snail-shell'),
      mesh(crystal ? 'SnailMossCrystal' : 'SnailMoss', m.moss, 'snail-moss'),
    );
    if (opts.garden === 'flower') {
      this.shellGroup.addChild(mesh('SnailFlowers', m.creatureNoOutline, 'snail-flowers'));
    } else if (opts.garden === 'mushroom') {
      this.shellGroup.addChild(mesh('SnailToadstools', m.creature, 'snail-toadstools'));
    } else if (opts.garden === 'cottage') {
      this.shellGroup.addChild(mesh('SnailCottage', m.creature, 'snail-cottage'), mesh('SnailCottageGlow', k.windowGlow, 'snail-cottage-windows'));
      for (let i = 0; i < SMOKE.count; i++) {
        this.smoke.push(new Mesh3D({ geometry: k.smokeGeo, material: k.smokeMat, parent: this.shellGroup, label: 'snail-smoke' }));
      }
    } else {
      // Crystal garden: crystals at the rear and flanks, a saddle on top for the proud skeleton rider
      this.shellGroup.addChild(mesh('SnailCrystals', k.crystals, 'snail-crystals'), mesh('SnailSaddle', m.creature, 'snail-saddle'));
    }

    // Pool of 6 collectible trail sparkles (slots in the shared glow-quad pool: a halo and a core each)
    const sparkleKind: SparkleKind = crystal ? 'dungeon' : 'meadow';
    const claim = claimSparkleSlots(sparkleKind, opts.parent);
    this.sparklePc = claim.pc;
    this.sparkleBase = claim.base;
    this.sparkleColor = SPARKLE_COLOR[sparkleKind];
    for (let i = 0; i < 6; i++) this.sparkles.push({ pos: new Vector3(), active: false, age: 0 });
  }

  get position(): Vector3 {
    return this.root.position;
  }

  /** World position of the view camera, or the player's eye before the camera is found. */
  private viewerPosition(fallback: Vector3): Vector3 {
    if (!viewCamera) {
      let top = this.root as Container3D;
      while (top.parent) top = top.parent as Container3D;
      viewCamera = (top.children.find((c) => c instanceof Camera3D) as Container3D | undefined) ?? null;
    }
    return viewCamera ? viewCamera.getGlobalPosition(V_VIEW) : fallback;
  }

  /**
   * Trailer hook: back to the seeded patrol start (or `angle`, rad), no tuck, stalks out and idle. The snail then
   * crawls from there at 0.22 rad/s: position = home + patrolRadius (cos a, sin a), heading (local +Z) = (-sin a, cos a).
   */
  reset(angle?: number): void {
    this.angle = angle ?? this.startAngle;
    this.tuckTimer = 0;
    this.hopPhase = 0;
    this.notice = 0;
    for (let i = 0; i < 2; i++) {
      this.stalkLen[i] = 1;
      this.stalkVel[i] = 0;
      this.stalkYaw[i] = 0;
      this.stalkLean[i] = 0;
    }
    const nx = this.centerX + Math.cos(this.angle) * this.patrolRadius;
    const nz = this.centerZ + Math.sin(this.angle) * this.patrolRadius;
    this.root.position.set(nx, this.sampleY ? this.sampleY(nx, nz) : this.baseY, nz);
    this.orientToGround(nx, nz);
  }

  /** Trailer hook: a wider, quicker notice for a passing trailer camera (off = the walking range). */
  setGlideWatch(on: boolean): void {
    this.glideWatch = on;
  }

  /** A nearby swipe (PlayerController): quick tuck-and-peek with a shell hop and a BOING. */
  startle(): void {
    if (this.tuckTimer > TUCK.total - TUCK.hide) return;
    this.tuckTimer = TUCK.total;
    this.hopPhase = 1.0;
    // in front of the face (world space): clear of the shell garden and of a rider's BONK above it
    const w = this.root.toGlobal({ x: 0, y: 0.95, z: 0.62 });
    this.audio.emit('snail_tuck', { x: w.x, y: w.y - 0.35, z: w.z });
    this.popups.spawn('BOING!', w.x, w.y, w.z, 0.65 * this.root.scale.y);
  }

  /**
   * A front three-quarter view of this snail where it is now, for a shot bookmark (the F3 snail grove):
   * the player stands `dist` m away, `side` rad off the snail's heading, and looks down at the shell garden.
   * Returns a `PlayerController.teleportTo` pose (forward = (-sin yaw, -cos yaw)); the eye stays at
   * `eyeHeight` above the ground, as the controller keeps it. `dist` > 2.2 m keeps the snail from tucking.
   */
  showcasePose(dist = 3.1, side = -0.8, eyeHeight = 1.7): { x: number; y: number; z: number; yaw: number; pitch: number } {
    const p = this.root.position;
    const yaw = -this.angle + side; // heading (sin, cos) = (-sin angle, cos angle), turned `side` toward the camera
    const x = p.x + Math.sin(yaw) * dist;
    const z = p.z + Math.cos(yaw) * dist;
    const y = (this.sampleY ? this.sampleY(x, z) : this.baseY) + eyeHeight;
    const pitch = -Math.atan2(y - (p.y + 0.4 * this.root.scale.y), dist);
    return { x, y, z, yaw, pitch };
  }

  /**
   * Heading plus a tilt that lays the foot along the meadow slope (pitch from head/tail probes, roll from
   * left/right probes), so the longer foot neither floats over a downhill nor cuts into an uphill.
   * Written through `quaternion` (yaw, then pitch and roll about the snail's own axes).
   */
  private orientToGround(nx: number, nz: number): void {
    Q_YAW.setFromAxisAngle({ x: 0, y: 1, z: 0 }, -this.angle);
    if (!this.sampleY) {
      this.root.quaternion.copyFrom(Q_YAW);
      return;
    }
    const sc = this.root.scale.y;
    const fx = -Math.sin(this.angle); // head direction (local +Z)
    const fz = Math.cos(this.angle);
    const rx = Math.cos(this.angle); // local +X
    const rz = Math.sin(this.angle);
    const a = TILT_PROBE.along * sc;
    const c = TILT_PROBE.across * sc;
    const slopeF = (this.sampleY(nx + fx * a, nz + fz * a) - this.sampleY(nx - fx * a, nz - fz * a)) / (2 * a);
    const slopeR = (this.sampleY(nx + rx * c, nz + rz * c) - this.sampleY(nx - rx * c, nz - rz * c)) / (2 * c);
    this.root.quaternion.copyFrom(Q_YAW);
    // +X turn lowers +Z: nose up on an uphill needs a negative turn; +Z turn raises +X
    this.root.quaternion.multiply(Q_TILT.setFromAxisAngle({ x: 1, y: 0, z: 0 }, -Math.atan(slopeF)));
    this.root.quaternion.multiply(Q_TILT.setFromAxisAngle({ x: 0, y: 0, z: 1 }, Math.atan(slopeR)));
  }

  /** Cottage chimney: each puff grows out of the flue, wobbles up and back, and shrinks away; then it restarts. */
  private updateSmoke(time: number): void {
    const n = this.smoke.length;
    for (let i = 0; i < n; i++) {
      const u = (time / SMOKE.period + i / n + this.phase) % 1;
      const env = Math.min(1, u / 0.12) * (1 - Math.max(0, (u - 0.65) / 0.35) ** 2);
      const r = (SMOKE.r0 + (SMOKE.r1 - SMOKE.r0) * Math.sqrt(u)) * env;
      const p = this.smoke[i];
      p.position.set(
        CHIMNEY_TOP.x + u * u * SMOKE.driftX + Math.sin(u * 6 + time * 0.7 + i * 1.7) * SMOKE.wobble * u,
        CHIMNEY_TOP.y + u * SMOKE.rise,
        CHIMNEY_TOP.z + u * u * SMOKE.driftZ + Math.cos(u * 5 + i * 2.3) * SMOKE.wobble * 0.6 * u,
      );
      p.scale.set(r * 1.1, r, r);
    }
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
      if (this.tuckTimer <= 0 && this.patrolRadius > 0.05) {
        this.angle += dt * 0.22;
      }
      return;
    }
    // Gentle crawl along circular path
    if (this.tuckTimer <= 0 && this.patrolRadius > 0.05) {
      this.angle += dt * 0.22;
    }
    const nx = this.centerX + Math.cos(this.angle) * this.patrolRadius;
    const nz = this.centerZ + Math.sin(this.angle) * this.patrolRadius;
    const ny = this.sampleY ? this.sampleY(nx, nz) : this.baseY;

    const hopOffset = this.hopPhase > 0 ? Math.sin(this.hopPhase * Math.PI) * 0.26 : 0;
    this.hopPhase = Math.max(0, this.hopPhase - dt * 3.2);

    this.root.position.set(nx, ny + hopOffset, nz);
    this.orientToGround(nx, nz);

    // Squash & stretch crawl pulse: the foot stretches, the shell rocks a little behind it
    const crawl = Math.sin(time * 3.2 + this.phase);
    const e = this.tuckTimer > 0 ? TUCK.total - this.tuckTimer : Infinity; // time since the startle
    const tucked = e < TUCK.body;
    const sz = 1 + crawl * 0.06;
    const sy = (1 - crawl * 0.045) * (tucked ? 0.86 : 1);
    this.body.scale.set(1 + (tucked ? 0.08 : 0), sy, sz);
    this.shellGroup.position.set(SHELL_PIVOT.x, SHELL_PIVOT.y * sy, SHELL_PIVOT.z * sz - crawl * 0.008);
    this.shellGroup.rotation.x = -crawl * 0.03;
    this.shellGroup.rotation.z = Math.sin(time * 1.6 + this.phase) * 0.025;

    if (this.tuckTimer > 0) this.tuckTimer -= dt;

    // Eye stalks: notice the camera within ~4 m, tuck-and-peek after a nearby swipe
    const viewer = this.viewerPosition(playerPos);
    this.root.toLocal(viewer, undefined, V_LOCAL);
    const dist = Math.hypot(viewer.x - nx, viewer.z - nz);
    const range = this.glideWatch ? GLIDE_NOTICE : NOTICE;
    const want = e < TUCK.peek ? 0 : smoothstep(range.far, range.near, dist);
    this.notice += (want - this.notice) * (1 - Math.exp(-range.rate * dt));
    const follow = 1 - Math.exp(-range.follow * dt);
    for (let i = 0; i < 2; i++) {
      const st = i === 0 ? this.eyeStalkL : this.eyeStalkR;
      const side = i === 0 ? -1 : 1;
      const lag = i * 0.4;
      // length: spring toward the tuck timeline's target
      let target = 1;
      if (e < TUCK.hide) target = TUCK.tucked;
      else if (e < TUCK.peek) target = i === 0 ? TUCK.peekScale : TUCK.tucked;
      else if (i === 1 && e < TUCK.peek + TUCK.lagR) target = TUCK.tucked;
      const snap = target < this.stalkLen[i] - 0.05 && e < TUCK.hide; // tucking in is instant-quick
      this.stalkVel[i] += (target - this.stalkLen[i]) * STALK_SPRING.stiffness * (snap ? 3 : 1) * dt;
      this.stalkVel[i] *= Math.exp(-STALK_SPRING.damping * (snap ? 1.8 : 1) * dt);
      this.stalkLen[i] = clamp(this.stalkLen[i] + this.stalkVel[i] * dt, 0.08, 1.25);
      const s = this.stalkLen[i];
      const w = lerp(1, 0.7, clamp((1 - s) / 0.88, 0, 1));
      st.scale.set(w, s, w);
      st.position.set(side * STALK_BASE.x, STALK_BASE.y * sy, STALK_BASE.z * sz);
      // aim: yaw toward the camera, crane back (top away from it) to look up at it
      const dx = V_LOCAL.x - side * STALK_BASE.x;
      const dz = V_LOCAL.z - STALK_BASE.z;
      const dy = V_LOCAL.y - (STALK_BASE.y + 0.12);
      const yawT = clamp(Math.atan2(dx, dz), -NOTICE.maxYaw, NOTICE.maxYaw) * this.notice;
      const leanT = -clamp(Math.atan2(dy, Math.hypot(dx, dz)) * NOTICE.leanGain, 0, NOTICE.maxLean) * this.notice;
      this.stalkYaw[i] += (yawT - this.stalkYaw[i]) * follow;
      this.stalkLean[i] += (leanT - this.stalkLean[i]) * follow;
      let yaw = this.stalkYaw[i];
      // the peeking stalk glances left and right before both pop out
      if (i === 0 && e >= TUCK.hide && e < TUCK.peek + 0.2) yaw += Math.sin((e - TUCK.hide) * 13) * 0.5;
      const idle = 1 - 0.65 * this.notice;
      const splay = -side * (0.1 + Math.sin(time * 2.5 + lag + this.phase) * 0.12) * idle;
      const nod = Math.sin(time * 1.9 + lag * 2 + this.phase) * 0.08 * idle;
      st.quaternion
        .copyFrom(Q_A.setFromAxisAngle(AXIS_Y, yaw))
        .multiply(Q_B.setFromAxisAngle(AXIS_X, this.stalkLean[i] + nod))
        .multiply(Q_C.setFromAxisAngle(AXIS_Z, splay));
    }

    this.updateSmoke(time);

    // Trail sparkles & pickup check
    this.sparkleSpawnTimer += dt;
    if (this.sparkleSpawnTimer > 1.35) {
      this.sparkleSpawnTimer = 0;
      const sp = this.sparkles[this.nextSparkle];
      this.nextSparkle = (this.nextSparkle + 1) % this.sparkles.length;
      sp.active = true;
      sp.age = 0;
      sp.pos.set(nx, ny + 0.22, nz);
    }

    const pc = this.sparklePc;
    const col = this.sparkleColor;
    for (let i = 0; i < this.sparkles.length; i++) {
      const sp = this.sparkles[i];
      const slot = (this.sparkleBase + i * 2) % SPARKLE.capacity;
      if (sp.active) {
        sp.age += dt;
        sp.pos.y += dt * 0.08;
        if (sp.age > 6.5) {
          sp.active = false;
        } else if (Math.hypot(playerPos.x - sp.pos.x, playerPos.z - sp.pos.z) < 1.35) {
          sp.active = false;
          this.audio.emit('sparkle_pickup', { x: sp.pos.x, y: sp.pos.y, z: sp.pos.z });
        }
      }
      if (!sp.active) {
        pc.setParticleAt(slot, 0, 0, 0, 0);
        pc.setParticleAt(slot + 1, 0, 0, 0, 0);
        continue;
      }
      const sc = 0.8 + 0.25 * Math.sin(time * 6 + sp.age);
      // fade in over 0.25 s and out over the last 0.8 s of the 6.5 s life (no pop)
      const fade = smoothstep(0, 0.25, sp.age) * (1 - smoothstep(5.7, 6.5, sp.age));
      const { x, y, z } = sp.pos;
      pc.setParticleAt(slot, x, y, z, SPARKLE.halo * sc, 0, col.halo, SPARKLE.haloAlpha * fade);
      pc.setParticleAt(slot + 1, x, y, z, SPARKLE.core * sc, 0, col.core, SPARKLE.coreAlpha * fade);
    }
    pc.upload();
  }
}

/** Deterministic 0..1 hash of a position (seed picks an independent stream). */
function hash01(x: number, z: number, seed: number): number {
  const v = Math.sin(x * 12.9898 + z * 78.233 + seed * 37.719) * 43758.5453;
  return v - Math.floor(v);
}
