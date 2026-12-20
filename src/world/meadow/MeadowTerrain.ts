import { Container3D, Geometry3D, Mesh3D } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { createSimplexNoise3D, hexToLinear } from '../../geometry/kit/index.ts';
import { inkMaskBit, registerInkMaskMaterial } from '../../look/inkMask';
import { makeToon } from '../../look/materials';
import { PALETTE } from '../../look/palette';
import { enableZPrepass } from '../../engine/depthPrepass';
import { smoothstep } from '../../engine/mathUtils';
import {
  MEADOW_SIZE,
  PORTAL_POS,
  sampleCliffDrop,
  pathCenterX,
  sampleMeadowHeight,
  samplePathFactor,
} from '../Heightfield';
import {
  GREEN,
  bluebellMask,
  clearingMask,
  meadowGreen,
  pathDistance,
  plazaArchDistance,
  plazaTrail,
  plazaTurfZone,
  plazaWear,
  windmillMoss,
} from './foliage/meadowPatches';
import { STONE_CORE, STONE_EDGE, buildPathStones, pathJointInfo } from './foliage/pathStones';
import { applyFarFields } from './foliage/farFields';
import { buildBoulders, placedBoulders } from './foliage/boulders';
import { buildCliffLip } from './foliage/cliffLip';
import type { BoulderSite } from './foliage/sites';
import { terrainLawnBit } from './foliage/terrainLawnBit';
import { sim2aTerrainBits, sim2aTerrainSetup } from './foliage/sim2aMeadow';
import { applyCrystalGlow } from './foliage/crystalGlow';
import { buildIslandHull, buildIslandHullAsync, updateIslandHull } from './foliage/islandHull';
import { buildSpringWater } from './foliage/springBasin';
import { onRimArc, warpRimBand } from './foliage/islandRim';
import { buildRimCurtains } from './foliage/rimCurtains';
import { STREAM_BANK, STREAM_MARGIN, cragDist, isRimTree, overlookPathDist, streamEdgeDist, streamNearest } from './foliage/seamsW5';
import { TREE_SITES } from './layout';
// wave 7 slice (pbr-7b): ground tint under the dry grass + warm path earth; empty / no-op when `?slice=1` is off
import { SLICE } from '../../look/pbr/sliceFlag';
import { sliceGroundBits, sliceGroundPath, writeSliceGround } from '../../look/pbr/sliceGround';
// wave 8 slice (nature-8): height-blended moss / damp soil on the slice ground; empty / no-op unless natGround is on
import { NAT_GROUND_ON, natGroundBits, natGroundSetup } from '../../look/pbr/natGround';
// wave 9 (nature-9): mid-range lawn hue drift + turf stipple on the slice ground (summer); empty unless natField is on
import { natFieldBits, natFieldTerrainSetup } from '../../look/pbr/natField';
import { buildNatMossMask } from './foliage/natMossMask';
// wave 9 (nature-9): stream-side soil meets water-9's bank moss (natBand; no-op when off)
import { natBandEdge } from './foliage/natBand';

export interface MeadowTerrain {
  terrain: Mesh3D;
  terrainMaterial: ToonMaterial;
  attachIslandHull(targetParent?: Container3D): void;
  attachIslandHullAsync?(targetParent?: Container3D): Promise<void>;
  update(time: number, dt: number): void;
}

/**
 * Rolling 120x120 m heightfield terrain (owner: meadow). Vertex colours come from the SAME painted patch
 * field as the grass (foliage/meadowPatches.ts) so the far field reads as one lawn; root-dark under the
 * grass, carved dark mossy mortar under the flagstones, sandy earth only at the plaza ends.
 * The portal plaza gets a fine overlay mesh (same material, one draw): the 0.625 m terrain grid cannot draw
 * the ragged edge of the worn earth. Cloud shadows come from the material factory (look clock), not from here.
 */

const N = 192;
const cEarthLight = hexToLinear(PALETTE.pathLight);
const cEarth = hexToLinear(PALETTE.earth);
const cCliff = hexToLinear(PALETTE.cliffRock);
const cMortar = [
  GREEN.earth[0] * 0.42 * 0.55 + GREEN.deep[0] * 0.45,
  GREEN.earth[1] * 0.42 * 0.55 + GREEN.deep[1] * 0.45,
  GREEN.earth[2] * 0.42 * 0.55 + GREEN.deep[2] * 0.45,
];
/**
 * Mortar variety (nature, wave 3 M2, creative item 12): the flat olive under the flagstones read as mud with stickers
 * on it. Now a darker mottle of umber earth and damp moss, darkest in the joints of the core run.
 */
const cMortarUmber = [0, 1, 2].map((i) => GREEN.earth[i] * 0.2 + GREEN.deep[i] * 0.17);
const cMortarMoss = [0, 1, 2].map((i) => (GREEN.moss[i] * 0.45 + GREEN.deep[i] * 0.55) * 0.52);
const cMortarMix = [0, 0, 0];
const cShadowAO = hexToLinear(PALETTE.grassDeep);
/** Bluebell haze: the carpet still reads as a blue-violet wash where the flowers thin out with distance. */
const cBellHaze = (() => {
  const b = hexToLinear(PALETTE.clothBlue);
  const m = hexToLinear(PALETTE.crystalMagenta);
  return [b[0] * 0.78 + m[0] * 0.22, b[1] * 0.78 + m[1] * 0.22, b[2] * 0.78 + m[2] * 0.22].map((v) => v * 0.85);
})();
/** Moss on the ground at the foot of the windmill ruin wall: olive, a little lighter than the lawn floor. */
const cRuinMoss = [0, 1, 2].map((i) => (GREEN.moss[i] * 0.55 + GREEN.mid[i] * 0.3 + GREEN.deep[i] * 0.15) * 0.82);
const nMottle = createSimplexNoise3D(4211);
const g = [0, 0, 0];

function blend(out: number[], c: readonly number[], t: number, k = 1): void {
  out[0] = out[0] * (1 - t) + c[0] * k * t;
  out[1] = out[1] * (1 - t) + c[1] * k * t;
  out[2] = out[2] * (1 - t) + c[2] * k * t;
}

/** (wave 5) The windswept rim trees are exposed: no bluebell haze under them. */
const WOOD_TREE_SITES = TREE_SITES.filter((t) => !isRimTree(t));
/** (wave 5) Dark mossy soil and scree seating each rim crag and spur tor in the turf. */
const cCragFoot = [0, 1, 2].map((i) => (GREEN.moss[i] * 0.4 + GREEN.earth[i] * 0.25 + GREEN.deep[i] * 0.35) * 0.5);
/** (wave 5) Stream bed under the water (deep teal-umber) and the damp bank strip outside it (dark olive). */
const cStreamBed = hexToLinear(0x1f4c4a);
const cStreamBank = [0, 1, 2].map((i) => GREEN.deep[i] * 0.4 + GREEN.earth[i] * 0.12);

const cTrail = [0, 0, 0];
let boulders: BoulderSite[] | null = null;
let boulderPack: Float64Array | null = null;
const TER_HALF = 80;
const TER_CELL = 2;
const TER_N = 80;
const TER_BITS = new Uint8Array(TER_N * TER_N);

function stampTerrainBit(cx: number, cz: number, r: number, bit: number): void {
  const pad = r + 1e-6;
  const x0 = Math.max(0, Math.floor((cx - pad + TER_HALF) / TER_CELL));
  const x1 = Math.min(TER_N - 1, Math.floor((cx + pad + TER_HALF) / TER_CELL));
  const z0 = Math.max(0, Math.floor((cz - pad + TER_HALF) / TER_CELL));
  const z1 = Math.min(TER_N - 1, Math.floor((cz + pad + TER_HALF) / TER_CELL));
  for (let iz = z0; iz <= z1; iz++) {
    const row = iz * TER_N;
    for (let ix = x0; ix <= x1; ix++) TER_BITS[row + ix] |= bit;
  }
}

for (const t of WOOD_TREE_SITES) stampTerrainBit(t.x, t.z, 5.0 * t.scale, 0x02);

function ensureBoulderMask(): Float64Array {
  if (boulderPack) return boulderPack;
  boulders ??= placedBoulders();
  const pack = new Float64Array(boulders.length * 5);
  for (let i = 0; i < boulders.length; i++) {
    const bo = boulders[i];
    const r17 = bo.r * 1.7;
    pack[i * 5] = bo.x;
    pack[i * 5 + 1] = bo.z;
    pack[i * 5 + 2] = bo.r * 0.85;
    pack[i * 5 + 3] = r17;
    pack[i * 5 + 4] = r17 * r17;
    stampTerrainBit(bo.x, bo.z, r17, 0x01);
  }
  boulderPack = pack;
  return pack;
}

function terrainBitAt(x: number, z: number): number {
  const ix = Math.floor((x + TER_HALF) / TER_CELL);
  const iz = Math.floor((z + TER_HALF) / TER_CELL);
  if (ix < 0 || ix >= TER_N || iz < 0 || iz >= TER_N) return 0;
  return TER_BITS[iz * TER_N + ix];
}

/** Painted ground colour at (x, z), linear rgb (terrain vertices and the plaza overlay use the same function). */
function groundColour(x: number, z: number, out: number[]): number[] {
  const pack = ensureBoulderMask();
  const tb = terrainBitAt(x, z);
  // painted lawn: grass patch colour, root-darkened (the grass itself carries the bright tips)
  meadowGreen(x, z, g);
  out[0] = (g[0] * 0.6 + GREEN.deep[0] * 0.4) * 0.74;
  out[1] = (g[1] * 0.6 + GREEN.deep[1] * 0.4) * 0.74;
  out[2] = (g[2] * 0.6 + GREEN.deep[2] * 0.4) * 0.74;
  // (wave 4 M2) far-field colour fields on the ground: wheat band, poppy drifts, darker SE hollow (farFields.ts)
  applyFarFields(x, z, out, true);

  // plaza short turf: the blades are short, so the ground itself reads as the mown turf (lighter, warmer)
  const turf = plazaTurfZone(x, z);
  if (turf > 0) {
    out[0] = out[0] * (1 - turf) + (g[0] * 0.84 + GREEN.deep[0] * 0.16) * 0.9 * turf;
    out[1] = out[1] * (1 - turf) + (g[1] * 0.84 + GREEN.deep[1] * 0.16) * 0.9 * turf;
    out[2] = out[2] * (1 - turf) + (g[2] * 0.84 + GREEN.deep[2] * 0.16) * 0.84 * turf;
  }

  // bluebell carpets under the crowns (a soft wash, strongest in the densest drifts); every tree, the late ones too
  if (tb & 0x02) {
    const bells = bluebellMask(x, z, WOOD_TREE_SITES);
    if (bells > 0) blend(out, cBellHaze, bells * 0.2);
  }

  // path: carved mossy mortar under the flagstones, sandy earth where the slabs stop (plaza ends)
  const path = samplePathFactor(x, z);
  if (path > 0) {
    const pd = pathDistance(x, z);
    const stoneRun = smoothstep(-23, -20.5, z) * (1 - smoothstep(36.5, 38.5, z));
    const mortar = (1 - smoothstep(STONE_CORE + 0.2, STONE_EDGE + 0.6, pd)) * stoneRun;
    const sand = path * (1 - stoneRun) * 0.55 * (1 - turf);
    if (mortar > 0) {
      // ~1.5 m patches of umber earth and damp moss over the olive, a fine value grain, darker in the core joints
      const mp = nMottle(x * 0.75, 5.1, z * 0.75) + 0.45 * nMottle(x * 1.9, 6.3, z * 1.9);
      const umber = smoothstep(0.0, -0.5, mp) * 0.85;
      const moss = smoothstep(0.05, 0.5, mp) * 0.9 + 0.35 * smoothstep(STONE_CORE, STONE_EDGE + 0.5, pd);
      const v = (0.84 + 0.22 * nMottle(x * 3.1, 7.7, z * 3.1)) * (0.8 + 0.2 * smoothstep(STONE_CORE - 0.4, STONE_EDGE, pd))
        // (wave 4 M1) darker joints under the near F1 run (F3 sees it in its background), so the pale slabs separate
        * (1 - 0.24 * smoothstep(24, 28, z));
      for (let i = 0; i < 3; i++) {
        const olive = cMortar[i] * 0.82;
        const c = olive + (cMortarUmber[i] - olive) * umber;
        cMortarMix[i] = (c + (cMortarMoss[i] - c) * Math.min(1, moss)) * v;
      }
      blend(out, cMortarMix, mortar);
      sliceGroundPath(out, x, z, mortar);
    }
    blend(out, cEarthLight, sand, 0.9);
  }

  // trodden earth inside the other landmark clearings (soft)
  blend(out, cEarthLight, clearingMask(x, z, -1.2) * 0.3 * (1 - turf));

  // windmill ruin: moss patches at the foot of the broken ring wall
  const ruinMoss = windmillMoss(x, z);
  if (ruinMoss > 0) blend(out, cRuinMoss, ruinMoss * 0.6);

  // plaza worn earth: pale dry soil at the edges, a darker compacted line down the middle, two broken ruts and
  // scuffs; a little green creeps in at the very edge
  const w = plazaWear(x, z);
  const ws = plazaWear(x, z, true);
  if (ws > 0.01 || w > 0.01) {
    const m = nMottle(x * 0.8, 0.3, z * 0.8) * 0.5 + nMottle(x * 2.3, 1.7, z * 2.3) * 0.25;
    const [trail, ruts] = plazaTrail(x, z);
    const scuff = smoothstep(0.3, 0.6, nMottle(x * 4.5, 2.2, z * 4.5)) * 0.1;
    const dry = 1 - smoothstep(0.3, 0.85, ws);
    const k = 0.42 + 0.2 * m + 0.2 * trail;
    const val = 0.8 * (1 + 0.17 * dry) * (1 - 0.2 * trail - 0.16 * ruts - scuff);
    const moss = (1 - smoothstep(0.15, 0.5, ws)) * 0.14;
    const e = [0, 0, 0];
    for (let i = 0; i < 3; i++) {
      const soil = (cEarthLight[i] * (1 - k) + cEarth[i] * k) * val;
      e[i] = soil * (1 - moss) + GREEN.deep[i] * 0.7 * moss;
    }
    const lum = 0.2126 * e[0] + 0.7152 * e[1] + 0.0722 * e[2];
    for (let i = 0; i < 3; i++) e[i] = e[i] * 0.85 + lum * 0.15;
    // the turf right at the edge is a little darker (painted shade line around the trodden patch)
    const rim = smoothstep(0.0, 0.25, ws) * (1 - smoothstep(0.2, 0.6, w)) * 0.25;
    blend(out, cShadowAO, rim, 0.75);
    blend(out, e, smoothstep(0.3, 0.7, w));
    // (wave 4 M2) F4 framing: the dirt fan darkens toward the F4 eye and at its sides (darker, a little warmer earth),
    // so the lit threshold under the arch holds the eye
    const fan = smoothstep(0.3, 0.7, w);
    const vig = Math.min(0.5, 0.45 * smoothstep(-22.4, -19.6, z) + 0.2 * smoothstep(1.2, 3.2, Math.abs(x - PORTAL_POS.x)));
    if (fan * vig > 0) {
      const k = fan * vig;
      out[0] *= 1 - k * 0.92;
      out[1] *= 1 - k;
      out[2] *= 1 - k * 1.12;
    }
  }

  // crystal bounce: a mint wash on the turf round architecture's two crystal clusters (grass mgTint matches)
  applyCrystalGlow(out, x, z, 0.42);

  // cliff rock
  blend(out, cCliff, sampleCliffDrop(x, z));

  // contact shade around the mossy boulders
  if (tb & 0x01) {
    for (let i = 0; i < pack.length; i += 5) {
      const r17 = pack[i + 3];
      const dx = x - pack[i];
      if (dx > r17 || dx < -r17) continue;
      const dz = z - pack[i + 1];
      if (dz > r17 || dz < -r17) continue;
      const d2 = dx * dx + dz * dz;
      if (d2 > pack[i + 4]) continue;
      blend(out, cShadowAO, (1 - smoothstep(pack[i + 2], r17, Math.sqrt(d2))) * 0.32, 0.7);
    }
  }

  // contact shade at the arch base (piers + threshold), not across the whole plaza
  const ao = (1 - smoothstep(0, 1.3, plazaArchDistance(x, z))) * 0.3;
  blend(out, cShadowAO, ao, 0.7);

  // (wave 5) rim crags and spur tors (islandCragData.ts): a dark mossy soil and scree ring where each block comes out
  const cd = cragDist(x, z);
  if (cd < 1.2) blend(out, cCragFoot, (1 - smoothstep(-0.3, 1.2, cd)) * 0.6);
  // (wave 5) stream (seamsW5.ts, agreed with stream): the bed under the water from w/2 - 0.1 m in, a damp bank strip
  // STREAM_BANK m out from the water edge
  // (wave 9, nature-9) natBand: the soil beside the stream meets water-9's bank moss (not on the path); then the
  // shipped dark bank tint is skipped (it showed as a strip between the bank mesh and the lawn)
  const nb = natBandEdge(x, z, out, 1 - path);
  const sh = streamNearest(x, z);
  if (sh) {
    const e = sh.d - sh.hw;
    const bank = nb ? 0 : 1 - smoothstep(STREAM_BANK - 0.2, STREAM_BANK + 0.15, e);
    if (bank > 0) blend(out, cStreamBank, bank * 0.75);
    const bed = 1 - smoothstep(-0.3, -0.05, e);
    if (bed > 0) blend(out, cStreamBed, bed);
  }
  // (wave 5, overlook seam) the trodden footpath from the stone path's end to the A2 pier (overlook's line; earth, no
  // slabs; it fades in past the stone run) and a worn fan where it meets the pier's flagstone apron
  const opd = overlookPathDist(x, z);
  const fdx = x - 9.7, fdz = z - 56.6;
  const fan = 1 - smoothstep(1.1, 3.0, Math.sqrt(fdx * fdx + fdz * fdz));
  if (opd < 1.2 || fan > 0) {
    const m = nMottle(x * 1.1, 4.4, z * 1.1);
    const q = 0.4 + 0.25 * m;
    for (let i = 0; i < 3; i++) cTrail[i] = (cEarthLight[i] * (1 - q) + cEarth[i] * q) * 0.88;
    const fade = smoothstep(36.5, 39.5, z);
    const k = Math.max((1 - smoothstep(0.22 + 0.08 * m, 0.8, opd)) * fade, fan * 0.55);
    // a darker painted shade line in the grass along both edges
    blend(out, cShadowAO, (1 - smoothstep(0.75, 1.2, opd)) * smoothstep(0.45, 0.8, opd) * fade * 0.22, 0.75);
    if (k > 0) blend(out, cTrail, k);
  }
  return out;
}

/** Plaza overlay rectangle (portal-relative z), cell size and the border band where it fades into the terrain. */
const PLAZA_OVERLAY = { x0: -7, x1: 7, z0: -0.9, z1: 8.4, step: 0.125, border: 0.9, lift: 0.014 };


export function buildMeadowTerrain(root: Container3D, opts?: { deferIslandHull?: boolean }): MeadowTerrain {
  const { terrainMaterial, positions, colors } = buildTerrainBaseGrid(root);
  return finishMeadowTerrain(root, terrainMaterial, positions, colors, opts);
}

/** Async variant yielding between the grid heightfield build and surface scatter props. */
export async function buildMeadowTerrainAsync(
  root: Container3D,
  opts?: { deferIslandHull?: boolean },
): Promise<MeadowTerrain> {
  const { terrainMaterial, positions, colors } = buildTerrainBaseGrid(root);
  await new Promise<void>((r) => setTimeout(r, 0));
  return finishMeadowTerrain(root, terrainMaterial, positions, colors, opts);
}

function buildTerrainBaseGrid(root: Container3D): {
  terrainMaterial: ToonMaterial;
  positions: Float32Array;
  colors: Float32Array;
} {
  const vertCount = (N + 1) * (N + 1);
  const positions = new Float32Array(vertCount * 3);
  const normals = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);
  const colors = new Float32Array(vertCount * 4);
  const indices = new Uint32Array(N * N * 6);

  const col = [0, 0, 0];
  const warp: [number, number] = [0, 0];

  for (let iz = 0, v = 0; iz <= N; iz++) {
    const zBase = (iz / N - 0.5) * MEADOW_SIZE;
    for (let ix = 0; ix <= N; ix++, v++) {
      let x = (ix / N - 0.5) * MEADOW_SIZE;
      let z = zBase;
      // wave 3 M2: the S/E outer band (past the +-56 m player clamp) stretches out onto the irregular island rim
      if (warpRimBand(x, z, warp)) {
        x = warp[0];
        z = warp[1];
      }
      const y = sampleMeadowHeight(x, z);
      const v3 = v * 3;
      positions[v3] = x;
      positions[v3 + 1] = y;
      positions[v3 + 2] = z;
      uvs[v * 2] = ix / N;
      uvs[v * 2 + 1] = iz / N;
      groundColour(x, z, col);
      const v4 = v * 4;
      colors[v4] = col[0];
      colors[v4 + 1] = col[1];
      colors[v4 + 2] = col[2];
      colors[v4 + 3] = 1;
    }
  }

  // Compute grid-based central-difference vertex normals directly from positions (1 height sample per vertex).
  const stride = N + 1;
  for (let iz = 0, v = 0; iz <= N; iz++) {
    const z0 = iz > 0 ? iz - 1 : 0;
    const z1 = iz < N ? iz + 1 : N;
    for (let ix = 0; ix <= N; ix++, v++) {
      const x0 = ix > 0 ? ix - 1 : 0;
      const x1 = ix < N ? ix + 1 : N;
      const iL = (iz * stride + x0) * 3;
      const iR = (iz * stride + x1) * 3;
      const iD = (z0 * stride + ix) * 3;
      const iU = (z1 * stride + ix) * 3;
      const txx = positions[iR] - positions[iL];
      const txy = positions[iR + 1] - positions[iL + 1];
      const txz = positions[iR + 2] - positions[iL + 2];
      const tzx = positions[iU] - positions[iD];
      const tzy = positions[iU + 1] - positions[iD + 1];
      const tzz = positions[iU + 2] - positions[iD + 2];
      let nx = tzy * txz - tzz * txy;
      let ny = tzz * txx - tzx * txz;
      let nz = tzx * txy - tzy * txx;
      if (ny < 0) { nx = -nx; ny = -ny; nz = -nz; }
      const nl = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
      const v3 = v * 3;
      normals[v3] = nx / nl;
      normals[v3 + 1] = ny / nl;
      normals[v3 + 2] = nz / nl;
    }
  }

  for (let iz = 0, i = 0; iz < N; iz++) {
    for (let ix = 0; ix < N; ix++) {
      const a = iz * (N + 1) + ix;
      const c = a + N + 1;
      indices[i++] = a;
      indices[i++] = c;
      indices[i++] = a + 1;
      indices[i++] = a + 1;
      indices[i++] = c;
      indices[i++] = c + 1;
    }
  }

  // cloud shadows as strong as the grass (meadowGrassBit material), so they roll over lawn and blades alike
  const terrainMaterial = makeToon('terrain', {
    vertexColors: true,
    // sim2-a: rolling wind bands on the lawn ground (default ON; `?sim2aWave=0` or `?sim2a=0` disables)
    extraBits: [terrainLawnBit, inkMaskBit, ...sliceGroundBits(), ...natGroundBits(), ...natFieldBits(), ...sim2aTerrainBits()],
    cloudShadows: 0.6,
    label: 'meadow-terrain',
  });
  sim2aTerrainSetup(terrainMaterial as never);
  if (SLICE.on) writeSliceGround(terrainMaterial as never);
  if (NAT_GROUND_ON) natGroundSetup(terrainMaterial as never, buildNatMossMask(), MEADOW_SIZE);
  natFieldTerrainSetup(terrainMaterial as never);
  terrainMaterial.data.mtLift = [8, 40, 0.45, 0];
  const paper = hexToLinear(PALETTE.paperMeadow);
  terrainMaterial.data.mtInk = [paper[0], paper[1], paper[2], 0.8];
  registerInkMaskMaterial(terrainMaterial);
  enableZPrepass(terrainMaterial);

  const lip = buildRimLip(positions, colors);
  const terrain = new Mesh3D({
    geometry: new Geometry3D({
      positions: concatF32(positions, lip.positions),
      normals: concatF32(normals, lip.normals),
      uvs: concatF32(uvs, lip.uvs),
      colors: concatF32(colors, lip.colors),
      indices: concatU32(indices, lip.indices),
    }),
    material: terrainMaterial,
    castShadow: false,
    receiveShadow: true,
    label: 'meadow-terrain',
  });
  root.addChild(terrain);

  return { terrainMaterial, positions, colors };
}

function finishMeadowTerrain(
  root: Container3D,
  terrainMaterial: ToonMaterial,
  positions: Float32Array,
  colors: Float32Array,
  opts?: { deferIslandHull?: boolean },
): MeadowTerrain {
  const terrain = root.children.find((c) => c.label === 'meadow-terrain') as Mesh3D;
  // the stones are built first (the overlay reads which cells got a slab) but stay after the overlay in the tree
  const stones = buildPathStones(root);
  root.addChildAt(buildPlazaOverlay(positions, colors, terrainMaterial), root.getChildIndex(stones));
  buildBoulders(root);
  buildSpringWater(root);
  buildCliffLip(root);
  let islandHullAttached = !opts?.deferIslandHull;
  if (islandHullAttached) buildIslandHull(root);
  const attachIslandHull = (targetParent?: Container3D): void => {
    if (islandHullAttached) return;
    islandHullAttached = true;
    buildIslandHull(targetParent ?? root);
  };
  const attachIslandHullAsync = async (targetParent?: Container3D): Promise<void> => {
    if (islandHullAttached) return;
    islandHullAttached = true;
    await buildIslandHullAsync(targetParent ?? root);
  };
  // wave 5: vine and root curtains under the S/E lip (+1 opaque draw; sway with WIND)
  const curtains = buildRimCurtains(root);

  return {
    terrain,
    terrainMaterial,
    attachIslandHull,
    attachIslandHullAsync,
    update() {
      // Cloud-shadow drift is written by the look clock (makeToon registers the material).
      curtains?.update();
      if (islandHullAttached) updateIslandHull();
    },
  };
}

function concatF32(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function concatU32(a: Uint32Array, b: Uint32Array): Uint32Array {
  const out = new Uint32Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/** Rolled turf lip rows below the rim: (outward push, drop below the rim, normal out, normal up). */
const LIP_ROWS: readonly (readonly [number, number, number, number])[] = [
  [0.16, 0.2, 0.75, 0.65],
  [0.1, 0.62, 1.0, 0.1],
  [-0.25, 0.95, 0.6, -0.8],
];
const cLipSoil = hexToLinear(PALETTE.earth).map((v) => v * 0.34);

/**
 * Rolled turf lip along the S/E island rim (wave 3 M2): three rows appended AFTER the 193 x 193 grid (so the grid
 * vertex order that `terrainField()` indexes stays the same): a darker rounded shoulder, a dark turf-and-root curtain,
 * and a soil row tucked back under, where the rock hull's soil band takes over. Same mesh and material (0 draws).
 * Boundary walk = the hull's columns: the south row west -> east, then the east column south -> north.
 */
function buildRimLip(tPos: Float32Array, tCol: Float32Array): {
  positions: Float32Array; normals: Float32Array; uvs: Float32Array; colors: Float32Array; indices: Uint32Array;
} {
  const W = N + 1;
  const ring: number[] = [];
  for (let ix = 0; ix <= N; ix++) ring.push(N * W + ix);
  for (let iz = N - 1; iz >= 0; iz--) ring.push(iz * W + N);
  // only where the rim is on the generated arc (the W/N ends drop under the cloud sea)
  const keep = ring.map((g) => onRimArc(Math.atan2(tPos[g * 3 + 2], tPos[g * 3])));
  const K = ring.length;
  const R = LIP_ROWS.length;
  const base = W * W;
  const positions = new Float32Array(K * R * 3);
  const normals = new Float32Array(K * R * 3);
  const uvs = new Float32Array(K * R * 2);
  const colors = new Float32Array(K * R * 4);
  const out: number[] = [];
  const dark = [GREEN.deep[0] * 0.5, GREEN.deep[1] * 0.5, GREEN.deep[2] * 0.5];
  for (let k = 0; k < K; k++) {
    const g = ring[k];
    const p0 = ring[Math.max(0, k - 3)];
    const p1 = ring[Math.min(K - 1, k + 3)];
    const tx = tPos[p1 * 3] - tPos[p0 * 3];
    const tz = tPos[p1 * 3 + 2] - tPos[p0 * 3 + 2];
    const tl = Math.hypot(tx, tz) || 1;
    const nx = -tz / tl;
    const nz = tx / tl;
    out.push(nx, nz);
    const x = tPos[g * 3], y = tPos[g * 3 + 1], z = tPos[g * 3 + 2];
    // (wave 5) the roll is no longer one even bead: it swells and thins along the rim (8-20 m waves); it tucks back
    // under the rim where a crag breaks through (the rock is the edge there) and at the stream chute (a worn, wet lip)
    const thick = 0.62 + 0.38 * nMottle(x * 0.11, 9.3, z * 0.11) + 0.22 * nMottle(x * 0.31, 3.7, z * 0.31);
    const crag = smoothstep(0.2, 1.6, cragDist(x, z));
    const se = streamEdgeDist(x, z);
    const chute = smoothstep(STREAM_MARGIN - 0.3, STREAM_MARGIN + 1.2, se);
    const lk = Math.min(crag, chute);
    const wet = 1 - smoothstep(STREAM_MARGIN, STREAM_MARGIN + 1.5, se);
    for (let r = 0; r < R; r++) {
      const [push0, drop0, no, nu] = LIP_ROWS[r];
      const push = (r < 2 ? push0 * Math.max(0.35, thick) : push0) * lk - 0.3 * (1 - lk);
      const drop = drop0 * (0.75 + 0.35 * thick) * (0.45 + 0.55 * lk);
      const v = k * R + r;
      positions[v * 3] = x + nx * push;
      positions[v * 3 + 1] = y - drop;
      positions[v * 3 + 2] = z + nz * push;
      const nl = Math.hypot(no, nu);
      normals[v * 3] = (nx * no) / nl;
      normals[v * 3 + 1] = nu / nl;
      normals[v * 3 + 2] = (nz * no) / nl;
      uvs[v * 2] = 0;
      uvs[v * 2 + 1] = 0;
      for (let c = 0; c < 3; c++) {
        const lawn = tCol[g * 4 + c];
        const lip =
          r === 0 ? lawn * 0.6 + dark[c] * 0.4 : r === 1 ? dark[c] * 0.55 + cLipSoil[c] * 0.45 : cLipSoil[c] * 0.8;
        colors[v * 4 + c] = lip + (cStreamBed[c] * 0.8 - lip) * wet * 0.7;
      }
      colors[v * 4 + 3] = 1;
    }
  }
  const idx: number[] = [];
  const pos = (i: number, c: number): number => (i < base ? tPos[i * 3 + c] : positions[(i - base) * 3 + c]);
  const tri = (a: number, b: number, c: number, ox: number, oz: number): void => {
    // wind so the face points outward (front = counter-clockwise, as the terrain grid)
    const e1x = pos(b, 0) - pos(a, 0), e1y = pos(b, 1) - pos(a, 1), e1z = pos(b, 2) - pos(a, 2);
    const e2x = pos(c, 0) - pos(a, 0), e2y = pos(c, 1) - pos(a, 1), e2z = pos(c, 2) - pos(a, 2);
    const cx = e1y * e2z - e1z * e2y;
    const cy = e1z * e2x - e1x * e2z;
    const cz = e1x * e2y - e1y * e2x;
    if (cx * ox + cz * oz + cy * 0.05 >= 0) idx.push(a, b, c);
    else idx.push(a, c, b);
  };
  for (let k = 0; k < K - 1; k++) {
    if (!keep[k] || !keep[k + 1]) continue;
    const ox = out[k * 2] + out[k * 2 + 2];
    const oz = out[k * 2 + 1] + out[k * 2 + 3];
    let a0 = ring[k];
    let a1 = ring[k + 1];
    for (let r = 0; r < R; r++) {
      const b0 = base + k * R + r;
      const b1 = base + (k + 1) * R + r;
      tri(a0, b0, a1, ox, oz);
      tri(a1, b0, b1, ox, oz);
      a0 = b0;
      a1 = b1;
    }
  }
  return { positions, normals, uvs, colors, indices: new Uint32Array(idx) };
}

/**
 * Value of a per-vertex terrain field (stride, component) at (x, z), interpolated over the SAME triangles the
 * terrain draws (cells split a / c / a+1 and a+1 / c / c+1), so the overlay sits exactly on the drawn surface.
 */
function terrainField(arr: Float32Array, stride: number, comp: number, x: number, z: number): number {
  const fx = Math.min(N - 1e-4, Math.max(0, (x / MEADOW_SIZE + 0.5) * N));
  const fz = Math.min(N - 1e-4, Math.max(0, (z / MEADOW_SIZE + 0.5) * N));
  const ix = Math.floor(fx);
  const iz = Math.floor(fz);
  const u = fx - ix;
  const w = fz - iz;
  const a = iz * (N + 1) + ix;
  const c = a + N + 1;
  const A = arr[a * stride + comp];
  const B = arr[(a + 1) * stride + comp];
  const C = arr[c * stride + comp];
  const D = arr[(c + 1) * stride + comp];
  return u + w <= 1 ? A + (B - A) * u + (C - A) * w : D + (C - D) * (1 - u) + (B - D) * (1 - w);
}

/**
 * Fine ground overlay over the portal plaza (0.125 m cells): draws the worn earth's ragged edge, the turf shade
 * line and the arch contact shade sharply. It lies 1.4 cm over the drawn terrain and fades into the terrain's own
 * interpolated colour at its border, so no seam shows. No cells under architecture's arch footprint.
 */
function fillGridNormals(pos: Float32Array, nor: Float32Array, nx: number, nz: number): void {
  const stride = nx + 1;
  for (let iz = 0, v = 0; iz <= nz; iz++) {
    const z0 = iz > 0 ? iz - 1 : 0;
    const z1 = iz < nz ? iz + 1 : nz;
    for (let ix = 0; ix <= nx; ix++, v++) {
      const x0 = ix > 0 ? ix - 1 : 0;
      const x1 = ix < nx ? ix + 1 : nx;
      const iL = (iz * stride + x0) * 3;
      const iR = (iz * stride + x1) * 3;
      const iD = (z0 * stride + ix) * 3;
      const iU = (z1 * stride + ix) * 3;
      const txx = pos[iR] - pos[iL];
      const txy = pos[iR + 1] - pos[iL + 1];
      const txz = pos[iR + 2] - pos[iL + 2];
      const tzx = pos[iU] - pos[iD];
      const tzy = pos[iU + 1] - pos[iD + 1];
      const tzz = pos[iU + 2] - pos[iD + 2];
      let gnx = tzy * txz - tzz * txy;
      let gny = tzz * txx - tzx * txz;
      let gnz = tzx * txy - tzy * txx;
      if (gny < 0) { gnx = -gnx; gny = -gny; gnz = -gnz; }
      const nl = Math.sqrt(gnx * gnx + gny * gny + gnz * gnz) || 1;
      const v3 = v * 3;
      nor[v3] = gnx / nl;
      nor[v3 + 1] = gny / nl;
      nor[v3 + 2] = gnz / nl;
    }
  }
}

function buildPlazaOverlay(tPos: Float32Array, tCol: Float32Array, material: ToonMaterial): Mesh3D {
  const O = PLAZA_OVERLAY;
  const nx = Math.round((O.x1 - O.x0) / O.step);
  const nz = Math.round((O.z1 - O.z0) / O.step);
  const cnt = (nx + 1) * (nz + 1);
  const positions = new Float32Array(cnt * 3);
  const normals = new Float32Array(cnt * 3);
  const uvs = new Float32Array(cnt * 2);
  const colors = new Float32Array(cnt * 4);
  const inArch = new Uint8Array(cnt);
  const col = [0, 0, 0];
  for (let iz = 0, v = 0; iz <= nz; iz++) {
    for (let ix = 0; ix <= nx; ix++, v++) {
      const lx = O.x0 + ix * O.step;
      const lz = O.z0 + iz * O.step;
      const x = PORTAL_POS.x + lx;
      const z = PORTAL_POS.z + lz;
      positions[v * 3] = x;
      positions[v * 3 + 1] = Math.max(terrainField(tPos, 3, 1, x, z), sampleMeadowHeight(x, z)) + O.lift;
      positions[v * 3 + 2] = z;
      uvs[v * 2] = x / MEADOW_SIZE + 0.5;
      uvs[v * 2 + 1] = z / MEADOW_SIZE + 0.5;
      groundColour(x, z, col);
      const edge = Math.min(lx - O.x0, O.x1 - lx, lz - O.z0, O.z1 - lz);
      const sharp = smoothstep(0, O.border, edge);
      for (let k = 0; k < 3; k++) {
        const t = terrainField(tCol, 4, k, x, z);
        colors[v * 4 + k] = t + (col[k] - t) * sharp;
      }
      colors[v * 4 + 3] = 1;
      inArch[v] = lx > -2.9 && lx < 2.9 && lz > -0.8 && lz < 1.6 ? 1 : 0;
    }
  }
  fillGridNormals(positions, normals, nx, nz);
  const idx: number[] = [];
  for (let iz = 0; iz < nz; iz++) {
    for (let ix = 0; ix < nx; ix++) {
      const a = iz * (nx + 1) + ix;
      const c = a + nx + 1;
      if (inArch[a] && inArch[a + 1] && inArch[c] && inArch[c + 1]) continue;
      idx.push(a, c, a + 1, a + 1, c, c + 1);
    }
  }
  const P = { z0: 16, z1: 37.5, half: 2.6, step: 0.15, border: 0.7, lift: 0.008 };
  const pnx = Math.round((2 * P.half) / P.step);
  const pnz = Math.round((P.z1 - P.z0) / P.step);
  const pc = (pnx + 1) * (pnz + 1);
  const pPos = new Float32Array(pc * 3), pNrm = new Float32Array(pc * 3), pUv = new Float32Array(pc * 2), pCol = new Float32Array(pc * 4);
  for (let iz = 0, v = 0; iz <= pnz; iz++) {
    const z = P.z0 + iz * P.step;
    const cx = pathCenterX(z);
    for (let ix = 0; ix <= pnx; ix++, v++) {
      const lx = -P.half + ix * P.step;
      const x = cx + lx;
      const pd = Math.abs(lx);
      const ji = pathJointInfo(x, z);
      const jr = ji.joint;
      const sink = smoothstep(0.55, 0.85, ji.interior);
      const tf = terrainField(tPos, 3, 1, x, z), sh = sampleMeadowHeight(x, z);
      const hi = Math.max(tf, sh) + P.lift, lo = Math.min(tf, sh) - 0.06;
      pPos[v * 3] = x;
      pPos[v * 3 + 1] = hi + (lo - hi) * sink;
      pPos[v * 3 + 2] = z;
      pUv[v * 2] = x / MEADOW_SIZE + 0.5;
      pUv[v * 2 + 1] = z / MEADOW_SIZE + 0.5;
      groundColour(x, z, col);
      const joint = jr * (1 - smoothstep(STONE_CORE + 0.2, STONE_EDGE + 0.4, pd)) * smoothstep(24, 27, z);
      const edge = Math.min(P.half - pd, z - P.z0, P.z1 - z);
      const sharp = smoothstep(0, P.border, edge);
      for (let k = 0; k < 3; k++) {
        const t = terrainField(tCol, 4, k, x, z);
        pCol[v * 4 + k] = t + (col[k] * (1 - 0.45 * joint) - t) * sharp * (1 - sink);
      }
      pCol[v * 4 + 3] = 1;
    }
  }
  fillGridNormals(pPos, pNrm, pnx, pnz);
  const base = cnt;
  for (let iz = 0; iz < pnz; iz++) {
    for (let ix = 0; ix < pnx; ix++) {
      const a = base + iz * (pnx + 1) + ix;
      const c = a + pnx + 1;
      idx.push(a, c, a + 1, a + 1, c, c + 1);
    }
  }
  return new Mesh3D({
    geometry: new Geometry3D({
      positions: concatF32(positions, pPos),
      normals: concatF32(normals, pNrm),
      uvs: concatF32(uvs, pUv),
      colors: concatF32(colors, pCol),
      indices: new Uint32Array(idx),
    }),
    material,
    castShadow: false,
    receiveShadow: true,
    label: 'meadow-plaza-ground',
  });
}
