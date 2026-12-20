import { MeshBuilder, arch, bevelBox, gradient, jitterPartColors, makeRng, type Vec3 } from '../../../geometry/kit/index.ts';
import { PALETTE } from '../../../look/palette';

/**
 * Crystal Nave shell kit (owner: architecture). Dungeon-local coordinates (DUNGEON_ORIGIN = 0).
 * The nave room keeps the wave-1 footprint (x 7..25, z -10..-42, floor -4.5); the shell now runs north to
 * z -5.4 and encloses the stair gallery that descends from the vestibule doorway along the north end.
 * Design note: side-session-notes/.../architecture-nave-design.md.
 */
export const NAVE = {
  floorY: -4.5,
  x0: 7,
  x1: 25,
  cx: 16,
  zNorth: -5.4,
  zSouth: -42,
  /** Wall top = bay kit VAULT (11.5 above the floor). */
  wallTop: 7.0,
  vaultPointed: 0.58,
  bayZ: [-16.25, -22.75, -29.25, -35.75],
  bayLen: 6.5,
  bayN: -13,
  bayS: -39,
  /** zS = nave face of the parapet; the treads stop at zS + parapet (the ramp collider reaches z -11.4). */
  stair: { x0: 4.4, x1: 14.6, steps: 10, rise: 0.45, zN: -5.4, zS: -11.9, parapet: 0.45 },
  /** Bay kit floor top above floorY (nave_bay.py TOP): loose flagstones match it. */
  floorTop: 0.065,
  /** Tunnel from the vestibule doorway to the nave's west wall: x0 = its west end wall face (behind the
   *  vestibule's right wall, backing x 3.44..3.52), spanning the stair width. */
  tunnel: { x0: 3.92, x1: 7, cz: -8.425, span: 6.05, spring: 2.0, pointed: 0.6 },
  /** Sanctum opening in the south wall (apex y 2.5, under the old sanctum lintel). M3 rebuilds it. */
  southArch: { cx: 16, span: 6, spring: -1.05, pointed: 0.6 },
  /** Vestibule right-hand doorway (round), dungeon-local: VEST.door. */
  hallDoor: { cz: -8.5, r: 2.65, spring: 0.32 },
} as const;

/** Stone colours, matched to the Blender bay kit (tools/blender/dungeon/nave_bay.py, dkit.py). */
export const NAVE_STONE = {
  wall: PALETTE.dungeonStoneLight,
  /** Dressed stone (arch rings, corbels, coping): the kit's roll / capital colour. */
  dress: 0x6e77ba,
  dark: PALETTE.dungeonStone,
  deep: PALETTE.dungeonDeep,
  indigo: PALETTE.dungeonIndigo,
  grout: 0x161b40,
  /** Wall block colours (kit stone_cols). */
  blocks: [PALETTE.dungeonStone, PALETTE.dungeonStone, PALETTE.dungeonStoneLight, 0x525c9c, 0x4a4f90, 0x5b5aa0],
  /** Floor slab colours (kit floor). */
  slabs: [PALETTE.dungeonStone, 0x4c5592, 0x535ca0, PALETTE.dungeonStoneLight, 0x3f4884],
} as const;
const STONE = NAVE_STONE;

/** The kit's painted relief (dkit.paint_block): lighter tops, darker undersides, light bevel edges. */
export function paintBlock(b: MeshBuilder, top = 1.18, bottom = 0.72, edge = 1.32): MeshBuilder {
  return b.colorBy((v) => {
    let k = 1;
    if (v.ny > 0.6) k *= top;
    else if (v.ny < -0.6) k *= bottom;
    if (Math.max(Math.abs(v.nx), Math.abs(v.ny), Math.abs(v.nz)) < 0.97) k *= edge;
    return [v.color[0] * k, v.color[1] * k, v.color[2] * k, v.color[3]];
  });
}

/** Top of a pointed opening (span, pointedness, springline) at offset d from its centre; -1 outside. */
export function pointedTopAt(d: number, span: number, pointed: number, spring: number): number {
  const h = span / 2;
  const ad = Math.abs(d);
  if (ad > h) return -1;
  const R = span * pointed;
  const c = h - R;
  return spring + Math.sqrt(Math.max(0, R * R - (ad - c) * (ad - c)));
}

/** Half width of a pointed opening at height y (widest below the springline); 0 above the apex. */
export function pointedHalfWidthAt(y: number, span: number, pointed: number, spring: number): number {
  const h = span / 2;
  if (y <= spring) return h;
  const R = span * pointed;
  const c = h - R;
  const dy = y - spring;
  if (dy >= R) return 0;
  return Math.max(0, c + Math.sqrt(R * R - dy * dy));
}

/** Nave vault height at x (pointed, springs from the wall top). */
export function naveVaultY(x: number): number {
  const t = pointedTopAt(x - NAVE.cx, NAVE.x1 - NAVE.x0, NAVE.vaultPointed, NAVE.wallTop);
  return t < 0 ? NAVE.wallTop : t;
}

/** Top of stair tread i (0 = top step). The ramp collider passes through each tread's middle. */
export function stepTop(i: number): number {
  return -NAVE.stair.rise * (i + 0.5);
}
export function stepTopAtX(x: number): number {
  const s = NAVE.stair;
  if (x <= s.x0) return 0;
  if (x >= s.x1) return NAVE.floorY;
  const i = Math.min(s.steps - 1, Math.floor((x - s.x0) / ((s.x1 - s.x0) / s.steps)));
  return stepTop(i);
}

// ---------------------------------------------------------------------------------------------
// Masonry wall: ashlar courses, blocks cut to openings, dark backing (strips leave openings free)
// ---------------------------------------------------------------------------------------------

export interface MasonrySpec {
  axis: 'x' | 'z';
  u0: number;
  u1: number;
  /** Coordinate of the visible face on the other horizontal axis. */
  plane: number;
  /** Normal sign into the room along that axis. */
  facing: 1 | -1;
  y0: number;
  yTop: (u: number) => number;
  seed: number;
  pitch?: number;
  len?: [number, number];
  depth?: number;
  /** Keep-intervals of a block [ua, ub] in course [ya, yb] (cut around an opening). */
  clip?: (ua: number, ub: number, ya: number, yb: number) => [number, number][];
  /** Opening top at u (null = no opening here): the backing leaves it free. */
  opening?: (u: number) => number | null;
  /** Default true. False for a free-standing wall seen from both sides (the parapet). */
  backing?: boolean;
  /** Bottom of the backing at u (default y0); e.g. above a stair. */
  backingBottom?: (u: number) => number;
}

export function masonry(out: MeshBuilder, w: MasonrySpec): void {
  const rng = makeRng(w.seed);
  const pitch = w.pitch ?? 0.62;
  const [lmin, lmax] = w.len ?? [0.9, 1.7];
  const depth = w.depth ?? 0.45;
  const blocks = new MeshBuilder();
  const yMax = Math.max(...[0, 0.25, 0.5, 0.75, 1].map((t) => w.yTop(w.u0 + (w.u1 - w.u0) * t)));
  let y = w.y0;
  let row = 0;
  while (y < yMax - 0.05) {
    const yb = y + pitch * (0.92 + 0.16 * rng());
    const hh = yb - y;
    let u = w.u0 - (row % 2) * rng.range(0.3, 0.7);
    while (u < w.u1 - 0.02) {
      let len = rng.range(lmin, lmax);
      if (w.u1 - (u + len) < 0.4) len = w.u1 - u;
      const ua = Math.max(u, w.u0);
      const ub = Math.min(u + len, w.u1);
      u += len;
      if (ub - ua < 0.15) continue;
      for (const [ca, cb] of w.clip ? w.clip(ua, ub, y, yb) : [[ua, ub] as [number, number]]) {
        if (cb - ca < 0.12) continue;
        // the top course is cut to the profile; a sliver under 0.15 m joins the course below
        const top = Math.max(w.yTop(ca + 0.01), w.yTop(cb - 0.01), w.yTop((ca + cb) / 2));
        if (top - y < 0.15) continue;
        const h = top - yb < 0.15 ? top - y : hh;
        const inset = rng.range(0, 0.04);
        const blk = bevelBox(cb - ca - 0.03, h - 0.03, depth, { bevel: 0.06, segments: 1 });
        blk.setColor(rng() < 0.06 ? STONE.dress : rng.pick(STONE.blocks));
        paintBlock(blk, 1.22, 0.7, 1.38);
        const uc = (ca + cb) / 2;
        const nOff = w.plane - w.facing * (depth / 2 + inset);
        const pos: Vec3 = w.axis === 'z' ? [nOff, y + h / 2, uc] : [uc, y + h / 2, nOff];
        // the block's length runs along the wall: turn it a quarter for walls along z
        const yaw = w.axis === 'z' ? Math.PI / 2 : 0;
        blocks.append(blk, { position: pos, rotation: [rng.spread(0.006), yaw + rng.spread(0.006), rng.spread(0.006)] });
      }
    }
    y = yb;
    row++;
  }
  jitterPartColors(blocks, { hue: 0.02, saturation: 0.08, value: 0.16, seed: w.seed + 3 });
  // darker toward the floor: grounding
  gradient(blocks, { stops: [[0, 0xb4b8d4], [0.25, 0xffffff], [1, 0xffffff]], axis: 'y', mode: 'multiply' });
  out.append(blocks);
  if (w.backing === false) return;

  // backing (no bevel: flush strips), 0.25 m columns where an opening or a stepped bottom exists
  const bn = w.plane - w.facing * (depth + 0.06);
  const slab = (ua: number, ub: number, y0: number, y1: number) => {
    if (y1 - y0 < 0.05 || ub - ua < 0.01) return;
    const back = bevelBox(ub - ua, y1 - y0, 0.08, { bevel: 0 }).setColor(STONE.deep);
    const uc = (ua + ub) / 2;
    const yc = (y0 + y1) / 2;
    out.append(back, { position: w.axis === 'z' ? [bn, yc, uc] : [uc, yc, bn], rotation: w.axis === 'z' ? [0, Math.PI / 2, 0] : [0, 0, 0] });
  };
  const a0 = w.u0 - 0.3;
  const a1 = w.u1 + 0.3;
  const n = Math.ceil((a1 - a0) / 0.25);
  const st = (a1 - a0) / n;
  const range = (k: number): [number, number] => {
    const ua = a0 + k * st;
    const samples = [ua, ua + st * 0.5, ua + st];
    const tops = w.opening ? samples.map((s) => w.opening!(s)).filter((t): t is number => t !== null) : [];
    const open = tops.length ? Math.max(...tops) : null;
    const bot = w.backingBottom ? Math.min(...samples.map((s) => w.backingBottom!(s))) : w.y0 - 0.2;
    const top = Math.max(...samples.map((s) => w.yTop(Math.min(Math.max(s, w.u0), w.u1)))) + 0.25;
    return [open !== null ? Math.max(open, bot) : bot, top];
  };
  for (let i = 0; i < n; ) {
    const [b0, t0] = range(i);
    let j = i + 1;
    while (j < n) {
      const [b1, t1] = range(j);
      if (Math.abs(b1 - b0) > 1e-6 || Math.abs(t1 - t0) > 1e-6) break;
      j++;
    }
    slab(a0 + i * st, a0 + j * st, b0, t0);
    i = j;
  }
}

/** Clip helper: cut blocks around a pointed opening centred at uc (blocks stop at its widest point in the course). */
export function clipPointed(uc: number, span: number, pointed: number, spring: number, margin = 0.06) {
  return (ua: number, ub: number, ya: number): [number, number][] => {
    const e = pointedHalfWidthAt(ya, span, pointed, spring);
    if (e <= 0) return [[ua, ub]];
    const ee = e + margin;
    const keep: [number, number][] = [];
    if (ua < uc - ee) keep.push([ua, Math.min(ub, uc - ee)]);
    if (ub > uc + ee) keep.push([Math.max(ua, uc + ee), ub]);
    return keep;
  };
}

// ---------------------------------------------------------------------------------------------
// Smooth pointed barrel vault (one surface, vertex-colour gradient; the ribs carry the stone detail)
// ---------------------------------------------------------------------------------------------

export interface BarrelSpec {
  /** Axis the barrel runs along. */
  axis: 'x' | 'z';
  a0: number;
  a1: number;
  /** Cross-section centre on the other horizontal axis, span, pointedness, springline. */
  c: number;
  span: number;
  pointed: number;
  spring: number;
  /** Colour at the springline and at the crown (display sRGB). */
  colors: [number, number];
  segments?: number;
  lengthSegments?: number;
}

export function pointedBarrel(b: BarrelSpec): MeshBuilder {
  const out = new MeshBuilder();
  const seg = b.segments ?? 40;
  const lseg = b.lengthSegments ?? Math.max(1, Math.round(Math.abs(b.a1 - b.a0) / 3));
  const h = b.span / 2;
  const R = b.span * b.pointed;
  const c = h - R;
  // cross-section from one springline over the apex to the other (offset s in [-h, h])
  const prof: { s: number; y: number; t: number }[] = [];
  const apexY = Math.sqrt(Math.max(0, R * R - c * c));
  for (let i = 0; i <= seg; i++) {
    const s = -h + (2 * h * i) / seg;
    const ad = Math.abs(s);
    const y = Math.sqrt(Math.max(0, R * R - (ad - c) * (ad - c)));
    prof.push({ s, y: b.spring + y, t: y / Math.max(apexY, 1e-3) });
  }
  const lerpCol = (t: number): [number, number, number, number] => {
    const ca = [(b.colors[0] >> 16) & 255, (b.colors[0] >> 8) & 255, b.colors[0] & 255];
    const cb = [(b.colors[1] >> 16) & 255, (b.colors[1] >> 8) & 255, b.colors[1] & 255];
    const k = Math.pow(t, 0.8);
    const srgb = ca.map((v, i) => (v + (cb[i] - v) * k) / 255);
    const lin = srgb.map((v) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
    return [lin[0], lin[1], lin[2], 1];
  };
  const idx: number[][] = [];
  for (let j = 0; j <= lseg; j++) {
    const a = b.a0 + ((b.a1 - b.a0) * j) / lseg;
    const row: number[] = [];
    for (const p of prof) {
      const pos: Vec3 = b.axis === 'z' ? [b.c + p.s, p.y, a] : [a, p.y, b.c + p.s];
      row.push(out.vertex(pos, [0, -1, 0], [p.s, a], lerpCol(p.t)));
    }
    idx.push(row);
  }
  for (let j = 0; j < lseg; j++) {
    for (let i = 0; i < seg; i++) out.quad(idx[j][i], idx[j][i + 1], idx[j + 1][i + 1], idx[j + 1][i]);
  }
  out.computeNormals();
  // the surface must face down/inward: flip if the first normal points up
  if (out.getNormal(idx[0][Math.floor(seg / 2)])[1] > 0) out.flipWinding();
  return out;
}

/** Transverse rib (thick pointed ring of stones) whose outer face meets a barrel of `span` at `spring`. */
export function transverseRib(axis: 'x' | 'z', at: number, c: number, span: number, pointed: number, spring: number, seed: number, thickness = 0.7, depth = 0.6): MeshBuilder {
  const inner = span - 2 * thickness;
  const pIn = (span * pointed - thickness) / inner;
  const ring = arch({ span: inner, style: 'pointed', pointedness: pIn, thickness, depth, stones: 23, gap: 0.03, bevel: 0.06, arcSamples: 3 });
  ring.setColor(STONE.dress);
  jitterPartColors(ring, { value: 0.12, seed });
  const out = new MeshBuilder();
  out.append(ring, axis === 'z' ? { position: [c, spring, at] } : { position: [at, spring, c], rotation: [0, Math.PI / 2, 0] });
  return out;
}

// ---------------------------------------------------------------------------------------------
// Flagstones (rows of slabs on a dark bed); optional cut-out rectangles
// ---------------------------------------------------------------------------------------------

export function flagstones(x0: number, x1: number, z0: number, z1: number, y: number, seed: number, skip?: (x: number, z: number) => boolean): MeshBuilder {
  const out = new MeshBuilder();
  const rng = makeRng(seed);
  const zA = Math.min(z0, z1);
  const zB = Math.max(z0, z1);
  // like the bay kit floor: columns 1.0-1.45 m across x, slabs 0.9-1.7 m along z, staggered
  let x = x0;
  while (x < x1 - 0.05) {
    let w = rng.range(1.0, 1.45);
    if (x + w > x1 - 0.35) w = x1 - x;
    let z = zA - rng.range(0, 0.6);
    while (z < zB - 0.02) {
      const L = rng.range(0.9, 1.7);
      const za = Math.max(z, zA);
      const zb = Math.min(z + L, zB);
      z += L;
      if (zb - za < 0.15) continue;
      if (skip?.(x + w / 2, (za + zb) / 2)) continue;
      const slab = bevelBox(w - 0.05, 0.12, zb - za - 0.05, { bevel: 0.035, segments: 1 });
      slab.setColor(rng.pick(STONE.slabs));
      paintBlock(slab, 1.25, 0.68, 1.4);
      out.append(slab, { position: [x + w / 2, y - 0.06 + rng.range(0, 0.012), (za + zb) / 2], rotation: [rng.spread(0.006), rng.spread(0.015), rng.spread(0.006)] });
    }
    x += w;
  }
  jitterPartColors(out, { hue: 0.02, saturation: 0.08, value: 0.15, seed: seed + 1 });
  const bed = bevelBox(x1 - x0, 0.1, zB - zA, { bevel: 0 }).setColor(STONE.grout);
  out.append(bed, { position: [(x0 + x1) / 2, y - 0.1, (zA + zB) / 2] });
  return out;
}

// ---------------------------------------------------------------------------------------------
// Stair gallery: treads, the stepped stair mass with a parapet on the nave side, coping
// ---------------------------------------------------------------------------------------------

export function stairGallery(seed: number): MeshBuilder {
  const out = new MeshBuilder();
  const s = NAVE.stair;
  const run = (s.x1 - s.x0) / s.steps;
  const parapetD = s.parapet;
  const zIn = s.zS + parapetD; // treads stop at the parapet
  const rng = makeRng(seed);
  for (let i = 0; i < s.steps; i++) {
    const xa = s.x0 + i * run;
    const top = stepTop(i);
    // tread: two slabs across the width (a seam reads as stone), nosing overhang
    const w = s.zN - zIn;
    const split = rng.range(0.4, 0.6);
    for (const [za, zb] of [[zIn, zIn + w * split], [zIn + w * split, s.zN]] as const) {
      const tread = bevelBox(run + 0.04, 0.16, Math.abs(zb - za) - 0.03, { bevel: 0.04, segments: 1 });
      tread.setColor(rng() < 0.3 ? STONE.dress : STONE.wall);
      out.append(tread, { position: [xa + run / 2 - 0.02, top - 0.08, (za + zb) / 2] });
    }
    // riser mass down to the step below (dark): keeps the stair solid from above
    const riserH = s.rise + 0.2;
    out.append(bevelBox(run, riserH, Math.abs(s.zN - zIn), { bevel: 0 }).setColor(STONE.dark), { position: [xa + run / 2, top - 0.16 - riserH / 2, (s.zN + zIn) / 2] });
  }
  jitterPartColors(out, { value: 0.14, seed: seed + 2 });
  // stair side wall + parapet (seen from the nave and from the stairs): ashlar from the nave floor to tread + 0.95,
  // blocks cut at every step edge so each step's courses stop under its coping
  const edges = Array.from({ length: s.steps + 1 }, (_, k) => s.x0 + k * run);
  masonry(out, {
    axis: 'x', u0: 7, u1: s.x1, plane: s.zS, facing: -1, y0: NAVE.floorY, seed: seed + 5, pitch: 0.5, len: [0.7, 1.3], depth: parapetD,
    backing: false,
    yTop: (x) => stepTopAtX(x) + 0.95,
    clip: (ua, ub) => {
      const cuts = [ua, ...edges.filter((e) => e > ua + 0.01 && e < ub - 0.01), ub];
      return cuts.slice(1).map((b, k) => [cuts[k], b] as [number, number]);
    },
  });
  // newel post at the foot of the stairs
  const newel = bevelBox(0.62, 1.35, parapetD + 0.16, { bevel: 0.06, segments: 1 }).setColor(STONE.dress);
  out.append(newel, { position: [s.x1 + 0.2, NAVE.floorY + 0.675, s.zS + parapetD / 2] });
  out.append(bevelBox(0.78, 0.16, parapetD + 0.3, { bevel: 0.05, segments: 1 }).setColor(STONE.dress), { position: [s.x1 + 0.2, NAVE.floorY + 1.43, s.zS + parapetD / 2] });
  // coping: one sloped capstone per step, light dressed stone
  for (let i = 0; i < s.steps; i++) {
    const xa = s.x0 + i * run;
    if (xa + run < 7) continue;
    const cap = bevelBox(run + 0.02, 0.14, parapetD + 0.12, { bevel: 0.04, segments: 1 }).setColor(STONE.dress);
    out.append(cap, { position: [xa + run / 2, stepTop(i) + 0.95 + 0.07, s.zS + parapetD / 2] });
  }
  return out;
}
