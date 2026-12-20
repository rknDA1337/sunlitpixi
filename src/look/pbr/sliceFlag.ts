/**
 * Wave 7 PBR vertical slice boot flag (owner: light-7 since round 2; was pbr-7 / pbr-7b). Read ONCE at module load.
 * Imports nothing from the project, so any module (palette.ts first) can import it and see the final value before it
 * builds anything.
 *
 *   ?slice=1            the slice (HDR IBL, SSAO, PBR materials, crystal + grass bits, season light)
 *   ?slice=1&sliceSeason=summer|autumn   season (round 2): summer = greener, brighter (default); autumn = the b15
 *                                         golden hour (the slice-gate colours, kept as they were)
 *   ?slice=1&sliceSun=a|b|c   sun azimuth (a side-raking, b back-light toward the ff camera, c today's azimuth)
 *   ?slice=1&sliceSsao=0      SSAO off (A/B)
 *   ?slice=1&sliceInk=0       no ink outline on the PBR surfaces (A/B)
 *   ?slice=1&sliceInkSlab=1   ink outline on the rune slab too (default off)
 *   ?slice=1&sliceIbl=0       no HDR IBL (flat env cube) (A/B)
 *   ?slice=1&sliceGrass=gold|mix|green   meadow grass: overrides the season's pick (summer mix, autumn gold)
 *   ?slice=1&sliceGiGold=0    GI foliage key without the dry-gold hues (A/B)
 * Full list: docs/pbr/flags.md. Flag off (`?slice=0`; the default is ON since 2026-12-06) = the shipped wave-6 frame.
 */
const q: URLSearchParams | null = typeof location === 'undefined' ? null : new URLSearchParams(location.search);

const get = (k: string): string | null => (q ? q.get(k) : null);

const sunPick = get('sliceSun');
const grassPick = get('sliceGrass');
const season: 'summer' | 'autumn' = get('sliceSeason') === 'autumn' ? 'autumn' : 'summer';

export const SLICE = {
  /**
   * Master switch (default ON; `?slice=0` restores the wave-6 baseline frame, `?slice=1` keeps default behavior).
   * Outside a browser (no `location`), stays false.
   */
  on: q ? get('slice') !== '0' : false,
  /** Season (round 2, light-7): summer (default) | autumn (= the b15 golden hour). Only read when `on`. */
  season,
  /** Sun azimuth option (only read when `on`). */
  sun: (sunPick === 'a' || sunPick === 'c' ? sunPick : 'b') as 'a' | 'b' | 'c',
  /** SSAO pass (default on). */
  ssao: get('sliceSsao') !== '0',
  /** Ink outline on the PBR surfaces (default on). */
  ink: get('sliceInk') !== '0',
  /** Ink outline on the rune slab (pbr-7b: default OFF, creative-7 r1 / lead; `sliceInkSlab=1` for the gate A/B). */
  inkSlab: get('sliceInkSlab') === '1',
  /** HDR image-based light on the PBR surfaces (default on). */
  ibl: get('sliceIbl') !== '0',
  /** Meadow grass recolour: `sliceGrass=` wins; else the season's pick (summer mix, autumn gold = b15). */
  grass: (grassPick === 'gold' || grassPick === 'mix' || grassPick === 'green'
    ? grassPick
    : season === 'autumn' ? 'gold' : 'mix') as 'gold' | 'mix' | 'green',
  /** GI foliage key accepts the dry-gold grass hues (default on). */
  giGold: get('sliceGiGold') !== '0',
  /** Vista mountains (wave 8, light-8): relief, slope snow and the Mie haze glow (default on; `sliceVista=0` = shipped ridges). */
  vista: get('sliceVista') !== '0',
  /** Dungeon light round (wave 8, light-8): the procedural dungeon env cube + the dimmer stair-tunnel door light (default on; `sliceDngLight=0` = the flat cube + the shipped door light). */
  dngLight: get('sliceDngLight') !== '0',
  /** Near-cascade sun shadows (wave 8, light-8): 2 camera cascades (near split ~28 m) + pcf-high (default on; `sliceShadow=0` = the fixed 96 m box + pcf). */
  shadow: get('sliceShadow') !== '0',
  /** Volumetric dungeon shafts (wave 8, light-8): half-res march for the registered apertures (default on; `sliceShafts=0` = dng-8's mesh beams). */
  shafts: get('sliceShafts') !== '0',
  /** GI AO tap parity lock (wave 9, light-9): no 12-px AO grid on the cloud sea (default on; `sliceGiTap=0` = the shipped taps). */
  giTap: get('sliceGiTap') !== '0',
  /** Cloud sea normal output = the drawn face normal (wave 9, light-9, `cloudSeaBit.ts`): no SSAO facet diamonds / grid on the billows (default on; `sliceCloudN=0` = the smooth vertex normal). */
  cloudN: get('sliceCloudN') !== '0',
  /** Painted cumulus heaps (wave 9, light-9, `cloudSeaBit.ts`, summer only): terminator breakup, wider ramps, lighter shade (default on; `sliceCloudSoft=0` = the shipped heap shading). */
  cloudSoft: get('sliceCloudSoft') !== '0',
  /** Vista ridges (wave 9, light-9, `vistaRelief.ts`): strata stretch + shadow-side fill relief, cool valley mist, haze +18 % (default on; `sliceVistaStrata=0` = the wave 8 ridges). */
  vistaStrata: get('sliceVistaStrata') !== '0',
  /** GI emissive injection (wave 9, light-9, M1 trace): glowing pixels light the surfaces around them over a wider radius (default on; `sliceGiEmis=0` = the shipped one-bounce gather only). */
  giEmis: get('sliceGiEmis') !== '0',
  /** GI 2nd bounce (wave 9, light-9, M1 trace): the bounce raised by the albedo x occlusion of the surroundings, gain cap 0.55 -> 0.7 (default on; `sliceGiBounce2=0` = one bounce). */
  giBounce2: get('sliceGiBounce2') !== '0',
  /** Stair-tunnel warm spill (wave 9, light-9, GI composite): an amber hue shift around dng-9's tunnel lantern that fades to the tunnel's cool blue (default on; `sliceGiSpill=0` = none). */
  giSpill: get('sliceGiSpill') !== '0',
  /** Opening ink far pen (wave 9, light-9, `inkFilterEffect.ts`, ink picture only): the far skyline thresholds 15 % lower at 180-320 m, so far ridges keep more pen lines; ink colour and width unchanged (default on; `sliceInkFar=0` = the shipped thresholds). */
  inkFar: get('sliceInkFar') !== '0',
} as const;
