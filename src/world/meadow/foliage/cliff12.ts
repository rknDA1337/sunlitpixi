import { Mesh3D, passBitRegistry } from '@pixi/3d';
import type { Container3D, Geometry3D, Material3D, Scene3DSource } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { PERF14 } from '../../../look/perf14Flag';
import { getHdModel, hasHdModel, hdOutlineGeometry, loadHdModels, loadHdModelsSequentially } from '../../../engine/hdModels';

/**
 * Sculpted meadow cliffs (cliff-12, Goal A WP-1B.2). Default ON with the slice;
 * `cliff12=0` restores the low-poly GLBs.
 *
 * The HD files are meshopt-packed GLBs in src/assets/models_hd/ (tools/meshopt/README.md), carved INTO the shipped
 * shells by tools/blender/meadow/cliff12_hd.py (the cliff lip slabs weathered, the island hull stratified with bedding
 * notches, joints and block offsets, the island rocks chipped; roots, turf caps, the top seam and the shard drift
 * cylinders kept) and tools/blender/overlook/overlook_hd.py (the pier and the field walls weathered). Same mesh names
 * as the shipped GLBs. Loaded by a top-level await (the archTex.ts pattern), so the builders that import this module
 * see them. A missing HD file keeps the shipped model (no log); `window.__cliff12` lists what was swapped.
 *
 * Shadows: an HD mesh does not cast; the shipped low-poly mesh casts instead, as a shadow-only twin.
 * A/B per asset: `cliff12Skip=lip,hull,rocks,overlook` keeps those shipped.
 */
const q: URLSearchParams | null = typeof location === 'undefined' ? null : new URLSearchParams(location.search);

export const CLIFF12 = SLICE.on && q?.get('cliff12') !== '0';

const CLIFF12_KEYS = {
  lip: 'meadow/cliffLip_hd',
  hull: 'meadow/islandHull_hd',
  rocks: 'meadow/islandRocks_hd',
  overlook: 'overlook/overlook_hd',
} as const;
export type Cliff12Asset = keyof typeof CLIFF12_KEYS;

const skip = new Set((q?.get('cliff12Skip') ?? '').split(',').filter(Boolean));
/** `cliff12Twin=0`: no shadow-only twin (A/B: the HD lip and rocks then cast no shadow at all) */
const TWIN = q?.get('cliff12Twin') !== '0';

let cliff12Stage1Promise: Promise<void> | null = null;
let cliff12Stage2Promise: Promise<void> | null = null;
let cliff12LoadPromise: Promise<void> | null = null;

/** Preloads Stage-1 cliffLip HD GLB during initial boot. */
export function preloadCliff12Stage1(): Promise<void> {
  if (!CLIFF12 || skip.has('lip')) return Promise.resolve();
  cliff12Stage1Promise ??= loadHdModels([CLIFF12_KEYS.lip]);
  return cliff12Stage1Promise;
}

/** Preloads Stage-2 HD GLBs (islandHull, islandRocks, overlook) sequentially after Tier-2 pipeline compile. */
export function preloadCliff12Stage2(): Promise<void> {
  if (!CLIFF12) return Promise.resolve();
  const keys = (['hull', 'rocks', 'overlook'] as const).filter((k) => !skip.has(k)).map((k) => CLIFF12_KEYS[k]);
  if (keys.length === 0) return Promise.resolve();
  cliff12Stage2Promise ??= loadHdModelsSequentially(keys, 16);
  return cliff12Stage2Promise;
}

/** Preloads all sculpted cliff & overlook HD GLBs in parallel. */
export function preloadCliff12(): Promise<void> {
  if (!CLIFF12) return Promise.resolve();
  cliff12LoadPromise ??= Promise.all([preloadCliff12Stage1(), preloadCliff12Stage2()]).then(() => undefined);
  return cliff12LoadPromise;
}

/** What the HD path actually swapped in (proof for captures: an empty list means the shipped meshes drew). */
const swapped: string[] = [];
if (CLIFF12 && typeof window !== 'undefined') (window as unknown as { __cliff12?: string[] }).__cliff12 = swapped;

const outlineByHdGeo = new WeakMap<Geometry3D, Geometry3D>();
const preRootPos = new WeakMap<Geometry3D, Float32Array>();

function posAttrData(geo: Geometry3D): { data: Float32Array; update?: () => void } | null {
  const pa = (geo as unknown as { attributes?: { aPosition?: { buffer?: { data?: unknown; update?: () => void } } } }).attributes?.aPosition;
  const data = pa?.buffer?.data;
  return data instanceof Float32Array ? { data, update: pa?.buffer?.update ? () => pa.buffer!.update!() : undefined } : null;
}

/** Syncs CPU root-tuck vertex deltas (e.g. natRootsApply on IslandRocks) onto the simplified outline proxy. */
function syncRootDelta(hdGeo: Geometry3D, outlineGeo: Geometry3D, pre: Float32Array): void {
  const postAttr = posAttrData(hdGeo);
  const outAttr = posAttrData(outlineGeo);
  if (!postAttr || !outAttr) return;
  const post = postAttr.data;
  const exact = new Map<string, [number, number, number]>();
  const coarse = new Map<string, [number, number, number]>();
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  const n = Math.min(pre.length, post.length) / 3;
  for (let i = 0; i < n; i++) {
    const x = pre[i * 3], y = pre[i * 3 + 1], z = pre[i * 3 + 2];
    const dx = post[i * 3] - x;
    const dy = post[i * 3 + 1] - y;
    const dz = post[i * 3 + 2] - z;
    if (Math.abs(dx) < 1e-5 && Math.abs(dy) < 1e-5 && Math.abs(dz) < 1e-5) continue;
    const d: [number, number, number] = [dx, dy, dz];
    exact.set(`${Math.round(x * 1e3)},${Math.round(y * 1e3)},${Math.round(z * 1e3)}`, d);
    coarse.set(`${Math.round(x * 2e2)},${Math.round(y * 2e2)},${Math.round(z * 2e2)}`, d);
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  if (exact.size === 0) return;
  const out = outAttr.data;
  let changed = false;
  for (let i = 0; i < out.length / 3; i++) {
    const x = out[i * 3], y = out[i * 3 + 1], z = out[i * 3 + 2];
    if (x < minX - 0.01 || x > maxX + 0.01 || y < minY - 0.01 || y > maxY + 0.01 || z < minZ - 0.01 || z > maxZ + 0.01) continue;
    const d =
      exact.get(`${Math.round(x * 1e3)},${Math.round(y * 1e3)},${Math.round(z * 1e3)}`) ??
      coarse.get(`${Math.round(x * 2e2)},${Math.round(y * 2e2)},${Math.round(z * 2e2)}`);
    if (!d) continue;
    out[i * 3] += d[0];
    out[i * 3 + 1] += d[1];
    out[i * 3 + 2] += d[2];
    changed = true;
  }
  if (changed) outAttr.update?.();
}

/** The HD geometry `meshName` of `asset` when `?cliff12=1` and the file loaded; else null (keep the shipped one). */
export function cliff12Geometry(asset: Cliff12Asset, meshName: string): Geometry3D | null {
  if (!CLIFF12 || skip.has(asset)) return null;
  const key = CLIFF12_KEYS[asset];
  if (!hasHdModel(key)) return null;
  const g = (getHdModel(key).geometry as Record<string, Geometry3D | undefined>)[meshName] ?? null;
  if (g) {
    swapped.push(`${asset}:${meshName}`);
    if (PERF14.outlineProxy) {
      const proxy = hdOutlineGeometry(key, meshName);
      if (proxy) {
        outlineByHdGeo.set(g, proxy);
        if (asset === 'rocks') {
          const pos = posAttrData(g);
          if (pos) preRootPos.set(g, new Float32Array(pos.data));
        }
      }
    }
  }
  return g;
}

/** The whole HD model of `asset` (all its meshes) when `?cliff12=1` and the file loaded; else null. */
export function cliff12Model(asset: Cliff12Asset): Scene3DSource | null {
  if (!CLIFF12 || skip.has(asset)) return null;
  const key = CLIFF12_KEYS[asset];
  if (!hasHdModel(key)) return null;
  swapped.push(asset);
  const model = getHdModel(key);
  if (PERF14.outlineProxy) {
    for (const [meshName, geo] of Object.entries(model.geometry)) {
      if (!geo || outlineByHdGeo.has(geo)) continue;
      const proxy = hdOutlineGeometry(key, meshName);
      if (proxy) outlineByHdGeo.set(geo, proxy);
    }
  }
  return model;
}

/**
 * Adds `hd` (no shadow) plus `shadowGeo` as a shadow-only twin (no colour, no outline draw), or, when `hd` is null,
 * the shipped mesh as before.
 */
export function addCliff12Mesh(o: {
  hd: Geometry3D | null;
  shadowGeo: Geometry3D;
  material: Material3D | ToonMaterial;
  label: string;
  parent: Container3D;
  castShadow: boolean;
  receiveShadow?: boolean;
}): Mesh3D {
  const receiveShadow = o.receiveShadow ?? true;
  if (!o.hd) {
    return new Mesh3D({ geometry: o.shadowGeo, material: o.material, castShadow: o.castShadow, receiveShadow, label: o.label, parent: o.parent });
  }
  const mesh = new Mesh3D({ geometry: o.hd, material: o.material, castShadow: false, receiveShadow, label: `${o.label}-hd`, parent: o.parent });
  const outlineGeo = PERF14.outlineProxy ? outlineByHdGeo.get(o.hd) : undefined;
  if (outlineGeo) {
    const pre = preRootPos.get(o.hd);
    if (pre) {
      preRootPos.delete(o.hd);
      syncRootDelta(o.hd, outlineGeo, pre);
    }
    const outlineBit = passBitRegistry.getOrAllocate('outline');
    const hasOutline = (((o.material as unknown as { _passBit?: number })._passBit ?? 0) & outlineBit) !== 0;
    if (hasOutline) {
      mesh.disablePass('outline');
      const outline = new Mesh3D({
        geometry: outlineGeo,
        material: o.material,
        castShadow: false,
        receiveShadow: false,
        label: `${o.label}-outline`,
        parent: o.parent,
      });
      outline.disablePass('opaque');
      outline.disablePass('zprepass');
      outline.enablePass('outline');
    }
  }
  if (o.castShadow && TWIN) {
    const twin = new Mesh3D({ geometry: o.shadowGeo, material: o.material, castShadow: true, label: `${o.label}-shadow`, parent: o.parent });
    twin.disablePass('opaque');
    twin.disablePass('outline');
    twin.disablePass('zprepass');
  }
  return mesh;
}
