import { Container3D, Geometry3D, Mesh3D, type ShaderBit } from '@pixi/3d';
import {
  MeshBuilder,
  createSimplexNoise3D,
  hexToLinear,
  makeRng,
  poissonDisk2D,
  type RGBA,
} from '../../../geometry/kit/index.ts';
import { makeToon } from '../../../look/materials';
import { PALETTE } from '../../../look/palette';
import { pathCenterX, sampleMeadowHeight } from '../../Heightfield';
import { GREEN, pathDistance, plazaBlocked, plazaWear } from './meadowPatches';
import { streamNearest } from './seamsW5';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { makeSliceFlagstones } from '../../../look/pbr/sliceHooks';
import { buildHeroAmber } from '../../../look/pbr/runeSlab';

/**
 * (wave 5 M2, lead + stream) The ford where the stream (route C) crosses the path near (3.76, 20.6): three stepping
 * stones in the water, in the F1 flagstone style but standing proud (tops 0.10-0.15 m above the water), in a slight
 * zigzag across the channel. Water y there = sampleMeadowHeight + 0.06 (stream's ribbon). `stream` reads this list
 * (read-only) for its foam rings and flow breaks. r = footprint radius (m), topY = world y of the stone top.
 */
const FORD_LAYOUT: readonly (readonly [number, number, number, number])[] = [
  // [across-stream offset from the centre line (m, +z), along-stream offset (m, +x), radius, top above the water]
  [-0.37, -0.24, 0.25, 0.13],
  [0.02, 0.2, 0.22, 0.11],
  [0.4, -0.24, 0.24, 0.14],
];
function fordStones(): { x: number; z: number; r: number; topY: number }[] {
  const zc = 20.58; // the stream centre line where the path centre crosses it
  return FORD_LAYOUT.map(([a, s, r, top]) => {
    const z = zc + a;
    const x = pathCenterX(z) + s;
    return { x, z, r, topY: sampleMeadowHeight(x, z) + 0.06 + top };
  });
}
export const FORD_STONES: ReadonlyArray<{ x: number; z: number; r: number; topY: number }> = fordStones();
/** Path slabs whose centre is this close to the water edge are left out (the ford replaces them). */
const FORD_HIDE = 0.1;
/** Path slabs whose centre is within this of the water edge sit a little lower (tops at or under the water line). */
const FORD_SINK = 0.8;

/**
 * Mossy flagstone path (owner: meadow). Irregular hand-cut slabs from a gapped Voronoi tiling along the
 * winding path: domed, slightly tilted, worn pale tops, darker rounded edges, moss creeping in from the
 * joints, a dark skirt sinking into the carved mortar (the terrain under the path is painted as dark
 * mossy earth). One merged mesh, one draw, no outline (art bible), no cast shadow.
 */

export interface PathStoneOptions {
  /** Path z range covered (path runs z 38 -> -26). */
  zMin?: number;
  zMax?: number;
  seed?: number;
}

type V2 = [number, number];
const sstep = (e0: number, e1: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};
const mixC = (a: readonly number[], b: readonly number[], t: number): RGBA => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
  1,
];
const scaleC = (a: readonly number[], s: number): RGBA => [a[0] * s, a[1] * s, a[2] * s, 1];

/** Half-width of the stone band (m from the path centre) where slabs are always laid. */
export const STONE_CORE = 1.1;
/** Beyond this no slab is laid. */
export const STONE_EDGE = 1.75;

/** Clip a convex polygon by the half-plane dot(p - o, n) <= 0. */
function clipHalfPlane(poly: V2[], ox: number, oz: number, nx: number, nz: number): V2[] {
  const out: V2[] = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    const da = (a[0] - ox) * nx + (a[1] - oz) * nz;
    const db = (b[0] - ox) * nx + (b[1] - oz) * nz;
    if (da <= 0) out.push(a);
    if ((da <= 0) !== (db <= 0)) {
      const t = da / (da - db);
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
  }
  return out;
}

function chaikin(poly: V2[]): V2[] {
  const out: V2[] = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    out.push([a[0] * 0.75 + b[0] * 0.25, a[1] * 0.75 + b[1] * 0.25]);
    out.push([a[0] * 0.25 + b[0] * 0.75, a[1] * 0.25 + b[1] * 0.75]);
  }
  return out;
}

function resample(poly: V2[], n: number): V2[] {
  const cum = [0];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    const dx = b[0] - a[0], dz = b[1] - a[1];
    cum.push(cum[i] + Math.sqrt(dx * dx + dz * dz));
  }
  const total = cum[cum.length - 1];
  const out: V2[] = [];
  let seg = 0;
  for (let k = 0; k < n; k++) {
    const d = (k / n) * total;
    while (seg < poly.length - 1 && cum[seg + 1] < d) seg++;
    const a = poly[seg], b = poly[(seg + 1) % poly.length];
    const t = (d - cum[seg]) / Math.max(1e-9, cum[seg + 1] - cum[seg]);
    out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
  }
  return out;
}

/** Mean slab radius (m); the size field scales it from about 0.36 (cobbles) to 0.62 (big slabs). */
const SLAB_R = 0.46;
const nSize = createSimplexNoise3D(6204);
/** Slab-size field: stretches of big slabs and stretches of small cobbles along the path (density, 0.55..1.65). */
const sizeDensity = (x: number, z: number) => 0.55 + 1.1 * sstep(-0.35, 0.35, nSize(x * 0.55, 2.1, z * 0.55));
const hash2 = (x: number, z: number) => {
  const h = Math.sin(x * 12.9898 + z * 78.233) * 43758.5453;
  return h - Math.floor(h);
};
/** Share of the core slabs that are missing (grass grows in the gap). */
const MISSING = 0.06;

interface PathLayout {
  seeds: [number, number][];
  /** Centres of missing slabs in the middle of the path (MeadowGroundCover puts grass there). */
  gaps: V2[];
}
const layouts = new Map<string, PathLayout>();

/** Keep probability of the slab at (x, z): edge falloff and feathered run ends. */
function slabKeep(x: number, z: number, zMin: number, zMax: number): number {
  const pd = pathDistance(x, z);
  const endFade = sstep(zMin, zMin + 1.6, z) * (1 - sstep(zMax - 2, zMax, z));
  return (1 - sstep(STONE_CORE, STONE_EDGE, pd)) * endFade;
}

function pathLayout(zMin: number, zMax: number, seed: number): PathLayout {
  const k = `${zMin},${zMax},${seed}`;
  const hit = layouts.get(k);
  if (hit) return hit;
  // Seeds fill a band wider than the laid stones so edge cells are still bounded by neighbours; the size
  // field scales the Poisson radius (big slabs and small cobbles mixed along the run).
  const seeds = poissonDisk2D({
    bounds: [-9, zMin - 1.5, 9, zMax + 1.5],
    radius: SLAB_R,
    seed: seed + 1,
    densityScalesRadius: true,
    density: (x, z) => (pathDistance(x, z) < STONE_EDGE + 0.7 ? sizeDensity(x, z) : 0),
  });
  const gaps: V2[] = [];
  for (const [x, z] of seeds) {
    if (z < zMin || z > zMax) continue;
    const keep = slabKeep(x, z, zMin, zMax);
    if (keep > 0.95 && hash2(x, z) < MISSING) gaps.push([x, z]);
  }
  const out = { seeds, gaps };
  layouts.set(k, out);
  return out;
}

/** Centres of the missing slabs in the middle of the default path run (grass grows there). */
export function pathStoneGaps(): readonly V2[] {
  return pathLayout(-22, 37.5, 6201).gaps;
}

let jSeeds: V2[] | null = null;
const jGrid = new Map<number, number[]>();
const jKey = (gx: number, gz: number) => (gx + 512) * 1024 + (gz + 512);
function ensureJointGrid(): V2[] {
  if (!jSeeds) {
    jSeeds = pathLayout(-22, 37.5, 6201).seeds;
    for (let i = 0; i < jSeeds.length; i++) {
      const k = jKey(Math.floor(jSeeds[i][0]), Math.floor(jSeeds[i][1]));
      let l = jGrid.get(k);
      if (!l) jGrid.set(k, (l = []));
      l.push(i);
    }
  }
  return jSeeds;
}
/**
 * (wave 4 M1) 0..1 closeness to a slab joint (the bisector of the two nearest slab seeds of the default run):
 * 1 in the 7.5 cm gap, 0 a slab's width inside it. Pure function of position (it also builds the seed grid that
 * pathJointInfo reads). The near-F1 mortar overlay (MeadowTerrain) uses pathJointInfo, which knows the laid slabs.
 */
export function pathJointness(x: number, z: number): number {
  const seeds = ensureJointGrid();
  let d1 = 99, d2 = 99;
  const gx = Math.floor(x), gz = Math.floor(z);
  for (let i = gx - 1; i <= gx + 1; i++) {
    for (let j = gz - 1; j <= gz + 1; j++) {
      const l = jGrid.get(jKey(i, j));
      if (!l) continue;
      for (let li = 0; li < l.length; li++) {
        const s = seeds[l[li]];
        const dx = s[0] - x, dz = s[1] - z;
        const d = Math.sqrt(dx * dx + dz * dz);
        if (d < d1) { d2 = d1; d1 = d; } else if (d < d2) d2 = d;
      }
    }
  }
  return 1 - sstep(0.05, 0.2, d2 - d1);
}

/** Seed indices (default run) that got a slab; filled by buildPathStones. */
let laidSeeds: Set<number> | null = null;
const jointInfo = { joint: 0, interior: 0 };
/**
 * (wave 4 M1) Like pathJointness, but aware of the laid slabs (null before buildPathStones ran):
 * - joint: closeness to a joint that borders at least one laid slab (0 between two empty cells, so no net is drawn
 *   in the grass gaps and along the ragged path border);
 * - interior: 0..1 inside a laid slab's cell (the mortar overlay sinks under the slab there).
 * Returns a shared object: read it before the next call.
 */
export function pathJointInfo(x: number, z: number): { joint: number; interior: number } {
  const seeds = ensureJointGrid();
  let d1 = 99, d2 = 99, d3 = 99, i1 = -1, i2 = -1;
  const gx = Math.floor(x), gz = Math.floor(z);
  for (let i = gx - 1; i <= gx + 1; i++) {
    for (let j = gz - 1; j <= gz + 1; j++) {
      const l = jGrid.get(jKey(i, j));
      if (!l) continue;
      for (let li = 0; li < l.length; li++) {
        const si = l[li];
        const s = seeds[si];
        const dx = s[0] - x, dz = s[1] - z;
        const d = Math.sqrt(dx * dx + dz * dz);
        if (d < d1) { d3 = d2; d2 = d1; i2 = i1; d1 = d; i1 = si; }
        else if (d < d2) { d3 = d2; d2 = d; i2 = si; }
        else if (d < d3) d3 = d;
      }
    }
  }
  // the slabs are rounded: near a three-cell corner the slab does not reach, so the interior ends earlier there
  const inner = sstep(0.05, 0.2, d2 - d1) * sstep(0.12, 0.42, d3 - d1);
  const l1 = !laidSeeds || laidSeeds.has(i1), l2 = !laidSeeds || laidSeeds.has(i2);
  jointInfo.joint = l1 || l2 ? 1 - inner : 0;
  jointInfo.interior = laidSeeds && l1 ? inner : 0;
  return jointInfo;
}

let jointCache: V2[] | null = null;
/**
 * Points in the joints between two core slabs of the default run (wave 3 M2): the midpoint of two neighbouring seeds
 * when no third seed is nearer, so it lies on their shared cell edge. MeadowGroundCover grows small tufts in some.
 * Both slabs are core slabs (not missing, keep >= 0.9), so they are laid in almost every case.
 */
export function pathStoneJoints(): readonly V2[] {
  if (jointCache) return jointCache;
  const zMin = -22, zMax = 37.5;
  const { seeds } = pathLayout(zMin, zMax, 6201);
  const C = 1.0;
  const grid = new Map<number, number[]>();
  const gKey = (gx: number, gz: number) => (gx + 512) * 1024 + (gz + 512);
  for (let i = 0; i < seeds.length; i++) {
    const k = gKey(Math.floor(seeds[i][0] / C), Math.floor(seeds[i][1] / C));
    let arr = grid.get(k);
    if (!arr) grid.set(k, (arr = []));
    arr.push(i);
  }
  const near = (x: number, z: number, out: number[]) => {
    out.length = 0;
    const gx = Math.floor(x / C), gz = Math.floor(z / C);
    for (let ix = gx - 1; ix <= gx + 1; ix++) {
      for (let iz = gz - 1; iz <= gz + 1; iz++) {
        const arr = grid.get(gKey(ix, iz));
        if (arr) out.push(...arr);
      }
    }
    return out;
  };
  const core = (x: number, z: number) =>
    z >= zMin && z <= zMax && hash2(x, z) >= MISSING && slabKeep(x, z, zMin, zMax) >= 0.9;
  const out: V2[] = [];
  const nA: number[] = [], nM: number[] = [];
  for (let i = 0; i < seeds.length; i++) {
    const [ax, az] = seeds[i];
    if (!core(ax, az)) continue;
    for (const j of near(ax, az, nA)) {
      if (j <= i) continue;
      const [bx, bz] = seeds[j];
      const dx = bx - ax, dz = bz - az;
      const d = Math.sqrt(dx * dx + dz * dz);
      if (d > 1.3 || !core(bx, bz)) continue;
      const mx = (ax + bx) / 2, mz = (az + bz) / 2;
      const halfLim = d / 2 - 0.02;
      const halfLim2 = halfLim * halfLim;
      let shared = true;
      for (const k of near(mx, mz, nM)) {
        if (k === i || k === j) continue;
        const kx = seeds[k][0] - mx, kz = seeds[k][1] - mz;
        if (kx * kx + kz * kz < halfLim2) {
          shared = false;
          break;
        }
      }
      if (shared) out.push([mx, mz]);
    }
  }
  jointCache = out;
  return out;
}

/**
 * (wave 4 M2, lead) Camera-distance fade of the near-F1 slab retone (z > 24): dark near the eye, the un-retoned look
 * past ~8 m, so F1 keeps its separated near slabs and F3's far path (z 24-37, 9+ m away) keeps its value recession.
 * colors1 holds the per-vertex ratio un-retoned / retoned colour (1 elsewhere); the ratio multiplies the albedo,
 * which the vertex colour bit also multiplies, so the bit order does not matter. Fragment only, no extra draw.
 */
const pathFadeBit: ShaderBit = {
  name: 'naturePathFade',
  attributes: { aColor1: 'float32x4' },
  interStage: { pfRatio: 'vec4<f32>' },
  gpu: {
    vertex: { end: /* wgsl */ `output.pfRatio = input.aColor1;` },
    fragment: {
      material: /* wgsl */ `
  {
    let pfD = distance(camera.uCameraPosition.xyz, input.vPosition);
    albedo *= mix(vec3<f32>(1.0), input.pfRatio.rgb, smoothstep(6.5, 9.5, pfD));
  }
`,
    },
  },
};

const ratio = (b: number, a: number): number => (a > 1e-4 ? b / a : 1);

export function buildPathStones(root: Container3D, opts: PathStoneOptions = {}): Mesh3D {
  const zMin = opts.zMin ?? -22;
  const zMax = opts.zMax ?? 37.5;
  const rng = makeRng(opts.seed ?? 6201);
  const nMoss = createSimplexNoise3D(6202);
  const nWear = createSimplexNoise3D(6203);

  const { seeds } = pathLayout(zMin, zMax, opts.seed ?? 6201);
  const isDefaultRun = zMin === -22 && zMax === 37.5 && (opts.seed ?? 6201) === 6201;
  const laidHere = new Set<number>();

  // spatial hash for neighbour lookups
  const CELL = 1.6;
  const grid = new Map<number, number[]>();
  const key = (cx: number, cz: number) => (cx + 512) * 1024 + (cz + 512);
  for (let i = 0; i < seeds.length; i++) {
    const k = key(Math.floor(seeds[i][0] / CELL), Math.floor(seeds[i][1] / CELL));
    let arr = grid.get(k);
    if (!arr) grid.set(k, (arr = []));
    arr.push(i);
  }

  const STONE = [
    hexToLinear(PALETTE.stoneLight),
    hexToLinear(PALETTE.stoneMid),
    mixC(hexToLinear(PALETTE.stoneMid), hexToLinear(PALETTE.pathMid), 0.45),
    mixC(hexToLinear(PALETTE.stoneMid), hexToLinear(PALETTE.stoneCool), 0.55),
    mixC(hexToLinear(PALETTE.stoneLight), hexToLinear(PALETTE.cliffRock), 0.5),
  ];
  const MOSS = mixC(GREEN.moss, GREEN.deep, 0.5);
  const MOSS_LIGHT = mixC(GREEN.moss, GREEN.light, 0.35);
  const JOINT = mixC(scaleC(GREEN.earth, 0.3), scaleC(GREEN.deep, 0.7), 0.4);

  const b = new MeshBuilder();
  // (wave 4 M2) retone fade: [vertex index, ratio r, g, b] per retoned slab vertex
  const fadeAt: number[] = [];
  const N = 14;
  const GAP = 0.075;
  let laid = 0;

  for (let si = 0; si < seeds.length; si++) {
    const [sx, sz] = seeds[si];
    if (sz < zMin || sz > zMax) continue;
    const pd = pathDistance(sx, sz);
    // edge falloff + missing slabs (hashed, so MeadowGroundCover finds the same gaps); feather both ends
    if (hash2(sx, sz) < MISSING || rng() > slabKeep(sx, sz, zMin, zMax) * 0.97) continue;

    // Voronoi cell: circle clipped by each neighbour's bisector (offset by half the joint width)
    let poly: V2[] = [];
    // generous circle: the neighbours' bisectors shape the slab, so Poisson holes still get covered
    const R0 = (SLAB_R / Math.sqrt(sizeDensity(sx, sz))) * 1.5;
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2;
      poly.push([sx + Math.cos(a) * R0, sz + Math.sin(a) * R0]);
    }
    const gx = Math.floor(sx / CELL), gz = Math.floor(sz / CELL);
    for (let ix = gx - 1; ix <= gx + 1; ix++) {
      for (let iz = gz - 1; iz <= gz + 1; iz++) {
        const arr = grid.get(key(ix, iz));
        if (!arr) continue;
        for (let li = 0; li < arr.length; li++) {
          const j = arr[li];
          if (j === si) continue;
          const [nx, nz] = seeds[j];
          const dx = nx - sx, dz = nz - sz;
          const d2 = dx * dx + dz * dz;
          if (d2 > 2.25 || d2 < 1e-12) continue;
          const d = Math.sqrt(d2);
          const ux = dx / d, uz = dz / d;
          const half = d / 2 - GAP / 2;
          poly = clipHalfPlane(poly, sx + ux * half, sz + uz * half, ux, uz);
          if (poly.length < 3) break;
        }
      }
    }
    if (poly.length < 3) continue;
    let pts = resample(chaikin(poly), N);
    // centroid + area
    let cx = 0, cz = 0, area = 0;
    for (let i = 0; i < N; i++) {
      const a = pts[i], c = pts[(i + 1) % N];
      const cr = a[0] * c[1] - c[0] * a[1];
      area += cr;
      cx += (a[0] + c[0]) * cr;
      cz += (a[1] + c[1]) * cr;
    }
    area /= 2;
    if (Math.abs(area) < 0.035) continue;
    cx /= 6 * area;
    cz /= 6 * area;
    // orientation: clockwise in (x, z) so fan triangles face +Y
    if (area > 0) pts = pts.reverse();
    // hand-cut irregularity: pull outline points inward a little (never into the joint)
    pts = pts.map(([x, z]) => {
      const k = 1 - 0.045 * (0.5 + 0.5 * nWear(x * 6.0, 1.3, z * 6.0));
      return [cx + (x - cx) * k, cz + (z - cz) * k] as V2;
    });

    // slab look: wide value range, a few dark mossy slabs; some slabs sunk into the turf (more at the edges)
    const base = rng.pick(STONE);
    // value: a slow field groups darker runs of slabs; a quarter of the slabs are dark weathered stones
    const runDark = sstep(0.1, 0.5, nWear(sx * 0.18, 7.7, sz * 0.18));
    // (wave 3 M2: wider value range, so the run no longer reads as one pale sticker colour; same rng call count)
    // (lead, M1 gate) the retone starts at z 24: darker slabs at z 16-24 broke the value recession of the F3 path
    const nearF1 = sstep(24, 28, sz);
    // (wave 4 M2, lead) camera-distance fade of the retone: the slabs keep their un-retoned look too (suffix B), and
    // the shader (pathFadeBit) turns the retoned colour back into it past ~8 m from the eye. Same rng draws as before.
    const dr = rng();
    const darkSlab = dr < 0.2 + 0.24 * runDark + 0.14 * nearF1;
    const darkSlabB = dr < 0.2 + 0.24 * runDark;
    const vu = rng();
    const val0 = darkSlab ? 0.36 + 0.2 * vu : 0.6 + 0.42 * vu;
    const val0B = darkSlabB ? 0.36 + 0.2 * vu : 0.6 + 0.42 * vu;
    // (wave 4 M1) the near F1 run (z > ~16; F3 sees it in its background, darker): a wider value range, warmer / cooler slabs and
    // darker bevels and joints, so the slabs separate from each other at the 0.625 m terrain grid (the mortar paint
    // cannot get finer). Same rng call count: the draws above are only remapped.
    // (wave 4 M2) F4 framing: the last slabs in front of the F4 eye (z -22..-16) darker and mossier, like the dirt fan
    // vignette (MeadowTerrain), so the lit threshold under the arch is the lightest shape in the lower frame
    const nearF4 = sstep(-22.4, -19.6, sz) * (1 - sstep(-15.5, -13.5, sz));
    const val = (val0 + ((darkSlab ? val0 * 0.75 : 0.42 + (val0 - 0.6) * 1.75) - val0) * nearF1) * (1 - 0.32 * nearF4);
    const valB = val0B * (1 - 0.32 * nearF4);
    // temperature: warm sandy slabs vs cool blue-grey ones
    const temp = rng.range(-1, 1);
    const tw = Math.max(0, temp) * (0.17 + 0.08 * nearF1);
    const tc = Math.max(0, -temp) * (0.17 + 0.08 * nearF1);
    const stoneC: RGBA = [base[0] * val * (1 + tw - tc * 0.6), base[1] * val * (1 + tw * 0.2 - tc * 0.2), base[2] * val * (1 - tw * 0.9 + tc), 1];
    const worn = mixC(stoneC, scaleC(hexToLinear(PALETTE.stoneLight), 0.94), darkSlab ? 0.06 : 0.13);
    const twB = Math.max(0, temp) * 0.17;
    const tcB = Math.max(0, -temp) * 0.17;
    const stoneB: RGBA = [base[0] * valB * (1 + twB - tcB * 0.6), base[1] * valB * (1 + twB * 0.2 - tcB * 0.2), base[2] * valB * (1 - twB * 0.9 + tcB), 1];
    const wornB = mixC(stoneB, scaleC(hexToLinear(PALETTE.stoneLight), 0.94), darkSlabB ? 0.06 : 0.13);
    const edgeK = sstep(0.5, STONE_EDGE, pd);
    const sunk = rng() < 0.18 + 0.45 * edgeK;
    const tilt = sunk ? 0.07 : 0.035;
    const tiltX = rng.spread(tilt), tiltZ = rng.spread(tilt);
    const lift0 = sunk ? rng.range(-0.025, 0.012) : rng.range(0.035, 0.055);
    const dome = rng.range(0.006, 0.016);
    const mossBase = sstep(0.5, 1.5, pd) * 0.75 + rng.range(0, 0.45) + (sunk ? 0.25 : 0) + 0.25 * nearF4;
    const mossy = mossBase + (darkSlab ? 0.35 : 0);
    const mossyB = mossBase + (darkSlabB ? 0.35 : 0);
    // (wave 5 M2) the ford: slabs in the water are left out, slabs on the bank sink under the water line. After all
    // of this slab's rng draws, so the slabs elsewhere keep their look.
    const sh = streamNearest(cx, cz);
    const wetD = sh ? sh.d - sh.hw : 99;
    if (wetD < FORD_HIDE) continue;
    const lift = wetD < FORD_SINK ? Math.min(lift0, 0.03) : lift0;
    const heightAt = (x: number, z: number, k: number) =>
      sampleMeadowHeight(x, z) + lift + tiltX * (x - cx) + tiltZ * (z - cz) + dome * k + nWear(x * 9, 4.2, z * 9) * 0.004;
    const mossAt = (x: number, z: number, edge: number, my = mossy) => {
      const n = nMoss(x * 3.2, 0.7, z * 3.2) * 0.5 + 0.5;
      return sstep(0.55, 0.85, n * 0.75 + edge * 0.5 + my * 0.45);
    };
    // a retoned vertex records its fade ratio (un-retoned / retoned colour) for colors1
    const addV = (x: number, y: number, z: number, u: number, v: number, col: RGBA, colB: RGBA): number => {
      const idx = b.addVertex(x, y, z, 0, 1, 0, u, v, col);
      if (nearF1 > 0) fadeAt.push(idx, ratio(colB[0], col[0]), ratio(colB[1], col[1]), ratio(colB[2], col[2]));
      return idx;
    };

    const c0 = addV(cx, heightAt(cx, cz, 1), cz, 0.5, 0.5, worn, wornB);
    const ring = (s: number, dy: (x: number, z: number) => number, col: (x: number, z: number) => RGBA, colB: (x: number, z: number) => RGBA): number => {
      const start = b.vertexCount;
      for (let i = 0; i < N; i++) {
        const x = cx + (pts[i][0] - cx) * s;
        const z = cz + (pts[i][1] - cz) * s;
        addV(x, dy(x, z), z, 0, 0, col(x, z), colB(x, z));
      }
      return start;
    };
    const r1 = ring(0.55, (x, z) => heightAt(x, z, 0.7), (x, z) => mixC(worn, MOSS_LIGHT, mossAt(x, z, -0.3) * 0.5),
      (x, z) => mixC(wornB, MOSS_LIGHT, mossAt(x, z, -0.3, mossyB) * 0.5));
    const r2 = ring(0.93 - 0.04 * nearF1, (x, z) => heightAt(x, z, 0.15), (x, z) => mixC(stoneC, MOSS, mossAt(x, z, 0.1) * 0.8),
      (x, z) => mixC(stoneB, MOSS, mossAt(x, z, 0.1, mossyB) * 0.8));
    const r3 = ring(1.0, (x, z) => heightAt(x, z, 0) - 0.03, (x, z) => mixC(scaleC(stoneC, 0.5 - 0.22 * nearF1), MOSS, mossAt(x, z, 0.55) * 0.95),
      (x, z) => mixC(scaleC(stoneB, 0.5), MOSS, mossAt(x, z, 0.55, mossyB) * 0.95));
    const jointC = scaleC(JOINT, 1 - 0.4 * nearF1);
    const r4 = ring(1.05 + 0.03 * nearF1, (x, z) => sampleMeadowHeight(x, z) - 0.06, () => jointC, () => JOINT);
    for (let i = 0; i < N; i++) {
      const j = (i + 1) % N;
      b.triangle(c0, r1 + i, r1 + j);
      b.quad(r1 + i, r2 + i, r2 + j, r1 + j);
      b.quad(r2 + i, r3 + i, r3 + j, r2 + j);
      b.quad(r3 + i, r4 + i, r4 + j, r3 + j);
    }
    laid++;
    laidHere.add(si);
  }
  if (isDefaultRun) laidSeeds = laidHere;

  // (wave 5 M2) the ford stepping stones (own rng, so the slab and pebble draws above and below do not move): a domed
  // irregular top in the slab palette, a pale worn crown, moss on the upstream shoulder, a dark wet band at the water
  // line, and a skirt down to below the stream bed so no gap shows under the water sheet.
  if (isDefaultRun) {
    const frng = makeRng(6207);
    const WET = scaleC(hexToLinear(PALETTE.stoneCool), 0.34);
    for (const st of FORD_STONES) {
      const base = frng.pick(STONE);
      const v = 0.62 + 0.3 * frng();
      const stoneC = scaleC(base, v);
      const worn = mixC(stoneC, scaleC(hexToLinear(PALETTE.stoneLight), 0.94), 0.22);
      const yaw = frng.range(0, Math.PI * 2);
      const sq = frng.range(0.78, 0.95);
      const wob = [frng.range(0, 6.3), frng.range(0, 6.3)];
      const gy = sampleMeadowHeight(st.x, st.z);
      const waterY = gy + 0.06;
      const ca = Math.cos(yaw), sa = Math.sin(yaw);
      const P = 14;
      // outline: an ellipse with two low lobes (hand-cut, not a disc)
      const outline: V2[] = [];
      for (let i = 0; i < P; i++) {
        const a = (i / P) * Math.PI * 2;
        const rr = st.r * (1 + 0.09 * Math.sin(2 * a + wob[0]) + 0.06 * Math.sin(3 * a + wob[1]));
        const lx = Math.cos(a) * rr, lz = Math.sin(a) * rr * sq;
        outline.push([lx * ca - lz * sa, lx * sa + lz * ca]);
      }
      const tilt = [frng.spread(0.06), frng.spread(0.06)];
      const topAt = (ox: number, oz: number, k: number) => st.topY - 0.035 * (1 - k) + tilt[0] * ox + tilt[1] * oz;
      // moss sits on the upstream shoulder (the stream flows toward +x here)
      const mossK = (ox: number) => sstep(0.0, -st.r * 0.9, ox) * 0.75;
      const c0 = b.addVertex(st.x, topAt(0, 0, 1) + 0.012, st.z, 0, 1, 0, 0.5, 0.5, worn);
      const ringAt = (s: number, y: (ox: number, oz: number) => number, col: (ox: number, oz: number) => RGBA): number => {
        const start = b.vertexCount;
        for (const [px, pz] of outline) {
          const ox = px * s, oz = pz * s;
          b.addVertex(st.x + ox, y(ox, oz), st.z + oz, 0, 1, 0, 0, 0, col(ox, oz));
        }
        return start;
      };
      const r1 = ringAt(0.55, (ox, oz) => topAt(ox, oz, 0.75), (ox) => mixC(worn, MOSS_LIGHT, mossK(ox) * 0.35));
      const r2 = ringAt(0.9, (ox, oz) => topAt(ox, oz, 0.2), (ox) => mixC(stoneC, MOSS, mossK(ox) * 0.7));
      const r3 = ringAt(1.0, (ox, oz) => topAt(ox, oz, 0) - 0.05, (ox) => mixC(scaleC(stoneC, 0.7), MOSS, mossK(ox) * 0.8));
      const r4 = ringAt(1.04, () => waterY + 0.012, () => WET);
      const r5 = ringAt(1.1, () => gy - 0.08, () => scaleC(WET, 0.7));
      for (let i = 0; i < P; i++) {
        const j = (i + 1) % P;
        // the outline runs counter-clockwise in (x, z) seen from above; wind so the faces point up / out
        b.triangle(c0, r1 + j, r1 + i);
        b.quad(r1 + i, r1 + j, r2 + j, r2 + i);
        b.quad(r2 + i, r2 + j, r3 + j, r3 + i);
        b.quad(r3 + i, r3 + j, r4 + j, r4 + i);
        b.quad(r4 + i, r4 + j, r5 + j, r5 + i);
      }
    }
  }

  // pebbles on the plaza's worn earth (small domed stones half sunk in the soil; same mesh, no extra draw)
  const pebblePts = poissonDisk2D({
    bounds: [-5, -23, 5, -16],
    radius: 0.2,
    seed: (opts.seed ?? 6201) + 7,
    density: (x, z) => {
      if (plazaBlocked(x, z, 0.1)) return 0;
      const onSlabs = (1 - sstep(1.3, 1.8, pathDistance(x, z))) * sstep(-22.2, -21.2, z);
      return sstep(0.5, 0.9, plazaWear(x, z)) * 0.4 * (1 - onSlabs);
    },
  });
  for (const [px, pz] of pebblePts) {
    const R = rng.range(0.045, 0.1) * (rng() < 0.15 ? 1.6 : 1);
    const sq = rng.range(0.6, 1);
    const yaw = rng.range(0, Math.PI * 2);
    const H = R * rng.range(0.35, 0.6);
    const col = scaleC(rng.pick(STONE), rng.range(0.78, 1.02));
    const ca = Math.cos(yaw), sa = Math.sin(yaw);
    const at = (s: number, a: number): [number, number] => {
      const lx = Math.cos(a) * R * s * (1 + rng.spread(0.12));
      const lz = Math.sin(a) * R * s * sq;
      return [px + lx * ca - lz * sa, pz + lx * sa + lz * ca];
    };
    const y0 = sampleMeadowHeight(px, pz);
    const c0 = b.addVertex(px, y0 + H, pz, 0, 1, 0, 0.5, 0.5, col);
    const P = 7;
    const r1 = b.vertexCount;
    for (let i = 0; i < P; i++) {
      const [x, z] = at(0.65, (i / P) * Math.PI * 2);
      b.addVertex(x, y0 + H * 0.72, z, 0, 1, 0, 0, 0, col);
    }
    const r2 = b.vertexCount;
    for (let i = 0; i < P; i++) {
      const [x, z] = at(1.05, ((i + 0.5) / P) * Math.PI * 2);
      b.addVertex(x, sampleMeadowHeight(x, z) - 0.01, z, 0, 1, 0, 0, 0, scaleC(col, 0.72));
    }
    for (let i = 0; i < P; i++) {
      const j = (i + 1) % P;
      b.triangle(c0, r1 + j, r1 + i);
      b.triangle(r1 + i, r1 + j, r2 + i);
      b.triangle(r1 + j, r2 + j, r2 + i);
    }
  }
  b.computeNormals({ mode: 'smooth' });

  // colors1 = the fade ratio per vertex (1 where nothing is retoned)
  const arr = b.toArrays();
  const vc = arr.positions.length / 3;
  const colors1 = new Float32Array(vc * 4).fill(1);
  for (let k = 0; k < fadeAt.length; k += 4) {
    const o = fadeAt[k] * 4;
    colors1[o] = fadeAt[k + 1];
    colors1[o + 1] = fadeAt[k + 2];
    colors1[o + 2] = fadeAt[k + 3];
  }
  const geometry = new Geometry3D({ positions: arr.positions, normals: arr.normals, uvs: arr.uvs, colors: arr.colors, colors1, indices: arr.indices });
  // wave 7 slice (pbr-7): PBR flagstones + the hero amber cluster beside the path (site SLICE_HERO_AMBER)
  const material = SLICE.on ? makeSliceFlagstones(geometry, pathFadeBit) : makeToon('stone', { vertexColors: true, outline: false, extraBits: [pathFadeBit], label: 'meadow-flagstones' });
  // Hero amber cluster at slice path bend (slice only)
  if (SLICE.on) buildHeroAmber(root);
  const mesh = new Mesh3D({
    geometry,
    material,
    castShadow: false,
    receiveShadow: true,
    label: `meadow-flagstones(${laid})`,
    parent: root,
  });
  return mesh;
}
