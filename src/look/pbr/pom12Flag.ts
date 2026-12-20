import { SLICE } from './sliceFlag';

/**
 * pom-12 (wave 12, Goal A WP-1C): adaptive parallax occlusion mapping + micro-relief. Read ONCE at module load. Only
 * with the slice (`?slice=0` = the shipped frame, none of this runs).
 *
 *   default ON with the slice (`?pom12=0` = off, restoring pre-pom12 frame). With it on:
 *              - every POM surface of the triplanar kit (triplanar.ts: arch, mill, props, ruin, outcrop, path hooks)
 *                uses the adaptive march: 4..16 steps by view angle and distance, 0 past the fade, grazing and plane
 *                blend attenuation, sun self-shadow 3..6 steps, cavity darkening; the march reads a 256 px prefiltered
 *                copy of the set's height (mip 0 is legal in the per-fragment branch)
 *              - POM on the dungeon stone (dngStone.ts: nave, vestibule, sanctum, rune alcove granite), the cliff rim
 *                (natCliff.ts) and the meadow boulders (natRock.ts)
 *              - ground micro-relief (natGround.ts: a second detail-normal octave + raking-sun relief shading on the
 *                near soil and path), vista ridge detail normals (vistaRelief.ts)
 *   ?pom12Tune=k:v,k:v  dev: override POM12_LOOK numbers at load (look candidates), e.g. pom12Tune=dngDepth:0.02
 */
const q: URLSearchParams | null = typeof location === 'undefined' ? null : new URLSearchParams(location.search);
const get = (k: string): string | null => (q ? q.get(k) : null);

export const POM12 = { on: SLICE.on && get('pom12') !== '0' };

/** Look numbers (depth in m of relief, fades in m from the camera, cavity = albedo darkening at full depth). */
export const POM12_LOOK = {
  // dungeon stone (all kinds)
  // (14:5x sweep: 0.018 / 0.06 / 0.03 read flat; 0.045 / 0.14 / 0.06 read, with shards on the boulder shoulders)
  dngDepth: 0.04,
  dngNear: 6,
  dngFar: 14,
  dngCav: 0.45,
  // cliff rim (2 m tiles, strata stretch on the side planes)
  cliffDepth: 0.11,
  cliffNear: 8,
  cliffFar: 20,
  cliffCav: 0.35,
  // meadow boulders (granite, 38 cm tiles)
  rockDepth: 0.045,
  rockNear: 6,
  rockFar: 14,
  rockCav: 0.35,
  // the kit's other POM surfaces (arch, mill, props, ruin, outcrop, path hooks): cavity only, their depths stay
  kitCav: 0.25,
  // ground micro-relief: second octave frequency (x the soil / dirt scale), normal tilt, relief shading gain, fade m
  gndFreq: 3.3,
  gndTilt: 0.35,
  gndGain: 0.9,
  gndNear: 6,
  gndFar: 16,
  // vista ridges: detail normal frequency (x the ridge scale) and strength
  vistaFreq: 3.1,
  vistaStr: 0.4,
};

const tune = get('pom12Tune');
if (tune) {
  for (const kv of tune.split(',')) {
    const [k, v] = kv.split(':');
    const n = Number(v);
    if (k in POM12_LOOK && Number.isFinite(n)) (POM12_LOOK as Record<string, number>)[k] = n;
  }
}
