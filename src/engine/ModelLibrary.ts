import type { Geometry3D, Scene3DSource } from '@pixi/3d';
import { Assets } from 'pixi.js';

/**
 * Lead-owned. Loads every GLB under src/assets/models/** once at boot (before any world is built),
 * so world/entity builders can fetch models synchronously.
 *
 * Key = path below src/assets/models without ".glb", e.g. "landmarks/windmill".
 * Add a model: export it with Blender to src/assets/models/<owner>/<name>.glb (see tools/blender/).
 * Vite discovers new files automatically (page reloads).
 */
const urls = import.meta.glob(['/src/assets/models/**/*.glb', '!**/*.part*', '!**/_build/**'], { query: '?url', import: 'default', eager: true }) as Record<string, string>;

const cache = new Map<string, Scene3DSource>();
const pending = new Map<string, Promise<void>>();

const DUNGEON_MODEL_KEYS = new Set([
  'creatures/chest',
  'creatures/skeleton',
  'creatures/relic',
]);

const DEFERRED_MEADOW_MODEL_KEYS = new Set([
  'overlook/overlook',
  'meadow/islandHull',
  'meadow/islandRocks',
]);

const isDungeonKey = (key: string): boolean => key.startsWith('dungeon/') || DUNGEON_MODEL_KEYS.has(key);
const isDeferredMeadowKey = (key: string): boolean => DEFERRED_MEADOW_MODEL_KEYS.has(key);
const isStage2Key = (key: string): boolean => isDungeonKey(key) || isDeferredMeadowKey(key);

function loadModelKey(key: string, url: string): Promise<void> {
  if (cache.has(key)) return Promise.resolve();
  let p = pending.get(key);
  if (!p) {
    p = Assets.load<Scene3DSource>(url)
      .then((src) => {
        cache.set(key, src);
      })
      .catch((err) => {
        console.error(`[ModelLibrary] failed to load ${key}`, err);
      });
    pending.set(key, p);
  }
  return p;
}

/** Preloads Stage-1 Meadow GLBs needed before Wave A so Dungeon/Overlook/IslandHull don't contend on boot. */
export async function preloadMeadowModels(skipKeys?: ReadonlySet<string>): Promise<void> {
  const tasks: Promise<void>[] = [];
  for (const [path, url] of Object.entries(urls)) {
    const key = path.replace('/src/assets/models/', '').replace(/\.glb$/i, '');
    if (!isStage2Key(key) && !skipKeys?.has(key)) tasks.push(loadModelKey(key, url));
  }
  await Promise.all(tasks);
}

/** Preloads Stage-2 Dungeon & creature GLBs needed for Dungeon world construction and Tier-2 capture. */
export async function preloadDungeonModels(): Promise<void> {
  const tasks: Promise<void>[] = [];
  for (const [path, url] of Object.entries(urls)) {
    const key = path.replace('/src/assets/models/', '').replace(/\.glb$/i, '');
    if (isDungeonKey(key)) tasks.push(loadModelKey(key, url));
  }
  await Promise.all(tasks);
}

/** Preloads deferred Stage-3 Meadow GLBs (overlook, islandHull, islandRocks) in background after ready. */
export async function preloadDeferredMeadowModels(): Promise<void> {
  const tasks: Promise<void>[] = [];
  for (const [path, url] of Object.entries(urls)) {
    const key = path.replace('/src/assets/models/', '').replace(/\.glb$/i, '');
    if (isDeferredMeadowKey(key)) tasks.push(loadModelKey(key, url));
  }
  await Promise.all(tasks);
}

/** Preloads deferred Stage-3 Meadow GLBs sequentially with yields, skipping keys overridden by HD assets. */
export async function preloadDeferredMeadowModelsSequential(
  skipKeys?: ReadonlySet<string>,
  yieldMs = 16,
): Promise<void> {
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
  const list: Array<[string, string]> = [];
  for (const [path, url] of Object.entries(urls)) {
    const key = path.replace('/src/assets/models/', '').replace(/\.glb$/i, '');
    if (isDeferredMeadowKey(key) && !skipKeys?.has(key)) list.push([key, url]);
  }
  for (let i = 0; i < list.length; i++) {
    await loadModelKey(list[i][0], list[i][1]);
    if (i + 1 < list.length) await nextFrame();
  }
}

/** Preloads Stage-2 GLBs (dungeon, chest/skeleton/relic, overlook, islandHull/islandRocks). */
export async function preloadStage2Models(): Promise<void> {
  await Promise.all([preloadDungeonModels(), preloadDeferredMeadowModels()]);
}

export async function preloadModels(): Promise<void> {
  await Promise.all([preloadMeadowModels(), preloadStage2Models()]);
}

export function hasModel(key: string): boolean {
  return cache.has(key);
}

export function getModel(key: string): Scene3DSource {
  const m = cache.get(key);
  if (!m) throw new Error(`[ModelLibrary] model "${key}" not loaded. Known: ${[...cache.keys()].join(', ')}`);
  return m;
}

/**
 * All primitive geometries of a model's meshes (in mesh-local space; node transforms are NOT applied,
 * so export from Blender with transforms applied and the pivot at the origin).
 * Use them with your own toon material (vertexColors: true) in Mesh3D or BatchedMesh3D.
 */
export function getModelGeometries(key: string): Geometry3D[] {
  return getModel(key).geometries.flat();
}

/** The geometry of one named Blender mesh/object (falls back to the first geometry). */
export function getModelGeometry(key: string, meshName?: string): Geometry3D {
  const m = getModel(key);
  if (meshName && m.geometry[meshName]) return m.geometry[meshName];
  const first = m.geometries.flat()[0];
  if (!first) throw new Error(`[ModelLibrary] model "${key}" has no geometry`);
  return first;
}

export function listModels(): string[] {
  return [...cache.keys()];
}
