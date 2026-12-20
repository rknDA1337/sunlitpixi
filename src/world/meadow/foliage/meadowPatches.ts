import { hexToLinear, type RGBA } from '../../../geometry/kit/color.ts';
import { createSimplexNoise3D, fbm3 } from '../../../geometry/kit/noise.ts';
import { PALETTE } from '../../../look/palette';
import { CLEARINGS, TREE_SITES, type TreeSite } from '../layout';
import { CLEARINGS_W3, KEY_VIEWPOINTS_W3, SNAIL_SITES_W3, WINDMILL_SITE_W3, lateClearingsOf } from './layoutW3';
import { PORTAL_POS, pathCenterX, sampleCliffDrop, sampleMeadowHeight, samplePathFactor } from '../../heightfieldMath';
import { CLIFF_LIP_CAPS } from './cliffLipData';
import { CLIFF_LIP_CAPS_W3 } from './cliffLipCapsW3';
import { BOULDER_SITES } from './sites';

/**
 * Shared painted-meadow fields (owner: meadow). The terrain and every grass instance read the SAME
 * colour field, so where grass thins out with distance the ground underneath already has the grass
 * colour and the far field reads as one continuous lawn (no shimmer, no seams).
 *
 * All colours are LINEAR rgb (kit convention); inputs come from the frozen palette.
 */

const L = (hex: number): RGBA => hexToLinear(hex);
export const GREEN = {
  deep: L(PALETTE.grassDeep),
  mid: L(PALETTE.grassMid),
  light: L(PALETTE.grassLight),
  tip: L(PALETTE.grassTip),
  leafDeep: L(PALETTE.leafDeep),
  warm: L(PALETTE.leafWarm),
  moss: L(PALETTE.mossStone),
  earth: L(PALETTE.earth),
};

const nPatch = createSimplexNoise3D(4101);
const nWarm = createSimplexNoise3D(4102);
const nDrift = createSimplexNoise3D(4103);
const nFlower = createSimplexNoise3D(4104);
const nSpecies = createSimplexNoise3D(4105);
const nWear = createSimplexNoise3D(4106);
const nClover = createSimplexNoise3D(4107);
const nFern = createSimplexNoise3D(4108);
const nBlue = createSimplexNoise3D(4109);
const nLace = createSimplexNoise3D(4110);
const nRuinMoss = createSimplexNoise3D(4111);

const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const sstep = (e0: number, e1: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};
function mix3(a: RGBA, b: RGBA, t: number, out: number[]): number[] {
  out[0] = mix(a[0], b[0], t);
  out[1] = mix(a[1], b[1], t);
  out[2] = mix(a[2], b[2], t);
  return out;
}

/**
 * Large painted value field, about -1..1. Positive = lush/bright, negative = deep/cool. Mostly big soft swathes
 * (~45 m) so the contrast still reads at grazing angles from eye height, plus a weaker ~16 m layer.
 */
export function patchValue(x: number, z: number): number {
  return (
    fbm3(nPatch, x * 0.022, 0.3, z * 0.022, { octaves: 2 }) * 0.85 +
    fbm3(nPatch, x * 0.06 + 11.3, 0.8, z * 0.06 - 4.1, { octaves: 2 }) * 0.55
  );
}
/** Warm (yellow-lime, sunny) vs cool (blue-green) temperature, -1..1, independent of value. */
export function patchWarmth(x: number, z: number): number {
  return fbm3(nWarm, x * 0.03 + 7.1, 1.7, z * 0.03 - 3.3, { octaves: 2 });
}

/**
 * Painted meadow green at (x, z), linear rgb. The mid tone of a grass clump in that patch.
 * Value from patchValue (deep <-> light), hue from patchWarmth (cool leafDeep <-> warm leafWarm).
 * Samples a lazily-built 192x192 bilinear grid for fast terrain & foliage colouring without altering scatter placement.
 */
const GREEN_N = 192;
const GREEN_MIN = -80;
const GREEN_SPAN = 160;
const GREEN_INV = (GREEN_N - 1) / GREEN_SPAN;
let greenValGrid: Float32Array | null = null;
let greenWarmGrid: Float32Array | null = null;

function ensureGreenGrids(): void {
  if (greenValGrid) return;
  greenValGrid = new Float32Array(GREEN_N * GREEN_N);
  greenWarmGrid = new Float32Array(GREEN_N * GREEN_N);
  const step = GREEN_SPAN / (GREEN_N - 1);
  for (let iz = 0; iz < GREEN_N; iz++) {
    const z = GREEN_MIN + iz * step;
    const row = iz * GREEN_N;
    for (let ix = 0; ix < GREEN_N; ix++) {
      const x = GREEN_MIN + ix * step;
      const idx = row + ix;
      greenValGrid[idx] = patchValue(x, z);
      greenWarmGrid[idx] = patchWarmth(x, z);
    }
  }
}

export function meadowGreen(x: number, z: number, out: number[] = [0, 0, 0]): number[] {
  ensureGreenGrids();
  const vg = greenValGrid!;
  const wg = greenWarmGrid!;
  let v: number;
  let wBase: number;
  if (x >= GREEN_MIN && x <= -GREEN_MIN && z >= GREEN_MIN && z <= -GREEN_MIN) {
    let fx = (x - GREEN_MIN) * GREEN_INV;
    let fz = (z - GREEN_MIN) * GREEN_INV;
    if (fx >= GREEN_N - 1) fx = GREEN_N - 1.0001;
    if (fz >= GREEN_N - 1) fz = GREEN_N - 1.0001;
    const ix = fx | 0;
    const iz = fz | 0;
    const tx = fx - ix;
    const tz = fz - iz;
    const o = iz * GREEN_N + ix;
    const va = vg[o] + (vg[o + 1] - vg[o]) * tx;
    const vb = vg[o + GREEN_N] + (vg[o + GREEN_N + 1] - vg[o + GREEN_N]) * tx;
    v = va + (vb - va) * tz;
    const wa = wg[o] + (wg[o + 1] - wg[o]) * tx;
    const wb = wg[o + GREEN_N] + (wg[o + GREEN_N + 1] - wg[o + GREEN_N]) * tx;
    wBase = wa + (wb - wa) * tz;
  } else {
    v = patchValue(x, z);
    wBase = patchWarmth(x, z);
  }
  // temperature follows value (cool dark hollows, warm sunlit swathes) plus its own slow variation
  const w = Math.max(-1, Math.min(1, wBase * 0.6 + v * 0.75));
  // value ramp deep -> mid -> light -> (the brightest swathes) toward the sunny tip colour
  if (v < 0) mix3(GREEN.mid, GREEN.deep, Math.min(1, -v * 2.4) * 0.9, out);
  else {
    mix3(GREEN.mid, GREEN.light, Math.min(1, v * 2.4) * 0.85, out);
    const tt = sstep(0.22, 0.55, v) * 0.3;
    out[0] = mix(out[0], GREEN.tip[0], tt);
    out[1] = mix(out[1], GREEN.tip[1], tt);
    out[2] = mix(out[2], GREEN.tip[2], tt);
  }
  // temperature: warm sunny patches drift toward leafWarm, cool ones toward leafDeep (bluer)
  const tw = sstep(0.05, 0.4, w) * 0.5;
  const tc = sstep(-0.05, -0.4, w) * 0.35;
  out[0] = mix(out[0], GREEN.warm[0], tw) * (1 - tc * 0.35);
  out[1] = mix(out[1], GREEN.warm[1] * 0.92, tw);
  out[2] = mix(out[2], GREEN.leafDeep[2] * 1.35, tc);
  return out;
}

/** Golden wheat/reed drift mask 0..1 (soft-edged drifts away from the path). */
export function driftMask(x: number, z: number): number {
  const n = fbm3(nDrift, x * 0.055 + 3.0, 0.9, z * 0.055 - 1.0, { octaves: 3 });
  const d = Math.abs(x - pathCenterX(z));
  const awayFromPath = z < -26 || z > 38 ? 1 : sstep(4.5, 8.0, d);
  let view = 1;
  for (const v of KEY_VIEWPOINTS_W3) view = Math.min(view, sstep(4.5, 6.5, Math.hypot(x - v.x, z - v.z)));
  return sstep(0.18, 0.42, n) * awayFromPath * view;
}

/** Wildflower drift mask 0..1 (soft blobs; flowers cluster, they are not uniform noise). */
export function flowerMask(x: number, z: number): number {
  const n = fbm3(nFlower, x * 0.07 - 5.0, 2.3, z * 0.07 + 2.0, { octaves: 3 });
  return sstep(0.2, 0.45, n);
}

/** 0 = poppy-dominant drift, 1 = buttercup-dominant (low frequency, so each drift has a character). */
export function flowerSpecies(x: number, z: number): number {
  return sstep(-0.15, 0.15, nSpecies(x * 0.05, 0.5, z * 0.05));
}

/** Signed distance (m) across the path from its centre line (abs). Large off the path's z range. */
export function pathDistance(x: number, z: number): number {
  if (z < -26 || z > 38) return 99;
  return Math.abs(x - pathCenterX(z));
}

const PG_HALF = 80;
const PG_CELL = 2;
const PG_N = 80;
const SITE_BITS = new Uint8Array(PG_N * PG_N);

function stampSiteBit(cx: number, cz: number, r: number, bit: number): void {
  const pad = r + 1e-6;
  const x0 = Math.max(0, Math.floor((cx - pad + PG_HALF) / PG_CELL));
  const x1 = Math.min(PG_N - 1, Math.floor((cx + pad + PG_HALF) / PG_CELL));
  const z0 = Math.max(0, Math.floor((cz - pad + PG_HALF) / PG_CELL));
  const z1 = Math.min(PG_N - 1, Math.floor((cz + pad + PG_HALF) / PG_CELL));
  for (let iz = z0; iz <= z1; iz++) {
    const row = iz * PG_N;
    for (let ix = x0; ix <= x1; ix++) SITE_BITS[row + ix] |= bit;
  }
}

function siteBitAt(x: number, z: number): number {
  const ix = Math.floor((x + PG_HALF) / PG_CELL);
  const iz = Math.floor((z + PG_HALF) / PG_CELL);
  if (ix < 0 || ix >= PG_N || iz < 0 || iz >= PG_N) return 0;
  return SITE_BITS[iz * PG_N + ix];
}

for (const c of CLEARINGS_W3) stampSiteBit(c.x, c.z, c.radius, 0x01);

/**
 * 1 inside a landmark clearing (soft edge 1.2 m), else 0. Reads the FROZEN wave 3 clearings (layoutW3.ts): it feeds
 * groundCoverMask and with it every Poisson layout. A clearing added later is a late clearing (below).
 */
export function clearingMask(x: number, z: number, pad = 0): number {
  if (pad <= 0 && (siteBitAt(x, z) & 0x01) === 0) return 0;
  let m = 0;
  for (let i = 0; i < CLEARINGS_W3.length; i++) {
    const c = CLEARINGS_W3[i];
    const r = c.radius + pad;
    const dx = x - c.x, dz = z - c.z;
    if (dx >= r || dx <= -r || dz >= r || dz <= -r) continue;
    const d2 = dx * dx + dz * dz;
    if (d2 >= r * r) continue;
    m = Math.max(m, 1 - sstep(r - 1.2, r, Math.sqrt(d2)));
  }
  return m;
}

/** CLEARINGS added after the wave 3 freeze (e.g. the spring basin, wave 4). The ground cover hides its clumps there. */
export const LATE_CLEARINGS = lateClearingsOf(CLEARINGS);

/** True inside a late clearing (radius grown by `pad` m). Pure function of position: no rng, no re-roll. */
export function inLateClearing(x: number, z: number, pad = 0): boolean {
  for (let i = 0; i < LATE_CLEARINGS.length; i++) {
    const c = LATE_CLEARINGS[i];
    const r = c.radius + pad;
    const dx = x - c.x, dz = z - c.z;
    if (dx < r && dx > -r && dz < r && dz > -r && dx * dx + dz * dz < r * r) return true;
  }
  return false;
}

/**
 * The tree sites the ground-cover Poisson layouts were rolled with (wave 3, 21 sites). FROZEN: obstacleMask, treeShade,
 * fernMask and bluebellMask read this list, not TREE_SITES. Any change to a ground-cover density re-rolls EVERY
 * Poisson layout of the meadow (Bridson cascade), and with it the approved F1-F4 grass and flower drifts. A site added
 * to TREE_SITES later is a "late" site (lateTreeSites): MeadowGroundCover hides the clumps at its trunk, thins the lawn
 * under its crown and gives it its own toadstools, ferns and bluebells in an appended pass (own rng and seeds).
 * Do not edit this list unless you accept a full re-roll of the meadow ground cover (and re-check F1-F4).
 */
export const COVER_TREES_W3: readonly TreeSite[] = [
  { x: -11, z: 26, scale: 1.05 }, { x: 10, z: 28, scale: 1.15 }, { x: -16, z: 16, scale: 1.2 }, { x: 13, z: 18, scale: 0.95 },
  { x: -14, z: 4, scale: 1.1 }, { x: 15, z: -2, scale: 1.25 }, { x: -18, z: -10, scale: 1.0 }, { x: 16, z: -15, scale: 1.15 },
  { x: -13, z: -18, scale: 0.95 }, { x: 11, z: -22, scale: 1.1 }, { x: -22, z: 24, scale: 1.3 }, { x: 22, z: 20, scale: 1.2 },
  { x: -21, z: -2, scale: 1.15 }, { x: 24, z: 6, scale: 1.1 }, { x: 21, z: -18, scale: 1.25 }, { x: -5, z: 36, scale: 0.9 },
  { x: 8, z: 36, scale: 1.05 }, { x: -20, z: -28, scale: 1.1 }, { x: 18, z: -32, scale: 1.0 }, { x: 28, z: -8, scale: 1.3 },
  { x: -25.6, z: -17.3, scale: 1.1 },
];
const coverTreeKey = (t: TreeSite) => `${t.x},${t.z},${t.scale}`;
const COVER_TREE_KEYS = new Set(COVER_TREES_W3.map(coverTreeKey));

/** TREE_SITES that are not in the frozen COVER_TREES_W3 list (added or moved after the wave 3 freeze). */
export function lateTreeSites(): TreeSite[] {
  return TREE_SITES.filter((t) => !COVER_TREE_KEYS.has(coverTreeKey(t)));
}

/**
 * boot-11 (2026-12-07) early-out, bit-exact: a site whose outer smoothstep edge `r` is at or below |dx| or |dz| has
 * d >= r, so its `sstep(.., r, d)` is exactly 1 and its term exactly 0: the loops below skip it before Math.hypot.
 * The ground-cover Poisson scatter calls these masks millions of times at boot (~3.5 s less main-thread time).
 * Checked: 30 functions x 601 940 points 0 mismatches, and the built instance data identical (tools/boot11/eocheck.mjs,
 * tools/boot11/instcheck.mjs). Keep `r` the exact expression of the outer edge when the formulas change.
 */
const outside = (dx: number, dz: number, r: number): boolean => dx >= r || dx <= -r || dz >= r || dz <= -r;

// Precomputed flat coordinate/radius tables for frozen W3 site lists (zero property overhead in tight scatter loops).
const OBS_T_N = COVER_TREES_W3.length;
const OBS_T = new Float64Array(OBS_T_N * 5); // x, z, rOuter, rOuterSq, rInner
for (let i = 0; i < OBS_T_N; i++) {
  const t = COVER_TREES_W3[i];
  const r = 0.95 * t.scale;
  OBS_T[i * 5] = t.x;
  OBS_T[i * 5 + 1] = t.z;
  OBS_T[i * 5 + 2] = r;
  OBS_T[i * 5 + 3] = r * r;
  OBS_T[i * 5 + 4] = 0.55 * t.scale;
}
const OBS_S_N = SNAIL_SITES_W3.length;
const OBS_S = new Float64Array(OBS_S_N * 2); // x, z
for (let i = 0; i < OBS_S_N; i++) {
  OBS_S[i * 2] = SNAIL_SITES_W3[i].x;
  OBS_S[i * 2 + 1] = SNAIL_SITES_W3[i].z;
}
const OBS_B_N = BOULDER_SITES.length;
const OBS_B = new Float64Array(OBS_B_N * 5); // x, z, rOuter, rOuterSq, rInner
for (let i = 0; i < OBS_B_N; i++) {
  const b = BOULDER_SITES[i];
  const r = 1.02 * b.r;
  OBS_B[i * 5] = b.x;
  OBS_B[i * 5 + 1] = b.z;
  OBS_B[i * 5 + 2] = r;
  OBS_B[i * 5 + 3] = r * r;
  OBS_B[i * 5 + 4] = 0.72 * b.r;
}
for (const t of COVER_TREES_W3) {
  stampSiteBit(t.x, t.z, 0.95 * t.scale, 0x02);
  stampSiteBit(t.x, t.z, 5.0 * t.scale, 0x10);
}
for (const s of SNAIL_SITES_W3) stampSiteBit(s.x, s.z, 1.6, 0x04);
for (const b of BOULDER_SITES) stampSiteBit(b.x, b.z, 1.02 * b.r, 0x08);

/** 1 near a tree trunk (radius ~0.9 m x scale) or right on a snail site. Trees: the frozen COVER_TREES_W3. */
export function obstacleMask(x: number, z: number): number {
  const sb = siteBitAt(x, z);
  if ((sb & 0x0e) === 0) return 0;
  let m = 0;
  if (sb & 0x02) {
    for (let i = 0; i < OBS_T_N; i++) {
      const o = i * 5;
      const r = OBS_T[o + 2], dx = x - OBS_T[o], dz = z - OBS_T[o + 1];
      if (dx >= r || dx <= -r || dz >= r || dz <= -r) continue;
      const d2 = dx * dx + dz * dz;
      if (d2 >= OBS_T[o + 3]) continue;
      m = Math.max(m, 1 - sstep(OBS_T[o + 4], r, Math.sqrt(d2)));
    }
  }
  if (sb & 0x04) {
    for (let i = 0; i < OBS_S_N; i++) {
      const o = i * 2;
      const dx = x - OBS_S[o], dz = z - OBS_S[o + 1];
      if (dx >= 1.6 || dx <= -1.6 || dz >= 1.6 || dz <= -1.6) continue;
      const d2 = dx * dx + dz * dz;
      if (d2 >= 2.56) continue;
      m = Math.max(m, 1 - sstep(0.9, 1.6, Math.sqrt(d2)));
    }
  }
  if (sb & 0x08) {
    for (let i = 0; i < OBS_B_N; i++) {
      const o = i * 5;
      const r = OBS_B[o + 2], dx = x - OBS_B[o], dz = z - OBS_B[o + 1];
      if (dx >= r || dx <= -r || dz >= r || dz <= -r) continue;
      const d2 = dx * dx + dz * dz;
      if (d2 >= OBS_B[o + 3]) continue;
      m = Math.max(m, 1 - sstep(OBS_B[o + 4], r, Math.sqrt(d2)));
    }
  }
  return m;
}

/** Cliff-lip cap polygons with their bounding boxes (the caps carry their own tufts and drapes). */
type LipCapBox = { y: number; poly: readonly (readonly [number, number])[]; x0: number; z0: number; x1: number; z1: number };
const capBoxes = (caps: typeof CLIFF_LIP_CAPS): LipCapBox[] => caps.map(([y, poly]) => {
  let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
  for (const [px, pz] of poly) {
    x0 = Math.min(x0, px); z0 = Math.min(z0, pz); x1 = Math.max(x1, px); z1 = Math.max(z1, pz);
  }
  return { y, poly, x0, z0, x1, z1 };
});
const LIP_CAPS = capBoxes(CLIFF_LIP_CAPS);
/** Frozen wave 3 footprints: the density masks below read these, so a cliffLip.py re-run never re-rolls the meadow. */
const LIP_CAPS_W3 = capBoxes(CLIFF_LIP_CAPS_W3);
/** True under a (current) cliff-lip cap that stands above the turf (meadow cover there would poke through the rock). */
export function underLipCap(x: number, z: number): boolean {
  return underCaps(LIP_CAPS, x, z);
}
function underCaps(caps: readonly LipCapBox[], x: number, z: number): boolean {
  if (x > -22.5) return false;
  for (const c of caps) {
    if (x < c.x0 || x > c.x1 || z < c.z0 || z > c.z1) continue;
    let inside = false;
    const p = c.poly;
    for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
      if (p[i][1] > z !== p[j][1] > z && x < ((p[j][0] - p[i][0]) * (z - p[i][1])) / (p[j][1] - p[i][1]) + p[i][0]) inside = !inside;
    }
    if (inside && c.y > sampleMeadowHeight(x, z) + 0.02) return true;
  }
  return false;
}

/** Where ANY ground cover may grow (0..1): off the cliff, clearings, trunks and the path stones. */
export function groundCoverMask(x: number, z: number): number {
  const cliff = sampleCliffDrop(x, z);
  if (cliff > 0.12) return 0;
  if (underCaps(LIP_CAPS_W3, x, z)) return 0;
  // the windmill ruin (architecture M4) keeps tall cover out of r 5.0; its own low tufts grow in windmillRing
  const ruin = sstep(4.9, 5.7, windmillDistance(x, z));
  return (1 - clearingMask(x, z)) * (1 - obstacleMask(x, z)) * (1 - sstep(0.02, 0.12, cliff)) * ruin;
}

// ------------------------------------------------------------------------------------------------
// Windmill ruin (architecture wave 2 M4): tower base r 2.85, broken ring wall r 3.75 (gap toward +z), rubble to
// ~5.9 m on the south-west side. Tall grass, flowers and trees stay out of r 5.0; low tufts and moss grow 3.8-6.0.
// ------------------------------------------------------------------------------------------------

/** Distance (m) from the windmill ruin centre (frozen WINDMILL_SITE_W3, layoutW3.ts). */
export function windmillDistance(x: number, z: number): number {
  const dx = x - WINDMILL_SITE_W3.x, dz = z - WINDMILL_SITE_W3.z;
  return Math.sqrt(dx * dx + dz * dz);
}

/** Low-turf ring 0..1 at the foot of the ruin wall (r 3.9-6.0), patchy, thickest against the wall. */
export function windmillRing(x: number, z: number): number {
  const d = windmillDistance(x, z);
  if (d < 3.8 || d > 6.2) return 0;
  const band = sstep(3.85, 4.1, d) * (1 - sstep(5.5, 6.1, d));
  const n = fbm3(nRuinMoss, x * 0.6 + 3.1, 0.4, z * 0.6 - 2.2, { octaves: 2 });
  return band * (0.3 + 0.7 * sstep(-0.25, 0.2, n)) * (1 - 0.35 * sstep(4.4, 5.6, d));
}

/** Moss patches 0..1 on the ground around the ruin (terrain tint), denser near the wall and to the shaded north. */
export function windmillMoss(x: number, z: number): number {
  const d = windmillDistance(x, z);
  if (d < 3.6 || d > 6.6) return 0;
  const band = sstep(3.6, 3.95, d) * (1 - sstep(5.2, 6.4, d));
  const north = 0.75 + 0.25 * sstep(1, -1, (z - WINDMILL_SITE_W3.z) / Math.max(d, 0.01));
  return band * north * sstep(-0.1, 0.25, fbm3(nRuinMoss, x * 0.42 - 5.7, 1.9, z * 0.42 + 0.8, { octaves: 3 }));
}

// ------------------------------------------------------------------------------------------------
// Portal plaza (wave 2 M3, edge agreed with architecture). Short turf and clover on the meadow side of the
// arch, worn earth that runs from the path up to architecture's worn flagstones (front edge z = portal + 1.7).
// Coordinates are relative to PORTAL_POS (+z = meadow side).
// ------------------------------------------------------------------------------------------------

/** Architecture keep-out: piers + threshold + their worn flagstones (rect, portal-relative). */
const PLAZA_RECT = { x0: -3.0, x1: 3.0, z0: -0.8, z1: 1.7 };
/** Architecture fallen blocks and crystals (portal-relative x, z, radius). */
const PLAZA_ROCKS: readonly (readonly [number, number, number])[] = [
  [3.45, 0.35, 0.6],
  [3.95, -0.75, 0.55],
  [3.25, -0.55, 0.45],
  [-3.4, 0.6, 0.45],
  [-3.2, 0.9, 0.6],
  [2.85, 1.75, 0.5],
];
const PLAZA_C = CLEARINGS_W3[0];

/** true on architecture's footprint (arch, threshold, flagstones, rubble, crystals), grown by `pad` (m). */
export function plazaBlocked(x: number, z: number, pad = 0.08): boolean {
  const lx = x - PORTAL_POS.x;
  const lz = z - PORTAL_POS.z;
  const r = PLAZA_RECT;
  if (lx > r.x0 - pad && lx < r.x1 + pad && lz > r.z0 - pad && lz < r.z1 + pad) return true;
  for (const [rx, rz, rr] of PLAZA_ROCKS) if (Math.hypot(lx - rx, lz - rz) < rr + pad) return true;
  return false;
}

/** Distance (m) from architecture's pier/threshold rectangle (0 inside): contact shade at the arch base. */
export function plazaArchDistance(x: number, z: number): number {
  const lx = x - PORTAL_POS.x;
  const lz = z - PORTAL_POS.z;
  const dx = Math.max(-2.9 - lx, 0, lx - 2.9);
  const dz = Math.max(-0.7 - lz, 0, lz - 0.7);
  return Math.hypot(dx, dz);
}

/**
 * Worn earth 0..1: a fan trodden from the path end up to the flagstone front edge, wide at the arch and narrow
 * toward the path, with a ragged edge and a few turf islands. Architecture's flagstones cover its back.
 * `soft`: a wide falloff (about 0.5 m inside the edge) for shading; default: the crisp edge (about 0.15 m).
 */
export function plazaWear(x: number, z: number, soft = false): number {
  const lx = x - PORTAL_POS.x;
  const lz = z - PORTAL_POS.z;
  if (lz < 0.6 || lz > 7.5 || Math.abs(lx) > 5) return 0;
  const along = Math.min(1, Math.max(0, (lz - 1.7) / 3.6));
  // follows the path centre as it leaves the plaza
  const cx = (pathCenterX(z) - PORTAL_POS.x) * sstep(0.2, 1, along);
  const rx = mix(2.45, 0.95, along);
  const edgeN =
    fbm3(nWear, x * 0.9, 0.2, z * 0.9, { octaves: 2 }) * 0.24 + nWear(x * 2.6, 3.1, z * 2.6) * 0.13 + nWear(x * 6.1, 5.3, z * 6.1) * 0.06;
  const d = Math.abs(lx - cx) / rx + edgeN;
  const ends = sstep(0.9, 1.5, lz) * (1 - sstep(4.6, 6.4, lz + edgeN * 1.8));
  let w = (soft ? 1 - sstep(0.45, 0.9, d) : 1 - sstep(0.8, 0.9, d)) * ends;
  // a few grass islands in the open earth (never right in front of the threshold)
  const isle = sstep(0.42, 0.62, nWear(x * 0.75 + 9.1, 1.4, z * 0.75 - 2.2)) * sstep(2.4, 3.2, lz);
  w *= 1 - 0.85 * isle;
  return w;
}

/**
 * Trodden detail inside the worn earth: [centre line 0..1 (darker, compacted), ruts 0..1 (two broken lines either
 * side)]. Follows the same centre line as plazaWear.
 */
export function plazaTrail(x: number, z: number): [number, number] {
  const lx = x - PORTAL_POS.x;
  const lz = z - PORTAL_POS.z;
  if (lz < 1.0 || lz > 7 || Math.abs(lx) > 4) return [0, 0];
  const along = Math.min(1, Math.max(0, (lz - 1.7) / 3.6));
  const cx = (pathCenterX(z) - PORTAL_POS.x) * sstep(0.2, 1, along);
  const wob = nWear(x * 0.7 + 3.3, 6.1, z * 0.7) * 0.22;
  const off = Math.abs(lx - cx - wob);
  const ends = sstep(1.5, 2.2, lz) * (1 - sstep(4.6, 6.2, lz));
  const trail = (1 - sstep(0.15, 0.55, off)) * ends;
  const gap = mix(0.62, 0.5, along);
  const rutN = sstep(-0.15, 0.2, nWear(x * 1.9, 8.4, z * 1.9));
  const ruts = (1 - sstep(0.05, 0.15, Math.abs(off - gap))) * rutN * ends;
  return [trail, ruts];
}

/** Short-turf zone 0..1: the plaza clearing on the meadow side of the arch (overlaps the lush-grass fringe). */
export function plazaTurfZone(x: number, z: number): number {
  const lz = z - PORTAL_POS.z;
  const d = Math.hypot(x - PLAZA_C.x, z - PLAZA_C.z);
  return (1 - sstep(PLAZA_C.radius - 0.3, PLAZA_C.radius + 0.9, d)) * sstep(-0.9, -0.3, lz);
}

/** Clover drifts 0..1 (soft blobs ~2 m across; clover likes the trodden, mown-short turf). */
export function cloverMask(x: number, z: number): number {
  return sstep(-0.05, 0.3, fbm3(nClover, x * 0.42 + 2.7, 1.1, z * 0.42 - 6.3, { octaves: 2 }));
}

// ------------------------------------------------------------------------------------------------
// Woodland floor and meadow species (wave 2 M4)
// ------------------------------------------------------------------------------------------------

/** 0..1 under a tree canopy (soft edge), from the frozen COVER_TREES_W3 (crowns ~4 m x scale). */
export function treeShade(x: number, z: number): number {
  let m = 0;
  for (let i = 0; i < COVER_TREES_W3.length; i++) {
    const t = COVER_TREES_W3[i];
    const r = 4.8 * t.scale, dx = x - t.x, dz = z - t.z;
    if (outside(dx, dz, r)) continue;
    const d2 = dx * dx + dz * dz;
    if (d2 >= r * r) continue;
    m = Math.max(m, 1 - sstep(2.6 * t.scale, r, Math.sqrt(d2)));
  }
  return m;
}

const fernTreeCache = new WeakMap<readonly TreeSite[], Float64Array>();
const bluebellTreeCache = new WeakMap<readonly TreeSite[], Float64Array>();

function packFernTrees(trees: readonly TreeSite[]): Float64Array {
  let pack = fernTreeCache.get(trees);
  if (pack) return pack;
  pack = new Float64Array(trees.length * 7);
  for (let i = 0; i < trees.length; i++) {
    const t = trees[i];
    const r = 6.0 * t.scale;
    const o = i * 7;
    pack[o] = t.x; pack[o + 1] = t.z; pack[o + 2] = r; pack[o + 3] = r * r;
    pack[o + 4] = 1.0 * t.scale; pack[o + 5] = 1.7 * t.scale; pack[o + 6] = 3.6 * t.scale;
  }
  fernTreeCache.set(trees, pack);
  return pack;
}

function packBluebellTrees(trees: readonly TreeSite[]): Float64Array {
  let pack = bluebellTreeCache.get(trees);
  if (pack) return pack;
  pack = new Float64Array(trees.length * 7);
  for (let i = 0; i < trees.length; i++) {
    const t = trees[i];
    const r = 5.0 * t.scale;
    const o = i * 7;
    pack[o] = t.x; pack[o + 1] = t.z; pack[o + 2] = r; pack[o + 3] = r * r;
    pack[o + 4] = 0.8 * t.scale; pack[o + 5] = 1.2 * t.scale; pack[o + 6] = 3.0 * t.scale;
  }
  bluebellTreeCache.set(trees, pack);
  return pack;
}

/**
 * Fern drifts 0..1: a ring under each crown edge (not at the trunk) and around the mossy boulders.
 * `trees` defaults to the frozen COVER_TREES_W3; the late-tree pass passes its own sites and `boulders` false.
 */
export function fernMask(x: number, z: number, trees: readonly TreeSite[] = COVER_TREES_W3, boulders = true): number {
  let ring = 0;
  const pack = packFernTrees(trees);
  for (let o = 0; o < pack.length; o += 7) {
    const r = pack[o + 2], dx = x - pack[o], dz = z - pack[o + 1];
    if (outside(dx, dz, r)) continue;
    const d2 = dx * dx + dz * dz;
    if (d2 >= pack[o + 3]) continue;
    const d = Math.sqrt(d2);
    ring = Math.max(ring, sstep(pack[o + 4], pack[o + 5], d) * (1 - sstep(pack[o + 6], r, d)));
  }
  if (boulders) for (let i = 0; i < BOULDER_SITES.length; i++) {
    const b = BOULDER_SITES[i];
    const r = b.r + 2.0, dx = x - b.x, dz = z - b.z;
    if (outside(dx, dz, r)) continue;
    const d2 = dx * dx + dz * dz;
    if (d2 >= r * r) continue;
    const d = Math.sqrt(d2);
    ring = Math.max(ring, sstep(0.95 * b.r, 1.3 * b.r, d) * (1 - sstep(b.r + 0.7, r, d)));
  }
  if (ring <= 0) return 0;
  return ring * sstep(-0.2, 0.2, fbm3(nFern, x * 0.17 + 4.4, 2.2, z * 0.17 - 1.3, { octaves: 2 }));
}

/**
 * Bluebell carpets 0..1 in the shade under the crowns (drifts, never right at the trunk). `trees` defaults to the
 * frozen COVER_TREES_W3 (ground-cover layouts); the terrain tint passes TREE_SITES so late trees get the wash too.
 */
export function bluebellMask(x: number, z: number, trees: readonly TreeSite[] = COVER_TREES_W3): number {
  if (trees === COVER_TREES_W3 && (siteBitAt(x, z) & 0x10) === 0) return 0;
  let shade = 0;
  const pack = packBluebellTrees(trees);
  for (let o = 0; o < pack.length; o += 7) {
    const r = pack[o + 2], dx = x - pack[o], dz = z - pack[o + 1];
    if (outside(dx, dz, r)) continue;
    const d2 = dx * dx + dz * dz;
    if (d2 >= pack[o + 3]) continue;
    const d = Math.sqrt(d2);
    shade = Math.max(shade, sstep(pack[o + 4], pack[o + 5], d) * (1 - sstep(pack[o + 6], r, d)));
  }
  if (shade <= 0) return 0;
  return shade * sstep(-0.05, 0.3, fbm3(nBlue, x * 0.2 - 2.1, 0.6, z * 0.2 + 5.5, { octaves: 2 }));
}

/** Queen Anne's lace drifts 0..1 in the open meadow (not under the crowns). */
export function laceMask(x: number, z: number): number {
  const n = fbm3(nLace, x * 0.065 + 1.9, 3.3, z * 0.065 - 7.4, { octaves: 2 });
  return sstep(0.12, 0.38, n) * (1 - treeShade(x, z));
}

export { samplePathFactor };
