import {
  Container3D,
  CubeGeometry,
  CylinderGeometry,
  Material3D,
  Mesh3D,
  SphereGeometry,
} from '@pixi/3d';
import { ParticleSystem3D, ConeShape, ToonMaterial } from '@pixi/3d/extras';
import { Matrix } from 'pixi.js';
import {
  createCrystalClusterGeometry,
  createSmoothBoxGeometry,
} from '../../geometry/ProceduralGeometries';
import { createWoodPlankTexture, createInkDustPuffTexture } from '../../geometry/ProceduralTextures';
import { celToonBit } from '../../shaders/celToonBit';
import { applyStylizedToonData, makeStylizedToon, makeToon } from '../../look/materials';
import { PALETTE } from '../../look/palette';
import { PORTAL_POS, sampleMeadowHeight } from '../Heightfield';
import { buildPortalArch } from './landmarks/portalArch';
import { buildWindmill } from './landmarks/windmill';
import { buildMeadowCrystals } from './landmarks/meadowCrystals';
import { buildSwordRuin } from './landmarks/swordRuin';
import { buildCamp } from './landmarks/camp';
import { buildWindSock } from './landmarks/windSock';
import { buildCampSmoke } from './landmarks/campSmoke';
import { buildSignpost } from './landmarks/signpost';

/** (wave 5 M2) true = the old ink-puff particle smoke at the camp; false = the ink ribbons (campSmoke.ts). */
const CAMP_SMOKE_PUFFS = false;
import { buildThresholdCurbs } from './landmarks/thresholdCurbs';
import { WINDMILL_SITE } from './layout';
import { WIND } from './wind';

export interface MeadowLandmarks {
  portalArchAnchor: { x: number; y: number; z: number };
  update(time: number, dt: number): void;
}

/**
 * Hero landmarks: hilltop windmill-on-ruins framing the portal (arch stones, cyan crystals),
 * adventurer's camp with campfire smoke, mossy sword-in-arch ruin.
 * Every landmark toon material is pushed into `landmarkMaterials`.
 */
export function buildMeadowLandmarks(root: Container3D, landmarkMaterials: ToonMaterial[]): MeadowLandmarks {
  const woodTex = createWoodPlankTexture();
  const inkPuffTex = createInkDustPuffTexture();
  const portalY = sampleMeadowHeight(PORTAL_POS.x, PORTAL_POS.z);

  // --- Portal landmark: greybox fallback materials (the windmill is its own model, see below) ---
  const stoneMat = makeStylizedToon(0xc8c2b4, true, 2, landmarkMaterials);
  const mossStoneMat = makeStylizedToon(0x88ab75, true, 2, landmarkMaterials);
  const woodMat = new ToonMaterial({
    baseColorTexture: woodTex,
    uvTransform: new Matrix().scale(2, 2),
    bands: 2,
    outline: true,
    extraBits: [celToonBit],
  });
  applyStylizedToonData(woodMat);
  landmarkMaterials.push(woodMat);

  const windmillGroup = new Container3D({
    label: 'portal-landmark',
    position: { x: PORTAL_POS.x, y: portalY, z: PORTAL_POS.z },
    parent: root,
  });

  // Stone ruin plinth & archway surround (frames the portal quad cleanly at z=0 local)
  const pillarGeo = createSmoothBoxGeometry(1.1, 4.8, 1.3);
  const lintelGeo = createSmoothBoxGeometry(5.8, 1.0, 1.5);
  // Rune portal archway (Blender GLB); the greybox pillars + lintel stay as the fallback when the model is missing.
  const portalArch = buildPortalArch(root, { x: PORTAL_POS.x, y: portalY, z: PORTAL_POS.z }, landmarkMaterials);
  if (!portalArch) {
    windmillGroup.addChild(
      new Mesh3D({ geometry: pillarGeo, material: stoneMat, position: { x: -2.25, y: 2.3, z: 0 }, castShadow: true }),
      new Mesh3D({ geometry: pillarGeo, material: stoneMat, position: { x: 2.25, y: 2.3, z: 0 }, castShadow: true }),
      new Mesh3D({ geometry: lintelGeo, material: mossStoneMat, position: { x: 0, y: 4.9, z: 0 }, castShadow: true }),
    );
  }

  // Hero windmill-on-ruins (Blender GLB) at WINDMILL_SITE (layout.ts), off the portal axis. Sails turn with WIND.
  const millY = sampleMeadowHeight(WINDMILL_SITE.x, WINDMILL_SITE.z);
  const windmill = buildWindmill(root, { x: WINDMILL_SITE.x, y: millY, z: WINDMILL_SITE.z }, landmarkMaterials);
  if (!windmill) console.warn('[MeadowLandmarks] windmill model missing: no windmill');

  // Cyan crystal clusters flanking the portal arch (colour-script foreshadowing), seated on mossy rock beds (Blender GLB,
  // wave 3); the old procedural clusters stay as the fallback when the model is missing.
  const meadowCrystals = buildMeadowCrystals(root, { x: PORTAL_POS.x, y: portalY, z: PORTAL_POS.z }, landmarkMaterials);
  const cyanCrystalMat = meadowCrystals ? null : makeToon('crystal', { color: PALETTE.crystalCyan, collect: landmarkMaterials, label: 'portal-crystals' });
  const crystalGeo = createCrystalClusterGeometry();
  if (cyanCrystalMat) windmillGroup.addChild(
    new Mesh3D({
      geometry: crystalGeo,
      material: cyanCrystalMat,
      position: { x: -3.2, y: -0.1, z: 0.9 },
      scale: { x: 0.65, y: 0.65, z: 0.65 },
    }),
    new Mesh3D({
      geometry: crystalGeo,
      material: cyanCrystalMat,
      // in front of the right jamb, clear of the fallen ruin blocks (wave-1 clip)
      position: { x: 2.85, y: -0.12, z: 1.75 },
      scale: { x: 0.55, y: 0.55, z: 0.55 },
      rotation: { x: 0, y: 1.1, z: 0 },
    }),
  );

  // --- Storytelling Micro-Landmarks ---
  // A) Adventurer's Camp beside the path (-7, y, 14)
  const campX = -7;
  const campZ = 14;
  const campY = sampleMeadowHeight(campX, campZ);
  // wave 3: Blender camp (landmarks/camp.ts: props, toon flame, fire light, ground pool); greybox only as fallback
  const campModel = buildCamp(root, landmarkMaterials);
  if (!campModel) {
    const camp = new Container3D({ position: { x: campX, y: campY, z: campZ }, parent: root });
    const logGeo = new CylinderGeometry({ radiusTop: 0.16, radiusBottom: 0.16, height: 1.4, radialSegments: 8 });
    camp.addChild(
      new Mesh3D({ geometry: logGeo, material: woodMat, position: { x: 0, y: 0.15, z: 0 }, rotation: { x: 0, y: 0.4, z: Math.PI / 2 } }),
      new Mesh3D({ geometry: logGeo, material: woodMat, position: { x: 0, y: 0.15, z: 0 }, rotation: { x: 0, y: -0.5, z: Math.PI / 2 } }),
      new Mesh3D({
        geometry: new SphereGeometry({ radius: 0.28, widthSegments: 10, heightSegments: 8 }),
        material: new Material3D({ baseColor: 0xff7722, emissive: { color: 0xff8833, strength: 2.4 } }),
        position: { x: 0, y: 0.25, z: 0 },
      }),
      // Empty rolled bedroll beside the fire
      new Mesh3D({
        geometry: new CylinderGeometry({ radiusTop: 0.34, radiusBottom: 0.34, height: 1.8, radialSegments: 10 }),
        material: makeStylizedToon(0x4b8ec8, true, 2, landmarkMaterials),
        position: { x: -1.6, y: 0.32, z: 0.5 },
        rotation: { x: Math.PI / 2, y: 0.3, z: 0 },
        castShadow: true,
      }),
    );
  }
  // Ink smoke (wave 4 M2: from F1 the old puffs read as six stacked white balls): fewer, smaller, thinner puffs that
  // swell and fade as they rise and drift downwind (WIND.dir), so the column leans and breaks up into a wisp.
  // (wave 5 M2) the puffs barely read from F1 (~30 m): the smoke is curling ink ribbons on the look clock now
  // (landmarks/campSmoke.ts); the puff emitter stays only behind CAMP_SMOKE_PUFFS for an A/B
  const campSmoke = CAMP_SMOKE_PUFFS ? new ParticleSystem3D({
    texture: inkPuffTex,
    alphaMode: 'blend',
    capacity: 14,
    emitRate: 2.6,
    shape: new ConeShape({ angle: 10, radius: 0.1 }),
    life: [2.6, 3.6],
    speed: [0.5, 0.75],
    gravity: { x: WIND.dirX * 0.45, y: 0.04, z: WIND.dirZ * 0.45 },
    drag: 0.25,
    size: [0.2, 0.28],
    sizeEnd: [0.8, 1.1],
    startRotation: [0, Math.PI * 2],
    spin: [-0.4, 0.4],
    alpha: [0.55, 0.66],
    alphaEnd: 0,
    position: campModel?.smokeAt ?? { x: campX, y: campY + 0.5, z: campZ },
    parent: root,
  }) : buildCampSmoke(root, campModel?.smokeAt ?? { x: campX, y: campY + 0.5, z: campZ });

  // B) Sword-in-arch ruin (wave 3, Blender GLB landmarks/sword_ruin). The greybox below is only the fallback when the
  // model is missing, and it stays hidden: its slabs read as flat grey boards in F1 (lead M4 item 6).
  const swordRuinModel = buildSwordRuin(root, landmarkMaterials);
  if (!swordRuinModel) {
    const swordX = 9.5;
    const swordZ = 4;
    const swordY = sampleMeadowHeight(swordX, swordZ);
    const swordRuin = new Container3D({ position: { x: swordX, y: swordY, z: swordZ }, rotation: { x: 0, y: -0.5, z: 0 }, parent: root });
    const goldMat = new Material3D({ baseColor: 0xffcf4a, metallic: 0.85, roughness: 0.22 });
    const bladeMat = new Material3D({ baseColor: 0xe6f2ff, metallic: 0.9, roughness: 0.15 });
    swordRuin.addChild(
      new Mesh3D({ geometry: createSmoothBoxGeometry(1.8, 0.7, 1.8), material: mossStoneMat, position: { x: 0, y: 0.35, z: 0 }, castShadow: true }),
      new Mesh3D({ geometry: createSmoothBoxGeometry(0.65, 3.0, 0.65), material: stoneMat, position: { x: -1.5, y: 1.5, z: -0.5 }, rotation: { x: 0, y: 0, z: 0.12 }, castShadow: true }),
      new Mesh3D({ geometry: createSmoothBoxGeometry(0.65, 2.2, 0.65), material: stoneMat, position: { x: 1.5, y: 1.1, z: -0.5 }, rotation: { x: 0, y: 0, z: -0.15 }, castShadow: true }),
      // Sword planted in pedestal
      new Mesh3D({ geometry: new CubeGeometry({ width: 0.12, height: 1.4, depth: 0.05 }), material: bladeMat, position: { x: 0, y: 1.3, z: 0 } }),
      new Mesh3D({ geometry: new CubeGeometry({ width: 0.55, height: 0.12, depth: 0.14 }), material: goldMat, position: { x: 0, y: 1.95, z: 0 } }),
      new Mesh3D({ geometry: new CylinderGeometry({ radiusTop: 0.06, radiusBottom: 0.06, height: 0.36, radialSegments: 8 }), material: goldMat, position: { x: 0, y: 2.15, z: 0 } }),
    );

    // Greybox slabs read as flat grey boards in F1 (lead M4 item 6): hidden until wave 3 builds the sword ruin.
    swordRuin.visible = false;
  }

  void campSmoke;

  // D) F4 threshold curbs (wave 4 M2): two low mossy ruin blocks that frame the F4 portal view (sites: F4_CURBS)
  buildThresholdCurbs(root, landmarkMaterials);

  // C) Cliff wind sock (wave 3 M2), on the grass inland of nature's lip caps, read in F2
  const windSock = buildWindSock(root, landmarkMaterials);
  // E) Wayfinder signpost (wave 5 M2) on the west verge of the path: Cliff / Mill / Camp
  buildSignpost(root, landmarkMaterials);

  return {
    portalArchAnchor: { x: PORTAL_POS.x, y: portalY, z: PORTAL_POS.z },
    update(time: number, dt: number) {
      windmill?.update();
      windSock.update();
      portalArch?.update(time, dt);
    },
  };
}
