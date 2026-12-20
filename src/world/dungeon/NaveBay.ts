import {
  BatchedMesh3D,
  Container3D,
  FlatMaterial,
  type Geometry3D,
  Matrix4,
  Mesh3D,
  PlaneGeometry,
  PointLight,
  Quaternion,
  RenderPassBit,
} from '@pixi/3d';
import { BoxShape, ConeShape, ParticleSystem3D, type ToonMaterial } from '@pixi/3d/extras';
import { getModelGeometry, hasModel } from '../../engine/ModelLibrary';
import { gradient, lathe } from '../../geometry/kit/index.ts';
import { makeToon } from '../../look/materials';
import {
  buildBeamGeometry,
  getFlameTexture,
  getLightPoolTexture,
  getMoteTexture,
  makeBeamMaterial,
  makeCrystalMaterial,
  makeDungeonGlow,
} from './dungeonFx';

/**
 * One Crystal Nave bay (owner: dungeon): Blender kit pieces (tools/blender/dungeon/*.py) + FX.
 *
 * Kit frame (GLB, game axes): +X out of the wall into the room, +Y up, Z along the wall; pivot at the wall
 * face on the floor, bay centre. A bay is placed with `wallX` (nave-local x of the wall face), `side`
 * (+1 = east wall at +x, the kit is turned 180 deg), and `centerZ` (nave-local z of the bay centre).
 * Kit point (kx, ky, kz) -> nave-local (wallX - side*kx, ky, centerZ - side*kz).
 *
 * Draws: stone batch 1, glow batch 1, crystal batch 1, iron 1 (+1 outline), flame 1, beam 1, pool 1, motes 1.
 */
export const NAVE_BAY_MODELS = ['dungeon/nave_bay', 'dungeon/brazier', 'dungeon/crystal'] as const;

export function naveBayModelsReady(): boolean {
  return NAVE_BAY_MODELS.every((k) => hasModel(k));
}

export interface NaveBayDeps {
  /** Rune-pulse materials (DungeonWorld.naveMaterials). Floor + glow materials are registered here. */
  pulseMaterials: ToonMaterial[];
}

export interface NaveBayPlacement {
  wallX: number;
  side: 1 | -1;
  centerZ: number;
  bayLength: number;
}

export interface NaveBay {
  update(time: number, dt: number): void;
}

const tmpM = new Matrix4();
const tmpQ = new Quaternion();

export function buildNaveBay(nave: Container3D, deps: NaveBayDeps, place: NaveBayPlacement): NaveBay {
  const { wallX, side, centerZ, bayLength } = place;
  const yaw = side > 0 ? Math.PI : 0;
  /** kit-local -> nave-local */
  const P = (kx: number, ky: number, kz: number) => ({ x: wallX - side * kx, y: ky, z: centerZ - side * kz });

  const root = new Container3D({ label: 'nave-bay', parent: nave });

  // --- Materials (one per family) ---
  const stoneMat = makeToon('dungeonStone', { zone: 'dungeon', vertexColors: true, collect: deps.pulseMaterials, label: 'bay-stone' });
  const glowMat = makeDungeonGlow(2.1, 0.22, deps.pulseMaterials, 'bay-glow');
  const ironMat = makeToon('iron', { zone: 'dungeon', vertexColors: true, label: 'bay-iron' });
  const crystalMat = makeCrystalMaterial(0.95, 1.7, 'bay-crystal');

  const g = (key: string, mesh: string): Geometry3D => getModelGeometry(key, mesh);

  const setSlot = (batch: BatchedMesh3D, i: number, geo: Geometry3D, mat: ToonMaterial, pos: { x: number; y: number; z: number }, yawR: number, scale = 1) => {
    batch.setGeometryAt(i, geo);
    batch.setMaterialAt(i, mat);
    tmpQ.setFromAxisAngle({ x: 0, y: 1, z: 0 }, yawR);
    tmpM.compose(pos, tmpQ, { x: scale, y: scale, z: scale });
    batch.setMatrixAt(i, tmpM);
    batch.setPassesAt(i, RenderPassBit.OPAQUE);
  };

  // --- Stone: wall bay, two piers, floor (one draw) ---
  const stone = new BatchedMesh3D({ size: 4, cull: 'gpu', label: 'bay-stone', parent: root });
  setSlot(stone, 0, g('dungeon/nave_bay', 'stone'), stoneMat, P(0, 0, 0), yaw);
  setSlot(stone, 1, g('dungeon/nave_bay', 'pier'), stoneMat, P(0, 0, -bayLength / 2), yaw);
  setSlot(stone, 2, g('dungeon/nave_bay', 'pier'), stoneMat, P(0, 0, bayLength / 2), yaw);
  setSlot(stone, 3, g('dungeon/nave_bay', 'floor'), stoneMat, P(0, 0, 0), yaw);

  // --- Brazier (iron + coals), mounted under the lancet ---
  const BRAZIER_Y = 2.35;
  const BOWL_X = 0.62 * 1.25;
  const BRAZIER_S = 1.25;
  new Mesh3D({
    geometry: g('dungeon/brazier', 'iron'),
    material: ironMat,
    position: P(0, BRAZIER_Y, 0),
    rotation: { x: 0, y: yaw, z: 0 },
    scale: { x: BRAZIER_S, y: BRAZIER_S, z: BRAZIER_S },
    parent: root,
    label: 'bay-brazier-iron',
  });

  // flame core: two nested teardrops (white-gold heart, orange body), vertex colour = glow colour
  const flameCore = lathe(
    [[0, 0], [0.1, 0.03], [0.12, 0.09], [0.09, 0.19], [0.04, 0.3], [0, 0.38]],
    { segments: 12 },
  );
  gradient(flameCore, { stops: [[0, 0xff7a1a], [0.5, 0xffb03a], [1, 0xffd77a]], axis: 'y' });
  const flameCoreGeo = flameCore.toGeometry();

  // --- Glow batch: inlays, coals, flame core (one draw) ---
  const glow = new BatchedMesh3D({ size: 3, cull: 'gpu', label: 'bay-glow', parent: root });
  setSlot(glow, 0, g('dungeon/nave_bay', 'glow'), glowMat, P(0, 0, 0), yaw);
  setSlot(glow, 1, g('dungeon/brazier', 'coals'), glowMat, P(0, BRAZIER_Y, 0), yaw, BRAZIER_S);
  const corePos = P(BOWL_X, BRAZIER_Y - 0.02, 0);
  setSlot(glow, 2, flameCoreGeo, glowMat, corePos, 0);

  // --- Crystals: big cyan cluster + small magenta accent (one draw) ---
  const crystals = new BatchedMesh3D({ size: 2, cull: 'gpu', label: 'bay-crystals', parent: root });
  setSlot(crystals, 0, g('dungeon/crystal', 'cluster'), crystalMat, P(0.85, -0.05, 1.55), 0.6, 1.0);
  setSlot(crystals, 1, g('dungeon/crystal', 'cluster_m'), crystalMat, P(0.7, -0.05, -1.75), 2.2, 1.0);

  // --- Flames: additive particle tongues rising from the coals ---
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
    position: P(BOWL_X, BRAZIER_Y + 0.1, 0),
    parent: root,
  });
  for (let i = 0; i < 60; i++) flame.update();

  // warm light pool from the brazier (flickers in update)
  const fireLight = new PointLight({ color: 0xff9a3c, intensity: 20, range: 9, position: P(BOWL_X + 0.35, BRAZIER_Y + 0.55, 0), parent: root });
  // cyan spill from the crystal cluster onto the floor and the pier
  const crystalLight = new PointLight({ color: 0x44f0ff, intensity: 6, range: 4.5, position: P(1.6, 1.1, 1.4), parent: root });

  // --- Light beam through the lancet, landing on the floor runes ---
  const top = P(-0.2, 7.05, 0);
  const bottom = P(4.9, 0.0, -1.4);
  const beamMat = makeBeamMaterial(0xbff6ff, 0.42, 'bay-beam');
  new Mesh3D({
    geometry: buildBeamGeometry([bottom.x, bottom.y, bottom.z], [top.x, top.y, top.z], [1.35, 0.95], [0.5, 0.32]),
    material: beamMat,
    parent: root,
    label: 'bay-beam',
  });
  // soft pool where it lands
  const poolMat = new FlatMaterial({ baseColor: 0x9fefff, baseColorTexture: getLightPoolTexture(), alphaMode: 'blend', alpha: 0.28, fog: false, label: 'bay-beam-pool' });
  poolMat.state.blendMode = 'add';
  new Mesh3D({
    geometry: new PlaneGeometry({ width: 3.2, height: 2.4 }),
    material: poolMat,
    position: { x: bottom.x, y: 0.1, z: bottom.z },
    rotation: { x: -Math.PI / 2, y: 0, z: 0 },
    parent: root,
    label: 'bay-beam-pool',
  });

  // dust motes drifting inside the beam (box aligned with the beam axis)
  const ax = { x: top.x - bottom.x, y: top.y - bottom.y, z: top.z - bottom.z };
  const len = Math.hypot(ax.x, ax.y, ax.z);
  const motes = new ParticleSystem3D({
    texture: getMoteTexture(),
    blendMode: 'add',
    capacity: 140,
    emitRate: 12,
    shape: new BoxShape({ width: 0.85, height: len * 0.9, depth: 0.55 }),
    life: [6, 9],
    speed: [0.0, 0.05],
    size: [0.03, 0.065],
    sizeEnd: 0.02,
    alpha: 0.95,
    alphaEnd: 0,
    color: 0xe6fdff,
    colorEnd: 0x9fe8ff,
    gravity: 0.012,
    drag: 0.6,
    position: { x: (top.x + bottom.x) / 2, y: (top.y + bottom.y) / 2, z: (top.z + bottom.z) / 2 },
    parent: root,
  });
  // turn local +Y onto the beam axis
  tmpQ.setFromUnitVectors({ x: 0, y: 1, z: 0 }, { x: ax.x / len, y: ax.y / len, z: ax.z / len });
  motes.quaternion.set(tmpQ.x, tmpQ.y, tmpQ.z, tmpQ.w);
  for (let i = 0; i < 480; i++) motes.update();

  const glowData = glowMat.data.dGlow as Float32Array;
  const beamData = beamMat.data.dBeamP as Float32Array;
  const crystalData = crystalMat.data.dCrystal as Float32Array;

  return {
    update(time: number) {
      // fire flicker: layered sines (deterministic with the sim clock)
      const f = 0.5 + 0.5 * Math.sin(time * 11.3) * Math.sin(time * 6.7 + 1.3);
      const f2 = 0.5 + 0.5 * Math.sin(time * 17.9 + 0.4);
      fireLight.intensity = 17 + 5 * f + 2 * f2;
      const s = 0.9 + 0.12 * f + 0.05 * f2;
      tmpQ.setFromAxisAngle({ x: 0, y: 1, z: 0 }, time * 0.7);
      tmpM.compose(corePos, tmpQ, { x: s * 0.95, y: s * (1.0 + 0.18 * f2), z: s * 0.95 });
      glow.setMatrixAt(2, tmpM);
      crystalLight.intensity = 6 + 1 * Math.sin(time * 1.3);

      glowData[2] = time;
      glowMat.update();
      beamData[1] = time;
      beamMat.update();
      crystalData[2] = 0.5 + 0.5 * Math.sin(time * 1.3);
      crystalMat.update();
    },
  };
}
