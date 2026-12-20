import { hexToLinear, type RGBA } from '../../../geometry/kit/color.ts';
import { createSimplexNoise3D } from '../../../geometry/kit/noise.ts';
import { PALETTE } from '../../../look/palette';
import { sampleMeadowHeight } from '../../heightfieldMath';
import { GREEN, driftMask, flowerMask, flowerSpecies } from './meadowPatches';
import { natBandGroundK } from './natBand';

/**
 * Far-field colour fields (owner: nature, wave 4 M2 item 1). Three large painted shapes that read from 40-90 m, where
 * the small (4-8 m) wheat and flower drifts average out into one flat green:
 * - a golden WHEAT BAND that sweeps across the south lawn (dry sunlit grass, ~9-13 m wide, ~85 m long),
 * - POPPY DRIFTS on the east lawn and the west shoulder (a warm vermilion wash, broken by the real poppy drifts),
 * - a DARKER HOLLOW in the low SE ground (cool deep green, follows the terrain dip).
 * Colour only (no density, no rng): the frozen layout does not move. The terrain (groundColour) and every grass clump
 * (MeadowGroundCover) apply the same field to their meadowGreen, so near grass and far ground agree. look-dev's
 * far-field paint layer (celToonBit, 16 m dabs) multiplies over these fields; they stay readable under it.
 * The bookmark eyes are kept out: F1 looks north, the band and the hollow lie south of it (z > 33).
 */

const L = (hex: number): RGBA => hexToLinear(hex);
const nBand = createSimplexNoise3D(4201);
const nEdge = createSimplexNoise3D(4202);
const nPoppy = createSimplexNoise3D(4203);
const nSpot = createSimplexNoise3D(4204);

const sstep = (e0: number, e1: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

// sunlit straw: warm gold with a touch of light grass (not a flat yellow)
// (wave 5 M2, creative round 4: far_south read olive) less green, a little deep gold: a partial mix into the green
// ground now passes through warm yellow, not olive
const gold = L(PALETTE.gold);
const goldDeep = L(PALETTE.goldDeep);
const STRAW: RGBA = [
  gold[0] * 0.88 + GREEN.light[0] * 0.04 + goldDeep[0] * 0.08,
  gold[1] * 0.88 + GREEN.light[1] * 0.04 + goldDeep[1] * 0.08,
  gold[2] * 0.88 + GREEN.light[2] * 0.04 + goldDeep[2] * 0.08,
  1,
];
const POPPY = L(0xd9482b);
// shaded hollow: deep grass toward the cool leaf colour, darker
const HOLLOW: RGBA = [
  (GREEN.deep[0] * 0.5 + GREEN.leafDeep[0] * 0.5) * 0.74,
  (GREEN.deep[1] * 0.5 + GREEN.leafDeep[1] * 0.5) * 0.78,
  (GREEN.deep[2] * 0.5 + GREEN.leafDeep[2] * 0.5) * 0.95,
  1,
];

/** Centre line of the wheat band (z at x): from the SW shoulder (-24, 50) down to the east rise (50, 33). */
export function wheatBandCentreZ(x: number): number {
  return 46 - 0.2 * x - 0.0012 * x * x + 2.2 * nBand(x * 0.035, 0.3, 1.7);
}

/** Wheat band 0..1: soft core ~9 m wide, wobbling width, broken edges. */
export function wheatBand(x: number, z: number): number {
  if (z < 24 || x < -30) return 0;
  // width varies about +-40 % along the band (two scales), so from above it is a crop, not a road
  const hw = 5.2 * (1 + 0.55 * nBand(x * 0.045, 2.1, -0.6) + 0.25 * nBand(x * 0.13, 7.7, 3.2));
  const d = Math.abs(z - wheatBandCentreZ(x)) * 0.96;
  let b = 1 - sstep(hw - 2.5, hw + 2.0, d);
  if (b <= 0) return 0;
  // the edges break into tongues and islands of straw (large, low-frequency: no shimmer far away)
  const e = nEdge(x * 0.09, 0.7, z * 0.09) * 0.5 + nEdge(x * 0.22, 3.1, z * 0.22) * 0.35 + nEdge(x * 0.5, 6.6, z * 0.5) * 0.15;
  b *= sstep(-0.3, 0.25, e + (b - 0.5) * 1.0);
  // fade into the island ends
  return b * sstep(-27, -20, x) * (1 - sstep(54, 60, x));
}

export const POPPY_DRIFTS = [
  { x: 44, z: -6, r: 13 },
  { x: 51, z: 46, r: 10 },
  { x: -16, z: 27, r: 7 },
];

/** Poppy drift region 0..1 (large soft shapes with wobbling outlines). */
export function poppyField(x: number, z: number): number {
  let m = 0;
  for (const p of POPPY_DRIFTS) {
    const d = Math.hypot(x - p.x, z - p.z);
    if (d > p.r * 1.4) continue;
    const wob = nPoppy(x * 0.08, 1.3, z * 0.08) * p.r * 0.28;
    m = Math.max(m, 1 - sstep(p.r * 0.4, p.r, d + wob));
  }
  return m;
}

/** Darker hollow 0..1: the low SE ground (follows the terrain dip, so it reads as shade in a hollow). */
export function hollowField(x: number, z: number): number {
  const region = sstep(4, 12, x) * sstep(34, 42, z);
  if (region <= 0) return 0;
  return region * sstep(-0.6, -2.0, sampleMeadowHeight(x, z));
}

// the ground under a field is painted brighter than the root-darkened lawn ground (~0.6 x the grass tone)
const STRAW_G: RGBA = [STRAW[0] * 0.92, STRAW[1] * 0.86, STRAW[2] * 0.72, 1];
// under the poppies: a light warm meadow ground (red mixed into green ground reads as rust), so the red heads pop
// (wave 5 M2) the poppy ground keeps the wave 4 straw base (the warmer straw above is for the wheat band only)
const STRAW_W4 = (i: number) => (gold[i] * 0.74 + GREEN.light[i] * 0.26) * [0.88, 0.86, 0.8][i];
const POPPY_G: RGBA = [STRAW_W4(0) * 0.8 + GREEN.light[0] * 0.2, STRAW_W4(1) * 0.8 + GREEN.light[1] * 0.2, STRAW_W4(2) * 0.8 + GREEN.light[2] * 0.2, 1];
const HOLLOW_G: RGBA = [HOLLOW[0] * 0.5, HOLLOW[1] * 0.5, HOLLOW[2] * 0.56, 1];

/** Poppy dabs 0..1 inside a drift (~1.5 m spots, denser where the ground cover already has poppies). */
export function poppyDab(x: number, z: number): number {
  const real = sstep(0.1, 0.5, flowerMask(x, z) * (1 - flowerSpecies(x, z)));
  const sp = nSpot(x * 0.42, 0.9, z * 0.42) * 0.7 + nSpot(x * 0.9, 4.4, z * 0.9) * 0.3;
  return sstep(0.1 - 0.22 * real, 0.4 - 0.2 * real, sp);
}

/**
 * Apply the far-field colour fields in place.
 * - Grass (`ground` false): to the clump's meadowGreen. Straw blades in the band, a faint warm cast in the poppy
 *   drifts (the blades stay green; the real poppies carry the red up close), darker cool blades in the hollow.
 * - Ground (`ground` true): to the FINAL root-darkened ground colour, with ground-scaled targets (a red or gold mixed
 *   into the dark ground turns to rust and olive). Poppies are distinct vermilion dabs (~1.5 m) with green between.
 */
export function applyFarFields(x: number, z: number, out: number[], ground: boolean): number[] {
  const band = wheatBand(x, z);
  if (band > 0) {
    // value and density vary along the band (ripe swathes and greener gaps), so from above it is a field, not a track
    const sw = 0.45 + 0.55 * sstep(-0.3, 0.3, nEdge(x * 0.06, 5.3, z * 0.06) + 0.35 * nEdge(x * 0.16, 9.1, z * 0.16));
    // (wave 9, nature-9) natBand: the band's bare ground mixes only part of the way to the straw (summer slice; 1 when off)
    const t = Math.min(1, band * sw * (0.7 + 0.3 * driftMask(x, z)) * (ground ? 1.12 : 0.8)) * (ground ? natBandGroundK(x, z) : 1);
    const c = ground ? STRAW_G : STRAW;
    for (let i = 0; i < 3; i++) out[i] += (c[i] - out[i]) * t;
  }
  const pop = poppyField(x, z);
  if (pop > 0) {
    if (ground) {
      // the section-9 poppies stand on these dabs (MeadowGroundCover): they carry the red, near and far
      const t = pop * (0.08 + poppyDab(x, z) * 0.22);
      for (let i = 0; i < 3; i++) out[i] += (POPPY_G[i] - out[i]) * t;
    } else {
      const real = sstep(0.1, 0.5, flowerMask(x, z) * (1 - flowerSpecies(x, z)));
      const t = pop * (0.3 + 0.7 * real) * 0.07;
      for (let i = 0; i < 3; i++) out[i] += (POPPY[i] - out[i]) * t;
    }
  }
  const hol = hollowField(x, z);
  if (hol > 0) {
    const t = hol * 0.78;
    const c = ground ? HOLLOW_G : HOLLOW;
    for (let i = 0; i < 3; i++) out[i] += (c[i] - out[i]) * t;
  }
  return out;
}
