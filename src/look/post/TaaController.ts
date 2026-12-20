import type { View3D } from '@pixi/3d';
import type { Application, Renderer } from 'pixi.js';
import { AA } from '../../engine/aaFlag';
import { INK_STATE } from '../inkMask';
import { TAA_STATE } from './taaState';
import type { TaaEffect } from './TaaEffect';

function halton(index: number, base: number): number {
  let f = 1;
  let r = 0;
  let i = index;
  while (i > 0) {
    f /= base;
    r += f * (i % base);
    i = Math.floor(i / base);
  }
  return r;
}

/**
 * Manages sub-pixel Halton(2, 3) camera jitter, history invalidation, ink-mode suppression,
 * and deterministic multi-frame convergence for TAA (`AA.mode === 'taa'`).
 */
export class TaaController {
  readonly enabled: boolean;
  private readonly samples: Float32Array;
  private readonly app: Application;
  private readonly view3d: View3D;
  private effect: TaaEffect | null = null;
  private sampleIndex = 0;
  private hasRendered = false;

  get sampleCount(): number {
    return AA.renderScale < 0.99 ? 16 : 8;
  }

  constructor(app: Application, view3d: View3D) {
    this.app = app;
    this.view3d = view3d;
    this.enabled = AA.mode === 'taa';
    this.samples = new Float32Array(16 * 2);
    for (let i = 0; i < 16; i++) {
      // 1-based Halton(2, 3) centered in [-0.5, +0.5] scene pixels.
      this.samples[i * 2] = halton(i + 1, 2) - 0.5;
      this.samples[i * 2 + 1] = halton(i + 1, 3) - 0.5;
    }

    const prevOnRender = view3d.onRender;
    view3d.onRender = (renderer: Renderer) => {
      prevOnRender?.(renderer);
      this.onViewRender(renderer);
    };
  }

  /** Links the active TaaEffect so converge() can perform equal-weight supersampling. */
  setEffect(effect: TaaEffect | null): void {
    this.effect = effect;
  }

  /** Invalidates temporal history and zeroes sub-pixel jitter (call on cuts, teleports, bookmarks). */
  reset(): void {
    this.view3d.camera.resetHistory();
    this.hasRendered = false;
    this.sampleIndex = 0;
    this.view3d.camera.jitter.set(0, 0);
    TAA_STATE.historyValid = false;
    TAA_STATE.jitterPx[0] = 0;
    TAA_STATE.jitterPx[1] = 0;
    TAA_STATE.jitterUv[0] = 0;
    TAA_STATE.jitterUv[1] = 0;
  }

  /**
   * Runs `steps` synchronous `app.render()` calls stepping Halton jitter while keeping
   * `lookTime`/`sceneTime` frozen so static captures get full temporal AA convergence.
   */
  converge(steps = 8): void {
    const n = Math.max(1, Math.round(steps));
    if (!this.enabled) {
      this.app.render();
      return;
    }
    this.reset();
    try {
      for (let i = 0; i < n; i++) {
        this.effect?.setConvergeAlpha(1 / (i + 1));
        this.app.render();
      }
    } finally {
      this.effect?.setConvergeAlpha(null);
    }
  }

  private onViewRender(renderer: Renderer): void {
    const inkSuppressed = INK_STATE.mix > 0.01 || INK_STATE.wipe < 1.19;
    if (!this.enabled || inkSuppressed) {
      this.hasRendered = false;
      this.sampleIndex = 0;
      this.view3d.camera.jitter.set(0, 0);
      TAA_STATE.active = false;
      TAA_STATE.historyValid = false;
      TAA_STATE.jitterPx[0] = 0;
      TAA_STATE.jitterPx[1] = 0;
      TAA_STATE.jitterUv[0] = 0;
      TAA_STATE.jitterUv[1] = 0;
      return;
    }

    const targetRes = renderer.resolution || this.app.renderer.resolution || 1;
    const sceneRes = this.view3d.resolution === 'inherit' ? targetRes : this.view3d.resolution;
    const sceneW = Math.max(1, Math.round(this.view3d.width * sceneRes));
    const sceneH = Math.max(1, Math.round(this.view3d.height * sceneRes));

    const idx = this.sampleIndex;
    this.sampleIndex = (idx + 1) % this.sampleCount;
    const jx = this.samples[idx * 2];
    const jy = this.samples[idx * 2 + 1];

    this.view3d.camera.jitter.set(jx, jy);
    TAA_STATE.active = true;
    TAA_STATE.historyValid = this.hasRendered;
    this.hasRendered = true;
    TAA_STATE.jitterPx[0] = jx;
    TAA_STATE.jitterPx[1] = jy;
    TAA_STATE.jitterUv[0] = jx / sceneW;
    TAA_STATE.jitterUv[1] = jy / sceneH;
  }

  destroy(): void {
    this.effect?.destroy();
    this.effect = null;
  }
}
