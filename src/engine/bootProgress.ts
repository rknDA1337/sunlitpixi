/**
 * Monotonic boot loading overlay controller (0-100%).
 * Keeps the HUD hidden until ready and updates the centered loader bar & stage label.
 */
class BootProgressController {
  private pct = 0;
  private finished = false;
  private hideTimer: ReturnType<typeof setTimeout> | null = null;

  private get loaderEl(): HTMLElement | null {
    return typeof document === 'undefined' ? null : document.getElementById('boot-loader');
  }
  private get pctEl(): HTMLElement | null {
    return typeof document === 'undefined' ? null : document.getElementById('boot-pct');
  }
  private get fillEl(): HTMLElement | null {
    return typeof document === 'undefined' ? null : document.getElementById('boot-bar-fill');
  }
  private get stageEl(): HTMLElement | null {
    return typeof document === 'undefined' ? null : document.getElementById('boot-stage');
  }
  private get trackEl(): HTMLElement | null {
    return typeof document === 'undefined' ? null : document.querySelector('.boot-bar-track');
  }

  private render(stage?: string): void {
    const rounded = Math.max(0, Math.min(100, Math.round(this.pct)));
    if (this.pctEl) this.pctEl.textContent = `${rounded}%`;
    if (this.fillEl) this.fillEl.style.width = `${this.pct.toFixed(1)}%`;
    this.trackEl?.setAttribute('aria-valuenow', String(rounded));
    if (stage !== undefined && this.stageEl) this.stageEl.textContent = stage;
  }

  setPhase(stage: string, pct: number): void {
    if (this.finished) return;
    if (pct > this.pct) this.pct = Math.min(100, pct);
    this.render(stage);
  }

  trackAssets(tasks: readonly Promise<unknown>[], fromPct = 10, toPct = 38): void {
    if (this.finished || tasks.length === 0) return;
    const total = tasks.length;
    let done = 0;
    this.setPhase(`Assets 0/${total}`, fromPct);
    for (const t of tasks) {
      void Promise.resolve(t).finally(() => {
        if (this.finished) return;
        done++;
        const next = fromPct + ((toPct - fromPct) * done) / total;
        this.setPhase(`Assets ${done}/${total}`, next);
      });
    }
  }

  setShaders(done: number, total: number, fromPct = 52, toPct = 96): void {
    if (this.finished) return;
    if (total <= 0) {
      this.setPhase('Shaders', fromPct);
      return;
    }
    const clamped = Math.min(done, total);
    const next = fromPct + ((toPct - fromPct) * clamped) / total;
    this.setPhase(`Shaders ${clamped}/${total}`, next);
  }

  finish(): void {
    if (this.finished) return;
    this.finished = true;
    this.pct = 100;
    this.render('Ready');
    if (typeof document === 'undefined') return;
    document.body.classList.remove('is-loading');
    const loader = this.loaderEl;
    if (!loader) return;
    loader.classList.add('is-done');
    if (document.body.classList.contains('hud-hidden')) {
      loader.hidden = true;
      return;
    }
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.hideTimer = setTimeout(() => {
      loader.hidden = true;
      this.hideTimer = null;
    }, 240);
  }

  hideNow(): void {
    if (this.hideTimer) {
      clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
    const loader = this.loaderEl;
    if (loader) {
      loader.classList.add('is-done');
      loader.hidden = true;
    }
  }

  abort(): void {
    this.finished = true;
    if (typeof document !== 'undefined') {
      document.body.classList.remove('is-loading');
    }
    this.hideNow();
  }
}

export const bootProgress = new BootProgressController();

export function isBootLoading(): boolean {
  return typeof document !== 'undefined' && document.body.classList.contains('is-loading');
}
