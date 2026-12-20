import type { Container3D } from '@pixi/3d';
import { createSkyDome, type SkyDomeHandles } from '../../look/skyDome';
import { SUN_DIR } from '../../look/palette';

export interface MeadowSky {
  dome: SkyDomeHandles;
}

/**
 * Meadow sky (owner: look-dev): the painterly WGSL sky dome with sun disc, haze and drifting cumulus.
 * Replaces the old flat background + yellow sphere sun. Lives under the overworld root, so it hides
 * in the dungeon together with the meadow.
 */
export function buildMeadowSky(root: Container3D): MeadowSky {
  const dome = createSkyDome(root);
  dome.setSunDirection(SUN_DIR);
  return { dome };
}
