import {
  Container3D,
  CylinderGeometry,
  FlatMaterial,
  type Geometry3D,
  Material3D,
  Mesh3D,
  PlaneGeometry,
} from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { Matrix, type Texture } from 'pixi.js';

/** Shared dungeon resources the vestibule uses (created once in DungeonWorld). */
export interface VestibuleDeps {
  runeStoneTex: Texture;
  vestCeilMat: FlatMaterial;
  crystalGeo: Geometry3D;
  cyanEmissiveMat: Material3D;
  /**
   * Rune-pulse registry (DungeonWorld's `naveMaterials`). Push every vestibule ToonMaterial that should
   * light up when the floor rune pulse passes (portal arrival fires one at the vestibule entrance).
   * Easiest: `makeToon('dungeonStone', { zone: 'dungeon', ..., collect: deps.pulseMaterials })`.
   */
  pulseMaterials: ToonMaterial[];
}

export interface Vestibule {
  vestibule: Container3D;
  update(time: number, dt: number): void;
}

/**
 * Room 1: Portal Vestibule (Baked FlatMaterial, fog: false -> immune to meadow sun/fog inside PortalPass!).
 * Floor/ceiling/walls, warm sun spill, hero cyan crystal at the bend, twin braziers.
 */
export function buildVestibule(root: Container3D, deps: VestibuleDeps): Vestibule {
  const { runeStoneTex, vestCeilMat, crystalGeo, cyanEmissiveMat } = deps;

  const vestFloorMat = new FlatMaterial({
    baseColor: 0x3b4f9c,
    baseColorTexture: runeStoneTex,
    uvTransform: new Matrix().scale(3, 4),
    fog: false,
  });
  const vestWallMat = new FlatMaterial({
    baseColor: 0x2b3b7d,
    baseColorTexture: runeStoneTex,
    uvTransform: new Matrix().scale(2, 2),
    fog: false,
  });
  const warmSunSpillMat = new FlatMaterial({
    baseColor: 0xffe49c,
    alphaMode: 'blend',
    alpha: 0.24,
    fog: false,
  });

  const vestibule = new Container3D({ label: 'room1-vestibule', parent: root });
  // Vestibule extends from z = 0 (exit portal) to z = -11, then turns 90 deg right (+X) toward x = +12
  vestibule.addChild(
    // Floor (-3..3 x, 0..-12 z)
    new Mesh3D({
      geometry: new PlaneGeometry({ width: 18, height: 14 }),
      material: vestFloorMat,
      position: { x: 4, y: 0, z: -6 },
      rotation: { x: -Math.PI / 2, y: 0, z: 0 },
    }),
    // Ceiling
    new Mesh3D({
      geometry: new PlaneGeometry({ width: 18, height: 14 }),
      material: vestCeilMat,
      position: { x: 4, y: 5.2, z: -6 },
      rotation: { x: Math.PI / 2, y: 0, z: 0 },
    }),
    // Back wall behind exit portal (z = +0.5)
    new Mesh3D({
      geometry: new PlaneGeometry({ width: 8, height: 6 }),
      material: vestWallMat,
      position: { x: 0, y: 2.6, z: 0.5 },
      rotation: { x: 0, y: Math.PI, z: 0 },
    }),
    // Left wall (x = -3)
    new Mesh3D({
      geometry: new PlaneGeometry({ width: 14, height: 6 }),
      material: vestWallMat,
      position: { x: -3, y: 2.6, z: -6 },
      rotation: { x: 0, y: Math.PI / 2, z: 0 },
    }),
    // Far wall at z = -12
    new Mesh3D({
      geometry: new PlaneGeometry({ width: 18, height: 6 }),
      material: vestWallMat,
      position: { x: 4, y: 2.6, z: -12 },
    }),
    // Right wall segment before bend (x = +3, z = 0..-5)
    new Mesh3D({
      geometry: new PlaneGeometry({ width: 5.5, height: 6 }),
      material: vestWallMat,
      position: { x: 3, y: 2.6, z: -2.2 },
      rotation: { x: 0, y: -Math.PI / 2, z: 0 },
    }),
    // Warm golden sunlight spill right inside the portal threshold (color script bridge)
    new Mesh3D({
      geometry: new PlaneGeometry({ width: 3.4, height: 4.5 }),
      material: warmSunSpillMat,
      position: { x: 0, y: 0.02, z: -2.3 },
      rotation: { x: -Math.PI / 2, y: 0, z: 0 },
    }),
  );

  const lanternMat = new Material3D({
    baseColor: 0xffb347,
    emissive: { color: 0xff9d2e, strength: 2.5 },
    fog: false,
  });

  // Hero cyan crystal cluster visible right through the portal at the bend!
  const vestCrystal = new Mesh3D({
    geometry: crystalGeo,
    material: cyanEmissiveMat,
    position: { x: -1.8, y: 0, z: -10.5 },
    scale: { x: 1.15, y: 1.15, z: 1.15 },
  });
  vestibule.addChild(
    vestCrystal,
    // Twin warm glowing braziers framing the vestibule
    new Mesh3D({ geometry: new CylinderGeometry({ radiusTop: 0.22, radiusBottom: 0.14, height: 0.4, radialSegments: 8 }), material: lanternMat, position: { x: -2.4, y: 2.3, z: -4.5 } }),
    new Mesh3D({ geometry: new CylinderGeometry({ radiusTop: 0.22, radiusBottom: 0.14, height: 0.4, radialSegments: 8 }), material: lanternMat, position: { x: 2.4, y: 2.3, z: -4.5 } }),
  );

  return {
    vestibule,
    update(time: number) {
      vestCrystal.rotation.y = Math.sin(time * 0.4) * 0.05;
    },
  };
}
