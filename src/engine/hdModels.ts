import type { Geometry3D, Scene3DSource } from '@pixi/3d';
import { Assets } from 'pixi.js';
import { PERF14 } from '../look/perf14Flag';

/**
 * HD model loader (pipe-12, Goal A WP-1A). Dense, meshopt-packed GLBs (`EXT_meshopt_compression`, made by
 * `tools/meshopt/pack.mjs` or `sunlit_bpy --meshopt`) live in `src/assets/models_hd/<area>/<name>_hd.glb`, OUTSIDE
 * `src/assets/models/**`, so ModelLibrary never boot-loads them: nothing downloads until a feature asks.
 *
 * Key = path below src/assets/models_hd without ".glb", e.g. "landmarks/portal_arch_hd".
 * Use it from your feature's flag module with a top-level await (the archTex.ts pattern), so the builders that import
 * that module see the models when they run:
 *
 *   export const MY_FLAG = SLICE.on && q.get('myflag') === '1';
 *   if (MY_FLAG) await loadHdModels(['landmarks/portal_arch_hd']);
 *   ...
 *   const src = hasHdModel(key) ? getHdModel(key) : getModel(shippedKey);   // fall back to the shipped GLB
 *
 * A missing file is not an error (hasHdModel stays false, the caller keeps the shipped model). A file that fails to
 * load logs one console.error. How-to: tools/meshopt/README.md.
 */
const urls = import.meta.glob(['/src/assets/models_hd/**/*.glb', '!**/*.part*', '!**/*_outline.glb'], {
  query: '?url',
  import: 'default',
  eager: true,
}) as Record<string, string>;

const outlineUrls = import.meta.glob(['../assets/models_hd/**/*_outline.glb', '!**/*.part*'], {
  query: '?url',
  import: 'default',
  eager: true,
}) as Record<string, string>;

const byKey = new Map<string, string>(
  Object.entries(urls).map(([path, url]) => [path.replace('/src/assets/models_hd/', '').replace(/\.glb$/i, ''), url]),
);
const outlineByKey = new Map<string, string>(
  Object.entries(outlineUrls).map(([path, url]) => [path.replace(/^.*models_hd\//, '').replace(/\.glb$/i, ''), url]),
);
const cache = new Map<string, Scene3DSource>();
const pending = new Map<string, Promise<void>>();
const outlineCache = new Map<string, Scene3DSource>();
const outlinePending = new Map<string, Promise<void>>();

function outlineKeyFor(key: string): string {
  if (key.endsWith('_outline')) return key;
  return key.endsWith('_hd') ? key.replace(/_hd$/, '_outline') : `${key}_outline`;
}

function loadOne(
  key: string,
  urlMap: Map<string, string>,
  cacheMap: Map<string, Scene3DSource>,
  pendingMap: Map<string, Promise<void>>,
): Promise<void> | undefined {
  const url = urlMap.get(key);
  if (!url || cacheMap.has(key)) return undefined;
  let p = pendingMap.get(key);
  if (!p) {
    p = (async () => {
      try {
        cacheMap.set(key, await Assets.load<Scene3DSource>(url));
      } catch (err) {
        console.error(`[hdModels] failed to load ${key}`, err);
      }
    })();
    pendingMap.set(key, p);
  }
  return p;
}

/** Loads these HD models (once each), plus matching outline proxies when PERF14.outlineProxy is on. */
export async function loadHdModels(keys: readonly string[]): Promise<void> {
  const t0 = performance.now();
  const tasks: (Promise<void> | undefined)[] = [];
  for (const key of keys) {
    tasks.push(loadOne(key, byKey, cache, pending));
    if (PERF14.outlineProxy) {
      tasks.push(loadOne(outlineKeyFor(key), outlineByKey, outlineCache, outlinePending));
    }
  }
  await Promise.all(tasks);
  const g = globalThis as { __hdModelsMs?: Record<string, number> };
  (g.__hdModelsMs ??= {})[keys.join(',')] = Math.round(performance.now() - t0);
}

/**
 * Loads HD models one by one with frame/timer yields between assets so post-ready
 * network fetches and meshopt WASM decodes do not spike active frames.
 */
export async function loadHdModelsSequentially(keys: readonly string[], yieldMs = 16): Promise<void> {
  const nextFrame = (): Promise<void> =>
    new Promise((resolve) => {
      if (typeof document !== 'undefined' && document.hidden) {
        setTimeout(resolve, yieldMs);
      } else if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => setTimeout(resolve, yieldMs));
      } else {
        setTimeout(resolve, yieldMs);
      }
    });
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const tasks: (Promise<void> | undefined)[] = [loadOne(key, byKey, cache, pending)];
    if (PERF14.outlineProxy) {
      tasks.push(loadOne(outlineKeyFor(key), outlineByKey, outlineCache, outlinePending));
    }
    await Promise.all(tasks);
    if (i + 1 < keys.length) await nextFrame();
  }
}

/** Simplified outline proxy geometry for an HD model (when PERF14.outlineProxy is on and loaded), else null. */
export function hdOutlineGeometry(key: string, meshName?: string): Geometry3D | null {
  if (!PERF14.outlineProxy) return null;
  const m = outlineCache.get(outlineKeyFor(key));
  if (!m) return null;
  if (meshName !== undefined) return m.geometry[meshName] ?? null;
  for (const g of Object.values(m.geometry)) if (g) return g;
  return null;
}

/** True when the file exists in src/assets/models_hd (loaded or not). */
export function hdModelExists(key: string): boolean {
  return byKey.has(key);
}

export function hasHdModel(key: string): boolean {
  return cache.has(key);
}

export function getHdModel(key: string): Scene3DSource {
  const m = cache.get(key);
  if (!m) throw new Error(`[hdModels] model "${key}" not loaded (call loadHdModels first). Loaded: ${[...cache.keys()].join(', ')}`);
  return m;
}

export function listHdModels(): string[] {
  return [...byKey.keys()];
}
