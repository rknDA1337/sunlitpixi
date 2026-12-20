import type { ShaderBit } from '@pixi/3d';
import { Container3D, seededRandom } from '@pixi/3d';
import { Ticker } from 'pixi.js';
import { WIND } from './wind';
import { ParticleSystem3D, ConeShape } from '@pixi/3d/extras';
import { createSoftDotTexture } from '../../geometry/ProceduralTextures';
import { buildGpuDrift } from './drift/gpuDrift';
import { LIFE_ON, triggerLifeFallback } from './life/lifeFlag';

export interface MeadowAmbientLife {
  pollen: ParticleSystem3D;
}

let lifeMod: typeof import('./life') | null = null;

/** Preloads the GPU meadow life modules so Wave-A2 world construction registers them synchronously. */
export async function preloadAmbientLifeChunks(): Promise<void> {
  if (!LIFE_ON) return;
  try {
    lifeMod ??= await import('./life');
    await lifeMod.preloadMeadowLifeChunks();
  } catch {
    triggerLifeFallback();
  }
}

/**
 * Near-camera fade (nature, wave 3 M2): a mote that drifts to within ~2.5 m of the camera fades out and shrinks,
 * so it never fills the frame as a big pale disc (creative r2, the "sky glow" crop). Composed after the system's
 * own bits, so it scales their life ramps. Vertex stage only: no extra attributes, no extra draws.
 */
const pollenNearFadeBit: ShaderBit = {
  name: 'sunlitPollenNearFade',
  gpu: {
    vertex: {
      beforeTransform: /* wgsl */ `
  let pnDist = distance(position.xyz, camera.uCameraPosition);
  particleColor.a *= smoothstep(0.7, 2.6, pnDist);
  particleSize *= mix(0.45, 1.0, smoothstep(0.3, 2.6, pnDist));
`,
    },
  },
  gl: {
    vertex: {
      beforeTransform: /* glsl */ `
  float pnDist = distance(position.xyz, uCameraPosition);
  particleColor.a *= smoothstep(0.7, 2.6, pnDist);
  particleSize *= mix(0.45, 1.0, smoothstep(0.3, 2.6, pnDist));
`,
    },
  },
};

/**
 * Small ambient particles: sunlit pollen motes (pre-warmed).
 *
 * (wave 6, nature 6) Seeded and stepped from the scene clock, so a capture at the same t shows the same motes: a
 * fixed 60 Hz step count since the last clock reset (`WIND.time` going back restarts the stream and re-warms it), not
 * the real-time ticker.
 */
export function buildMeadowAmbientLife(root: Container3D): MeadowAmbientLife {
  const softDot = createSoftDotTexture();

  // --- Sunlit Pollen Motes ---
  const pollen = new ParticleSystem3D({
    texture: softDot,
    blendMode: 'add',
    capacity: 120,
    emitRate: 18,
    shape: new ConeShape({ angle: 85, radius: 14 }),
    life: [4, 7],
    speed: [0.15, 0.35],
    size: [0.1, 0.18],
    sizeEnd: 0.04,
    alpha: 0.55,
    alphaEnd: 0,
    color: 0xfff5aa,
    colorEnd: 0xffffff,
    position: { x: 0, y: 2.5, z: 6 },
    extraBits: [pollenNearFadeBit],
    label: 'meadow-pollen',
    parent: root,
    autoUpdate: false,
    createRandom: () => seededRandom('meadow-pollen'),
  });
  const step = new Ticker();
  step.autoStart = false;
  step.deltaMS = 1000 / 60;
  // warm up for the longest mote life (7 s), so a restarted cloud is as full as one that has run for minutes
  const warm = () => {
    pollen.clear();
    pollen.gotoAndPlay(0);
    for (let i = 0; i < 420; i++) pollen.update(step);
  };
  warm();
  let t0 = WIND.time, lastT = WIND.time, done = 0;
  // drift-10 (WP-2D.1): the GPU drift particles (default ON, `?gpuDrift=0` off) replace these 120 motes; the CPU cloud hides and
  // stops stepping once the GPU pass exists, and comes back (re-warmed) if the GPU pass fails
  let cpuOn = true;
  buildGpuDrift(root, (on) => {
    if (on === cpuOn) return;
    cpuOn = on;
    pollen.visible = on;
    if (on) {
      warm();
      t0 = lastT = WIND.time;
      done = 0;
    }
  });
  Ticker.shared.add(() => {
    if (!cpuOn) return;
    const t = WIND.time;
    if (t < lastT - 1e-6) {
      warm();
      t0 = t;
      done = 0;
    }
    lastT = t;
    const want = Math.floor((t - t0) * 60 + 1e-6);
    // a long stall (hidden tab) skips ahead instead of replaying minutes of steps
    if (want - done > 600) done = want - 600;
    while (done < want) {
      pollen.update(step);
      done++;
    }
  });

  // sim-10 (gpuSimLife, default ON in the slice; `?gpuSimLife=0` = off): the GPU camera-wake butterflies (src/world/meadow/life); flag off = that module
  // is never loaded. A failed load brings the CPU butterflies back (FoliageBuilder.ts).
  if (LIFE_ON) {
    if (lifeMod) {
      try {
        lifeMod.buildMeadowLife(root);
      } catch {
        triggerLifeFallback();
      }
    } else {
      void import('./life').then((m) => m.buildMeadowLife(root), () => triggerLifeFallback());
    }
  }

  return { pollen };
}
