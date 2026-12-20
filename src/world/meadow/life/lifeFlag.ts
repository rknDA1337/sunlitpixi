import { SLICE } from '../../../look/pbr/sliceFlag';

/**
 * sim-10 (camera-wake insects, Neon r5 plan; was life-10): the GPU insect pass, DEFAULT ON in the slice;
 * `?gpuSimLife=0`, `gpuSim=0` or `slice=0` = off. No side effects at module load.
 */
const flag = (name: string): string | null => (typeof location !== 'undefined' ? new URLSearchParams(location.search).get(name) : null);

export const LIFE_ON = flag('gpuSimLife') !== '0' && flag('gpuSim') !== '0' && SLICE.on;
/** `?gpuSimLifeDbg=1`: state colours in the render bits (later steps). */
export const LIFE_DEBUG = flag('gpuSimLifeDbg') === '1';

const fallbacks: (() => void)[] = [];
let fellBack = false;

/** The CPU insects register their restore here; it runs at once if the GPU pass has already failed. */
export function onLifeFallback(fn: () => void): void {
  if (fellBack) fn();
  else fallbacks.push(fn);
}

/** Called once by the pass when WebGPU init or a later frame fails: the CPU insects come back. */
export function triggerLifeFallback(): void {
  if (fellBack) return;
  fellBack = true;
  liveFns.length = 0;
  for (const fn of fallbacks.splice(0)) fn();
}

const liveFns: (() => void)[] = [];
let live = false;

/** The CPU insects hide here once the GPU swarm draws its first stepped frame (at once if it already has). */
export function onLifeLive(fn: () => void): void {
  if (fellBack) return;
  if (live) fn();
  else liveFns.push(fn);
}

/** Called once by the swarm mesh on its first stepped frame: the CPU insects hide in the same frame. */
export function triggerLifeLive(): void {
  if (live || fellBack) return;
  live = true;
  for (const fn of liveFns.splice(0)) fn();
}
