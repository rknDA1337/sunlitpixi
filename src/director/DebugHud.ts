import type { DemoEngine } from '../engine/DemoEngine';
import type { PlayerController } from '../player/PlayerController';
import { FILTER_PRESETS, type InkFilterEffect } from '../shaders/inkFilterEffect';

export class DebugHud {
  private readonly statusEl = document.getElementById('hud-status');
  private readonly camBtn = document.getElementById('btn-cam');
  private readonly drsBtn = document.getElementById('btn-drs');
  private readonly trailerBtn = document.getElementById('btn-trailer');
  private readonly reticleEl = document.getElementById('fps-reticle');
  private readonly promptEl = document.getElementById('fps-prompt');
  private showPerf = true;
  private accum = 0;

  togglePerf(): void {
    this.showPerf = !this.showPerf;
    if (this.statusEl) this.statusEl.style.display = this.showPerf ? '' : 'none';
  }

  toggleAllHud(): void {
    document.body.classList.toggle('hud-hidden');
  }

  update(dt: number, engine: DemoEngine, inkFilter: InkFilterEffect, player?: PlayerController): void {
    const pointerLocked = document.pointerLockElement === engine.app.canvas;
    const inFps = engine.cameraMode === 'fps' && pointerLocked;
    const prompt = inFps && player ? player.getInteractPrompt() : null;
    if (this.reticleEl) {
      this.reticleEl.hidden = !inFps;
      this.reticleEl.classList.toggle('is-interact', Boolean(prompt));
    }
    if (this.promptEl) {
      this.promptEl.hidden = !prompt;
      if (prompt) this.promptEl.textContent = `[E] ${prompt}`;
    }

    this.accum += dt;
    if (this.accum < 0.15) return;
    this.accum = 0;

    if (this.statusEl && this.showPerf) {
      const preset = FILTER_PRESETS[inkFilter.activePresetId].name;
      const fps = Math.round(engine.telemetry.fps);
      const ms = engine.telemetry.frameMs.toFixed(1);
      const zone = engine.telemetry.zone === 'meadow' ? 'Meadow' : 'Dungeon';
      const drsBadge =
        engine.telemetry.drsTargetFps > 0 || engine.telemetry.renderScale < 0.995
          ? ` · ${Math.round(engine.telemetry.renderScale * 100)}%`
          : '';
      this.statusEl.textContent = `WebGPU · ${fps} FPS (${ms}ms) · ${zone} · ${preset}${drsBadge}`;
    }

    if (this.camBtn) {
      this.camBtn.textContent = engine.cameraMode === 'fly' ? 'Mode: Fly' : 'Mode: FPS';
    }
    if (this.drsBtn) {
      this.drsBtn.textContent =
        engine.telemetry.drsTargetFps > 0 ? `DRS: ${engine.telemetry.drsTargetFps}` : 'DRS: Off';
    }
    if (this.trailerBtn) {
      this.trailerBtn.textContent = engine.cameraMode === 'trailer' ? '■ Stop Trailer (P)' : '▶ Trailer (P)';
    }
  }
}
