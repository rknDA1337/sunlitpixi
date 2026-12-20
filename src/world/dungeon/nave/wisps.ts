import type { Container3D } from '@pixi/3d';
import { BoxShape, ParticleSystem3D } from '@pixi/3d/extras';
import type { Texture } from 'pixi.js';
import { makeCanvasTexture } from '../../../geometry/kit/index.ts';

/**
 * Drifting wisps in the nave air (owner: architecture, wave 3 M2, Neon Missing 8). A handful of faint, soft, long
 * streaks that rise slowly and turn as they go: ghost light over the wet floor. Additive, low alpha, few and small
 * on screen (the 240 FPS rule: alpha overdraw stays tiny next to the mist and the beams). 1 draw.
 */
let wispTex: Texture | null = null;
function getWispTexture(): Texture {
  if (wispTex) return wispTex;
  // a soft horizontal streak with a brighter, off-centre head: reads as a curl of light, not a dot
  wispTex = makeCanvasTexture(128, 64, (ctx, w, h) => {
    ctx.clearRect(0, 0, w, h);
    ctx.save();
    ctx.translate(w * 0.5, h * 0.5);
    ctx.scale(1, 0.32);
    const g = ctx.createRadialGradient(w * 0.08, 0, 0, 0, 0, w * 0.5);
    // the falloff lives in rgb too: additive particles add rgb, so a white rgb under low alpha filled the whole
    // ellipse (hard-edged bright discs that the ink filter then contoured)
    g.addColorStop(0, 'rgba(255,255,255,1)');
    g.addColorStop(0.3, 'rgba(140,140,140,0.55)');
    g.addColorStop(0.7, 'rgba(22,22,22,0.1)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(0, 0, w * 0.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }, { mipmaps: true, label: 'nave-wisp' });
  return wispTex;
}

/** Wisps over the nave floor between x0..x1, z0..z1 (parent space), from `y` up. */
export function buildNaveWisps(parent: Container3D, x0: number, x1: number, z0: number, z1: number, y: number): ParticleSystem3D {
  const wisps = new ParticleSystem3D({
    texture: getWispTexture(),
    blendMode: 'add',
    capacity: 16,
    emitRate: 1.4,
    shape: new BoxShape({ width: x1 - x0, height: 0.6, depth: Math.abs(z1 - z0) }),
    life: [8, 12],
    speed: [0.08, 0.2],
    size: [1.0, 1.45],
    sizeEnd: [1.5, 2.1],
    startRotation: [-0.35, 0.35],
    spin: [-0.12, 0.12],
    alpha: 1.0, // M2 gate: at 0.8 the wisps barely read in F5
    alphaEnd: 0,
    color: 0xb4f6ff,
    colorEnd: 0x8a96ff,
    position: { x: (x0 + x1) / 2, y: y + 0.3, z: (z0 + z1) / 2 },
    label: 'nave-wisps',
    parent,
  });
  for (let i = 0; i < 600; i++) wisps.update();
  return wisps;
}
