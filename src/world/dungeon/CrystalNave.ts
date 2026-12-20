import {
  ConeGeometry,
  Container3D,
  CylinderGeometry,
  FlatMaterial,
  type Geometry3D,
  Material3D,
  Mesh3D,
  PlaneGeometry,
  PointLight,
} from '@pixi/3d';
import { ConeShape, ParticleSystem3D, type ToonMaterial } from '@pixi/3d/extras';
import { createSmoothBoxGeometry } from '../../geometry/ProceduralGeometries';
import { createMagicCircleTexture, createSoftDotTexture } from '../../geometry/ProceduralTextures';
import { buildNaveBay, naveBayModelsReady, type NaveBay } from './NaveBay';

/** Shared dungeon resources the nave uses (created once in DungeonWorld). */
export interface CrystalNaveDeps {
  vestCeilMat: FlatMaterial;
  naveFloorMat: ToonMaterial;
  naveWallMat: ToonMaterial;
  naveRibMat: ToonMaterial;
  crystalGeo: Geometry3D;
  cyanEmissiveMat: Material3D;
  magentaEmissiveMat: Material3D;
  naveY: number;
  /** Rune-pulse materials (DungeonWorld.naveMaterials); the new bay registers its floor/glow here. */
  pulseMaterials?: ToonMaterial[];
  /** Stair corridor materials on the vestibule light rig (seen through the portal's right doorway: no sun). */
  stairStepMat?: ToonMaterial;
  stairWallMat?: ToonMaterial;
}

export interface CrystalNave {
  nave: Container3D;
  update(time: number, dt: number): void;
}

/**
 * Descending ramp stairs from the vestibule bend + Room 2: the Grand Crystal Nave
 * (walls, vaulted ribs, pulsing crystals, swinging chains, rotating magic circle, light shafts,
 * point lights, floating dust motes).
 */
export function buildCrystalNave(root: Container3D, deps: CrystalNaveDeps): CrystalNave {
  const {
    vestCeilMat,
    naveFloorMat,
    naveWallMat,
    naveRibMat,
    crystalGeo,
    cyanEmissiveMat,
    magentaEmissiveMat,
    naveY,
  } = deps;
  const magicCircleTex = createMagicCircleTexture();
  const softDot = createSoftDotTexture();

  // --- Descending Curved Ramp Stairs from x = 5..15, y = 0..-4.5 ---
  // Ramp steps (visual steps, smooth ramp collider underneath)
  const stepGeo = createSmoothBoxGeometry(1.1, 0.45, 6.2);
  for (let s = 0; s < 10; s++) {
    const sx = 4.8 + s * 1.05;
    const sy = -s * 0.45 - 0.2;
    root.addChild(
      new Mesh3D({
        geometry: stepGeo,
        material: deps.stairStepMat ?? naveRibMat,
        position: { x: sx, y: sy, z: -8.5 },
      }),
    );
  }
  // Stairway enclosure walls & ceiling
  root.addChild(
    new Mesh3D({ geometry: new PlaneGeometry({ width: 12, height: 10 }), material: deps.stairWallMat ?? naveWallMat, position: { x: 9.5, y: 0.5, z: -12 }, rotation: { x: 0, y: 0, z: 0 } }),
    new Mesh3D({ geometry: new PlaneGeometry({ width: 12, height: 10 }), material: deps.stairWallMat ?? naveWallMat, position: { x: 9.5, y: 0.5, z: -5 }, rotation: { x: 0, y: Math.PI, z: 0 } }),
    new Mesh3D({ geometry: new PlaneGeometry({ width: 12, height: 8 }), material: vestCeilMat, position: { x: 9.5, y: 4.5, z: -8.5 }, rotation: { x: Math.PI / 2, y: 0, z: 0 } }),
  );

  // --- Room 2: The Grand Crystal Nave (centered at x = 16, y = -4.5, z = -26, spanning z = -10 to -42) ---
  const nave = new Container3D({ label: 'room2-crystal-nave', position: { x: 16, y: naveY, z: -26 }, parent: root });
  // Kit bay (Blender pieces) on the east wall between the ribs at z = 0 and z = -6.5. The greybox floor
  // and east wall are cut around it (no z-fighting); without the GLBs the old planes stay whole.
  const BAY = { wallX: 9, side: 1 as const, centerZ: -3.25, bayLength: 6.5 };
  const hasBay = naveBayModelsReady();
  const floorRot = { x: -Math.PI / 2, y: 0, z: 0 };
  if (hasBay) {
    nave.addChild(
      // floor minus the bay quarter (x 0..9, z -6.5..0)
      new Mesh3D({ geometry: new PlaneGeometry({ width: 18, height: 16 }), material: naveFloorMat, position: { x: 0, y: 0, z: 8 }, rotation: floorRot, receiveShadow: true }),
      new Mesh3D({ geometry: new PlaneGeometry({ width: 18, height: 9.5 }), material: naveFloorMat, position: { x: 0, y: 0, z: -11.25 }, rotation: floorRot, receiveShadow: true }),
      new Mesh3D({ geometry: new PlaneGeometry({ width: 9, height: 6.5 }), material: naveFloorMat, position: { x: -4.5, y: 0, z: -3.25 }, rotation: floorRot, receiveShadow: true }),
      // east wall minus the bay (z -6.5..0)
      new Mesh3D({ geometry: new PlaneGeometry({ width: 16, height: 12 }), material: naveWallMat, position: { x: 9, y: 6, z: 8 }, rotation: { x: 0, y: -Math.PI / 2, z: 0 } }),
      new Mesh3D({ geometry: new PlaneGeometry({ width: 9.5, height: 12 }), material: naveWallMat, position: { x: 9, y: 6, z: -11.25 }, rotation: { x: 0, y: -Math.PI / 2, z: 0 } }),
    );
  } else {
    nave.addChild(
      new Mesh3D({ geometry: new PlaneGeometry({ width: 18, height: 32 }), material: naveFloorMat, rotation: floorRot, receiveShadow: true }),
      new Mesh3D({ geometry: new PlaneGeometry({ width: 32, height: 12 }), material: naveWallMat, position: { x: 9, y: 6, z: 0 }, rotation: { x: 0, y: -Math.PI / 2, z: 0 } }),
    );
  }
  nave.addChild(
    // Ceiling
    new Mesh3D({ geometry: new PlaneGeometry({ width: 18, height: 32 }), material: vestCeilMat, position: { x: 0, y: 11.5, z: 0 }, rotation: { x: Math.PI / 2, y: 0, z: 0 } }),
    // Left wall (-9) — leave doorway gap at z = +17.5 local for stairs
    new Mesh3D({ geometry: new PlaneGeometry({ width: 25, height: 12 }), material: naveWallMat, position: { x: -9, y: 6, z: -3.5 }, rotation: { x: 0, y: Math.PI / 2, z: 0 } }),
    // South wall (+16)
    new Mesh3D({ geometry: new PlaneGeometry({ width: 18, height: 12 }), material: naveWallMat, position: { x: 0, y: 6, z: 16 }, rotation: { x: 0, y: Math.PI, z: 0 } }),
    // North wall (-16) framing arch to Room 3
    new Mesh3D({ geometry: new PlaneGeometry({ width: 6, height: 12 }), material: naveWallMat, position: { x: -6, y: 6, z: -16 } }),
    new Mesh3D({ geometry: new PlaneGeometry({ width: 6, height: 12 }), material: naveWallMat, position: { x: 6, y: 6, z: -16 } }),
    new Mesh3D({ geometry: new PlaneGeometry({ width: 6, height: 5 }), material: naveWallMat, position: { x: 0, y: 9.5, z: -16 } }),
  );
  const bay: NaveBay | null = hasBay ? buildNaveBay(nave, { pulseMaterials: deps.pulseMaterials ?? [] }, BAY) : null;
  /** True where the kit bay replaces a greybox rib column / crystal (east side, z = 0 and -6.5). */
  const replacedByBay = (x: number, z: number) => hasBay && x > 0 && (Math.abs(z) < 0.01 || Math.abs(z + 6.5) < 0.01);

  // Vaulted stone arch ribs & glowing crystal clusters along the nave
  const ribColGeo = createSmoothBoxGeometry(1.2, 11.5, 1.2);
  const ribBeamGeo = createSmoothBoxGeometry(18, 1.2, 1.2);
  const chainGeo = new CylinderGeometry({ radiusTop: 0.06, radiusBottom: 0.06, height: 4.5, radialSegments: 6 });
  const chains: Mesh3D[] = [];
  const pulsingCrystals: Mesh3D[] = [];

  for (let i = -2; i <= 2; i++) {
    const rz = i * 6.5;
    nave.addChild(
      new Mesh3D({ geometry: ribColGeo, material: naveRibMat, position: { x: -8.3, y: 5.75, z: rz } }),
      new Mesh3D({ geometry: ribBeamGeo, material: naveRibMat, position: { x: 0, y: 11.1, z: rz } }),
    );
    if (!replacedByBay(8.3, rz)) {
      nave.addChild(new Mesh3D({ geometry: ribColGeo, material: naveRibMat, position: { x: 8.3, y: 5.75, z: rz } }));
    }
    if (i !== 0) {
      const cL = new Mesh3D({
        geometry: crystalGeo,
        material: i % 2 === 0 ? cyanEmissiveMat : magentaEmissiveMat,
        position: { x: -7.4, y: 0, z: rz },
        scale: { x: 1.35, y: 1.5, z: 1.35 },
      });
      const cR = new Mesh3D({
        geometry: crystalGeo,
        material: i % 2 === 0 ? magentaEmissiveMat : cyanEmissiveMat,
        position: { x: 7.4, y: 0, z: rz },
        scale: { x: 1.35, y: 1.5, z: 1.35 },
        rotation: { x: 0, y: 1.8, z: 0 },
      });
      nave.addChild(cL);
      pulsingCrystals.push(cL);
      if (!replacedByBay(7.4, rz)) {
        nave.addChild(cR);
        pulsingCrystals.push(cR);
      }

      const ch = new Mesh3D({
        geometry: chainGeo,
        material: naveRibMat,
        position: { x: (i % 2 === 0 ? -4.5 : 4.5), y: 9.2, z: rz },
      });
      nave.addChild(ch);
      chains.push(ch);
    }
  }

  // Rotating emissive floor magic circle in the center of Crystal Nave
  const magicCircle = new Mesh3D({
    geometry: new PlaneGeometry({ width: 9.5, height: 9.5 }),
    material: new Material3D({
      baseColorTexture: magicCircleTex,
      alphaMode: 'blend',
      emissive: { color: 0x44f0ff, strength: 2.6 },
    }),
    // above the kit flagstones (top ~0.07) where the bay floor overlaps the circle
    position: { x: 0, y: hasBay ? 0.095 : 0.03, z: 0 },
    rotation: { x: -Math.PI / 2, y: 0, z: 0 },
  });
  nave.addChild(magicCircle);

  // Diagonal anime light shafts in Crystal Nave
  const shaftGeo = new ConeGeometry({ radius: 2.6, height: 12, radialSegments: 12, openEnded: true });
  const shaftMat = new FlatMaterial({
    baseColor: 0x5beaff,
    alphaMode: 'blend',
    alpha: 0.055,
    doubleSided: true,
    fog: false,
  });
  nave.addChild(new Mesh3D({ geometry: shaftGeo, material: shaftMat, position: { x: -2, y: 5.5, z: -2 }, rotation: { x: 0, y: 0, z: -0.25 } }));
  if (!hasBay) {
    // the kit bay brings its own beam through the lancet; this cone stood between the F5 camera and the bay
    nave.addChild(new Mesh3D({ geometry: shaftGeo, material: shaftMat, position: { x: 2, y: 5.5, z: 3 }, rotation: { x: 0, y: 0, z: 0.22 } }));
  }

  // Bounded-range PointLights for Crystal Nave
  nave.addChild(
    // wave 6 retint (legacy file, not built by DungeonWorld): cyan -> magicAmethyst, magenta -> magicTourmaline
    new PointLight({ color: 0xb86bff, intensity: 48, range: 18, position: { x: 0, y: 4.5, z: 0 } }),
    new PointLight({ color: 0xff6fa8, intensity: 36, range: 16, position: { x: -5, y: 3.5, z: -8 } }),
    new PointLight({ color: 0xff9a3c, intensity: 32, range: 15, position: { x: 5, y: 3.5, z: 8 } }),
  );

  // Floating luminous dust motes in the dungeon
  new ParticleSystem3D({
    texture: softDot,
    blendMode: 'add',
    capacity: 110,
    emitRate: 16,
    shape: new ConeShape({ angle: 90, radius: 12 }),
    life: [4, 7],
    speed: [0.1, 0.3],
    size: [0.08, 0.15],
    sizeEnd: 0.03,
    alpha: 0.6,
    alphaEnd: 0,
    color: 0x66f0ff,
    colorEnd: 0xff88f0,
    position: { x: 16, y: naveY + 2, z: -32 },
    parent: root,
  });

  return {
    nave,
    update(time: number, dt: number) {
      magicCircle.rotation.z += dt * 0.28;
      bay?.update(time, dt);

      for (let i = 0; i < chains.length; i++) {
        chains[i].rotation.z = Math.sin(time * 1.4 + i) * 0.06;
      }
    },
  };
}
