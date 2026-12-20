import { Container3D, Mesh3D } from '@pixi/3d';
import type { Material3D } from '@pixi/3d';
import { sampleMeadowHeight } from '../../world/Heightfield';
import { SLICE_BENCH_SITE, SLICE_HERO_AMBER } from '../../world/meadow/layout';
import { SLICE_SUN_DIR } from './sliceLook';
import { dataTexture, sliceTex } from './texLoad';
import { makePbrTriplanar } from './triplanar';
import { mergeRoundedBoxes } from './roundedBox';
import { makeRuneMask } from './runeMask';
import { SLICE } from './sliceFlag';
import { buildGeodeShards, type GeodeShardSpec } from '../../world/dungeon/geodeKit';
import { makeGeodeMaterial } from '../magic';
import { buildHeroOutcrop } from './boulderOutcrop';

/**
 * Rune slab (owner: pbr-7, wave 7 slice hero; reference docs/reference/wave7-ref-1.png): a hewn granite slab with a
 * raised frame around a recessed panel, original runes carved into the panel (POM groove) and lit as emissive gold.
 * Site: SLICE_BENCH_SITE (layout.ts; its clearing removes the grass). One mesh (5 rounded boxes merged), one draw.
 * Placement: yaw, then the tilt toward the reader (+z local edge lower: raking light under the slice sun), then a
 * roll that follows the hillside (site C rises ~15 deg to the right: ROLL_K of the ground slope along the slab).
 * The slab sits so its least-buried bottom corner is buried by BURY m.
 */
const SITE = SLICE_BENCH_SITE;
type Site = { x: number; z: number; yaw: number; tilt: number; len: number; dep: number; hgt: number };
let S: Site = SITE;
const BASE_H = 0.29;
const FRAME_H = 0.06;
const FRAME_W = 0.12;
const INSET = 0.02;
// Half-buried granite slab base height/depth offset parameters.
const BURY = 0.12;
const ROLL_K = 0.85;

export const RUNE_PANEL = {
  halfX: SITE.len / 2 - INSET - FRAME_W,
  halfZ: SITE.dep / 2 - INSET - FRAME_W,
};

export interface RuneSlab {
  root: Container3D;
  material: Material3D;
  placement: RuneSlabPlacement;
}

type V3 = [number, number, number];

/** local -> world rotation: yaw (y) * pitch (x) * roll (z), as the nested containers apply it (module site S) */
function rotate(p: V3, roll: number): V3 {
  const cr = Math.cos(roll);
  const sr = Math.sin(roll);
  const x0 = p[0] * cr - p[1] * sr;
  const y0 = p[0] * sr + p[1] * cr;
  const z0 = p[2];
  const ct = Math.cos(S.tilt);
  const st = Math.sin(S.tilt);
  const y1 = y0 * ct - z0 * st;
  const z1 = y0 * st + z0 * ct;
  const cy = Math.cos(S.yaw);
  const sy = Math.sin(S.yaw);
  return [x0 * cy + z1 * sy, y1, -x0 * sy + z1 * cy];
}

export interface RuneSlabPlacement {
  roll: number;
  y0: number;
  at: (p: V3) => V3;
  /** world xz corners of the slab, bottom and top quads (for the flagstone clearance check) */
  footprint: [number, number][][];
  /** lowest edge-top height above the ground (m), front and the two ends */
  clear: { front: number; left: number; right: number };
}

/** Where the slab goes (no mesh): roll from the hillside, height from the bury rule, footprint, clearances.
 *  `site` overrides SLICE_BENCH_SITE fields (dev placement search only). */
export function runeSlabPlacement(site?: Partial<Site>): RuneSlabPlacement {
  S = { ...SITE, ...(site ?? {}) };
  const hx = S.len / 2;
  const hz = S.dep / 2;
  const hb = BASE_H / 2;
  const hTop = hb + FRAME_H;
  // roll: the ground slope along the slab's local x (yawed), over its length
  const ax: V3 = [Math.cos(S.yaw), 0, -Math.sin(S.yaw)];
  const slope = (sampleMeadowHeight(S.x + ax[0] * hx, S.z + ax[2] * hx) - sampleMeadowHeight(S.x - ax[0] * hx, S.z - ax[2] * hx)) / (2 * hx);
  const roll = Math.atan(slope) * ROLL_K;
  const raw = (p: V3, y: number): V3 => {
    const r = rotate(p, roll);
    return [S.x + r[0], y + r[1], S.z + r[2]];
  };
  // bury: every bottom corner at least BURY under the ground at its own xz
  let y0 = Infinity;
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const c = raw([sx * hx, -hb, sz * hz], 0);
      y0 = Math.min(y0, sampleMeadowHeight(c[0], c[2]) - BURY - c[1]);
    }
  }
  const at = (p: V3): V3 => raw(p, y0);
  const above = (p: V3): number => {
    const w = at(p);
    return w[1] - sampleMeadowHeight(w[0], w[2]);
  };
  const clear = {
    front: Math.min(above([-hx, hTop, hz]), above([0, hTop, hz]), above([hx, hTop, hz])),
    left: Math.min(above([-hx, hTop, hz]), above([-hx, hTop, -hz])),
    right: Math.min(above([hx, hTop, hz]), above([hx, hTop, -hz])),
  };
  const quad = (y: number): [number, number][] =>
    [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([sx, sz]) => {
      const w = at([sx * hx, y, sz * hz]);
      return [w[0], w[2]] as [number, number];
    });
  return { roll, y0, at, footprint: [quad(-hb), quad(hTop)], clear };
}

export function buildRuneSlab(parent: Container3D): RuneSlab {
  const hx = S.len / 2;
  const hz = S.dep / 2;
  const hb = BASE_H / 2;
  const pl = runeSlabPlacement();
  const { roll, y0, at } = pl;

  const fy = hb + FRAME_H / 2 - 0.012;
  const geometry = mergeRoundedBoxes([
    { w: S.len, h: BASE_H, d: S.dep, r: 0.06, arcSteps: 5, wobble: 0.006, seed: 3 },
    { w: S.len - 2 * INSET, h: FRAME_H, d: FRAME_W, r: 0.024, at: [0, fy, hz - INSET - FRAME_W / 2], seed: 5 },
    { w: S.len - 2 * INSET, h: FRAME_H, d: FRAME_W, r: 0.024, at: [0, fy, -(hz - INSET - FRAME_W / 2)], seed: 7 },
    { w: FRAME_W, h: FRAME_H, d: S.dep - 2 * INSET - 2 * FRAME_W + 0.02, r: 0.024, at: [hx - INSET - FRAME_W / 2, fy, 0], seed: 9 },
    { w: FRAME_W, h: FRAME_H, d: S.dep - 2 * INSET - 2 * FRAME_W + 0.02, r: 0.024, at: [-(hx - INSET - FRAME_W / 2), fy, 0], seed: 11 },
  ]);

  // pbr-7b: glyphs from the rune halo atlas (tools/pbr/runeAtlas.py); stroked glyphs remain as fallback
  let atlas: CanvasImageSource | undefined;
  try {
    atlas = sliceTex('runeAtlas').source.resource as CanvasImageSource;
  } catch {
    atlas = undefined;
  }
  const mask = dataTexture(makeRuneMask({ width: RUNE_PANEL.halfX * 2, depth: RUNE_PANEL.halfZ * 2, glyphH: 0.48, stroke: 0.04 }, atlas), 'slice-rune-mask');
  const material = makePbrTriplanar({
    label: 'slice-rune-slab',
    texA: sliceTex('graniteA'),
    texB: sliceTex('graniteB'),
    // (creative-7 r2: finer grain, x1.9; softer detail contrast)
    scale: 3.4,
    sharpness: 6,
    normalStrength: 1.0,
    aoStrength: 0.85,
    grade: { sat: 0.55, value: 1.04, contrast: 0.5, tint: [1.0, 0.985, 0.96], lichen: 0.2, lichenDark: 0.7 },
    moss: { amount: 0.85, color: 0x7a8c3c, upStart: 0.3, upEnd: 0.8, heightBias: 1.2, noiseScale: 2.2, roughness: 0.95 },
    detail: { freq: 4.7, strength: 0.35, fadeNear: 2, fadeFar: 7 },
    pom: { depth: 0.034, fadeNear: 7, fadeFar: 12, sun: SLICE_SUN_DIR, cavity: 0 },
    rune: {
      tex: mask,
      origin: at([0, hb, 0]),
      ex: rotate([1, 0, 0], roll),
      ez: rotate([0, 0, 1], roll),
      half: [RUNE_PANEL.halfX, RUNE_PANEL.halfZ],
      depth: 0.9,
      // pbr-7b (creative-7 r2 + E read, R5): groove floor #FFB82E at 1.26 (peak < 1.3: ink filter burn)
      glow: [1.0, 0.48, 0.027, 1.26],
      // pbr-7b (creative-7 E read, R5): V-wall #E56C10 (linear) at 0.45 under the floor
      wall: [0.784, 0.15, 0.0052, 0.45],
    },
    family: 'stone',
    outline: SLICE.inkSlab,
    bakeColor: 0x8c8780,
  });

  const root = new Container3D({ label: 'slice-rune-slab', position: { x: S.x, y: y0, z: S.z }, rotation: { x: 0, y: S.yaw, z: 0 } });
  const tilt = new Container3D({ label: 'slice-rune-slab-tilt', rotation: { x: S.tilt, y: 0, z: 0 }, parent: root });
  const rollC = new Container3D({ label: 'slice-rune-slab-roll', rotation: { x: 0, y: 0, z: roll }, parent: tilt });
  new Mesh3D({ geometry, material, castShadow: true, receiveShadow: true, label: 'slice-rune-slab', parent: rollC });
  parent.addChild(root);
  buildHeroCluster(parent, pl);

  return { root, material, placement: pl };
}

/**
 * Hero amber cluster (pbr-7b): six sunstone prisms (main ~1 m) behind the slab's
 * upper-left shoulder, so the crystal tech reads at ff (the two arch-foot clusters are ~40 px there). Built with
 * architecture's geode shard kit (aColor1 frame data) and magic-6's meadow geode material (+ the slice crystal bit);
 * the label 'meadow-crystal-geode' gives it the same GI glow label (probeVoxels GLOW_LABELS). One draw, no shadow.
 */
const HERO_RAMP = [0x7a320c, 0xd9781e, 0xffc95c] as const;
const HERO_SHARDS: Omit<GeodeShardSpec, 'ramp'>[] = [
  // (creative-7 r2: seven prisms, one stout hero spire 1.20-1.30 m x 0.24-0.28 m, two flanking 0.72-0.90 m, four
  // basal shards 0.25-0.48 m splayed 18-35 deg)
  { pos: [0, 0, 0], rot: [0.04, 0.2, -0.06], apothem: 0.13, top: 1.25 },
  { pos: [0.2, 0, 0.06], rot: [0.1, 0.9, -0.36], apothem: 0.09, top: 0.86 },
  { pos: [-0.19, 0, 0.05], rot: [-0.06, -0.5, 0.32], apothem: 0.085, top: 0.74 },
  { pos: [0.09, 0, 0.22], rot: [0.5, 0.3, -0.18], apothem: 0.06, top: 0.46 },
  { pos: [-0.1, 0, -0.19], rot: [-0.45, 1.2, 0.2], apothem: 0.055, top: 0.4 },
  { pos: [0.29, 0, -0.1], rot: [-0.3, 0.4, -0.6], apothem: 0.05, top: 0.32 },
  { pos: [-0.3, 0, 0.16], rot: [0.35, -0.8, 0.55], apothem: 0.045, top: 0.27 },
];

function buildHeroCluster(parent: Container3D, pl: RuneSlabPlacement): void {
  const hx = S.len / 2;
  const hz = S.dep / 2;
  const w = pl.at([-hx + 0.25, 0, -hz - 0.3]);
  placeHeroCluster(parent, w[0], w[2], 0);
}

/**
 * Hero amber cluster at layout SLICE_HERO_AMBER (slice mode only; the meadow rune slab is unused here while the amber
 * cluster stays in the ff frame). Its root sinks 6 cm so the basal shards meet the ground on the slope, cradled by
 * a mossy granite outcrop of three half-buried boulders (boulderOutcrop.ts).
 */
export function buildHeroAmber(parent: Container3D): void {
  placeHeroCluster(parent, SLICE_HERO_AMBER.x, SLICE_HERO_AMBER.z, 0.06);
  buildHeroOutcrop(parent, SLICE_HERO_AMBER.x, SLICE_HERO_AMBER.z);
}

function placeHeroCluster(parent: Container3D, x: number, z: number, sink: number): void {
  const y = sampleMeadowHeight(x, z) - sink;
  const geometry = buildGeodeShards(HERO_SHARDS.map((s) => ({ ...s, ramp: HERO_RAMP })));
  const material = makeGeodeMaterial('meadow-crystal-geode', { zone: 'meadow' });
  new Mesh3D({ geometry, material, castShadow: false, label: 'slice-hero-crystal', position: { x, y, z }, parent });
}
