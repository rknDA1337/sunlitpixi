import type { Geometry3D } from '@pixi/3d';
import { getHdModel, hasHdModel, loadHdModels } from '../../../engine/hdModels';
import { getModelGeometry } from '../../../engine/ModelLibrary';
import { SLICE } from '../../../look/pbr/sliceFlag';

/**
 * dgeo-12 (Goal A WP-1B.3): HD dungeon kit geometry for the Crystal Nave bays. Sculpted in Blender
 * (tools/blender/dungeon/nave_bay_hd.py, brazier_hd.py, crystal_geode_hd.py; meshopt packed) and stored in
 * src/assets/models_hd/dungeon/*_hd.glb, outside the ModelLibrary boot glob: nothing downloads unless this flag asks.
 * Same mesh names, kit frame and pivots as the shipped GLBs; the floor grooves, the floor top and the geode per-shard
 * data (uv0 + COLOR_1) are unchanged contracts.
 *
 * DEFAULT ON (`?dgeo=0` restores the low-poly kit; weathering density can be tuned in `tools/blender/dungeon/nave_bay_hd.py`).
 * Active under `SLICE.on` only; `?slice=0` keeps the baseline frame. Missing HD files/meshes fall back cleanly.
 */
const q = typeof location === 'undefined' ? null : new URLSearchParams(location.search);
export const DGEO = SLICE.on && q?.get('dgeo') !== '0';

/** shipped model key -> HD model key (src/assets/models_hd) */
const HD_KEYS: Record<string, string> = {
  'dungeon/nave_bay': 'dungeon/nave_bay_hd',
  'dungeon/brazier': 'dungeon/brazier_hd',
  'dungeon/crystal_geode': 'dungeon/crystal_geode_hd',
};

let dgeoLoadPromise: Promise<void> | null = null;

/** Preloads HD dungeon kit GLBs in parallel during boot. */
export function preloadDgeoHd(): Promise<void> {
  if (!DGEO) return Promise.resolve();
  dgeoLoadPromise ??= loadHdModels(Object.values(HD_KEYS));
  return dgeoLoadPromise;
}

/** The named mesh of a dungeon kit model: the HD one when `?dgeo=1` loaded it, else the shipped one. */
export function dgeoGeometry(key: string, mesh: string): Geometry3D {
  const hd = DGEO ? HD_KEYS[key] : undefined;
  if (hd && hasHdModel(hd)) {
    const geo = getHdModel(hd).geometry[mesh];
    if (geo) return geo;
  }
  return getModelGeometry(key, mesh);
}
