import type { Scene3DSource } from '@pixi/3d';
import type { Texture } from 'pixi.js';
import { Assets } from 'pixi.js';
import woodAUrl from '../../assets/pbr/tex/arch_wood_a.webp?url';
import woodBUrl from '../../assets/pbr/tex/arch_wood_b.webp?url';
import clayAUrl from '../../assets/pbr/tex/arch_clay_a.webp?url';
import clayBUrl from '../../assets/pbr/tex/arch_clay_b.webp?url';
import clothAUrl from '../../assets/pbr/tex/arch_cloth_a.webp?url';
import clothBUrl from '../../assets/pbr/tex/arch_cloth_b.webp?url';
import millGlbUrl from '../../assets/pbr/models/arch_windmill.glb?url';
import { SLICE } from './sliceFlag';
import { loadDataTexture } from './texLoad';

/**
 * Meadow landmark PBR assets (owner: arch-8, wave 8). `?slice=1` only; nothing loads with the flag off.
 * Sets (Poly Haven CC0, packed by tools/pbr/texPack.py; docs/pbr/assets.md): wood = rough_wood (timber, sail frame,
 * signpost), clay = clay_floor_001 (roof tiles, plaster infill), cloth = hessian_380 (sails, canvas).
 * Models: arch_windmill.glb = tools/blender/landmarks/windmill.py --uv (the shipped windmill + TEXCOORD_0 in metres on
 * the timber, roof and sail parts). It sits outside src/assets/models, so ModelLibrary never loads it with the flag off.
 *
 * Loaded by a top-level await: every module that imports this one (the landmark builders) waits until the sets are in,
 * so the world builds with them, without a hook in pbr-8's texLoad.ts. With the flag off the await is a no-op.
 * Each asset load catches its own error: a missing file leaves that part on the toon look, the boot goes on.
 * A/B: `slice=1&sliceArch=0` = the slice without the landmark PBR (the before image, and the draw delta).
 */
export const ARCH_ON = ((): boolean => {
  if (typeof location === 'undefined') return true;
  return new URLSearchParams(location.search).get('sliceArch') !== '0';
})();

export type ArchTexName = 'woodA' | 'woodB' | 'clayA' | 'clayB' | 'clothA' | 'clothB';

const URLS: Record<ArchTexName, string> = {
  woodA: woodAUrl,
  woodB: woodBUrl,
  clayA: clayAUrl,
  clayB: clayBUrl,
  clothA: clothAUrl,
  clothB: clothBUrl,
};

const tex = new Map<ArchTexName, Texture>();
let mill: Scene3DSource | null = null;

let loadPromise: Promise<void> | null = null;

async function loadAll(): Promise<void> {
  const t0 = performance.now();
  await Promise.all([
    ...(Object.keys(URLS) as ArchTexName[]).map(async (k) => {
      try {
        // the 'A' suffix makes texLoad sample the albedo thumbnail (texMeanLin, the 'tone' rule's mean)
        tex.set(k, await loadDataTexture(URLS[k], `arch-${k}`));
      } catch (err) {
        console.error(`[arch] texture ${k} failed`, err);
      }
    }),
    (async () => {
      try {
        mill = await Assets.load<Scene3DSource>(millGlbUrl);
      } catch (err) {
        console.error('[arch] arch_windmill.glb failed', err);
      }
    })(),
  ]);
  (globalThis as { __archLoadMs?: number }).__archLoadMs = Math.round(performance.now() - t0);
}

/** Preloads landmark PBR textures and windmill GLB in parallel during boot. */
export function preloadArchAssets(): Promise<void> {
  if (!(SLICE.on && ARCH_ON)) return Promise.resolve();
  loadPromise ??= loadAll();
  return loadPromise;
}

/** True when the landmark PBR sets of `names` are all loaded (a part whose set failed stays toon). */
export function archHas(...names: ArchTexName[]): boolean {
  return names.every((n) => tex.has(n));
}

/** A loaded landmark set (throws when the slice is off: a slice-only path ran with the flag off). */
export function archTex(name: ArchTexName): Texture {
  const t = tex.get(name);
  if (!t) throw new Error(`[arch] texture ${name} not loaded`);
  return t;
}

/** The slice windmill model (UV parts), or null when the slice is off, `sliceArch=0`, or a file failed. */
export function archMillModel(): Scene3DSource | null {
  return mill && archHas('woodA', 'woodB', 'clayA', 'clayB', 'clothA', 'clothB') ? mill : null;
}
