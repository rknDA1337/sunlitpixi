import { MeshBuilder, bevelBox, extrudePolygon, type Vec2, type Vec3 } from '../../../geometry/kit/index.ts';
import { PALETTE } from '../../../look/palette';

/**
 * Wave 6 pick 5A, the sunken celestial abyss (owner: architecture-6; the shader side is magic-6's,
 * `src/look/magic/**`). It replaces the nave's flat cyan magic circle and its 11.5 m additive aura.
 *
 * Real geometry here: a flush, walkable compass lattice of carved indigo stone with gold inlays (curb ring, two
 * ring bars, 8 major + 8 minor spokes, a gold compass boss) over one flat glass disc. Through the glass cells the
 * magic core draws the 4.2 m shaft and its turning layers (seam: docs/board/magic.md "5A").
 *
 * Circle-local metres: origin = the circle centre on the nave floor top (nave-local (0, NAVE.floorTop, 0)), axes =
 * the nave's (= world) axes, y up. theta = atan2(z, x), 0 = +X. Collision is unchanged: the walk box stays flat at
 * the floor; the glass sits 16 mm over the floor top (above the highest bay slab), the bars 14-22 mm over the glass.
 */
export const ABYSS = {
  /** Glass top, radius (under the curb's inner edge). */
  glassY: 0.016,
  glassR: 4.46,
  /** Virtual shaft (magic): the pit wall starts under the curb's inner edge. Depth below the glass. */
  shaftR: 4.4,
  depth: 4.2,
  /** Hidden bar bottoms (below the glass and the floor top). */
  barBottom: -0.02,
  curb: { r0: 4.4, r1: 4.95, top: 0.038, blocks: 24, inlay: [4.6, 4.7] as const, ticks: 32 },
  rings: [
    { r0: 1.12, r1: 1.32, blocks: 8 },
    { r0: 2.9, r1: 3.1, blocks: 16 },
  ],
  ringTop: 0.034,
  /** Major spokes run under the hub; minor spokes only cross the outer cells. Both end under the curb. */
  spokes: [
    { count: 8, phase: 0, halfWidth: 0.11, r0: 0.3, r1: 4.46, top: 0.03 },
    { count: 8, phase: Math.PI / 8, halfWidth: 0.055, r0: 3.05, r1: 4.46, top: 0.028 },
  ],
  hub: { r: 0.45, top: 0.032, starR: 0.62, starIn: 0.24, starTop: 0.042 },
  /** Inlay height over its stone top. */
  inlayProud: 0.0025,
} as const;

/** The lattice layout as the magic seam takes it (`opts.lattice`, docs/board/magic.md). Window cells = the gaps. */
export function abyssLatticeLayout() {
  return {
    rings: ABYSS.rings.map((r) => [r.r0, r.r1] as [number, number]),
    hub: ABYSS.hub.r,
    curbIn: ABYSS.curb.r0,
    spokes: ABYSS.spokes.map((s) => ({ count: s.count, phase: s.phase, halfWidth: s.halfWidth, r0: Math.max(s.r0, ABYSS.hub.r), r1: ABYSS.curb.r0 })),
    barDepth: 0.3,
  };
}

const TAU = Math.PI * 2;

/** Gold line half widths: ring top lines, major spoke lines (m). */
const RING_LINE_HALF = 0.022;
const SPOKE_LINE_HALF = 0.026;

/** Spoke block joints (radius m) per spoke family (visible joints only: a spoke runs on under the ring bars). */
const SPOKE_JOINTS: number[][] = [
  [2.1, 3.75],
  [3.82],
];

/** Deterministic 2D value noise in [0, 1] (smooth bilinear over a hashed integer lattice). */
function valueNoise(x: number, z: number): number {
  const h = (i: number, j: number) => {
    let n = (i * 374761393 + j * 668265263) | 0;
    n = Math.imul(n ^ (n >>> 13), 1274126177);
    return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
  };
  const xi = Math.floor(x);
  const zi = Math.floor(z);
  const fx = x - xi;
  const fz = z - zi;
  const sx = fx * fx * (3 - 2 * fx);
  const sz = fz * fz * (3 - 2 * fz);
  const a = h(xi, zi) + (h(xi + 1, zi) - h(xi, zi)) * sx;
  const b = h(xi, zi + 1) + (h(xi + 1, zi + 1) - h(xi, zi + 1)) * sx;
  return a + (b - a) * sz;
}

/** Annular sector polygon (circle-local x, z) from angle a0 to a1. */
function sector(r0: number, r1: number, a0: number, a1: number): Vec2[] {
  const n = Math.max(2, Math.ceil(((a1 - a0) / TAU) * 128));
  const pts: Vec2[] = [];
  for (let i = 0; i <= n; i++) {
    const a = a0 + ((a1 - a0) * i) / n;
    pts.push([Math.cos(a) * r1, Math.sin(a) * r1]);
  }
  for (let i = n; i >= 0; i--) {
    const a = a0 + ((a1 - a0) * i) / n;
    pts.push([Math.cos(a) * r0, Math.sin(a) * r0]);
  }
  return pts;
}

/** A horizontal slab from a polygon in circle-local (x, z), from y0 to y1, bevelled on top and bottom. */
function slab(out: MeshBuilder, poly: Vec2[], y0: number, y1: number, bevel: number, color: number): void {
  // extrudePolygon works in XY and extrudes along Z; rotate -90 deg about X: (u, v, w) -> (u, w, -v)
  const piece = extrudePolygon(poly.map(([x, z]) => [x, -z] as Vec2), { depth: y1 - y0, bevel, bevelSegments: 1, creaseAngle: 35 });
  piece.setColor(color);
  out.append(piece, { position: [0, (y0 + y1) / 2, 0], rotation: [-Math.PI / 2, 0, 0] });
}

/** A radial bar (bevelled box) along angle theta from r0 to r1. */
function radialBar(out: MeshBuilder, theta: number, r0: number, r1: number, halfWidth: number, y0: number, y1: number, bevel: number, color: number): void {
  const rm = (r0 + r1) / 2;
  const box = bevelBox(r1 - r0, y1 - y0, halfWidth * 2, { bevel, segments: 1, style: 'chamfer' });
  box.setColor(color);
  // rotation about Y by -theta points local +X along (cos theta, sin theta) in (x, z)
  out.append(box, { position: [Math.cos(theta) * rm, (y0 + y1) / 2, Math.sin(theta) * rm], rotation: [0, -theta, 0] });
}

/** The nave floor slab palette (nave_bay.py: STONE, 0x4C5592, 0x535CA0, STONE_LIGHT, 0x3F4884). */
const SLAB_COLS = [0x46508c, 0x4c5592, 0x535ca0, 0x6470b0, 0x3f4884];

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A slab colour (sRGB hex) as nave_bay.py's jitter_color(hue 0.02, val 0.15) would pick it. */
function slabColor(rnd: () => number): number {
  const base = SLAB_COLS[Math.floor(rnd() * SLAB_COLS.length)];
  const v = 1 + (rnd() * 2 - 1) * 0.22;
  const h = (rnd() * 2 - 1) * 0.02 * 6; // small hue lean: red vs blue
  const r = Math.min(255, Math.round(((base >> 16) & 255) * v * (1 + h * 0.35)));
  const g = Math.min(255, Math.round(((base >> 8) & 255) * v));
  const b = Math.min(255, Math.round((base & 255) * v * (1 - h * 0.2)));
  return (r << 16) | (g << 8) | b;
}

/** nave_bay.py slab paint: tops x1.12, bevel lips x1.3, lower sides x0.55 (floor 0.7), bottoms x0.5, all x0.74. */
function paintSlab(b: MeshBuilder, top: number): void {
  b.colorBy((v) => {
    let k: number;
    if (v.ny > 0.6) k = 1.12;
    else if (v.ny < -0.6) k = 0.5;
    else k = v.y < top - 0.012 ? 0.55 : 1.3; // lower sides darker than the floor's 0.7: the bars read cut into the floor
    k *= 0.74;
    return [v.color[0] * k, v.color[1] * k, v.color[2] * k, v.color[3]];
  });
}

/** A thin dark crack ribbon lying 1.5 mm over a block top, along a jagged polyline (block-local x, z). */
function crack(b: MeshBuilder, pts: Vec2[], y: number, w: number, color: number): void {
  const ids: number[][] = [];
  for (let i = 0; i < pts.length; i++) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[Math.min(pts.length - 1, i + 1)];
    let dx = p1[0] - p0[0];
    let dz = p1[1] - p0[1];
    const l = Math.hypot(dx, dz) || 1;
    dx /= l;
    dz /= l;
    const hw = (w / 2) * (i === 0 || i === pts.length - 1 ? 0.35 : 1);
    ids.push([
      b.vertex([pts[i][0] - dz * hw, y, pts[i][1] + dx * hw], [0, 1, 0], [0, 0], color),
      b.vertex([pts[i][0] + dz * hw, y, pts[i][1] - dx * hw], [0, 1, 0], [0, 0], color),
    ]);
  }
  // wind every triangle to face +y: (b - a) x (c - a) has y = (bz - az)(cx - ax) - (bx - ax)(cz - az)
  const tri = (a: number, c1: number, c2: number, pa: Vec3, pb: Vec3, pc: Vec3) => {
    const ny = (pb[2] - pa[2]) * (pc[0] - pa[0]) - (pb[0] - pa[0]) * (pc[2] - pa[2]);
    if (ny >= 0) b.triangle(a, c1, c2);
    else b.triangle(a, c2, c1);
  };
  const pos = (i: number, s: number): Vec3 => {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[Math.min(pts.length - 1, i + 1)];
    let dx = p1[0] - p0[0];
    let dz = p1[1] - p0[1];
    const l = Math.hypot(dx, dz) || 1;
    dx /= l;
    dz /= l;
    const hw = (w / 2) * (i === 0 || i === pts.length - 1 ? 0.35 : 1) * (s === 0 ? -1 : 1);
    return [pts[i][0] + dz * hw, y, pts[i][1] - dx * hw];
  };
  for (let i = 0; i + 1 < pts.length; i++) {
    tri(ids[i][0], ids[i + 1][0], ids[i][1], pos(i, 0), pos(i + 1, 0), pos(i, 1));
    tri(ids[i][1], ids[i + 1][0], ids[i + 1][1], pos(i, 1), pos(i + 1, 0), pos(i + 1, 1));
  }
}

/** Darken a colour for a crack floor (x0.45). */
function crackColor(col: number): number {
  const k = 0.45 * 0.74;
  return (Math.round(((col >> 16) & 255) * k) << 16) | (Math.round(((col >> 8) & 255) * k) << 8) | Math.round((col & 255) * k);
}

/** The parts of [a, b] outside every band (each widened by margin). */
function freeSpans(a: number, b: number, bands: [number, number][], margin: number): [number, number][] {
  let spans: [number, number][] = [[a, b]];
  for (const [g0, g1] of bands) {
    const lo = g0 - margin;
    const hi = g1 + margin;
    const next: [number, number][] = [];
    for (const [s0, s1] of spans) {
      if (hi <= s0 || lo >= s1) next.push([s0, s1]);
      else {
        if (lo > s0) next.push([s0, lo]);
        if (hi < s1) next.push([hi, s1]);
      }
    }
    spans = next;
  }
  return spans;
}

/** A tilted annular-sector stone block (absolute r, angle), optionally cracked (never across a gold band). */
function sectorBlock(out: MeshBuilder, rnd: () => number, r0: number, r1: number, a0: number, a1: number, y0: number, y1: number, bevel: number, tilt: number, gold: [number, number][] = []): void {
  const am = (a0 + a1) / 2;
  const rm = (r0 + r1) / 2;
  const cx = Math.cos(am) * rm;
  const cz = Math.sin(am) * rm;
  const col = slabColor(rnd);
  const t = new MeshBuilder();
  slab(t, sector(r0, r1, a0, a1).map(([x, z]) => [x - cx, z - cz] as Vec2), y0, y1, bevel, col);
  paintSlab(t, y1);
  if (rnd() < 0.5) {
    // across the block, inner edge to outer edge, near the middle angle; it stops 12 mm short of every gold band (the
    // block tilts, the gold does not: a crack crossing an inlay could rise over it)
    const ac = am + (rnd() - 0.5) * (a1 - a0) * 0.5;
    for (const [s0, s1] of freeSpans(r0 + bevel * 0.6, r1 - bevel * 0.6, gold, 0.012)) {
      if (s1 - s0 < 0.05) continue;
      const pts: Vec2[] = [];
      for (let i = 0; i <= 3; i++) {
        const r = s0 + ((s1 - s0) * i) / 3;
        const a = ac + (rnd() - 0.5) * (0.07 / rm) * 1.6;
        pts.push([Math.cos(a) * r - cx, Math.sin(a) * r - cz]);
      }
      crack(t, pts, y1 + 0.0015, 0.02, crackColor(col));
    }
  }
  out.append(t, { position: [cx, 0, cz], rotation: [(rnd() * 2 - 1) * tilt, 0, (rnd() * 2 - 1) * tilt] });
}

/** A tilted radial spoke block (bevelled box) along theta from r0 to r1, optionally cracked across its width. */
function spokeBlock(out: MeshBuilder, rnd: () => number, theta: number, r0: number, r1: number, halfWidth: number, y0: number, y1: number, bevel: number, tilt: number, goldHalf = 0): void {
  const rm = (r0 + r1) / 2;
  const col = slabColor(rnd);
  const t = new MeshBuilder();
  const box = bevelBox(r1 - r0, y1 - y0, halfWidth * 2, { bevel, segments: 1, style: 'chamfer' }).setColor(col);
  t.append(box, { position: [0, (y0 + y1) / 2, 0], rotation: [0, -theta, 0] });
  paintSlab(t, y1);
  if (rnd() < 0.5 && r1 - r0 > 0.4) {
    // across the bar at a random point along it (bar-local u along the bar, v across), a slight zig-zag
    const u = (rnd() - 0.5) * (r1 - r0) * 0.6;
    const gold: [number, number][] = goldHalf > 0 ? [[-goldHalf, goldHalf]] : [];
    for (const [s0, s1] of freeSpans(-halfWidth + bevel * 0.6, halfWidth - bevel * 0.6, gold, 0.01)) {
      if (s1 - s0 < 0.03) continue;
      const pts: Vec2[] = [];
      for (let i = 0; i <= 2; i++) {
        const v = s0 + ((s1 - s0) * i) / 2;
        const uu = u + (rnd() - 0.5) * 0.03;
        pts.push([Math.cos(theta) * uu - Math.sin(theta) * v, Math.sin(theta) * uu + Math.cos(theta) * v]);
      }
      crack(t, pts, y1 + 0.0015, 0.016, crackColor(col));
    }
  }
  out.append(t, { position: [Math.cos(theta) * rm, 0, Math.sin(theta) * rm], rotation: [(rnd() * 2 - 1) * tilt, 0, (rnd() * 2 - 1) * tilt] });
}

export interface AbyssParts {
  /** Carved stone: curb blocks, ring blocks, spokes, hub. Nave stone material (outlined). */
  stone: MeshBuilder;
  /** Gold inlays: curb ring + ticks, ring lines, major spoke lines, the compass boss. */
  gold: MeshBuilder;
  /** The glass disc (the magic core draws the shaft into it). Dark indigo vertex colour, uv = local (x, z) m. */
  glass: MeshBuilder;
}

export function buildAbyss(): AbyssParts {
  const A = ABYSS;
  const stone = new MeshBuilder();
  const gold = new MeshBuilder();
  const yb = A.barBottom;

  // Every stone block follows the nave floor slab recipe (tools/blender/dungeon/nave_bay.py "Floor"): a colour from the
  // slab palette with value/hue jitter, x0.74, light bevel lips over dark lower sides, a slight random tilt, and a
  // crack on half the blocks (a dark ribbon as wide as the floor's 22 mm boolean groove). Lead, 5A gate: "carved stone, not
  // smooth blue plastic". Tilts stay small so the gold inlays keep their seat (2.5 mm proud).
  const rnd = mulberry32(6502);
  const curbJ = 0.012 / ((A.curb.r0 + A.curb.r1) / 2);
  // --- Curb ring: 24 dressed blocks with 12 mm joints ---
  const c = A.curb;
  for (let k = 0; k < c.blocks; k++) {
    const a0 = (k / c.blocks) * TAU + curbJ / 2 + 0.07; // offset: joints off the compass axes
    const a1 = ((k + 1) / c.blocks) * TAU - curbJ / 2 + 0.07;
    sectorBlock(stone, rnd, c.r0, c.r1, a0, a1, yb, c.top, 0.014, 0.0028, [[c.inlay[0], 4.92]]); // inlay ring + ticks
  }
  // --- Ring bars: blocks with joints placed between the spokes ---
  for (const r of A.rings) {
    const j = 0.01 / ((r.r0 + r.r1) / 2);
    for (let k = 0; k < r.blocks; k++) {
      const a0 = (k / r.blocks) * TAU + j / 2 + Math.PI / 16;
      const a1 = ((k + 1) / r.blocks) * TAU - j / 2 + Math.PI / 16;
      sectorBlock(stone, rnd, r.r0, r.r1, a0, a1, yb, A.ringTop, 0.011, 0.0025, [[(r.r0 + r.r1) / 2 - RING_LINE_HALF, (r.r0 + r.r1) / 2 + RING_LINE_HALF]]);
    }
  }
  // --- Spokes (below the ring tops, so the rings run over them): dressed blocks whose chamfered ends meet in a V joint
  // (2 mm apart, so no glass shows between them) ---
  A.spokes.forEach((s, si) => {
    const cuts = [s.r0, ...SPOKE_JOINTS[si].filter((x) => x > s.r0 && x < s.r1), s.r1];
    for (let k = 0; k < s.count; k++) {
      const th = s.phase + (k / s.count) * TAU;
      for (let q = 0; q + 1 < cuts.length; q++) {
        spokeBlock(stone, rnd, th, cuts[q] + 0.001, cuts[q + 1] - 0.001, s.halfWidth, yb, s.top, si === 0 ? 0.012 : 0.008, 0.002, si === 0 ? SPOKE_LINE_HALF : 0);
      }
    }
  });
  // --- Hub: a 16-sided stone disc under the compass boss (no tilt: the boss sits on it) ---
  {
    const pts: Vec2[] = [];
    for (let i = 0; i < 16; i++) {
      const a = (i / 16) * TAU + Math.PI / 16;
      pts.push([Math.cos(a) * A.hub.r, Math.sin(a) * A.hub.r]);
    }
    const t = new MeshBuilder();
    slab(t, pts, yb, A.hub.top, 0.012, slabColor(rnd));
    paintSlab(t, A.hub.top);
    stone.append(t);
  }
  // a slow value noise across the blocks (vertex colours: it shows on the long curb arcs and between block ends)
  stone.colorBy((v) => {
    const n = valueNoise(v.x * 1.7 + 3.1, v.z * 1.7 + 7.7) * 0.65 + valueNoise(v.x * 5.3 + 1.3, v.z * 5.3 + 4.9) * 0.35;
    const k = 0.88 + 0.24 * n;
    return [v.color[0] * k, v.color[1] * k, v.color[2] * k, v.color[3]];
  });

  // --- Gold: inlays stand 2.5 mm proud of their stone tops ---
  const gp = A.inlayProud;
  // curb inlay ring (8 sectors)
  for (let k = 0; k < 8; k++) {
    slab(gold, sector(c.inlay[0], c.inlay[1], (k / 8) * TAU, ((k + 1) / 8) * TAU), c.top - 0.004, c.top + gp, 0.0015, PALETTE.gold);
  }
  // curb compass ticks: long at the 8 spoke axes, short between
  for (let k = 0; k < c.ticks; k++) {
    const th = (k / c.ticks) * TAU;
    const major = k % 4 === 0;
    radialBar(gold, th, major ? 4.71 : 4.74, major ? 4.92 : 4.86, major ? 0.024 : 0.012, c.top - 0.004, c.top + gp, 0.0015, PALETTE.gold);
  }
  // ring top lines
  for (const r of A.rings) {
    const rc = (r.r0 + r.r1) / 2;
    for (let k = 0; k < 8; k++) {
      slab(gold, sector(rc - RING_LINE_HALF, rc + RING_LINE_HALF, (k / 8) * TAU, ((k + 1) / 8) * TAU), A.ringTop - 0.004, A.ringTop + gp, 0.0015, PALETTE.gold);
    }
  }
  // major spoke lines (from the boss tips to the curb)
  {
    const s = A.spokes[0];
    for (let k = 0; k < s.count; k++) {
      const th = s.phase + (k / s.count) * TAU;
      radialBar(gold, th, A.hub.starR - 0.04, c.r0, SPOKE_LINE_HALF, s.top - 0.004, s.top + gp, 0.0015, PALETTE.gold);
    }
  }
  // the compass boss: an 8-point star whose points run on into the major spokes
  {
    const pts: Vec2[] = [];
    for (let i = 0; i < 16; i++) {
      const a = (i / 16) * TAU;
      const r = i % 2 === 0 ? A.hub.starR : A.hub.starIn;
      pts.push([Math.cos(a) * r, Math.sin(a) * r]);
    }
    slab(gold, pts, A.hub.top - 0.006, A.hub.starTop, 0.006, PALETTE.gold);
    // a small raised centre disc
    const disc: Vec2[] = [];
    for (let i = 0; i < 24; i++) {
      const a = (i / 24) * TAU;
      disc.push([Math.cos(a) * 0.1, Math.sin(a) * 0.1]);
    }
    slab(gold, disc, A.hub.starTop - 0.004, A.hub.starTop + 0.008, 0.004, PALETTE.gold);
  }
  // gold: bevels and sides a shade deeper, tops bright
  gold.colorBy((v) => {
    if (v.ny > 0.9) return undefined;
    const d = 0.62;
    return [v.color[0] * d, v.color[1] * d * 0.95, v.color[2] * d * 0.85, v.color[3]];
  });

  // --- Glass disc (128-gon fan) ---
  const glass = new MeshBuilder();
  {
    const seg = 128;
    const col = 0x141a3a;
    const centre = glass.vertex([0, A.glassY, 0], [0, 1, 0], [0, 0], col);
    const ring: number[] = [];
    for (let i = 0; i < seg; i++) {
      const a = (i / seg) * TAU;
      const x = Math.cos(a) * A.glassR;
      const z = Math.sin(a) * A.glassR;
      ring.push(glass.vertex([x, A.glassY, z], [0, 1, 0], [x, z], col));
    }
    for (let i = 0; i < seg; i++) {
      // CCW seen from +Y: centre, next, this (x right, z toward the viewer below)
      glass.triangle(centre, ring[(i + 1) % seg], ring[i]);
    }
  }
  return { stone, gold, glass };
}
