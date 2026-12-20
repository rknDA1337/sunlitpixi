import { Container3D, Mesh3D, PlaneGeometry, type ShaderBit } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { CAMERA_BUS } from '../../../director/cameraBus';
import { MeshBuilder, type Vec3 } from '../../../geometry/kit/index.ts';
import { registerLookTicker } from '../../../look/lookClock';
import { PALETTE } from '../../../look/palette';
import { RIVER_POST_BITS, makeGeodeMaterial, setupRiver } from '../../../look/magic';
import { makeCrystalMaterial, makePoolMaterial } from '../dungeonFx';
import { buildGeodeShards, registerVestGeode, VEST_GEODE, type GeodeShardSpec } from '../geodeKit';
import { enableZPrepass } from '../../../engine/depthPrepass';
import type { Vestibule } from '../Vestibule';
import {
  VEST,
  buildBracket,
  buildChain,
  buildCrystals,
  buildGlyphs,
  buildLantern,
  buildVestibuleChannelCyan,
  buildVestibuleInlays,
  buildVestibuleStone,
  crystalCluster,
  vaultY,
  VEST_GEODE_RAMP,
  type CrystalSpec,
  type GlyphSpec,
} from './vestibuleKit';
import { VestibuleLightRig, makeVestibuleToon, type VestLight } from './vestibuleLight';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { dngStone } from '../../../look/pbr/dngStone';
import { REFL10 } from '../../../look/refl/refl10Flag';
import { makeSwing } from '../../../look/refl/reflSwing';
import { dngMedallionCollar, dngVestFills } from '../../../look/pbr/dngFills';
import { dngMetalVlBits, setDngMetalVl } from '../../../look/pbr/dngMetalVl';
import { CONDUIT_BRONZE, buildGrateFrame, buildGrateRiver, buildVestibuleConduits, conduitCoreMaterial, registerGoldConduits } from '../goldConduits';

export interface VestibuleHall extends Vestibule {
  /** The hall's light rig: add other sun-immune materials seen through the portal (the stair corridor). */
  rig: VestibuleLightRig;
}

export interface VestibuleHallDeps {
  /** Rune-pulse registry (DungeonWorld.naveMaterials): stone + inlays light up when the arrival pulse passes. */
  pulseMaterials: ToonMaterial[];
  /** World position of the vestibule origin (DUNGEON_ORIGIN): the light rig works in world space. */
  origin: { x: number; y: number; z: number };
  /** Lanterns of the next room near the doorway (dungeon-local), so both rigs agree at the seam. */
  extraLights?: VestLight[];
}

/** Doorway spill toward the stairs (dungeon-local). The nave rig repeats it, so the seam at x 3.1 matches. */
// (light-8, wave 8, dng-8 / lead 1b: the stair tunnel read as a flat cyan wash) with the slice on, the spill is 20 % dimmer;
// the colour stays (the cyan doorway is the vestibule-to-nave cue). `sliceDngLight=0` = the shipped 1.1.
export const HALL_DOOR_LIGHT: VestLight = { x: 4.4, y: 1.3, z: -8.5, range: 6, color: 0x4fd8ff, intensity: SLICE.on && SLICE.dngLight ? 0.88 : 1.1 };

/** Floating glyphs bob on the look clock (uv.x = per-glyph phase), so frozen captures reproduce. */
const glyphFloatBit: ShaderBit = {
  name: 'vestibuleGlyphFloat',
  bindings: { material: { vgTime: 'vec4<f32>' } },
  gpu: {
    vertex: {
      beforeTransform: /* wgsl */ `{
        let vgPh = uv.x * 6.2831853;
        let vgT = material.vgTime.x;
        position = vec4<f32>(
          position.x + sin(vgT * 0.53 + vgPh * 1.7) * 0.03,
          position.y + sin(vgT * 0.9 + vgPh) * 0.08,
          position.z,
          position.w);
      }`,
    },
  },
};

/** Lantern hooks (local). The glass centre hangs 0.45 m below the hook. */
const HANGING: Vec3[] = [
  [-1.0, 3.95, -3.0],
  [1.15, 3.65, -5.8],
  [-0.85, 4.15, -8.6],
];
/** refl-10 5C (Neon r4, refl10=1 only): the three hanging lanterns' calm swing (roll/pitch deg, periods s, phase, draft) */
const VEST_SWING = [0, 1, 2].map((i) => ({
  roll: [3.0, 3.4, 2.8][i],
  pitch: [1.3, 1.5, 1.2][i],
  rollT: [3.9, 4.3, 4.7][i],
  pitchT: [3.9, 4.3, 4.7][i] * 1.37,
  phase: [0, 2.1, 4.2][i],
  env: [0.78, 0.22, 0.31, [0, 2.1, 4.2][i]] as [number, number, number, number],
}));
/** Wall lanterns on the inner faces of the far rib's piers, framing the grotto. */
const WALL_LANTERNS: { base: Vec3; nx: number }[] = [
  { base: [-2.48, 3.05, -11.58], nx: 1 },
  { base: [2.48, 3.05, -11.58], nx: -1 },
];

const LANTERN = 0xffb24a;

/**
 * Room 1, the portal vestibule, rebuilt as a bright hall that reads through the portal from 15+ m:
 * ribbed pointed vault, ashlar walls, flagstones with a glowing rune channel and medallion, three hanging
 * lanterns + two wall lanterns, a cyan/magenta crystal grotto in the far wall, floating rune glyphs.
 * Every lit surface uses the vestibule light bit (local lights only), so the meadow sun cannot reach it
 * through the portal. Draws: stone 1, inlays + glass 1, iron 1 (+ outline), crystals 1, glyphs 1, halo 1.
 */
export function buildVestibuleHall(root: Container3D, deps: VestibuleHallDeps): VestibuleHall {
  const vestibule = new Container3D({ label: 'room1-vestibule', parent: root });

  // --- Light rig: hanging lanterns, wall lanterns, grotto crystal glow, doorway spill, portal spill ---
  const lights: VestLight[] = [
    ...HANGING.map(([x, y, z]) => ({ x, y: y - 0.45, z, range: 6.5, color: LANTERN, intensity: 4.0 })),
    ...WALL_LANTERNS.map(({ base, nx }) => ({ x: base[0] + nx * 0.5, y: base[1] - 0.5, z: base[2], range: 4.5, color: LANTERN, intensity: 3.0 })),
    { x: 0, y: 1.9, z: -12.1, range: 8.5, color: 0x5ae8ff, intensity: 3.0 }, // GROTTO_LIGHT (amethyst under vestGeode)
    HALL_DOOR_LIGHT,
    // the exit spill: daylight through the live exit (wave 5: warm, matches the gold exit rim; was cyan 0x8fd8ff x1.0)
    { x: 0, y: 2.3, z: -0.5, range: 5.5, color: 0xffd9a8, intensity: 1.3 },
    ...(deps.extraLights ?? []),
  ];
  const GROTTO_LIGHT = HANGING.length + WALL_LANTERNS.length;
  // lanterns (the hall's five, then any extra lights) flicker; the grotto breathes
  const rig = new VestibuleLightRig(lights, deps.origin, (i, t) =>
    i < 5 || i >= 8 ? 1 + 0.06 * Math.sin(t * 7.3 + i * 1.7) * Math.sin(t * 3.1 + i) + 0.04 * Math.sin(t * 13.1 + i * 2.3) : i === 5 ? 1 + 0.05 * Math.sin(t * 1.3) : 1,
    'vestibule',
  );
  const lightCount = lights.length;

  // --- Materials ---
  // wave 7 r2 (dng-7, R6): `?slice=1` only, the triplanar stone relief on the toon stone (look/pbr/dngStone.ts)
  const dng = SLICE.on ? dngStone('vest') : null;
  const stoneMat = makeVestibuleToon('dungeonStone', { lit: 1, glow: 0, fill: 1.15, rim: 0.35 }, { label: 'vest-stone', collect: deps.pulseMaterials, extraBits: dng?.extraBits, postBits: dng?.postBits, lightCount });
  dng?.bind(stoneMat);
  enableZPrepass(stoneMat);
  // dng-8 (wave 8 metals rollout, SLICE.on, `dngMetalRoll=0` off): rig metals take dngMetalVl's reflection + lamp highlight
  const ironMat = makeVestibuleToon('iron', { lit: 1, glow: 0, fill: 1.2, rim: 0.6 }, { label: 'vest-iron', outline: true, postBits: dngMetalVlBits(lightCount), lightCount });
  setDngMetalVl(ironMat, 'iron');
  const glowMat = makeVestibuleToon('ember', { lit: 0.15, glow: 2.5, fill: 1, rim: 0 }, { label: 'vest-glow', collect: deps.pulseMaterials, lightCount });
  const glyphMat = makeVestibuleToon('ember', { lit: 0, glow: 2.6, fill: 0, rim: 0 }, { label: 'vest-glyphs', extraBits: [glyphFloatBit], lightCount });
  rig.add(stoneMat, ironMat, glowMat, glyphMat);
  const crystalMat = makeCrystalMaterial(1.0, 1.9, 'vest-crystals', 0.6); // electric sparks, subtler than the nave
  (crystalMat.data.dCrystal as Float32Array)[3] = 0; // no lit share: the sun cannot touch them
  crystalMat.update();

  const mesh = (b: MeshBuilder, material: Mesh3D['material'], label: string) =>
    new Mesh3D({ geometry: b.toGeometry(), material, castShadow: false, receiveShadow: false, label, parent: vestibule });

  // --- Stone shell --- (4A: the flagstone strips the grate cuts away, shown while sixA is OFF)
  const grateFill = new MeshBuilder();
  const vestStone = buildVestibuleStone(grateFill);
  if (SLICE.on) dngVestFills(vestStone); // dng-8 (wave 8): wall-foot footing + far-wall spandrel panel (look/pbr/dngFills.ts)
  if (SLICE.on) dngMedallionCollar(vestStone); // dng-9 (wave 9 task 3b): recessed paving round the floor medallion
  mesh(vestStone, stoneMat, 'vest-stone');
  const grateFillMesh = mesh(grateFill, stoneMat, 'vest-grate-fill');

  // --- Lanterns, chains, brackets (iron) + glass and floor inlays (glow) ---
  const iron = new MeshBuilder();
  const glow = buildVestibuleInlays();
  const lantern = buildLantern();
  for (const [hi, [x, y, z]] of HANGING.entries()) {
    if (REFL10.on) {
      // refl-10 5C (refl10=1 only): the lantern + chain hang from a pivot at the chain top and swing (look/refl/reflSwing.ts)
      const top = vaultY(x) + 0.15;
      const sIron = new MeshBuilder();
      const sGlow = new MeshBuilder();
      sIron.append(lantern.iron, { position: [0, y - top, 0] });
      sGlow.append(lantern.glass, { position: [0, y - top, 0] });
      sIron.append(buildChain(0, 0, 0, y - top));
      const pivot = makeSwing(vestibule, { ...VEST_SWING[hi], pivot: [x, top, z], len: top - lights[hi].y, light: lights[hi], reflSlot: 11 + hi }, `vest-hang-swing-${hi}`);
      new Mesh3D({ geometry: sIron.toGeometry(), material: ironMat, castShadow: false, receiveShadow: false, label: `vest-hang-iron-${hi}`, parent: pivot });
      new Mesh3D({ geometry: sGlow.toGeometry(), material: glowMat, castShadow: false, receiveShadow: false, label: `vest-hang-glass-${hi}`, parent: pivot });
      continue;
    }
    iron.append(lantern.iron, { position: [x, y, z] });
    glow.append(lantern.glass, { position: [x, y, z] });
    iron.append(buildChain(x, z, vaultY(x) + 0.15, y));
  }
  for (const { base, nx } of WALL_LANTERNS) {
    const br = buildBracket(base[0], base[1], base[2], nx, 0, 0.5);
    iron.append(br.arm);
    iron.append(lantern.iron, { position: br.hook, scale: [0.85, 0.85, 0.85] });
    glow.append(lantern.glass, { position: br.hook, scale: [0.85, 0.85, 0.85] });
  }
  mesh(iron, ironMat, 'vest-iron');
  mesh(glow, glowMat, 'vest-glow');
  // wave 6 (6A): the cyan channel + medallion rings in their own mesh while the gold-conduit A/B runs; the bronze
  // conduit (trough, medallion ring, 12 exit-ring bosses), the rubies and the gold core (magic-6's shared liquid-gold
  // conduit material). `__sunlitDungeon.sixA(true | false)`, default OFF.
  const cyanChannel = mesh(buildVestibuleChannelCyan(), glowMat, 'vest-channel-cyan');
  const conduitMetal = makeVestibuleToon('metalGold', { lit: 0.8, glow: 0.3, fill: 1.2, rim: 0.5 }, { label: 'vest-conduit-metal', outline: false, collect: deps.pulseMaterials, postBits: dngMetalVlBits(lightCount), lightCount });
  setDngMetalVl(conduitMetal, 'gold');
  // 4A: the grate frame (bronze, outlined) and magic-6's light river under it (river.ts; uv0 = (conduit s, t across))
  const grateFrameMat = makeVestibuleToon('metalGold', { lit: 0.8, glow: 0.3, fill: 1.2, rim: 0.5 }, { label: 'vest-grate-frame', outline: true, collect: deps.pulseMaterials, postBits: dngMetalVlBits(lightCount), lightCount });
  setDngMetalVl(grateFrameMat, 'gold');
  const riverMat = makeVestibuleToon('metalGold', { lit: 0.8, glow: 0.3, fill: 1.2, rim: 0.5 }, {
    vertexColors: false, color: CONDUIT_BRONZE, outline: false, postBits: RIVER_POST_BITS, collect: deps.pulseMaterials, label: 'vest-grate-river', lightCount,
  });
  rig.add(conduitMetal, grateFrameMat, riverMat);
  setupRiver(riverMat, { width: 0.5, s0: 5.544, length: 1.456 });
  const conduits = buildVestibuleConduits();
  const sixA = [
    mesh(conduits.metal, conduitMetal, 'vest-conduit-metal'),
    mesh(conduits.ruby, conduitMetal, 'vest-boss-rubies'),
    mesh(conduits.core, conduitCoreMaterial(deps.pulseMaterials), 'vest-conduit-core'),
    mesh(buildGrateFrame(), grateFrameMat, 'vest-grate-frame'),
    mesh(buildGrateRiver(), riverMat, 'vest-grate-river'),
  ];
  registerGoldConduits((on) => {
    cyanChannel.visible = !on;
    grateFillMesh.visible = !on;
    for (const m of sixA) m.visible = on;
  });

  // --- Crystals: the grotto formation, wall clusters, hanging shards ---
  // one formation growing out of the rock mound (top ~0.44): bases within 0.5 m, tips fanning out
  const gz = -12.9;
  const crystals: CrystalSpec[] = [
    { pos: [0, 0.25, gz - 0.05], rot: [0.06, 0.3, 0.0], r: 0.42, h: 3.1, ramp: 'cyan' },
    { pos: [-0.38, 0.2, gz + 0.1], rot: [0.1, 0.8, 0.32], r: 0.3, h: 2.2, ramp: 'cyan' },
    { pos: [0.4, 0.2, gz + 0.05], rot: [0.08, -0.4, -0.3], r: 0.28, h: 1.95, ramp: 'cyan' },
    { pos: [-0.65, 0.15, gz + 0.35], rot: [0.25, 0.5, 0.5], r: 0.2, h: 1.4, ramp: 'magenta' },
    { pos: [0.7, 0.15, gz + 0.3], rot: [0.22, -0.6, -0.55], r: 0.18, h: 1.2, ramp: 'magenta' },
    { pos: [0.2, 0.2, gz - 0.4], rot: [-0.22, 0.2, -0.12], r: 0.22, h: 2.5, ramp: 'magenta' },
    { pos: [-0.25, 0.2, gz - 0.35], rot: [-0.18, 1.0, 0.2], r: 0.2, h: 1.9, ramp: 'cyan' },
    ...crystalCluster([0, 0.32, gz + 0.2], 0.9, 'cyan', 7, 7, [0.1, 0, 0], 'magenta'),
    ...crystalCluster([-2.55, 0, -7.4], 1.1, 'cyan', 11, 5, [0, 0, -0.45]),
    ...crystalCluster([-2.6, 0, -10.0], 0.75, 'magenta', 17, 4, [0, 0, -0.4], 'cyan'),
  ];
  const nStanding = crystals.length;
  // shards hanging from the vault (tips down)
  const hang = (x: number, z: number, r: number, h: number, ramp: 'cyan' | 'magenta', tilt: number): CrystalSpec => ({
    pos: [x, vaultY(x) + 0.12, z], rot: [Math.PI + tilt, 0.4, tilt * 0.7], r, h, ramp,
  });
  crystals.push(
    hang(-1.3, -10.6, 0.14, 0.95, 'magenta', 0.12),
    hang(-1.05, -10.25, 0.1, 0.6, 'magenta', -0.2),
    hang(-1.6, -10.9, 0.09, 0.5, 'cyan', 0.25),
    hang(1.45, -6.9, 0.12, 0.75, 'cyan', -0.15),
    hang(1.7, -7.2, 0.08, 0.45, 'cyan', 0.2),
  );
  const oldCrystals = mesh(buildCrystals(crystals), crystalMat, 'vest-crystals');
  // wave 6 1A part 2: the standing shards as amethyst geode hearts (magic-6's geode material; geodeKit.ts builds the
  // aColor1 frame data), the 5 hanging shards stay on the crystal material with the amethyst ramp (the geode bit only
  // takes up-pointing shards), the grotto light + halo follow VEST_GEODE. `__sunlitDungeon.vestGeode(true | false)`, default OFF.
  const geodeSpecs: GeodeShardSpec[] = crystals.slice(0, nStanding).map((c) => ({
    pos: c.pos,
    rot: c.rot,
    apothem: c.r * 0.87, // the old 6-sided lathe put its corners at r
    top: c.h,
    ramp: VEST_GEODE_RAMP[c.ramp === 'magenta' ? 'magenta' : 'cyan'],
  }));
  const vestGeode = new Mesh3D({
    geometry: buildGeodeShards(geodeSpecs),
    material: makeGeodeMaterial('vest-crystal-geode', { collect: deps.pulseMaterials, zone: 'vestibule' }),
    castShadow: false,
    receiveShadow: false,
    label: 'vest-crystal-geode',
    parent: vestibule,
  });
  const hangAmethyst = mesh(buildCrystals(crystals.slice(nStanding).map((c) => ({ ...c, ramp: 'amethyst' as const }))), crystalMat, 'vest-crystal-hang');
  registerVestGeode((on) => {
    vestGeode.visible = on;
    hangAmethyst.visible = on;
    oldCrystals.visible = !on;
    rig.setLight(GROTTO_LIGHT, on ? (VEST_GEODE.grottoColor ?? PALETTE.magicAmethyst) : 0x5ae8ff, on ? VEST_GEODE.grotto : 3.0);
  });

  // --- Floating rune glyphs (cyan, gold, magenta), clear of the walk path and the trailer camera ---
  const C = PALETTE.crystalCyan;
  const G = PALETTE.emberGold;
  const M = PALETTE.crystalMagenta;
  const glyphs: GlyphSpec[] = [
    { pos: [-1.6, 2.5, -3.9], glyph: 0, size: 0.42, color: C, phase: 0.1, yaw: 0.2 },
    { pos: [1.75, 2.75, -4.9], glyph: 2, size: 0.45, color: C, ring: true, phase: 0.35, yaw: -0.3 },
    { pos: [-0.35, 4.55, -5.4], glyph: 3, size: 0.4, color: G, phase: 0.6 },
    { pos: [0.95, 4.25, -7.0], glyph: 1, size: 0.38, color: C, phase: 0.85, yaw: -0.15 },
    { pos: [-1.95, 3.3, -6.9], glyph: 5, size: 0.44, color: C, ring: true, phase: 0.2, yaw: 0.35 },
    { pos: [2.05, 3.0, -7.6], glyph: 7, size: 0.36, color: G, phase: 0.5, yaw: -0.4 },
    { pos: [-0.75, 2.7, -9.8], glyph: 4, size: 0.4, color: C, phase: 0.75, yaw: 0.1 },
    { pos: [1.25, 3.7, -10.0], glyph: 6, size: 0.42, color: M, ring: true, phase: 0.05, yaw: -0.2 },
    { pos: [-1.6, 1.75, -10.7], glyph: 7, size: 0.34, color: C, phase: 0.45, yaw: 0.3 },
    { pos: [1.0, 2.05, -11.0], glyph: 0, size: 0.3, color: G, phase: 0.9, yaw: -0.25 },
    { pos: [-2.2, 4.75, -10.2], glyph: 2, size: 0.36, color: C, phase: 0.3, yaw: 0.4 },
    { pos: [1.95, 4.95, -8.4], glyph: 3, size: 0.36, color: C, phase: 0.65, yaw: -0.4 },
    { pos: [0.1, 3.15, -2.7], glyph: 5, size: 0.36, color: G, ring: true, phase: 0.15 },
  ];
  mesh(buildGlyphs(glyphs), glyphMat, 'vest-glyphs');
  glyphMat.data.vgTime = [0, 0, 0, 0];
  registerLookTicker((time, dt) => {
    const portal = (globalThis as { __sunlitPortal?: { feeds?: () => { entry: boolean } } }).__sunlitPortal;
    const active = CAMERA_BUS.zone === 'dungeon' || (portal?.feeds?.().entry ?? true);
    if (!active && dt !== 0) return;
    (glyphMat.data.vgTime as Float32Array)[0] = time;
    glyphMat.update();
    (crystalMat.data.dSpark as Float32Array)[0] = time;
    crystalMat.update();
  });

  // --- Grotto air glow (additive, soft, far under the bloom threshold) ---
  const halo = makePoolMaterial(0x35e5ff, 0.5, 'vest-grotto-halo');
  new Mesh3D({
    geometry: new PlaneGeometry({ width: 4.4, height: 5.4 }),
    material: halo,
    position: { x: 0, y: 2.5, z: VEST.alcove.back + 0.12 },
    castShadow: false,
    label: 'vest-grotto-halo',
    parent: vestibule,
  });
  // under vestGeode the halo takes VEST_GEODE.halo / haloK (null = the old cyan), so no cyan cast stays behind the amethyst
  const haloPool = halo.data.dPool as Float32Array;
  registerVestGeode((on) => {
    const c = on ? (VEST_GEODE.halo ?? 0x35e5ff) : 0x35e5ff;
    haloPool.set([((c >> 16) & 255) / 255, ((c >> 8) & 255) / 255, (c & 255) / 255, on ? VEST_GEODE.haloK : 0.5]);
    halo.update();
  });

  return {
    vestibule,
    rig,
    update() {
      // lights flicker and glyphs bob on the look clock (registered tickers)
    },
  };
}
