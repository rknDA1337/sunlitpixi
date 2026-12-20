import { SLICE } from '../pbr/sliceFlag';

/**
 * refl-10 (wave 10): scene reflections outside the water (docs/board/refl10.md). `?slice=1` only.
 * Default ON (`refl10=0` = off, restoring pre-refl-10 frame; `?slice=0` also disables it).
 * `refl10Mode=<mode>` picks a debug view of the effect (see Refl10Effect.ts); default 'full'.
 */
const q: URLSearchParams | null = typeof location === 'undefined' ? null : new URLSearchParams(location.search);

const REFL10_DEFAULT = true;
const raw = q ? q.get('refl10') : null;

export const REFL10 = {
  on: SLICE.on && q !== null && (raw === null ? REFL10_DEFAULT : raw !== '0'),
  mode: q?.get('refl10Mode') ?? 'full',
};
