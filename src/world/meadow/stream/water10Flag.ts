import { SLICE } from '../../../look/pbr/sliceFlag';

/**
 * water-10 master switch (docs/pbr/flags.md): `?water10=0` loads the wave-9 stream modules (stream/w9/*, by dynamic
 * import, so the default path never loads them). `?water9=0` wins over it (the pre-water9 legacy stream). Read once at
 * module load; guards `location`.
 */
export const WATER10 = !(typeof location !== 'undefined' && new URLSearchParams(location.search).get('water10') === '0');

/**
 * water-10 step 2 debug switch: `?water10Ssr=0` turns off the stream's screen-space reflection (and the on-screen sky
 * tap) only, leaving the rest of the water-10 optics on, for a pure SSR A/B. Default on.
 */
export const WATER10_SSR = !(typeof location !== 'undefined' && new URLSearchParams(location.search).get('water10Ssr') === '0');

/**
 * water-10 step 3 debug switch: `?water10Fall=0` keeps the wave-9 waterfall (stream/fall.ts) under the water-10 stream,
 * for a pure fall A/B. Default on (the wind-bowed fall in stream/fall10.ts, slice only).
 */
export const WATER10_FALL = !(typeof location !== 'undefined' && new URLSearchParams(location.search).get('water10Fall') === '0');

/**
 * water-10 step 4 switch: wind-blown fall foot (stream/mist10.ts: depth-feathered cauldron + mist plumes that drift
 * downwind and curl upward beside the cliff) in place of the wave-9 foot (stream/mist.ts). Default ON (`?water10Mist=0` = step-3 foot). Needs `water10Fall` on.
 */
export const WATER10_MIST = !(typeof location !== 'undefined' && new URLSearchParams(location.search).get('water10Mist') === '0');

/**
 * water-10 step 4b switch: compute fine mist (stream/mistSim10.ts: 6,144 GPU particles across crest over-roll,
 * sheet shear filaments, rising curl ribbons, sunlit droplets) on top of step 4's foot. Default ON (`?water10MistSim=0` = off). Needs `water10Mist` and WebGPU (`?gpuSim=0` disables).
 */
export const WATER10_MIST_SIM = !(typeof location !== 'undefined' && new URLSearchParams(location.search).get('water10MistSim') === '0');

/**
 * water-10 step 5 switch: stream surface & optical refinements in pbrWaterBit.ts (sky-tap and IBL fallback,
 * clearer aerial ribbon, Kelvin wakes at ford stones, gust-synced cat's-paws, sun glitter, extended caustics). Default ON under slice (`?water10Alive=0` = off).
 */
export const WATER10_ALIVE = SLICE.on && !(typeof location !== 'undefined' && new URLSearchParams(location.search).get('water10Alive') === '0');

/** Step 5 items, for A/B frames: `?water10AliveOnly=sky,aerial,kelvin,paws,glint,caust` (any subset); default all. */
export type Water10AliveItem = 'sky' | 'aerial' | 'kelvin' | 'paws' | 'glint' | 'caust';
const ALIVE_ONLY = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('water10AliveOnly') : null;
export const water10AliveOn = (item: Water10AliveItem): boolean =>
  WATER10_ALIVE && (ALIVE_ONLY === null || ALIVE_ONLY.split(',').includes(item));

/**
 * Step 5 review view: `?water10AliveDbg=1` paints the stream by reflection path (green = SSR hit, yellow = weak hit,
 * orange = hit past 62 m, magenta = no march, white = on-screen sky tap, red = sky tap refused by depth, cyan = sky tap
 * off screen edge, blue = IBL only).
 */
export const WATER10_ALIVE_DBG = typeof location !== 'undefined' ? Number(new URLSearchParams(location.search).get('water10AliveDbg') ?? '0') : 0;

/**
 * Step 6: autumn water calibration. Default ON in autumn (`?sliceSeason=autumn&water10Autumn=0` = legacy autumn water).
 * Warmer amber sky reflection (IBL gain 0.30, haze tint, aerial amber grade, analytic grazing sky), aerial reflection trim, jade-teal scatter, deeper red absorption, far scatter chroma lift 1.24, caustics 0.68. Ignored in summer.
 */
export const WATER10_AUTUMN = SLICE.on && SLICE.season === 'autumn' && !(typeof location !== 'undefined' && new URLSearchParams(location.search).get('water10Autumn') === '0');
