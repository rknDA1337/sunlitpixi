import { Vector3 } from '@pixi/3d';
import { sampleMeadowHeight } from './heightfieldMath';

export {
  MEADOW_HALF,
  MEADOW_SIZE,
  PORTAL_POS,
  pathCenterX,
  sampleCliffDrop,
  sampleMeadowHeight,
  samplePathFactor,
} from './heightfieldMath';

export function sampleMeadowNormal(x: number, z: number, out = new Vector3()): Vector3 {
  const e = 0.25;
  const nx = -(sampleMeadowHeight(x + e, z) - sampleMeadowHeight(x - e, z)) / (2 * e);
  const nz = -(sampleMeadowHeight(x, z + e) - sampleMeadowHeight(x, z - e)) / (2 * e);
  return out.set(nx, 1, nz).normalize();
}
