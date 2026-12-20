import { clamp } from '../engine/mathUtils';

const BASE_RAD_PER_PX = 0.0020;
const MIN_SENS = 0.1;
const MAX_SENS = 3.0;
const DEFAULT_SENS = 1.0;
const STORAGE_KEY = 'sunlit.mouseSensitivity';

export interface MouseLookCallbacks {
  isActive: () => boolean;
  onLockedPrimaryDown?: () => void;
}

export interface MouseDelta {
  dx: number;
  dy: number;
}

function loadSensitivity(): number {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_SENS;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return DEFAULT_SENS;
    return clamp(parsed, MIN_SENS, MAX_SENS);
  } catch {
    return DEFAULT_SENS;
  }
}

function saveSensitivity(value: number): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, value.toFixed(2));
  } catch {
    // Ignore storage quota or private-mode failures.
  }
}

/**
 * Encapsulates pointer-lock acquisition (with unadjusted raw movement fallback),
 * lock-acquire cursor-warp settle filtering, coalesced high-polling-rate events,
 * adaptive spike rejection, drag-look fallback, and persisted sensitivity.
 */
export class MouseLook {
  private readonly canvas: HTMLCanvasElement;
  private readonly cb: MouseLookCallbacks;

  private sensitivity = loadSensitivity();
  private readonly sensListeners = new Set<(value: number) => void>();

  private accumX = 0;
  private accumY = 0;
  private recentMag = 0;
  private lockSettleEvents = 0;
  private lockSettleUntil = 0;
  private lastSampleTs = 0;

  private dragLook = false;
  private lastDragX = 0;
  private lastDragY = 0;
  private zoomMouseHeld = false;
  private rejectedSpikes = 0;

  constructor(canvas: HTMLCanvasElement, cb: MouseLookCallbacks) {
    this.canvas = canvas;
    this.cb = cb;
    this.bind();
  }

  isLocked(): boolean {
    return document.pointerLockElement === this.canvas;
  }

  isZoomMouseHeld(): boolean {
    return this.zoomMouseHeld;
  }

  getSensitivity(): number {
    return this.sensitivity;
  }

  getRadiansPerPx(): number {
    return BASE_RAD_PER_PX * this.sensitivity;
  }

  setSensitivity(value: number): void {
    const next = Math.round(clamp(Number.isFinite(value) ? value : DEFAULT_SENS, MIN_SENS, MAX_SENS) * 100) / 100;
    if (next === this.sensitivity) return;
    this.sensitivity = next;
    saveSensitivity(next);
    for (const fn of this.sensListeners) fn(next);
  }

  resetSensitivity(): void {
    this.setSensitivity(DEFAULT_SENS);
  }

  onSensitivityChange(fn: (value: number) => void): () => void {
    this.sensListeners.add(fn);
    return () => {
      this.sensListeners.delete(fn);
    };
  }

  consumeDelta(out: MouseDelta): boolean {
    out.dx = this.accumX;
    out.dy = this.accumY;
    this.accumX = 0;
    this.accumY = 0;
    return out.dx !== 0 || out.dy !== 0;
  }

  clearTransient(): void {
    this.accumX = 0;
    this.accumY = 0;
    this.dragLook = false;
    this.zoomMouseHeld = false;
    this.recentMag = 0;
  }

  getDebugState(): { sensitivity: number; pointerLocked: boolean; rejectedSpikes: number } {
    return {
      sensitivity: this.sensitivity,
      pointerLocked: this.isLocked(),
      rejectedSpikes: this.rejectedSpikes,
    };
  }

  requestLock(): void {
    const req = this.canvas.requestPointerLock as
      | ((options?: { unadjustedMovement?: boolean }) => Promise<void> | undefined)
      | undefined;
    if (!req) return;
    try {
      const p = req.call(this.canvas, { unadjustedMovement: true });
      if (p && typeof p.catch === 'function') {
        p.catch((err: unknown) => {
          const name = (err as { name?: string } | null)?.name;
          if (name === 'NotSupportedError' || name === 'TypeError') {
            try {
              const fallback = this.canvas.requestPointerLock?.() as unknown as Promise<void> | undefined;
              if (fallback && typeof fallback.catch === 'function') fallback.catch(() => {});
            } catch {
              // Ignore pointer lock cooldown / headless restrictions.
            }
          }
        });
      }
    } catch {
      try {
        const fallback = this.canvas.requestPointerLock?.() as unknown as Promise<void> | undefined;
        if (fallback && typeof fallback.catch === 'function') fallback.catch(() => {});
      } catch {
        // Ignore pointer lock cooldown / headless restrictions.
      }
    }
  }

  private pushSample(dx: number, dy: number, now: number): void {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
    if (dx === 0 && dy === 0) return;

    // Decay recent motion baseline between idle gaps (> 60 ms)
    if (now - this.lastSampleTs > 60) this.recentMag *= 0.25;
    this.lastSampleTs = now;

    const mag = Math.hypot(dx, dy);
    if (mag > 260 || (mag > 140 && this.recentMag < 18)) {
      this.rejectedSpikes++;
      return;
    }

    this.recentMag = this.recentMag * 0.8 + mag * 0.2;
    this.accumX += dx;
    this.accumY += dy;
  }

  private bind(): void {
    this.canvas.addEventListener('contextmenu', (e) => e.preventDefault());

    this.canvas.addEventListener('pointerdown', (e) => {
      if (!this.cb.isActive()) return;
      if (e.button === 2) {
        this.zoomMouseHeld = true;
        return;
      }
      if (e.button !== 0) return;

      if (this.isLocked()) {
        this.cb.onLockedPrimaryDown?.();
        return;
      }

      const active = document.activeElement as HTMLElement | null;
      if (active && active !== document.body && typeof active.blur === 'function') {
        active.blur();
      }
      this.dragLook = true;
      this.lastDragX = e.clientX;
      this.lastDragY = e.clientY;
      this.requestLock();
    });

    window.addEventListener('pointerup', (e) => {
      if (e.button === 2) this.zoomMouseHeld = false;
      if (e.button === 0) this.dragLook = false;
    });

    window.addEventListener('pointermove', (e) => {
      if (!this.cb.isActive()) return;
      const locked = this.isLocked();
      if (!locked && !this.dragLook) return;

      const now = performance.now();
      if (locked) {
        if (this.lockSettleEvents > 0 || now < this.lockSettleUntil) {
          if (this.lockSettleEvents > 0) this.lockSettleEvents--;
          return;
        }
        const coalesced = e.getCoalescedEvents?.();
        if (coalesced && coalesced.length > 0) {
          let hasNonZero = false;
          for (let i = 0; i < coalesced.length; i++) {
            const c = coalesced[i];
            if (c.movementX !== 0 || c.movementY !== 0) {
              hasNonZero = true;
              break;
            }
          }
          if (hasNonZero) {
            for (let i = 0; i < coalesced.length; i++) {
              const c = coalesced[i];
              this.pushSample(c.movementX, c.movementY, now);
            }
            return;
          }
        }
        this.pushSample(e.movementX, e.movementY, now);
      } else {
        const dx = e.clientX - this.lastDragX;
        const dy = e.clientY - this.lastDragY;
        this.lastDragX = e.clientX;
        this.lastDragY = e.clientY;
        this.pushSample(dx, dy, now);
      }
    });

    document.addEventListener('pointerlockchange', () => {
      if (this.isLocked()) {
        this.dragLook = false;
        this.accumX = 0;
        this.accumY = 0;
        this.recentMag = 0;
        this.lockSettleEvents = 2;
        this.lockSettleUntil = performance.now() + 35;
        const active = document.activeElement as HTMLElement | null;
        if (active && active !== document.body && typeof active.blur === 'function') {
          active.blur();
        }
      } else {
        this.clearTransient();
      }
    });

    window.addEventListener('blur', () => this.clearTransient());
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.clearTransient();
    });
  }
}
