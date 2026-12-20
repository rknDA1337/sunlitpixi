import { BatchedMesh3D, Container3D, Matrix4, Mesh3D, RenderPassBit } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { getModelGeometry, hasModel } from '../../../engine/ModelLibrary';
import { makeToon } from '../../../look/materials';
import { PALETTE, SUN_DIR } from '../../../look/palette';
import { sampleMeadowHeight } from '../../Heightfield';
import { WIND } from '../wind';
import { buildCanopyCards, buildCanopyCore, type CanopyBlob } from './canopy';
import { getLeafAtlas, LEAF_CELLS } from './leafAtlas';
import { leafWindBit } from './leafWindBit';
import { OAK_ANCHORS } from './oakAnchors';

/**
 * Hero broad Ghibli oak (owner: trees).
 *  - trunk + limbs + roots: Blender GLB `trees/oak` (tools/blender/trees/oak.py), bark toon, outline, shadow;
 *  - canopy: thousands of painted leaf cards (one geometry, one BatchedMesh3D slot, GPU culled), radiating
 *    normals per canopy mass, warm-top / cool-under vertex colours, wind from WIND (leafWindBit);
 *  - an opaque dark core per mass: plugs holes and is the only canopy shadow caster.
 * Draws: trunk 3 (opaque, shadow, outline) + cards 1 + core 2 (opaque, shadow).
 */

export interface HeroOakHandles {
  root: Container3D;
  canopyMat: ToonMaterial;
  cards: number;
  update(time: number, dt: number): void;
}

export interface HeroOakSite {
  x: number;
  z: number;
  scale: number;
  yaw: number;
}

export const OAK_FLATTEN = 0.62;
export const OAK_BLOB_GROW = 1.15;
/** Lowest canopy edge (m above the trunk base, before the tree scale). */
export const OAK_SKIRT = 3.1;
/** Leaf-card edge length range (m, before the tree scale). */
export const OAK_CARD: [number, number] = [0.8, 1.2];

export function buildHeroOak(parent: Container3D, site: HeroOakSite): HeroOakHandles {
  const y = sampleMeadowHeight(site.x, site.z) - 0.08;
  const s = site.scale;
  const root = new Container3D({
    label: 'tree-hero-oak',
    parent,
    position: { x: site.x, y, z: site.z },
    rotation: { x: 0, y: site.yaw, z: 0 },
    scale: { x: s, y: s, z: s },
  });

  // --- trunk (Blender) ---
  const barkMat = makeToon('bark', { vertexColors: true, label: 'trees-bark' });
  if (hasModel('trees/oak')) {
    new Mesh3D({
      geometry: getModelGeometry('trees/oak', 'OakTrunk'),
      material: barkMat,
      castShadow: true,
      receiveShadow: true,
      label: 'tree-hero-oak-trunk',
      parent: root,
    });
  }

  // --- canopy ---
  // Blender gives the masses at the bough tips; grow them a little so they merge into big cumulus lumps.
  const blobs: CanopyBlob[] = (OAK_ANCHORS.blobs as readonly CanopyBlob[]).map((b) => {
    const r = [b.r[0] * OAK_BLOB_GROW, b.r[1] * OAK_BLOB_GROW * 1.18, b.r[2] * OAK_BLOB_GROW];
    // keep the skirt above head height so the limbs and the trunk silhouette stay readable
    const bottom = b.c[1] - r[1] * OAK_FLATTEN;
    const lift = Math.max(0, OAK_SKIRT - bottom) * 0.8;
    return { c: [b.c[0], b.c[1] + lift, b.c[2]], r };
  });
  // crown filler: one broad mass over the trunk so no view splits the crown into two lobes
  const top = OAK_ANCHORS.trunkTop;
  blobs.push({ c: [top[0], top[1] + 4.3, top[2]], r: [2.9, 2.2, 2.9] });
  const atlas = getLeafAtlas();
  const cells = Array.from({ length: LEAF_CELLS }, (_, i) => atlas.uv(i));
  const palette = { deep: PALETTE.leafDeep, mid: PALETTE.leafMid, light: PALETTE.leafLight, warm: PALETTE.leafWarm };
  const { mesh: cardMesh, stats } = buildCanopyCards(blobs, {
    seed: 4242,
    cells,
    palette,
    density: 6.5,
    inner: 0.72,
    centerBlend: 0.2,
    flatten: OAK_FLATTEN,
  });

  const canopyMat = makeToon('foliage', {
    vertexColors: true,
    texture: atlas.texture,
    alphaMode: 'mask',
    alphaCutoff: 0.45,
    extraBits: [leafWindBit],
    rimIntensity: 0.14,
    label: 'trees-leaf-cards',
  });
  canopyMat.data.tlWind = [WIND.dirX, WIND.dirZ, WIND.time, WIND.gustCoord];
  canopyMat.data.tlSun = [SUN_DIR[0], SUN_DIR[1], SUN_DIR[2], 2.0];
  canopyMat.data.tlSway = [0.07, 0.32, 0.035, 9];
  canopyMat.data.tlAlpha = [Math.max(atlas.texture.width, atlas.texture.height), 0.32, atlas.cols, atlas.rows];

  const canopy = new BatchedMesh3D({
    size: 1,
    cull: 'gpu',
    instanceData: {
      tlTree: { value: [0, 0, 0, 8], type: 'vec4<f32>' },
      tlCard: { value: [0.8, 1.2, 0, 0], type: 'vec4<f32>' },
    },
    label: 'tree-hero-oak-leaves',
    parent: root,
  });
  canopy.setGeometryAt(0, cardMesh.toGeometry());
  canopy.setMaterialAt(0, canopyMat);
  canopy.setMatrixAt(0, new Matrix4().identity());
  canopy.setPassesAt(0, RenderPassBit.OPAQUE);
  canopy.items[0].receiveShadow = false;
  canopy.invalidate(0);
  canopy.setInstanceDataAt(0, 'tlTree', site.x, y, site.z, stats.maxY * s);
  canopy.setInstanceDataAt(0, 'tlCard', OAK_CARD[0] * s, OAK_CARD[1] * s, 0, 0);
  canopy.instanceData.update();

  const coreMat = makeToon('foliage', { vertexColors: true, label: 'trees-canopy-core', rimIntensity: 0 });
  new Mesh3D({
    geometry: buildCanopyCore(blobs, palette, 0.68, OAK_FLATTEN).toGeometry(),
    material: coreMat,
    castShadow: true,
    receiveShadow: false,
    label: 'tree-hero-oak-core',
    parent: root,
  });

  return {
    root,
    canopyMat,
    cards: stats.cards,
    update() {
      const w = canopyMat.data.tlWind as Float32Array;
      w[0] = WIND.dirX;
      w[1] = WIND.dirZ;
      w[2] = WIND.time;
      w[3] = WIND.gustCoord;
      canopyMat.update();
    },
  };
}
