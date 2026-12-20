import { PERF14 } from '../perf14Flag';
import { SLICE } from './sliceFlag';

/**
 * Wave 10 meadow air switches (owner: light-10). Read ONCE at module load. Only with the slice (`?slice=0` = the
 * shipped frame, none of this runs).
 *
 *   ?light10Shafts=0   turns OFF the meadow volumetric sun air (`meadowAir.ts`). Default ON.
 *   ?light10Live=0     turns OFF step 2A (with the air on): canopy dapple, 3D mist with shared WIND, cloud-shadow columns. Default ON.
 *   ?light10Accents=1  step 2B (with the air on): portal threshold glow (dawn air tint built at 0). Opt-in.
 *   ?light10Half=1     dev/perf: step 2A at half rate (mist noise & cloud columns sampled every second march step).
 *   ?light10FallClear=0  restores waterfall air pocket (`pockets[4]`); default leaves pocket at density 0 so it doesn't
 *                      veil water-10's fall sheet or brighten cloud-sea mist. CPU-only toggle, shader unchanged.
 *   ?light10Portal=0   turns OFF the portal light (warm-white rim on sill/jambs and blue-violet ground cast in air composite). Default ON.
 *   ?light10Tune=k:v,k:v  dev: override numeric AIR_LOOK values at load (captures of look candidates), e.g.
 *                      light10Tune=dapple:0.85,dappleFreq:0.7
 *   ?light10Dbg=N      dev views of the meadow air (1 sun visibility along the ray, 2 linear headroom bands of the
 *                      input frame, 3 the air light only x4, 4 transmittance)
 */
const q: URLSearchParams | null = typeof location === 'undefined' ? null : new URLSearchParams(location.search);
const get = (k: string): string | null => (q ? q.get(k) : null);

export const LIGHT10 = {
  shafts: SLICE.on && get('light10Shafts') !== '0',
  live: SLICE.on && get('light10Live') !== '0',
  accents: SLICE.on && get('light10Accents') === '1',
  half: SLICE.on && (PERF14.on ? get('light10Half') !== '0' : get('light10Half') === '1'),
  fallClear: SLICE.on && get('light10FallClear') !== '0',
  portal: SLICE.on && get('light10Portal') !== '0',
  tune: get('light10Tune') ?? '',
  dbg: Number(get('light10Dbg') ?? 0) || 0,
} as const;
