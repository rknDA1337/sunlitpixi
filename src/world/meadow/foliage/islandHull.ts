import { Container3D, Mesh3D, type Material3D, type ShaderBit } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { getModelGeometry, hasModel } from '../../../engine/ModelLibrary';
import { hdOutlineGeometry } from '../../../engine/hdModels';
import { getLookTime } from '../../../look/lookClock';
import { makeToon } from '../../../look/materials';
import { NAT_CLIFF_ON, makeNatCliffMaterial } from '../../../look/pbr/natCliff';
import { natRootsApply } from '../../../look/pbr/natRoots';
import { ISLAND_SHARDS } from './islandCragData';
import { buildCliffMist, updateCliffMist } from './cliffMist';
import { addCliff12Mesh, cliff12Geometry } from './cliff12';

/**
 * Island rock hull (owner: nature, wave 3 M2): the rock skirt under the south and east rim (soil band, six sandstone
 * strata with mossy ledges, buttresses, fissures, a cool foot below the cloud floor). ONE merged Blender mesh authored
 * in world coordinates (tools/blender/meadow/islandHull.py ports the frozen Heightfield formula and writes the rim
 * table the terrain warps onto), so it sits at the origin.
 * Draws: one opaque. No shadow casting (it would only shade the cloud sea) and no outline (the ink filter and the toon
 * bands carry the strata; an outline pass on a 224 m wall is a lot of pixels for little). (wave 5, nature 6) The rocks
 * (islandRocks.glb) have their own material WITH the ink outline (+1 outline draw; `?natureRockInk=0` = off).
 *
 * (wave 5) The floating shards drift: every vertex inside a shard's drift cylinder (islandCragData.ts ISLAND_SHARDS;
 * the Blender script checks that only that shard's vertices are inside) bobs, sways and rocks a little on its own slow
 * period, so the rocks read as floating in motion too. The cylinders are baked into the shader as constants (static
 * data); only the look clock is a uniform. 0 extra draws.
 * (wave 8, nature-8) `?natCliff=1` (slice): the hull and the rocks on PBR stone (look/pbr/natCliff.ts), same draws.
 */
function shardDriftWgsl(): string {
  const parts: string[] = [];
  ISLAND_SHARDS.forEach(([cx, cz, rc, yt, yb], k) => {
    const h = Math.abs(Math.sin(cx * 12.9898 + cz * 78.233) * 43758.5453) % 1;
    const w = (Math.PI * 2) / (7 + 4 * h);
    const ph = h * 6.2831853 + k * 1.7;
    const amp = Math.min(0.32, 0.1 + 0.06 * rc);
    const yc = 0.5 * (yt + yb);
    const f = (v: number) => v.toFixed(4);
    parts.push(`
        {
          let sdD = rest.xz - vec2<f32>(${f(cx)}, ${f(cz)});
          if (dot(sdD, sdD) < ${f(rc * rc)} && rest.y < ${f(yt)} && rest.y > ${f(yb)}) {
            let sdP = sdT * ${f(w)} + ${f(ph)};
            let sdTilt = 0.022 * sin(sdP * 0.8 + 1.1);
            let sdY = rest.y - ${f(yc)};
            off = vec3<f32>(
              ${f(amp * 0.35)} * sin(sdP * 0.7 + 0.6) + sdY * sdTilt,
              ${f(amp)} * sin(sdP),
              ${f(amp * 0.3)} * cos(sdP * 0.6 + 2.0) - sdY * sdTilt * 0.6);
          }
        }`);
  });
  return parts.join('');
}

export const shardDriftBit: ShaderBit = {
  name: 'natureShardDrift',
  bindings: {
    material: {
      sdClock: 'vec4<f32>', // (look time s, 0, 0, 0)
    },
  },
  gpu: {
    vertex: {
      afterTransform: /* wgsl */ `{
        let rest = worldPosition.xyz;
        let sdT = material.sdClock.x;
        var off = vec3<f32>(0.0, 0.0, 0.0);
        ${shardDriftWgsl()}
        worldPosition = vec4<f32>(rest + off, worldPosition.w);
        clipPosition = camera.uViewProjectionMatrix * worldPosition;
      }`,
    },
  },
};

let hullMaterial: ToonMaterial | Material3D | null = null;
let rocksMaterial: ToonMaterial | Material3D | null = null;

/** (wave 5, nature 6) Ink outline on the rocks (crags, tors, shards, stubs) only, so they read as drawn like the pier
 *  and the arch (+1 outline draw, +1 material). The hull keeps no outline. `?natureRockInk=0` turns it off (A/B). */
const ROCK_INK = typeof location === 'undefined' || new URLSearchParams(location.search).get('natureRockInk') !== '0';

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

function createHullMesh(root: Container3D): { hullMesh: Mesh3D; material: ToonMaterial | Material3D } | null {
  const hullGeo =
    cliff12Geometry('hull', 'IslandHull') ??
    (hasModel('meadow/islandHull') ? getModelGeometry('meadow/islandHull', 'IslandHull') : null);
  if (!hullGeo) return null;
  const material = NAT_CLIFF_ON
    ? makeNatCliffMaterial(hullGeo, { label: 'meadow-island-hull', outline: false, extraBits: [shardDriftBit] })
    : makeToon('cliff', {
        vertexColors: true,
        outline: false,
        extraBits: [shardDriftBit],
        label: 'meadow-island-hull',
      });
  material.data.sdClock = new Float32Array([getLookTime(), 0, 0, 0]);
  hullMaterial = material;
  const hullMesh = new Mesh3D({
    geometry: hullGeo,
    material,
    castShadow: false,
    receiveShadow: true,
    label: 'meadow-island-hull',
    parent: root,
  });
  return { hullMesh, material };
}

function attachRocksAndMist(root: Container3D, hullMat: ToonMaterial | Material3D, includeRocks: boolean, includeMist: boolean): void {
  if (includeRocks) {
    const rockShip = hasModel('meadow/islandRocks') ? getModelGeometry('meadow/islandRocks', 'IslandRocks') : null;
    const rockHd = cliff12Geometry('rocks', 'IslandRocks');
    const rockGeo = rockHd ?? rockShip;
    if (rockGeo) {
      let rockMat: ToonMaterial | Material3D = hullMat;
      if (ROCK_INK) {
        rockMat = NAT_CLIFF_ON
          ? makeNatCliffMaterial(rockGeo, { label: 'meadow-island-rocks', outline: true, extraBits: [shardDriftBit] })
          : makeToon('cliff', {
              vertexColors: true,
              outline: true,
              extraBits: [shardDriftBit],
              label: 'meadow-island-rocks',
            });
        rockMat.data.sdClock = new Float32Array([getLookTime(), 0, 0, 0]);
        rocksMaterial = rockMat;
      }
      natRootsApply(rockGeo);
      if (rockHd && rockShip) natRootsApply(rockShip);
      addCliff12Mesh({
        hd: rockHd,
        shadowGeo: rockShip ?? (rockHd ? hdOutlineGeometry('meadow/islandRocks_hd', 'IslandRocks') : null) ?? rockGeo,
        material: rockMat,
        label: 'meadow-island-rocks',
        parent: root,
        castShadow: true,
      });
    }
  }
  if (includeMist) buildCliffMist(root);
}

export function buildIslandHull(root: Container3D): Mesh3D | null {
  const built = createHullMesh(root);
  if (!built) return null;
  attachRocksAndMist(root, built.material, true, true);
  return built.hullMesh;
}

/** Frame-sliced deferred builder: attaches hull, rocks, and cliff mist on separate animation frames. */
export async function buildIslandHullAsync(root: Container3D): Promise<Mesh3D | null> {
  const built = createHullMesh(root);
  if (!built) return null;
  await nextFrame();
  attachRocksAndMist(root, built.material, true, false);
  await nextFrame();
  attachRocksAndMist(root, built.material, false, true);
  return built.hullMesh;
}

/** Per frame (MeadowTerrain.update): the shard drift clock. */
export function updateIslandHull(): void {
  updateCliffMist();
  if (!hullMaterial) return;
  (hullMaterial.data.sdClock as Float32Array)[0] = getLookTime();
  hullMaterial.update();
  if (rocksMaterial) {
    (rocksMaterial.data.sdClock as Float32Array)[0] = getLookTime();
    rocksMaterial.update();
  }
}
