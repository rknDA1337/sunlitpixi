import { SLICE } from '../../../look/pbr/sliceFlag';

/**
 * drift-10 (WP-2D.1): the switches of the GPU drift particles (petals, leaves, dandelion fluff, sunlit pollen).
 * - The GPU drift pass is default ON in the slice (`?gpuDrift=0` turns it off).
 * - `?gpuDriftTier=10|16|24`: tier in thousands of particles (16 default; 24 opt-in).
 * - `?gpuDriftDbg=1`: a fixed grid by id in class colours (proves the read path); `=2` class colours on the live sim.
 * - Step 2 parts: ON with the pass (Neon r4 / r5 sign-off); `?gpuDriftS2=0` turns all of them off. Each part off is
 *   designed to give the step-1 output back (not yet verified):
 *   `?gpuDriftFluff=0` (dandelion fluff; also keeps all 16 CPU ambient dandelion seeds), `?gpuDriftWake=0` (the
 *   camera's slipstream), `?gpuDriftDapple=0` (light-10's canopy dapple on the particles; a no-op without
 *   `light10Live=1`).
 * - Killed by `?gpuSim=0`, `?slice=0` (the scheduler is off there): the CPU pollen of MeadowAmbientLife.ts stays.
 * A leaf module (no side effects), so importing it builds nothing.
 */
const get = (name: string): string | null => (typeof location !== 'undefined' ? new URLSearchParams(location.search).get(name) : null);

const tierK = parseInt(get('gpuDriftTier') ?? '16', 10);
const only = get('gpuDriftOnly');
const s2 = get('gpuDriftS2') !== '0';

export const DRIFT_FLAG = {
  on: get('gpuDrift') !== '0' && get('gpuSim') !== '0' && SLICE.on,
  /** Active particles (a multiple of 1024): `gpuDriftTier=10k|16k|24k` (or 10 / 16 / 24). */
  count: (tierK === 10 ? 10 : tierK === 24 ? 24 : 16) * 1024,
  /** 0 off, 1 fixed grid by id (class colours). */
  dbg: Number(get('gpuDriftDbg') ?? '0') | 0,
  /** `gpuDriftOnly=k`: draw class k only (0 pollen, 1 leaves, 2 petals, 3 fluff), for reviews; -1 = all. */
  only: only === null ? -1 : Number(only) | 0,
  /** Debug `gpuDriftShaft=0..1`: a floor under the canopy-shaft weight of pollen and fluff (1 = every mote counts as
   *  in a shaft: no open-sun throttle, no sky gate), for A/B reviews of the Neon r3 gates. */
  shaftFloor: Math.min(Math.max(Number(get('gpuDriftShaft') ?? '0') || 0, 0), 1),
  /** `gpuDriftCrownR=m` (tuning): pollen within m x tree scale of an oak counts as in a canopy shaft (Neon r4 said
   *  9.5; probe11: 9.5 put ff 22.9 at 6.1 %, 6.5 at 4.6 %, so 6.5 is the default; 0 = off). */
  crownR: Math.min(Math.max(Number(get('gpuDriftCrownR') ?? '6.5') || 0, 0), 20),
  /** probe13: particles far behind the focus plane fade with the DoF's far blur (wide pale discs read as dust on the
   *  lens; ff 12.4 was 5.6 % changed pixels, 1.1 % of them above 24 / 255). `gpuDriftBokeh=0` turns the fade off. */
  bokehFade: get('gpuDriftBokeh') !== '0',
  /** Step 2: dandelion fluff (class 3), the camera's slipstream, the canopy dapple. */
  fluff: s2 && get('gpuDriftFluff') !== '0',
  wake: s2 && get('gpuDriftWake') !== '0',
  dapple: s2 && get('gpuDriftDapple') !== '0',
} as const;
