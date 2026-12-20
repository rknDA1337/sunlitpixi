import { Container3D, Mesh3D } from '@pixi/3d';
import { getModelGeometry, hasModel } from '../../../engine/ModelLibrary';
import { makeToon } from '../../../look/materials';
import { NAT_CLIFF_ON, makeNatCliffMaterial } from '../../../look/pbr/natCliff';
import { hdOutlineGeometry } from '../../../engine/hdModels';
import { addCliff12Mesh, cliff12Geometry } from './cliff12';
import { enableZPrepass } from '../../../engine/depthPrepass';

/**
 * F2 cliff lip (owner: nature, wave 2 M4): stacked sandstone strata along the west / north-west cliff edge, a turf
 * cap jutting over the drop, three headlands (one under the windswept tree). ONE merged Blender mesh authored in world
 * coordinates (tools/blender/meadow/cliffLip.py ports the frozen Heightfield formula), so it sits at the origin.
 * Draws: one opaque, one shadow, one outline (the lip is the F2 frame's edge line against the cloud sea).
 * The draped grass and the cap tufts live in the ground-cover batch (cliffLipData.ts).
 * (wave 8, nature-8) `?natCliff=1` (slice): PBR stone strata + the meadow soil on the turf cap (look/pbr/natCliff.ts).
 */
export function buildCliffLip(root: Container3D): Mesh3D | null {
  const shipped = hasModel('meadow/cliffLip') ? getModelGeometry('meadow/cliffLip', 'CliffLip') : null;
  // cliff-12 (WP-1B.2, `?cliff12=1`): the weathered dense slabs; the shipped lip (or outline proxy) casts their shadow
  const hd = cliff12Geometry('lip', 'CliffLip');
  const geometry = hd ?? shipped;
  const shadowGeo = shipped ?? (hd ? hdOutlineGeometry('meadow/cliffLip_hd', 'CliffLip') : null) ?? hd;
  if (!geometry || !shadowGeo) return null;
  const material = NAT_CLIFF_ON
    ? makeNatCliffMaterial(geometry, { label: 'meadow-cliff-lip', outline: true })
    : makeToon('cliff', { vertexColors: true, outline: true, label: 'meadow-cliff-lip' });
  enableZPrepass(material);
  if (hd) return addCliff12Mesh({ hd, shadowGeo, material, label: 'meadow-cliff-lip', parent: root, castShadow: true });
  return new Mesh3D({
    geometry,
    material,
    castShadow: true,
    receiveShadow: true,
    label: 'meadow-cliff-lip',
    parent: root,
  });
}
