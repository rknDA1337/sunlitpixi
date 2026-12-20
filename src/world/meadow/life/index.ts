import { Mesh3D, type Container3D } from '@pixi/3d';
import { Texture, Ticker } from 'pixi.js';
import { GPU_SIM } from '../../../fx/gpuSim/GpuSimScheduler';
import { inkMaskBit, registerInkMaskMaterial } from '../../../look/inkMask';
import { makeToon } from '../../../look/materials';
import { WIND } from '../wind';
import { buildButterflySwarm } from './insectGeometry';
import { LIFE_ON, triggerLifeLive } from './lifeFlag';
import { lifeButterflyBit, lifeButterflyPostBit } from './lifeRenderBit';
import { LifeSimPass, lifeDisplay, type LifeProbe, type LifeStats } from './lifeSimPass';
import { SIM2B } from './sim2bFlag';

/**
 * sim-10 (camera-wake insects, Neon r5 plan; was life-10): the meadow's GPU insects (default ON in the slice; `?gpuSimLife=0` = off).
 * The pass steps on the shared GPU sim scheduler; with a root, one merged mesh draws the 168 butterflies from the
 * display textures (lifeRenderBit.ts), hidden until init() has run and again if the pass fails. `__sunlitLife.probe()`
 * reads the agents back. With the flag off buildMeadowLife returns null at once and nothing registers.
 */
export interface MeadowLifeHandle {
  pass: LifeSimPass;
  mesh: Mesh3D | null;
  stats(): LifeStats;
  probe(): Promise<LifeProbe | null>;
}

let handle: MeadowLifeHandle | null = null;
let dragonflyMod: typeof import('./gpuDragonflies') | null = null;

/** Preloads optional GPU dragonfly chunk so `buildMeadowLife()` attaches it synchronously during Wave A2. */
export async function preloadMeadowLifeChunks(): Promise<void> {
  if (!LIFE_ON || !SIM2B.on || dragonflyMod) return;
  try {
    dragonflyMod = await import('./gpuDragonflies');
  } catch (e: unknown) {
    console.warn('[sim2b] dragonflies:', e);
  }
}

function buildSwarmMesh(root: Container3D, pass: LifeSimPass): Mesh3D {
  // r6: the post bit (sun through the wings, glint, rim, ink margin) and the ink picture mask
  const mat = makeToon('creature', {
    vertexColors: true,
    doubleSided: true,
    outline: false,
    extraBits: [lifeButterflyBit, inkMaskBit],
    postBits: [lifeButterflyPostBit],
    label: 'sim10-life-butterflies',
  });
  registerInkMaskMaterial(mat);
  // 11:03 fix: the material copies an array on assignment, so a write to the assigned array never reached the GPU
  // (lfOrigin stayed 0 and every butterfly drew shifted by minus the display origin). Write through mat.data, as the
  // mist does (mistSim10.ts smTime).
  mat.data.lfTime = new Float32Array(4);
  mat.data.lfOrigin = new Float32Array(4);
  const textures = mat.textures as Record<string, Texture>;
  textures.lfPos = new Texture({ source: pass.disp[0], label: 'sim10LifePos' });
  textures.lfVel = new Texture({ source: pass.disp[1], label: 'sim10LifeVel' });
  textures.lfAux = new Texture({ source: pass.disp[2], label: 'sim10LifeAux' });
  const mesh = new Mesh3D({ geometry: buildButterflySwarm().toGeometry(), material: mat, castShadow: false, receiveShadow: true, label: 'sim10-life-butterflies', parent: root });
  mesh.visible = false;
  // the fraction of a tick since the last stepped one (clamped, so a gated pass does not fly them off along v)
  let lastTs = 0;
  // r6b (Neon): lfTime.w = the near-field cut (m): butterflies nearer fade out (soft DoF blobs after a focus rack)
  let lastNearCut = 1.05;
  const sync = (): void => {
    const time = mat.data.lfTime as Float32Array;
    time[0] = WIND.time;
    time[1] = Math.min(Math.max(WIND.time - lastTs, 0), 1 / 30);
    time[3] = lastNearCut;
    mat.update();
  };
  // shown on the first stepped frame after init (the display textures hold agents by then), and the CPU butterflies
  // hide in the same frame (onLifeLive); a failed pass hides it again and the CPU ones come back (onLifeFallback)
  let ready = false;
  let failed = false;
  pass.frameFn = (ox, oy, oz, ts, heroW, nearCut) => {
    lastNearCut = nearCut;
    const origin = mat.data.lfOrigin as Float32Array;
    origin[0] = ox;
    origin[1] = oy;
    origin[2] = oz;
    origin[3] = heroW;
    lastTs = ts;
    sync();
    if (ready && !failed && !mesh.visible) {
      mesh.visible = true;
      triggerLifeLive();
    }
  };
  Ticker.shared.add(sync);
  pass.readyFn = () => {
    ready = true;
  };
  pass.hideFn = () => {
    failed = true;
    mesh.visible = false;
  };
  return mesh;
}

export function buildMeadowLife(root?: Container3D): MeadowLifeHandle | null {
  if (!LIFE_ON) return null;
  if (handle) return handle;
  // a second instance of this module (a dev import by another URL, HMR) reuses the live swarm, never a second pass
  const live = (globalThis as { __sunlitLife?: MeadowLifeHandle }).__sunlitLife;
  if (live) return (handle = live);
  const pass = new LifeSimPass([lifeDisplay('sim10LifePos'), lifeDisplay('sim10LifeVel'), lifeDisplay('sim10LifeAux')]);
  const mesh = root ? buildSwarmMesh(root, pass) : null;
  // sim2-b (`?sim2b=1`): the GPU dragonflies over the stream, one more mesh on the same pass (a dynamic import, so the
  // default build loads nothing new)
  if (root && SIM2B.on) {
    if (dragonflyMod) {
      try {
        dragonflyMod.buildDragonflyMesh(root, pass);
      } catch (e: unknown) {
        console.warn('[sim2b] dragonflies:', e);
      }
    } else {
      void import('./gpuDragonflies')
        .then((m) => m.buildDragonflyMesh(root, pass))
        .catch((e: unknown) => console.warn('[sim2b] dragonflies:', e));
    }
  }
  if (!GPU_SIM.register(pass)) {
    pass.onDisabled();
    return null;
  }
  handle = { pass, mesh, stats: () => pass.stats, probe: () => pass.probe() };
  (globalThis as { __sunlitLife?: MeadowLifeHandle }).__sunlitLife = handle;
  return handle;
}
