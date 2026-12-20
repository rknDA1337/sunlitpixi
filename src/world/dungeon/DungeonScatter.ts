import type { BatchedMesh3D, Container3D, Geometry3D, Material3D, ShaderBit } from '@pixi/3d';
import { CAMERA_BUS } from '../../director/cameraBus';
import { getBootPrecompileTier, isBootWarmupActive, registerBootPrecompileHook } from '../../engine/bootCompile';
import { icosphere, makeRng } from '../../geometry/kit/index.ts';
import { inkMaskBit, registerInkMaskMaterial } from '../../look/inkMask';
import { registerLookTicker } from '../../look/lookClock';
import { makeToon } from '../../look/materials';
import { buildScatterBatch, GROUND10, lin3, microFadeBit, microTintBit, type MicroItem, stoneScale } from '../meadow/foliage/MicroScatter';
import { makeVestibuleToon } from './vestibule/vestibuleLight';
import { DLIGHT13 } from './dlight/dlightFlag';

/**
 * ground-10 step 1b: dungeon micro-scatter (Neon r1, shots/ground10/neon/r1/answer.md section 3). Opt-in with the meadow
 * micro-scatter (GROUND10.micro: default ON in the slice since 2026-12-07; `?ground10=0` turns it off).
 *
 * D1 wall-base ashlar chips, D2 mortar grit, D3 sub-brazier cinders (some glowing), D4 amethyst splinters around the
 * crystal clusters, D5 gold coin chips round the sanctum dais. One shared icosphere geometry, the meadow's GPU stone
 * generator (microFadeBit) shapes every slot. One batch (= one draw) per room light model:
 *  - nave: makeVestibuleToon on the nave rig: every look tick the rig's uniforms (vlP/vlC lights, rune pulse, GI) are
 *    copied from the 'nave-rubble' mesh's material (NaveHall is not edited);
 *  - vestibule: the same, from the 'vest-stone' material;
 *  - sanctum: a dungeon-zone toon on the scene lights (like the sanctum stone).
 * Self-attaching: MeadowGroundCover calls attachDungeonScatter(root); a look ticker waits for the 'anime-dungeon' root
 * (DungeonWorld is not edited). Coordinates are dungeon-local (the batches are children of 'anime-dungeon').
 * msFade.w = glow: finalColor += albedo x glow after the light bit (embers, crystal splinters, gold).
 */

/** Additive glow after the light bit (the vestibule light bit replaces finalColor; this runs after it). */
const dungeonGlowBit: ShaderBit = {
  name: 'ground10DungeonGlow',
  bindings: { instance: { msFade: 'vec4<f32>' } },
  // lobePostLighting: the slot vestibuleLightBit writes finalColor in (finalColor does not exist in the material slot)
  // the added term only: clamped (look limits) and off in the ink picture (Neon r2)
  // (Neon r3: total cap 1.52, so brazier light + glow stays under the 1.55 accent ceiling)
  gpu: { fragment: { lobePostLighting: /* wgsl */ `finalColor = min(finalColor + min(albedo * instance.msFade.w, vec3<f32>(1.2)) * (1.0 - inkMaskAt(input.vPosition.xyz)), vec3<f32>(1.52));` } },
};

// Dungeon-local layout (DungeonWorld walk boxes, naveKit NAVE, naveBays, vestibuleKit VEST, TreasureSanctum)
const NAVE_FLOOR = -4.5 + 0.065;
const VEST_FLOOR = 0.0;
// the sanctum flagstones top out at naveY + NAVE.floorTop (the dais apron at + 0.016): at -4.5 every coin (1-2 cm) was
// buried, 0 px changed in the sanctum views (s3/sanc, 09:3x)
const SANCTUM_FLOOR = -4.5 + 0.065 + 0.012;
const PIERS_Z = [-13, -19.5, -26, -32.5, -39];
const BAY_CZ = [9.75, 3.25, -3.25, -9.75];
const DAIS = { x: 16, z: -53.5 };

// (Neon r2: dressed-stone and mortar lifted, they vanished into the floor; storybook gold)
const PAL = {
  naveStone: [0x6672b4, 0x7480c4, 0x5a65a4, 0x848ec8],
  mortar: [0x7880a8, 0x8a92b8, 0x666e96],
  cinder: [0x3b3230, 0x4a3c38, 0x332b28],
  ember: [0xff6a1e, 0xffa040],
  amethyst: [0x6a48d8, 0x8a5ae8, 0xb86bff, 0xdccbff],
  gold: [0xf6cf5a, 0xf2bd3d, 0xe2a52c],
};

/** Keep-outs (Neon r1): the abyss, the gold conduits, the medallion, the nave's wet reflection lane, the top dais. */
function blocked(x: number, z: number): boolean {
  const inNave = z < -12.3 && z > -41.1;
  if (Math.hypot(x - 16, z + 26) < 5.2) return true;
  if (inNave && Math.abs(x - 16) < 0.55) return true;
  if (z > -12 && Math.abs(x) < 0.45) return true;
  if (Math.hypot(x, z + 8.5) < 1.35) return true;
  if (inNave && x > 9.4 && x < 22.6) return true;
  if (Math.hypot(x - DAIS.x, z - DAIS.z) < 2.6) return true;
  return false;
}

type Rng = () => number;
type Room = 'nave' | 'vest' | 'sanctum';

interface Chip {
  room: Room;
  family: string;
  x: number;
  y: number;
  z: number;
  /** footprint (m) */
  w: number;
  /** height (m) */
  h: number;
  angular: number;
  lump: number;
  palette: readonly number[];
  fade: [number, number];
  inkShare: number;
  glow?: number;
  /** tilt about x / z (rad); default: a small random lean */
  rx?: number;
  rz?: number;
  sink?: number;
}

function push(out: Map<Room, MicroItem[]>, geo: Geometry3D, rng: Rng, c: Chip): void {
  const tint = lin3(c.palette[(rng() * c.palette.length) | 0]);
  const g = 0.9 + rng() * 0.2;
  const list = out.get(c.room)!;
  const yaw = rng() * Math.PI * 2;
  const rx = c.rx ?? (rng() - 0.5) * (0.2 + c.angular * 0.5);
  const rz = c.rz ?? (rng() - 0.5) * (0.2 + c.angular * 0.5);
  const s = stoneScale(c.w, c.h, rng);
  list.push({
    geo,
    mat: 'stone',
    x: c.x,
    // `sink` = the buried share of the height; the shader already puts 25 % below the slot origin
    y: c.y + c.h * (0.25 - (c.sink ?? 0.22)),
    z: c.z,
    yaw,
    rx,
    rz,
    sx: s.sx,
    sy: s.sy,
    sz: s.sz,
    tint: [tint[0] * g, tint[1] * g, tint[2] * g],
    fadeNear: c.fade[0],
    fadeFar: c.fade[1],
    inkKeep: c.w > 0.08 && rng() < c.inkShare ? 1 : 0,
    shape: [rng(), s.k, c.angular, c.lump],
    ao: 0.45,
    glow: c.glow ?? 0,
    family: c.family,
  });
}

/** Distance into the room from a wall: denser in the crease (power > 1 = more near the wall). */
const crease = (rng: Rng, depth: number, k = 1.8) => rng() ** k * depth;

function place(geo: Geometry3D): Map<Room, MicroItem[]> {
  const out = new Map<Room, MicroItem[]>([['nave', []], ['vest', []], ['sanctum', []]]);
  const rng = makeRng(30101);

  // D1: wall-base ashlar chips (nave creases + pier plinths x2.5, vestibule wall feet)
  const d1 = (room: Room, x: number, y: number, z: number) => {
    // Neon r2: fewer and bolder, 0.14-0.38 m wide x 0.07-0.19 m high, cleaved slabs
    const w = 0.14 + rng() ** 1.8 * 0.24;
    push(out, geo, rng, { room, family: 'D1 ashlar', x, y, z, w, h: Math.min(0.19, w * (0.35 + rng() * 0.2)), angular: 0.85, lump: 0.4, palette: PAL.naveStone, fade: [22, 38], inkShare: 0.12 });
  };
  for (let n = 0, i = 0; n < 800 && i < 20000; i++) {
    const side = rng() < 0.5 ? -1 : 1;
    const nearPier = rng() < 0.45;
    const z = nearPier ? PIERS_Z[(rng() * PIERS_Z.length) | 0] + (rng() - 0.5) * 1.8 : -41.1 + rng() * 28.8;
    const x = side < 0 ? 7.05 + crease(rng, 1.5) : 24.95 - crease(rng, 1.5);
    if (z > -12.3 || z < -41.1 || blocked(x, z)) continue;
    d1('nave', x, NAVE_FLOOR, z);
    n++;
  }
  for (let n = 0, i = 0; n < 300 && i < 8000; i++) {
    const side = rng() < 0.5 ? -1 : 1;
    const x = side * (2.95 - crease(rng, 0.8));
    const z = -11.4 + rng() * 11.8;
    if (side > 0 && Math.abs(z + 8.5) < 2.5) continue; // the stair doorway
    if (blocked(x, z)) continue;
    d1('vest', x, VEST_FLOOR, z);
    n++;
  }

  // D2: mortar grit (creases, the stair foot, the grotto, the sanctum dais seam)
  const d2 = (room: Room, x: number, y: number, z: number) => {
    // Neon r2: no sub-pixel pepper, 0.06-0.13 m wide x 0.025-0.07 m high, low compacted domes
    const w = 0.06 + rng() ** 1.5 * 0.07;
    push(out, geo, rng, { room, family: 'D2 grit', x, y, z, w, h: w * (0.42 + rng() * 0.12), angular: 0.6, lump: 0.8, palette: PAL.mortar, fade: [16, 28], inkShare: 0 });
  };
  for (let n = 0, i = 0; n < 450 && i < 20000; i++) {
    const side = rng() < 0.5 ? -1 : 1;
    const x = side < 0 ? 7.0 + crease(rng, 0.7, 2.2) : 25.0 - crease(rng, 0.7, 2.2);
    const z = -41.1 + rng() * 28.8;
    if (blocked(x, z)) continue;
    d2('nave', x, NAVE_FLOOR, z);
    n++;
  }
  for (let n = 0, i = 0; n < 150 && i < 4000; i++) {
    // the stair parapet foot (z -11.9 face) and the stair side wall foot (x 14.6..15.0)
    const a = rng() < 0.6;
    const x = a ? 7.6 + rng() * 7.0 : 15.0 + crease(rng, 0.5, 2.2);
    const z = a ? -11.95 - crease(rng, 0.45, 2.2) : -12.3 + rng() * 6.4;
    if (blocked(x, z)) continue;
    d2('nave', x, NAVE_FLOOR, z);
    n++;
  }
  for (let n = 0, i = 0; n < 200 && i < 8000; i++) {
    const grotto = rng() < 0.45;
    const x = grotto ? (rng() - 0.5) * 3.2 : (rng() < 0.5 ? -1 : 1) * (3.0 - crease(rng, 0.45, 2.2));
    const z = grotto ? -13.4 + rng() * 1.9 : -11.4 + rng() * 11.8;
    if (!grotto && x > 0 && Math.abs(z + 8.5) < 2.5) continue;
    if (blocked(x, z)) continue;
    d2('vest', x, VEST_FLOOR, z);
    n++;
  }
  for (let n = 0, i = 0; n < 200 && i < 4000; i++) {
    const a = rng() * Math.PI * 2;
    const r = 4.05 + crease(rng, 0.7, 1.6);
    const x = DAIS.x + Math.cos(a) * r;
    const z = DAIS.z + Math.sin(a) * r;
    if (blocked(x, z)) continue;
    d2('sanctum', x, SANCTUM_FLOOR, z);
    n++;
  }

  // D3: cinders under the 8 braziers (west + east wall, one per bay); ~18 % still glow
  for (const side of [-1, 1]) {
    for (const cz of BAY_CZ) {
      const bx = 16 + side * (9 - 0.775 - 0.35);
      const bz = -26 + cz;
      for (let n = 0, i = 0; n < 75 && i < 600; i++) {
        const a = rng() * Math.PI * 2;
        const r = 0.05 + rng() ** 1.5 * 0.8;
        const x = bx + Math.cos(a) * r;
        const z = bz + Math.sin(a) * r;
        if (blocked(x, z) || x < 7.05 || x > 24.95) continue;
        // Neon r2: a little bigger, fewer but hotter embers
        const hot = rng() < 0.12;
        const w = 0.04 + rng() ** 1.5 * 0.05;
        push(out, geo, rng, { room: 'nave', family: 'D3 cinders', x, y: NAVE_FLOOR, z, w, h: w * (0.4 + rng() * 0.15), angular: 0.7, lump: 0.9, palette: hot ? PAL.ember : PAL.cinder, fade: [16, 26], inkShare: 0, glow: hot ? 0.75 + rng() * 0.35 : 0 });
        n++;
      }
    }
  }

  // D4: amethyst splinters round the 16 nave crystal clusters (naveBays frames) + the vestibule grotto
  const clusters: [number, number][] = [];
  for (const side of [-1, 1]) {
    for (const cz of BAY_CZ) {
      clusters.push([16 + side * 9 - side * 0.85, -26 + cz - side * 1.55]);
      clusters.push([16 + side * 9 - side * 0.7, -26 + cz + side * 1.75]);
    }
  }
  // Neon r2: fewer and ~2.5x chunkier (it was 1-px dust); 70 % leaning sub-shards, 30 % fallen prisms
  const splinter = (room: Room, x: number, y: number, z: number) => {
    const len = 0.12 + rng() ** 1.5 * 0.24;
    const thick = 0.045 + rng() * 0.065;
    const lying = rng() < 0.3;
    const lean = (rng() < 0.5 ? -1 : 1) * (0.25 + rng() * 0.7);
    push(out, geo, rng, {
      room, family: 'D4 splinters', x, y, z, w: thick, h: len, angular: 1, lump: 0, palette: PAL.amethyst, fade: [24, 42], inkShare: 0,
      glow: 0.42 + rng() * 0.3, sink: lying ? 0.05 : 0.15,
      rx: lying ? Math.PI / 2 + (rng() - 0.5) * 0.3 : lean,
      rz: lying ? (rng() - 0.5) * 0.3 : (rng() - 0.5) * 0.6,
    });
  };
  for (const [cx, cz] of clusters) {
    for (let n = 0, i = 0; n < 36 && i < 800; i++) {
      const a = rng() * Math.PI * 2;
      const r = 0.25 + rng() ** 1.6 * 0.95; // (Neon r3: 1.15 -> 0.95, clear of the cyan floor circuit)
      const x = cx + Math.cos(a) * r;
      const z = cz + Math.sin(a) * r;
      if (blocked(x, z) || x < 7.05 || x > 24.95) continue;
      splinter('nave', x, NAVE_FLOOR, z);
      n++;
    }
  }
  for (let n = 0, i = 0; n < 140 && i < 3000; i++) {
    const x = (rng() - 0.5) * 3.0;
    const z = -13.3 + rng() ** 0.7 * 1.6;
    if (blocked(x, z)) continue;
    splinter('vest', x, VEST_FLOOR, z);
    n++;
  }

  // D5: gold coin chips spilling 0.45-2.2 m from the 10 wall coin heaps toward the room (sanctumGold.ts HEAPS,
  // sanctum-local; the sanctum container sits at dungeon-local (16, -52)), plus a few strays round the dais foot
  const HEAPS: [number, number, number, number][] = [
    [4.6, -8, 0, 1], [5.3, -8, 0, 1], [6.1, -8, 0, 1], [6.85, -8, 0, 1], [-4.7, -8, 0, 1], [-5.5, -8, 0, 1], [-6.4, -8, 0, 1],
    [8, -6.55, -1, 0], [8, -5.75, -1, 0], [-8, -6.2, 1, 0],
  ];
  // Neon r2: real coins (sanctumGold.ts coins are 0.104 m across), lying flat, 15 % leaning
  const coin = (x: number, y: number, z: number) => {
    const w = 0.095 + rng() * 0.04;
    const lean = rng() < 0.15 ? (rng() < 0.5 ? -1 : 1) * (0.35 + rng() * 0.3) : (rng() - 0.5) * 0.12;
    push(out, geo, rng, {
      room: 'sanctum', family: 'D5 coins', x, y, z, w, h: 0.015 + rng() * 0.007, angular: 0, lump: 0, palette: PAL.gold, fade: [14, 24], inkShare: 0,
      glow: 0.24 + rng() * 0.1, sink: 0.05, rx: lean, rz: (rng() - 0.5) * 0.12,
    });
  };
  for (let n = 0, i = 0; n < 150 && i < 4000; i++) {
    const [hx, hz, nx, nz] = HEAPS[(rng() * HEAPS.length) | 0];
    const d = 0.35 + rng() ** 1.7 * 1.0;
    const s2 = (rng() - 0.5) * (0.6 + d * 0.5);
    const x = 16 + hx + nx * d - nz * s2;
    const z = -52 + hz + nz * d + nx * s2;
    if (blocked(x, z)) continue;
    coin(x, SANCTUM_FLOOR, z);
    n++;
  }
  for (let n = 0, i = 0; n < 70 && i < 2000; i++) {
    const a = rng() * Math.PI * 2;
    const r = 4.15 + rng() * 1.15;
    const x = DAIS.x + Math.cos(a) * r;
    const z = DAIS.z + Math.sin(a) * r;
    if (blocked(x, z)) continue;
    coin(x, SANCTUM_FLOOR, z);
    n++;
  }
  return out;
}

const MIRROR_KEYS_NAVE = (() => {
  const k: string[] = [];
  for (let i = 0; i < 17; i++) k.push(`vlP${i}`, `vlC${i}`);
  k.push('runePulse', 'runeOrigin', 'zGi');
  return k;
})();
const MIRROR_KEYS_VEST = (() => {
  const k: string[] = [];
  for (let i = 0; i < 9; i++) k.push(`vlP${i}`, `vlC${i}`);
  k.push('runePulse', 'runeOrigin', 'zGi');
  return k;
})();

type DataMat = { data: Record<string, unknown>; update?: () => void; label?: string };

/** Copy the rig's uniforms from a room material into ours in place (each look tick while visible). */
function mirror(src: DataMat, dst: DataMat, keys: readonly string[]): void {
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const v = src.data[k] as ArrayLike<number> | undefined;
    if (v === undefined) continue;
    const d = dst.data[k] as Float32Array | undefined;
    if (d && typeof d.set === 'function') d.set(v);
    else dst.data[k] = v;
  }
  dst.update?.();
}

type Node = { label?: string; children?: Node[]; parent?: Node | null; material?: DataMat };

function findNode(root: Node, test: (n: Node) => boolean, maxDepth = 12): Node | null {
  const stack: [Node, number][] = [[root, 0]];
  while (stack.length) {
    const [n, d] = stack.pop()!;
    if (test(n)) return n;
    if (d < maxDepth && n.children) for (const c of n.children) stack.push([c, d + 1]);
  }
  return null;
}

export interface DungeonScatterHandles {
  batches: BatchedMesh3D[];
  counts: Record<string, number>;
  set(on: boolean): void;
  refreshVisibility(): void;
}

function build(dungeon: Container3D): DungeonScatterHandles {
  const extra = [microTintBit, inkMaskBit, microFadeBit];
  const rigMat = (label: string, lightCount?: number) =>
    makeVestibuleToon('dungeonStone', { lit: 1, glow: 0, fill: 1.15, rim: 0.35 }, { label, outline: false, extraBits: extra, postBits: [dungeonGlowBit], lightCount }) as unknown as Material3D;
  const mats: Record<Room, Material3D> = {
    nave: rigMat('ground10-dng-nave'),
    vest: rigMat('ground10-dng-vest', 9),
    sanctum: makeToon('dungeonStone', { zone: 'dungeon', vertexColors: true, color: 0xffffff, fog: false, outline: false, extraBits: extra, postBits: [dungeonGlowBit], label: 'ground10-dng-sanctum' }) as unknown as Material3D,
  };
  for (const m of Object.values(mats)) registerInkMaskMaterial(m as never);

  const t0 = performance.now();
  const geo = icosphere(1, 1).toGeometry();
  const items = place(geo);
  const counts: Record<string, number> = { buildMs: 0 };
  const batches: BatchedMesh3D[] = [];
  for (const [room, list] of items) {
    if (!list.length) continue;
    const batch = buildScatterBatch(dungeon, `ground10-dng-${room}`, list, { stone: mats[room], organic: mats[room] });
    if (!DLIGHT13.shadows) {
      for (let i = 0; i < batch.items.length; i++) {
        const it = batch.items[i];
        if (it) it.receiveShadow = false;
      }
    }
    batches.push(batch);
    counts[room] = list.length;
    for (const it of list) counts[it.family] = (counts[it.family] ?? 0) + 1;
  }
  counts.buildMs = Math.round(performance.now() - t0);

  // light rigs: mirror the nave and vestibule rig uniforms (sources found once)
  const root = dungeon as unknown as Node;
  const naveSrc = findNode(root, (n) => n.label === 'nave-rubble')?.material ?? null;
  const vestSrc = findNode(root, (n) => n.material?.label === 'vest-stone')?.material ?? null;
  counts.naveRig = naveSrc ? 1 : 0;
  counts.vestRig = vestSrc ? 1 : 0;
  // room culling (Neon r1 gate: <= +2 draws per view): a batch draws only where its room can be seen from the camera
  // (dungeon-local camera z: vestibule + stair -> vestibule + nave; nave -> nave + sanctum; sanctum -> sanctum + nave;
  // outside the dungeon (meadow, the portal look-through) -> none; the meadow batch hides inside the dungeon)
  const byRoom = new Map<Room, BatchedMesh3D>();
  for (const b of batches) byRoom.set((b.label ?? '').replace('ground10-dng-', '') as Room, b);
  let enabled = true;
  // the dungeon root's position (DUNGEON_ORIGIN; not imported: DungeonWorld is not a dependency of the meadow)
  const p0 = (dungeon as unknown as { position: { x: number; y: number; z: number } }).position;
  const origin = { x: p0.x, y: p0.y, z: p0.z };
  const roomVis = (room: Room): boolean => {
    // the camera bus (published each fixed tick before the look tickers run). Not a batch's `_view3d`: a hidden batch
    // keeps the view of its last draw (the portal look-through), so the nave batch never came back (s2, 09:1x).
    const [cx, cy, cz] = CAMERA_BUS.pos;
    const lx = cx - origin.x;
    const ly = cy - origin.y;
    const lz = cz - origin.z;
    // outside the dungeon: none (the meadow micro batch already uses the 2 draws of a meadow view; the vestibule
    // micro through the portal look-through is a few pixels)
    if (ly > 12 || ly < -12 || lz > 6 || lz < -70 || lx < -8 || lx > 32) return false;
    if (lz > -12.3 && lx < 7) return room !== 'sanctum';
    if (lz > -43.5) return room !== 'vest';
    return room !== 'vest';
  };
  const applyVis = () => {
    const forceBoot = isBootWarmupActive();
    const tier = getBootPrecompileTier();
    for (const [room, b] of byRoom) {
      const tierAllow = forceBoot && (tier !== 1 || room === 'vest');
      b.visible = enabled && (tierAllow || roomVis(room));
    }
  };
  applyVis();
  const naveBatch = byRoom.get('nave');
  const vestBatch = byRoom.get('vest');
  registerLookTicker((_time, dt) => {
    applyVis();
    if (naveSrc && (dt === 0 || naveBatch?.visible)) mirror(naveSrc, mats.nave as unknown as DataMat, MIRROR_KEYS_NAVE);
    if (vestSrc && (dt === 0 || vestBatch?.visible)) mirror(vestSrc, mats.vest as unknown as DataMat, MIRROR_KEYS_VEST);
  });
  return {
    batches,
    counts,
    set(on: boolean) {
      enabled = on;
      applyVis();
    },
    refreshVisibility: applyVis,
  };
}

/** Wait for the dungeon root (a sibling of the meadow somewhere under the scene root), then build once. */
export function attachDungeonScatter(meadowRoot: Container3D): void {
  if (!GROUND10.micro) return;
  let tries = 0;
  let done = false;
  let handles: DungeonScatterHandles | null = null;
  const tryAttach = (): boolean => {
    if (done) return true;
    let top = meadowRoot as unknown as Node;
    while (top.parent) top = top.parent;
    const dungeon = findNode(top, (n) => n.label === 'anime-dungeon', 3);
    if (!dungeon || !findNode(dungeon, (n) => n.label === 'nave-rubble')) return false;
    done = true;
    handles = build(dungeon as unknown as Container3D);
    const g = globalThis as unknown as Record<string, unknown>;
    g.__ground10 = { ...((g.__ground10 as object) ?? {}), dungeon: handles, dungeonCounts: handles.counts };
    return true;
  };
  const tick = () => {
    if (done || tries++ % 30 !== 0) return;
    tryAttach();
  };
  // Attach before boot dry frames so all 3 dungeon scatter shaders precompile in parallel at boot
  // instead of stalling ~300 ms on first portal entry and first Nave/Sanctum entry.
  registerBootPrecompileHook((active) => {
    if (active) tryAttach();
    handles?.refreshVisibility();
  });
  // registerLookTicker runs the ticker once at once: it may build before the unregister handle exists
  const stop = registerLookTicker(tick);
  const unhook = registerLookTicker(() => {
    if (!done) return;
    stop();
    queueMicrotask(() => unhook());
  });
}
