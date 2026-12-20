import { Container3D, Mesh3D, passBitRegistry, type Geometry3D, type Material3D } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { getModel, hasModel } from '../../../engine/ModelLibrary';
import { makeToon } from '../../../look/materials';
import { sampleMeadowHeight } from '../../Heightfield';
import { OVERLOOK_SITE } from '../layout';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { PERF14 } from '../../../look/perf14Flag';
import { hdOutlineGeometry } from '../../../engine/hdModels';
import { archHas } from '../../../look/pbr/archTex';
import { archTry, makeArchFieldStone } from '../../../look/pbr/archProps';
import { makeArchIvyMesh } from '../../../look/pbr/archIvy';
import { cliff12Model } from '../foliage/cliff12';
import { enableZPrepass } from '../../../engine/depthPrepass';

// wave 8 (arch-8): ?slice=1 -> the portal arch's PBR stone on the pier and the dry-stone walls (archProps.ts);
// `sliceArch=0` keeps the toon stone with the rest of the slice
const sliceStone = (): boolean => SLICE.on && archHas('woodA');

/**
 * South overlook (wave 5, area `overlook`; docs/wave5-briefs.md, docs/board/overlook.md). Owner: the overlook member.
 * Blender GLB `overlook/overlook` (tools/blender/overlook/overlook.py), four mesh kinds:
 *  - overlook_stone: the lookout pier at OVERLOOK_SITE (landing apron, cantilevered deck, parapets, corbel bracket,
 *    broken arch). Pivot = the site on the terrain, root turned by the site yaw. Stone toon, outlined.
 *  - overlook_ivy: ivy, hanging strands and moss clumps on the pier (foliage toon, no outline). Same pivot.
 *  - overlook_flag: the red pennant on the prow's mast. Local frame, attach point at the origin; this file places it at
 *    the mast top (FLAG_Y, PIER_LEN - FLAG_U_FROM_TIP: keep in step with FLAG_* in overlook.py) and rocks it in `update`.
 *  - overlook_walls_<n>: the dry-stone field walls along the wheat band (OVERLOOK_WALLS), one mesh per wall piece so
 *    F1, F2 and F4 cull them (F3 sees the far ones). World frame: pivot = the origin, y absolute, no yaw. Stone toon, outlined (one shared material).
 * No castShadow anywhere: the pier and the walls lie outside the 96 m sun shadow box (lead decision). A site or wall
 * change in layout.ts needs a Blender rebuild. Returns an empty root when the model is missing.
 */
const FLAG_U_FROM_TIP = 0.55;
const FLAG_Y = 3.64;

export interface OverlookHandles {
  root: Container3D;
  update(time: number, dt: number): void;
}

function addOutlinedMesh(
  geometry: Geometry3D,
  material: Material3D | ToonMaterial,
  label: string,
  parent: Container3D,
  hdOutlineGeo: Geometry3D | null,
): void {
  const mesh = new Mesh3D({ geometry, material, castShadow: false, label, parent });
  if (!hdOutlineGeo) return;
  const outlineBit = passBitRegistry.getOrAllocate('outline');
  if ((((material as unknown as { _passBit?: number })._passBit ?? 0) & outlineBit) === 0) return;
  mesh.disablePass('outline');
  const outline = new Mesh3D({
    geometry: hdOutlineGeo,
    material,
    castShadow: false,
    receiveShadow: false,
    label: `${label}-outline`,
    parent,
  });
  outline.disablePass('opaque');
  outline.disablePass('zprepass');
  outline.enablePass('outline');
}

const nextFrame = (): Promise<void> =>
  new Promise((resolve) => {
    if (typeof document !== 'undefined' && document.hidden) {
      setTimeout(resolve, 0);
    } else if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => resolve());
    } else {
      setTimeout(resolve, 0);
    }
  });

function resolveOverlookModel(): { geometry: Record<string, Geometry3D>; useOutlineProxy: boolean } | null {
  const key = 'overlook/overlook';
  const hdOverlook = cliff12Model('overlook');
  const model = hdOverlook ?? (hasModel(key) ? getModel(key) : null);
  if (!model) return null;
  return {
    geometry: model.geometry as Record<string, Geometry3D>,
    useOutlineProxy: Boolean(hdOverlook && PERF14.outlineProxy),
  };
}

function attachOverlookPier(
  root: Container3D,
  g: Record<string, Geometry3D>,
  useOutlineProxy: boolean,
  useSliceStone: boolean,
  landmarkMaterials: ToonMaterial[],
): Mesh3D | null {
  let flag: Mesh3D | null = null;
  const site = OVERLOOK_SITE;
  if (g.overlook_stone) {
    const pier = new Container3D({
      label: 'overlook-pier',
      position: { x: site.x, y: sampleMeadowHeight(site.x, site.z), z: site.z },
      rotation: { x: 0, y: site.yaw, z: 0 },
      parent: root,
    });
    const stoneMat =
      (useSliceStone ? archTry('overlook pier', () => makeArchFieldStone('overlook-stone', g.overlook_stone, false)) : null) ??
      makeToon('stone', { vertexColors: true, collect: landmarkMaterials, label: 'overlook-stone' });
    enableZPrepass(stoneMat);
    addOutlinedMesh(
      g.overlook_stone,
      stoneMat,
      'overlook-stone',
      pier,
      useOutlineProxy ? hdOutlineGeometry('overlook/overlook_hd', 'overlook_stone') : null,
    );
    const ivyMat = makeToon('foliage', { vertexColors: true, collect: landmarkMaterials, label: 'overlook-ivy' });
    if (g.overlook_ivy) {
      const ivy = useSliceStone
        ? archTry('overlook ivy', () => makeArchIvyMesh(g.overlook_ivy, [g.overlook_stone], site.yaw, 'overlook-ivy', landmarkMaterials))
        : null;
      new Mesh3D({ geometry: ivy?.geometry ?? g.overlook_ivy, material: ivy?.material ?? ivyMat, castShadow: false, label: 'overlook-ivy', parent: pier });
    }
    if (g.overlook_flag) {
      const len = Math.hypot(site.tip.x - site.x, site.tip.z - site.z);
      flag = new Mesh3D({
        geometry: g.overlook_flag,
        material: ivyMat,
        castShadow: false,
        label: 'overlook-flag',
        position: { x: 0, y: FLAG_Y, z: len - FLAG_U_FROM_TIP },
        parent: pier,
      });
    }
  } else {
    console.warn('[overlook] mesh overlook_stone missing in overlook/overlook');
  }
  return flag;
}

export function buildOverlook(parent: Container3D, landmarkMaterials: ToonMaterial[]): OverlookHandles {
  const root = new Container3D({ label: 'meadow-overlook', parent });
  const useSliceStone = sliceStone();
  const resolved = resolveOverlookModel();
  let flag: Mesh3D | null = null;
  if (resolved) {
    const { geometry: g, useOutlineProxy } = resolved;
    flag = attachOverlookPier(root, g, useOutlineProxy, useSliceStone, landmarkMaterials);
    const wallKeys = Object.keys(g).filter((k) => k.startsWith('overlook_walls'));
    if (wallKeys.length) {
      const wallMat =
        (useSliceStone ? archTry('overlook walls', () => makeArchFieldStone('overlook-walls', g[wallKeys[0]], true)) : null) ??
        makeToon('stone', { vertexColors: true, collect: landmarkMaterials, label: 'overlook-walls' });
      for (const k of wallKeys) {
        addOutlinedMesh(
          g[k],
          wallMat,
          k,
          root,
          useOutlineProxy ? hdOutlineGeometry('overlook/overlook_hd', k) : null,
        );
      }
    } else {
      console.warn('[overlook] no overlook_walls* meshes in overlook/overlook');
    }
  }
  return {
    root,
    update(time: number, _dt: number) {
      if (flag) {
        flag.rotation.y = 0.2 * Math.sin(time * 1.6) + 0.07 * Math.sin(time * 4.3 + 1.1);
        flag.rotation.z = 0.05 * Math.sin(time * 2.9);
      }
    },
  };
}

/** Frame-sliced deferred builder for Overlook pier and dry-stone field walls. */
export async function buildOverlookAsync(parent: Container3D, landmarkMaterials: ToonMaterial[]): Promise<OverlookHandles> {
  const root = new Container3D({ label: 'meadow-overlook', parent });
  const useSliceStone = sliceStone();
  const resolved = resolveOverlookModel();
  let flag: Mesh3D | null = null;
  if (resolved) {
    const { geometry: g, useOutlineProxy } = resolved;
    flag = attachOverlookPier(root, g, useOutlineProxy, useSliceStone, landmarkMaterials);
    const wallKeys = Object.keys(g).filter((k) => k.startsWith('overlook_walls'));
    if (wallKeys.length) {
      await nextFrame();
      const wallMat =
        (useSliceStone ? archTry('overlook walls', () => makeArchFieldStone('overlook-walls', g[wallKeys[0]], true)) : null) ??
        makeToon('stone', { vertexColors: true, collect: landmarkMaterials, label: 'overlook-walls' });
      for (let i = 0; i < wallKeys.length; i++) {
        const k = wallKeys[i];
        addOutlinedMesh(
          g[k],
          wallMat,
          k,
          root,
          useOutlineProxy ? hdOutlineGeometry('overlook/overlook_hd', k) : null,
        );
        if ((i & 3) === 3 && i + 1 < wallKeys.length) await nextFrame();
      }
    }
  }
  return {
    root,
    update(time: number, _dt: number) {
      if (flag) {
        flag.rotation.y = 0.2 * Math.sin(time * 1.6) + 0.07 * Math.sin(time * 4.3 + 1.1);
        flag.rotation.z = 0.05 * Math.sin(time * 2.9);
      }
    },
  };
}
