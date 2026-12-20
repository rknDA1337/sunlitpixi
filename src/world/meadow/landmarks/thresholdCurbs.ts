import { Container3D, Mesh3D } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { getModel, hasModel } from '../../../engine/ModelLibrary';
import { makeToon } from '../../../look/materials';
import { PORTAL_POS, sampleMeadowHeight } from '../../Heightfield';
import { makeArchGlowStone } from './portalArch';
import * as layout from '../layout';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { makeSliceArchStone } from '../../../look/pbr/sliceHooks';
import { addLm12Mesh, lm12Model } from './landmarks12';
import { enableZPrepass } from '../../../engine/depthPrepass';

export interface CurbSite {
  x: number;
  z: number;
  yaw: number;
}

/**
 * The F4 curb sites (`F4_CURBS` in layout.ts); these fallback defaults match `tools/blender/landmarks/threshold_curbs.py`. The GLB is baked
 * for its sites: a change in F4_CURBS needs a Blender rebuild.
 */
const DEFAULT_CURB_SITES: readonly CurbSite[] = [
  { x: -4.25, z: -21.25, yaw: 1.57 },
  { x: 4.25, z: -21.25, yaw: 1.57 },
];

/** archGlowBit side glow on the curbs: strength, falloff (m from the opening centre). */
const CURB_GLOW: readonly [number, number] = [4, 2.5];

export function f4CurbSites(): readonly CurbSite[] {
  const sites = (layout as { F4_CURBS?: readonly CurbSite[] }).F4_CURBS;
  return sites && sites.length ? sites : DEFAULT_CURB_SITES;
}

/**
 * F4 threshold curbs (wave 4 M2): two low mossy ruin blocks (0.6-0.7 m) that frame the F4 portal view from its
 * bottom corners and read as fallen threshold stones at the portal base from F1. Blender GLB
 * `landmarks/threshold_curbs` (tools/blender/landmarks/threshold_curbs.py): both curbs in ONE stone mesh (stone toon,
 * vertex colours + baked AO, outlined, shadow) and one ivy mesh (foliage, no outline): 2 opaque + 1 shadow + 1 outline
 * draws. The mesh pivot is the anchor = the mean of the sites at its terrain height, no yaw.
 * Returns null when the model is missing (no fallback: the plaza simply has no curbs).
 */
export function buildThresholdCurbs(parent: Container3D, collect: ToonMaterial[]): Container3D | null {
  const key = 'landmarks/threshold_curbs';
  if (!hasModel(key)) return null;
  const g = getModel(key).geometry;
  if (!g.curb_stone) {
    console.warn(`[thresholdCurbs] mesh curb_stone missing in ${key}`);
    return null;
  }
  const sites = f4CurbSites();
  const ax = sites.reduce((s, c) => s + c.x, 0) / sites.length;
  const az = sites.reduce((s, c) => s + c.z, 0) / sites.length;
  const root = new Container3D({
    label: 'threshold-curbs',
    position: { x: ax, y: sampleMeadowHeight(ax, az), z: az },
    parent,
  });
  // Faces oriented toward the portal catch its cyan bounce (`archGlowBit` side glow), with 0 extra draws.
  const portal = { x: PORTAL_POS.x, y: sampleMeadowHeight(PORTAL_POS.x, PORTAL_POS.z), z: PORTAL_POS.z };
  // Slice mode uses the arch PBR stone (Rock043L) with archGlowBit preserved.
  // pipe-12 (WP-1B.1, `?landmarks12=1`): the dense weathered stone (its own tone reference); the shipped stone casts
  const hdStone = SLICE.on ? (lm12Model('curbs')?.geometry.curb_stone ?? null) : null;
  const stoneMat = SLICE.on
    ? makeSliceArchStone(hdStone ?? g.curb_stone, portal, { label: 'curb-stone', pool: CURB_GLOW })
    : makeArchGlowStone('curb-stone', portal, collect, CURB_GLOW);
  enableZPrepass(stoneMat);
  addLm12Mesh({ hd: hdStone, shadowGeo: g.curb_stone, material: stoneMat, label: 'curb-stone', parent: root });
  if (g.curb_ivy) {
    const ivyMat = makeToon('foliage', { vertexColors: true, collect, label: 'curb-ivy' });
    new Mesh3D({ geometry: g.curb_ivy, material: ivyMat, castShadow: false, label: 'curb-ivy', parent: root });
  }
  return root;
}
