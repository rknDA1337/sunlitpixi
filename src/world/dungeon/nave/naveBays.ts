import {
  BatchedMesh3D,
  Container3D,
  type Geometry3D,
  Matrix4,
  Mesh3D,
  Quaternion,
  RenderPassBit,
  passBitRegistry,
} from '@pixi/3d';
import { ConeShape, ParticleSystem3D, type ToonMaterial } from '@pixi/3d/extras';
import { CAMERA_BUS } from '../../../director/cameraBus';
import { hasModel } from '../../../engine/ModelLibrary';
import { hasHdModel, hdOutlineGeometry } from '../../../engine/hdModels';
import { DGEO, dgeoGeometry } from './dgeoHd';
import { zPrepassBit } from '../../../engine/depthPrepass';
import { PERF14 } from '../../../look/perf14Flag';
import { MeshBuilder, gradient, lathe } from '../../../geometry/kit/index.ts';
import { registerLookTicker } from '../../../look/lookClock';
import { makeGeodeMaterial } from '../../../look/magic';
import {
  buildBeamBuilder,
  getFlameTexture,
  makeBeamMaterial,
  makePoolMaterial,
} from '../dungeonFx';
import { buildBeamMotes } from './beamMotes';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { DLIGHT13 } from '../dlight/dlightFlag';
import { buildBrazierFlames, buildWallGlows } from '../dlight/fireRig';
import { registerShaft } from '../../../look/pbr/sliceShafts';

/**
 * The Crystal Nave bays (owner: architecture): the wave-1 Blender bay kit (tools/blender/dungeon/nave_bay.py,
 * brazier.py, crystal.py) repeated along both walls, four bays a side. One BatchedMesh3D per family for all
 * bays (stone, glow, crystals); piers shared between neighbouring bays. All materials come from the nave
 * light rig (sun-immune). Lancet beams only on the west wall: the light comes from one side.
 *
 * Kit frame: +X out of the wall into the room, +Y up, Z along the wall; pivot at the wall face on the floor,
 * bay centre. Kit point (kx, ky, kz) -> nave-local (wallX - side*kx, ky, centerZ - side*kz).
 * Draws: stone 1, glow 1, crystals 1, iron 1 (+ outline), flames 8, beams 1, pools 1, motes 1 (beamMotes.ts).
 */
export const BAY_LENGTH = 6.5;
/** Bay centres, nave-local z (dungeon-local z = this - 26). */
export const BAY_CENTERS = [9.75, 3.25, -3.25, -9.75] as const;
export const BAY_WALL_X = 9;
const BRAZIER_Y = 2.35;
const BRAZIER_S = 1.25;
const BOWL_X = 0.62 * BRAZIER_S;

export interface NaveBayMaterials {
  stone: ToonMaterial;
  glow: ToonMaterial;
  iron: ToonMaterial;
  crystal: ToonMaterial;
}

/** Brazier light positions (nave-local): one per bay, west wall first. */
export function brazierLightPositions(): { x: number; y: number; z: number }[] {
  const out: { x: number; y: number; z: number }[] = [];
  for (const side of [-1, 1] as const) {
    for (const cz of BAY_CENTERS) out.push({ x: side * BAY_WALL_X - side * (BOWL_X + 0.35), y: BRAZIER_Y + 0.55, z: cz });
  }
  return out;
}

const tmpM = new Matrix4();
const tmpQ = new Quaternion();

/** Wave 6 (1A): geode-heart crystal kit, drawn with makeGeodeMaterial (`__sunlitDungeon.geode(false)` toggles cyan fallback). */
export const GEODE_KIT = { model: 'dungeon/crystal_geode', on: true };
const geodeSwitches: ((on: boolean) => void)[] = [];
export function setNaveGeodeKit(on: boolean): void {
  GEODE_KIT.on = on;
  for (const s of geodeSwitches) s(on);
}

/** `pulseMaterials` = the rune-pulse registry (DungeonWorld.naveMaterials via NaveHallDeps); the geode material joins it. */
export function buildNaveBays(nave: Container3D, mats: NaveBayMaterials, pulseMaterials: ToonMaterial[]): void {
  const root = new Container3D({ label: 'nave-bays', parent: nave });
  // dgeo-12: `?dgeo=1` swaps in the HD kit (dgeoHd.ts; same mesh names and frame), else the shipped GLBs
  const g = (key: string, mesh: string): Geometry3D => dgeoGeometry(key, mesh);

  const frames: { side: 1 | -1; cz: number; yaw: number; P: (kx: number, ky: number, kz: number) => { x: number; y: number; z: number } }[] = [];
  for (const side of [-1, 1] as const) {
    const wallX = side * BAY_WALL_X;
    for (const cz of BAY_CENTERS) {
      frames.push({ side, cz, yaw: side > 0 ? Math.PI : 0, P: (kx, ky, kz) => ({ x: wallX - side * kx, y: ky, z: cz - side * kz }) });
    }
  }

  const stonePrepassBit = zPrepassBit();
  const place = (batch: BatchedMesh3D, i: number, geo: Geometry3D, mat: ToonMaterial, pos: { x: number; y: number; z: number }, yaw: number, scale = 1, passMask = RenderPassBit.OPAQUE) => {
    batch.setGeometryAt(i, geo);
    batch.setMaterialAt(i, mat);
    tmpQ.setFromAxisAngle({ x: 0, y: 1, z: 0 }, yaw);
    tmpM.compose(pos, tmpQ, { x: scale, y: scale, z: scale });
    batch.setMatrixAt(i, tmpM);
    batch.setPassesAt(i, passMask);
    if (!DLIGHT13.shadows && batch.items[i]) batch.items[i]!.receiveShadow = false;
  };

  // --- Stone: 8 wall bays, 8 floors, 10 piers (neighbouring bays share a pier) ---
  const stone = new BatchedMesh3D({ size: 26, cull: 'gpu', label: 'nave-bay-stone', parent: root });
  let si = 0;
  for (const f of frames) {
    place(stone, si++, g('dungeon/nave_bay', 'stone'), mats.stone, f.P(0, 0, 0), f.yaw, 1, RenderPassBit.OPAQUE | stonePrepassBit);
    place(stone, si++, g('dungeon/nave_bay', 'floor'), mats.stone, f.P(0, 0, 0), f.yaw, 1, RenderPassBit.OPAQUE | stonePrepassBit);
  }
  for (const side of [-1, 1] as const) {
    for (let k = 0; k <= BAY_CENTERS.length; k++) {
      const z = BAY_CENTERS[0] + BAY_LENGTH / 2 - k * BAY_LENGTH;
      place(stone, si++, g('dungeon/nave_bay', 'pier'), mats.stone, { x: side * BAY_WALL_X, y: 0, z }, side > 0 ? Math.PI : 0, 1, RenderPassBit.OPAQUE | stonePrepassBit);
    }
  }

  // --- Glow: inlays, coals, flame cores ---
  const flameCore = lathe([[0, 0], [0.1, 0.03], [0.12, 0.09], [0.09, 0.19], [0.04, 0.3], [0, 0.38]], { segments: 12 });
  gradient(flameCore, { stops: [[0, 0xff7a1a], [0.5, 0xffb03a], [1, 0xffd77a]], axis: 'y' });
  const flameCoreGeo = flameCore.toGeometry();
  const glow = new BatchedMesh3D({ size: 24, cull: 'gpu', label: 'nave-bay-glow', parent: root });
  const corePos: { x: number; y: number; z: number }[] = [];
  frames.forEach((f, k) => {
    place(glow, k * 3, g('dungeon/nave_bay', 'glow'), mats.glow, f.P(0, 0, 0), f.yaw);
    place(glow, k * 3 + 1, g('dungeon/brazier', 'coals'), mats.glow, f.P(0, BRAZIER_Y, 0), f.yaw, BRAZIER_S);
    const c = f.P(BOWL_X, BRAZIER_Y - 0.02, 0);
    corePos.push(c);
    place(glow, k * 3 + 2, flameCoreGeo, mats.glow, c, 0);
  });

  // --- Crystals: a big cyan cluster and a small magenta accent per bay ---
  const placeCrystals = (batch: BatchedMesh3D, key: string, mat: ToonMaterial) =>
    frames.forEach((f, k) => {
      // vary the yaw per bay so the repeat does not read as a copy
      place(batch, k * 2, g(key, 'cluster'), mat, f.P(0.85, -0.05, 1.55), 0.6 + k * 1.3, 0.9 + 0.12 * ((k * 7) % 3));
      place(batch, k * 2 + 1, g(key, 'cluster_m'), mat, f.P(0.7, -0.05, -1.75), 2.2 + k * 0.9, 0.85 + 0.1 * ((k * 5) % 3));
    });
  const crystals = new BatchedMesh3D({ size: 16, cull: 'gpu', label: 'nave-bay-crystals', parent: root });
  placeCrystals(crystals, 'dungeon/crystal', mats.crystal);
  // 1A A/B: the geode kit in its own batch (built hidden, same slots and matrices) under magic-6's geode material. The
  // kit carries uv0 + COLOR_1, so only a material whose bit declares aColor1 may draw it (docs/TEAM.md section 8): never
  // mats.crystal, and the nave ticker below (dCrystal / dSpark) does not touch this material. OPAQUE pass only (place()).
  geodeSwitches.length = 0;
  if (hasModel(GEODE_KIT.model)) {
    const geode = new BatchedMesh3D({ size: 16, cull: 'gpu', label: 'nave-bay-geode', parent: root });
    placeCrystals(geode, GEODE_KIT.model, makeGeodeMaterial('nave-bay-geode', { collect: pulseMaterials }));
    geode.visible = false;
    geodeSwitches.push((on) => {
      geode.visible = on;
      crystals.visible = !on;
    });
  }
  if (GEODE_KIT.on) setNaveGeodeKit(true);

  // --- Braziers (iron): same geometry + material, the batcher instances them ---
  const ironGeo = g('dungeon/brazier', 'iron');
  const ironOutlineGeo =
    DGEO && PERF14.outlineProxy && hasHdModel('dungeon/brazier_hd')
      ? hdOutlineGeometry('dungeon/brazier_hd', 'iron')
      : null;
  const outlineBit = passBitRegistry.getOrAllocate('outline');
  const ironHasOutline = (((mats.iron as unknown as { _passBit?: number })._passBit ?? 0) & outlineBit) !== 0;
  const ironOutlineBatch =
    ironOutlineGeo && ironHasOutline
      ? new BatchedMesh3D({ size: frames.length, cull: 'gpu', label: 'nave-brazier-iron-outline', parent: root })
      : null;
  frames.forEach((f, k) => {
    const pos = f.P(0, BRAZIER_Y, 0);
    const mesh = new Mesh3D({
      geometry: ironGeo,
      material: mats.iron,
      position: pos,
      rotation: { x: 0, y: f.yaw, z: 0 },
      scale: { x: BRAZIER_S, y: BRAZIER_S, z: BRAZIER_S },
      receiveShadow: DLIGHT13.shadows,
      parent: root,
      label: 'nave-brazier-iron',
    });
    if (ironOutlineBatch && ironOutlineGeo) {
      mesh.disablePass('outline');
      ironOutlineBatch.setGeometryAt(k, ironOutlineGeo);
      ironOutlineBatch.setMaterialAt(k, mats.iron);
      tmpQ.setFromAxisAngle({ x: 0, y: 1, z: 0 }, f.yaw);
      tmpM.compose(pos, tmpQ, { x: BRAZIER_S, y: BRAZIER_S, z: BRAZIER_S });
      ironOutlineBatch.setMatrixAt(k, tmpM);
      if (!DLIGHT13.shadows && ironOutlineBatch.items[k]) ironOutlineBatch.items[k]!.receiveShadow = false;
      ironOutlineBatch.setPassesAt(k, outlineBit);
      ironOutlineBatch.items[k].receiveShadow = false;
    }
  });

  // --- Flames: additive particle tongues rising from the coals ---
  // dlight-13 (`dlight13=1`): shader flame cards (dlight/fireRig.ts) replace particle tongues; particles remain hidden for `__dlight13.flames(false)`.
  const legacyFlames: ParticleSystem3D[] = [];
  let coreK = 1;
  let coreShrunk = false;
  for (const f of frames) {
    const flame = new ParticleSystem3D({
      texture: getFlameTexture(),
      blendMode: 'add',
      billboard: 'cylindrical',
      capacity: 90,
      emitRate: 30,
      shape: new ConeShape({ angle: 6, radius: 0.18 }),
      life: [0.5, 0.95],
      speed: [0.75, 1.15],
      size: [0.55, 0.85],
      sizeEnd: [0.12, 0.2],
      alpha: 0.42,
      alphaEnd: 0,
      color: 0xffc860,
      colorEnd: 0xff3208,
      drag: 1.1,
      gravity: -0.6,
      startRotation: [-0.2, 0.2],
      autoUpdate: !DLIGHT13.flames,
      autoPlay: !DLIGHT13.flames,
      position: f.P(BOWL_X, BRAZIER_Y + 0.1, 0),
      parent: root,
    });
    if (!DLIGHT13.flames) {
      for (let i = 0; i < 60; i++) flame.update();
    }
    legacyFlames.push(flame);
  }
  if (DLIGHT13.flames) {
    buildBrazierFlames(root, frames.map((f) => f.P(BOWL_X, BRAZIER_Y + 0.1, 0)), legacyFlames, (k) => {
      coreK = k;
      if (k > 0.001) coreShrunk = false;
    });
    // warm light pool on the stone behind each brazier (a quad in the wall plane, 20 cm off it: clear of the brick relief)
    if (DLIGHT13.glow) buildWallGlows(root, frames.map((f) => ({ at: f.P(0.2, BRAZIER_Y + 0.45, 0), yaw: Math.PI / 2 })));
  }

  // --- West-wall lancet beams (one merged mesh), their floor pools (one merged mesh), beam-lit motes (one mesh) ---
  const beams = new MeshBuilder();
  const pools = new MeshBuilder();
  const moteBottoms: [number, number, number][] = [];
  let moteAxis: [number, number, number] = [0, 1, 0];
  // light-8 (wave 8 item 5, `?slice=1`): the half-res volumetric pass draws the shafts it registers; the merged mesh
  // beam hides only when all four are taken (pools and motes stay)
  let shaftsTaken = 0;
  for (const f of frames.filter((fr) => fr.side < 0)) {
    const top = f.P(-0.2, 7.05, 0);
    const bottom = f.P(4.9, 0.0, -1.4);
    beams.append(buildBeamBuilder([bottom.x, bottom.y, bottom.z], [top.x, top.y, top.z], [1.35, 0.95], [0.5, 0.32]));
    if (registerShaft(root, [bottom.x, bottom.y, bottom.z], [top.x, top.y, top.z], [1.35, 0.95], [0.5, 0.32], 'nave')) shaftsTaken++;
    const w = 1.6;
    const d = 1.2;
    const y = 0.1;
    const a = pools.vertex([bottom.x - w, y, bottom.z + d], [0, 1, 0], [0, 0]);
    const b = pools.vertex([bottom.x + w, y, bottom.z + d], [0, 1, 0], [1, 0]);
    const c = pools.vertex([bottom.x + w, y, bottom.z - d], [0, 1, 0], [1, 1]);
    const e = pools.vertex([bottom.x - w, y, bottom.z - d], [0, 1, 0], [0, 1]);
    pools.quad(a, b, c, e);

    moteBottoms.push([bottom.x, bottom.y, bottom.z]);
    moteAxis = [top.x - bottom.x, top.y - bottom.y, top.z - bottom.z];
  }
  // beam-lit motes (wave 5): one look-clock mesh for the four shafts (was four ParticleSystem3Ds)
  buildBeamMotes(root, { bottoms: moteBottoms, axis: moteAxis, rBottom: [1.35, 0.95], rTop: [0.5, 0.32] });
  // dng-8 (wave 8, SLICE.on only): dimmer, softer edges to avoid harsh grey ribbons over foreground meshes.
  const beamMat = makeBeamMaterial(0xbff6ff, SLICE.on ? 0.32 : 0.42, 'nave-beams', { inkOut: true });
  if (SLICE.on) (beamMat.data.dBeamP as Float32Array)[0] = 2.4;
  const beamMesh = new Mesh3D({ geometry: beams.toGeometry({ colors: false }), material: beamMat, parent: root, label: 'nave-beams' });
  if (shaftsTaken === 4) beamMesh.visible = false;
  const poolMat = makePoolMaterial(0x9fefff, 0.16, 'nave-beam-pools', { inkOut: true });
  new Mesh3D({ geometry: pools.toGeometry({ colors: false }), material: poolMat, parent: root, label: 'nave-beam-pools' });

  // --- Animation on the look clock (frozen captures reproduce) ---
  const beamData = beamMat.data.dBeamP as Float32Array;
  const crystalData = mats.crystal.data.dCrystal as Float32Array;
  registerLookTicker((time, dt) => {
    if (CAMERA_BUS.zone !== 'dungeon' && dt !== 0) return;
    if (coreK > 0.001 || !coreShrunk) {
      if (coreK <= 0.001) coreShrunk = true;
      for (let k = 0; k < corePos.length; k++) {
        const c = corePos[k];
        const t = time + k * 0.73;
        const f = 0.5 + 0.5 * Math.sin(t * 11.3) * Math.sin(t * 6.7 + 1.3);
        const f2 = 0.5 + 0.5 * Math.sin(t * 17.9 + 0.4);
        const s = 0.9 + 0.12 * f + 0.05 * f2;
        tmpQ.setFromAxisAngle({ x: 0, y: 1, z: 0 }, t * 0.7);
        tmpM.compose(c, tmpQ, { x: s * 0.95 * coreK, y: s * (1.0 + 0.18 * f2) * coreK, z: s * 0.95 * coreK });
        glow.setMatrixAt(k * 3 + 2, tmpM);
      }
    }
    beamData[1] = time;
    beamMat.update();
    crystalData[2] = 0.5 + 0.5 * Math.sin(time * 1.3);
    mats.crystal.update();
  });
}
