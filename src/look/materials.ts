import type { ShaderBit } from '@pixi/3d';
import { ToonMaterial } from '@pixi/3d/extras';
import { Matrix, type Texture } from 'pixi.js';
import { CAMERA_BUS } from '../director/cameraBus';
import { celToonBit, celToonVestibuleBit } from '../shaders/celToonBit';
import { PERF15 } from './perf15Flag';
import { inkFoliageTagBit, registerInkFoliageTag } from './inkFoliage';
import { registerLookTicker } from './lookClock';
import { probeMaterial } from './gi/probes/probeLook';
import { EMISSIVE, PALETTE, TOON_FILL, lin } from './palette';
import { writeSliceFoliage } from './pbr/sliceFoliage';

/**
 * Shared material factory (owner: look-dev). Every toon surface in the demo should come from here,
 * so the whole world sits in one palette and one light calibration (docs/art-bible.md).
 *
 *   const stone = makeToon('stone');                                  // palette colour
 *   const roof  = makeToon('roof', { color: PALETTE.roofTerracotta });
 *   const mill  = makeToon('stone', { vertexColors: true });          // Blender GLB: COLOR_0 = albedo (AO baked in)
 *   const grass = makeToon('grass', { vertexColors: true, extraBits: [windFoliageBit], doubleSided: true });
 *   const rune  = makeToon('crystal', { zone: 'dungeon', color: PALETTE.crystalMagenta });
 *   const inlay = makeToon('ember', { zone: 'dungeon', vertexColors: true, postBits: [dungeonGlowBit] }); // after celToonBit
 *
 * Global side effect: every ToonMaterial built WITHOUT explicit `extraBits` gets celToonBit
 * (ToonMaterial.defaultOptions below), with neutral defaults, so stock toon materials match too.
 */

ToonMaterial.defaultOptions.extraBits = [celToonBit];
ToonMaterial.defaultOptions.bands = 2;
// -0.05, not 0: stock ToonMaterial still draws a pin-point highlight at specularSize 0 (smoothstep(0.98, 1, n.h)).
ToonMaterial.defaultOptions.specularSize = -0.05;
ToonMaterial.defaultOptions.rimIntensity = 0.3;

export type ToonZone = 'meadow' | 'dungeon';

export type ToonFamily =
  | 'stone'
  | 'mossStone'
  | 'cliff'
  | 'wood'
  | 'bark'
  | 'foliage'
  | 'grass'
  | 'terrain'
  | 'path'
  | 'roof'
  | 'cloth'
  | 'metalGold'
  | 'iron'
  | 'bone'
  | 'creature'
  | 'cloud'
  | 'crystal'
  | 'ember'
  | 'dungeonStone';

interface FamilyPreset {
  color: number;
  bands: number;
  rim: number;
  /** ToonMaterial specularSize (0 = none). */
  spec: number;
  /** zParams.w specular strength (0 -> shader default 0.35). */
  specStrength: number;
  /** zParams.x painted brush variation, 0..1. */
  brush: number;
  /** zParams.y extra band softness (0 = crisp; foliage a bit softer). */
  soft: number;
  /** zParams.z shadow-side saturation boost. */
  shadowSat: number;
  outline: boolean;
  /** Cloud-shadow strength in the meadow. */
  clouds: number;
  /** Emissive strength x colour (0 = none). */
  glow: number;
  /** zFar.x far-field paint amount, 0..1 (wave 4 M2; 0 = off). */
  far: number;
}

const D: FamilyPreset = {
  color: PALETTE.stoneMid,
  bands: 2,
  rim: 0.28,
  spec: 0,
  specStrength: 0,
  brush: 0.55,
  soft: 0,
  shadowSat: 0.3,
  outline: true,
  clouds: 0.34,
  glow: 0,
  far: 0,
};

/**
 * Far-field paint (wave 4 M2, art bible §4): from `start` to `end` metres the brush has faded out and large world-space
 * dabs take over (value patches and warm / cool tints, `scale` m wide). Per material: `data.zFar` (amount, start, end,
 * scale); amount 0 = off. Nature's terrain colour fields sit in the albedo underneath and stay readable.
 */
export const FAR_PAINT = { start: 38, end: 62, scale: 16 };

/**
 * Near brush (wave 4 M2, lead decision): the 'B' brush = bigger, stronger strokes with a warm (lit stroke) / cool (dark
 * stroke) hue. Default 'split' = B on the island hull ONLY (long strokes along the strata), the frozen wave-3 brush
 * everywhere else, the terrain / lawn included. A/B variants: 'A' = frozen everywhere, 'B' = B on the hull and the
 * terrain. Per material `data.zBrushX` = (stroke size x, extra albedo gain, warm / cool hue, extra fade distance m);
 * all 0 = neutral (the frozen brush, bit for bit). Dev switch (console and shot jobs): `__sunlitLook.nearBrush('A')`.
 */
export type NearBrushVariant = 'split' | 'A' | 'B';
export const NEAR_BRUSH: { variant: NearBrushVariant; B: Record<'terrain' | 'hull', [number, number, number, number]> } = {
  variant: 'split',
  B: {
    terrain: [1.4, 1.3, 1.2, 20],
    hull: [2.6, 0.6, 0.8, 30],
  },
};

/**
 * Brush phase 2 (wave 5, look-dev 5; creative round 4 missing idea 4): the 'B' brush on more surfaces, picked by
 * material LABEL (the family 'stone' also covers the stream water, the fall, the ford and the windmill). Per target
 * (lead G1 defaults: curb, strata, stones, masonry on; lawn off): a target that is off keeps the frozen brush, bit for bit. Values as `zBrushX` (stroke size x, extra albedo
 * gain, warm / cool hue, extra fade m); hue < 0 = the dungeon pair (brazier amber / crystal indigo). The band
 * thresholds keep their own wobble amplitude (zParams.x), so cel steps stay crisp. 'lawn' replaces the terrain's near
 * brush and reaches further (it fades out under the far-field paint). Dev switch: `__sunlitLook.brush2(target, on)`
 * (target 'all' switches every one; no argument returns the state).
 */
export type Brush2Target = 'curb' | 'strata' | 'stones' | 'masonry' | 'lawn';
export const BRUSH2: {
  on: Record<Brush2Target, boolean>;
  values: Record<Brush2Target, [number, number, number, number]>;
  labels: Record<Exclude<Brush2Target, 'lawn'>, string[]>;
} = {
  on: { curb: true, strata: true, stones: true, masonry: true, lawn: false },
  values: {
    curb: [1.6, 2.2, 1.6, 10],
    strata: [2.2, 2.0, 1.4, 20],
    stones: [1.6, 2.0, 1.4, 10],
    masonry: [1.8, 2.2, -1.6, 0],
    lawn: [2.0, 1.8, 1.6, 26],
  },
  labels: {
    curb: ['curb-stone'],
    strata: ['meadow-cliff-lip'],
    stones: ['ruin-stone', 'overlook-stone', 'overlook-walls', 'meadow-boulders'],
    masonry: ['nave-stone', 'vest-stone', 'bay-stone', 'sanctum-stone', 'sanctum-oculus-stone', 'toon-dungeonStone'],
  },
};

/** Family presets (numbers documented in docs/art-bible.md). */
export const TOON_FAMILIES: Record<ToonFamily, FamilyPreset> = {
  stone: { ...D, color: PALETTE.stoneLight },
  mossStone: { ...D, color: PALETTE.mossStone, shadowSat: 0.35 },
  cliff: { ...D, color: PALETTE.cliffRock, outline: false, brush: 0.7, far: 1.0 },
  wood: { ...D, color: PALETTE.woodWarm, brush: 0.7, shadowSat: 0.35 },
  // wave 2 M3: no outline on trees (selective outlines: landmarks, creatures, chest only)
  bark: { ...D, color: PALETTE.bark, brush: 0.8, shadowSat: 0.3, outline: false },
  foliage: { ...D, color: PALETTE.leafMid, rim: 0.34, brush: 0.45, soft: 0.05, shadowSat: 0.4, outline: false, far: 0.5 },
  grass: { ...D, color: PALETTE.grassMid, rim: 0.22, brush: 0.3, soft: 0.06, shadowSat: 0.4, outline: false, far: 1.0 },
  terrain: { ...D, color: 0xffffff, rim: 0.0, brush: 0.5, soft: 0.02, shadowSat: 0.35, outline: false, far: 1.0 },
  path: { ...D, color: PALETTE.pathLight, rim: 0.0, brush: 0.6, outline: false },
  roof: { ...D, color: PALETTE.roofRed, brush: 0.5, shadowSat: 0.25 },
  cloth: { ...D, color: PALETTE.clothCream, rim: 0.25, brush: 0.3, shadowSat: 0.3 },
  metalGold: { ...D, color: PALETTE.gold, rim: 0.55, spec: 0.14, specStrength: 0.9, brush: 0, shadowSat: 0.45 },
  iron: { ...D, color: PALETTE.iron, rim: 0.4, spec: 0.1, specStrength: 0.5, brush: 0.2, shadowSat: 0.1 },
  bone: { ...D, color: PALETTE.bone, rim: 0.32, spec: 0.04, specStrength: 0.3, brush: 0.3, shadowSat: 0.2 },
  creature: { ...D, color: 0xffffff, rim: 0.34, spec: 0.05, specStrength: 0.3, brush: 0.25, shadowSat: 0.35 },
  cloud: { ...D, color: PALETTE.clothCream, rim: 0.4, brush: 0.2, soft: 0.08, shadowSat: 0.0, outline: false, clouds: 0 },
  crystal: { ...D, color: PALETTE.crystalCyan, rim: 0.6, spec: 0.2, specStrength: 1.0, brush: 0, shadowSat: 0.5, outline: false, clouds: 0, glow: EMISSIVE.glow * 0.85 },
  ember: { ...D, color: PALETTE.emberOrange, rim: 0.2, brush: 0, outline: false, clouds: 0, glow: EMISSIVE.glow },
  dungeonStone: { ...D, color: PALETTE.dungeonStone, rim: 0.22, brush: 0.6, shadowSat: 0.25, outline: false },
};

export interface ToonOptions {
  zone?: ToonZone;
  /** Display-sRGB base colour; multiplies vertex colours / texture. Default: the family colour (white with vertexColors). */
  color?: number;
  /** Vertex colour = albedo (Blender COLOR_0 with baked AO, or procedural colours, LINEAR values). */
  vertexColors?: boolean;
  texture?: Texture;
  uvScale?: number | [number, number];
  outline?: boolean;
  doubleSided?: boolean;
  alphaMode?: 'opaque' | 'mask' | 'blend';
  alphaCutoff?: number;
  /** Extra bits run BEFORE celToonBit (e.g. windFoliageBit, which tints albedo). */
  extraBits?: ShaderBit[];
  /**
   * Extra bits run AFTER celToonBit (wave-2 addition). Their `lobePostLighting` code sees the toon result in
   * `finalColor` and may add to it (glow inlays, rune shimmer, crystal rims). Keep additions under
   * `EMISSIVE.ceiling`. Replaces the `makeToon(...).clone({ extraBits })` workaround.
   */
  postBits?: ShaderBit[];
  /** Emissive glow: colour (display hex) x strength. >= EMISSIVE.glowMin blooms. */
  emissive?: { color: number; strength: number };
  /** Override family numbers. */
  bands?: number;
  rimIntensity?: number;
  specularSize?: number;
  brush?: number;
  /** Far-field paint amount 0..1 (zFar.x; default per family: terrain, grass, cliff 1, foliage 0.5, others 0). */
  far?: number;
  /** Cloud-shadow strength (meadow only), 0 = off. */
  cloudShadows?: boolean | number;
  fog?: boolean;
  label?: string;
  collect?: ToonMaterial[];
}

/** Materials whose cloud-shadow offset follows the look clock (same drift as the terrain), with their base strength. */
const cloudMaterials = new Map<ToonMaterial, number>();
/**
 * Cloud drift, m/s (matches terrain scroll: time * 1.4, time * 0.85) and the noise scale. Wave 5 G6: scale
 * 0.018 (cumulus patches ~55 m; it was 0.045, ~20 m). The GI pass (SunlitGiEffect) reads this scale and drift for its
 * own cloud term, so the bounce light stays under the same clouds.
 */
export const CLOUD_DRIFT = { x: 1.4, z: 0.85, scale: 0.018 } as const;
/**
 * Cloud-shadow look (wave 5 G6, look-dev 5). model 1: the bands stay and the sun light under a cloud turns into a
 * soft-edged (`soft` widens the noise ramp), dimmer, cool light (`tint`, linear light multiplier at full cover x
 * strength; terrain strength 0.6 -> about x0.65 lavender-blue). model 0: the wave-1 model (the sun term darkened before
 * the bands). `gain` scales every material's strength. Dev hook `__sunlitLook.clouds({ model, gain, scale, soft, tint })`
 * re-applies at once (the GI cloud term keeps CLOUD_DRIFT.scale).
 */
const CLOUD_LOOK = { model: 1, gain: 1, scale: CLOUD_DRIFT.scale as number, soft: 0.08, tint: [0.42, 0.46, 0.78] };
function cloudModelValues(): [number, number, number, number] {
  return CLOUD_LOOK.model > 0 ? [CLOUD_LOOK.soft, CLOUD_LOOK.tint[0], CLOUD_LOOK.tint[1], CLOUD_LOOK.tint[2]] : [0, 0, 0, 0];
}
function applyCloudLook(): void {
  const zc = cloudModelValues();
  for (const [m, base] of cloudMaterials) {
    const c = m.data.cloudParams as Float32Array;
    c[2] = CLOUD_LOOK.scale;
    c[3] = base * CLOUD_LOOK.gain;
    m.data.zCloud = [...zc];
    m.update();
  }
}
type BrushKey = 'terrain' | 'hull' | Exclude<Brush2Target, 'lawn'>;
/** Brush targets: terrain + island hull (near-brush A/B, wave 4) and the brush phase 2 labels (wave 5). */
const nearBrushTargets = new Map<ToonMaterial, BrushKey>();

function nearBrushValues(key: 'terrain' | 'hull' | undefined): [number, number, number, number] {
  const on = NEAR_BRUSH.variant === 'B' ? key !== undefined : NEAR_BRUSH.variant === 'split' && key === 'hull';
  return on && key ? [...NEAR_BRUSH.B[key]] : [0, 0, 0, 0];
}

/** zBrushX for a brush key: brush phase 2 when its target is on, else the wave-4 near brush (or the frozen brush). */
function brushValues(key: BrushKey | undefined): [number, number, number, number] {
  if (key === 'terrain') return BRUSH2.on.lawn ? [...BRUSH2.values.lawn] : nearBrushValues('terrain');
  if (key === 'hull' || key === undefined) return nearBrushValues(key);
  return BRUSH2.on[key] ? [...BRUSH2.values[key]] : [0, 0, 0, 0];
}

function brushKeyOf(family: ToonFamily, zone: ToonZone, label: string | undefined): BrushKey | undefined {
  if (zone === 'meadow' && family === 'terrain') return 'terrain';
  if (zone === 'meadow' && label === 'meadow-island-hull') return 'hull';
  if (!label) return undefined;
  for (const t of ['curb', 'strata', 'stones', 'masonry'] as const) if (BRUSH2.labels[t].includes(label)) return t;
  return undefined;
}

/** Brush phase 2 switch (dev, console and shot jobs): one target or 'all', on or off. Returns the state. */
export function setBrush2(target?: Brush2Target | 'all', on = true): Record<Brush2Target, boolean> {
  if (target) {
    for (const t of Object.keys(BRUSH2.on) as Brush2Target[]) if (target === 'all' || target === t) BRUSH2.on[t] = on;
    for (const [m, key] of nearBrushTargets) {
      if (!m.data) {
        nearBrushTargets.delete(m);
        continue;
      }
      (m.data.zBrushX as Float32Array).set(brushValues(key));
      m.update();
    }
  }
  return { ...BRUSH2.on };
}

/** Far-field paint materials and their own amount (zFar.x), for the A/B switch below. */
const farTargets = new Map<ToonMaterial, number>();
/** Dev A/B: scales every live material's far-field amount (1 = as built, 0 = off). Console: `__sunlitLook.farPaint(0)`. */
export function setFarPaint(k: number): void {
  for (const [m, amount] of farTargets) {
    (m.data.zFar as Float32Array)[0] = amount * k;
    m.update();
  }
}

/** Switches the near brush on every live target (terrain, hull): 'split' (default), 'A' or 'B'. */
export function setNearBrush(variant: NearBrushVariant): void {
  NEAR_BRUSH.variant = variant;
  for (const [m, key] of nearBrushTargets) {
    if (!m.data) {
      nearBrushTargets.delete(m);
      continue;
    }
    (m.data.zBrushX as Float32Array).set(brushValues(key));
    m.update();
  }
}
{
  const g = globalThis as unknown as { __sunlitLook?: Record<string, unknown> };
  const clouds = (v?: Partial<typeof CLOUD_LOOK>): typeof CLOUD_LOOK => {
    if (v) {
      Object.assign(CLOUD_LOOK, v);
      applyCloudLook();
    }
    return { ...CLOUD_LOOK };
  };
  g.__sunlitLook = { ...(g.__sunlitLook ?? {}), nearBrush: setNearBrush, farPaint: setFarPaint, brush2: setBrush2, clouds };
}
registerLookTicker((time, dt) => {
  const portalOn = (globalThis as { __sunlitPortal?: { feedOn?: () => boolean } }).__sunlitPortal?.feedOn?.() === true;
  if (CAMERA_BUS.zone !== 'meadow' && !portalOn && dt !== 0) return;
  const dx = time * CLOUD_DRIFT.x;
  const dz = time * CLOUD_DRIFT.z;
  for (const m of cloudMaterials.keys()) {
    const c = m.data.cloudParams as Float32Array;
    c[0] = dx;
    c[1] = dz;
    m.update();
  }
});

/**
 * Writes all celToonBit uniforms for a zone + family (any ToonMaterial that has celToonBit).
 */
export function applyToonLook(m: ToonMaterial, family: ToonFamily = 'stone', zone: ToonZone = 'meadow', opts: ToonOptions = {}): ToonMaterial {
  const f = TOON_FAMILIES[family];
  const fill = TOON_FILL[zone];
  m.data.shadowTint = [...fill.sky];
  m.data.zGround = [...fill.ground];
  m.data.zParams = [opts.brush ?? f.brush, f.soft, f.shadowSat, f.specStrength];
  // far-field paint (wave 4 M2): amount, fade-in start / end (m from the camera), dab size (m); meadow only
  const farAmount = zone === 'meadow' ? (opts.far ?? f.far) : 0;
  m.data.zFar = [farAmount, FAR_PAINT.start, FAR_PAINT.end, FAR_PAINT.scale];
  if (farAmount > 0) farTargets.set(m, farAmount);
  else farTargets.delete(m);
  // near brush (wave 4 M2: terrain + island hull) and brush phase 2 (wave 5: label targets); 0 = the frozen brush
  const nbKey = brushKeyOf(family, zone, opts.label);
  m.data.zBrushX = brushValues(nbKey);
  if (nbKey) nearBrushTargets.set(m, nbKey);
  else nearBrushTargets.delete(m);
  const glowStrength = opts.emissive?.strength ?? f.glow;
  const glowColor = opts.emissive?.color ?? opts.color ?? f.color;
  m.data.zEmissive = glowStrength > 0 ? lin(glowColor, glowStrength) : [0, 0, 0, 0];
  const cloudOpt = opts.cloudShadows;
  const clouds = zone === 'meadow' ? (cloudOpt === undefined ? f.clouds : cloudOpt === true ? f.clouds || D.clouds : cloudOpt === false ? 0 : cloudOpt) : 0;
  m.data.cloudParams = [0, 0, CLOUD_LOOK.scale, clouds * CLOUD_LOOK.gain];
  m.data.zCloud = clouds > 0 ? cloudModelValues() : [0, 0, 0, 0];
  m.data.runePulse = [0, zone === 'dungeon' ? 1.5 : 1, 0, 0];
  m.data.runeOrigin = [0, 0, 0, 0];
  if (clouds > 0) cloudMaterials.set(m, clouds);
  else cloudMaterials.delete(m);
  // M2 probe grid (lighting): binds the baked atlas and writes zGi (`__sunlitLook.probes(0 | 1)`)
  probeMaterial(m, zone, family);
  return m;
}

/** The factory: one calibrated ToonMaterial for a family. */
export function makeToon(family: ToonFamily, opts: ToonOptions = {}): ToonMaterial {
  const f = TOON_FAMILIES[family];
  const zone = opts.zone ?? 'meadow';
  const color = opts.color ?? (opts.vertexColors && family !== 'crystal' && family !== 'ember' ? 0xffffff : f.color);
  const uv = opts.uvScale === undefined ? undefined : Array.isArray(opts.uvScale) ? opts.uvScale : [opts.uvScale, opts.uvScale];
  // Ink-picture crowns (wave 5 sweep, src/look/inkFoliage.ts): the forest's leaf cards (nature's forestLeafBit, with the
  // ink mask) mark their ink-picture pixels for the ink filter. No other material gets the tag.
  const inkFol =
    family === 'foliage' &&
    !!opts.extraBits?.some((b) => b.name === 'natureForestLeaf') &&
    !!opts.extraBits?.some((b) => b.name === 'sunlitInkMask');
  const toonBit =
    PERF15.shaderOpt && opts.postBits?.some((b) => b.name.startsWith('sunlitVestibuleLight'))
      ? celToonVestibuleBit
      : celToonBit;
  const m = new ToonMaterial({
    baseColor: color,
    baseColorTexture: opts.texture,
    uvTransform: uv ? new Matrix().scale(uv[0], uv[1]) : undefined,
    vertexColors: opts.vertexColors,
    bands: opts.bands ?? f.bands,
    rimIntensity: opts.rimIntensity ?? f.rim,
    rimPower: 3,
    specularSize: opts.specularSize ?? f.spec,
    outline: opts.outline ?? f.outline,
    doubleSided: opts.doubleSided,
    alphaMode: opts.alphaMode,
    alphaCutoff: opts.alphaCutoff,
    fog: opts.fog,
    label: opts.label ?? `toon-${family}`,
    extraBits: [...(opts.extraBits ?? []), toonBit, ...(opts.postBits ?? []), ...(inkFol ? [inkFoliageTagBit] : [])],
  });
  applyToonLook(m, family, zone, { ...opts, color });
  // wave 7 slice (pbr-7b, note 4): late-summer olive ramp on meadow foliage (no-op with the flag off)
  writeSliceFoliage(m as never, family, zone);
  if (inkFol) registerInkFoliageTag(m);
  opts.collect?.push(m);
  return m;
}

// ---------------------------------------------------------------------------------------------
// Legacy entry points (signatures kept; now calibrated through the factory)
// ---------------------------------------------------------------------------------------------

/** Writes the meadow celToonBit uniforms on a hand-built ToonMaterial (wood family look). */
export function applyStylizedToonData(m: ToonMaterial): void {
  applyToonLook(m, 'wood', 'meadow');
}

/**
 * Meadow landmark toon material. When `collect` is given the material is pushed into it
 * (MeadowWorld passes its `landmarkMaterials` array).
 */
export function makeStylizedToon(baseColor: number, outline = true, bands = 2, collect?: ToonMaterial[]): ToonMaterial {
  return makeToon('stone', { color: baseColor, outline, bands, collect });
}

/**
 * Dungeon rune-stone toon material (nave/sanctum floors, walls, ribs). When `collect` is given
 * the material is pushed into it (DungeonWorld passes its `naveMaterials` array).
 */
export function makeNaveToon(baseColor: number, outline: boolean, runeStoneTex: Texture, collect?: ToonMaterial[]): ToonMaterial {
  return makeToon('dungeonStone', { zone: 'dungeon', color: baseColor, outline, texture: runeStoneTex, uvScale: 3, collect });
}
