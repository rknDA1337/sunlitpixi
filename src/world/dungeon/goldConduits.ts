import type { ToonMaterial } from '@pixi/3d/extras';
import { MeshBuilder, bevelBox, extrudePolygon, lathe, type Vec2 } from '../../geometry/kit/index.ts';
import { makeConduitMaterial } from '../../look/magic';
import { PALETTE } from '../../look/palette';
import { PORTAL_ARCH } from '../meadow/landmarks/portalArchSpec';
import { NAVE } from './nave/naveKit';
import { VEST, VEST_GRATE } from './vestibule/vestibuleKit';

/**
 * Wave 6 (6A, owner: architecture): the dungeon's rune channels become recessed bronze conduits with a liquid-gold
 * core, the voussoirs carry brass boss jewels, and a sun-and-ruby floor rose waits at the sanctum threshold. Seam:
 * docs/board/magic.md "6A". Phase 1 = the vestibule channel + medallion ring, the 13 bosses on the dungeon-side portal
 * ring, the threshold floor rose.
 *
 * Conduit CORE meshes (magic-6's liquid-gold material): flat ribbons, normal +Y, uv0 = (s, t): s = arc length in metres
 * from the portal-side end (flow = +s), t = 0..1 across (0.5 = centre). No COLOR_1 (docs/TEAM.md section 8).
 * Dev A/B `__sunlitDungeon.sixA(true | false)`. Default ON (`false` shows the old cyan channels for A/B).
 */
export const GOLD_CONDUITS = { on: true };
const switches: ((on: boolean) => void)[] = [];
/** Register a switch (each hall registers one per build; a rebuild clears its own with the returned function). */
export function registerGoldConduits(fn: (on: boolean) => void): () => void {
  switches.push(fn);
  fn(GOLD_CONDUITS.on);
  return () => {
    const i = switches.indexOf(fn);
    if (i >= 0) switches.splice(i, 1);
  };
}
export function setGoldConduits(on: boolean): void {
  GOLD_CONDUITS.on = on;
  for (const s of switches) s(on);
}

/** magic-6's liquid-gold core material (src/look/magic): ONE instance for every `<area>-conduit-core` mesh (seam
 *  docs/board/magic.md "6A — answer"). It overwrites finalColor (no light rig) and runs its own flow ticker. */
let coreMaterial: ToonMaterial | undefined;
export function conduitCoreMaterial(pulseMaterials: ToonMaterial[]): ToonMaterial {
  return (coreMaterial ??= makeConduitMaterial('dungeon-conduit-core', { collect: pulseMaterials }));
}
/** The nave trunk's own core instance (6A phase 2): `width` = the core's own width (0.24 m), so magic-6's dash period
 *  and swell scale with it. The bays have their own instance (below); the vestibule and the rose ring stay on the
 *  shared default instance. */
let naveCoreMaterial: ToonMaterial | undefined;
export function naveTrunkCoreMaterial(pulseMaterials: ToonMaterial[]): ToonMaterial {
  return (naveCoreMaterial ??= makeConduitMaterial('nave-conduit-core', { collect: pulseMaterials, width: NAVE_CONDUIT.innerHalf * 0.96 * 2 }));
}
/** The nave bays' own core instance (magic-6, lead decision 2026-12-05): `inlay: true` gives the 0.10 m bay cores
 *  magic-6's narrow recessed inlay (`inlayNarrow`, a little dimmer than the trunk). */
let bayCoreMaterial: ToonMaterial | undefined;
export function naveBayCoreMaterial(pulseMaterials: ToonMaterial[]): ToonMaterial {
  return (bayCoreMaterial ??= makeConduitMaterial('nave-bay-conduit-core', { collect: pulseMaterials, width: 0.1, inlay: true }));
}

export const CONDUIT_BRONZE = 0x8a5a1c;
export const BOSS_BRASS = PALETTE.goldDeep;
/** The boss domes: bright gold, so they read as jewels on the dim exit ring (goldDeep read orange-brown, a6-53). */
export const BOSS_GOLD = PALETTE.gold;
export const ROSE_GOLD = PALETTE.gold;
/** Placeholder core colour until magic-6's liquid-gold material goes on. */
export const CORE_GOLD = PALETTE.emberGold;
export const JEWEL_RUBY = PALETTE.ruby;
const TAU = Math.PI * 2;

/** The three builders a conduit area fills: bronze metal (trough, lips, bosses), rubies, and the core ribbon. */
export interface ConduitParts {
  metal: MeshBuilder;
  ruby: MeshBuilder;
  core: MeshBuilder;
}
export const newConduitParts = (): ConduitParts => ({ metal: new MeshBuilder(), ruby: new MeshBuilder(), core: new MeshBuilder() });

/** Core quad strip: rows of (left, right) points with their s; normal +Y; t = 0 on the left (-X side of the flow). */
function coreStrip(core: MeshBuilder, rows: { l: [number, number, number]; r: [number, number, number]; s: number }[]): void {
  core.beginPart();
  const base = core.vertexCount;
  for (const row of rows) {
    core.vertex(row.l, [0, 1, 0], [row.s, 0], CORE_GOLD);
    core.vertex(row.r, [0, 1, 0], [row.s, 1], CORE_GOLD);
  }
  for (let i = 0; i + 1 < rows.length; i++) {
    const a = base + i * 2;
    const b = a + 1;
    const c = a + 3;
    const d = a + 2;
    // face up (+Y): pick the winding from the geometry, so a row order in either direction works
    const pa = core.getPosition(a);
    const pb = core.getPosition(b);
    const pc = core.getPosition(c);
    const ny = (pb[2] - pa[2]) * (pc[0] - pa[0]) - (pb[0] - pa[0]) * (pc[2] - pa[2]);
    if (ny >= 0) core.triangle(a, b, c).triangle(a, c, d);
    else core.triangle(a, c, b).triangle(a, d, c);
  }
  core.endPart();
}

/**
 * A straight conduit along -Z (flow from z0 to z1 < z0), centred on x. y = the floor top it sits in. The bronze trough
 * (two lips, a floor plate, end plates) and a core ribbon recessed `coreDrop` below y. Returns the s at z1.
 */
export function conduitStraight(p: ConduitParts, o: { x: number; y: number; z0: number; z1: number; s0: number; outerHalf: number; innerHalf: number; lip?: number; floor?: number; coreDrop?: number }): number {
  const lip = o.lip ?? 0.004;
  const floor = o.floor ?? 0.02;
  const drop = o.coreDrop ?? 0.012;
  const len = o.z0 - o.z1;
  const zc = (o.z0 + o.z1) / 2;
  const lipW = o.outerHalf - o.innerHalf;
  const h = lip + floor;
  for (const sx of [-1, 1]) {
    p.metal.append(bevelBox(lipW, h, len, { bevel: 0.004, segments: 1 }).setColor(CONDUIT_BRONZE), {
      position: [o.x + sx * (o.innerHalf + lipW / 2), o.y + lip - h / 2, zc],
    });
  }
  p.metal.append(bevelBox(o.innerHalf * 2 + 0.002, 0.006, len, { bevel: 0 }).setColor(CONDUIT_BRONZE), { position: [o.x, o.y - floor + 0.003, zc] });
  for (const z of [o.z0 - 0.006, o.z1 + 0.006]) {
    p.metal.append(bevelBox(o.outerHalf * 2, h, 0.012, { bevel: 0.003, segments: 1 }).setColor(CONDUIT_BRONZE), { position: [o.x, o.y + lip - h / 2, z] });
  }
  const hw = o.innerHalf * 0.96;
  const yc = o.y - drop;
  const n = Math.max(1, Math.ceil(len / 1.0));
  const rows: { l: [number, number, number]; r: [number, number, number]; s: number }[] = [];
  for (let i = 0; i <= n; i++) {
    const z = o.z0 - (len * i) / n;
    // flow along -Z: its left is +X
    rows.push({ l: [o.x + hw, yc, z], r: [o.x - hw, yc, z], s: o.s0 + (len * i) / n });
  }
  coreStrip(p.core, rows);
  return o.s0 + len;
}

/**
 * A straight conduit from (x0, z0) to (x1, z1) in the floor plane y, any heading (the profile of conduitStraight: two
 * bronze lips, a floor plate, end plates where `ends` says, a core ribbon `coreDrop` below y). Flow = start -> end;
 * t = 0 on the flow's left. Returns the s at the end.
 */
export function conduitLine(p: ConduitParts, o: { x0: number; z0: number; x1: number; z1: number; y: number; s0: number; outerHalf: number; innerHalf: number; lip?: number; floor?: number; coreDrop?: number; ends?: readonly [boolean, boolean] }): number {
  const lip = o.lip ?? 0.004;
  const floor = o.floor ?? 0.02;
  const drop = o.coreDrop ?? 0.012;
  const dx = o.x1 - o.x0;
  const dz = o.z1 - o.z0;
  const len = Math.hypot(dx, dz);
  const ux = dx / len;
  const uz = dz / len;
  // the flow's left (flow -Z -> left +X, as in conduitStraight)
  const lx = -uz;
  const lz = ux;
  const yaw = Math.atan2(ux, uz);
  const mx = (o.x0 + o.x1) / 2;
  const mz = (o.z0 + o.z1) / 2;
  const lipW = o.outerHalf - o.innerHalf;
  const h = lip + floor;
  for (const sx of [-1, 1]) {
    const off = sx * (o.innerHalf + lipW / 2);
    p.metal.append(bevelBox(lipW, h, len, { bevel: 0.004, segments: 1 }).setColor(CONDUIT_BRONZE), {
      position: [mx + lx * off, o.y + lip - h / 2, mz + lz * off], rotation: [0, yaw, 0],
    });
  }
  p.metal.append(bevelBox(o.innerHalf * 2 + 0.002, 0.006, len, { bevel: 0 }).setColor(CONDUIT_BRONZE), { position: [mx, o.y - floor + 0.003, mz], rotation: [0, yaw, 0] });
  const ends = o.ends ?? [true, true];
  for (const [k, d] of [[0, 0.006], [1, len - 0.006]] as const) {
    if (!ends[k]) continue;
    p.metal.append(bevelBox(o.outerHalf * 2, h, 0.012, { bevel: 0.003, segments: 1 }).setColor(CONDUIT_BRONZE), {
      position: [o.x0 + ux * d, o.y + lip - h / 2, o.z0 + uz * d], rotation: [0, yaw, 0],
    });
  }
  const hw = o.innerHalf * 0.96;
  const yc = o.y - drop;
  const n = Math.max(1, Math.ceil(len / 1.0));
  const rows: { l: [number, number, number]; r: [number, number, number]; s: number }[] = [];
  for (let i = 0; i <= n; i++) {
    const d = (len * i) / n;
    const x = o.x0 + ux * d;
    const z = o.z0 + uz * d;
    rows.push({ l: [x + lx * hw, yc, z + lz * hw], r: [x - lx * hw, yc, z - lz * hw], s: o.s0 + d });
  }
  coreStrip(p.core, rows);
  return o.s0 + len;
}

/**
 * A ring conduit in the plane y (centre cx, cz, mid radius r): the flow enters at the +Z point (phi 0) and runs both
 * ways to the -Z point; s = s0 + r * |phi|. The bronze lips are flat bands `lipW` wide either side of the core.
 * Returns the s at the far (-Z) point.
 */
export function conduitRing(p: ConduitParts, o: { cx: number; cz: number; y: number; r: number; coreHalf: number; lipW: number; lipTop: number; coreY: number; s0: number; segments?: number }): number {
  const seg = o.segments ?? 72;
  const r0 = o.r - o.coreHalf;
  const r1 = o.r + o.coreHalf;
  for (const [a, b] of [[r0 - o.lipW, r0 + 0.004], [r1 - 0.004, r1 + o.lipW]] as const) {
    p.metal.append(flatBand(a, b, o.lipTop - o.y + 0.002, seg).setColor(CONDUIT_BRONZE), { position: [o.cx, o.y - 0.002, o.cz] });
  }
  const rows: { l: [number, number, number]; r: [number, number, number]; s: number }[] = [];
  for (let i = 0; i <= seg; i++) {
    const phi = -Math.PI + (TAU * i) / seg;
    const sn = Math.sin(phi);
    const cs = Math.cos(phi);
    rows.push({ l: [o.cx + sn * r0, o.coreY, o.cz + cs * r0], r: [o.cx + sn * r1, o.coreY, o.cz + cs * r1], s: o.s0 + o.r * Math.abs(phi) });
  }
  coreStrip(p.core, rows);
  return o.s0 + o.r * Math.PI;
}

/** A flat band ring (annulus) about +Y, bottom on y 0, top on y h, chamfered top edges. */
export function flatBand(r0: number, r1: number, h: number, segments = 64): MeshBuilder {
  const b = Math.min(0.0025, h * 0.4, (r1 - r0) * 0.3);
  // caps: false (a closed profile; lathe's default caps add a disc fan from the axis that z-fights the surface below)
  return lathe([[r0, 0], [r1, 0], [r1, h - b], [r1 - b, h], [r0 + b, h], [r0, h - b], [r0, 0]], { segments, creaseAngle: 40, caps: false });
}

/** A brass boss jewel with its axis along `dir` (+Z or -Z): a flanged dome and a ruby cabochon on its crown. */
export function bossJewel(p: ConduitParts, pos: [number, number, number], dir: 1 | -1, r = 0.07): void {
  const rot: [number, number, number] = [dir * (Math.PI / 2), 0, 0];
  const dome = lathe(
    [[0, 0], [r, 0], [r, r * 0.12], [r * 0.86, r * 0.18], [r * 0.8, r * 0.34], [r * 0.6, r * 0.5], [r * 0.32, r * 0.58], [0, r * 0.6]],
    { segments: 18, creaseAngle: 50 },
  ).setColor(BOSS_GOLD);
  p.metal.append(new MeshBuilder().append(dome, { rotation: rot }), { position: pos });
  const rr = r * 0.46;
  const gem = lathe([[0, 0], [rr, 0], [rr * 0.92, rr * 0.4], [rr * 0.6, rr * 0.78], [0, rr * 0.9]], { segments: 14, creaseAngle: 60 }).setColor(JEWEL_RUBY);
  p.ruby.append(new MeshBuilder().append(gem, { rotation: rot }), { position: [pos[0], pos[1], pos[2] + dir * r * 0.5] });
}

// ---------------------------------------------------------------------------------------------
// Vestibule (dungeon-local, floor y 0): the channel conduit, the medallion ring, the exit ring bosses
// ---------------------------------------------------------------------------------------------

/** The vestibule conduit's s origin (its portal-side end): s = VEST_CONDUIT_Z0 - z along the axis. */
const VEST_CONDUIT_Z0 = -0.25;

export function buildVestibuleConduits(): ConduitParts {
  const p = newConduitParts();
  const med = VEST.medallion;
  // the floor stones leave a 0.2 m gap on the axis (vestibuleKit addFloor, chan 0.1): the trough fills it
  const o = { x: 0, y: 0, outerHalf: 0.096, innerHalf: 0.05 };
  const zA = VEST_CONDUIT_Z0;
  const zB = med.z + med.r + 0.05;
  // 4A: the portal-side straight ends at the grate frame's near end (s 5.494); magic-6's light river under the grate
  // carries the flow to the frame's far end, the old conduit end (zB = VEST_GRATE.z1, s 7.05)
  conduitStraight(p, { ...o, z0: zA, z1: VEST_GRATE.z0, s0: 0 });
  let s = zA - zB;
  // the medallion ring: on the raised slab (top 0.055), where the outer cyan ring was (r 0.93)
  const top = 0.055;
  s += med.r - 0.93 + 0.05;
  s = conduitRing(p, { cx: 0, cz: med.z, y: top, r: 0.93, coreHalf: 0.045, lipW: 0.022, lipTop: top + 0.005, coreY: top + 0.002, s0: s });
  s += med.r - 0.93 + 0.05;
  conduitStraight(p, { ...o, z0: med.z - med.r - 0.05, z1: VEST.zFar + 0.2, s0: s });
  // the inner medallion ring and the 12 ticks: gold bands on the slab (they were cyan glow)
  p.metal.append(flatBand(med.r - 0.57, med.r - 0.53, 0.004, 56).setColor(ROSE_GOLD), { position: [0, top, med.z] });
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * TAU;
    const rm = (med.r - 0.5 + med.r - 0.27) / 2 - 0.01;
    p.metal.append(bevelBox(0.026, 0.004, 0.2, { bevel: 0.001 }).setColor(i % 3 === 0 ? ROSE_GOLD : CONDUIT_BRONZE), {
      position: [Math.cos(a) * rm, top + 0.002, med.z + Math.sin(a) * rm],
      rotation: [0, -a + Math.PI / 2, 0],
    });
  }
  // the exit surround ring (vestibuleKit addThreshold): 13 round voussoirs, the middle one the keystone; face z -0.02.
  // 12 bosses: the keystone keeps the floating rune sign in front of it (a boss there collides with it, a6-53)
  const { spring, radius } = PORTAL_ARCH;
  const th = 0.5;
  for (let s2 = 0; s2 < 13; s2++) {
    if (s2 === 6) continue;
    const a = Math.PI - ((s2 + 0.5) * Math.PI) / 13;
    const rm = radius + th / 2;
    bossJewel(p, [Math.cos(a) * rm, spring + Math.sin(a) * rm, -0.018], -1, 0.085);
  }
  return p;
}

/**
 * 4A (seam docs/board/magic.md "4A"): the grate frame on the vestibule axis between the portal-side straight and the
 * medallion slab: bronze, `VEST_GRATE.rim` wide all round (outer x +-0.30, z -5.744..-7.300), top +6 mm, down to the
 * flagstone bed (-0.12) so no joint shows beside it. Outlined (its own material). The bars and the river are
 * magic-6's shader on the plane below (buildGrateRiver).
 */
export function buildGrateFrame(): MeshBuilder {
  const G = VEST_GRATE;
  const out = new MeshBuilder();
  const h = G.top + 0.12;
  const y = G.top - h / 2;
  const inner = G.outer - G.rim;
  for (const sx of [-1, 1]) {
    out.append(bevelBox(G.rim, h, G.z0 - G.z1, { bevel: 0.003, segments: 1 }).setColor(CONDUIT_BRONZE), {
      position: [sx * (inner + G.rim / 2), y, (G.z0 + G.z1) / 2],
    });
  }
  for (const z of [G.z0 - G.rim / 2, G.z1 + G.rim / 2]) {
    out.append(bevelBox(inner * 2, h, G.rim, { bevel: 0.003, segments: 1 }).setColor(CONDUIT_BRONZE), { position: [0, y, z] });
  }
  return out;
}

/**
 * 4A: the light river's plane (magic-6's river.ts shader): one quad at the floor top (y 0), 10 mm under the frame on
 * every side (x +-0.26, z -5.784..-7.260), normal +Y. uv0 = (s, t): s = the conduit's s (VEST_CONDUIT_Z0 - z; the
 * opening 5.544..7.000), t = (0.25 - x) / 0.5 (0 at x +0.25, the flow's left). So setupRiver(m, { width: 0.5,
 * s0: 5.544, length: 1.456 }).
 */
export function buildGrateRiver(): MeshBuilder {
  const G = VEST_GRATE;
  const b = new MeshBuilder();
  const half = G.outer - G.rim;
  const xh = half + 0.01;
  const za = G.z0 - G.rim + 0.01;
  const zb = G.z1 + G.rim - 0.01;
  b.beginPart();
  const base = b.vertexCount;
  for (const [x, z] of [[xh, za], [-xh, za], [-xh, zb], [xh, zb]] as const) {
    b.vertex([x, 0, z], [0, 1, 0], [VEST_CONDUIT_Z0 - z, (half - x) / (2 * half)], CONDUIT_BRONZE);
  }
  // face up (+Y)
  b.triangle(base, base + 2, base + 1).triangle(base, base + 3, base + 2);
  b.endPart();
  return b;
}

// ---------------------------------------------------------------------------------------------
// The threshold floor rose (nave rig, dungeon-local): on the nave axis in front of the south gable
// ---------------------------------------------------------------------------------------------

/** raise 46 mm: the ring groove floor (raise - 14 mm) must clear the nave channel's iron lips (+27 mm) and its cyan end
 *  diamond (+22 mm), which run under the slab until phase 2 ends the channel at the rose (a6-54: they showed in the groove). */
export const FLOOR_ROSE = { cx: NAVE.cx, cz: NAVE.zSouth + 1.05, r: 0.98, raise: 0.046 } as const;

export interface FloorRoseParts extends ConduitParts {
  slab: MeshBuilder;
}

export function buildFloorRose(): FloorRoseParts {
  const p = { ...newConduitParts(), slab: new MeshBuilder() };
  const { cx, cz, r } = FLOOR_ROSE;
  const ft = NAVE.floorY + NAVE.floorTop;
  const top = ft + FLOOR_ROSE.raise; // above the loose flagstones (+0..12 mm); groove floor above the channel's lips
  const yb = ft - 0.03;
  // the round slab: a chamfered rim and a groove for the ring core (r 0.735..0.865, 14 mm deep)
  const slab = lathe(
    [[0, yb - top], [r, yb - top], [r, -0.012], [r - 0.015, 0], [0.865, 0], [0.865, -0.014], [0.735, -0.014], [0.735, 0], [0, 0]],
    { segments: 72, creaseAngle: 35 },
  ).setColor(0x6e77ba);
  p.slab.append(slab, { position: [cx, top, cz] });
  // phase 2: the nave trunk ends at the slab edge (s = its s there); a short piece on the slab (ring width, ring core
  // level) carries it to the ring, whose s starts at its north point and runs both ways round to the south point
  const sEdge = NAVE_CONDUIT.zN - (cz + r);
  conduitLine(p, { x0: cx, z0: cz + r, x1: cx, z1: cz + 0.858, y: top, s0: sEdge, outerHalf: 0.08, innerHalf: 0.06, lip: 0.003, floor: 0.012, coreDrop: 0.01, ends: [true, false] });
  conduitRing(p, { cx, cz, y: top, r: 0.8, coreHalf: 0.058, lipW: 0.02, lipTop: top + 0.003, coreY: top - 0.01, s0: sEdge + (r - 0.8) });
  // 16 gold sun rays (long and short), flat plates 4 mm proud of the slab
  const ri = 0.17;
  for (let i = 0; i < 16; i++) {
    const a = (i / 16) * TAU;
    const long = i % 2 === 0;
    const ro = long ? 0.68 : 0.5;
    const hw = long ? 0.055 : 0.04;
    const L = ro - ri;
    const c = Math.cos(a);
    const sn = Math.sin(a);
    const P = (u: number, v: number): Vec2 => [c * u - sn * v, sn * u + c * v];
    const poly = [P(ri, -hw), P(ri + 0.28 * L, -hw), P(ro, 0), P(ri + 0.28 * L, hw), P(ri, hw)];
    const plate = extrudePolygon(poly, { depth: 0.004, bevel: 0.0012, bevelSegments: 1, creaseAngle: 35 }).setColor(long ? ROSE_GOLD : BOSS_BRASS);
    p.metal.append(new MeshBuilder().append(plate, { rotation: [-Math.PI / 2, 0, 0] }), { position: [cx, top + 0.002, cz] });
  }
  // the bezel and the ruby lens at the centre
  p.metal.append(flatBand(0.118, 0.17, 0.006, 40).setColor(ROSE_GOLD), { position: [cx, top, cz] });
  const lens = lathe([[0, 0], [0.12, 0], [0.112, 0.014], [0.08, 0.028], [0, 0.034]], { segments: 24, creaseAngle: 60 }).setColor(JEWEL_RUBY);
  p.ruby.append(lens, { position: [cx, top + 0.001, cz] });
  return p;
}

// ---------------------------------------------------------------------------------------------
// 6A phase 2 (nave rig, dungeon-local): the trunk along the nave axis into the rose, the 8 bay branches
// ---------------------------------------------------------------------------------------------

/**
 * The nave trunk: from the stair foot (zN) to the abyss curb, on across the abyss (s keeps counting, no geometry: the
 * abyss feeds it), from the curb to the floor rose's slab edge. Core 0.24 m (magic-6's `width: 0.24` instance); bronze
 * lips out to +-0.171, so it still covers the seam where the west and east bay floors meet (x 16), as the cyan channel
 * did. Lip tops 30 mm over the floor top, core 14 mm. Bays: 0.096 m cores along +-X at each bay centre, out to
 * NAVE.cx +- bayEnd = 5.355: the outer ring of the bay's cyan floor rune circle (nave_bay.py `ch_ring`: centre 2.7 m from
 * the wall, r 0.85, strip 0.13 -> outer edge 5.385 from the axis) less a 3 cm gap, with a small gold terminal disc over
 * the core's end (lead, 2026-12-05). The trough covers the bay's own cyan arm (`ch_main`) between the chevron and the
 * ring; the first branches (to 7.2) crossed the circle (magic-6's 6a-21nave). The two abyss bays start just outside the curb (abyssR = the
 * curb's outer radius 4.95 + 3 cm, clear of its bevel). Bay s0 = the trunk's s at that z + the start's distance from
 * the axis, s grows outward. Seam docs/board/magic.md "6A".
 */
export const NAVE_CONDUIT = { zN: NAVE.zNorth - 0.2, abyssR: 4.98, innerHalf: 0.125, outerHalf: 0.171, bayInner: 0.05, bayOuter: 0.096, bayEnd: 5.355, terminalR: 0.07, rise: 0.026, floor: 0.032 } as const;

export interface NaveConduitParts {
  metal: MeshBuilder;
  /** the trunk core (naveTrunkCoreMaterial) */
  trunk: MeshBuilder;
  /** the bay cores (naveBayCoreMaterial) */
  bays: MeshBuilder;
}

export function buildNaveConduits(centerZ: number): NaveConduitParts {
  const C = NAVE_CONDUIT;
  const metal = new MeshBuilder();
  const ruby = new MeshBuilder();
  const trunk: ConduitParts = { metal, ruby, core: new MeshBuilder() };
  const bays: ConduitParts = { metal, ruby, core: new MeshBuilder() };
  const cx = NAVE.cx;
  const y = NAVE.floorY + NAVE.floorTop + C.rise;
  const tr = { y, outerHalf: C.outerHalf, innerHalf: C.innerHalf, floor: C.floor };
  const zA = centerZ + C.abyssR;
  const zB = centerZ - C.abyssR;
  conduitLine(trunk, { ...tr, x0: cx, z0: C.zN, x1: cx, z1: zA, s0: 0 });
  conduitLine(trunk, { ...tr, x0: cx, z0: zB, x1: cx, z1: FLOOR_ROSE.cz + FLOOR_ROSE.r, s0: C.zN - zB });
  const r = C.terminalR;
  const terminal = lathe([[0, 0], [r, 0], [r, 0.004], [r - 0.006, 0.007], [0, 0.007]], { segments: 20, creaseAngle: 50 }).setColor(ROSE_GOLD);
  for (const z of NAVE.bayZ) {
    const dz = Math.abs(z - centerZ);
    const inAbyss = dz < C.abyssR;
    // outer bays start under the trunk lip (no end plate: the core comes out from under it)
    const off = inAbyss ? Math.sqrt(C.abyssR * C.abyssR - (dz - C.bayOuter) ** 2) : C.innerHalf + 0.025;
    for (const side of [-1, 1]) {
      conduitLine(bays, {
        y, floor: C.floor, outerHalf: C.bayOuter, innerHalf: C.bayInner,
        x0: cx + side * off, z0: z, x1: cx + side * C.bayEnd, z1: z, s0: C.zN - z + off, ends: [inAbyss, true],
      });
      // the terminal: a gold disc resting on the lips over the core's last 0.14 m, its rim at the end plate
      metal.append(terminal, { position: [cx + side * (C.bayEnd - C.terminalR), y + 0.003, z] });
    }
  }
  return { metal, trunk: trunk.core, bays: bays.core };
}
