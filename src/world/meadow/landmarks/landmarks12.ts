import { Mesh3D, passBitRegistry } from '@pixi/3d';
import type { Container3D, Geometry3D, Material3D, Scene3DSource } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { PERF14 } from '../../../look/perf14Flag';
import { getHdModel, hasHdModel, hdOutlineGeometry, loadHdModels } from '../../../engine/hdModels';

/**
 * Dense meadow landmarks (pipe-12, Goal A WP-1B.1). Default ON with the slice;
 * `landmarks12=0` = the shipped GLBs (and `slice=0` = the baseline frame).
 *
 * The HD files are meshopt-packed GLBs in src/assets/models_hd/landmarks/ (tools/meshopt/README.md), made by the
 * landmark scripts with `--hd --meshopt`: same mesh names as the shipped GLBs, denser weathered stone
 * (sunlit_bpy.weather_stone). Loaded by a top-level await (the archTex.ts pattern), so the builders that import this
 * module see them. A missing HD file keeps the shipped model (no log).
 *
 * Shadows: an HD mesh does not cast; the shipped low-poly mesh casts instead, as a shadow-only twin (no extra
 * shadow-pass triangles, no colour or outline draw). The HD mesh draws its own ink hull (`lm12Ink=none`: no hull).
 * A/B per asset: `lm12Skip=windmill,arch,ruin,curbs` keeps those shipped.
 */
const q: URLSearchParams | null = typeof location === 'undefined' ? null : new URLSearchParams(location.search);

export const LANDMARKS12 = SLICE.on && q?.get('landmarks12') !== '0';

const LM12_KEYS = {
  windmill: 'landmarks/windmill_hd',
  arch: 'landmarks/portal_arch_hd',
  ruin: 'landmarks/sword_ruin_hd',
  curbs: 'landmarks/threshold_curbs_hd',
} as const;
export type Lm12Asset = keyof typeof LM12_KEYS;

const skip = new Set((q?.get('lm12Skip') ?? '').split(',').filter(Boolean));
/** Ink hull on the HD stone: 'hd' (its own hull) | 'none' (A/B, `lm12Ink=none`). */
const LM12_INK: 'hd' | 'none' = q?.get('lm12Ink') === 'none' ? 'none' : 'hd';

let lm12LoadPromise: Promise<void> | null = null;

/** Preloads dense landmark HD GLBs in parallel during boot. */
export function preloadLandmarks12(): Promise<void> {
  if (!LANDMARKS12) return Promise.resolve();
  lm12LoadPromise ??= loadHdModels(Object.entries(LM12_KEYS).filter(([k]) => !skip.has(k)).map(([, v]) => v));
  return lm12LoadPromise;
}

const outlineByHdGeo = new WeakMap<Geometry3D, Geometry3D>();

/** The HD model of `asset` when landmarks12 is on (default) and the file loaded; else null (the caller keeps the shipped one). */
export function lm12Model(asset: Lm12Asset): Scene3DSource | null {
  if (!LANDMARKS12 || skip.has(asset)) return null;
  const key = LM12_KEYS[asset];
  if (!hasHdModel(key)) return null;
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
 * the shipped mesh as before (`shadowGeo` with `castShadow`).
 */
export function addLm12Mesh(o: {
  hd: Geometry3D | null;
  shadowGeo: Geometry3D;
  material: Material3D | ToonMaterial;
  label: string;
  parent: Container3D;
  castShadow?: boolean;
}): Mesh3D {
  const cast = o.castShadow ?? true;
  if (!o.hd) return new Mesh3D({ geometry: o.shadowGeo, material: o.material, castShadow: cast, label: o.label, parent: o.parent });
  // The shipped twin's hull must NOT ink (the HD surface lies up to 5 cm inside it: thick black bands, tried 14:3x).
  // `lm12Ink=none`: the HD stone has no hull either (the ink filter still inks the depth silhouettes).
  const mesh = new Mesh3D({ geometry: o.hd, material: o.material, castShadow: false, label: `${o.label}-hd`, parent: o.parent });
  if (LM12_INK === 'none') {
    mesh.disablePass('outline');
  } else if (PERF14.outlineProxy) {
    const outlineGeo = outlineByHdGeo.get(o.hd);
    const outlineBit = passBitRegistry.getOrAllocate('outline');
    const hasOutline = (((o.material as unknown as { _passBit?: number })._passBit ?? 0) & outlineBit) !== 0;
    if (outlineGeo && hasOutline) {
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
  if (cast) {
    const twin = new Mesh3D({ geometry: o.shadowGeo, material: o.material, castShadow: true, label: `${o.label}-shadow`, parent: o.parent });
    twin.disablePass('opaque');
    twin.disablePass('outline');
    twin.disablePass('zprepass');
  }
  return mesh;
}
