/**
 * Coordinates lazy foliage chunk materialization and visibility sync for `groundTiers11` and `MicroScatter`.
 * Initial boot builds only chunks visible around spawn (+1 representative per pipeline/material); offscreen
 * chunks build incrementally on idle ticks after `ready`, or synchronously via `syncFoliageChunksNow()`.
 */
const syncCallbacks: Array<() => void> = [];
const hydrateSteppers: Array<(budget: number) => number> = [];
let hydrateTimer: number | null = null;

export function registerFoliageSync(syncFn: () => void, hydrateStepFn: (budget: number) => number): void {
  syncCallbacks.push(syncFn);
  hydrateSteppers.push(hydrateStepFn);
}

/** Synchronously updates chunk visibility and materializes any unbuilt chunks visible at the current camera pose. */
export function syncFoliageChunksNow(): void {
  for (let i = 0; i < syncCallbacks.length; i++) syncCallbacks[i]();
}

/** Synchronously materializes all remaining lazy foliage chunks and updates chunk visibility. */
export function hydrateAllFoliageNow(): void {
  if (hydrateTimer !== null) {
    window.clearTimeout(hydrateTimer);
    hydrateTimer = null;
  }
  for (let i = 0; i < hydrateSteppers.length; i++) {
    const stepper = hydrateSteppers[i];
    for (let iter = 0; iter < 512; iter++) {
      if (stepper(64) <= 0) break;
    }
  }
  syncFoliageChunksNow();
}

const MAX_TICK_MS = 2.0;

/** Incrementally builds remaining offscreen chunks on idle slices after boot ready so exploration stays hitch-free. */
export function startIdleFoliageHydration(): void {
  if (typeof window === 'undefined' || hydrateTimer !== null) return;
  let stepperCursor = 0;

  const scheduleNext = (delayMs: number) => {
    const ric = (window as unknown as {
      requestIdleCallback?: (cb: (d: { timeRemaining(): number; didTimeout: boolean }) => void, opts?: { timeout?: number }) => number;
    }).requestIdleCallback;
    hydrateTimer = window.setTimeout(() => {
      hydrateTimer = null;
      if (ric) {
        ric((deadline) => pump(deadline), { timeout: 150 });
      } else {
        pump();
      }
    }, delayMs);
  };

  const pump = (deadline?: { timeRemaining(): number; didTimeout: boolean }) => {
    if (deadline && !deadline.didTimeout && deadline.timeRemaining() < 4) {
      scheduleNext(16);
      return;
    }
    const start = performance.now();
    let anyMore = false;
    if (hydrateSteppers.length > 0) {
      // Run at most one small slice per idle tick (respecting MAX_TICK_MS) to avoid GPU buffer bursts.
      for (let attempts = 0; attempts < hydrateSteppers.length; attempts++) {
        const idx = (stepperCursor + attempts) % hydrateSteppers.length;
        const left = hydrateSteppers[idx](1);
        if (left > 0) anyMore = true;
        stepperCursor = (idx + 1) % hydrateSteppers.length;
        if (performance.now() - start >= MAX_TICK_MS) {
          for (let j = attempts + 1; j < hydrateSteppers.length; j++) {
            const checkIdx = (stepperCursor + j) % hydrateSteppers.length;
            if (checkIdx !== idx) {
              anyMore = true;
              break;
            }
          }
          break;
        }
        // Only one build per idle tick so GPU uploads stay tiny.
        if (left >= 0) {
          if (attempts + 1 < hydrateSteppers.length) anyMore = true;
          break;
        }
      }
    }
    if (anyMore) {
      scheduleNext(32);
    } else {
      syncFoliageChunksNow();
    }
  };
  scheduleNext(300);
}
