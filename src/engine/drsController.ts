import type { View3D } from '@pixi/3d';
import type { Application } from 'pixi.js';
import { AA, setRenderScale } from './aaFlag';

export type DrsTargetFps = 0 | 60 | 90 | 120;

export interface DrsEngineHost {
  readonly app: Application;
  readonly view3d: View3D;
}

export interface DrsStatus {
  targetFps: DrsTargetFps;
  scale: number;
  active: boolean;
}

/** Discrete 6-step scale ladder to keep WebGPU TexturePool allocations bounded when gcActive is false. */
const DRS_STEPS = [0.75, 0.80, 0.85, 0.90, 0.95, 1.0] as const;

/**
 * Opt-in Dynamic Resolution Scaling (DRS) controller.
 * Keeps native 4K (`1.0x`) untouched by default (`targetFps = 0`); when enabled via `?drs=60|90|120`
 * or HUD toggle, adjusts `view3d.resolution` smoothly along discrete TSR steps with EMA + hysteresis.
 */
export class DrsController {
  private readonly engine: DrsEngineHost;
  private readonly baseScale: number;

  targetFps: DrsTargetFps;
  scale: number;

  private emaMs = 0;
  private warmupFrames = 30;
  private cooldownFrames = 0;

  constructor(engine: DrsEngineHost, initialTarget: DrsTargetFps = 0) {
    this.engine = engine;
    this.baseScale = AA.renderScale;
    this.scale = AA.renderScale;
    this.targetFps = initialTarget;
  }

  update(frameMs: number, frozen: boolean): void {
    if (this.targetFps <= 0 || frozen || frameMs <= 0 || frameMs > 200) return;
    if (this.warmupFrames > 0) {
      this.warmupFrames--;
      return;
    }

    this.emaMs = this.emaMs === 0 ? frameMs : this.emaMs * 0.88 + frameMs * 0.12;
    if (this.cooldownFrames > 0) {
      this.cooldownFrames--;
      return;
    }

    const budgetMs = 1000 / this.targetFps;
    let idx = DRS_STEPS.length - 1;
    let bestDist = Infinity;
    for (let i = 0; i < DRS_STEPS.length; i++) {
      const d = Math.abs(DRS_STEPS[i] - this.scale);
      if (d < bestDist) {
        bestDist = d;
        idx = i;
      }
    }

    if (this.emaMs > budgetMs * 1.08) {
      const drop = this.emaMs > budgetMs * 1.35 ? 2 : 1;
      const nextIdx = Math.max(0, idx - drop);
      if (nextIdx !== idx) {
        this._applyScale(DRS_STEPS[nextIdx]);
        this.cooldownFrames = 30;
      }
    } else if (this.emaMs < budgetMs * 0.85) {
      const nextIdx = Math.min(DRS_STEPS.length - 1, idx + 1);
      if (nextIdx !== idx) {
        this._applyScale(DRS_STEPS[nextIdx]);
        this.cooldownFrames = 45;
      }
    }
  }

  setTarget(fps: number): void {
    const norm: DrsTargetFps = fps <= 0 ? 0 : fps <= 75 ? 60 : fps <= 105 ? 90 : 120;
    this.targetFps = norm;
    this.emaMs = 0;
    this.cooldownFrames = 0;
    this.warmupFrames = norm > 0 ? 15 : 30;
    if (norm === 0) {
      this._applyScale(this.baseScale);
    }
  }

  cycleTarget(): DrsTargetFps {
    const next: DrsTargetFps =
      this.targetFps === 0 ? 60 : this.targetFps === 60 ? 90 : this.targetFps === 90 ? 120 : 0;
    this.setTarget(next);
    return next;
  }

  onResize(): void {
    if (this.scale < 0.999) {
      this.engine.view3d.resolution = this.engine.app.renderer.resolution * this.scale;
    }
  }

  getStatus(): DrsStatus {
    return {
      targetFps: this.targetFps,
      scale: this.scale,
      active: this.targetFps > 0,
    };
  }

  private _applyScale(nextScale: number): void {
    this.scale = nextScale;
    setRenderScale(nextScale);
    this.engine.view3d.resolution =
      nextScale >= 0.999 ? 'inherit' : this.engine.app.renderer.resolution * nextScale;
  }
}
