import { SLICE } from '../../../look/pbr/sliceFlag';

/**
 * sim2-b (wave 13, Team A.2 pass 2, `docs/board/sim2b.md`): the meadow insects and particles pass 2. Default ON
 * (lead 17:4x), slice only; `?sim2b=0` = off. A leaf module (imports only the slice flag), so any file can read it
 * without an import cycle. With the flag off every shader text and table is the pre-sim2b one.
 */
const get = (name: string): string | null => (typeof location !== 'undefined' ? new URLSearchParams(location.search).get(name) : null);

export const SIM2B = {
  on: get('sim2b') !== '0' && SLICE.on,
};
