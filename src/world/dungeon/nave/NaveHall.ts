import { Container3D, Mesh3D, PlaneGeometry, PointLight } from '@pixi/3d';
import { type ToonMaterial } from '@pixi/3d/extras';
import { CAMERA_BUS } from '../../../director/cameraBus';
import { MeshBuilder, arch, bevelBox, jitterPartColors, lathe, stadiumPath, sweep, type Vec3 } from '../../../geometry/kit/index.ts';
import { registerLookTicker } from '../../../look/lookClock';
import { PALETTE } from '../../../look/palette';
import { makeCrystalMaterial, makePoolMaterial } from '../dungeonFx';
import { bannerSwayBit, buildBanners } from './banners';
import { naveFloorShadeBit } from './naveFloorShade';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { dngAbyssRefl, dngStone } from '../../../look/pbr/dngStone';
import { REFL10 } from '../../../look/refl/refl10Flag';
import { makeSwing } from '../../../look/refl/reflSwing';
import { dngNaveBayBacking } from '../../../look/pbr/dngFills';
import { dngCircuitGlowBit } from '../../../look/pbr/dngCircuits';
import { dngMetalVlBits, setDngMetalVl } from '../../../look/pbr/dngMetalVl';
import { buildThreshold } from '../sanctum/threshold';
import { buildFloorRose, buildNaveConduits, conduitCoreMaterial, naveBayCoreMaterial, naveTrunkCoreMaterial, registerGoldConduits } from '../goldConduits';
import { buildMagicCircle, circleSpinBit } from './magicCircle';
import { ABYSS, abyssLatticeLayout, buildAbyss } from './abyss';
import { ABYSS_POST_BITS, ABYSS_RIM_POST_BITS, ABYSS_TUNING, setupAbyss, setupAbyssRim } from '../../../look/magic';
import { buildMistLayers, makeMistMaterial } from './mist';
import { buildRoseWindow } from './roseWindow';
import { naveBayModelsReady } from '../NaveBay';
import { buildBracket, buildLantern } from '../vestibule/vestibuleKit';
import { enableZPrepass } from '../../../engine/depthPrepass';
import { VestibuleLightRig, makeVestibuleToon, type VestLight } from '../vestibule/vestibuleLight';
import { DLIGHT13 } from '../dlight/dlightFlag';
import { BAY_CENTERS, BAY_LENGTH, BAY_WALL_X, brazierLightPositions, buildNaveBays } from './naveBays';
import {
  NAVE,
  NAVE_STONE,
  clipPointed,
  flagstones,
  masonry,
  naveVaultY,
  pointedBarrel,
  pointedTopAt,
  stairGallery,
  stepTopAtX,
  transverseRib,
} from './naveKit';

/** Nave container origin, dungeon-local (the bay kit works in nave-local coordinates). */
export const NAVE_CENTER = { x: 16, y: NAVE.floorY, z: -26 };

const LANTERN = 0xffb24a;
const FIRE = 0xff9a3c;

/** Two great lanterns hanging from the rib crowns on link chains (dungeon-local hook points). */
const HANG = { x: 16, zs: [-19.5, -32.5], hookY: 4.6, scale: 2.2, chainTop: 16.6 };
/** refl-10 5C (Neon r4, refl10=1 only): the two great lanterns' calm swing (roll/pitch deg, periods s, phase, draft envelope) */
const NAVE_SWING = [
  { roll: 2.0, pitch: 0.85, rollT: 6.8, pitchT: 9.3, phase: 0.4, env: [0.75, 0.25, 0.27, 1.1] as [number, number, number, number] },
  { roll: 1.8, pitch: 0.8, rollT: 7.4, pitchT: 10.1, phase: 2.6, env: [0.75, 0.25, 0.23, 3.4] as [number, number, number, number] },
];

/** Wall lanterns over the stairs on the north wall (dungeon-local bracket bases, the wall face is z -5.4). */
const STAIR_LANTERN_X = [8.2, 12.4];
const stairLanternBase = (x: number): Vec3 => [x, stepTopAtX(x) + 2.9, NAVE.zNorth];
/** Rig light of a stair lantern (glass centre). The first one is also on the hall rig (seam at the doorway). */
export const NAVE_STAIR_LANTERNS: VestLight[] = STAIR_LANTERN_X.map((x) => {
  const [bx, by, bz] = stairLanternBase(x);
  return { x: bx, y: by - 0.5, z: bz - 0.5, range: 5.5, color: LANTERN, intensity: 3.0 };
});

/**
 * dng-9 (wave 9 task 2, lead 13:19; SLICE.on, `dngLantern=0` off): a warm wall lantern on the stair tunnel's SOUTH wall
 * (the masonry plane z -11.45, facing the tunnel). The trailer turns past that wall for ~2 s (classic 18.6-20.3 s, firefly
 * 24.8-27.2 s) and it read as a cold flat blue wall: the two stair lanterns hang on the north wall (range 5.5) and the
 * doorway spill is cyan. Neon j4: amber 0xffaa44, range 7.5. The bracket base stays under the tunnel springline (2.0).
 * Rig slot 16 (vestibuleLight.ts LIGHTS = 17 with the slice on); iron + glass go into the existing nave meshes (0 draws).
 * Sweep (shots/dng9/t2s, 13:3x): intensity 3.0 lit the whole wall a flat mauve-grey; the hue barely matters on this stone
 * (the light bit half-desaturates lit albedo). 1.8 in the stair lanterns' own colour keeps a warm pool around the lantern
 * that falls off to the cool blue at the tunnel mouth, and matches the two lanterns on the opposite wall.
 */
const TUNNEL_LANTERN = {
  on: SLICE.on && !(typeof location !== 'undefined' && new URLSearchParams(location.search).get('dngLantern') === '0'),
  x: 6.0,
  y: 1.75,
  z: NAVE.stair.zS + NAVE.stair.parapet,
  range: 7.5,
  color: LANTERN,
  intensity: 1.8,
};

/** `dngTeeth=0` (URL): the shipped jade abyss spire tips (dng-9 A/B, wave 9 task 4). */
const DNG_TEETH = !(typeof location !== 'undefined' && new URLSearchParams(location.search).get('dngTeeth') === '0');

export interface NaveHallDeps {
  /** Rune-pulse registry (DungeonWorld.naveMaterials). */
  pulseMaterials: ToonMaterial[];
  /** DUNGEON_ORIGIN (the rig works in world space). */
  origin: { x: number; y: number; z: number };
  /** The vestibule's doorway light (dungeon-local), repeated here so both rigs agree at the doorway. */
  doorLight: VestLight;
}

export interface NaveHall {
  nave: Container3D;
  shellRoot: Container3D;
  rig: VestibuleLightRig;
  update(time: number, dt: number): void;
  /** Wave 6 (5A) A/B: true = the abyss lattice (default), false = the old cyan circle + aura + cyan circle lights. */
  setAbyss(on: boolean): void;
}

/** Wave 6 (5A): the circle's rig light (index 8) and scene light, old cyan vs the abyss amethyst (brief section 2). */
const CIRCLE_LIGHT = { cyan: 0x44f0ff, abyss: PALETTE.magicAmethyst };
/** Rig light index of the circle light (the flicker selects by index: keep it at 8). */
const CIRCLE_RIG_LIGHT = 8;
/** Circle light height (dungeon-local y): 0.7 m over the floor (magic-6's measure, shots/magic/5a-08: at 0.5 m the curb
 * inner faces took a lavender wash while the rim floor got grazing light). The old circle used y -3.6 (0.9 m). */
const CIRCLE_LIGHT_Y = -3.8;
/** Abyss circle rig light: range and intensity (old circle: 9 / 2.2; agreed with magic-6, 2026-12-04). */
const CIRCLE_RIG = { range: 9, intensity: 3.6 };

/**
 * Room 2, the Crystal Nave, as a finished room (owner: architecture):
 *  - shell: ashlar end walls and wall stretches, a smooth pointed barrel vault with thick transverse ribs on
 *    corbels and vaulting shafts, flagstones where the bays do not reach;
 *  - junction: a vaulted tunnel from the vestibule doorway (closes the sky gap the trailer saw at t 19-20 s),
 *    a grand arch into the nave's west wall, the stair gallery along the north wall with a parapet;
 *  - the bay kit on both walls (naveBays.ts);
 *  - a 16-light rig (vestibule light bit) on every lit surface: nothing here takes the meadow sun.
 * Coordinates are dungeon-local unless noted.
 */
export function buildNaveHall(root: Container3D, deps: NaveHallDeps): NaveHall {
  const shellRoot = new Container3D({ label: 'room2-nave-shell', parent: root });
  const nave = new Container3D({ label: 'room2-crystal-nave', position: { ...NAVE_CENTER }, parent: root });

  // --- Light rig (16): 8 braziers, magic circle, doorway spill, 2 stair lanterns, sanctum spill, 2 crystal accents, vault fill
  const braziers = brazierLightPositions().map((p) => ({ x: p.x + NAVE_CENTER.x, y: p.y + NAVE_CENTER.y, z: p.z + NAVE_CENTER.z }));
  // refl-10 5C: the hanging lanterns' lights by reference (the swing moves them under refl10=1; same values as before)
  const hangLights = HANG.zs.map((z) => ({ x: HANG.x, y: HANG.hookY - 0.45 * HANG.scale, z, range: 10, color: LANTERN, intensity: 3.6 }));
  const lights: VestLight[] = [
    ...braziers.map((p) => ({ ...p, range: 9, color: FIRE, intensity: 4.5 })),
    // wave 6 (5A, agreed with magic-6): low over the glass (0.42 m), light rising out of the pit onto the rim floor
    { x: 16, y: CIRCLE_LIGHT_Y, z: -26, range: CIRCLE_RIG.range, color: CIRCLE_LIGHT.abyss, intensity: CIRCLE_RIG.intensity },
    deps.doorLight,
    ...NAVE_STAIR_LANTERNS,
    { x: 16, y: -2.0, z: -41.0, range: 8, color: PALETTE.emberGold, intensity: 2.0 },
    ...hangLights,
    { x: 16, y: 7.5, z: -24, range: 18, color: 0x8090ff, intensity: 0.9 },
  ];
  // dng-9 (wave 9 task 2): slot 16, the stair-tunnel wall lantern (glass centre: 0.5 m out of the wall, 0.5 m under the base)
  const TL = TUNNEL_LANTERN;
  if (TL.on) lights.push({ x: TL.x, y: TL.y - 0.5, z: TL.z + 0.5, range: TL.range, color: TL.color, intensity: TL.intensity });
  const fire = (i: number, t: number) => 1 + 0.09 * Math.sin(t * 11.3 + i * 2.1) * Math.sin(t * 6.7 + i) + 0.05 * Math.sin(t * 17.9 + i * 0.7);
  const rig = new VestibuleLightRig(lights, deps.origin, (i, t) =>
    i < 8 ? fire(i, t) : i === 8 ? 1 + 0.08 * Math.sin(t * 1.1) : i === 10 || i === 11 || i === 13 || i === 14 || i === 16 ? 1 + 0.06 * Math.sin(t * 7.3 + i * 1.7) * Math.sin(t * 3.1 + i) : 1,
  );
  // dlight-13 (`dlight13=1`): four middle braziers cast shadows via shadowRig.ts (lazy import when enabled).
  if (DLIGHT13.glow) {
    // Warmer braziers throw orange light pools across surrounding brickwork; middle four cast shadows with longer range.
    braziers.forEach((_, i) => {
      const hero = [1, 2, 5, 6].includes(i);
      rig.setLight(i, FIRE, 4.5 * (hero ? DLIGHT13.pool.hero : DLIGHT13.pool.other), undefined, hero ? DLIGHT13.pool.heroRange : 9.5);
    });
  }
  if (DLIGHT13.shadows) {
    void import('../dlight/shadowRig').then((sr) => {
      // aimed mostly DOWN (a little into the room): the cone holds the crystal clusters and the pier bases beside the
      // brazier, so their shadows run along the floor and up the wall next to it
      sr.installShadowSpots(
        rig,
        shellRoot,
        braziers,
        DLIGHT13.shHeroes,
        (i) => {
          const b = braziers[i];
          return { x: b.x + Math.sign(NAVE_CENTER.x - b.x) * DLIGHT13.shAim, y: NAVE_CENTER.y, z: b.z };
        },
        { cone: DLIGHT13.shCone },
      );
      sr.enableBatchShadows(nave, 'nave-bay-geode', 16);
      // the 10 piers (slots 16..25 of the bay stone batch, 29k tris each) cast; the bay walls and floors (69k + 20k) do not
      sr.enableBatchShadows(nave, 'nave-bay-stone', [16, 17, 18, 19, 20, 21, 22, 23, 24, 25]);
      // the rig meshes were built shadow-less: receive (else calculateShadow is the no-shadow 1); iron and rubble cast.
      // Not the shell or the bay stone batch (1 M tris): ~0.9 ms in four spot maps for no visible change.
      const n = sr.enableRigShadowReceivers([shellRoot, nave], rig, ['nave-iron', 'nave-rubble']);
      (globalThis as { __dlight13Recv?: unknown }).__dlight13Recv = n;
    });
  }

  // --- Materials (all on the rig) ---
  // the nave stone. Wave 6 (5A): the abyss lattice stone is the same material plus magic-6's preset-3 rim lines LAST
  // (ABYSS_RIM_POST_BITS has its own data, so it needs its own instance; the same label keeps the masonry brush).
  const brz0 = brazierLightPositions()[0];
  // wave 7 r2 (dng-7, R6): `?slice=1` only, the triplanar stone relief on the toon stone (look/pbr/dngStone.ts)
  const dng = SLICE.on ? dngStone('nave') : null;
  const makeNaveStone = (extraPostBits: typeof ABYSS_RIM_POST_BITS = []) => {
    const m = makeVestibuleToon('dungeonStone', { lit: 1, glow: 0, fill: 1.15, rim: 0.35 }, { label: 'nave-stone', collect: deps.pulseMaterials, extraBits: dng?.extraBits, postBits: [...(dng?.postBits ?? []), dng ? dng.floorShade(naveFloorShadeBit) : naveFloorShadeBit, ...extraPostBits] });
    dng?.bind(m);
    // floor value shaping (M4): darker toward the walls and the north (camera) end, grime + worn walking line
    m.data.nfOrigin = [deps.origin.x, deps.origin.y, deps.origin.z, NAVE.floorY + NAVE.floorTop];
    // pools where the west lancet shafts land (naveBays.ts: beam foot = bay frame P(4.9, 0, -1.4))
    m.data.nfBox = [NAVE.x0, NAVE.x1, NAVE.cx, NAVE_CENTER.x - BAY_WALL_X + 4.9];
    m.data.nfPool = [1.75, 1.25, 4.0, 0];
    m.data.nfPoolZ = BAY_CENTERS.map((cz) => NAVE_CENTER.z + cz - 1.4);
    // wet stone (wave 3 M2): the 8 braziers (naveBays brazierLightPositions) mirror in the wet patches
    m.data.nfWet = [Math.abs(brz0.x), brz0.y - NAVE.floorTop, 1, 1.9];
    m.data.nfBrzZ = BAY_CENTERS.map((cz) => NAVE_CENTER.z + cz);
    // wave 4 M2: the bay crystals (naveBays: |x| = BAY_WALL_X - ~0.8, glow ~0.7 m up) mirror as cyan glints, pulsed
    // like the crystal glint (naveBays dCrystal[2] = 0.5 + 0.5 sin(1.3 t))
    m.data.nfCry = [BAY_WALL_X - 0.78, 0.7, 1.6, 0.5];
    // wave 6 (5A): the abyss lattice stays dry (curb outer radius 4.95). setAbyss(false) clears w on stoneMat; the
    // abyss stone mesh hides with the abyss, so its own w stays 1.
    m.data.nfAbyss = [NAVE_CENTER.x, NAVE_CENTER.z, ABYSS.curb.r1, 1];
    return m;
  };
  const stoneMat = makeNaveStone();
  const abyssStoneMat = makeNaveStone(ABYSS_RIM_POST_BITS);
  enableZPrepass(stoneMat);
  enableZPrepass(abyssStoneMat);
  registerLookTicker((time, dt) => {
    if (CAMERA_BUS.zone !== 'dungeon' && dt !== 0) return;
    const glint = 0.5 + 0.5 * Math.sin(time * 1.3);
    for (const m of [stoneMat, abyssStoneMat]) {
      (m.data.nfCry as Float32Array)[3] = glint;
      m.update();
    }
  });
  // dng-8 (wave 8 metals rollout, SLICE.on, `dngMetalRoll=0` off): rig metals take dngMetalVl's reflection + lamp highlight
  const ironMat = makeVestibuleToon('iron', { lit: 1, glow: 0, fill: 1.2, rim: 0.6 }, { label: 'nave-iron', outline: true, postBits: dngMetalVlBits() });
  setDngMetalVl(ironMat, 'iron');
  // dng-8 (wave 8, SLICE.on): the bay floor circuits' emission x 0.83 (recessed read; dngCircuits.ts)
  const glowMat = makeVestibuleToon('ember', { lit: 0.15, glow: 2.1, fill: 1, rim: 0 }, { label: 'nave-glow', collect: deps.pulseMaterials, extraBits: SLICE.on ? [dngCircuitGlowBit] : undefined });
  rig.add(stoneMat, abyssStoneMat, ironMat, glowMat);
  // electric crystals: stronger glow and rim, sparks racing up the facets
  const crystalMat = makeCrystalMaterial(1.05, 1.9, 'nave-crystals', 0.9);
  (crystalMat.data.dCrystal as Float32Array)[3] = 0; // no lit share: the sun cannot touch them
  crystalMat.update();

  const mesh = (b: MeshBuilder, material: Mesh3D['material'], label: string, parent = shellRoot) =>
    new Mesh3D({ geometry: b.toGeometry(), material, castShadow: false, receiveShadow: false, label, parent });

  // --- Shell ---
  const hasBays = naveBayModelsReady();
  mesh(buildShell(hasBays), stoneMat, 'nave-shell');
  // the grand sanctum threshold in the south gable (milestone 3)
  const threshold = buildThreshold();
  mesh(threshold.stone, stoneMat, 'nave-threshold');
  mesh(threshold.glow, glowMat, 'nave-threshold-runes');
  // wave 6 (6A): the sun-and-ruby floor rose in front of the threshold (slab on the nave stone, raised 32 mm over the
  // channel end), its ring conduit core (magic-6's shared liquid-gold conduit material). `__sunlitDungeon.sixA`, default OFF.
  const roseMetal = makeVestibuleToon('metalGold', { lit: 0.8, glow: 0.3, fill: 1.2, rim: 0.5 }, { label: 'threshold-floorrose-metal', outline: false, collect: deps.pulseMaterials, postBits: dngMetalVlBits() });
  setDngMetalVl(roseMetal, 'gold');
  rig.add(roseMetal);
  const floorRose = buildFloorRose();
  const floorRoseMeshes = [
    mesh(floorRose.slab, stoneMat, 'threshold-floorrose-slab'),
    mesh(floorRose.metal, roseMetal, 'threshold-floorrose-metal'),
    mesh(floorRose.ruby, roseMetal, 'threshold-floorrose-ruby'),
    mesh(floorRose.core, conduitCoreMaterial(deps.pulseMaterials), 'threshold-conduit-core'),
  ];
  // 6A phase 2: the trunk along the nave axis into the rose (magic-6's 0.24 m core instance) and the 8 bay branches
  // (the shared core); with sixA ON they replace the cyan rune channel (its own two meshes, below)
  const naveConduits = buildNaveConduits(NAVE_CENTER.z);
  floorRoseMeshes.push(
    mesh(naveConduits.metal, roseMetal, 'nave-conduit-metal'),
    mesh(naveConduits.trunk, naveTrunkCoreMaterial(deps.pulseMaterials), 'nave-conduit-core'),
    mesh(naveConduits.bays, naveBayCoreMaterial(deps.pulseMaterials), 'bay-conduit-core'),
  );
  registerGoldConduits((on) => {
    for (const m of floorRoseMeshes) m.visible = on;
  });
  // the rose window above the threshold (wave 5, architecture 5): stone on the nave stone, glass on its own glow
  // material (calm: not in the rune-pulse list, no light)
  const rose = buildRoseWindow();
  mesh(rose.stone, stoneMat, 'nave-rose-stone');
  const roseGlassMat = makeVestibuleToon('ember', { lit: 0, glow: 1.35, fill: 0, rim: 0 }, { label: 'nave-rose-glass' });
  rig.add(roseGlassMat);
  mesh(rose.glass, roseGlassMat, 'nave-rose-glass');

  // --- Stair lanterns (iron + glass) ---
  const iron = new MeshBuilder();
  const glass = new MeshBuilder();
  const lantern = buildLantern();
  for (const x of STAIR_LANTERN_X) {
    const [bx, by, bz] = stairLanternBase(x);
    const br = buildBracket(bx, by, bz, 0, -1, 0.5);
    iron.append(br.arm);
    iron.append(lantern.iron, { position: br.hook, scale: [0.9, 0.9, 0.9] });
    glass.append(lantern.glass, { position: br.hook, scale: [0.9, 0.9, 0.9] });
  }
  if (TL.on) {
    // dng-9 (wave 9 task 2): the south-wall tunnel lantern, the stair lanterns' bracket mirrored (facing +z)
    const br = buildBracket(TL.x, TL.y, TL.z, 0, 1, 0.5);
    iron.append(br.arm);
    iron.append(lantern.iron, { position: br.hook, scale: [0.9, 0.9, 0.9] });
    glass.append(lantern.glass, { position: br.hook, scale: [0.9, 0.9, 0.9] });
  }
  // great hanging lanterns on chains of real links from the rib crowns
  const link = sweep(stadiumPath(0.2, 0.08, 5), { closed: true, radius: 0.026, radialSegments: 5 });
  const pitch = 0.28;
  for (const [hi, z] of HANG.zs.entries()) {
    if (REFL10.on) {
      // refl-10 5C (refl10=1 only): the lantern + chain hang from a pivot at the chain top and swing (look/refl/reflSwing.ts)
      const top = HANG.chainTop;
      const sIron = new MeshBuilder();
      const sGlass = new MeshBuilder();
      sIron.append(lantern.iron, { position: [0, HANG.hookY - top, 0], scale: [HANG.scale, HANG.scale, HANG.scale] });
      sGlass.append(lantern.glass, { position: [0, HANG.hookY - top, 0], scale: [HANG.scale, HANG.scale, HANG.scale] });
      let sk = 0;
      for (let y = HANG.hookY + 0.16; y < top; y += pitch, sk++) {
        sIron.append(link.clone().setColor(PALETTE.iron), { position: [0, y - top, 0], rotation: [0, sk % 2 ? Math.PI / 2 : 0, 0] });
      }
      const sw = NAVE_SWING[hi];
      const pivot = makeSwing(shellRoot, { ...sw, pivot: [HANG.x, top, z], len: top - hangLights[hi].y, light: hangLights[hi], reflSlot: 8 + hi }, `nave-hang-swing-${hi}`);
      mesh(sIron, ironMat, `nave-hang-iron-${hi}`, pivot);
      mesh(sGlass, glowMat, `nave-hang-glass-${hi}`, pivot);
      continue;
    }
    iron.append(lantern.iron, { position: [HANG.x, HANG.hookY, z], scale: [HANG.scale, HANG.scale, HANG.scale] });
    glass.append(lantern.glass, { position: [HANG.x, HANG.hookY, z], scale: [HANG.scale, HANG.scale, HANG.scale] });
    let k = 0;
    for (let y = HANG.hookY + 0.16; y < HANG.chainTop; y += pitch, k++) {
      iron.append(link.clone().setColor(PALETTE.iron), { position: [HANG.x, y, z], rotation: [0, k % 2 ? Math.PI / 2 : 0, 0] });
    }
  }
  // tattered banners on the gables: flanking the sanctum arch, and over the landing
  const banners = buildBanners([
    { top: [9.7, 5.0, NAVE.zSouth], facing: 1, width: 1.7, length: 6.4, seed: 11, phase: 0.1 },
    { top: [22.3, 5.0, NAVE.zSouth], facing: 1, width: 1.7, length: 6.4, seed: 23, phase: 0.55 },
    { top: [19.2, 4.4, NAVE.zNorth], facing: -1, width: 1.5, length: 5.6, seed: 37, phase: 0.3 },
    { top: [23.0, 4.4, NAVE.zNorth], facing: -1, width: 1.5, length: 5.6, seed: 41, phase: 0.8 },
  ]);
  iron.append(banners.iron);
  const clothMat = makeVestibuleToon('cloth', { lit: 1, glow: 0, fill: 1.1, rim: 0.4 }, { label: 'nave-banners', extraBits: [bannerSwayBit], outline: false });
  rig.add(clothMat);
  mesh(banners.cloth, clothMat, 'nave-banners');
  // central rune channel along the nave axis (stair foot -> sanctum arch), interrupted by the magic circle;
  // it also covers the seam where the west and east bay floors meet (x 16)
  const chY = NAVE.floorY + NAVE.floorTop + 0.006;
  // 6A phase 2: the channel (iron slot + lips, cyan runes, end diamonds) in its own two meshes for the sixA A/B
  const chIron = new MeshBuilder();
  const chGlass = new MeshBuilder();
  // M5: the channel reads recessed: a wide dark slot between raised iron lips, the glow sits below the lip tops.
  // Wave 4 M2 (F5 "dashed road lane line"): the glow is an inscription, not a stripe. Each lit run (0.6-2.6 m) is a row
  // of runes from a small alphabet with dots between them, like the magic circle's ring. Dead stretches carry a thin,
  // dim crack. The glow fades down toward the F5 eye (z -14) and the stair end, so the near
  // floor stays quiet and the bright runes sit by the circle. Colours stay saturated cyan, below white.
  let chSeed = 19;
  const chRand = () => ((chSeed = (chSeed * 16807) % 2147483647) / 2147483647);
  const chDim = (z: number) => {
    const t = Math.max(0, Math.min(1, (-14.5 - z) / 6.5));
    // (wave 5 M2) past z -21 the fog ate the far stretch: it keeps brightening to x1.45 at z -34, so it reads to the circle
    const f = Math.max(0, Math.min(1, (-21 - z) / 13));
    return 0.32 + 0.68 * t * t * (3 - 2 * t) + 0.45 * f * f * (3 - 2 * f); // 0.32 at the F5 eye (z -14), 1 at z -21
  };
  /** (wave 5 M2) far strokes are a little wider (x1.35 at z -34), so the runes stay legible through the fog. */
  const chWide = (z: number) => 1 + 0.35 * Math.max(0, Math.min(1, (-21 - z) / 13));
  const chCol = (hex: number, k: number) => {
    const c = (sh: number) => Math.min(255, Math.round(((hex >> sh) & 255) * k));
    return (c(16) << 16) | (c(8) << 8) | c(0);
  };
  const chGlow = (w: number, d: number, col: number, x: number, z: number, yaw = 0) =>
    chGlass.append(bevelBox(w, 0.012, d, { bevel: 0 }).setColor(col), { position: [x, chY + 0.003, z], rotation: [0, yaw, 0] });
  // a small rune alphabet (strokes in a cell, x -0.5..0.5 across, t 0..1 along with t = 1 at the far, south end so the
  // runes stand upright from the north), echoing the magic circle's ring: runes with dots between them
  const RUNES: readonly (readonly number[])[][] = [
    [[0, 0, 0, 1], [0, 0.55, -0.45, 1], [0, 0.55, 0.45, 1]], // algiz
    [[-0.35, 0, -0.35, 1], [-0.35, 1, 0.35, 0.75], [0.35, 0.75, -0.35, 0.5], [-0.35, 0.5, 0.35, 0]], // raido
    [[-0.45, 0, 0.45, 1], [0.45, 0, -0.45, 1]], // gebo
    [[-0.4, 0, -0.4, 1], [0.4, 0, 0.4, 1], [-0.4, 0.62, 0.4, 0.38]], // hagalaz
    [[-0.4, 0, -0.4, 1], [0.4, 0, 0.4, 1], [-0.4, 1, 0.4, 0.55], [0.4, 1, -0.4, 0.55]], // mannaz
    [[-0.3, 0, -0.3, 1], [-0.3, 0.78, 0.3, 0.52], [0.3, 0.52, -0.3, 0.26]], // thurisaz
    [[-0.2, 0, -0.2, 1], [-0.2, 1, 0.38, 0.68]], // laguz
    [[0, 1, -0.4, 0.5], [-0.4, 0.5, 0, 0], [0, 0, 0.4, 0.5], [0.4, 0.5, 0, 1]], // ingwaz
    [[-0.4, 0, -0.4, 1], [-0.4, 1, 0.4, 0.72], [0.4, 0.72, 0.4, 0]], // uruz
    [[0, 0, 0, 1], [0, 1, -0.42, 0.7], [0, 1, 0.42, 0.7]], // tiwaz
  ];
  const RUNE_W = 0.15;
  const STROKE = 0.022;
  const rune = (zFar: number, len: number, col: number) => {
    const glyph = RUNES[Math.floor(chRand() * RUNES.length)];
    for (const [x0, t0, x1, t1] of glyph) {
      const ax = NAVE.cx + x0 * RUNE_W;
      const bx = NAVE.cx + x1 * RUNE_W;
      const az = zFar + (1 - t0) * len; // t = 1 -> zFar (more negative = south)
      const bz = zFar + (1 - t1) * len;
      const sw = STROKE * chWide(zFar);
      const l = Math.hypot(bx - ax, bz - az) + sw * 0.8;
      chGlow(sw, l, col, (ax + bx) / 2, (az + bz) / 2, Math.atan2(bx - ax, bz - az));
    }
  };
  const runes = (z0: number, z1: number) => {
    // z0 < z1; walk from the north end (z1) south, so a run starts with a rune at its north end
    let z = z1 - 0.04;
    while (z > z0 + 0.3) {
      const len = 0.2 + chRand() * 0.08;
      const col = chCol(chRand() < 0.5 ? 0x1d8fa8 : 0x27a6bd, chDim(z) * (0.8 + chRand() * 0.28));
      rune(z - len, len, col);
      z -= len + 0.07;
      if (z > z0 + 0.12 && chRand() < 0.7) {
        chGlow(0.04, 0.04, col, NAVE.cx, z - 0.02, Math.PI / 4); // the separator dot
        z -= 0.11;
      } else {
        z -= 0.04;
      }
    }
  };
  const crack = (z0: number, z1: number) => {
    let x = NAVE.cx + (chRand() - 0.5) * 0.05;
    let z = z0;
    const col = chCol(0x1d8fa8, chDim(z0) * 0.5);
    while (z < z1 - 0.05) {
      const dz = Math.min(0.12 + chRand() * 0.2, z1 - z);
      const nx = Math.max(NAVE.cx - 0.07, Math.min(NAVE.cx + 0.07, x + (chRand() - 0.5) * 0.09));
      const len = Math.hypot(nx - x, dz);
      chGlow(0.014, len, col, (x + nx) / 2, z + dz / 2, Math.atan2(nx - x, dz));
      x = nx;
      z += dz;
    }
  };
  const channel = (z0: number, z1: number) => {
    const lo = Math.min(z0, z1);
    const hi = Math.max(z0, z1);
    chIron.append(bevelBox(0.34, 0.012, hi - lo, { bevel: 0 }).setColor(0x0b0d22), { position: [NAVE.cx, chY - 0.003, (lo + hi) / 2] });
    for (const sx of [-1, 1]) {
      chIron.append(bevelBox(0.06, 0.03, hi - lo, { bevel: 0 }).setColor(0x23264a), { position: [NAVE.cx + sx * 0.17, chY + 0.006, (lo + hi) / 2] });
    }
    let z = lo;
    let lit = chRand() < 0.6;
    while (z < hi - 0.1) {
      const run = Math.min(lit ? 0.6 + chRand() * 2.0 : 0.3 + chRand() * 1.1, hi - z);
      if (lit) runes(z, z + run);
      else if (chRand() < 0.65 && run > 0.35) crack(z + 0.08, z + run - 0.08);
      z += run;
      lit = !lit;
    }
  };
  channel(NAVE.zNorth - 0.2, NAVE_CENTER.z + 4.75);
  channel(NAVE_CENTER.z - 4.75, NAVE.zSouth + 0.1);
  for (const z of [NAVE.zNorth - 0.35, NAVE.zSouth + 0.4]) {
    chGlass.append(bevelBox(0.34, 0.02, 0.34, { bevel: 0 }).setColor(0x27a6bd), { position: [NAVE.cx, chY + 0.006, z], rotation: [0, Math.PI / 4, 0] });
  }
  mesh(iron, ironMat, 'nave-iron');
  const channelMeshes = [mesh(chIron, ironMat, 'nave-channel-iron'), mesh(chGlass, glowMat, 'nave-channel-cyan')];
  registerGoldConduits((on) => {
    for (const m of channelMeshes) m.visible = !on;
  });
  // M5: a little rubble at the wall feet (the cool corners), on the stone (the floor shade darkens it too)
  const rubble = new MeshBuilder();
  let rbSeed = 11;
  const rbRand = () => ((rbSeed = (rbSeed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 22; i++) {
    const side = i % 2 ? 1 : -1;
    const x = side < 0 ? NAVE.x0 + 0.4 + rbRand() * 0.9 : NAVE.x1 - 0.4 - rbRand() * 0.9;
    const s = 0.12 + rbRand() * 0.22;
    rubble.append(bevelBox(s * 1.4, s * 0.8, s, { bevel: 0.03 }).setColor(rbRand() < 0.5 ? NAVE_STONE.deep : 0x4a4f8a), {
      position: [x, chY + s * 0.25, -15.5 - rbRand() * 23],
      rotation: [(rbRand() - 0.5) * 0.5, rbRand() * 3, (rbRand() - 0.5) * 0.5],
    });
  }
  mesh(rubble, stoneMat, 'nave-rubble');
  mesh(glass, glowMat, 'nave-lantern-glass');

  // --- Bays (kit) ---
  if (hasBays) buildNaveBays(nave, { stone: stoneMat, glow: glowMat, iron: ironMat, crystal: crystalMat }, deps.pulseMaterials);

  // --- Magic circle (wave 1-5): inlaid glowing rings, each turning at its own speed (look clock) + a soft under-glow.
  // Legacy magic circle retained hidden behind the abyss replacement for runtime A/B toggling (`__sunlitDungeon.abyss`). ---
  const circleMat = makeVestibuleToon('ember', { lit: 0, glow: 2.3, fill: 0, rim: 0 }, { label: 'nave-magic-circle', extraBits: [circleSpinBit], collect: deps.pulseMaterials });
  rig.add(circleMat);
  const oldCircle = new Mesh3D({ geometry: buildMagicCircle().toGeometry(), material: circleMat, position: { x: 0, y: NAVE.floorTop, z: 0 }, castShadow: false, label: 'nave-magic-circle', parent: nave });
  const aura = makePoolMaterial(0x35e5ff, 0.32, 'nave-circle-aura');
  const oldAura = new Mesh3D({ geometry: new PlaneGeometry({ width: 11.5, height: 11.5 }), material: aura, position: { x: 0, y: NAVE.floorTop + 0.05, z: 0 }, rotation: { x: -Math.PI / 2, y: 0, z: 0 }, castShadow: false, label: 'nave-circle-aura', parent: nave });

  // --- Wave 6 (5A): the sunken celestial abyss (abyss.ts): a flush stone-and-gold compass lattice over one glass
  // disc; the shaft and its layers are magic-6's core on the glass (seam: docs/board/magic.md "5A"). ---
  const abyss = buildAbyss();
  const abyssRoot = new Container3D({ label: 'nave-abyss', position: { x: 0, y: NAVE.floorTop, z: 0 }, parent: nave });
  // gold reads as gold under the amethyst circle light: half the lamp response, more of its own albedo (< bloom)
  // (+ magic-6's preset-3 rim lines LAST: ABYSS_RIM_POST_BITS, set up below with setupAbyssRim)
  const abyssGoldMat = makeVestibuleToon('metalGold', { lit: 0.35, glow: 0.92, fill: 1.2, rim: 0.5 }, { label: 'nave-abyss-gold', collect: deps.pulseMaterials, outline: false, postBits: [...dngMetalVlBits(), ...ABYSS_RIM_POST_BITS] });
  setDngMetalVl(abyssGoldMat, 'gold');
  // the glass: rig-lit base + magic-6's abyss bit last (it draws the shaft, the turning layers, the bar reveal and the
  // rune-pulse cascade into finalColor; its own look ticker and ink mask). Out of the outline pass.
  const abyssGlassMat = makeVestibuleToon('dungeonStone', { lit: 1, glow: 0, fill: 1, rim: 0 }, { label: 'nave-abyss-glass', collect: deps.pulseMaterials, outline: false, postBits: dngAbyssRefl(ABYSS_POST_BITS) });
  rig.add(abyssGoldMat, abyssGlassMat);
  const glassTop = deps.origin.y + NAVE_CENTER.y + NAVE.floorTop + ABYSS.glassY;
  const abyssCentre = [deps.origin.x + NAVE_CENTER.x, glassTop, deps.origin.z + NAVE_CENTER.z] as const;
  // dng-9 (wave 9 task 4, slice only, `dngTeeth=0` = the jade): the deepest abyss layer's spire tips (the "star teeth")
  // read harsh neon green (magicJade x 0.85, emission 2.6: peak g ~1.65). Gold, like the astrolabe and the lattice
  // (tanzanite blue sank into the navy core, violet merged with the amethyst rose; sweep shots/dng9/t4s): emberGold x
  // 0.85, emission 1.5 (peak r ~1.28, under the 1.3 white-burn). Set before setupAbyss writes the uniforms; nothing else
  // reads mgaJade / emisJade.
  if (SLICE.on && DNG_TEETH) {
    ABYSS_TUNING.colours.mgaJade = [PALETTE.emberGold, 0.85];
    ABYSS_TUNING.emisJade = 1.5;
  }
  setupAbyss(abyssGlassMat, { centre: abyssCentre, glassRadius: ABYSS.glassR, shaftRadius: ABYSS.shaftR, depth: ABYSS.depth, lattice: abyssLatticeLayout() });
  // preset-3 ink lines on the real stone and gold (the inlay layout default ABYSS_INLAYS_DEFAULT equals ABYSS today;
  // pass `inlays` if the inlays change). setupAbyssRim registers the ink mask itself.
  setupAbyssRim(abyssStoneMat, { centre: abyssCentre, kind: 'stone', lattice: abyssLatticeLayout(), curbOuter: ABYSS.curb.r1 });
  setupAbyssRim(abyssGoldMat, { centre: abyssCentre, kind: 'gold', lattice: abyssLatticeLayout(), curbOuter: ABYSS.curb.r1 });
  new Mesh3D({ geometry: abyss.glass.toGeometry(), material: abyssGlassMat, castShadow: false, receiveShadow: false, label: 'nave-abyss-glass', parent: abyssRoot });
  new Mesh3D({ geometry: abyss.stone.toGeometry(), material: abyssStoneMat, castShadow: false, receiveShadow: false, label: 'nave-abyss-stone', parent: abyssRoot });
  new Mesh3D({ geometry: abyss.gold.toGeometry(), material: abyssGoldMat, castShadow: false, receiveShadow: false, label: 'nave-abyss-gold', parent: abyssRoot });

  // --- Ground mist: three drifting additive layers over the floor ---
  // M5: cooler indigo, gathered at the side walls (it was a uniform veil that flattened the floor)
  const mistMat = makeMistMaterial(0x7484f4, 0.17, 0.3, 'nave-mist', { inkOut: true });
  (mistMat.data.nmP as Float32Array)[2] = deps.origin.x + NAVE.x0;
  (mistMat.data.nmP as Float32Array)[3] = deps.origin.x + NAVE.x1;
  new Mesh3D({ geometry: buildMistLayers(7.4, 24.6, NAVE.zSouth + 0.4, NAVE.zNorth - 0.5, [NAVE.floorY + 0.28, NAVE.floorY + 0.62, NAVE.floorY + 1.05]).toGeometry({ colors: false }), material: mistMat, castShadow: false, label: 'nave-mist', parent: shellRoot });

  circleMat.data.mcTime = [0, 0, 0, 0];
  clothMat.data.bnTime = [0, 0, 0, 0];
  registerLookTicker((time, dt) => {
    if (CAMERA_BUS.zone !== 'dungeon' && dt !== 0) return;
    (circleMat.data.mcTime as Float32Array)[0] = time;
    circleMat.update();
    (clothMat.data.bnTime as Float32Array)[0] = time;
    clothMat.update();
    (mistMat.data.nmP as Float32Array)[0] = time;
    mistMat.update();
    (crystalMat.data.dSpark as Float32Array)[0] = time;
    crystalMat.update();
  });

  // --- Wisps: the wave-3 particle wisps (blobs) are replaced by the curling strokes in ../dungeonAir.ts (wave 4,
  // built by DungeonWorld). `buildNaveWisps` stays in wisps.ts, unused. ---

  // --- Dust motes: the wave-3 nave-wide dust particles are replaced by the beam-lit motes in ./beamMotes.ts (wave 5,
  // built by naveBays.ts): dust shows only inside the lancet light. ---

  // --- Scene lights for characters and the chest (rig surfaces ignore them), matched to the rig ---
  const circleLight = new PointLight({ color: CIRCLE_LIGHT.abyss, intensity: 38, range: 14, position: { x: 16, y: CIRCLE_LIGHT_Y, z: -26 } });
  shellRoot.addChild(
    circleLight,
    new PointLight({ color: FIRE, intensity: 18, range: 10, position: { ...braziers[1] } }),
    new PointLight({ color: FIRE, intensity: 18, range: 10, position: { ...braziers[6] } }),
  );

  const setAbyss = (on: boolean) => {
    abyssRoot.visible = on;
    oldCircle.visible = !on;
    oldAura.visible = !on;
    // the old state restores the old circle light too (cyan, 0.9 m up, intensity 2.2; scene light 3 m up)
    const col = on ? CIRCLE_LIGHT.abyss : CIRCLE_LIGHT.cyan;
    rig.setLight(CIRCLE_RIG_LIGHT, col, on ? CIRCLE_RIG.intensity : 2.2, on ? CIRCLE_LIGHT_Y : -3.6, on ? CIRCLE_RIG.range : 9);
    circleLight.intensity = on ? 38 : 30;
    circleLight.color = col;
    circleLight.position.y = on ? CIRCLE_LIGHT_Y : -1.5;
    (stoneMat.data.nfAbyss as Float32Array)[3] = on ? 1 : 0;
    stoneMat.update();
  };
  setAbyss(true);

  return {
    nave,
    shellRoot,
    rig,
    update() {
      // everything animates on the look clock (registered tickers)
    },
    setAbyss,
  };
}

/** The stone shell, dungeon-local: walls, gables, vaults, ribs, shafts, floors, junction, stairs. */
function buildShell(hasBays: boolean): MeshBuilder {
  const out = new MeshBuilder();
  const T = NAVE.tunnel;
  const D = NAVE.hallDoor;
  const S = NAVE.southArch;
  const fy = NAVE.floorY;
  const wallTop = NAVE.wallTop + 0.15;
  const dress = NAVE_STONE.dress;

  // ground slab under the whole room: nothing below the floor or the wall feet can show the sky
  out.append(bevelBox(23, 0.3, 41, { bevel: 0 }).setColor(NAVE_STONE.deep), { position: [14.5, NAVE.floorY - 0.32, -24.5] });
  out.append(bevelBox(4.2, 0.3, 7, { bevel: 0 }).setColor(NAVE_STONE.deep), { position: [4.9, -1.9, -8.4] });
  // dng-9 (wave 9, SLICE.on, `dngBack=0` off): a dark slab behind the bay kit walls seals the joint see-through (look/pbr/dngFills.ts)
  if (SLICE.on && hasBays) dngNaveBayBacking(out);

  // --- North wall: tunnel side wall (x < 7) + the nave's north gable; blocks split at x 7 ---
  masonry(out, {
    axis: 'x', u0: 3.55, u1: NAVE.x1, plane: NAVE.zNorth, facing: -1, y0: fy, seed: 101,
    yTop: (x) => (x < NAVE.x0 ? T.spring : naveVaultY(x) + 0.15),
    clip: (ua, ub) => (ua < NAVE.x0 && ub > NAVE.x0 ? [[ua, NAVE.x0], [NAVE.x0, ub]] : [[ua, ub]]),
  });
  // --- Tunnel south wall (its nave end meets the parapet) ---
  masonry(out, { axis: 'x', u0: 3.55, u1: NAVE.x0, plane: NAVE.stair.zS + NAVE.stair.parapet, facing: 1, y0: -1.6, seed: 103, yTop: () => T.spring });
  // --- Tunnel west end wall (behind the vestibule's round doorway), with a ring on the tunnel side ---
  const doorRing = 0.36;
  masonry(out, {
    axis: 'z', u0: T.cz - T.span / 2, u1: T.cz + T.span / 2, plane: T.x0, facing: 1, y0: 0, seed: 105, depth: 0.36,
    yTop: (z) => Math.max(T.spring, pointedTopAt(z - T.cz, T.span, T.pointed, T.spring)) + 0.12,
    clip: clipPointed(D.cz, 2 * (D.r + doorRing + 0.04), 0.5, D.spring, 0),
    opening: (z) => (Math.abs(z - D.cz) <= D.r ? D.spring + Math.sqrt(D.r * D.r - (z - D.cz) * (z - D.cz)) : null),
  });
  const ring1 = arch({ span: D.r * 2, style: 'round', thickness: doorRing, depth: 0.36, stones: 13, gap: 0.03, bevel: 0.05, keystone: 0.15, arcSamples: 4 });
  ring1.setColor(dress);
  jitterPartColors(ring1, { value: 0.1, seed: 106 });
  out.append(ring1, { position: [T.x0 - 0.18, D.spring, D.cz], rotation: [0, Math.PI / 2, 0] });
  for (const s of [-1, 1]) {
    out.append(bevelBox(0.36, D.spring + 0.02, doorRing, { bevel: 0.04, segments: 1 }).setColor(PALETTE.dungeonStone), { position: [T.x0 - 0.18, D.spring / 2, D.cz + s * (D.r + doorRing / 2)] });
  }
  // threshold slab across the doorway
  out.append(bevelBox(0.95, 0.1, D.r * 2 + 0.2, { bevel: 0.03, segments: 1 }).setColor(dress), { position: [3.2, -0.04, D.cz] });

  // --- Nave west wall, north stretch: the junction arch (tunnel profile) with a voussoir ring and a jamb ---
  const jr = 0.55;
  const ringSpan = T.span + 2 * jr;
  const ringPointed = (T.span * T.pointed + jr) / ringSpan;
  masonry(out, {
    axis: 'z', u0: -13, u1: NAVE.zNorth, plane: NAVE.x0, facing: 1, y0: fy, seed: 107, yTop: () => wallTop,
    clip: clipPointed(T.cz, ringSpan, ringPointed, T.spring, 0.05),
    opening: (z) => (Math.abs(z - T.cz) <= T.span / 2 ? pointedTopAt(z - T.cz, T.span, T.pointed, T.spring) : null),
  });
  const ring2 = arch({ span: T.span, style: 'pointed', pointedness: T.pointed, thickness: jr, depth: 0.6, stones: 17, gap: 0.03, bevel: 0.05, arcSamples: 4 });
  ring2.setColor(dress);
  jitterPartColors(ring2, { value: 0.1, seed: 108 });
  out.append(ring2, { position: [NAVE.x0, T.spring, T.cz], rotation: [0, Math.PI / 2, 0] });
  {
    // south jamb below the springline (the north one is the north wall)
    let y = fy;
    let k = 0;
    while (y < T.spring - 0.05) {
      const h = Math.min(0.75 + 0.1 * (k % 2), T.spring - y);
      out.append(bevelBox(0.6, h - 0.03, jr, { bevel: 0.05, segments: 1 }).setColor(k % 2 ? dress : PALETTE.dungeonStoneLight), { position: [NAVE.x0, y + h / 2, T.cz - T.span / 2 - jr / 2] });
      y += h;
      k++;
    }
  }

  // --- East wall north stretch; both walls' south stretches ---
  masonry(out, { axis: 'z', u0: -13, u1: NAVE.zNorth, plane: NAVE.x1, facing: -1, y0: fy, seed: 109, yTop: () => wallTop });
  masonry(out, { axis: 'z', u0: NAVE.zSouth, u1: NAVE.bayS, plane: NAVE.x0, facing: 1, y0: fy, seed: 111, yTop: () => wallTop });
  masonry(out, { axis: 'z', u0: NAVE.zSouth, u1: NAVE.bayS, plane: NAVE.x1, facing: -1, y0: fy, seed: 113, yTop: () => wallTop });
  if (!hasBays) {
    // fallback without the kit GLBs: plain ashlar along the bay stretches
    masonry(out, { axis: 'z', u0: NAVE.bayS, u1: NAVE.bayN, plane: NAVE.x0, facing: 1, y0: fy, seed: 115, yTop: () => wallTop });
    masonry(out, { axis: 'z', u0: NAVE.bayS, u1: NAVE.bayN, plane: NAVE.x1, facing: -1, y0: fy, seed: 117, yTop: () => wallTop });
  }

  // --- South gable with the sanctum opening (M3 rebuilds the threshold) ---
  const sr = 0.55;
  const sRingSpan = S.span + 2 * sr;
  const sRingPointed = (S.span * S.pointed + sr) / sRingSpan;
  masonry(out, {
    axis: 'x', u0: NAVE.x0, u1: NAVE.x1, plane: NAVE.zSouth, facing: 1, y0: fy, seed: 119,
    yTop: (x) => naveVaultY(x) + 0.15,
    clip: clipPointed(S.cx, sRingSpan, sRingPointed, S.spring, 0.05),
    opening: (x) => (Math.abs(x - S.cx) <= S.span / 2 ? pointedTopAt(x - S.cx, S.span, S.pointed, S.spring) : null),
  });
  // the portal itself (orders, shafts, wimperg, pinnacles, passage): sanctum/threshold.ts, built in buildNaveHall

  // --- Vaults: the nave barrel (runs 0.3 m into both gables) and the tunnel barrel ---
  out.append(pointedBarrel({
    axis: 'z', a0: NAVE.zNorth + 0.3, a1: NAVE.zSouth - 0.3, c: NAVE.cx, span: NAVE.x1 - NAVE.x0, pointed: NAVE.vaultPointed, spring: NAVE.wallTop,
    colors: [0x5a64a0, 0x252d66], segments: 40, lengthSegments: 12,
  }));
  out.append(pointedBarrel({
    axis: 'x', a0: T.x0 - 0.3, a1: NAVE.x0, c: T.cz, span: T.span, pointed: T.pointed, spring: T.spring,
    colors: [0x56609a, 0x2a336c], segments: 24, lengthSegments: 2,
  }));

  // --- Transverse ribs on corbels and vaulting shafts (bay lines), end formerets against the gables ---
  const ribZ = [NAVE.bayN, ...BAY_CENTERS.map((c) => c - BAY_LENGTH / 2 + NAVE_CENTER.z)];
  ribZ.forEach((z, k) => out.append(transverseRib('z', z, NAVE.cx, NAVE.x1 - NAVE.x0, NAVE.vaultPointed, NAVE.wallTop, 200 + k)));
  out.append(transverseRib('z', NAVE.zNorth - 0.3, NAVE.cx, NAVE.x1 - NAVE.x0, NAVE.vaultPointed, NAVE.wallTop, 210, 0.45, 0.5));
  out.append(transverseRib('z', NAVE.zSouth + 0.3, NAVE.cx, NAVE.x1 - NAVE.x0, NAVE.vaultPointed, NAVE.wallTop, 211, 0.45, 0.5));
  const shaftY0 = fy + 5.42; // pier capital top (nave_bay.py pcap2)
  const shaftY1 = NAVE.wallTop - 0.58 - 0.38; // under the corbel, minus the capital
  const shaft = lathe([[0.2, 0], [0.2, 0.14], [0.15, 0.26], [0.15, shaftY1 - shaftY0]], { segments: 10 });
  const capital = lathe([[0.15, 0], [0.17, 0.08], [0.3, 0.3], [0.32, 0.38], [0, 0.38]], { segments: 10 });
  for (const z of ribZ) {
    for (const side of [-1, 1]) {
      const wx = side < 0 ? NAVE.x0 : NAVE.x1;
      const inX = -side; // into the room
      // corbel steps under the rib foot
      out.append(bevelBox(0.95, 0.3, 0.95, { bevel: 0.05, segments: 1 }).setColor(dress), { position: [wx + inX * 0.4, NAVE.wallTop - 0.15, z] });
      out.append(bevelBox(0.7, 0.28, 0.75, { bevel: 0.05, segments: 1 }).setColor(PALETTE.dungeonStoneLight), { position: [wx + inX * 0.3, NAVE.wallTop - 0.44, z] });
      // shaft from the pier capital (y 0.92) to the corbel
      if (hasBays) {
        out.append(shaft.clone().setColor(PALETTE.dungeonStoneLight), { position: [wx + inX * 0.32, shaftY0, z] });
        out.append(capital.clone().setColor(dress), { position: [wx + inX * 0.32, shaftY1, z] });
      }
    }
  }

  // --- Floors: loose flagstones where the bay floors stop (north end with the landing, south end), hall landing ---
  const ft = fy + NAVE.floorTop;
  const st = NAVE.stair;
  out.append(flagstones(NAVE.x0, NAVE.x1, -13, NAVE.zNorth, ft, 301, (x, z) => x < st.x1 + 0.55 && z > st.zS - 0.05));
  out.append(flagstones(NAVE.x0, NAVE.x1, NAVE.zSouth, NAVE.bayS, ft, 303));
  if (!hasBays) out.append(flagstones(NAVE.x0, NAVE.x1, NAVE.bayS, -13, ft, 305));
  out.append(flagstones(3.0, st.x0 + 0.02, st.zS + st.parapet, st.zN, 0, 307));

  // --- Stair gallery ---
  out.append(stairGallery(401));
  return out;
}
