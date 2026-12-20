import { ImageSource, Texture } from 'pixi.js';
import { loadDataTexture } from '../../../look/pbr/texLoad';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { WATER9 } from './water9Flag';
import { WATER10, WATER10_FALL } from './water10Flag';
import riverbedAUrl from './assets/riverbed_a.webp?url';
import riverbedBUrl from './assets/riverbed_b.webp?url';
import bankAUrl from './assets/bank_a.webp?url';
import bankBUrl from './assets/bank_b.webp?url';
// water-10: seamless spectral waves + photon-splat caustics (baked by shots/water10/tools/bake_waves.py, seed 1010)
import water10WavesAUrl from './assets/water10_waves_a.webp?url';
import water10WavesBUrl from './assets/water10_waves_b.webp?url';

export type WaterTexKey =
  | 'riverbedA'
  | 'riverbedB'
  | 'bankA'
  | 'bankB'
  | 'waterWavesA'
  | 'waterWavesB'
  | 'water10WavesA'
  | 'water10WavesB';

const URLS: Record<WaterTexKey, string> = {
  riverbedA: riverbedAUrl,
  riverbedB: riverbedBUrl,
  bankA: bankAUrl,
  bankB: bankBUrl,
  waterWavesA: water10WavesAUrl,
  waterWavesB: water10WavesBUrl,
  water10WavesA: water10WavesAUrl,
  water10WavesB: water10WavesBUrl,
};

function solidPlaceholder(r: number, g: number, b: number, a: number, label: string): Texture {
  const c = new OffscreenCanvas(4, 4);
  const ctx = c.getContext('2d')!;
  const img = ctx.createImageData(4, 4);
  for (let i = 0; i < img.data.length; i += 4) {
    img.data[i] = r;
    img.data[i + 1] = g;
    img.data[i + 2] = b;
    img.data[i + 3] = a;
  }
  ctx.putImageData(img, 0, 0);
  const source = new ImageSource({ resource: c, alphaMode: 'no-premultiply-alpha', label });
  source.style.addressMode = 'repeat';
  source.style.update();
  return new Texture({ source });
}

const current = new Map<WaterTexKey, Texture>();
const bindings: { material: { textures: Record<string, unknown>; update(): void }; slot: string; key: WaterTexKey }[] = [];
const keyPromises = new Map<WaterTexKey, Promise<void>>();
let loadPromise: Promise<void> | null = null;

function loadKey(key: WaterTexKey): Promise<void> {
  const hit = keyPromises.get(key);
  if (hit) return hit;
  const p = loadDataTexture(URLS[key], `water-${key}`, { thumb: false }).then((tex) => {
    current.set(key, tex);
    for (const b of bindings) {
      if (b.key === key) {
        b.material.textures[b.slot] = tex;
        b.material.update();
      }
    }
  });
  keyPromises.set(key, p);
  return p;
}

function ensurePlaceholders(): void {
  if (current.size > 0) return;
  current.set('riverbedA', solidPlaceholder(110, 102, 92, 128, 'water-ph-riverbedA'));
  current.set('riverbedB', solidPlaceholder(128, 128, 200, 210, 'water-ph-riverbedB'));
  current.set('bankA', solidPlaceholder(92, 96, 76, 128, 'water-ph-bankA'));
  current.set('bankB', solidPlaceholder(128, 128, 205, 210, 'water-ph-bankB'));
  current.set('waterWavesA', solidPlaceholder(128, 128, 128, 0, 'water-ph-wavesA'));
  current.set('waterWavesB', solidPlaceholder(128, 128, 128, 0, 'water-ph-wavesB'));
  current.set('water10WavesA', solidPlaceholder(128, 128, 128, 0, 'water-ph-w10A'));
  current.set('water10WavesB', solidPlaceholder(128, 128, 128, 0, 'water-ph-w10B'));
}

/** Kick off parallel non-premultiplied texture loads when SLICE.on. Safe to call multiple times. */
export function startWaterTextureLoad(): Promise<void> {
  if (!SLICE.on) return Promise.resolve();
  ensurePlaceholders();
  if (loadPromise) return loadPromise;
  const eagerLegacy = !WATER9 || !WATER10 || !WATER10_FALL;
  const keys = (Object.keys(URLS) as WaterTexKey[]).filter(
    (k) => eagerLegacy || (k !== 'waterWavesA' && k !== 'waterWavesB'),
  );
  loadPromise = Promise.all(keys.map(loadKey)).then(() => undefined);
  // chain, never overwrite: promises chained before this (GPU sim scheduler ready, compute mist ready) must stay awaited
  const g = globalThis as { __waterTexReady?: Promise<void> };
  g.__waterTexReady = Promise.all([g.__waterTexReady, loadPromise]).then(() => undefined);
  return loadPromise;
}

/** Bind a water/bed texture slot immediately (placeholder if still loading) and auto-swap once decoded. */
export function bindWaterTex(
  material: { textures: Record<string, unknown>; update(): void },
  slot: string,
  key: WaterTexKey,
): void {
  startWaterTextureLoad();
  material.textures[slot] = current.get(key)!;
  bindings.push({ material, slot, key });
  if (SLICE.on && !keyPromises.has(key)) {
    const p = loadKey(key);
    const g = globalThis as { __waterTexReady?: Promise<void> };
    g.__waterTexReady = Promise.all([g.__waterTexReady, p]).then(() => undefined);
  }
}
