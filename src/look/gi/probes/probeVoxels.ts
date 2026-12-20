import { getAttributeData, type Container3D } from '@pixi/3d';
import { Color } from 'pixi.js';
import { sampleCliffDrop, sampleMeadowHeight, samplePathFactor } from '../../../world/Heightfield';
import { rimRadius } from '../../../world/meadow/foliage/islandRim';
import { PALETTE, lin } from '../../palette';
import { getBootDetachedRoots } from '../../../engine/bootCompile';
import { SLICE } from '../../pbr/sliceFlag';

/**
 * Probe-bake scene proxies (owner: lighting, wave 5 M2): the REAL scene, voxelized once at boot on the CPU.
 *  - meadow: the world-space leaf cards and cores (`trees-leaves`) as a canopy density (optical depth from leaf area),
 *    and every other opaque static toon mesh (trunks, mill, arch, ruin, camp, boulders, cliff lip, hull...) as solid;
 *    the terrain is a heightmap of `sampleMeadowHeight` inside the island rim (not voxels).
 *  - dungeon (below y -40): every opaque toon mesh as solid; emission from `zEmissive`.
 * Left out: creatures and the chest (they move), particles, alpha-blended surfaces, the vista, the sky, small
 * dandelions, the terrain mesh (the heightmap stands in), flat ground decals.
 * Voxel word (u32): r8 g8 b8 = linear albedo, a8 = optical depth per metre x 32 (255 = solid).
 * Emission word (u32): r8 g8 b8 = linear emission x 64 (0..4).
 */

export interface VoxelGrid {
  origin: [number, number, number];
  size: number;
  dims: [number, number, number];
  /** Offset of this grid in the shared voxel buffers. */
  offset: number;
}

export const VOX_MEADOW: VoxelGrid = { origin: [-66, -22, -66], size: 1, dims: [134, 46, 134], offset: 0 };
export const VOX_DUNGEON: VoxelGrid = {
  origin: [-6.5, -87.5, -363.5],
  size: 0.5,
  dims: [68, 54, 136],
  offset: VOX_MEADOW.dims[0] * VOX_MEADOW.dims[1] * VOX_MEADOW.dims[2],
};
export const VOX_TOTAL = VOX_DUNGEON.offset + VOX_DUNGEON.dims[0] * VOX_DUNGEON.dims[1] * VOX_DUNGEON.dims[2];
/** Terrain heightmap columns = the meadow voxel columns (cell centres). */
export const HMAP_DIMS: [number, number] = [VOX_MEADOW.dims[0], VOX_MEADOW.dims[2]];
const NO_GROUND = -1000;
/** Leaf cards: fraction of a card's square that the alpha mask keeps. */
const CARD_COVER = 0.5;
/** Canopy cores (inner blobs that cast the tree shadows): optical depth per metre. */
const CORE_TAU = 4;

export interface ProbeLight {
  pos: [number, number, number];
  range: number;
  /** linear rgb x intensity */
  color: [number, number, number];
}

export interface ProbeScene {
  voxels: Uint32Array;
  emission: Uint32Array;
  heights: Float32Array;
  groundAlbedo: Uint32Array;
  sun: { dir: [number, number, number]; color: [number, number, number] } | null;
  lights: ProbeLight[];
  stats: { meshes: number; tris: number; points: number; ms: number; skipped: string[]; list: string[]; leafVox: number; leafTau: number[]; emissive: [number, number] };
  /** Top of the occupied voxels per zone (meadow, dungeon) and the highest ground: rays above them escape. */
  yTop: [number, number];
  hMax: number;
}

const EXCLUDE = [
  'snail', 'skeleton', 'chest', 'relic', 'vista', 'sky', 'swipe', 'meadow-terrain', 'meadow-plaza-ground',
  'meadow-flagstones', 'meadow-spring-water', 'Mesh3D', 'dungeon-air',
];

function srgbToLin(c: number): number {
  return Math.pow(Math.max(0, c), 2.2);
}

function packRgb8(r: number, g: number, b: number, a: number): number {
  const q = (v: number): number => Math.max(0, Math.min(255, Math.round(v * 255)));
  return (q(r) | (q(g) << 8) | (q(b) << 16) | (Math.max(0, Math.min(255, Math.round(a))) << 24)) >>> 0;
}

interface Acc {
  tau: Float32Array;
  rgb: Float32Array;
  wsum: Float32Array;
  emis: Float32Array;
}

/** Walks the scene, splats triangles into the voxel grids, builds the terrain heightmap and reads the lights. */
export function buildProbeScene(root: Container3D): ProbeScene {
  const t0 = performance.now();
  const acc: Acc = {
    tau: new Float32Array(VOX_TOTAL),
    rgb: new Float32Array(VOX_TOTAL * 3),
    wsum: new Float32Array(VOX_TOTAL),
    emis: new Float32Array(VOX_TOTAL * 3),
  };
  const stats = { meshes: 0, tris: 0, points: 0, ms: 0, skipped: [] as string[], list: [] as string[], leafVox: 0, leafTau: [] as number[], emissive: [0, 0] as [number, number] };
  let sun: ProbeScene['sun'] = null;
  const lights: ProbeLight[] = [];

  // every zone is walked whether it shows now or not (the dungeon root is hidden in the meadow); a mesh that hides
  // itself (alternate states) is left out
  const visit = (c: Container3D): void => {
    const cls = c.constructor?.name;
    const anyC = c as unknown as Record<string, unknown>;
    // the first directional light (the engine switches its shadows off in the dungeon: do not depend on that)
    if (cls === 'DirectionalLight' && !sun) {
      const col = new Color(anyC.color as number).toArray();
      const k = anyC.intensity as number;
      // palette SUN_DIR is the direction TO the sun; the light's own direction is not needed
      sun = { dir: [0, 0, 0], color: [srgbToLin(col[0]) * k, srgbToLin(col[1]) * k, srgbToLin(col[2]) * k] };
    } else if (cls === 'PointLight') {
      const k = anyC.intensity as number;
      if (k > 0) {
        const m = c.getGlobalTransform().elements;
        const col = new Color(anyC.color as number).toArray();
        lights.push({
          pos: [m[12], m[13], m[14]],
          range: (anyC.range as number) || 10,
          color: [srgbToLin(col[0]) * k, srgbToLin(col[1]) * k, srgbToLin(col[2]) * k],
        });
      }
    }
    const label = (c.label as string) || 'Mesh3D';
    const skipHdTwin =
      label.endsWith('-hd') &&
      (() => {
        const twinLabel = `${label.slice(0, -3)}-shadow`;
        const siblings = (c.parent?.children as Container3D[] | undefined) ?? [];
        for (let i = 0; i < siblings.length; i++) {
          if (siblings[i]?.label === twinLabel) return true;
        }
        return false;
      })();
    const mesh = anyC as { geometry?: unknown; material?: Record<string, unknown> };
    if (label.endsWith('-outline') || skipHdTwin) {
      // Outline proxies and HD meshes paired with a shipped shadow twin are already represented.
    } else if (cls === 'BatchedMesh3D' && c.visible !== false) {
      splatBatch(c, acc, stats);
    } else if (PORTAL_EMIT[label] && mesh.material) {
      splatPortal(label, mesh.material, c.getGlobalTransform().elements, acc, stats);
    } else if (mesh.geometry && mesh.material && c.visible !== false) {
      splatMesh(label, mesh.geometry, mesh.material, c.getGlobalTransform().elements, acc, stats);
    }
    for (const ch of c.children as Container3D[]) visit(ch);
  };
  visit(root);
  for (const extra of getBootDetachedRoots()) visit(extra as Container3D);

  // pack
  const voxels = new Uint32Array(VOX_TOTAL);
  const emission = new Uint32Array(VOX_TOTAL);
  const yTop: [number, number] = [-1e9, -1e9];
  const leafTaus: number[] = [];
  for (let i = 0; i < VOX_TOTAL; i++) {
    const tau = acc.tau[i];
    if (tau <= 0) continue;
    const g = i < VOX_DUNGEON.offset ? VOX_MEADOW : VOX_DUNGEON;
    const j = i - g.offset;
    const cy = Math.floor(j / g.dims[0]) % g.dims[1];
    const z = g === VOX_MEADOW ? 0 : 1;
    yTop[z] = Math.max(yTop[z], g.origin[1] + (cy + 1) * g.size);
    const w = Math.max(acc.wsum[i], 1e-6);
    if (tau < 8) leafTaus.push(tau);
    voxels[i] = packRgb8(acc.rgb[i * 3] / w, acc.rgb[i * 3 + 1] / w, acc.rgb[i * 3 + 2] / w, Math.min(255, tau * 32));
    const er = acc.emis[i * 3] / w;
    const eg = acc.emis[i * 3 + 1] / w;
    const eb = acc.emis[i * 3 + 2] / w;
    if (er + eg + eb > 0) emission[i] = packRgb8(er / 4, eg / 4, eb / 4, 0);
  }

  leafTaus.sort((x, y) => x - y);
  stats.leafVox = leafTaus.length;
  stats.leafTau = [0.1, 0.25, 0.5, 0.75, 0.9].map((q) => +(leafTaus[Math.floor(q * (leafTaus.length - 1))] ?? 0).toFixed(2));
  // terrain heightmap + ground albedo (meadow voxel columns)
  const [hx, hz] = HMAP_DIMS;
  const heights = new Float32Array(hx * hz);
  const groundAlbedo = new Uint32Array(hx * hz);
  const grass = lin(PALETTE.grassMid);
  const path = lin(PALETTE.pathLight);
  const rock = lin(PALETTE.cliffRock);
  let hMax = -1e9;
  for (let k = 0; k < hz; k++) {
    for (let i = 0; i < hx; i++) {
      const x = VOX_MEADOW.origin[0] + (i + 0.5) * VOX_MEADOW.size;
      const z = VOX_MEADOW.origin[2] + (k + 0.5) * VOX_MEADOW.size;
      const inside = Math.hypot(x, z) < rimRadius(Math.atan2(z, x));
      heights[i + hx * k] = inside ? sampleMeadowHeight(x, z) : NO_GROUND;
      hMax = Math.max(hMax, heights[i + hx * k]);
      const pf = samplePathFactor(x, z);
      const cf = Math.min(1, sampleCliffDrop(x, z) * 1.5);
      const r = (grass[0] * (1 - pf) + path[0] * pf) * (1 - cf) + rock[0] * cf;
      const g = (grass[1] * (1 - pf) + path[1] * pf) * (1 - cf) + rock[1] * cf;
      const b = (grass[2] * (1 - pf) + path[2] * pf) * (1 - cf) + rock[2] * cf;
      groundAlbedo[i + hx * k] = packRgb8(r, g, b, 0);
    }
  }
  stats.ms = performance.now() - t0;
  return { voxels, emission, heights, groundAlbedo, sun, lights, stats, yTop, hMax };
}

const _p = new Float32Array(9);
const _matW = new Float32Array(16);

/** Static batches (the nave bays): every visible slot, at batch world x slot matrix. */
const BATCH_INCLUDE = ['nave-bay-', 'bay-'];
function splatBatch(c: Container3D, acc: Acc, stats: ProbeScene['stats']): void {
  const label = (c.label as string) || '';
  if (!BATCH_INCLUDE.some((b) => label.startsWith(b))) return;
  const b = c as unknown as {
    items: readonly ({ geometry?: unknown; material?: Record<string, unknown>; _worldVisible?: boolean } | undefined)[];
    matrices: { data: Float32Array; stride: number; offset: number };
  };
  const B = c.getGlobalTransform().elements;
  const { data, stride, offset } = b.matrices;
  b.items.forEach((it, i) => {
    if (!it || !it.geometry || !it.material || it._worldVisible === false) return;
    const o = offset + i * stride;
    // column-major _matW = B x S
    for (let col = 0; col < 4; col++) {
      for (let row = 0; row < 4; row++) {
        let v = 0;
        for (let k = 0; k < 4; k++) v += B[k * 4 + row] * data[o + col * 4 + k];
        _matW[col * 4 + row] = v;
      }
    }
    splatMesh(`${label}[${i}]`, it.geometry, it.material, _matW, acc, stats);
  });
}

/** Glow surfaces whose light comes from a post bit (zEmissive 0): emission = albedo x this, by material label. */
/** Exported for capture jobs (runtime weight tests before a save). */
export const GLOW_LABELS: Record<string, number> = {
  'vest-glow': 1.5, 'vest-crystals': 1.5, 'vest-glyphs': 1.2, 'nave-glow': 1.5, 'nave-magic-circle': 1.2,
  'nave-crystals': 1.5, 'sanctum-runes': 1.2, 'meadow-crystals': 1.0, 'meadow-crystal-bed': 0.6, 'camp-flame': 2.0,
  // wave 6 geode crystals (architecture-6): weight = the old kit's weight x its area-weighted albedo
  // luminance / the geode's (nave: 1.5 x 4.09 / 3.48), so the bays spill about as strongly as before the flip, now violet
  // vestibule: albedo estimate 3.2 (1.5 x (old 15.92 - amethyst hangers 0.75, which keep vest-crystals) / geode 7.09)
  // measured 16-20% over the old floor spill (a6-59: probes 1 - probes 0, minus a crystals-hidden bake), so 3.2 / 1.18;
  // magic-6's 04:40 vestibule set (deeper body) made 2.7 spill 1.21 x old on the grotto floor (a6-71); the runtime sweep
  // a6-73 (2.7 / 2.0 / 1.4 / 0.9) gave 2.0 = 0.91 / 0.76 x old (grotto / west floor) and a stronger focal (less violet niche)
  'vest-crystal-geode': 2.0,
  // meadow: albedo estimate 0.8 (1.0 x old shards 2.63 / geode 3.27, sunstone) measured 1.27 x the old shard spill
  // (a6-64, geometric mean of 3 views), 0.65 still 1.13 (a6-65: the spill falls slower than the weight), so 0.55;
  // the bed keeps meadow-crystal-bed
  'meadow-crystal-geode': 0.55,
  'nave-bay-geode': 1.75,
};

/**
 * Portal openings (PortalMaterial quads, not toon): the arch-shaped opening as a solid emitter. The light through
 * the gate (`view`, linear) plus its energy rim (the material's spColA / spColB, read at bake time: setRimStyle may
 * change them) in a band of `rimBand` m along the arch. Quad: PlaneGeometry 3.4 x 4.4 in its local XY, centred
 * 2.2 m above the opening's base (PortalSystem.ts); opening = PORTAL_ARCH (half width 1.58, spring 2.7, radius 1.58).
 * exit (vestibule): the sunny meadow pours in. entry (F4 plaza): the dungeon's cyan; OFF until architecture 4 agrees.
 */
export const PORTAL_EMIT: Record<string, { on: boolean; view: [number, number, number]; rim: number }> = {
  'portal-exit': { on: true, view: [0.62, 0.66, 0.5], rim: 0.6 },
  'portal-entry': { on: true, view: [0.2, 0.26, 0.48], rim: 0.6 },
};
const PORTAL_OPENING = { halfWidth: 1.58, spring: 2.7, radius: 1.58, base: -2.2, rimBand: 0.3 };

function splatPortal(label: string, mat: Record<string, unknown>, m: ArrayLike<number>, acc: Acc, stats: ProbeScene['stats']): void {
  const cfg = PORTAL_EMIT[label];
  if (!cfg || !cfg.on) return;
  const data = mat.data as Record<string, ArrayLike<number>> | undefined;
  const a = data?.spColA;
  const b = data?.spColB;
  const rim = a && b ? [a[0] * 0.7 + b[0] * 0.3, a[1] * 0.7 + b[1] * 0.3, a[2] * 0.7 + b[2] * 0.3] : [0, 0, 0];
  const grid = m[13] < -40 ? VOX_DUNGEON : VOX_MEADOW;
  const vs = grid.size;
  const [dx, dy, dz] = grid.dims;
  const [ox, oy, oz] = grid.origin;
  const { halfWidth: hw, spring, radius, base, rimBand } = PORTAL_OPENING;
  const step = 0.5 * vs;
  const pts0 = stats.points;
  for (let u = -hw; u <= hw; u += step) {
    for (let v = 0; v <= spring + radius; v += step) {
      const arc = v > spring ? radius - Math.hypot(u, v - spring) : Infinity;
      if (arc < 0) continue;
      const edge = Math.min(hw - Math.abs(u), arc);
      const rw = edge < rimBand ? cfg.rim : 0;
      const x = u;
      const y = v + base;
      const px = m[0] * x + m[4] * y + m[12];
      const py = m[1] * x + m[5] * y + m[13];
      const pz = m[2] * x + m[6] * y + m[14];
      const ix = Math.floor((px - ox) / vs);
      const iy = Math.floor((py - oy) / vs);
      const iz = Math.floor((pz - oz) / vs);
      if (ix < 0 || iy < 0 || iz < 0 || ix >= dx || iy >= dy || iz >= dz) continue;
      const vi = grid.offset + ix + dx * (iy + dy * iz);
      acc.tau[vi] = 8;
      acc.rgb[vi * 3] += 0.05;
      acc.rgb[vi * 3 + 1] += 0.05;
      acc.rgb[vi * 3 + 2] += 0.05;
      acc.wsum[vi] += 1;
      acc.emis[vi * 3] += cfg.view[0] * (1 - rw) + rim[0] * rw;
      acc.emis[vi * 3 + 1] += cfg.view[1] * (1 - rw) + rim[1] * rw;
      acc.emis[vi * 3 + 2] += cfg.view[2] * (1 - rw) + rim[2] * rw;
      stats.points++;
    }
  }
  stats.emissive[grid === VOX_DUNGEON ? 1 : 0]++;
  stats.list.push(`${label}|portal|${grid === VOX_DUNGEON ? 'D' : 'M'}|0|${stats.points - pts0}`);
}

function splatMesh(
  label: string,
  geometry: unknown,
  mat: Record<string, unknown>,
  m: ArrayLike<number>,
  acc: Acc,
  stats: ProbeScene['stats'],
): void {
  const mesh = { geometry };
  // wave 7 slice (pbr-7): the PBR triplanar surfaces (data.ptA) bake like the toon stone / bark they replace
  if (mat.constructor?.name !== 'ToonMaterial' && !(SLICE.on && (mat.data as Record<string, unknown> | undefined)?.ptA)) return;
  if (mat.alphaMode === 'blend') return;
  if (EXCLUDE.some((e) => label.startsWith(e))) return;
  const gAttrs = (
    mesh.geometry as {
      attributes?: Record<string, { buffer?: { data?: unknown }; stride?: number; offset?: number; format?: string }>;
    }
  ).attributes;
  const posAttr = gAttrs?.aPosition;
  const posData = posAttr?.buffer?.data;
  const posStride = posAttr?.stride ?? 0;
  const posOffset = posAttr?.offset ?? 0;
  let pos: Float32Array;
  if (
    posData instanceof Float32Array &&
    (posStride === 0 || posStride === 12) &&
    posOffset === 0 &&
    (!posAttr?.format || posAttr.format === 'float32x3')
  ) {
    pos = posData;
  } else {
    try {
      pos = getAttributeData(mesh.geometry as never, 'aPosition', 3);
    } catch {
      stats.skipped.push(label);
      return;
    }
  }
  const nv = pos.length / 3;
  if (!nv) return;
  // vertex colours (rgb or rgba) as 4 floats per vertex
  let col: Float32Array | null = null;
  const colAttr = gAttrs?.aColor;
  const colData = colAttr?.buffer?.data;
  const colStride = colAttr?.stride ?? 0;
  const colOffset = colAttr?.offset ?? 0;
  if (
    colData instanceof Float32Array &&
    (colStride === 0 || colStride === 16) &&
    colOffset === 0 &&
    colAttr?.format === 'float32x4' &&
    colData.length >= nv * 4
  ) {
    col = colData;
  } else if (gAttrs && gAttrs.aColor) {
    for (const size of [4, 3]) {
      try {
        const cc = getAttributeData(mesh.geometry as never, 'aColor', size);
        col = new Float32Array(nv * 4).fill(1);
        for (let i = 0; i < nv; i++) for (let k = 0; k < size; k++) col[i * 4 + k] = cc[i * size + k];
        break;
      } catch {
        col = null;
      }
    }
  }
  const g = mesh.geometry as { indices?: Uint16Array | Uint32Array; indexCount?: number };
  const idx = g.indices;
  const wy0 = m[1] * pos[0] + m[5] * pos[1] + m[9] * pos[2] + m[13];
  const grid = wy0 < -40 ? VOX_DUNGEON : VOX_MEADOW;
  const leaves = (mat.label as string) === 'trees-leaves';
  const cards = leaves && label === 'forest-cards';
  const triCount = idx ? Math.floor((g.indexCount || idx.length) / 3) : Math.floor(nv / 3);
  const triStep = !cards && triCount > 3_000 ? Math.ceil(triCount / 3_000) : 1;
  let w: Float32Array | null = null;
  if (triStep === 1) {
    w = new Float32Array(nv * 3);
    for (let i = 0; i < nv; i++) {
      const x = pos[i * 3];
      const y = pos[i * 3 + 1];
      const z = pos[i * 3 + 2];
      w[i * 3] = m[0] * x + m[4] * y + m[8] * z + m[12];
      w[i * 3 + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
      w[i * 3 + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
    }
  }
  // albedo: display-sRGB base colour x linear vertex colour; the leaves take their colour from a texture atlas, so
  // they use the palette's mid leaf green
  const bc = new Color((mat.baseColor as number) ?? 0xffffff).toArray();
  const leafLin = lin(PALETTE.leafMid);
  const base = leaves ? [leafLin[0], leafLin[1], leafLin[2]] : [srgbToLin(bc[0]), srgbToLin(bc[1]), srgbToLin(bc[2])];
  // billboard cards: the four corners sit at the card centre (the shader spreads them); aColor1.w = card size (m)
  let cardData: Float32Array | null = null;
  if (cards) {
    try {
      cardData = getAttributeData(mesh.geometry as never, 'aColor1', 4);
    } catch {
      cardData = null;
    }
  }
  const data = mat.data as Record<string, ArrayLike<number>> | undefined;
  const ze = data?.zEmissive;
  const glowK = GLOW_LABELS[(mat.label as string) ?? ''] ?? 0;
  const zem = ze && ze[3] > 0 ? [ze[0] * ze[3], ze[1] * ze[3], ze[2] * ze[3]] : null;
  if (zem || glowK > 0) stats.emissive[grid === VOX_DUNGEON ? 1 : 0]++;
  const vs = grid.size;
  const [dx, dy, dz] = grid.dims;
  const [ox, oy, oz] = grid.origin;
  stats.meshes++;
  stats.tris += triCount;
  const pts0 = stats.points;
  const step = 0.6 * vs;
  const step2 = step * step;
  const m0 = m[0], m1 = m[1], m2 = m[2], m4 = m[4], m5 = m[5], m6 = m[6], m8 = m[8], m9 = m[9], m10 = m[10], m12 = m[12], m13 = m[13], m14 = m[14];
  for (let t = 0; t < triCount; t += triStep) {
    const a = idx ? idx[t * 3] : t * 3;
    const b = idx ? idx[t * 3 + 1] : t * 3 + 1;
    const cI = idx ? idx[t * 3 + 2] : t * 3 + 2;
    if (a >= nv || b >= nv || cI >= nv) continue;
    if (w) {
      const a3 = a * 3, b3 = b * 3, c3 = cI * 3;
      _p[0] = w[a3]; _p[1] = w[a3 + 1]; _p[2] = w[a3 + 2];
      _p[3] = w[b3]; _p[4] = w[b3 + 1]; _p[5] = w[b3 + 2];
      _p[6] = w[c3]; _p[7] = w[c3 + 1]; _p[8] = w[c3 + 2];
    } else {
      const a3 = a * 3, b3 = b * 3, c3 = cI * 3;
      const ax = pos[a3], ay = pos[a3 + 1], az = pos[a3 + 2];
      const bx = pos[b3], by = pos[b3 + 1], bz = pos[b3 + 2];
      const cxp = pos[c3], cyp = pos[c3 + 1], czp = pos[c3 + 2];
      _p[0] = m0 * ax + m4 * ay + m8 * az + m12;
      _p[1] = m1 * ax + m5 * ay + m9 * az + m13;
      _p[2] = m2 * ax + m6 * ay + m10 * az + m14;
      _p[3] = m0 * bx + m4 * by + m8 * bz + m12;
      _p[4] = m1 * bx + m5 * by + m9 * bz + m13;
      _p[5] = m2 * bx + m6 * by + m10 * bz + m14;
      _p[6] = m0 * cxp + m4 * cyp + m8 * czp + m12;
      _p[7] = m1 * cxp + m5 * cyp + m9 * czp + m13;
      _p[8] = m2 * cxp + m6 * cyp + m10 * czp + m14;
    }
    const e1x = _p[3] - _p[0], e1y = _p[4] - _p[1], e1z = _p[5] - _p[2];
    const e2x = _p[6] - _p[0], e2y = _p[7] - _p[1], e2z = _p[8] - _p[2];
    const e3x = _p[6] - _p[3], e3y = _p[7] - _p[4], e3z = _p[8] - _p[5];
    const maxE2 = Math.max(e1x * e1x + e1y * e1y + e1z * e1z, e2x * e2x + e2y * e2y + e2z * e2z, e3x * e3x + e3y * e3y + e3z * e3z);
    let n: number;
    let tauPt: number;
    if (cards) {
      // a card faces the viewer from every side: extinction = kept card area / voxel volume (two triangles a card)
      const cs = cardData ? cardData[a * 4 + 3] : 1;
      n = 1;
      tauPt = (0.5 * CARD_COVER * cs * cs) / (vs * vs * vs);
    } else {
      if (maxE2 <= 1e-12) continue;
      n = maxE2 <= step2 ? 1 : Math.ceil(Math.sqrt(maxE2) / step);
      tauPt = leaves ? CORE_TAU : 8;
    }
    let r = base[0], gg = base[1], bb = base[2];
    if (col) {
      r *= (col[a * 4] + col[b * 4] + col[cI * 4]) / 3;
      gg *= (col[a * 4 + 1] + col[b * 4 + 1] + col[cI * 4 + 1]) / 3;
      bb *= (col[a * 4 + 2] + col[b * 4 + 2] + col[cI * 4 + 2]) / 3;
    }
    for (let i = 0; i <= (n === 1 ? 0 : n); i++) {
      for (let j = 0; j <= (n === 1 ? 0 : n - i); j++) {
        let px: number, py: number, pz: number;
        if (n === 1) {
          px = (_p[0] + _p[3] + _p[6]) / 3;
          py = (_p[1] + _p[4] + _p[7]) / 3;
          pz = (_p[2] + _p[5] + _p[8]) / 3;
        } else {
          const u = i / n;
          const v = j / n;
          px = _p[0] + e1x * u + e2x * v;
          py = _p[1] + e1y * u + e2y * v;
          pz = _p[2] + e1z * u + e2z * v;
        }
        const ix = Math.floor((px - ox) / vs);
        const iy = Math.floor((py - oy) / vs);
        const iz = Math.floor((pz - oz) / vs);
        if (ix < 0 || iy < 0 || iz < 0 || ix >= dx || iy >= dy || iz >= dz) continue;
        const vi = grid.offset + ix + dx * (iy + dy * iz);
        // solids saturate at 8 (packed 255 = opaque); leaves stay a medium (cores set a floor, cards add)
        acc.tau[vi] = !leaves ? 8 : Math.min(7.9, cards ? acc.tau[vi] + tauPt : Math.max(acc.tau[vi], tauPt));
        acc.rgb[vi * 3] += r;
        acc.rgb[vi * 3 + 1] += gg;
        acc.rgb[vi * 3 + 2] += bb;
        acc.wsum[vi] += 1;
        if (zem || glowK > 0) {
          acc.emis[vi * 3] += (zem?.[0] ?? 0) + r * glowK;
          acc.emis[vi * 3 + 1] += (zem?.[1] ?? 0) + gg * glowK;
          acc.emis[vi * 3 + 2] += (zem?.[2] ?? 0) + bb * glowK;
        }
        stats.points++;
      }
    }
  }
  stats.list.push(`${label}|${(mat.label as string) ?? ''}|${grid === VOX_DUNGEON ? 'D' : 'M'}|${triCount}|${stats.points - pts0}`);
}
