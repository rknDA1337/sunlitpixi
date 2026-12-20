import { AmbientLight, Container3D, FlatMaterial, Vector3 } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { createDungeonRuneStoneTexture } from '../geometry/ProceduralTextures';
import { clamp, smoothstep } from '../engine/mathUtils';
import { makeNaveToon } from '../look/materials';
import { HALL_DOOR_LIGHT, buildVestibuleHall } from './dungeon/vestibule/VestibuleHall';
import { NAVE_STAIR_LANTERNS, buildNaveHall } from './dungeon/nave/NaveHall';
import { stepTopAtX } from './dungeon/nave/naveKit';
import { setNaveGeodeKit } from './dungeon/nave/naveBays';
import { setGoldConduits } from './dungeon/goldConduits';
import { setVestGeode, setVestGrotto } from './dungeon/geodeKit';
import { buildTreasureSanctum, type SanctumDaisInfo } from './dungeon/TreasureSanctum';
import { buildDungeonAir } from './dungeon/dungeonAir';
import { createRuneWallSequence, type RuneWallEffects, type RuneWallSequence } from './dungeon/sanctum/runeWallSequence';

export interface DungeonRuneWallEffects extends RuneWallEffects {
  isTrailerPlaying?: () => boolean;
}

export const DUNGEON_ORIGIN = { x: 0, y: -80, z: -300 };

export interface DungeonBoxBounds {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  floorY: number;
}

export interface DungeonHandles {
  root: Container3D;
  ambient: AmbientLight;
  naveMaterials: ToonMaterial[];
  chestDaisPos: Vector3;
  /**
   * Chest dais tiers (agreed with creatures): tier tops innermost first, `radius` = edge of the flat top face (m),
   * `y` = top height relative to `chestDaisPos.y` (top tier = 0); `floorY` = sanctum floor relative to it.
   */
  chestDais: SanctumDaisInfo;
  exitAnchor: { x: number; y: number; z: number };
  triggerRunePulse(origin: Vector3, colorMode?: 0 | 1): void;
  resolveCollision(pos: Vector3, eyeHeight: number): number;
  isPastVestibuleBend(pos: Vector3): boolean;
  registerDungeonActors(roots: Container3D[]): void;
  setRoomVisibility(inDungeon: boolean, portalEntryVisible: boolean, camDistToEntry: number): void;
  update(time: number, dt: number): void;
  /** Wave 8 (dng-8, `?slice=1` only): the rune wall secret behind the sanctum niche; null when off. */
  runeWall?: RuneWallSequence | null;
}

/** Curling ghost-stroke origins (root space, floor level), OFF at the wave-4 M1 gate; see buildDungeonWorld. */
export const DUNGEON_AIR_STROKES: [number, number, number][] = [
  [19.6, -4.43, -24.5],
  [12.2, -4.43, -29.5],
  [17.2, -4.43, -33.5],
  [10.8, -4.43, -22.8],
  [21.5, -4.43, -31.0],
  [14.6, -4.43, -37.5],
  // sanctum: two slow curls at the foot of the dais (F6 frame sides)
  [12.1, -4.43, -52.4],
  [20.0, -4.43, -52.9],
];

export function buildDungeonWorld(dungeonRoot: Container3D, runeEffects?: DungeonRuneWallEffects): DungeonHandles {
  const root = new Container3D({
    label: 'anime-dungeon',
    position: { ...DUNGEON_ORIGIN },
    parent: dungeonRoot,
  });

  const ambient = new AmbientLight({ color: 0x3b4d96, intensity: 1.05 });
  root.addChild(ambient);

  const runeStoneTex = createDungeonRuneStoneTexture();

  // --- Shared dungeon resources (used by several rooms; created once here) ---
  const vestCeilMat = new FlatMaterial({ baseColor: 0x101533, fog: false });

  const naveMaterials: ToonMaterial[] = [];
  const naveFloorMat = makeNaveToon(0x28356b, false, runeStoneTex, naveMaterials);
  const naveWallMat = makeNaveToon(0x1b244e, false, runeStoneTex, naveMaterials);
  const naveRibMat = makeNaveToon(0x3a4d94, true, runeStoneTex, naveMaterials);

  const naveY = -4.5;

  // --- Rooms (src/world/dungeon/) ---
  // Room 1: the bright vestibule hall (src/world/dungeon/vestibule/); the old greybox builder stays in Vestibule.ts.
  // Both rooms light their stone with their own rig (no sun); each repeats the other's light at the doorway.
  const vestibule = buildVestibuleHall(root, { pulseMaterials: naveMaterials, origin: DUNGEON_ORIGIN, extraLights: [NAVE_STAIR_LANTERNS[0]] });
  // Room 2: the Crystal Nave with the tunnel and stair gallery (src/world/dungeon/nave/); the old greybox stays in CrystalNave.ts
  const nave = buildNaveHall(root, { pulseMaterials: naveMaterials, origin: DUNGEON_ORIGIN, doorLight: HALL_DOOR_LIGHT });
  const sanctum = buildTreasureSanctum(root, { vestCeilMat, naveFloorMat, naveWallMat, naveRibMat, naveY, pulseMaterials: naveMaterials });
  // Sanctum shaft motes (1 deterministic draw; replaces legacy wisp particles). Ghost strokes remain optional via `strokes: DUNGEON_AIR_STROKES`.
  buildDungeonAir(root, { shaft: sanctum.shaft, strokes: [] });
  // dng-8 (wave 8 §5, `?slice=1` only): the Vault of the Solar Wyrm reveal (sanctum/runeWallSequence.ts); null = shipped behaviour
  const runeWall = sanctum.runeAlcove ? createRuneWallSequence(sanctum.runeAlcove, runeEffects) : null;
  // free-play trigger input: the walker's dungeon-local position, set by resolveCollision ('fps' walking only, so the
  // trailer / cinematic / fly cameras never open the wall)
  let walked = false;
  let walkX = 0;
  let walkZ = 0;
  let relicWasUp = false;

  // --- Rune Pulse State ---
  let pulseRadius = 0;
  let pulseIntensity = 0;
  let pulseColorMode: 0 | 1 = 0;
  let pulseAge = 0;
  let pulseActive = false;
  const pulseOrigin = new Vector3();
  let pulseReach = Infinity;
  const sanctumCentre = { x: DUNGEON_ORIGIN.x + 16, y: DUNGEON_ORIGIN.y + naveY, z: DUNGEON_ORIGIN.z - 52 };
  // capture A/B hook (architecture): `__sunlitDungeon.pulse.reach = false` restores the old full-length ring
  const pulseDebug = { reach: true };
  (globalThis as unknown as { __sunlitDungeon?: unknown }).__sunlitDungeon = { pulse: pulseDebug, abyss: (on: boolean) => nave.setAbyss(on), apse: (on: boolean) => sanctum.setApse(on), apseLight: (i: number, y?: number, z?: number, range?: number) => sanctum.setApseLight(i, y, z, range), relicDim: (k: number) => sanctum.setRelicDimFraction(k), apseRelicDim: (w: number | null, tint?: number[]) => sanctum.forceRelicDim(w, tint), geode: (on: boolean) => setNaveGeodeKit(on), sixA: (on: boolean) => setGoldConduits(on), vestGeode: (on: boolean) => setVestGeode(on), vestGrotto: (k: number, color?: number | null, halo?: number | null, haloK?: number) => setVestGrotto(k, color, halo, haloK) };
  // Wave 6 (7A): relic clock state for the apse niche light (see update)
  let relicNode: Container3D | null = null;
  let relicLookAt = -Infinity;
  let relicAge = 0;

  // --- Walkable Bounds (local to DUNGEON_ORIGIN, converted to world in resolveCollision) ---
  const stairBox: DungeonBoxBounds = { minX: 4.4, maxX: 15.0, minZ: -11.4, maxZ: -5.6, floorY: 0 };
  // Stepped stair parapet coping (`naveKit.ts`): walkable once jumping near or above coping height, keeping tunnel wall (x < 7.6) solid.
  const PARAPET_MANTLE = 0.47;
  const PARAPET_COPING_SOUTH_Z = -12.05;
  const parapetBox: DungeonBoxBounds = { minX: 7.6, maxX: 15.0, minZ: -12.3, maxZ: -11.4, floorY: naveY };
  const parapetTopAt = (x: number): number => (x >= 14.45 ? naveY + 1.51 : stepTopAtX(x) + 1.09);
  const boxes: DungeonBoxBounds[] = [
    // Vestibule straight corridor & exit portal doorway passage
    { minX: -2.35, maxX: 2.35, minZ: -11.4, maxZ: -0.35, floorY: 0 },
    { minX: -1.28, maxX: 1.28, minZ: -0.45, maxZ: 0.35, floorY: 0 },
    // Vestibule bend landing
    { minX: -2.4, maxX: 5.0, minZ: -11.4, maxZ: -5.6, floorY: 0 },
    // Stair gallery ramp (4.4 -> 15.0 drops 0 -> -4.5)
    stairBox,
    // Crystal Nave (north edge stops 0.4 m short of the stair parapet at z -11.9; south edge in front of the
    // threshold pinnacles at z -41.36)
    { minX: 7.6, maxX: 24.4, minZ: -41.1, maxZ: -12.3, floorY: naveY },
    // Nave north end beside the stairs (landing at the stair foot)
    { minX: 15.0, maxX: 24.4, minZ: -12.3, maxZ: -5.9, floorY: naveY },
    // Threshold passage (inner order half-width 2.22 m) & Treasure Sanctum (north wall face at z -44)
    { minX: 14.1, maxX: 17.9, minZ: -44.5, maxZ: -40.9, floorY: naveY },
    { minX: 8.6, maxX: 23.4, minZ: -59.4, maxZ: -44.3, floorY: naveY },
  ];
  // Vault of the Solar Wyrm: pointed doorway sill -> ceremonial entry steps -> octagonal rotunda -> monolith dais
  const boxesOpen: DungeonBoxBounds[] = [
    ...boxes,
    { minX: 13.9, maxX: 18.1, minZ: -61.6, maxZ: -59.3, floorY: naveY + 0.3 },
    { minX: 12.6, maxX: 19.4, minZ: -63.8, maxZ: -61.4, floorY: naveY + 0.14 },
    { minX: 10.8, maxX: 21.2, minZ: -71.2, maxZ: -63.6, floorY: naveY },
    { minX: 13.0, maxX: 19.0, minZ: -72.2, maxZ: -70.6, floorY: naveY + 0.44 },
  ];

  const chestDaisPos = new Vector3(
    DUNGEON_ORIGIN.x + 16,
    DUNGEON_ORIGIN.y + naveY + 0.88,
    DUNGEON_ORIGIN.z - 53.5,
  );
  const actorRoots: Container3D[] = [];

  return {
    root,
    ambient,
    naveMaterials,
    chestDaisPos,
    chestDais: sanctum.dais,
    runeWall,
    exitAnchor: { x: DUNGEON_ORIGIN.x, y: DUNGEON_ORIGIN.y, z: DUNGEON_ORIGIN.z },
    registerDungeonActors(roots: Container3D[]) {
      actorRoots.length = 0;
      for (const r of roots) actorRoots.push(r);
    },
    setRoomVisibility(inDungeon: boolean, portalEntryVisible: boolean, camDistToEntry: number) {
      nave.nave.visible = inDungeon;
      sanctum.sanctum.visible = inDungeon;
      for (let i = 0; i < actorRoots.length; i++) actorRoots[i].visible = inDungeon;
      nave.shellRoot.visible = inDungeon || (portalEntryVisible && camDistToEntry < 10);
    },
    triggerRunePulse(origin: Vector3, colorMode: 0 | 1 = 0) {
      pulseOrigin.copyFrom(origin);
      pulseRadius = 0.2;
      // the cyan ring's reach: the distance to the sanctum's nearest wall (room half 8 m + 1 m)
      pulseReach = Math.max(4, Math.hypot(origin.x - sanctumCentre.x, origin.y - sanctumCentre.y, origin.z - sanctumCentre.z) - 9);
      // cyan keeps its travelling arrival ring; the gold finale pulse is a soft warm disc on the dais (see update)
      pulseIntensity = colorMode === 1 ? 1 : 1.35;
      pulseColorMode = colorMode;
      pulseAge = 0;
      pulseActive = true;
    },
    isPastVestibuleBend(pos: Vector3) {
      return pos.x - DUNGEON_ORIGIN.x > 6.5;
    },
    resolveCollision(pos: Vector3, eyeHeight: number): number {
      let lx = pos.x - DUNGEON_ORIGIN.x;
      let lz = pos.z - DUNGEON_ORIGIN.z;
      if (runeWall) {
        walked = true;
        walkX = lx;
        walkZ = lz;
      }

      const footY = pos.y - eyeHeight - DUNGEON_ORIGIN.y;
      const clampedParapetX = clamp(lx, parapetBox.minX, parapetBox.maxX);
      const canUseParapet =
        lx >= parapetBox.minX - 0.35 &&
        lx <= parapetBox.maxX + 0.35 &&
        footY >= parapetTopAt(clampedParapetX) - PARAPET_MANTLE;

      // Find nearest walkable box (including stair gallery and jump-accessible parapet coping)
      const activeBoxes = runeWall?.isOpen ? boxesOpen : boxes;
      let bestBox = activeBoxes[0];
      let bestDist = Infinity;
      for (const b of activeBoxes) {
        const cx = clamp(lx, b.minX, b.maxX);
        const cz = clamp(lz, b.minZ, b.maxZ);
        const d = Math.hypot(lx - cx, lz - cz);
        if (d < bestDist) {
          bestDist = d;
          bestBox = b;
        }
      }
      if (canUseParapet) {
        const cx = clamp(lx, parapetBox.minX, parapetBox.maxX);
        const cz = clamp(lz, parapetBox.minZ, parapetBox.maxZ);
        const d = Math.hypot(lx - cx, lz - cz);
        if (d < bestDist) {
          bestDist = d;
          bestBox = parapetBox;
        }
      }
      if (bestDist > 0.0001) {
        lx = clamp(lx, bestBox.minX, bestBox.maxX);
        lz = clamp(lz, bestBox.minZ, bestBox.maxZ);
        pos.x = DUNGEON_ORIGIN.x + lx;
        pos.z = DUNGEON_ORIGIN.z + lz;
      }

      // Push smoothly around the sunken Mirror-Well & levitating Wyrm Heart at sanctum-local (0, -16.8) -> (16, -68.8)
      if (runeWall?.isOpen && lz < -64.0) {
        const wx = lx - 16;
        const wz = lz + 68.8;
        const wd = Math.hypot(wx, wz);
        const wellR = 1.65;
        if (wd < wellR) {
          const inv = wd > 1e-4 ? 1 / wd : 1;
          const nx = wd > 1e-4 ? wx * inv : 0;
          const nz = wd > 1e-4 ? wz * inv : 1;
          lx = 16 + nx * wellR;
          lz = -68.8 + nz * wellR;
          pos.x = DUNGEON_ORIGIN.x + lx;
          pos.z = DUNGEON_ORIGIN.z + lz;
        }
      }

      // Exact linear floor height for stair ramp, parapet coping, boxes, and elevated Sanctum dais tiers
      let targetFloor = bestBox.floorY;
      if (bestBox === stairBox || (lx > 4.4 && lx <= 15.0 && lz >= -11.4 && lz <= -5.6)) {
        const t = clamp((lx - 4.4) / 10.2, 0, 1);
        targetFloor = -t * 4.5;
      } else if (bestBox === parapetBox) {
        targetFloor = lz >= PARAPET_COPING_SOUTH_Z ? parapetTopAt(lx) : naveY;
      } else {
        const distDais = Math.hypot(pos.x - chestDaisPos.x, pos.z - chestDaisPos.z);
        if (distDais < 2.6) targetFloor = naveY + 0.88;
        else if (distDais < 3.8) targetFloor = naveY + 0.44;
      }

      return DUNGEON_ORIGIN.y + targetFloor;
    },
    update(time: number, dt: number) {
      nave.update(time, dt);
      vestibule.update(time, dt);

      // Wave 6 (7A): the relic clock (read-only look at the chest's 'sun-crest-relic'; it shows at finale t 2.8 and a chest
      // reset hides it). The apse niche light dims over finale t 3.3-3.7 and stays dim while the relic shows.
      if (!relicNode && time - relicLookAt > 1) {
        relicLookAt = time;
        relicNode = dungeonRoot.getChildByLabel('sun-crest-relic', true);
      }
      relicAge = relicNode?.visible ? relicAge + dt : 0;
      sanctum.setRelicDim(smoothstep(0.5, 0.9, relicAge));
      // dng-8 (wave 8 rune wall): the clue shows ~5.5 s after the relic in trailer or ~2.2 s in free-play; a walker
      // near the Sanctum niche sill triggers the Vault reveal automatically (E also triggers near the niche)
      if (runeWall) {
        const clueDelay = runeEffects?.isTrailerPlaying?.() ? 5.5 : 2.2;
        const relicUp = relicAge > clueDelay;
        runeWall.setClue(relicUp || runeWall.started);
        if (walked && relicUp && !runeWall.started && Math.hypot(walkX - 16, walkZ + 59.8) < 3.2) runeWall.trigger();
        walked = false;
        const up = relicNode?.visible === true;
        if (relicWasUp && !up && runeWall.started) runeWall.reset();
        relicWasUp = up;
        runeWall.update(dt);
      }

      // Advance the floor rune pulse
      if (pulseActive) {
        pulseAge += dt;
        let radius: number;
        let width: number;
        let strength: number;
        if (pulseColorMode === 1) {
          // Gold finale (chest burst): a soft warm disc that swells over the dais and stays inside it (ring centre
          // <= 1.6 m, gaussian sigma 1.65 m: ~5 % left at r 4.4), below white, fading in ~1.5 s. It also drives the
          // sanctum's warm bounce. (The old 19 m/s ring reached the flat outer floor 0.3 s in: the yellow bands.)
          const env = Math.min(1, pulseAge / 0.12) * Math.exp(-pulseAge * 1.5);
          radius = 1.6 * (1 - Math.exp(-pulseAge * 3.0));
          width = 3.0;
          strength = 0.3 * env;
          pulseActive = pulseAge < 0.12 || env > 0.01;
          sanctum.setBurstBounce(pulseActive ? env : 0);
        } else {
          pulseRadius += dt * 19.0;
          pulseIntensity = Math.max(0, pulseIntensity - dt * 0.52);
          radius = pulseRadius;
          width = 2.2;
          // (wave 5) the cyan ring stops at the sanctum: it fades out over the 4 m before the sanctum's near walls
          // (pulseReach, set at the trigger). It used to run on to ~49 m through the walls: ~2 s after the F5 pulse
          // in the nave it washed the sanctum walls and floor teal (lighting handoff 8.6, 'teal after a nave visit').
          const fade = pulseDebug.reach ? 1 - smoothstep(pulseReach - 4, pulseReach, pulseRadius) : 1;
          strength = pulseIntensity * fade;
          pulseActive = pulseIntensity > 0.01 && (!pulseDebug.reach || pulseRadius < pulseReach);
        }
        for (const m of naveMaterials) {
          m.data.runePulse = [radius, width, strength, 1];
          m.data.runeOrigin = [pulseOrigin.x, pulseOrigin.y, pulseOrigin.z, pulseColorMode];
          m.update();
        }
      }
    },
  };
}
