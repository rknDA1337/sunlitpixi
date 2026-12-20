import { type Container3D, FlatMaterial, Geometry3D, Mesh3D } from '@pixi/3d';
import { inkMaskBit, registerInkMaskMaterial } from '../../../look/inkMask';
import { registerLookTicker } from '../../../look/lookClock';
import { CLOUD_DRIFT } from '../../../look/materials';
import { SUN_DIR } from '../../../look/palette';
import { skyUniformData } from '../../../look/skyDome';
import { cloudSeaBit } from './cloudSeaBit';
import CloudSeaWorker from './cloudSea.worker?worker';
import {
  CLOUD_SEA,
  cloudSeaDebugLayout as computeDebugLayout,
  computeCloudSeaBuffers,
  type CloudSeaBufferResult,
} from './cloudSeaBuffers';

export { CLOUD_SEA };

/**
 * Billowing sea of clouds around the meadow island (owner: look-dev). One merged mesh, one draw, no shadow,
 * no outline. Shading: `cloudSeaBit.ts`; geometry generation runs off-thread in `cloudSea.worker.ts`.
 */

export const CLOUD_SEA_DAWN = {
  on: true,
  lit: [0.95, 0.88, 1.2],
  shade: [0.94, 0.88, 1.35],
  keyLo: 0.42,
  keyHi: 0.68,
  near: 90,
  far: 220,
};

let seaMaterial: FlatMaterial | null = null;
let seaDawnAmount = 0;

function writeSeaDawn(): void {
  if (!seaMaterial) return;
  const D = CLOUD_SEA_DAWN;
  seaMaterial.data.seaDawn = [D.on ? seaDawnAmount : 0, D.near, D.far, 0];
  seaMaterial.data.seaDawnLit = [D.lit[0], D.lit[1], D.lit[2], D.keyLo];
  seaMaterial.data.seaDawnShade = [D.shade[0], D.shade[1], D.shade[2], D.keyHi];
}

/** The dawn tops amount (zoneAtmosphere: the opening grade amount in the meadow, else 0). Writes only on change. */
export function setCloudSeaDawn(amount: number): void {
  const a = Math.min(1, Math.max(0, amount));
  if (a === seaDawnAmount) return;
  seaDawnAmount = a;
  if (seaMaterial) {
    (seaMaterial.data.seaDawn as Float32Array)[0] = CLOUD_SEA_DAWN.on ? a : 0;
    seaMaterial.update();
  }
}

{
  const g = globalThis as unknown as { __sunlitLook?: Record<string, unknown> };
  const cloudTops = (v?: Partial<typeof CLOUD_SEA_DAWN>): typeof CLOUD_SEA_DAWN => {
    if (v) {
      Object.assign(CLOUD_SEA_DAWN, v);
      writeSeaDawn();
      seaMaterial?.update();
    }
    return { ...CLOUD_SEA_DAWN, lit: [...CLOUD_SEA_DAWN.lit], shade: [...CLOUD_SEA_DAWN.shade] };
  };
  g.__sunlitLook = { ...(g.__sunlitLook ?? {}), cloudTops };
}

export function cloudSeaDebugLayout(): { billows: { x: number; y: number; z: number; r: number; sy: number; heap: number }[]; heaps: number } {
  return computeDebugLayout([CLOUD_DRIFT.x, CLOUD_DRIFT.z]);
}

export interface CloudSea {
  mesh: Mesh3D;
  material: FlatMaterial;
  stats: Record<string, number>;
}

let preloadedBuffers: CloudSeaBufferResult | null = null;
let workerPromise: Promise<void> | null = null;

/** Computes cloud-sea vertex buffers in a dedicated Web Worker in parallel with asset fetches & WebGPU init. */
export function startCloudSeaWorker(): Promise<void> {
  if (preloadedBuffers) return Promise.resolve();
  if (workerPromise) return workerPromise;
  if (typeof Worker === 'undefined') return Promise.resolve();
  workerPromise = new Promise<void>((resolve) => {
    try {
      const worker = new CloudSeaWorker();
      worker.onmessage = (ev: MessageEvent<CloudSeaBufferResult>) => {
        preloadedBuffers = ev.data;
        worker.terminate();
        resolve();
      };
      worker.onerror = () => {
        worker.terminate();
        resolve();
      };
      worker.postMessage({
        sunDir: [SUN_DIR[0], SUN_DIR[1], SUN_DIR[2]],
        cloudDrift: [CLOUD_DRIFT.x, CLOUD_DRIFT.z],
      });
    } catch {
      resolve();
    }
  });
  return workerPromise;
}

/** Synchronous fallback pre-build when worker is skipped or unavailable. */
export function preloadCloudSeaGeometry(): void {
  preloadedBuffers ??= computeCloudSeaBuffers(SUN_DIR, [CLOUD_DRIFT.x, CLOUD_DRIFT.z]);
}

/** Builds the cloud sea under `parent` (the meadow root, so it hides in the dungeon). */
export function buildCloudSea(parent: Container3D): CloudSea {
  const buf = preloadedBuffers ?? computeCloudSeaBuffers(SUN_DIR, [CLOUD_DRIFT.x, CLOUD_DRIFT.z]);
  preloadedBuffers = null;
  const geometry = new Geometry3D({
    positions: buf.pos,
    normals: buf.nor,
    colors: buf.col,
    colors1: buf.col1,
    indices: buf.idx,
  });
  const stats = buf.stats;
  const material = new FlatMaterial({ fog: false, extraBits: [cloudSeaBit, inkMaskBit] });
  Object.assign(material.data, skyUniformData());
  material.data.seaParams = [CLOUD_SEA.floorY, CLOUD_SEA.hazeScale, CLOUD_SEA.hazeMax, CLOUD_SEA.breathe];
  material.data.seaEdge = [CLOUD_SEA.center.x, CLOUD_SEA.center.z, CLOUD_SEA.rimStart, CLOUD_SEA.rimEnd];
  material.data.seaWind = [CLOUD_DRIFT.x * 0.35, CLOUD_DRIFT.z * 0.35, 0, 0];
  material.data.seaInk = [CLOUD_SEA.inkStroke, 55, 125, 0.6];
  seaMaterial = material;
  writeSeaDawn();
  registerInkMaskMaterial(material);
  const mesh = new Mesh3D({
    geometry,
    material,
    castShadow: false,
    receiveShadow: false,
    label: 'vista-cloud-sea',
    parent,
  });
  registerLookTicker((time) => {
    const s = material.data.skySun as Float32Array;
    s[3] = time;
    material.update();
  });
  return { mesh, material, stats };
}
