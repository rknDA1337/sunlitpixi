import { hexToLinear } from '../../../geometry/kit/color.ts';
import { createSimplexNoise3D } from '../../../geometry/kit/noise.ts';
import { smoothstep } from '../../../engine/mathUtils';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { STREAM_COURSE } from '../layout';
import { STREAM_MARGIN } from './seamsW5';

/**
 * natBand + natReach (nature-9, wave 9 tasks 3 / 3b; calibrated with water-9's bank blend).
 *
 * natBand (`natBand=0` = shipped): terrain vertex colour only (MeadowTerrain groundColour + farFields), at load,
 * no new draw, no shader change.
 *  - Stream side (both seasons): the meadow soil meets water-9's bank moss (summer #5A7430, autumn #7D6E3A) up to
 *    EDGE[0] m from the water edge (under the bank strip, which ends 0.2-0.8 m out), so no orange / dark strip shows
 *    between the bank and the lawn. Summer: grades to #6E7F38 at EDGE[1] m, then into the meadow ground by EDGE[2] m.
 *    Autumn: #7D6E3A grades into the b15 ground by EDGE_AUT m. A slow value mottle keeps the strip from reading flat.
 *    The old dark bank tint (cStreamBank, STREAM_BANK m) is off under natBand.
 *  - Band ground (summer only; autumn keeps b15, `natBand=1` there = A/B): the wheat band's bare ground under the
 *    sparse wheat (STRAW_G, rendered as an orange blotch) is mixed only BAND_WARM of the way to the straw, with a slow
 *    mottle, so it reads as a green-led olive straw that still makes a warm stripe from the air. The wheat blades keep
 *    their gold.
 * natReach (`natReach=0` = shipped; summer slice only, `natReach=1` forces autumn): the grass, tufts and flower spots
 * reach to REACH m from the water edge (REACH_TALL m for wheat and flowers), not STREAM_MARGIN (0.6 / 0.9 m), so the
 * blades meet the moss strip and lean over it. The clumps were placed before the stream (no rng change): they only stop
 * being hidden. The rim chute lip and the moss mask keep STREAM_MARGIN.
 */
const q = (k: string) => (typeof location !== 'undefined' ? new URLSearchParams(location.search).get(k) : null);
const num = (k: string, d: number) => {
  const v = q(k);
  return v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d;
};
const AUTUMN = SLICE.season === 'autumn';

export const NAT_BAND_ON = SLICE.on && q('natBand') !== '0';
/** The band-ground recolour (summer, or natBand=1 in autumn). */
export const NAT_BAND_GROUND = NAT_BAND_ON && (!AUTUMN || q('natBand') === '1');
export const NAT_REACH_ON = SLICE.on && q('natReach') !== '0' && (!AUTUMN || q('natReach') === '1');

// dev sweep by URL (load-time vertex colour): natBandWarm, natBandMot, natBandE0, natBandE1, natBandE2, natBandC0, natBandC1
const BAND_WARM = num('natBandWarm', 0.5);
const BAND_MOT = num('natBandMot', 0.22);
const EDGE = [num('natBandE0', 0.8), num('natBandE1', 2.5), num('natBandE2', 3.5)];
const EDGE_AUT = 3.0;
const C0 = hexToLinear(num('natBandC0', AUTUMN ? 0x7d6e3a : 0x5a7430));
const C1 = hexToLinear(num('natBandC1', 0x6e7f38));
const REACH = 0.15;
const REACH_TALL = 0.3;

const nBand = createSimplexNoise3D(9301);

/** Grass / tuft margin from the water edge (m). Off: the shipped STREAM_MARGIN (+ 0.3 for tall kinds). */
export function natReachMargin(tall: boolean): number {
  return NAT_REACH_ON ? (tall ? REACH_TALL : REACH) : tall ? STREAM_MARGIN + 0.3 : STREAM_MARGIN;
}
/** Margin for the flower spots (footsteps, drift petals): the shipped default STREAM_MARGIN when off. */
export function natReachFlowerMargin(): number {
  return NAT_REACH_ON ? REACH_TALL : STREAM_MARGIN;
}
/** Margin for the tree-foot tufts: the shipped default STREAM_MARGIN when off. */
export function natReachTuftMargin(): number {
  return NAT_REACH_ON ? REACH : STREAM_MARGIN;
}

/** Band-ground mix factor (0..1 of the shipped band amount) at (x, z). 1 when natBand's ground part is off. */
export function natBandGroundK(x: number, z: number): number {
  if (!NAT_BAND_GROUND) return 1;
  const m = nBand(x * 0.07, 2.3, z * 0.07) * 0.65 + nBand(x * 0.19, 7.1, z * 0.19) * 0.35;
  return Math.min(1, Math.max(0, BAND_WARM + BAND_MOT * m));
}

// Water-edge distance without the stream seam's fast-reject reach (that one stops ~1.6 m past the widest water)
let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity, maxHw = 0;
for (const p of STREAM_COURSE) {
  minX = Math.min(minX, p.x);
  maxX = Math.max(maxX, p.x);
  minZ = Math.min(minZ, p.z);
  maxZ = Math.max(maxZ, p.z);
  maxHw = Math.max(maxHw, p.w * 0.5);
}
const FAR = maxHw + Math.max(EDGE[2], EDGE_AUT) + 0.5;
function edgeDist(x: number, z: number): number {
  if (x < minX - FAR || x > maxX + FAR || z < minZ - FAR || z > maxZ + FAR) return 99;
  let best = Infinity, hw = 0;
  for (let i = 0; i < STREAM_COURSE.length - 1; i++) {
    const a = STREAM_COURSE[i], b = STREAM_COURSE[i + 1];
    const dx = b.x - a.x, dz = b.z - a.z;
    const l2 = dx * dx + dz * dz || 1e-9;
    let t = ((x - a.x) * dx + (z - a.z) * dz) / l2;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const px = a.x + dx * t - x, pz = a.z + dz * t - z;
    const d2 = px * px + pz * pz;
    if (d2 < best) {
      best = d2;
      hw = (a.w + (b.w - a.w) * t) * 0.5;
    }
  }
  return Math.sqrt(best) - hw;
}

const tmp = [0, 0, 0];
/**
 * Stream-side soil (MeadowTerrain groundColour, before the bed tint; `keep` 0 on the path). Returns true when natBand is
 * on (then the shipped dark bank tint must be skipped).
 */
export function natBandEdge(x: number, z: number, out: number[], keep = 1): boolean {
  if (!NAT_BAND_ON) return false;
  const e = edgeDist(x, z);
  const reach = AUTUMN ? EDGE_AUT : EDGE[2];
  if (e >= reach) return true;
  const mot = 1 + 0.12 * nBand(x * 0.45, 5.9, z * 0.45);
  let k: number;
  if (AUTUMN) {
    for (let i = 0; i < 3; i++) tmp[i] = C0[i] * mot;
    k = 1 - smoothstep(EDGE[0], EDGE_AUT, e);
  } else {
    const g = smoothstep(EDGE[0], EDGE[1], e);
    for (let i = 0; i < 3; i++) tmp[i] = (C0[i] + (C1[i] - C0[i]) * g) * mot;
    k = 1 - smoothstep(EDGE[1], EDGE[2], e);
  }
  k *= keep;
  for (let i = 0; i < 3; i++) out[i] += (tmp[i] - out[i]) * k;
  return true;
}
