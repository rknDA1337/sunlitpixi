import { BatchedMesh3D, Container3D, Matrix4, RenderPassBit, type Geometry3D } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { CAMERA_BUS } from '../../../director/cameraBus';
import { inkMaskBit, registerInkMaskMaterial } from '../../../look/inkMask';
import { makeToon } from '../../../look/materials';
import { PALETTE, SUN_DIR, lin } from '../../../look/palette';
import { PERF15 } from '../../../look/perf15Flag';
import { natFieldFarIn, natFieldGrassSetup } from '../../../look/pbr/natField';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { sliceGrassBits, writeSliceGrass } from '../../../look/pbr/sliceGrass';
import { attachDungeonScatter } from '../../dungeon/DungeonScatter';
import { sampleMeadowHeight } from '../../Heightfield';
import { f4CurbSites } from '../landmarks/thresholdCurbs';
import { WIND_SOCK } from '../landmarks/windSock';
import { WIND } from '../wind';
import { registerFoliageSync } from './foliageLodSync';
import {
  computeGroundCoverBuffers,
  GC_FAR_IN,
  GC_FLOWER_CLASS,
  GC_GEO_COUNT,
  GC_KIND,
  GC_LOD_BAND,
  GC_LOD_FAR,
  GC_LOD_NEAR,
  type GroundCoverBuffers,
  type GroundCoverWorkerInput,
} from './groundCoverBuffers';
import {
  buildClover,
  buildDrape,
  buildFarTuft,
  buildFlowerTuft,
  buildLushClump,
  buildPlumeGrass,
  buildTuft,
  buildTurf,
  buildWheatClump,
} from './groundCoverGeometry';
import {
  G11_FIELD,
  GROUND11,
  buildGroundTiers11,
  g11BindField,
  g11FieldOn,
  ground11FieldBit,
  ground11PlaceBit,
  type GroundTiers11,
  type LawnSamples,
} from './groundTiers11';
import { meadowGrassBit, meadowSwipe, type SwipeRecord } from './meadowGrassBit';
import { buildMicroScatter, createMicroScatterSeed } from './MicroScatter';
import { NAT_BAND_ON, NAT_REACH_ON } from './natBand';
import { pathStoneGaps, pathStoneJoints } from './pathStones';
import { SIM2A, SIM2A_BAND, SIM2A_NEAR, SIM2A_TINT, SIM2A_WAVE, sim2aFillBit, sim2aTerrainSet, sim2aWaveBit } from './sim2aMeadow';
import { buildBluebell, buildFern, buildLace, buildToadstools } from './speciesGeometry';
import { SPRING_CURB_R, springCurbSites, updateSpringWater } from './springBasin';

/**
 * Batched meadow ground cover (owner: meadow): lush grass clumps, golden wheat drifts, path-edge tufts
 * and poppy / buttercup drifts in ONE GPU-culled BatchedMesh3D with ONE material (makeToon 'grass' +
 * meadowGrassBit). Everything sways with the shared WIND gust and parts around the player.
 */

export interface GroundCoverHandles {
  material: ToonMaterial;
  batch: BatchedMesh3D;
  counts: Record<string, number>;
  /** Instances shown after the last LOD pass (the rest are hidden: the GPU cull skips them). */
  lodShown(): number;
  update(): void;
}

const LOD_NEAR = GC_LOD_NEAR;
const LOD_FAR = GC_LOD_FAR;
const LOD_BAND = GC_LOD_BAND;
const LOD_STEP = 0.75;
const SNAIL_SLOTS = 4;
const SNAIL_PART_R = 1.15;
const FAR_IN = GC_FAR_IN;
const KIND = GC_KIND;
const SNAIL_ZERO_POS = [0, -999, 0, SNAIL_PART_R];

/** Flower classes for the footstep petals (driftLife.ts): poppy, buttercup, lace, bluebell. */
export const FLOWER_CLASS = GC_FLOWER_CLASS;

let cachedGroundCoverMat: ToonMaterial | null = null;
let cachedSeedClumpGeo: Geometry3D | null = null;
let cachedGeos: { geos: Geometry3D[]; triCounts: number[] } | null = null;
let cachedWorkerBuffers: GroundCoverBuffers | null = null;
let workerPromise: Promise<void> | null = null;
let onNatFieldCut: ((d: number) => void) | null = null;

const S2_ON = GROUND11.on && SIM2A.wave;

function getGroundCoverGeos(): { geos: Geometry3D[]; triCounts: number[] } {
  if (cachedGeos) return cachedGeos;
  const geos: Geometry3D[] = [];
  const triCounts: number[] = [];
  const add = (b: { toGeometry(): Geometry3D; triangleCount: number }, prebuilt?: Geometry3D): void => {
    geos.push(prebuilt ?? b.toGeometry());
    triCounts.push(b.triangleCount);
  };
  // Order must match GEO_* index tables in groundCoverBuffers.ts (0..37):
  [11, 12, 13, 14, 15].forEach((s, i) => {
    const b = buildLushClump(s * 31 + 7, { blades: 14 + (i % 3), height: 0.54 + 0.06 * (i % 3), spread: 0.15 });
    const g = i === 0 && cachedSeedClumpGeo ? cachedSeedClumpGeo : b.toGeometry();
    if (i === 0) cachedSeedClumpGeo ??= g;
    geos.push(g);
    triCounts.push(b.triangleCount);
  });
  [21, 22, 23].forEach((s) => add(buildWheatClump(s * 17 + 3)));
  [31, 32, 33].forEach((s) => add(buildTuft(s * 13 + 1)));
  [41, 42, 43].forEach((s) => add(buildFlowerTuft(s * 19 + 5, 'poppy')));
  [51, 52, 53].forEach((s) => add(buildFlowerTuft(s * 23 + 9, 'buttercup')));
  [61, 62, 63].forEach((s) => add(buildTurf(s * 29 + 11)));
  [0, 2, 3].forEach((h, i) => add(buildClover(71 + i * 37, h)));
  [81, 82, 83].forEach((s) => add(buildFern(s * 41 + 3)));
  [2, 3, 4].forEach((n, i) => add(buildToadstools(91 + i * 53, n)));
  [101, 102, 103].forEach((s) => add(buildBluebell(s * 43 + 7)));
  [111, 112].forEach((s) => add(buildLace(s * 47 + 13)));
  [121, 122].forEach((s) => add(buildDrape(s * 53 + 5)));
  add(buildFarTuft(131 * 59 + 3));
  add(buildPlumeGrass(141 * 61 + 5));
  cachedGeos = { geos, triCounts };
  return cachedGeos;
}

function makeWorkerInput(): GroundCoverWorkerInput {
  return {
    pathGaps: pathStoneGaps().map((p) => [p[0], p[1]] as const),
    pathJoints: pathStoneJoints().map((p) => [p[0], p[1]] as const),
    springCurbs: springCurbSites().map((c) => ({ x: c.x, z: c.z })),
    springCurbR: SPRING_CURB_R,
    f4Curbs: f4CurbSites().map((c) => ({ x: c.x, z: c.z, yaw: c.yaw })),
    windDirX: WIND.dirX,
    windDirZ: WIND.dirZ,
    windSockX: WIND_SOCK.x,
    windSockZ: WIND_SOCK.z,
    farInCut: natFieldFarIn(FAR_IN),
    ground11On: GROUND11.on,
    sim2aOn: SIM2A.on,
    foliageLod: PERF15.foliageLod,
  };
}

/**
 * Computes meadow ground-cover scatter buffers on a dedicated Web Worker in parallel with asset loads & WebGPU init.
 * Falls back transparently to synchronous computation when non-default slice/nat query flags are present.
 */
export function startGroundCoverWorker(): Promise<void> {
  if (cachedWorkerBuffers) return Promise.resolve();
  if (workerPromise) return workerPromise;
  const q = typeof location !== 'undefined' ? new URLSearchParams(location.search) : null;
  const canUseWorker =
    typeof Worker !== 'undefined' &&
    SLICE.on &&
    SLICE.season === 'summer' &&
    NAT_BAND_ON &&
    NAT_REACH_ON &&
    GROUND11.on &&
    SIM2A.on &&
    PERF15.foliageLod &&
    !q?.has('natField') &&
    !q?.has('natBand') &&
    !q?.has('natReach') &&
    !q?.has('sim2a') &&
    !q?.has('perf15Foliage');
  if (!canUseWorker) return Promise.resolve();

  const input = makeWorkerInput();
  workerPromise = new Promise<void>((resolve) => {
    try {
      const worker = new Worker(new URL('./groundCover.worker.ts', import.meta.url), { type: 'module' });
      worker.onmessage = (ev: MessageEvent<GroundCoverBuffers>) => {
        cachedWorkerBuffers = ev.data;
        worker.terminate();
        resolve();
      };
      worker.onerror = () => {
        worker.terminate();
        resolve();
      };
      worker.postMessage(input);
    } catch {
      resolve();
    }
  });
  return workerPromise;
}

function getOrCreateGroundCoverMaterial(): ToonMaterial {
  if (cachedGroundCoverMat) return cachedGroundCoverMat;
  const sliceGrass = sliceGrassBits();
  const material = makeToon('grass', {
    vertexColors: true,
    doubleSided: true,
    extraBits: GROUND11.on
      ? (SIM2A.on
          ? [ground11PlaceBit, sim2aFillBit, meadowGrassBit, inkMaskBit, ...sliceGrass.extra, ground11FieldBit, ...(S2_ON ? [sim2aWaveBit] : [])]
          : [ground11PlaceBit, meadowGrassBit, inkMaskBit, ...sliceGrass.extra, ground11FieldBit])
      : [meadowGrassBit, inkMaskBit, ...sliceGrass.extra],
    postBits: sliceGrass.post,
    rimIntensity: 0,
    cloudShadows: 0.6,
    label: 'meadow-groundcover',
  });
  material.data.mgWind = [WIND.dirX, WIND.dirZ, WIND.gustCoord, WIND.time];
  material.data.mgPlayer = [0, -999, 0, 1.4];
  for (let i = 0; i < SNAIL_SLOTS; i++) material.data[`mgSnail${i}`] = SNAIL_ZERO_POS;
  material.data.mgSwipe = [0, 0, 99, 0];
  material.data.mgSwipe2 = [0, 0, 99, 0];
  material.data.mgLod = [LOD_NEAR, LOD_FAR, 22, 55];
  material.data.mgLook = [0.35, 0.35, 0.55, 0.32];
  const tip = lin(PALETTE.grassTip);
  const cream = lin(PALETTE.clothCream);
  const gold = lin(PALETTE.gold);
  material.data.mgGust = [0, 1, 2].map((i) => tip[i] * 0.5 + cream[i] * 0.36 + gold[i] * 0.14).concat(1.0);
  const mid = lin(PALETTE.grassMid);
  material.data.mgTone = [0.2126 * mid[0] + 0.7152 * mid[1] + 0.0722 * mid[2], 1.4, 0.62, 0.22];
  const sl = Math.hypot(SUN_DIR[0], SUN_DIR[2]) || 1;
  material.data.mgSun = [SUN_DIR[0] / sl, SUN_DIR[1], SUN_DIR[2] / sl, 0.9];
  const paper = lin(PALETTE.paperMeadow);
  material.data.mgInk = [paper[0], paper[1], paper[2], 1 / 6];
  if (SLICE.on) writeSliceGrass(material as never);
  if (GROUND11.on) {
    material.data.g11Hero = [1, 0, 0, 0];
    material.data.g11Fld = [...G11_FIELD];
    if (SIM2A.on) material.data.s2Fill = [0, 0, 14, 42];
    g11BindField(material);
  }
  if (S2_ON) {
    material.data.s2Wave = [...SIM2A_WAVE];
    material.data.s2Band = [...SIM2A_BAND];
    material.data.s2Tint = [...SIM2A_TINT];
    material.data.s2Near = [...SIM2A_NEAR];
  }
  registerInkMaskMaterial(material);
  natFieldGrassSetup(material as never, (d) => onNatFieldCut?.(d));
  cachedGroundCoverMat = material;
  return material;
}

/**
 * Tiny 1-slot seed batch (+ MicroScatter 2-slot seed) sharing the exact GroundCover material and instance layout
 * so Wave A compiles the grass & micro-scatter pipelines before heavy scatter attaches in Stage 2.
 */
export function createGroundCoverSeed(parent: Container3D): { dispose(): void } {
  const mat = getOrCreateGroundCoverMaterial();
  cachedSeedClumpGeo ??= buildLushClump(11 * 31 + 7, { blades: 14, height: 0.54, spread: 0.15 }).toGeometry();
  const batch = new BatchedMesh3D({
    size: 1,
    cull: 'gpu',
    instanceData: {
      mgTint: { value: [0.1, 0.45, 0.06, 0], type: 'vec4<f32>' },
      mgParam: { value: [0.5, 1, 1, 0], type: 'vec4<f32>' },
      ...(GROUND11.on
        ? {
            g11Fade: { value: [-2, -1, 1e4, 2e4], type: 'vec4<f32>' },
            g11Look: { value: [0, 0, 1, 0], type: 'vec4<f32>' },
          }
        : {}),
    },
    label: 'meadow-groundcover-seed',
    parent,
  });
  batch.setGeometryAt(0, cachedSeedClumpGeo);
  batch.setMaterialAt(0, mat);
  const m = new Matrix4();
  m.makeScale(0.001, 0.001, 0.001);
  m.setPosition({ x: 0, y: sampleMeadowHeight(0, 28) - 2, z: 28 });
  batch.setMatrixAt(0, m);
  batch.setInstanceDataAt(0, 'mgTint', 0.1, 0.45, 0.06, 0.55);
  batch.setInstanceDataAt(0, 'mgParam', 0, 1, 1, KIND.grass);
  batch.setPassesAt(0, RenderPassBit.OPAQUE);
  batch.setVisibleAt(0, true);
  batch.instanceData.update();
  const microSeed = createMicroScatterSeed(parent);
  return {
    dispose() {
      microSeed.dispose();
      batch.removeFromParent();
      batch.destroy({ geometry: false, material: false });
    },
  };
}

/** Every placed flower as (x, z, class) triples, filled by buildMeadowGroundCover; 1 m grid for lookups. */
const flowerSpots: number[] = [];
const flowerGrid = new Map<number, number[]>();
const cellKey = (ix: number, iz: number) => (ix + 512) * 1024 + (iz + 512);

/**
 * Nearest placed flower within `r` m of (x, z): its index (for cooldowns), or -1. Read its class with
 * `flowerClassAt`. Module-level on purpose: the frozen `*Handles` interfaces gain no members.
 */
export function flowerNear(x: number, z: number, r: number): number {
  let best = -1;
  let bd = r * r;
  const x0 = Math.floor(x - r), x1 = Math.floor(x + r);
  const z0 = Math.floor(z - r), z1 = Math.floor(z + r);
  for (let ix = x0; ix <= x1; ix++) {
    for (let iz = z0; iz <= z1; iz++) {
      const cell = flowerGrid.get(cellKey(ix, iz));
      if (!cell) continue;
      for (const i of cell) {
        const dx = flowerSpots[i * 3] - x, dz = flowerSpots[i * 3 + 1] - z;
        const d2 = dx * dx + dz * dz;
        if (d2 < bd) {
          bd = d2;
          best = i;
        }
      }
    }
  }
  return best;
}

/** Class (FLOWER_CLASS) of flower `i` from `flowerNear`. */
export function flowerClassAt(i: number): number {
  return flowerSpots[i * 3 + 2];
}

/**
 * LOD eye override: PortalSystem sets `eye` to the exit portal's feed camera position while the portal shows
 * the meadow, and resets it to null otherwise.
 */
export const groundCoverLodEye: { eye: { x: number; y: number; z: number } | null } = { eye: null };

export function buildMeadowGroundCover(root: Container3D): GroundCoverHandles {
  const { geos, triCounts } = getGroundCoverGeos();
  const buf = cachedWorkerBuffers ?? computeGroundCoverBuffers(makeWorkerInput());
  cachedWorkerBuffers = null;

  let reachTris = 0;
  for (let g = 0; g < GC_GEO_COUNT; g++) {
    reachTris += buf.reachGeoCounts[g] * (triCounts[g] ?? 0);
  }
  const trisByKind = [0, 0, 0, 0, 0];
  for (let k = 0; k < 5; k++) {
    let sum = 0;
    const base = k * GC_GEO_COUNT;
    for (let g = 0; g < GC_GEO_COUNT; g++) {
      sum += buf.geoByKindCounts[base + g] * (triCounts[g] ?? 0);
    }
    trisByKind[k] = sum;
  }
  buf.counts.reachTris = reachTris;
  buf.counts.trisGrass = trisByKind[GC_KIND.grass];
  buf.counts.trisWheat = trisByKind[GC_KIND.wheat];
  buf.counts.trisTuft = trisByKind[GC_KIND.tuft];
  buf.counts.trisFlower = trisByKind[GC_KIND.flower];
  buf.counts.trisFar = trisByKind[GC_KIND.far];
  buf.counts.tris =
    buf.counts.trisGrass + buf.counts.trisWheat + buf.counts.trisTuft + buf.counts.trisFlower + buf.counts.trisFar;

  flowerSpots.length = 0;
  flowerGrid.clear();
  for (let k = 0; k < buf.flowerSpots.length; k += 3) {
    const x = buf.flowerSpots[k];
    const z = buf.flowerSpots[k + 1];
    const cls = buf.flowerSpots[k + 2];
    const i = flowerSpots.length / 3;
    flowerSpots.push(x, z, cls);
    const key = cellKey(Math.floor(x), Math.floor(z));
    const cell = flowerGrid.get(key);
    if (cell) cell.push(i);
    else flowerGrid.set(key, [i]);
  }

  const material = getOrCreateGroundCoverMaterial();
  const lastSwipe: SwipeRecord = { ...WIND.swipe };
  const prevSwipe: SwipeRecord = { t: -1e9, x: 0, y: 0, z: 0, yaw: 0 };
  const writeSwipe = (u: Float32Array, S: ReturnType<typeof meadowSwipe>) => {
    u[0] = S ? S.x : 0;
    u[1] = S ? S.z : 0;
    u[2] = S ? S.age : 99;
    u[3] = S ? S.yaw : 0;
  };

  const N = buf.totalN;
  const farTuftStart = buf.farTuftStart;
  const nonFarCells = buf.nonFarCells;
  const farCells = buf.farCells;
  const counts = buf.counts;

  const batch = new BatchedMesh3D({
    size: Math.max(1, N),
    cull: 'gpu',
    instanceData: {
      mgTint: { value: [0.1, 0.45, 0.06, 0], type: 'vec4<f32>' },
      mgParam: { value: [0.5, 1, 1, 0], type: 'vec4<f32>' },
      ...(GROUND11.on
        ? {
            g11Fade: { value: [-2, -1, 1e4, 2e4], type: 'vec4<f32>' },
            g11Look: { value: [0, 0, 1, 0], type: 'vec4<f32>' },
          }
        : {}),
    },
    label: 'meadow-groundcover',
    parent: root,
  });

  const lodX = buf.x;
  const lodY = buf.y;
  const lodZ = buf.z;
  const lodIn2 = buf.in2;
  const lodCut2 = new Float32Array(N);
  const g11FarCutVal = new Float32Array(Math.max(0, N - farTuftStart));
  for (let i = 0; i < N; i++) {
    if (i >= farTuftStart) g11FarCutVal[i - farTuftStart] = buf.cut2[i];
    lodCut2[i] = GROUND11.on && i >= farTuftStart ? -1 : buf.cut2[i];
  }
  const prevVis = new Uint8Array(N);
  const slotBound = new Uint8Array(N);

  const m = new Matrix4();
  const tiltM = new Matrix4();
  let anyBound = false;
  const bindSlot = (i: number): void => {
    if (slotBound[i]) return;
    slotBound[i] = 1;
    anyBound = true;
    batch.setGeometryAt(i, geos[buf.geoIdx[i]]);
    batch.setMaterialAt(i, material);
    const sc = buf.scale[i];
    m.makeRotationY(buf.rot[i]);
    m.scale({ x: sc, y: sc, z: sc });
    const tilt = buf.tilt[i];
    if (tilt) {
      tiltM.makeRotationAxis({ x: buf.tz[i], y: 0, z: -buf.tx[i] }, tilt);
      m.premultiply(tiltM);
    }
    m.setPosition({ x: lodX[i], y: lodY[i], z: lodZ[i] });
    batch.setMatrixAt(i, m);
    batch.setInstanceDataAt(i, 'mgTint', buf.gr[i], buf.gg[i], buf.gb[i], buf.hue[i]);
    batch.setInstanceDataAt(i, 'mgParam', buf.rank[i], buf.stiff[i], buf.value[i], buf.kind[i]);
    batch.setPassesAt(i, RenderPassBit.OPAQUE);
  };

  if (N > 0) {
    bindSlot(0);
    batch.setVisibleAt(0, true);
    prevVis[0] = 1;
    anyBound = false;
    batch.instanceData.update();
  }

  if (SLICE.on) (globalThis as unknown as Record<string, unknown>).__n9GrassCounts = counts;

  let lastX = Infinity;
  let lastY = Infinity;
  let lastZ = Infinity;
  let shown = 0;
  let g11On = GROUND11.on;
  const runCells = (cells: typeof nonFarCells, cam: { x: number; y: number; z: number }): number => {
    let n = 0;
    for (let c = 0; c < cells.length; c++) {
      const cell = cells[c];
      const cx0 = cam.x < cell.minX ? cell.minX - cam.x : cam.x > cell.maxX ? cam.x - cell.maxX : 0;
      const cy0 = cam.y < cell.minY ? cell.minY - cam.y : cam.y > cell.maxY ? cam.y - cell.maxY : 0;
      const cz0 = cam.z < cell.minZ ? cell.minZ - cam.z : cam.z > cell.maxZ ? cam.z - cell.maxZ : 0;
      if (cx0 * cx0 + cy0 * cy0 + cz0 * cz0 >= cell.maxCut2) {
        if (cell.shownCount > 0) {
          for (let i = cell.start; i < cell.end; i++) {
            if (prevVis[i] !== 0) {
              prevVis[i] = 0;
              batch.setVisibleAt(i, false);
            }
          }
          cell.shownCount = 0;
        }
        continue;
      }
      let cellShown = 0;
      for (let i = cell.start; i < cell.end; i++) {
        const dx = lodX[i] - cam.x;
        const dy = lodY[i] - cam.y;
        const dz = lodZ[i] - cam.z;
        const d2 = dx * dx + dy * dy + dz * dz;
        const vis = d2 < lodCut2[i] && d2 > lodIn2[i] ? 1 : 0;
        if (vis !== prevVis[i]) {
          if (vis === 1 && !slotBound[i]) bindSlot(i);
          prevVis[i] = vis;
          batch.setVisibleAt(i, vis === 1);
        }
        if (vis) cellShown++;
      }
      cell.shownCount = cellShown;
      n += cellShown;
    }
    return n;
  };
  const lodPass = () => {
    const cam =
      groundCoverLodEye.eye ??
      (batch as unknown as { _view3d?: { camera?: { position: { x: number; y: number; z: number } } } | null })._view3d
        ?.camera?.position ??
      { x: CAMERA_BUS.pos[0], y: CAMERA_BUS.pos[1], z: CAMERA_BUS.pos[2] };
    const dx0 = cam.x - lastX;
    const dy0 = cam.y - lastY;
    const dz0 = cam.z - lastZ;
    if (dx0 * dx0 + dy0 * dy0 + dz0 * dz0 < LOD_STEP * LOD_STEP) return;
    lastX = cam.x;
    lastY = cam.y;
    lastZ = cam.z;
    let n = runCells(nonFarCells, cam);
    if (!g11On) n += runCells(farCells, cam);
    if (anyBound) {
      anyBound = false;
      batch.instanceData.update();
    }
    shown = n;
  };
  let hydrateSlot = 0;
  registerFoliageSync(
    () => {
      lastX = Infinity;
      lodPass();
    },
    (budget: number) => {
      const limit = Math.max(1, budget) * 120;
      let count = 0;
      while (hydrateSlot < farTuftStart && count < limit) {
        const i = hydrateSlot++;
        if (!slotBound[i]) {
          bindSlot(i);
          batch.setVisibleAt(i, false);
          count++;
        }
      }
      if (anyBound) {
        anyBound = false;
        batch.instanceData.update();
      }
      return farTuftStart - hydrateSlot;
    },
  );
  onNatFieldCut = (d) => {
    const v = Math.max(0, d - LOD_BAND) ** 2;
    for (let i = farTuftStart; i < N; i++) lodIn2[i] = v;
    lastX = Infinity;
  };
  buildMicroScatter(root, groundCoverLodEye);
  attachDungeonScatter(root);

  const lawn: LawnSamples = { x: buf.lawnX, z: buf.lawnZ, r: buf.lawnR, g: buf.lawnG, b: buf.lawnB };
  const tiers: GroundTiers11 | null = GROUND11.on
    ? buildGroundTiers11(root, material, lawn, groundCoverLodEye, flowerNear, buf.tiers11)
    : null;
  if (tiers) {
    (globalThis as unknown as Record<string, unknown>).__ground11 = {
      tiers,
      counts: tiers.counts,
      set(on: boolean) {
        g11On = on;
        tiers.set(on);
        for (let i = farTuftStart; i < N; i++) {
          lodCut2[i] = on ? -1 : g11FarCutVal[i - farTuftStart];
          if (on && prevVis[i] !== 0) {
            prevVis[i] = 0;
            batch.setVisibleAt(i, false);
          }
        }
        if (on) for (const c of farCells) c.shownCount = 0;
        const f = material.data.g11Fld as Float32Array;
        for (let k = 0; k < 4; k++) f[k] = on ? G11_FIELD[k] : 0;
        lastX = Infinity;
      },
    };
  }
  if (GROUND11.on && SIM2A.on && tiers) {
    const s2Handle = {
      on: true,
      set(on: boolean) {
        const w = material.data.s2Wave as Float32Array | undefined;
        if (w) {
          for (let k = 0; k < 4; k++) w[k] = on ? SIM2A_WAVE[k] : 0;
          material.update();
        }
        sim2aTerrainSet(on);
        tiers.setSim2a(on);
        s2Handle.on = on;
      },
      /** The wind bands only (old clumps, tiers, terrain; the fill stays): GPU A/B of the bands. */
      bands(on: boolean) {
        for (const m of [material, tiers.material]) {
          const w = m.data.s2Wave as Float32Array | undefined;
          if (!w) continue;
          for (let k = 0; k < 4; k++) w[k] = on ? SIM2A_WAVE[k] : 0;
          m.update();
        }
        sim2aTerrainSet(on);
      },
    };
    (globalThis as unknown as Record<string, unknown>).__sim2a = s2Handle;
  }

  return {
    material,
    batch,
    counts,
    lodShown: () => shown,
    update() {
      lodPass();
      const w = material.data.mgWind as Float32Array;
      w[0] = WIND.dirX;
      w[1] = WIND.dirZ;
      w[2] = WIND.gustCoord;
      w[3] = WIND.time;
      const fieldParts = g11On && g11FieldOn();
      const p = material.data.mgPlayer as Float32Array;
      p[0] = WIND.playerX;
      p[1] = fieldParts ? -999 : WIND.playerY;
      p[2] = WIND.playerZ;
      for (let i = 0; i < SNAIL_SLOTS; i++) {
        const u = material.data[`mgSnail${i}`] as Float32Array;
        const sn = fieldParts ? undefined : WIND.snails[i];
        u[0] = sn ? sn.x : 0;
        u[1] = sn ? sn.y : -999;
        u[2] = sn ? sn.z : 0;
      }
      if (WIND.swipe.t !== lastSwipe.t) {
        Object.assign(prevSwipe, WIND.swipe.t < -1e8 ? WIND.swipe : lastSwipe);
        Object.assign(lastSwipe, WIND.swipe);
      }
      writeSwipe(material.data.mgSwipe as Float32Array, fieldParts ? null : meadowSwipe());
      writeSwipe(material.data.mgSwipe2 as Float32Array, fieldParts ? null : meadowSwipe(prevSwipe));
      material.update();
      tiers?.sync(material);
      updateSpringWater();
    },
  };
}
