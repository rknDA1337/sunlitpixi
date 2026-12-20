/**
 * water-9 master switch (docs/pbr/flags.md): `?water9=0` loads the pre-water9 stream modules (stream/w8/*, by dynamic
 * import, so the default path never loads them): flush banks, film-depth water, waterfall crest + body, white fall-foot
 * spray off. Read once at module load; guards `location`.
 */
export const WATER9 = !(typeof location !== 'undefined' && new URLSearchParams(location.search).get('water9') === '0');
