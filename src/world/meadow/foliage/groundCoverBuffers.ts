import { makeRng } from '../../../geometry/kit/noise.ts';
import { poissonDisk2D } from '../../../geometry/kit/scatter.ts';
import { sampleCliffDrop, sampleMeadowHeight } from '../../heightfieldMath';
import { SPRING_SITE } from '../layout';
import { applyCrystalGlow } from './crystalGlow';
import { CLIFF_LIP_CAPS, CLIFF_LIP_CROWNS, CLIFF_LIP_DRAPES } from './cliffLipData';
import { edgeDressable, edgeLip, rimRockSites, underRimRock } from './edgeLip';
import { POPPY_DRIFTS, applyFarFields, poppyDab, poppyField, wheatBand } from './farFields';
import { RIM_TH0, RIM_TH1, insideIsland, rimRadius } from './islandRim';
import { ISLAND_SPUR_TOPS } from './islandSpurTopData';
import { CAMP_SITE_W3 as CAMP_SITE, SWORD_RUIN_SITE_W3 as SWORD_RUIN_SITE, WINDMILL_SITE_W3 as WINDMILL_SITE } from './layoutW3';
import {
  COVER_TREES_W3,
  bluebellMask,
  cloverMask,
  driftMask,
  fernMask,
  flowerMask,
  flowerSpecies,
  groundCoverMask,
  inLateClearing,
  laceMask,
  lateTreeSites,
  meadowGreen,
  obstacleMask,
  patchValue,
  pathDistance,
  plazaBlocked,
  plazaTurfZone,
  plazaWear,
  underLipCap,
  windmillDistance,
  windmillRing,
} from './meadowPatches';
import { NAT_REACH_ON, natReachFlowerMargin, natReachMargin, natReachTuftMargin } from './natBand';
import { STREAM_MARGIN, inCrag, inOverlookBase, inStream, isRimTree, onWall, overlookPathDist } from './seamsW5';
import { BOULDER_SITES } from './sites';

/**
 * Pure-math meadow ground-cover scatter and spatial cell packing (no PixiJS/DOM dependencies so
 * it can run in `groundCover.worker.ts` in parallel with asset loads & WebGPU initialization).
 */

export const GC_LOD_NEAR = 8;
export const GC_LOD_FAR = 40;
export const GC_LOD_TALL = 2.2;
export const GC_LOD_BAND = 0.75;
export const GC_FAR_IN = 34;
export const GC_FAR_OUT = 75;
export const GC_KIND = { grass: 0, tuft: 1, wheat: 2, flower: 3, far: 4 } as const;
export const GC_FLOWER_CLASS = { poppy: 0, buttercup: 1, lace: 2, bluebell: 3 } as const;

export interface LodCell {
  start: number;
  end: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
  maxCut2: number;
  shownCount: number;
}

export const GC_GEO_COUNT = 38;

export interface GroundTiers11ChunkDesc {
  label: string;
  isMid: boolean;
  tier: 0 | 1 | 2;
  start: number;
  end: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
}

export interface GroundTiers11Buffers {
  total: number;
  x: Float32Array;
  y: Float32Array;
  z: Float32Array;
  geoKind: Uint8Array;
  scale: Float32Array;
  sy: Float32Array;
  rot: Float32Array;
  tint: Float32Array;
  param: Float32Array;
  fade: Float32Array;
  look: Float32Array;
  heroTop: Float32Array;
  chunks: GroundTiers11ChunkDesc[];
  counts: Record<string, number>;
}

export interface LawnSamplesData {
  x: ArrayLike<number>;
  z: ArrayLike<number>;
  r: ArrayLike<number>;
  g: ArrayLike<number>;
  b: ArrayLike<number>;
}

export interface GroundCoverWorkerInput {
  pathGaps: readonly (readonly [number, number])[];
  pathJoints: readonly (readonly [number, number])[];
  springCurbs: readonly { x: number; z: number }[];
  springCurbR: number;
  f4Curbs: readonly { x: number; z: number; yaw: number }[];
  windDirX: number;
  windDirZ: number;
  windSockX: number;
  windSockZ: number;
  farInCut: number;
  ground11On: boolean;
  sim2aOn: boolean;
  foliageLod: boolean;
}

export interface GroundCoverBuffers {
  farTuftStart: number;
  totalN: number;
  x: Float32Array;
  y: Float32Array;
  z: Float32Array;
  geoIdx: Uint8Array;
  kind: Uint8Array;
  scale: Float32Array;
  rot: Float32Array;
  hue: Float32Array;
  stiff: Float32Array;
  value: Float32Array;
  rank: Float32Array;
  tilt: Float32Array;
  tx: Float32Array;
  tz: Float32Array;
  gr: Float32Array;
  gg: Float32Array;
  gb: Float32Array;
  cut2: Float32Array;
  in2: Float32Array;
  nonFarCells: LodCell[];
  farCells: LodCell[];
  flowerSpots: Float32Array;
  lawnX: Float32Array;
  lawnZ: Float32Array;
  lawnR: Float32Array;
  lawnG: Float32Array;
  lawnB: Float32Array;
  geoByKindCounts: Uint32Array;
  reachGeoCounts: Uint32Array;
  tiers11: GroundTiers11Buffers | null;
  counts: Record<string, number>;
}

interface Item {
  x: number;
  z: number;
  geoIdx: number;
  kind: number;
  scale: number;
  rot: number;
  hue: number;
  stiff: number;
  value: number;
  rank: number;
  y?: number;
  tilt?: number;
  tx?: number;
  tz?: number;
}

interface LiveSlot {
  it: Item;
  y: number;
  cut2: number;
  in2: number;
  gr: number;
  gg: number;
  gb: number;
}

// Geometry variant index tables (matching MeadowGroundCover.ts getGroundCoverGeos()):
const GEO_LUSH = [0, 1, 2, 3, 4] as const;
const GEO_WHEAT = [5, 6, 7] as const;
const GEO_TUFTS = [8, 9, 10] as const;
const GEO_POPPIES = [11, 12, 13] as const;
const GEO_BUTTERCUPS = [14, 15, 16] as const;
const GEO_TURFS = [17, 18, 19] as const;
const GEO_CLOVERS = [20, 21, 22] as const;
const GEO_FERNS = [23, 24, 25] as const;
const GEO_TOADSTOOLS = [26, 27, 28] as const;
const GEO_BLUEBELLS = [29, 30, 31] as const;
const GEO_LACES = [32, 33] as const;
const GEO_DRAPES = [34, 35] as const;
const GEO_FAR_TUFT = 36;
const GEO_PLUME = 37;

const LIP_RNG_DRAWS_W3 = 414 * 7 + 177 * 6;

const sstep = (e0: number, e1: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

function inPoly(x: number, z: number, poly: readonly (readonly [number, number])[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, zi] = poly[i];
    const [xj, zj] = poly[j];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

export function computeGroundCoverBuffers(input: GroundCoverWorkerInput): GroundCoverBuffers {
  const rng = makeRng(77031);
  const items: Item[] = [];
  const counts: Record<string, number> = {
    grass: 0, wheat: 0, tuft: 0, poppy: 0, buttercup: 0, turf: 0, clover: 0, fern: 0, toadstool: 0, bluebell: 0, lace: 0, drape: 0,
    far: 0,
  };
  const B: [number, number, number, number] = [-55, -55, 55, 55];
  const SPAWN = { x: 0, z: 30 };

  const flowerSpots: number[] = [];
  const addFlowerSpot = (x: number, z: number, cls: number): void => {
    if (inLateClearing(x, z)) return;
    if (inCrag(x, z) || inStream(x, z, natReachFlowerMargin()) || onWall(x, z) || inOverlookBase(x, z) || (z > 37.5 && overlookPathDist(x, z) < 0.55)) return;
    flowerSpots.push(x, z, cls);
  };

  // --- 0. Fly-agaric clusters ---
  const trng = makeRng(77091);
  const shrooms: [number, number][] = [];
  const shroomOk = (x: number, z: number) => pathDistance(x, z) > 2.2 && sampleCliffDrop(x, z) < 0.1;
  COVER_TREES_W3.forEach((t) => {
    const n = trng() < 0.25 ? 0 : trng() < 0.6 ? 1 : 2;
    for (let k = 0; k < n; k++) {
      const a = trng.range(0, Math.PI * 2);
      const d = trng.range(1.0, 1.55) * t.scale;
      shrooms.push([t.x + Math.cos(a) * d, t.z + Math.sin(a) * d]);
    }
  });
  for (let k = 0; k < 4; k++) {
    const a = SWORD_RUIN_SITE.yaw + k * 1.7 + trng.spread(0.4);
    const d = trng.range(2.8, 3.25);
    shrooms.push([SWORD_RUIN_SITE.x + Math.cos(a) * d, SWORD_RUIN_SITE.z + Math.sin(a) * d]);
  }
  for (const bo of BOULDER_SITES) {
    if (trng() > 0.45) continue;
    const a = trng.range(0, Math.PI * 2);
    shrooms.push([bo.x + Math.cos(a) * (bo.r + 0.18), bo.z + Math.sin(a) * (bo.r + 0.18)]);
  }
  for (const a of [0.3, 1.1, 3.6, 5.6]) {
    const aa = a + trng.spread(0.18);
    const d = trng.range(5.15, 5.6);
    shrooms.push([WINDMILL_SITE.x + Math.cos(aa) * d, WINDMILL_SITE.z + Math.sin(aa) * d]);
  }
  const crng = makeRng(77131);
  for (const a of [2.6, 3.4, 4.1]) {
    const aa = a + crng.spread(0.12);
    const d = crng.range(3.65, 4.1);
    shrooms.push([CAMP_SITE.x + Math.cos(aa) * d, CAMP_SITE.z + Math.sin(aa) * d]);
  }
  for (const [x, z] of shrooms) {
    if (!shroomOk(x, z)) continue;
    items.push({
      x, z, geoIdx: trng.pick(GEO_TOADSTOOLS), kind: GC_KIND.flower,
      scale: trng.range(0.95, 1.3), rot: trng.range(0, Math.PI * 2), hue: 0, stiff: 0.04, value: trng.range(0.96, 1.04), rank: trng() * 0.4,
    });
    counts.toadstool++;
  }
  const shroomGrid = new Map<number, [number, number][]>();
  const shroomOcc = new Uint8Array(256 * 256);
  const shroomCellKey = (ix: number, iz: number) => (ix + 512) * 1024 + (iz + 512);
  for (const s of shrooms) {
    const cx = Math.floor(s[0] / 0.6);
    const cz = Math.floor(s[1] / 0.6);
    const k = shroomCellKey(cx, cz);
    let bucket = shroomGrid.get(k);
    if (!bucket) shroomGrid.set(k, (bucket = []));
    bucket.push(s);
    for (let dz = -1; dz <= 1; dz++) {
      const oz = cz + dz + 128;
      if (oz < 0 || oz >= 256) continue;
      const row = oz << 8;
      for (let dx = -1; dx <= 1; dx++) {
        const ox = cx + dx + 128;
        if (ox >= 0 && ox < 256) shroomOcc[row | ox] = 1;
      }
    }
  }
  const shroomClear = (x: number, z: number) => {
    const cx = Math.floor(x / 0.6);
    const cz = Math.floor(z / 0.6);
    const ox = cx + 128;
    const oz = cz + 128;
    if (ox >= 0 && ox < 256 && oz >= 0 && oz < 256 && !shroomOcc[(oz << 8) | ox]) return 1;
    let m = 1;
    for (let ix = cx - 1; ix <= cx + 1; ix++) {
      for (let iz = cz - 1; iz <= cz + 1; iz++) {
        const bucket = shroomGrid.get(shroomCellKey(ix, iz));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const sx = bucket[i][0], sz = bucket[i][1];
          const dx = x - sx, dz = z - sz;
          const d2 = dx * dx + dz * dz;
          if (d2 < 0.36) m = Math.min(m, sstep(0.22, 0.6, Math.sqrt(d2)));
        }
      }
    }
    return m;
  };

  // Pre-bake smooth gradient masks (fern/bluebell shade, patchValue, driftMask) onto 256x256 lookup grids.
  const GS = 256;
  const GX0 = -55;
  const GZ0 = -55;
  const GSTEP = 110 / (GS - 1);
  const GINV = (GS - 1) / 110;
  const woodGrid = new Float32Array(GS * GS);
  const pvGrid = new Float32Array(GS * GS);
  const driftGrid = new Float32Array(GS * GS);
  for (let iz = 0; iz < GS; iz++) {
    const z = GZ0 + iz * GSTEP;
    const row = iz * GS;
    for (let ix = 0; ix < GS; ix++) {
      const x = GX0 + ix * GSTEP;
      const idx = row + ix;
      const w = 1 - 0.55 * fernMask(x, z) - 0.4 * bluebellMask(x, z);
      woodGrid[idx] = w > 0.15 ? w : 0.15;
      pvGrid[idx] = patchValue(x, z);
      driftGrid[idx] = driftMask(x, z);
    }
  }
  const sampleGrid256 = (g: Float32Array, x: number, z: number): number => {
    let fx = (x - GX0) * GINV;
    let fz = (z - GZ0) * GINV;
    if (fx <= 0) fx = 0; else if (fx >= GS - 1) fx = GS - 1.0001;
    if (fz <= 0) fz = 0; else if (fz >= GS - 1) fz = GS - 1.0001;
    const ix = fx | 0;
    const iz = fz | 0;
    const tx = fx - ix;
    const tz = fz - iz;
    const o = iz * GS + ix;
    const a = g[o] + (g[o + 1] - g[o]) * tx;
    const b = g[o + GS] + (g[o + GS + 1] - g[o + GS]) * tx;
    return a + (b - a) * tz;
  };

  // --- 1. Grass + golden drifts ---
  const grassDensity = (x: number, z: number, edgeLift = 0): number => {
    const pd = pathDistance(x, z);
    const pathOk = sstep(1.85, 2.7, pd);
    if (pathOk <= 0) return 0;
    const cov = groundCoverMask(x, z);
    if (cov <= 0) return 0;
    const corridor = 1 - sstep(9, 24, pd);
    const sdx = x - SPAWN.x, sdz = z - SPAWN.z;
    const spawn = 1 - sstep(14, 30, Math.sqrt(sdx * sdx + sdz * sdz));
    const base = 0.22 + 0.78 * Math.max(corridor, spawn, edgeLift);
    const lushness = 0.78 + 0.3 * sampleGrid256(pvGrid, x, z);
    const rim = edgeLift > 0 ? 1 : 1 - 0.35 * sstep(42, 55, Math.sqrt(x * x + z * z));
    const wood = sampleGrid256(woodGrid, x, z);
    return Math.min(1, cov * pathOk * base * lushness * rim * wood * shroomClear(x, z));
  };
  const grassPts = poissonDisk2D({
    bounds: B,
    radius: 0.29,
    seed: 5101,
    maxPoints: 60000,
    density: (x, z) => grassDensity(x, z),
  });
  const grassFirst = items.length;
  for (const [x, z] of grassPts) {
    const pd = pathDistance(x, z);
    const edge = 1 - sstep(2.0, 3.6, pd);
    const pv = sampleGrid256(pvGrid, x, z);
    if (rng() < sampleGrid256(driftGrid, x, z) * 0.85) {
      items.push({
        x, z, geoIdx: rng.pick(GEO_WHEAT), kind: GC_KIND.wheat,
        scale: rng.range(0.82, 1.18),
        rot: rng.range(0, Math.PI * 2), hue: 0.25, stiff: rng.range(1.15, 1.5), value: rng.range(0.94, 1.06), rank: rng(),
      });
      counts.wheat++;
    } else {
      items.push({
        x, z, geoIdx: rng.pick(GEO_LUSH), kind: GC_KIND.grass,
        scale: rng.range(0.78, 1.22) * (0.9 + 0.22 * pv) * (1 - 0.3 * edge),
        rot: rng.range(0, Math.PI * 2), hue: 0.55, stiff: rng.range(0.85, 1.2), value: rng.range(0.92, 1.07), rank: rng(),
      });
      counts.grass++;
    }
  }
  const grassEnd = items.length;

  // --- 2. Path-edge tufts ---
  const tuftPts = poissonDisk2D({
    bounds: [-12, -26, 12, 38],
    radius: 0.24,
    seed: 5102,
    density: (x, z) => {
      const pd = pathDistance(x, z);
      const band = sstep(1.2, 1.6, pd) * (1 - sstep(2.4, 3.2, pd));
      return band * groundCoverMask(x, z);
    },
  });
  for (const [x, z] of tuftPts) {
    items.push({
      x, z, geoIdx: rng.pick(GEO_TUFTS), kind: GC_KIND.tuft,
      scale: rng.range(0.8, 1.35), rot: rng.range(0, Math.PI * 2), hue: 0.6, stiff: rng.range(0.5, 0.8), value: rng.range(0.9, 1.05), rank: rng() * 0.9 + 0.1,
    });
    counts.tuft++;
  }

  // --- 2b. Grass in missing flagstones ---
  for (const [gx, gz] of input.pathGaps) {
    const n = 2 + ((rng() * 3) | 0);
    for (let k = 0; k < n; k++) {
      items.push({
        x: gx + rng.spread(0.2), z: gz + rng.spread(0.2), geoIdx: rng.pick(GEO_TUFTS), kind: GC_KIND.tuft,
        scale: rng.range(0.65, 1.0), rot: rng.range(0, Math.PI * 2), hue: 0.6, stiff: rng.range(0.5, 0.75), value: rng.range(0.92, 1.06), rank: rng() * 0.5,
      });
      counts.tuft++;
    }
  }

  // --- 2c. Portal plaza turf & clover ---
  const plazaDensity = (x: number, z: number) => {
    const zone = plazaTurfZone(x, z);
    if (zone <= 0 || plazaBlocked(x, z)) return 0;
    const pd = pathDistance(x, z);
    const slabs = (1 - sstep(1.45, 1.85, pd)) * sstep(-22.3, -21.4, z);
    return zone * (1 - slabs) * (1 - obstacleMask(x, z));
  };
  const turfPts = poissonDisk2D({
    bounds: [-7, -25, 7, -15.5],
    radius: 0.15,
    seed: 5104,
    density: (x, z) => {
      const d = plazaDensity(x, z);
      if (d <= 0) return 0;
      return d * (1 - 0.92 * sstep(0.1, 0.5, plazaWear(x, z))) * (1 - 0.55 * cloverMask(x, z));
    },
  });
  for (const [x, z] of turfPts) {
    const wear = plazaWear(x, z);
    items.push({
      x, z, geoIdx: rng.pick(GEO_TURFS), kind: GC_KIND.tuft,
      scale: rng.range(0.75, 1.15) * (1 - 0.4 * wear), rot: rng.range(0, Math.PI * 2), hue: 0.55, stiff: rng.range(0.4, 0.6),
      value: rng.range(0.98, 1.1), rank: rng() * 0.8,
    });
    counts.turf++;
  }
  const cloverPts = poissonDisk2D({
    bounds: [-7, -25, 7, -15.5],
    radius: 0.3,
    seed: 5105,
    density: (x, z) => plazaDensity(x, z) * cloverMask(x, z) * (1 - sstep(0.1, 0.45, plazaWear(x, z))),
  });
  for (const [x, z] of cloverPts) {
    items.push({
      x, z, geoIdx: rng.pick(GEO_CLOVERS), kind: GC_KIND.tuft,
      scale: rng.range(0.85, 1.2), rot: rng.range(0, Math.PI * 2), hue: 0.12, stiff: rng.range(0.4, 0.6),
      value: rng.range(0.95, 1.06), rank: rng() * 0.7,
    });
    counts.clover++;
  }

  // --- 2f. Windmill ruin ---
  const ruinPts = poissonDisk2D({
    bounds: [WINDMILL_SITE.x - 6.3, WINDMILL_SITE.z - 6.3, WINDMILL_SITE.x + 6.3, WINDMILL_SITE.z + 6.3],
    radius: 0.2,
    seed: 5109,
    density: (x, z) => {
      const r = windmillRing(x, z);
      if (r <= 0) return 0;
      return r * (1 - obstacleMask(x, z)) * (1 - sstep(0.04, 0.12, sampleCliffDrop(x, z))) * shroomClear(x, z);
    },
  });
  for (const [x, z] of ruinPts) {
    const d = windmillDistance(x, z);
    const tall = sstep(4.3, 5.6, d);
    const turf = rng() < 0.6 - 0.3 * tall;
    items.push({
      x, z, geoIdx: turf ? rng.pick(GEO_TURFS) : rng.pick(GEO_TUFTS), kind: GC_KIND.tuft,
      scale: rng.range(0.75, 1.1) * (0.85 + 0.3 * tall), rot: rng.range(0, Math.PI * 2), hue: 0.6, stiff: rng.range(0.45, 0.7),
      value: rng.range(0.9, 1.04), rank: rng() * 0.8,
    });
    counts[turf ? 'turf' : 'tuft']++;
  }

  // --- 2g. Cliff lip caps & drapes ---
  let cx0 = Infinity, cz0 = Infinity, cx1 = -Infinity, cz1 = -Infinity;
  for (const [, poly] of CLIFF_LIP_CAPS) {
    for (const [px, pz] of poly) {
      cx0 = Math.min(cx0, px); cz0 = Math.min(cz0, pz); cx1 = Math.max(cx1, px); cz1 = Math.max(cz1, pz);
    }
  }
  const capAt = (x: number, z: number): number | null => {
    let y: number | null = null;
    for (const [cy, poly] of CLIFF_LIP_CAPS) if (inPoly(x, z, poly) && (y === null || cy > y)) y = cy;
    if (y !== null) for (const [cy, poly] of CLIFF_LIP_CROWNS) if (cy > y && inPoly(x, z, poly)) y = cy;
    return y;
  };
  const lrng = makeRng(5111);
  const capPts = poissonDisk2D({
    bounds: [cx0, cz0, cx1, cz1],
    radius: 0.21,
    seed: 5110,
    density: (x, z) => {
      const cy = capAt(x, z);
      if (cy === null) return 0;
      return sstep(0.02, 0.12, cy - sampleMeadowHeight(x, z)) * 0.32;
    },
  });
  for (const [x, z] of capPts) {
    const cy = capAt(x, z)!;
    const pick = lrng();
    const lushPick = pick < 0.2;
    items.push({
      x, z, y: cy - 0.01, geoIdx: lushPick ? lrng.pick(GEO_LUSH) : pick < 0.7 ? lrng.pick(GEO_TUFTS) : lrng.pick(GEO_TURFS),
      kind: lushPick ? GC_KIND.grass : GC_KIND.tuft,
      scale: lushPick ? lrng.range(0.55, 0.8) : lrng.range(0.85, 1.3), rot: lrng.range(0, Math.PI * 2), hue: 0.55, stiff: lrng.range(0.6, 0.9),
      value: lrng.range(0.92, 1.05), rank: lrng() * 0.5,
    });
    counts[lushPick ? 'grass' : 'tuft']++;
  }
  for (const [x, y, z, yaw] of CLIFF_LIP_DRAPES) {
    items.push({
      x, z, y: y - 0.01, geoIdx: lrng.pick(GEO_DRAPES), kind: GC_KIND.wheat,
      scale: lrng.range(0.85, 1.3), rot: yaw + lrng.spread(0.25), hue: 0.55, stiff: lrng.range(0.6, 0.9), value: lrng.range(0.92, 1.05),
      rank: lrng() * 0.45,
    });
    counts.drape++;
  }
  for (let i = 0; i < LIP_RNG_DRAWS_W3; i++) rng();

  // --- 2d. Woodland floor ---
  const fernPts = poissonDisk2D({
    bounds: B,
    radius: 0.8,
    seed: 5106,
    density: (x, z) => {
      const f = fernMask(x, z);
      if (f <= 0) return 0;
      return f * groundCoverMask(x, z) * sstep(2.2, 3.0, pathDistance(x, z)) * shroomClear(x, z);
    },
  });
  for (const [x, z] of fernPts) {
    items.push({
      x, z, geoIdx: rng.pick(GEO_FERNS), kind: GC_KIND.wheat,
      scale: rng.range(0.8, 1.25), rot: rng.range(0, Math.PI * 2), hue: 0.2, stiff: rng.range(0.55, 0.8), value: rng.range(0.94, 1.06),
      rank: rng() * 0.7 + 0.3,
    });
    counts.fern++;
  }
  const bluePts = poissonDisk2D({
    bounds: B,
    radius: 0.42,
    seed: 5107,
    density: (x, z) => {
      const m = bluebellMask(x, z);
      if (m <= 0) return 0;
      return m * groundCoverMask(x, z) * sstep(2.0, 2.8, pathDistance(x, z)) * (1 - 0.6 * fernMask(x, z)) * shroomClear(x, z);
    },
  });
  for (const [x, z] of bluePts) {
    items.push({
      x, z, geoIdx: rng.pick(GEO_BLUEBELLS), kind: GC_KIND.flower,
      scale: rng.range(0.85, 1.2), rot: rng.range(0, Math.PI * 2), hue: 0, stiff: rng.range(0.6, 0.85), value: rng.range(0.94, 1.06),
      rank: rng() * 0.6 + 0.4,
    });
    counts.bluebell++;
    addFlowerSpot(x, z, GC_FLOWER_CLASS.bluebell);
  }

  // --- 2e. Queen Anne's lace drifts ---
  const lacePts = poissonDisk2D({
    bounds: B,
    radius: 0.85,
    seed: 5108,
    density: (x, z) => {
      const m = laceMask(x, z);
      if (m <= 0) return 0;
      const pd = pathDistance(x, z);
      const corridor = 1 - sstep(10, 26, pd);
      return m * groundCoverMask(x, z) * sstep(2.0, 2.8, pd) * (0.35 + 0.65 * corridor);
    },
  });
  for (const [x, z] of lacePts) {
    items.push({
      x, z, geoIdx: rng.pick(GEO_LACES), kind: GC_KIND.flower,
      scale: rng.range(0.85, 1.15), rot: rng.range(0, Math.PI * 2), hue: 0, stiff: rng.range(0.9, 1.2), value: rng.range(0.96, 1.04), rank: rng(),
    });
    counts.lace++;
    addFlowerSpot(x, z, GC_FLOWER_CLASS.lace);
  }

  // --- 3. Wildflower drifts ---
  const flowerPts = poissonDisk2D({
    bounds: B,
    radius: 0.5,
    seed: 5103,
    density: (x, z) => {
      const cov = groundCoverMask(x, z);
      if (cov <= 0) return 0;
      const pd = pathDistance(x, z);
      const ok = sstep(1.7, 2.4, pd);
      const corridor = 1 - sstep(10, 26, pd);
      return cov * ok * (flowerMask(x, z) * (0.45 + 0.55 * corridor) + 0.025);
    },
  });
  for (const [x, z] of flowerPts) {
    const sp = flowerSpecies(x, z);
    const poppy = rng() > (rng() < 0.2 ? 0.5 : sp);
    items.push({
      x, z, geoIdx: rng.pick(poppy ? GEO_POPPIES : GEO_BUTTERCUPS), kind: GC_KIND.flower,
      scale: rng.range(0.85, 1.2), rot: rng.range(0, Math.PI * 2), hue: 0, stiff: rng.range(0.7, 0.95), value: rng.range(0.95, 1.04), rank: rng(),
    });
    counts[poppy ? 'poppy' : 'buttercup']++;
    addFlowerSpot(x, z, poppy ? GC_FLOWER_CLASS.poppy : GC_FLOWER_CLASS.buttercup);
  }

  // --- 4. Island edge ring + draped rim lip ---
  const erng = makeRng(77161);
  const HASH = 0.3;
  const hash = new Map<number, number[]>();
  const pass1Occ = new Uint8Array(512 * 512);
  const hkey = (ix: number, iz: number) => (ix + 1024) * 4096 + (iz + 1024);
  grassPts.forEach(([x, z], i) => {
    const cx = Math.floor(x / HASH);
    const cz = Math.floor(z / HASH);
    const k = hkey(cx, cz);
    let l = hash.get(k);
    if (!l) hash.set(k, (l = []));
    l.push(i);
    for (let dz = -1; dz <= 1; dz++) {
      const oz = cz + dz + 256;
      if (oz < 0 || oz >= 512) continue;
      const row = oz << 9;
      for (let dx = -1; dx <= 1; dx++) {
        const ox = cx + dx + 256;
        if (ox >= 0 && ox < 512) pass1Occ[row | ox] = 1;
      }
    }
  });
  const nearPass1 = (x: number, z: number, r: number): boolean => {
    const cx = Math.floor(x / HASH), cz = Math.floor(z / HASH);
    const ox = cx + 256, oz = cz + 256;
    if (ox >= 0 && ox < 512 && oz >= 0 && oz < 512 && !pass1Occ[(oz << 9) | ox]) return false;
    const r2 = r * r;
    for (let i = cx - 1; i <= cx + 1; i++) {
      for (let j = cz - 1; j <= cz + 1; j++) {
        const l = hash.get(hkey(i, j));
        if (!l) continue;
        for (const p of l) {
          const dx = grassPts[p][0] - x;
          const dz = grassPts[p][1] - z;
          if (dx * dx + dz * dz < r2) return true;
        }
      }
    }
    return false;
  };
  const edgeLiftAt = (x: number, z: number) => 0.62 * sstep(40, 50, Math.max(Math.abs(x), Math.abs(z)));
  const ringPts = poissonDisk2D({
    bounds: [-56, -56, 71, 71],
    radius: 0.29,
    seed: 5121,
    maxPoints: 40000,
    density: (x, z) => {
      const lift = edgeLiftAt(x, z);
      if (lift <= 0 || !insideIsland(x, z, 0.75)) return 0;
      const pass1 = Math.abs(x) <= 55 && Math.abs(z) <= 55 ? grassDensity(x, z) : 0;
      return Math.max(0, grassDensity(x, z, lift) - pass1);
    },
  });
  let ringAdded = 0;
  for (const [x, z] of ringPts) {
    if (nearPass1(x, z, 0.24)) continue;
    ringAdded++;
    const pv = x >= -55 && x <= 55 && z >= -55 && z <= 55 ? sampleGrid256(pvGrid, x, z) : patchValue(x, z);
    const f = erng();
    if (f < 0.07) {
      const sp = flowerSpecies(x, z);
      const poppy = erng() > sp;
      items.push({
        x, z, geoIdx: erng.pick(poppy ? GEO_POPPIES : GEO_BUTTERCUPS), kind: GC_KIND.flower,
        scale: erng.range(0.85, 1.2), rot: erng.range(0, Math.PI * 2), hue: 0, stiff: erng.range(0.7, 0.95), value: erng.range(0.95, 1.04), rank: erng(),
      });
      counts[poppy ? 'poppy' : 'buttercup']++;
      addFlowerSpot(x, z, poppy ? GC_FLOWER_CLASS.poppy : GC_FLOWER_CLASS.buttercup);
    } else if (f < 0.07 + driftMask(x, z) * 0.45) {
      items.push({
        x, z, geoIdx: erng.pick(GEO_WHEAT), kind: GC_KIND.wheat,
        scale: erng.range(0.82, 1.18), rot: erng.range(0, Math.PI * 2), hue: 0.25, stiff: erng.range(1.15, 1.5), value: erng.range(0.94, 1.06), rank: erng(),
      });
      counts.wheat++;
    } else {
      items.push({
        x, z, geoIdx: erng.pick(GEO_LUSH), kind: GC_KIND.grass,
        scale: erng.range(0.78, 1.22) * (0.9 + 0.22 * pv),
        rot: erng.range(0, Math.PI * 2), hue: 0.55, stiff: erng.range(0.85, 1.2), value: erng.range(0.92, 1.07), rank: erng(),
      });
      counts.grass++;
    }
  }
  counts.ring = ringAdded;
  let rimDrapes = 0;
  for (let th = RIM_TH0 + 0.002; th < RIM_TH1 - 0.002; ) {
    const r = rimRadius(th);
    const step = erng.range(0.55, 0.95) / r;
    const cs = Math.cos(th), sn = Math.sin(th);
    const x0 = cs * r, z0 = sn * r;
    const y0 = sampleMeadowHeight(x0, z0);
    const dr = (rimRadius(th + 0.001) - rimRadius(th - 0.001)) / 0.002;
    let nx = dr * sn + r * cs;
    let nz = -dr * cs + r * sn;
    const nl = Math.hypot(nx, nz) || 1;
    nx /= nl;
    nz /= nl;
    th += step;
    if (y0 < -10.5 || erng() < 0.22) continue;
    items.push({
      x: x0 - nx * 0.06, z: z0 - nz * 0.06, y: y0 - 0.02, geoIdx: erng.pick(GEO_DRAPES), kind: GC_KIND.wheat,
      scale: erng.range(0.95, 1.45), rot: Math.atan2(-nz, nx) + erng.spread(0.25), hue: 0.55, stiff: erng.range(0.6, 0.9),
      value: erng.range(0.9, 1.04), rank: 0.3 + erng() * 0.6,
    });
    rimDrapes++;
  }
  counts.drape += rimDrapes;

  // --- 5. Small tufts in flagstone joints ---
  const jrng = makeRng(77231);
  let jointTufts = 0;
  for (const [jx, jz] of input.pathJoints) {
    const nearF1 = sstep(20, 23, jz) * (1 - sstep(33.4, 34.6, jz));
    const nearF3 = 1 - sstep(4, 9, Math.hypot(jx - 0.45, jz - 15.2));
    if (jrng() >= 0.05 + 0.45 * Math.max(nearF1, nearF3)) continue;
    const n = jrng() < 0.35 ? 2 : 1;
    for (let k = 0; k < n; k++) {
      items.push({
        x: jx + jrng.spread(0.05), z: jz + jrng.spread(0.05), geoIdx: jrng.pick(GEO_TUFTS), kind: GC_KIND.tuft,
        scale: jrng.range(0.48, 0.78), rot: jrng.range(0, Math.PI * 2), hue: 0.6, stiff: jrng.range(0.5, 0.75),
        value: jrng.range(0.9, 1.04), rank: jrng() * 0.5,
      });
      jointTufts++;
    }
  }
  counts.tuft += jointTufts;
  counts.joint = jointTufts;

  // --- 6. Late tree sites ---
  const late = lateTreeSites();
  const lateWood = late.filter((t) => !isRimTree(t));
  const lateRim = late.filter((t) => isRimTree(t));
  const lateFirst = items.length;
  const lateShrooms: [number, number][] = [];
  const krng = makeRng(77311);
  for (const t of lateWood) {
    const n = krng() < 0.3 ? 1 : 2;
    for (let k = 0; k < n; k++) {
      const a = krng.range(0, Math.PI * 2);
      const d = krng.range(1.0, 1.55) * t.scale;
      const x = t.x + Math.cos(a) * d, z = t.z + Math.sin(a) * d;
      const geoIdx = krng.pick(GEO_TOADSTOOLS), scale = krng.range(0.95, 1.3), rot = krng.range(0, Math.PI * 2);
      const value = krng.range(0.96, 1.04), rank = krng() * 0.4;
      if (!shroomOk(x, z)) continue;
      lateShrooms.push([x, z]);
      items.push({ x, z, geoIdx, kind: GC_KIND.flower, scale, rot, hue: 0, stiff: 0.04, value, rank });
      counts.toadstool++;
    }
  }
  const lateTrunk = (x: number, z: number) => {
    let m = 0;
    for (const t of late) m = Math.max(m, 1 - sstep(0.55 * t.scale, 0.95 * t.scale, Math.hypot(x - t.x, z - t.z)));
    return m;
  };
  const lateClear = (x: number, z: number) => {
    let m = 1;
    for (const [sx, sz] of lateShrooms) {
      const dx = x - sx, dz = z - sz;
      if (dx * dx + dz * dz < 0.36) m = Math.min(m, sstep(0.22, 0.6, Math.hypot(dx, dz)));
    }
    return m;
  };
  let lateFerns = 0, lateBells = 0;
  if (lateWood.length) {
    const lb: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const t of lateWood) {
      lb[0] = Math.min(lb[0], t.x - 6.5 * t.scale); lb[1] = Math.min(lb[1], t.z - 6.5 * t.scale);
      lb[2] = Math.max(lb[2], t.x + 6.5 * t.scale); lb[3] = Math.max(lb[3], t.z + 6.5 * t.scale);
    }
    const lateFernPts = poissonDisk2D({
      bounds: lb,
      radius: 0.8,
      seed: 5206,
      density: (x, z) => {
        const f = fernMask(x, z, lateWood, false);
        if (f <= 0) return 0;
        return f * (1 - fernMask(x, z)) * groundCoverMask(x, z) * (1 - lateTrunk(x, z)) * sstep(2.2, 3.0, pathDistance(x, z)) * lateClear(x, z);
      },
    });
    for (const [x, z] of lateFernPts) {
      items.push({
        x, z, geoIdx: krng.pick(GEO_FERNS), kind: GC_KIND.wheat,
        scale: krng.range(0.8, 1.25), rot: krng.range(0, Math.PI * 2), hue: 0.2, stiff: krng.range(0.55, 0.8), value: krng.range(0.94, 1.06),
        rank: krng() * 0.7 + 0.3,
      });
      lateFerns++;
    }
    const lateBluePts = poissonDisk2D({
      bounds: lb,
      radius: 0.42,
      seed: 5207,
      density: (x, z) => {
        const m = bluebellMask(x, z, lateWood);
        if (m <= 0) return 0;
        return m * (1 - bluebellMask(x, z)) * groundCoverMask(x, z) * (1 - lateTrunk(x, z)) * sstep(2.0, 2.8, pathDistance(x, z))
          * (1 - 0.6 * fernMask(x, z, lateWood, false)) * lateClear(x, z);
      },
    });
    for (const [x, z] of lateBluePts) {
      items.push({
        x, z, geoIdx: krng.pick(GEO_BLUEBELLS), kind: GC_KIND.flower,
        scale: krng.range(0.85, 1.2), rot: krng.range(0, Math.PI * 2), hue: 0, stiff: krng.range(0.6, 0.85), value: krng.range(0.94, 1.06),
        rank: krng() * 0.6 + 0.4,
      });
      lateBells++;
      addFlowerSpot(x, z, GC_FLOWER_CLASS.bluebell);
    }
  }
  const rrng = makeRng(77353);
  let rimTufts = 0;
  for (const t of lateRim) {
    const n = 12 + Math.round(6 * t.scale);
    for (let k = 0; k < n; k++) {
      const a = rrng.range(0, Math.PI * 2);
      const d = rrng.range(0.7, 2.1) * t.scale;
      const geoIdx = rrng.pick(GEO_TUFTS), scale = rrng.range(0.85, 1.35), rot = rrng.range(0, Math.PI * 2);
      const stiff = rrng.range(0.45, 0.7), value = rrng.range(0.86, 1.0), rank = rrng() * 0.5 + 0.5;
      const x = t.x + Math.cos(a) * d, z = t.z + Math.sin(a) * d;
      if (!insideIsland(x, z, 0.3) || inCrag(x, z) || inStream(x, z, natReachTuftMargin())) continue;
      items.push({ x, z, geoIdx, kind: GC_KIND.tuft, scale, rot, hue: 0.15, stiff, value, rank });
      rimTufts++;
    }
  }
  counts.tuft += rimTufts;
  counts.fern += lateFerns;
  counts.bluebell += lateBells;
  counts.lateTrees = late.length;
  const lateHides = (i: number, x: number, z: number): boolean => {
    if (!late.length || i >= lateFirst) return false;
    if (lateTrunk(x, z) > 0.35 || lateClear(x, z) < 0.5) return true;
    if (i < grassFirst || i >= grassEnd) return false;
    const wood = 1 - 0.55 * fernMask(x, z, lateWood, false) - 0.4 * bluebellMask(x, z, lateWood);
    if (wood >= 1) return false;
    const h = Math.sin(x * 127.1 + z * 311.7) * 43758.5453;
    return h - Math.floor(h) > Math.max(0.15, wood);
  };
  const clearHideEnd = items.length;

  // --- 7. Walking edge ---
  const wrng = makeRng(77401);
  let edgeAdded = 0;
  const pickIdx = (arr: readonly number[], u: number): number => arr[Math.min(arr.length - 1, Math.floor(u * arr.length))];
  for (const p of edgeLip()) {
    const f = wrng(), d1 = wrng.range(0.05, 0.45), side = wrng.spread(0.22), sc = wrng.range(1.3, 1.85);
    const lean = wrng.range(0.38, 0.68), rot = wrng.range(0, Math.PI * 2), st = wrng.range(0.75, 1.05);
    const val = wrng.range(0.97, 1.1), rk = wrng() * 0.3, pick = wrng(), out = wrng.range(0.25, 0.8);
    const g2 = wrng(), d2 = wrng.range(0.7, 1.6), sc2 = wrng.range(1.1, 1.45), lean2 = wrng.range(0.15, 0.32), pick2 = wrng();
    if (!edgeDressable(p.x, p.z) || underRimRock(p.x, p.z, 0.3)) continue;
    const tx = -p.nz, tz = p.nx;
    const x = p.x - p.nx * d1 + tx * side, z = p.z - p.nz * d1 + tz * side;
    const lean1 = { tilt: lean, tx: p.nx, tz: p.nz };
    if (f < 0.36) {
      items.push({ x, z, geoIdx: pickIdx(GEO_LUSH, pick), kind: GC_KIND.grass, scale: sc, rot, hue: 0.55, stiff: st, value: val, rank: rk, ...lean1 });
      counts.grass++;
    } else if (f < 0.6) {
      const poppy = pick > flowerSpecies(x, z);
      items.push({
        x, z, geoIdx: pickIdx(poppy ? GEO_POPPIES : GEO_BUTTERCUPS, pick2), kind: GC_KIND.flower,
        scale: sc * 0.88, rot, hue: 0, stiff: st * 0.9, value: val, rank: rk, ...lean1, tilt: lean + 0.08,
      });
      counts[poppy ? 'poppy' : 'buttercup']++;
    } else if (f < 0.7) {
      items.push({ x, z, geoIdx: pickIdx(GEO_LACES, pick), kind: GC_KIND.flower, scale: sc * 0.72, rot, hue: 0, stiff: st, value: val, rank: rk, ...lean1, tilt: lean * 0.8 });
      counts.lace++;
    } else if (f < 0.8 && driftMask(x, z) > 0.25) {
      items.push({ x, z, geoIdx: pickIdx(GEO_WHEAT, pick), kind: GC_KIND.wheat, scale: sc * 0.9, rot, hue: 0.25, stiff: st + 0.35, value: val, rank: rk, ...lean1 });
      counts.wheat++;
    } else if (f < 0.9 || !insideIsland(p.x + p.nx * out, p.z + p.nz * out, 0)) {
      items.push({
        x: p.x + p.nx * 0.04, z: p.z + p.nz * 0.04, y: p.y - 0.02, geoIdx: pickIdx(GEO_DRAPES, pick), kind: GC_KIND.wheat,
        scale: sc, rot: Math.atan2(-p.nz, p.nx) + side, hue: 0.55, stiff: st * 0.8, value: val * 0.97, rank: rk,
      });
      counts.drape++;
    } else {
      const ox = p.x + p.nx * out, oz = p.z + p.nz * out;
      items.push({ x: ox, z: oz, geoIdx: pickIdx(GEO_TUFTS, pick), kind: GC_KIND.tuft, scale: sc * 0.85, rot, hue: 0.6, stiff: st * 0.7, value: val, rank: rk, ...lean1, tilt: lean + 0.3 });
      counts.tuft++;
    }
    edgeAdded++;
    if (g2 < 0.7) {
      const x2 = p.x - p.nx * d2 - tx * side, z2 = p.z - p.nz * d2 - tz * side;
      if (!underRimRock(x2, z2, 0.2)) {
        items.push({ x: x2, z: z2, geoIdx: pickIdx(GEO_LUSH, pick2), kind: GC_KIND.grass, scale: sc2, rot: rot + 2.1, hue: 0.55, stiff: st, value: val, rank: rk + 0.1, tilt: lean2, tx: p.nx, tz: p.nz });
        counts.grass++;
        edgeAdded++;
      }
    }
  }
  const rkrng = makeRng(77431);
  for (const rr of rimRockSites()) {
    const n = 5;
    const a0 = rkrng.range(0, Math.PI * 2);
    for (let k = 0; k < n; k++) {
      const a = a0 + (k / n) * Math.PI * 2 + rkrng.spread(0.4);
      const d = rr.r * rkrng.range(1.0, 1.3);
      const useLush = rkrng() < 0.4, u = rkrng(), sc = rkrng.range(0.75, 1.1), lean = rkrng.range(0.15, 0.35), rot = rkrng.range(0, Math.PI * 2), rk = rkrng() * 0.4;
      const ca = Math.cos(a), sa = Math.sin(a);
      const x = rr.x + ca * d, z = rr.z + sa * d;
      if (!insideIsland(x, z, 0.1)) continue;
      items.push({
        x, z, geoIdx: (useLush ? GEO_LUSH : GEO_TUFTS)[Math.floor(u * 3) % 3], kind: useLush ? GC_KIND.grass : GC_KIND.tuft,
        scale: sc, rot, hue: 0.6, stiff: 0.7, value: 0.95, rank: rk, tilt: lean, tx: ca, tz: sa,
      });
      counts[useLush ? 'grass' : 'tuft']++;
      edgeAdded++;
    }
  }
  counts.edge = edgeAdded;
  counts.rimRocks = rimRockSites().length;

  // --- 8. Spring basin ---
  const brng = makeRng(77461);
  let basinAdded = 0;
  const S = SPRING_SITE;
  const angOf = (c: { x: number; z: number }) => Math.atan2(c.z - S.z, c.x - S.x);
  const curbA = input.springCurbs.map(angOf).sort((a, b) => a - b);
  for (let i = 0; i < curbA.length; i++) {
    const a0 = curbA[i], a1 = i + 1 < curbA.length ? curbA[i + 1] : curbA[0] + Math.PI * 2;
    const a = (a0 + a1) / 2 + brng.spread(0.06);
    const d = input.springCurbR + brng.range(0.05, 0.3);
    const ca = Math.cos(a), sa = Math.sin(a);
    items.push({
      x: S.x + ca * d, z: S.z + sa * d, geoIdx: brng.pick(GEO_TUFTS), kind: GC_KIND.tuft, scale: brng.range(0.6, 0.9),
      rot: brng.range(0, Math.PI * 2), hue: 0.6, stiff: 0.6, value: brng.range(0.92, 1.04), rank: brng() * 0.3, tilt: 0.2, tx: ca, tz: sa,
    });
    counts.tuft++;
    basinAdded++;
  }
  for (let k = 0; k < 44; k++) {
    const a = brng.range(0, Math.PI * 2), d = brng.range(input.springCurbR + 0.42, 2.75), u = brng(), sc = brng.range(0.7, 1.05);
    const rot = brng.range(0, Math.PI * 2), val = brng.range(0.94, 1.06), rk = brng() * 0.6, sp = brng();
    const ca = Math.cos(a), sa = Math.sin(a);
    const x = S.x + ca * d, z = S.z + sa * d;
    const far = sa < -0.25 && d > input.springCurbR + 0.55;
    if (pathDistance(x, z) < 1.6) continue;
    if (far && u < 0.16) {
      items.push({ x, z, geoIdx: GEO_FERNS[Math.floor(sp * 3) % 3], kind: GC_KIND.wheat, scale: sc * 1.05, rot, hue: 0.2, stiff: 0.65, value: val, rank: rk });
      counts.fern++;
    } else if (far && u < 0.34) {
      items.push({ x, z, geoIdx: GEO_BLUEBELLS[Math.floor(sp * 3) % 3], kind: GC_KIND.flower, scale: sc, rot, hue: 0, stiff: 0.8, value: val, rank: rk });
      counts.bluebell++;
    } else if (far && u < 0.46) {
      items.push({ x, z, geoIdx: GEO_BUTTERCUPS[Math.floor(sp * 3) % 3], kind: GC_KIND.flower, scale: sc, rot, hue: 0, stiff: 0.85, value: val, rank: rk });
      counts.buttercup++;
    } else if (far && u < 0.52) {
      items.push({ x, z, geoIdx: GEO_LACES[Math.floor(sp * 2) % 2], kind: GC_KIND.flower, scale: sc * 0.9, rot, hue: 0, stiff: 1.0, value: val, rank: rk });
      counts.lace++;
    } else if (u < 0.75) {
      items.push({ x, z, geoIdx: GEO_TURFS[Math.floor(sp * 3) % 3], kind: GC_KIND.tuft, scale: sc, rot, hue: 0.55, stiff: 0.5, value: val, rank: rk });
      counts.turf++;
    } else {
      items.push({ x, z, geoIdx: GEO_CLOVERS[Math.floor(sp * 3) % 3], kind: GC_KIND.tuft, scale: sc, rot, hue: 0.55, stiff: 0.45, value: val, rank: rk });
      counts.clover++;
    }
    basinAdded++;
  }
  counts.basin = basinAdded;

  // --- 9. Far-field colour fields ---
  const frng = makeRng(77491);
  let fieldAdded = 0;
  const fieldCell = (x0: number, x1: number, z0: number, z1: number, step: number, place: (x: number, z: number, u: number, d: number[]) => void) => {
    for (let z = z0; z < z1; z += step) {
      for (let x = x0; x < x1; x += step) {
        const u = frng(), jx = frng(), jz = frng();
        const d = [frng(), frng(), frng(), frng(), frng(), frng()];
        const px = x + jx * step, pz = z + jz * step;
        if (px < -23 || !insideIsland(px, pz, 1.2) || groundCoverMask(px, pz) < 0.5 || inLateClearing(px, pz, 1)) continue;
        if (pathDistance(px, pz) < 2.2 || underRimRock(px, pz, 0.3)) continue;
        place(px, pz, u, d);
      }
    }
  };
  for (const p of POPPY_DRIFTS) {
    fieldCell(p.x - p.r, p.x + p.r, p.z - p.r, p.z + p.r, 0.7, (x, z, u, [sc, rot, val, rk, pk, st]) => {
      if (u >= poppyField(x, z) * (0.2 + 0.8 * poppyDab(x, z))) return;
      items.push({
        x, z, geoIdx: pickIdx(GEO_POPPIES, pk), kind: GC_KIND.flower, scale: 1.0 + sc * 0.45, rot: rot * Math.PI * 2, hue: 0,
        stiff: 0.75 + st * 0.25, value: 0.95 + val * 0.12, rank: rk * 0.22,
      });
      counts.poppy++;
      fieldAdded++;
    });
  }
  fieldCell(-23, 60, 26, 60, 1.0, (x, z, u, [sc, rot, val, rk, pk, st]) => {
    if (u >= wheatBand(x, z) * 0.5) return;
    items.push({
      x, z, geoIdx: pickIdx(GEO_WHEAT, pk), kind: GC_KIND.wheat, scale: 0.9 + sc * 0.35, rot: rot * Math.PI * 2, hue: 0.25,
      stiff: 0.95 + st * 0.3, value: 0.97 + val * 0.1, rank: rk * 0.22,
    });
    counts.wheat++;
    fieldAdded++;
  });
  counts.fields = fieldAdded;

  const curbHideEnd = items.length;
  // --- 10. F4 framing corner ferns & flowers ---
  const F4_CORNER: readonly (readonly [number, number, number, number, number])[] = [
    [-3.23, -20.86, 0, 1.55, 0.4], [-2.99, -21.73, 0, 1.35, 2.2], [-3.7, -20.75, 0, 1.45, 4.1], [-4.16, -22.92, 0, 1.25, 1.3],
    [-2.58, -21.12, 1, 1.15, 0.9], [-4.23, -22.32, 2, 1.1, 3.3], [-2.8, -20.46, 1, 1.1, 5.0], [-3.62, -22.1, 3, 1.0, 2.6],
    [2.15, -19.35, 0, 1.5, 3.6], [1.8, -20.25, 0, 1.3, 0.2], [3.39, -20.37, 0, 1.4, 5.4], [2.45, -21.1, 0, 1.15, 1.9],
    [1.35, -20.05, 2, 1.1, 2.4], [2.95, -19.95, 1, 1.15, 4.4], [1.6, -21.3, 3, 0.95, 0.7], [3.1, -18.95, 2, 1.0, 3.0],
  ];
  for (const [x, z, k, sc, rot] of F4_CORNER) {
    const geoIdx =
      k === 0
        ? GEO_FERNS[Math.floor(rot * 7) % 3]
        : k === 1
          ? GEO_BLUEBELLS[Math.floor(rot * 7) % 3]
          : k === 2
            ? GEO_BUTTERCUPS[Math.floor(rot * 7) % 3]
            : GEO_LACES[Math.floor(rot * 7) % 2];
    items.push({ x, z, geoIdx, kind: k === 0 ? GC_KIND.wheat : GC_KIND.flower, scale: sc, rot, hue: k === 0 ? 0.2 : 0, stiff: 0.8, value: k === 0 ? 0.9 : 1.0, rank: 0.1 });
    counts[k === 0 ? 'fern' : k === 1 ? 'bluebell' : k === 2 ? 'buttercup' : 'lace']++;
  }

  // --- 11. Hull spur tops ---
  const SPUR_PROFILE: readonly (readonly [number, number])[] = [[-0.9, -0.3], [-0.62, -0.08], [-0.25, 0.08], [0, 0.12], [0.25, 0.08], [0.62, -0.08], [0.9, -0.3]];
  const spurProfile = (v: number): number => {
    for (let k = 1; k < SPUR_PROFILE.length; k++) {
      const [v0, y0] = SPUR_PROFILE[k - 1];
      const [v1, y1] = SPUR_PROFILE[k];
      if (v <= v1) return y0 + ((y1 - y0) * (v - v0)) / (v1 - v0);
    }
    return SPUR_PROFILE[SPUR_PROFILE.length - 1][1];
  };
  const spurCrestAt = (sp: (typeof ISLAND_SPUR_TOPS)[number], x: number, z: number): { y: number; v: number; w: number } | null => {
    const R = sp.rings;
    const n = R.length;
    const [x0, z0] = R[0];
    const dx = R[n - 1][0] - x0;
    const dz = R[n - 1][1] - z0;
    const L2 = dx * dx + dz * dz;
    const t = ((x - x0) * dx + (z - z0) * dz) / L2;
    if (t < 0 || t > 0.97) return null;
    const f = t * (n - 1);
    const i = Math.min(n - 2, Math.floor(f));
    const k = f - i;
    const [, , ya, ha] = R[i];
    const [, , yb, hb] = R[i + 1];
    if (Math.abs(yb - ya) > 0.42 * Math.sqrt(L2) / (n - 1)) return null;
    const hc = ha + (hb - ha) * k;
    const u = (x - (x0 + dx * t)) * sp.lx + (z - (z0 + dz * t)) * sp.lz;
    const v = u / hc;
    if (Math.abs(v) > 0.88) return null;
    const y = ya + (yb - ya) * k + spurProfile(v);
    const above = y - sampleMeadowHeight(x, z);
    const w = sstep(0.15, 0.45, above) * sstep(-9, -5, y) * (1 - sstep(0.72, 0.88, Math.abs(v)));
    return w > 0 ? { y, v, w } : null;
  };
  const srng = makeRng(78101);
  let spurAdded = 0;
  ISLAND_SPUR_TOPS.forEach((sp, si) => {
    let bx0 = Infinity, bz0 = Infinity, bx1 = -Infinity, bz1 = -Infinity;
    for (const [rx, rz, , rh] of sp.rings) {
      bx0 = Math.min(bx0, rx - rh); bz0 = Math.min(bz0, rz - rh); bx1 = Math.max(bx1, rx + rh); bz1 = Math.max(bz1, rz + rh);
    }
    const pts = poissonDisk2D({
      bounds: [bx0, bz0, bx1, bz1],
      radius: 0.3,
      seed: 78110 + si,
      density: (x, z) => (spurCrestAt(sp, x, z)?.w ?? 0) * 0.8,
    });
    for (const [x, z] of pts) {
      const f = srng(), pick = srng(), sc = srng.range(0.78, 1.15), rot = srng.range(0, Math.PI * 2);
      const val = srng.range(0.93, 1.06), rk = srng();
      const c = spurCrestAt(sp, x, z);
      if (!c) continue;
      const out = sstep(0.5, 0.82, Math.abs(c.v));
      const sgn = Math.sign(c.v) || 1;
      const lean = out > 0 ? { tilt: 0.22 + 0.4 * out, tx: sp.lx * sgn, tz: sp.lz * sgn } : {};
      const y = c.y - 0.03;
      if (f < 0.6) {
        items.push({ x, z, y, geoIdx: pickIdx(GEO_LUSH, pick), kind: GC_KIND.grass, scale: sc, rot, hue: 0.55, stiff: 0.8 + 0.3 * pick, value: val, rank: rk, ...lean });
        counts.grass++;
      } else if (f < 0.84) {
        items.push({ x, z, y, geoIdx: pickIdx(GEO_TUFTS, pick), kind: GC_KIND.tuft, scale: sc * 1.15, rot, hue: 0.6, stiff: 0.7, value: val, rank: rk, ...lean });
        counts.tuft++;
      } else if (f < 0.93) {
        items.push({ x, z, y, geoIdx: pickIdx(GEO_TURFS, pick), kind: GC_KIND.tuft, scale: sc * 1.1, rot, hue: 0.55, stiff: 0.7, value: val, rank: rk });
        counts.tuft++;
      } else if (f < 0.98) {
        items.push({ x, z, y, geoIdx: pickIdx(GEO_BUTTERCUPS, pick), kind: GC_KIND.flower, scale: sc * 0.85, rot, hue: 0, stiff: 0.8, value: val, rank: rk, ...lean });
        counts.buttercup++;
      } else {
        items.push({ x, z, y, geoIdx: pickIdx(GEO_LACES, pick), kind: GC_KIND.flower, scale: sc * 0.7, rot, hue: 0, stiff: 0.9, value: val, rank: rk });
        counts.lace++;
      }
      spurAdded++;
    }
  });
  counts.spurTop = spurAdded;

  // --- 12. Far tufts ---
  const ftrng = makeRng(78201);
  const FAR_STEP = 0.72;
  for (let gx = -78; gx <= 78; gx += FAR_STEP) {
    for (let gz = -78; gz <= 78; gz += FAR_STEP) {
      const x = gx + ftrng.range(-0.45, 0.45) * FAR_STEP;
      const z = gz + ftrng.range(-0.45, 0.45) * FAR_STEP;
      const keep = ftrng(), sc = ftrng.range(0.85, 1.2), rot = ftrng.range(0, Math.PI * 2), val = ftrng.range(0.92, 1.06);
      if (!insideIsland(x, z, 0.8)) continue;
      if (late.length && (lateTrunk(x, z) > 0.35 || lateClear(x, z) < 0.5)) continue;
      const dens = grassDensity(x, z);
      if (dens <= 0 || keep > 0.45 + 0.55 * dens) continue;
      const tall = 1 + 0.35 * wheatBand(x, z);
      items.push({ x, z, geoIdx: GEO_FAR_TUFT, kind: GC_KIND.far, scale: sc * tall, rot, hue: 0.8, stiff: 0.9, value: val, rank: 0 });
      counts.far++;
    }
  }

  // --- 13. Updraft grass on the F2 lip ---
  const prng = makeRng(77611);
  const LIP_X = -24.45;
  const downRot = Math.atan2(-input.windDirZ, input.windDirX);
  counts.plume = 0;
  const F2C = { x: -22, z: -4, y: sampleMeadowHeight(-22, -4), yaw: 0.85, pitch: -0.18 };
  const f2cp = Math.cos(F2C.pitch), f2sp = Math.sin(F2C.pitch), f2sy = Math.sin(F2C.yaw), f2cy = Math.cos(F2C.yaw);
  const f2Tan = Math.tan((62 * Math.PI) / 360);
  const inF2Near = (x: number, top: number, z: number, eye: number): boolean => {
    const dx = x - F2C.x, dy = top - F2C.y - eye, dz = z - F2C.z;
    const dist = Math.hypot(dx, dz);
    if (dist > 4.4) return false;
    const depth = -dx * f2sy * f2cp + dy * f2sp - dz * f2cy * f2cp;
    if (depth < 0.15) return false;
    const sx = (dx * f2cy - dz * f2sy) / (depth * f2Tan * (16 / 9));
    const sy = (dx * f2sy * f2sp + dy * f2cp + dz * f2cy * f2sp) / (depth * f2Tan);
    if (Math.abs(sx) >= 1.1 || sy <= -1.1) return false;
    if (dist < 2.2) return true;
    return !(sx < -0.15 && sy < 0);
  };
  const addPlume = (x: number, z: number, y: number | undefined, sc: number, rj: number, tilt: number, st: number, val: number, rk: number) => {
    if (Math.hypot(x - input.windSockX, z - input.windSockZ) < 1.8 || z < -7.3 || pathDistance(x, z) < 2.2) return;
    const base = y ?? sampleMeadowHeight(x, z) - 0.02;
    const shows = (s: number) =>
      [1.7, 2.8].some((eye) =>
        inF2Near(x + input.windDirX * 0.55 * s, base + 1.1 * s, z + input.windDirZ * 0.55 * s, eye) ||
        inF2Near(x + input.windDirX * 0.25 * s, base + 0.6 * s, z + input.windDirZ * 0.25 * s, eye) ||
        inF2Near(x + input.windDirX * 0.08 * s, base + 0.25 * s, z + input.windDirZ * 0.08 * s, eye));
    let s = sc;
    while (s > 0.3 && shows(s)) s -= 0.07;
    if (s <= 0.3) return;
    sc = s;
    items.push({
      x, z, ...(y === undefined ? {} : { y }), geoIdx: GEO_PLUME, kind: GC_KIND.wheat, scale: sc, rot: downRot + rj, hue: 0.12, stiff: st,
      value: val, rank: rk, tilt, tx: input.windDirX, tz: input.windDirZ,
    });
    counts.plume++;
  };
  for (let k = 0; k < 30; k++) {
    const keep = prng(), u = prng(), jz = prng.spread(0.14), sc = prng.range(0.85, 1.15), rj = prng.spread(0.35);
    const tilt = prng.range(0.18, 0.34), st = prng.range(1.5, 1.9), val = prng.range(0.95, 1.07), rk = prng() * 0.15;
    const z = 3.2 - k * 0.33 + jz;
    const x = LIP_X + 0.08 + 1.5 * Math.pow(u, 1.7);
    if (keep > 0.85 * sstep(3.3, 2.2, z) * sstep(-6.4, -5.4, z)) continue;
    if (underLipCap(x, z)) continue;
    addPlume(x, z, undefined, sc, rj, tilt, st, val, rk);
  }
  const cap0Y = CLIFF_LIP_CAPS[0][0];
  for (const [dx, dy, dz, yaw] of CLIFF_LIP_DRAPES) {
    if (dz < -7.3 || dz > -5.0 || dx > -25.6 || Math.abs(dy - cap0Y) > 0.05) continue;
    const keep = prng(), sc = prng.range(0.8, 1.05), rj = prng.spread(0.35), tilt = prng.range(0.2, 0.34);
    const st = prng.range(1.5, 1.9), val = prng.range(0.95, 1.07), rk = prng() * 0.15;
    if (keep > 0.75) continue;
    const x = dx - Math.cos(yaw) * 0.28, z = dz + Math.sin(yaw) * 0.28;
    const cy = capAt(x, z);
    if (cy === null || Math.abs(cy - dy) > 0.05) continue;
    addPlume(x, z, cy - 0.01, sc, rj, tilt, st, val, rk);
  }
  for (const [fx, fz] of [[-25.0, -5.4], [-25.35, -5.9], [-24.85, -6.15], [-25.7, -6.25], [-24.75, -5.15]] as const) {
    const sc = prng.range(0.85, 1.05), rj = prng.spread(0.35), tilt = prng.range(0.2, 0.32);
    const st = prng.range(1.55, 1.9), val = prng.range(0.97, 1.07), rk = prng() * 0.1;
    const cy = capAt(fx, fz);
    addPlume(fx, fz, cy === null ? undefined : cy - 0.01, sc, rj, tilt, st, val, rk);
  }

  // --- Filter & evaluate colour per surviving instance ---
  const curbs = input.f4Curbs.map((c, k) => ({
    ...c,
    ax: Math.cos(c.yaw),
    az: Math.sin(c.yaw),
    hl: k === 0 ? 0.8 : 0.65,
    hw: k === 0 ? 0.4 : 0.35,
  }));
  const inF4Curb = (x: number, z: number): boolean =>
    curbs.some((c) => {
      const dx = x - c.x, dz = z - c.z;
      return Math.abs(dx * c.ax + dz * c.az) < c.hl + 0.12 && Math.abs(dz * c.ax - dx * c.az) < c.hw + 0.12;
    });
  const onOverlookPath = (x: number, z: number, kind: number): boolean => {
    if (z < 37.5) return false;
    const d = overlookPathDist(x, z) - (kind > 1.5 ? 0.25 : 0);
    if (d >= 0.75) return false;
    if (d < 0.3) return true;
    const h = Math.sin(x * 127.1 + z * 311.7) * 43758.5453;
    return h - Math.floor(h) > 0.45;
  };

  const g = [0, 0, 0];
  let capHidden = 0;
  let lateHidden = 0;
  let w5Hidden = 0;
  let reachShown = 0;
  const reachGeoCounts = new Uint32Array(GC_GEO_COUNT);
  const geoByKindCounts = new Uint32Array(5 * GC_GEO_COUNT);
  const lawnXArr: number[] = [];
  const lawnZArr: number[] = [];
  const lawnRArr: number[] = [];
  const lawnGArr: number[] = [];
  const lawnBArr: number[] = [];
  const nonFarRaw: LiveSlot[] = [];
  const farRaw: LiveSlot[] = [];

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    geoByKindCounts[it.kind * GC_GEO_COUNT + it.geoIdx]++;
    const y = it.y ?? sampleMeadowHeight(it.x, it.z) - 0.02;
    const far = it.kind === GC_KIND.far;
    const cut = far
      ? GC_FAR_OUT + GC_LOD_BAND
      : (GC_LOD_FAR + (GC_LOD_NEAR - GC_LOD_FAR) * it.rank) * (it.kind > 1.5 ? GC_LOD_TALL : 1) + GC_LOD_BAND;
    const underCap = it.y === undefined && underLipCap(it.x, it.z);
    if (underCap) capHidden++;
    const lateHid =
      (!underCap && it.y === undefined && (lateHides(i, it.x, it.z) || (i < clearHideEnd && inLateClearing(it.x, it.z)))) ||
      (!underCap && i < clearHideEnd && underRimRock(it.x, it.z)) ||
      (!underCap && it.y === undefined && i < curbHideEnd && inF4Curb(it.x, it.z)) ||
      (!underCap && it.kind === GC_KIND.far && (lateHides(i, it.x, it.z) || inLateClearing(it.x, it.z) || underRimRock(it.x, it.z) || inF4Curb(it.x, it.z)));
    if (lateHid) lateHidden++;
    const w5Hid =
      !underCap &&
      !lateHid &&
      ((it.kind === GC_KIND.flower &&
        ((it.x > -26.13 && it.x < -23.48 && it.z > -12.92 && it.z < -11.06) ||
          (Math.abs(it.x + 24.52) < 0.25 && Math.abs(it.z + 10.82) < 0.25))) ||
        inCrag(it.x, it.z) ||
        inStream(it.x, it.z, natReachMargin(it.kind > 1.5)) ||
        onWall(it.x, it.z) ||
        inOverlookBase(it.x, it.z) ||
        onOverlookPath(it.x, it.z, it.kind));
    if (w5Hid) w5Hidden++;
    if (underCap || lateHid || w5Hid) continue;
    if (NAT_REACH_ON && inStream(it.x, it.z, it.kind > 1.5 ? STREAM_MARGIN + 0.3 : STREAM_MARGIN)) {
      reachShown++;
      reachGeoCounts[it.geoIdx]++;
    }
    meadowGreen(it.x, it.z, g);
    applyFarFields(it.x, it.z, g, false);
    applyCrystalGlow(g, it.x, it.z, 0.36);
    if (input.ground11On && far) {
      lawnXArr.push(it.x);
      lawnZArr.push(it.z);
      lawnRArr.push(g[0]);
      lawnGArr.push(g[1]);
      lawnBArr.push(g[2]);
    }
    const entry: LiveSlot = {
      it,
      y,
      cut2: cut * cut,
      in2: far ? (input.farInCut - GC_LOD_BAND) * (input.farInCut - GC_LOD_BAND) : 0,
      gr: g[0],
      gg: g[1],
      gb: g[2],
    };
    if (far) farRaw.push(entry);
    else nonFarRaw.push(entry);
  }

  // Pack 16 m spatial LOD cells
  const LOD_CELL = 16;
  const liveSlots: LiveSlot[] = [];
  const packCells = (src: LiveSlot[]): LodCell[] => {
    const buckets = new Map<string, LiveSlot[]>();
    for (let i = 0; i < src.length; i++) {
      const s = src[i];
      const key = `${Math.floor(s.it.x / LOD_CELL)},${Math.floor(s.it.z / LOD_CELL)}`;
      let arr = buckets.get(key);
      if (!arr) {
        arr = [];
        buckets.set(key, arr);
      }
      arr.push(s);
    }
    const cells: LodCell[] = [];
    for (const arr of buckets.values()) {
      const start = liveSlots.length;
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity, maxCut2 = 0;
      for (let i = 0; i < arr.length; i++) {
        const s = arr[i];
        liveSlots.push(s);
        if (s.it.x < minX) minX = s.it.x;
        if (s.it.x > maxX) maxX = s.it.x;
        if (s.y < minY) minY = s.y;
        if (s.y > maxY) maxY = s.y;
        if (s.it.z < minZ) minZ = s.it.z;
        if (s.it.z > maxZ) maxZ = s.it.z;
        if (s.cut2 > maxCut2) maxCut2 = s.cut2;
      }
      const end = liveSlots.length;
      cells.push({ start, end, minX, maxX, minY, maxY, minZ, maxZ, maxCut2, shownCount: 0 });
    }
    return cells;
  };
  const nonFarCells = packCells(nonFarRaw);
  const farTuftStart = liveSlots.length;
  const farCells = packCells(farRaw);
  const totalN = liveSlots.length;

  const outX = new Float32Array(totalN);
  const outY = new Float32Array(totalN);
  const outZ = new Float32Array(totalN);
  const outGeoIdx = new Uint8Array(totalN);
  const outKind = new Uint8Array(totalN);
  const outScale = new Float32Array(totalN);
  const outRot = new Float32Array(totalN);
  const outHue = new Float32Array(totalN);
  const outStiff = new Float32Array(totalN);
  const outValue = new Float32Array(totalN);
  const outRank = new Float32Array(totalN);
  const outTilt = new Float32Array(totalN);
  const outTx = new Float32Array(totalN);
  const outTz = new Float32Array(totalN);
  const outGr = new Float32Array(totalN);
  const outGg = new Float32Array(totalN);
  const outGb = new Float32Array(totalN);
  const outCut2 = new Float32Array(totalN);
  const outIn2 = new Float32Array(totalN);

  for (let i = 0; i < totalN; i++) {
    const s = liveSlots[i];
    const it = s.it;
    outX[i] = it.x;
    outY[i] = s.y;
    outZ[i] = it.z;
    outGeoIdx[i] = it.geoIdx;
    outKind[i] = it.kind;
    outScale[i] = it.scale;
    outRot[i] = it.rot;
    outHue[i] = it.hue;
    outStiff[i] = it.stiff;
    outValue[i] = it.value;
    outRank[i] = it.rank;
    outTilt[i] = it.tilt ?? 0;
    outTx[i] = it.tx ?? 0;
    outTz[i] = it.tz ?? 0;
    outGr[i] = s.gr;
    outGg[i] = s.gg;
    outGb[i] = s.gb;
    outCut2[i] = s.cut2;
    outIn2[i] = s.in2;
  }

  counts.total = items.length;
  counts.capHidden = capHidden;
  counts.w5Hidden = w5Hidden;
  counts.reachShown = reachShown;
  counts.reachTris = 0;
  counts.lateHidden = lateHidden;
  counts.trisGrass = 0;
  counts.trisWheat = 0;
  counts.trisTuft = 0;
  counts.trisFlower = 0;
  counts.trisFar = 0;
  counts.tris = 0;

  const flowerSpotsF32 = new Float32Array(flowerSpots);
  const lawnXF32 = new Float32Array(lawnXArr);
  const lawnZF32 = new Float32Array(lawnZArr);
  const lawnRF32 = new Float32Array(lawnRArr);
  const lawnGF32 = new Float32Array(lawnGArr);
  const lawnBF32 = new Float32Array(lawnBArr);

  let tiers11: GroundTiers11Buffers | null = null;
  if (input.ground11On) {
    const fGrid = new Map<number, number[]>();
    const fCellKey = (ix: number, iz: number) => (ix + 512) * 1024 + (iz + 512);
    for (let k = 0; k < flowerSpotsF32.length; k += 3) {
      const fx = flowerSpotsF32[k];
      const fz = flowerSpotsF32[k + 1];
      const idx = k / 3;
      const key = fCellKey(Math.floor(fx), Math.floor(fz));
      const cell = fGrid.get(key);
      if (cell) cell.push(idx);
      else fGrid.set(key, [idx]);
    }
    const localFlowerNear = (qx: number, qz: number, r: number): number => {
      let best = -1;
      let bd = r * r;
      const x0 = Math.floor(qx - r), x1 = Math.floor(qx + r);
      const z0 = Math.floor(qz - r), z1 = Math.floor(qz + r);
      for (let ix = x0; ix <= x1; ix++) {
        for (let iz = z0; iz <= z1; iz++) {
          const cell = fGrid.get(fCellKey(ix, iz));
          if (!cell) continue;
          for (let j = 0; j < cell.length; j++) {
            const idx = cell[j];
            const dx = flowerSpotsF32[idx * 3] - qx;
            const dz = flowerSpotsF32[idx * 3 + 1] - qz;
            const d2 = dx * dx + dz * dz;
            if (d2 < bd) {
              bd = d2;
              best = idx;
            }
          }
        }
      }
      return best;
    };
    tiers11 = computeGroundTiers11Buffers(
      { x: lawnXF32, z: lawnZF32, r: lawnRF32, g: lawnGF32, b: lawnBF32 },
      localFlowerNear,
      input.sim2aOn,
      input.foliageLod,
    );
  }

  return {
    farTuftStart,
    totalN,
    x: outX,
    y: outY,
    z: outZ,
    geoIdx: outGeoIdx,
    kind: outKind,
    scale: outScale,
    rot: outRot,
    hue: outHue,
    stiff: outStiff,
    value: outValue,
    rank: outRank,
    tilt: outTilt,
    tx: outTx,
    tz: outTz,
    gr: outGr,
    gg: outGg,
    gb: outGb,
    cut2: outCut2,
    in2: outIn2,
    nonFarCells,
    farCells,
    flowerSpots: flowerSpotsF32,
    lawnX: lawnXF32,
    lawnZ: lawnZF32,
    lawnR: lawnRF32,
    lawnG: lawnGF32,
    lawnB: lawnBF32,
    geoByKindCounts,
    reachGeoCounts,
    tiers11,
    counts,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Ground Tiers 11 pure-math placement (LawnMap + mid/far/hero scatter + heroTop + spatial chunks)

const G11_MAP_STEP = 0.5;
const G11_MAP_N = 280;
const G11_MAP_O = -70;
export const G11_HERO_CELL = 2;
export const G11_HERO_N = Math.ceil((-G11_MAP_O * 2) / G11_HERO_CELL);
export const G11_MAP_ORIGIN = G11_MAP_O;
const G11_MID_FADE_DEFAULT: readonly [number, number, number, number] = [12, 17, 44, 50];
const G11_MID_FADE_SIM2A: readonly [number, number, number, number] = [6, 10, 44, 50];

const G11_HERO_PATH: readonly (readonly [number, number])[] = [[0.0, 34.0], [51.2, 35.1], [47.9, 35.5], [44.6, 35.7], [41.5, 35.2], [38.2, 34.1], [34.8, 32.8], [31.5, 31.4], [28.1, 29.9], [24.8, 28.4], [21.6, 26.8], [18.4, 25.1], [15.3, 23.5], [12.4, 22.7], [7.6, 22.1], [3.8, 21.2], [0.8, 20.2], [-2.1, 19.2], [-5.5, 18.1], [-9.0, 16.4], [-12.6, 13.7], [-16.3, 10.4], [-20.0, 7.2], [-23.9, 4.7], [-26.5, 1.8], [-26.4, -2.7], [-1.2, 4.5], [1.3, 6.6], [4.8, 9.3], [8.0, 10.1], [10.4, 8.0], [7.3, 5.9], [3.8, 1.9], [2.2, -1.0], [0.9, -4.0], [-0.1, -7.1], [-0.6, -10.2], [-0.6, -15.3], [-0.1, -20.0], [5.4, 49.7], [2.6, 44.3], [1.5, 39.8], [0.6, 30.0], [0.8, 26.7], [1.2, 23.6], [-23.4, 0.4], [-22.5, -2.6], [11.8, 11.2], [-3.3, -5.6]];
const G11_HERO_R = 17;

class LawnMap {
  private c = new Float32Array(G11_MAP_N * G11_MAP_N * 4);

  constructor(s: LawnSamplesData) {
    const c = this.c;
    for (let i = 0; i < s.x.length; i++) {
      const ix = Math.floor((s.x[i] - G11_MAP_O) / G11_MAP_STEP);
      const iz = Math.floor((s.z[i] - G11_MAP_O) / G11_MAP_STEP);
      if (ix < 0 || iz < 0 || ix >= G11_MAP_N || iz >= G11_MAP_N) continue;
      const k = (iz * G11_MAP_N + ix) * 4;
      c[k] += 1;
      c[k + 1] += s.r[i];
      c[k + 2] += s.g[i];
      c[k + 3] += s.b[i];
    }
    const tmp = new Float32Array(c.length);
    for (let pass = 0; pass < 2; pass++) {
      for (let iz = 0; iz < G11_MAP_N; iz++) {
        for (let ix = 0; ix < G11_MAP_N; ix++) {
          const k = (iz * G11_MAP_N + ix) * 4;
          for (let ch = 0; ch < 4; ch++) {
            const l = ix > 0 ? c[k - 4 + ch] : 0;
            const r = ix < G11_MAP_N - 1 ? c[k + 4 + ch] : 0;
            tmp[k + ch] = (l + c[k + ch] + r) / 3;
          }
        }
      }
      for (let iz = 0; iz < G11_MAP_N; iz++) {
        for (let ix = 0; ix < G11_MAP_N; ix++) {
          const k = (iz * G11_MAP_N + ix) * 4;
          for (let ch = 0; ch < 4; ch++) {
            const u = iz > 0 ? tmp[k - G11_MAP_N * 4 + ch] : 0;
            const d = iz < G11_MAP_N - 1 ? tmp[k + G11_MAP_N * 4 + ch] : 0;
            c[k + ch] = (u + tmp[k + ch] + d) / 3;
          }
        }
      }
    }
  }

  sample(x: number, z: number, out: number[]): number[] {
    const fx = (x - G11_MAP_O) / G11_MAP_STEP - 0.5;
    const fz = (z - G11_MAP_O) / G11_MAP_STEP - 0.5;
    const ix = Math.max(0, Math.min(G11_MAP_N - 2, Math.floor(fx)));
    const iz = Math.max(0, Math.min(G11_MAP_N - 2, Math.floor(fz)));
    const tx = Math.max(0, Math.min(1, fx - ix));
    const tz = Math.max(0, Math.min(1, fz - iz));
    const c = this.c;
    const k00 = (iz * G11_MAP_N + ix) * 4, k10 = k00 + 4, k01 = k00 + G11_MAP_N * 4, k11 = k01 + 4;
    const w00 = (1 - tx) * (1 - tz), w10 = tx * (1 - tz), w01 = (1 - tx) * tz, w11 = tx * tz;
    const v = (ch: number) => c[k00 + ch] * w00 + c[k10 + ch] * w10 + c[k01 + ch] * w01 + c[k11 + ch] * w11;
    const n = v(0);
    const inv = n > 1e-5 ? 1 / n : 0;
    out[0] = sstep(0.035, 0.13, n);
    out[1] = v(1) * inv;
    out[2] = v(2) * inv;
    out[3] = v(3) * inv;
    return out;
  }
}

function g11EdgeOk(x: number, z: number): boolean {
  return (
    insideIsland(x, z, 0.8) &&
    pathDistance(x, z) > 2.1 &&
    groundCoverMask(x, z) > 0.05 &&
    !inStream(x, z, STREAM_MARGIN + 0.25) &&
    !inCrag(x, z) &&
    !onWall(x, z) &&
    !inLateClearing(x, z) &&
    !underRimRock(x, z)
  );
}

function g11HeroZone(): (x: number, z: number) => boolean {
  const N = 140;
  const g = new Uint8Array(N * N);
  const r = Math.ceil(G11_HERO_R);
  for (const [px, pz] of G11_HERO_PATH) {
    const cx = Math.floor(px - G11_MAP_O), cz = Math.floor(pz - G11_MAP_O);
    for (let dz = -r; dz <= r; dz++) {
      for (let dx = -r; dx <= r; dx++) {
        if (dx * dx + dz * dz > G11_HERO_R * G11_HERO_R) continue;
        const ix = cx + dx, iz = cz + dz;
        if (ix >= 0 && iz >= 0 && ix < N && iz < N) g[iz * N + ix] = 1;
      }
    }
  }
  for (let iz = 0; iz < N; iz++) {
    const z = iz + G11_MAP_O + 0.5;
    if (z < -27 || z > 39) continue;
    for (let ix = 0; ix < N; ix++) if (!g[iz * N + ix] && pathDistance(ix + G11_MAP_O + 0.5, z) < 9) g[iz * N + ix] = 1;
  }
  return (x, z) => {
    const ix = Math.floor(x - G11_MAP_O), iz = Math.floor(z - G11_MAP_O);
    return ix >= 0 && iz >= 0 && ix < N && iz < N && g[iz * N + ix] === 1;
  };
}

interface Tier11RawSlot {
  x: number;
  z: number;
  geoKind: 0 | 1 | 2 | 3;
  scale: number;
  sy: number;
  rot: number;
  t0: number; t1: number; t2: number; t3: number;
  p0: number; p1: number; p2: number; p3: number;
  f0: number; f1: number; f2: number; f3: number;
  l0: number; l1: number; l2: number; l3: number;
}

export function computeGroundTiers11Buffers(
  lawn: LawnSamplesData,
  flowerNear?: (x: number, z: number, r: number) => number,
  sim2aOn = true,
  foliageLod = true,
): GroundTiers11Buffers {
  const t0 = performance.now();
  const map = new LawnMap(lawn);
  const mapMs = Math.round(performance.now() - t0);

  const midSlots: Tier11RawSlot[] = [];
  const farSlots: Tier11RawSlot[] = [];
  const heroSlots: Tier11RawSlot[] = [];
  const counts: Record<string, number> = { mid: 0, far: 0, edgeChecks: 0, mapMs };
  const m4 = [0, 0, 0, 0];

  const scatter = (
    step: number,
    seed: number,
    keep: (x: number, z: number, cov: number, rng: ReturnType<typeof makeRng>) => void,
    pre?: (x: number, z: number) => boolean,
  ) => {
    const rng = makeRng(seed);
    for (let gz = G11_MAP_O + step * 0.5; gz < -G11_MAP_O; gz += step) {
      for (let gx = G11_MAP_O + step * 0.5; gx < -G11_MAP_O; gx += step) {
        const x = gx + rng.spread(0.45) * step;
        const z = gz + rng.spread(0.45) * step;
        const u = rng();
        if (pre && !pre(x, z)) continue;
        map.sample(x, z, m4);
        if (m4[0] <= 0 || u > m4[0]) continue;
        if (m4[0] < 0.97) {
          counts.edgeChecks++;
          if (!g11EdgeOk(x, z)) continue;
        }
        keep(x, z, m4[0], rng);
      }
    }
  };

  const midFade = sim2aOn ? G11_MID_FADE_SIM2A : G11_MID_FADE_DEFAULT;
  scatter(0.66, 11101, (x, z, _c, rng) => {
    const tall = 1 + 0.3 * wheatBand(x, z);
    midSlots.push({
      x, z, geoKind: 0,
      scale: rng.range(0.8, 1.2) * tall, sy: 1, rot: rng.range(0, Math.PI * 2),
      t0: m4[1], t1: m4[2], t2: m4[3], t3: 0.6,
      p0: rng(), p1: rng.range(0.85, 1.2), p2: rng.range(0.92, 1.06), p3: 0,
      f0: midFade[0], f1: midFade[1], f2: midFade[2], f3: midFade[3],
      l0: 0.5, l1: 0, l2: 0, l3: 0,
    });
    counts.mid++;
  });

  scatter(1.15, 11201, (x, z, _c, rng) => {
    const tall = 1 + 0.35 * wheatBand(x, z);
    farSlots.push({
      x, z, geoKind: 1,
      scale: rng.range(0.85, 1.2), sy: tall, rot: rng.range(0, Math.PI * 2),
      t0: m4[1], t1: m4[2], t2: m4[3], t3: 0.75,
      p0: rng(), p1: rng.range(0.8, 1.05), p2: rng.range(0.92, 1.06), p3: 0,
      f0: 40, f1: 48, f2: 150, f3: 175,
      l0: 1, l1: 0.6, l2: 0, l3: 0,
    });
    counts.far++;
  });

  if (G11_HERO_PATH.length) {
    const zone = g11HeroZone();
    counts.hero = 0;
    counts.heroFlower = 0;
    scatter(0.26, 11001, (x, z, _c, rng) => {
      const ink = rng() < 1 / 6 ? 1 : 0;
      const fl = flowerNear ? flowerNear(x, z, 1.6) : -1;
      if (fl >= 0 && rng() < 0.07) {
        heroSlots.push({
          x, z, geoKind: 3,
          scale: rng.range(0.85, 1.25), sy: 1, rot: rng.range(0, Math.PI * 2),
          t0: m4[1], t1: m4[2], t2: m4[3], t3: 0,
          p0: rng() * 0.4, p1: rng.range(0.7, 0.9), p2: rng.range(0.95, 1.05), p3: 3,
          f0: -2, f1: -1, f2: 12, f3: 17,
          l0: 0, l1: 0, l2: rng() < 0.3 ? 1 : 0, l3: 1,
        });
        counts.heroFlower++;
        return;
      }
      if (rng() < 0.75 * wheatBand(x, z)) return;
      heroSlots.push({
        x, z, geoKind: 2,
        scale: rng.range(0.8, 1.25), sy: 1, rot: rng.range(0, Math.PI * 2),
        t0: m4[1], t1: m4[2], t2: m4[3], t3: 0.5,
        p0: rng(), p1: rng.range(0.9, 1.3), p2: rng.range(0.92, 1.08), p3: 0,
        f0: -2, f1: -1, f2: 13, f3: 18,
        l0: 0, l1: 0, l2: ink, l3: 1,
      });
      counts.hero++;
    }, zone);
  }
  const total = midSlots.length + farSlots.length + heroSlots.length;
  counts.total = total;

  const HC = G11_HERO_CELL;
  const HN = G11_HERO_N;
  const heroTop = new Float32Array(HN * HN).fill(-1e9);
  const heroCellOcc = new Uint8Array(HN * HN);
  for (let i = 0; i < heroSlots.length; i++) {
    const s = heroSlots[i];
    const cx = Math.floor((s.x - G11_MAP_O) / HC);
    const cz = Math.floor((s.z - G11_MAP_O) / HC);
    if (cx >= 0 && cz >= 0 && cx < HN && cz < HN) heroCellOcc[cz * HN + cx] = 1;
  }
  for (let cz = 0; cz < HN; cz++) {
    const zc = G11_MAP_O + (cz + 0.5) * HC;
    const row = cz * HN;
    for (let cx = 0; cx < HN; cx++) {
      if (!heroCellOcc[row + cx]) continue;
      heroTop[row + cx] = sampleMeadowHeight(G11_MAP_O + (cx + 0.5) * HC, zc) - 0.02;
    }
  }

  const outX = new Float32Array(total);
  const outY = new Float32Array(total);
  const outZ = new Float32Array(total);
  const outGeoKind = new Uint8Array(total);
  const outScale = new Float32Array(total);
  const outSy = new Float32Array(total);
  const outRot = new Float32Array(total);
  const outTint = new Float32Array(total * 4);
  const outParam = new Float32Array(total * 4);
  const outFade = new Float32Array(total * 4);
  const outLook = new Float32Array(total * 4);
  const chunks: GroundTiers11ChunkDesc[] = [];
  let cursor = 0;

  const packTier = (list: Tier11RawSlot[], cellSize: number, prefix: string, tier: 0 | 1 | 2, isMid: boolean): void => {
    if (!list.length) return;
    const buckets = new Map<string, Tier11RawSlot[]>();
    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      const key = `${Math.floor(s.x / cellSize)},${Math.floor(s.z / cellSize)}`;
      let arr = buckets.get(key);
      if (!arr) {
        arr = [];
        buckets.set(key, arr);
      }
      arr.push(s);
    }
    for (const [key, arr] of buckets) {
      const start = cursor;
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (let i = 0; i < arr.length; i++) {
        const s = arr[i];
        const y = sampleMeadowHeight(s.x, s.z) - 0.02;
        if (s.x < minX) minX = s.x;
        if (s.x > maxX) maxX = s.x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (s.z < minZ) minZ = s.z;
        if (s.z > maxZ) maxZ = s.z;
        const idx = cursor++;
        outX[idx] = s.x;
        outY[idx] = y;
        outZ[idx] = s.z;
        outGeoKind[idx] = s.geoKind;
        outScale[idx] = s.scale;
        outSy[idx] = s.sy;
        outRot[idx] = s.rot;
        const i4 = idx * 4;
        outTint[i4] = s.t0; outTint[i4 + 1] = s.t1; outTint[i4 + 2] = s.t2; outTint[i4 + 3] = s.t3;
        outParam[i4] = s.p0; outParam[i4 + 1] = s.p1; outParam[i4 + 2] = s.p2; outParam[i4 + 3] = s.p3;
        outFade[i4] = s.f0; outFade[i4 + 1] = s.f1; outFade[i4 + 2] = s.f2; outFade[i4 + 3] = s.f3;
        outLook[i4] = s.l0; outLook[i4 + 1] = s.l1; outLook[i4 + 2] = s.l2; outLook[i4 + 3] = s.l3;
      }
      chunks.push({
        label: `${prefix}-${key}`,
        isMid,
        tier,
        start,
        end: cursor,
        minX,
        maxX,
        minY,
        maxY,
        minZ,
        maxZ,
      });
    }
  };

  packTier(midSlots, foliageLod ? 18 : 32, 'ground11-mid', 0, true);
  packTier(farSlots, foliageLod ? 24 : 36, 'ground11-far', 1, false);
  packTier(heroSlots, foliageLod ? 10 : 16, 'ground11-hero', 2, false);

  return {
    total,
    x: outX,
    y: outY,
    z: outZ,
    geoKind: outGeoKind,
    scale: outScale,
    sy: outSy,
    rot: outRot,
    tint: outTint,
    param: outParam,
    fade: outFade,
    look: outLook,
    heroTop,
    chunks,
    counts,
  };
}
