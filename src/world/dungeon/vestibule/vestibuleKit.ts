import {
  MeshBuilder,
  arch,
  bevelBox,
  ellipsePath,
  extrudePolygon,
  gradient,
  jitterPartColors,
  lathe,
  makeRng,
  stadiumPath,
  sweep,
  type Rng,
  type Vec3,
} from '../../../geometry/kit/index.ts';
import { PALETTE } from '../../../look/palette';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { PORTAL_ARCH } from '../../meadow/landmarks/portalArchSpec';

/**
 * Vestibule geometry (owner: architecture). Local space = DUNGEON_ORIGIN; floor y = 0; the exit portal quad
 * sits at z = 0.05 facing -Z into the room. The corridor runs to the far wall at z = -12 and opens on the
 * right (+X) between z = -5.6 and -11.4 into the stairs down to the nave (CrystalNave.ts, x >= 4.8).
 * Walkable boxes (frozen, DungeonWorld.ts): corridor x +-2.4, z -11.4..0.5; landing x -2.4..5, z -11.4..-5.6.
 */
export const VEST = {
  halfW: 3.0,
  /** Springline of the pointed barrel vault. */
  spring: 3.4,
  vaultPointed: 0.52,
  zNear: 0.62,
  zFar: -12.0,
  /** Right-hand doorway to the stairs (round arch in the plane x = doorX). */
  door: { cz: -8.5, span: 5.3, spring: 0.32, x: 3.1 },
  /** Far-wall crystal grotto (pointed arch). */
  alcove: { span: 3.6, spring: 2.2, pointed: 0.7, back: -13.7 },
  /** Floor medallion at the crossing. */
  medallion: { z: -8.5, r: 1.15 },
} as const;

/**
 * 4A grate (seam docs/board/magic.md "4A"): on the axis from the floor joint z -5.744 to the gold conduit's medallion
 * end (-7.30). Bronze frame `rim` wide, outer half width `outer`, top +`top`; the first flagstone each side of the rows
 * it crosses starts at x `trim` instead of 0.10 (the cut strips come back as `vest-grate-fill` while sixA is OFF).
 */
export const VEST_GRATE = { z0: -5.744, z1: -7.3, outer: 0.3, rim: 0.05, top: 0.006, trim: 0.31 } as const;

const VAULT_SPAN = VEST.halfW * 2;
const VAULT_R = VAULT_SPAN * VEST.vaultPointed;

/** Intrados height of the vault at x (pointed arch, kit convention). */
export function vaultY(x: number): number {
  const ax = Math.min(Math.abs(x), VEST.halfW);
  const c = VEST.halfW - VAULT_R; // centre of the arc for the side |x| is on (mirrored)
  return VEST.spring + Math.sqrt(Math.max(0, VAULT_R * VAULT_R - (ax - c) * (ax - c)));
}

function pointedTop(x: number, span: number, pointed: number, spring: number): number {
  const R = span * pointed;
  const h = span / 2;
  const ax = Math.abs(x);
  if (ax >= h) return spring;
  const c = h - R;
  return spring + Math.sqrt(Math.max(0, R * R - (ax - c) * (ax - c)));
}

/** Top of the alcove opening at x (pointed). */
export function alcoveTop(x: number): number {
  return pointedTop(x, VEST.alcove.span, VEST.alcove.pointed, VEST.alcove.spring);
}

// ---------------------------------------------------------------------------------------------
// Stone: walls, vault, ribs, floor, alcove (one merged builder, vertex colours = albedo)
// ---------------------------------------------------------------------------------------------

const STONE = {
  wall: PALETTE.dungeonStoneLight,
  dress: PALETTE.stoneCool,
  dark: PALETTE.dungeonStone,
  deep: PALETTE.dungeonDeep,
  indigo: PALETTE.dungeonIndigo,
};

interface WallSpec {
  /** Horizontal axis the wall runs along. */
  axis: 'x' | 'z';
  u0: number;
  u1: number;
  /** Coordinate of the visible face on the other horizontal axis. */
  plane: number;
  /** Normal sign (into the room) along that other axis. */
  facing: 1 | -1;
  yTop: (u: number) => number;
  /** Skip a block (u range, y range). */
  skip?: (ua: number, ub: number, ya: number, yb: number) => boolean;
  /** Cut a block to the u-intervals that stay outside an opening (blocks fit the arch instead of leaving holes). */
  clip?: (ua: number, ub: number, ya: number, yb: number) => [number, number][];
  /** Top of an opening at u (-1 = no opening): the backing slab leaves the opening free. */
  opening?: (u: number) => number;
  seed: number;
}

const BLOCK_DEPTH = 0.42;

function addWall(out: MeshBuilder, w: WallSpec): void {
  const rng = makeRng(w.seed);
  const blocks = new MeshBuilder();
  const yMax = Math.max(w.yTop(w.u0), w.yTop(w.u1), w.yTop((w.u0 + w.u1) / 2));
  // course heights: equal to the springline over the first courses, then continue at the same pitch
  const courses = Math.round(VEST.spring / 0.49);
  const pitch = VEST.spring / courses;
  let y = 0;
  let row = 0;
  while (y < yMax - 0.05) {
    // exact courses up to the springline (the vault feet sit on it), varied courses above
    const yb = row < courses ? (row + 1) * pitch : y + pitch * (0.9 + 0.2 * rng());
    const hh = yb - y;
    let u = w.u0 - (row % 2) * rng.range(0.2, 0.5);
    while (u < w.u1 - 0.02) {
      let len = rng.range(0.62, 1.25);
      if (w.u1 - (u + len) < 0.3) len = w.u1 - u;
      const ua = Math.max(u, w.u0);
      const ub = Math.min(u + len, w.u1);
      u += len;
      if (ub - ua < 0.12) continue;
      if (y > Math.max(w.yTop(ua), w.yTop(ub)) + 0.05) continue;
      if (w.skip?.(ua, ub, y, yb)) continue;
      for (const [ca, cb] of w.clip ? w.clip(ua, ub, y, yb) : [[ua, ub] as [number, number]]) {
        if (cb - ca < 0.1) continue;
        const inset = rng.range(0, 0.035);
        const depth = BLOCK_DEPTH;
        const blk = bevelBox(cb - ca - 0.025, hh - 0.025, depth, { bevel: 0.05, segments: 2, seed: w.seed * 977 + blocks.parts.length });
        const r = rng();
        blk.setColor(r < 0.14 ? STONE.dress : r > 0.86 ? STONE.dark : STONE.wall);
        const uc = (ca + cb) / 2;
        const nOff = w.plane - w.facing * (depth / 2 + inset);
        const pos: Vec3 = w.axis === 'z' ? [nOff, y + hh / 2, uc] : [uc, y + hh / 2, nOff];
        const baseYaw = w.axis === 'z' ? Math.PI / 2 : 0;
        blocks.append(blk, { position: pos, rotation: [rng.spread(0.008), baseYaw + rng.spread(0.008), rng.spread(0.008)] });
      }
    }
    y = yb;
    row++;
  }
  jitterPartColors(blocks, { hue: 0.02, saturation: 0.08, value: 0.16, seed: w.seed + 3 });
  out.append(blocks);
  // dark backing slab: the mortar gaps show deep indigo, never the feed's clear colour. Over an opening it is
  // cut in 0.15 m strips that start above the opening (the arch ring hides the steps).
  const bn = w.plane - w.facing * (BLOCK_DEPTH + 0.06);
  const slab = (ua: number, ub: number, y0: number, y1: number) => {
    // no bevel: adjacent strips meet flush, no shading seams where the backing shows
    const back = bevelBox(ub - ua, y1 - y0, 0.08, { bevel: 0 }).setColor(STONE.deep);
    const uc = (ua + ub) / 2;
    const yc = (y0 + y1) / 2;
    out.append(back, { position: w.axis === 'z' ? [bn, yc, uc] : [uc, yc, bn], rotation: w.axis === 'z' ? [0, Math.PI / 2, 0] : [0, 0, 0] });
  };
  const a0 = w.u0 - 0.3;
  const a1 = w.u1 + 0.3;
  const top = yMax + 0.2;
  const open = w.opening;
  if (!open) {
    slab(a0, a1, -0.2, top);
    return;
  }
  const n = Math.ceil((a1 - a0) / 0.15);
  const st = (a1 - a0) / n;
  const bottom = (k: number) => {
    const ua = a0 + k * st;
    const t = Math.max(open(ua), open(ua + st * 0.5), open(ua + st));
    return t < 0 ? -0.2 : t;
  };
  for (let i = 0; i < n; ) {
    const b0 = bottom(i);
    let j = i + 1;
    while (j < n && Math.abs(bottom(j) - b0) < 1e-6) j++;
    if (top - b0 > 0.05) slab(a0 + i * st, a0 + j * st, b0, top);
    i = j;
  }
}

function addVault(out: MeshBuilder): void {
  const rings = new MeshBuilder();
  const depth = 0.62;
  const n = Math.round((VEST.zNear - VEST.zFar) / depth);
  const step = (VEST.zNear - VEST.zFar) / n;
  for (let i = 0; i < n; i++) {
    const zc = VEST.zNear - step * (i + 0.5);
    const ring = arch({ span: VAULT_SPAN, style: 'pointed', pointedness: VEST.vaultPointed, thickness: 0.4, depth: step - 0.02, stones: i % 2 ? 14 : 18, gap: 0.03, bevel: 0.04, arcSamples: 3 });
    rings.append(ring, { position: [0, VEST.spring, zc] }, { keepParts: true });
  }
  rings.setColor(STONE.wall);
  jitterPartColors(rings, { hue: 0.02, saturation: 0.1, value: 0.18, seed: 61 });
  // slightly darker toward the crown (the lanterns light the lower vault)
  gradient(rings, { stops: [[0, 0xffffff], [1, 0xb8bcd8]], axis: 'y', mode: 'multiply' });
  out.append(rings);
  // backing shell (closes the voussoir joints)
  const shell = arch({ span: VAULT_SPAN + 0.6, style: 'pointed', pointedness: (VAULT_R + 0.3) / (VAULT_SPAN + 0.6), thickness: 0.08, depth: VEST.zNear - VEST.zFar + 0.4, stones: 2, gap: 0, bevel: 0.02, arcSamples: 14 });
  shell.setColor(STONE.deep);
  out.append(shell, { position: [0, VEST.spring, (VEST.zNear + VEST.zFar) / 2] });
}

/**
 * Ridge rib (wave 6, lead-approved): every pointed vault ring splits at the apex, so the rings' 3 cm crown joints lined
 * up into one straight dark line along the crown (the backing shell showed through). A chamfered stone rib, 0.16 m wide,
 * 6 cm below the crown and 2 cm up into the rings, runs between the transverse ribs in ~1 m stones. Each run stops
 * 1.5 cm inside a rib's face: a rib's own apex joint is open through its whole depth and keeps showing the dark shell.
 * ~220 tris.
 */
function addRidgeRib(out: MeshBuilder): void {
  const crown = vaultY(0);
  const top = crown + 0.02;
  const bot = crown - 0.06;
  const profile: [number, number][] = [
    [-0.08, top],
    [-0.08, bot + 0.02],
    [-0.056, bot],
    [0.056, bot],
    [0.08, bot + 0.02],
    [0.08, top],
  ];
  const rib = new MeshBuilder();
  // runs from the vault rings' end faces (rings are 2 cm shorter than their step) to 1.5 cm inside each transverse rib
  const half = TRANSVERSE_RIBS.depth / 2 - 0.015;
  const ends = [VEST.zNear - 0.01, ...TRANSVERSE_RIBS.z.flatMap((z) => [z + half, z - half]), VEST.zFar + 0.01];
  for (let r = 0; r < ends.length; r += 2) {
    const z0 = ends[r];
    const len = z0 - ends[r + 1];
    const n = Math.max(1, Math.round(len / 1.05));
    const step = len / n;
    for (let i = 0; i < n; i++) {
      const stone = extrudePolygon(profile, { depth: step - 0.008, bevel: 0, creaseAngle: 30 });
      rib.append(stone, { position: [0, 0, z0 - step * (i + 0.5)] }, { keepParts: true });
    }
  }
  // ~18 % darker than STONE.dress and a little bluer, toward the rings' crown tone: a quiet rib, the transverse ribs
  // stay the accents (lead)
  rib.setColor(0x737a94);
  jitterPartColors(rib, { hue: 0.02, saturation: 0.08, value: 0.12, seed: 63 });
  out.append(rib);
}

/** Transverse ribs: centre z (near to far) and depth; the ridge rib runs between them. */
const TRANSVERSE_RIBS = { z: [-1.35, -4.35, VEST.zFar + 0.42], depth: 0.56 } as const;

/** Transverse rib: pointed arch springing from two piers (plinth, shaft, capital). */
function addRib(out: MeshBuilder, z: number, opts: { right?: boolean; seed: number }): void {
  const span = 5.3;
  const pointed = 0.56;
  const rib = arch({ span, style: 'pointed', pointedness: pointed, thickness: 0.48, depth: TRANSVERSE_RIBS.depth, stones: 12, gap: 0.03, bevel: 0.05, arcSamples: 3 });
  rib.setColor(STONE.dress);
  jitterPartColors(rib, { value: 0.1, seed: opts.seed });
  out.append(rib, { position: [0, VEST.spring, z] });
  const sides = opts.right === false ? [-1] : [-1, 1];
  for (const s of sides) {
    const px = s * (VEST.halfW - 0.27);
    const plinth = bevelBox(0.66, 0.36, 0.76, { bevel: 0.05, seed: opts.seed + 1 }).setColor(STONE.dark);
    const shaft = bevelBox(0.5, VEST.spring - 0.62, 0.6, { bevel: 0.06, seed: opts.seed + 2 }).setColor(STONE.dress);
    const capital = bevelBox(0.7, 0.26, 0.8, { bevel: 0.05, seed: opts.seed + 3 }).setColor(STONE.dress);
    out.append(plinth, { position: [px - s * 0.02, 0.18, z] });
    out.append(shaft, { position: [px, 0.36 + (VEST.spring - 0.62) / 2, z] });
    out.append(capital, { position: [px - s * 0.03, VEST.spring - 0.13, z] });
  }
}

function addFloor(out: MeshBuilder, grateFill?: MeshBuilder): void {
  const rng = makeRng(91);
  const stones = new MeshBuilder();
  const chan = 0.1; // central rune channel half-gap
  const med = VEST.medallion;
  let z = VEST.zNear;
  while (z > VEST.zFar + 0.05) {
    const d = Math.min(rng.range(0.55, 0.85), z - VEST.zFar);
    const zc = z - d / 2;
    const inLanding = zc < -5.75 && zc > -11.25;
    const xMax = inLanding ? 4.35 : VEST.halfW;
    // 4A: the rows the grate frame crosses (they start at -5.744, -6.378, -6.951)
    const inGrate = z <= VEST_GRATE.z0 + 1e-3 && z > VEST_GRATE.z1;
    for (const side of [-1, 1]) {
      let x = chan;
      const xEnd = side < 0 ? VEST.halfW : xMax;
      while (x < xEnd - 0.05) {
        let w = rng.range(0.5, 1.0);
        if (xEnd - (x + w) < 0.25) w = xEnd - x;
        const xa = x;
        x += w;
        const xc = side * (xa + w / 2);
        if (Math.hypot(xc, zc - med.z) < med.r + 0.15) continue;
        const top = rng.spread(0.012);
        // 4A: the first stone of a grate row starts at the trim line; the cut strip goes to grateFill (same rng order)
        const xs = inGrate && xa === chan ? VEST_GRATE.trim : xa;
        const s = bevelBox(xa + w - xs - 0.03, 0.24, d - 0.03, { bevel: 0.04, segments: 2, seed: 300 + stones.parts.length });
        const r = rng();
        const col = r < 0.2 ? STONE.dress : r > 0.8 ? STONE.dark : STONE.wall;
        s.setColor(col);
        const rot: Vec3 = [rng.spread(0.01), rng.spread(0.03), rng.spread(0.01)];
        stones.append(s, { position: [side * (xs + xa + w) / 2, top - 0.12, zc], rotation: rot });
        if (xs !== xa && grateFill) {
          const strip = bevelBox(xs - xa - 0.03, 0.24, d - 0.03, { bevel: 0.04, segments: 2, seed: 900 + grateFill.parts.length });
          grateFill.append(strip.setColor(col), { position: [side * (xa + xs) / 2, top - 0.12, zc], rotation: rot });
        }
      }
    }
    z -= d;
  }
  jitterPartColors(stones, { hue: 0.02, saturation: 0.1, value: 0.2, seed: 92 });
  out.append(stones);
  if (grateFill) jitterPartColors(grateFill, { hue: 0.02, saturation: 0.1, value: 0.2, seed: 93 });
  // dark bed under the flagstones (joints and the channel groove)
  const bed = bevelBox(VEST.halfW * 2 + 1.6, 0.1, VEST.zNear - VEST.zFar + 0.6, { bevel: 0.02, segments: 1 }).setColor(STONE.deep);
  out.append(bed, { position: [0.6, -0.17, (VEST.zNear + VEST.zFar) / 2] });
  // carved medallion slab at the crossing (raised a little)
  const slab = lathe([[0, -0.14], [med.r, -0.14], [med.r + 0.02, 0.02], [med.r - 0.04, 0.055], [0, 0.055]], { segments: 40 });
  slab.setColor(STONE.dress);
  out.append(slab, { position: [0, 0, med.z] });
}

/** Back wall around the exit portal: jambs + lintel framing the 3.4 x 4.4 quad, blocks above. */
/**
 * The exit surround (wave 5): the meadow arch's own opening (PORTAL_ARCH: half width 1.58, spring 2.7, round head
 * r 1.58), so both faces of the gate show one doorway. Coursed jambs, imposts, a 13-voussoir ring with a keystone,
 * coursed spandrels and a cornice, all proud of the end wall. The frame face (z -0.02) stands in front of the exit
 * quad (z 0.05): it hides the quad corners outside the arch (the live feed is masked to the arch shape).
 */
function addThreshold(out: MeshBuilder): void {
  addWall(out, {
    axis: 'x', u0: -VEST.halfW, u1: VEST.halfW, plane: VEST.zNear, facing: -1, seed: 17,
    yTop: (x) => vaultY(x) + 0.25,
    // below the cornice the frame (jambs, spandrels, fillers) and the exit quad take the space
    skip: (_a, _b, ya) => ya < 5.0,
  });
  const { halfWidth: hw, spring, radius } = PORTAL_ARCH;
  const zFace = -0.02;
  const zBack = VEST.zNear + 0.06;
  const depth = zBack - zFace;
  const zc = (zFace + zBack) / 2;
  const ringTh = 0.5;
  const outerX = 2.25;
  const frame = new MeshBuilder();
  const rng = makeRng(27);
  const block = (x0: number, x1: number, y0: number, y1: number, recess: number, seed: number, color: number) => {
    const d = depth - recess;
    frame.append(bevelBox(x1 - x0 - 0.025, y1 - y0 - 0.025, d, { bevel: 0.05, segments: 2, seed }).setColor(color), {
      position: [(x0 + x1) / 2, (y0 + y1) / 2, zBack - d / 2],
    });
  };
  // jambs: five courses, quoins alternating long and short into the wall; the reveal stays on the opening line
  const impost = spring - 0.2;
  const courses = 5;
  for (const s of [-1, 1]) {
    for (let i = 0; i < courses; i++) {
      const y0 = (impost * i) / courses;
      const y1 = (impost * (i + 1)) / courses;
      const xo = i % 2 ? 2.12 : 2.32;
      const recess = rng.range(0, 0.025);
      const [a, b] = s < 0 ? [-xo, -hw] : [hw, xo];
      block(a, b, y0, y1, recess, 210 + i * 2 + (s > 0 ? 1 : 0), STONE.dress);
    }
    // impost: a moulded course the ring springs from, proud of the jambs (never into the opening)
    const ib = bevelBox(2.46 - hw, 0.2, depth + 0.1, { bevel: 0.06, segments: 2, seed: 230 + (s > 0 ? 1 : 0) }).setColor(STONE.dress);
    frame.append(ib, { position: [s * (hw + 2.46) / 2, impost + 0.1, zc - 0.05] });
  }
  // ring: intrados = the opening's round head
  const ring = arch({ span: 2 * radius, style: 'round', thickness: ringTh, depth, stones: 13, keystone: 0.2, gap: 0.03, bevel: 0.05, arcSamples: 4 });
  ring.setColor(STONE.dress);
  frame.append(ring, { position: [0, spring, zc] });
  // spandrels: coursed blocks from the ring's back to the surround's edge, 3 cm behind the ring face; each course
  // starts inside the ring band (outside the intrados at its foot, inside the extrados at its head: no gap, no
  // stone in the opening)
  const rOut = radius + ringTh;
  const xAt = (r: number, dy: number) => (dy >= r ? 0 : Math.sqrt(r * r - dy * dy));
  const top = 4.9;
  const rows = 5;
  for (let i = 0; i < rows; i++) {
    const y0 = spring + ((top - spring) * i) / rows;
    const y1 = spring + ((top - spring) * (i + 1)) / rows;
    const xIn = xAt(radius, y0 - spring);
    const color = rng() > 0.8 ? STONE.wall : STONE.dress;
    if (xIn <= 0) {
      // above the crown: one course across, in three stones
      const cuts = [-outerX, -0.72 + rng.spread(0.1), 0.72 + rng.spread(0.1), outerX];
      for (let k = 0; k < 3; k++) block(cuts[k], cuts[k + 1], y0, y1, 0.03, 240 + i * 4 + k, k === 1 ? STONE.dress : color);
      continue;
    }
    const x0 = Math.max(xIn + 0.04, xAt(rOut, y1 - spring) - 0.15);
    for (const s of [-1, 1]) {
      const [a, b] = s < 0 ? [-outerX, -x0] : [x0, outerX];
      block(a, b, y0, y1, 0.03 + rng.range(0, 0.015), 240 + i * 4 + (s > 0 ? 1 : 0), color);
    }
  }
  // mortar plate (z 0.031..0.045: behind every stone face (spandrels <= 0.025), in front of the quad at 0.05): the joints of the
  // ring, jambs and spandrels show deep indigo mortar, never the quad behind them. Never in the opening: each strip
  // starts above the opening's highest point over its width.
  const plate = (x0: number, x1: number, y0: number, y1: number) =>
    frame.append(bevelBox(x1 - x0, y1 - y0, 0.014, { bevel: 0 }).setColor(STONE.deep), {
      position: [(x0 + x1) / 2, (y0 + y1) / 2, 0.038],
    });
  const openTop = (x: number) => (Math.abs(x) >= hw ? 0 : spring + Math.sqrt(radius * radius - x * x));
  plate(-outerX, -hw, 0, top);
  plate(hw, outerX, 0, top);
  const strips = 32;
  for (let i = 0; i < strips; i++) {
    const x0 = -hw + (2 * hw * i) / strips;
    const x1 = -hw + (2 * hw * (i + 1)) / strips;
    plate(x0, x1, x0 < 0 && x1 > 0 ? openTop(0) : Math.max(openTop(x0), openTop(x1)), top);
  }
  // cornice under the vault (its ends stay clear of the vault intrados)
  frame.append(bevelBox(4.64, 0.38, depth + 0.16, { bevel: 0.07, segments: 2, seed: 260 }).setColor(STONE.dress), {
    position: [0, top + 0.19, zc - 0.08],
  });
  // coursed filler blocks beside the surround, up to the vault
  const fillCourses = Math.round(VEST.spring / 0.49);
  const fillPitch = VEST.spring / fillCourses;
  const fillX0 = 2.18;
  const fillX1 = 3.08;
  const fillZ0 = 0.08;
  const fillZ1 = 0.64;
  for (const s of [-1, 1]) {
    let fy = 0;
    let frow = 0;
    while (fy < top - 0.05) {
      const fyb = Math.min(top, frow < fillCourses ? (frow + 1) * fillPitch : fy + fillPitch * (0.9 + 0.15 * rng()));
      const fh = fyb - fy;
      if (fh >= 0.12) {
        const split = frow % 2 === 0 ? 0.56 : 0.42;
        const xMid = fillX0 + (fillX1 - fillX0) * split;
        const spans: readonly [number, number][] = [
          [fillX0, xMid - 0.012],
          [xMid + 0.012, fillX1],
        ];
        for (let k = 0; k < spans.length; k++) {
          const [ax, bx] = spans[k];
          const w = bx - ax;
          const inset = rng.range(0, 0.02);
          const d = fillZ1 - fillZ0 - inset;
          const rTone = rng();
          const col = rTone < 0.14 ? STONE.dress : rTone > 0.84 ? STONE.dark : STONE.wall;
          const blk = bevelBox(w - 0.02, fh - 0.025, d, { bevel: 0.045, segments: 2, seed: 300 + frow * 7 + k + (s > 0 ? 50 : 0) }).setColor(col);
          frame.append(blk, {
            position: [s * ((ax + bx) * 0.5), fy + fh * 0.5, fillZ1 - d * 0.5],
            rotation: [rng.spread(0.008), rng.spread(0.008), rng.spread(0.008)],
          });
        }
      }
      fy = fyb;
      frow++;
    }
  }
  jitterPartColors(frame, { value: 0.1, seed: 26 });
  out.append(frame);
}

/** Far wall with the pointed grotto opening, its arch ring, and the recess behind it. */
function addFarWall(out: MeshBuilder): void {
  const a = VEST.alcove;
  const hw = a.span / 2;
  addWall(out, {
    // x 3..3.5 closes the landing's end; the stair enclosure wall (CrystalNave) starts at x 3.5
    axis: 'x', u0: -VEST.halfW, u1: VEST.halfW + 0.5, plane: VEST.zFar, facing: 1, seed: 31,
    yTop: (x) => (x > VEST.halfW ? VEST.spring + 0.6 : vaultY(x) + 0.25),
    // the opening plus its ring (0.42) and jambs
    skip: (ua, ub, ya) => {
      const nearX = ua < 0 && ub > 0 ? 0 : Math.min(Math.abs(ua), Math.abs(ub));
      return ub > -hw - 0.42 && ua < hw + 0.42 && ya < alcoveTop(nearX) + 0.42;
    },
    opening: (x) => (Math.abs(x) <= hw ? alcoveTop(x) : -1),
  });
  const ring = arch({ span: a.span, style: 'pointed', pointedness: a.pointed, thickness: 0.42, depth: 0.72, stones: 13, gap: 0.03, bevel: 0.05, arcSamples: 4 });
  ring.setColor(STONE.dress);
  jitterPartColors(ring, { value: 0.1, seed: 33 });
  out.append(ring, { position: [0, a.spring, VEST.zFar - 0.24] });
  for (const s of [-1, 1]) {
    out.append(bevelBox(0.44, a.spring, 0.72, { bevel: 0.06, seed: 34 + s }).setColor(STONE.dress), { position: [s * (hw + 0.21), a.spring / 2, VEST.zFar - 0.24] });
  }
  // recess: pointed tunnel vault, side walls, back wall, crystal plinth
  const depth = VEST.zFar - 0.6 - a.back;
  const zc = (VEST.zFar - 0.6 + a.back) / 2;
  const tunnel = arch({ span: a.span + 0.1, style: 'pointed', pointedness: a.pointed, thickness: 0.3, depth, stones: 9, gap: 0.03, bevel: 0.04, arcSamples: 4 });
  tunnel.setColor(STONE.dark);
  out.append(tunnel, { position: [0, a.spring, zc] });
  for (const s of [-1, 1]) {
    out.append(bevelBox(0.3, a.spring + 0.1, depth, { bevel: 0.04, seed: 36 + s }).setColor(STONE.dark), { position: [s * (hw + 0.2), a.spring / 2, zc] });
  }
  // back wall: light stone, so the grotto's cyan light pools on it behind the crystals
  out.append(bevelBox(a.span + 1.0, 5.4, 0.3, { bevel: 0.04, seed: 38 }).setColor(STONE.wall), { position: [0, 2.7, a.back - 0.1] });
  out.append(bevelBox(a.span + 0.4, 0.3, depth + 0.7, { bevel: 0.04, seed: 39 }).setColor(STONE.dark), { position: [0, -0.1, zc + 0.25] });
  // wave 8 (dng-8, lead 02:1x; `?slice=1` only): the geode's mound + rocks in dark carved basalt (it read as pale clay
  // under the dngStone 'vest' grade); 0x2b2e52 / 0x34375e keep r and g above 0.02 linear (the ink line key)
  const mound = SLICE.on ? [0x2b2e52, 0x34375e] : [STONE.dress, STONE.wall];
  // wave 8 (dng-8, Neon j3 item 2; `dngMound=0` = the 02:24 lathe): the undercut rim (r 0.95 -> 0.98 going up) cast a dark
  // crease over the gold conduit, so the mound read perched. Seated: base 5 cm under the floor, skirt flared to r ~1.10 at
  // the floor (+15 %), no overhang; the upper profile and the top (0.44, the crystal bases) are unchanged.
  const seat = SLICE.on && !(typeof location !== 'undefined' && new URLSearchParams(location.search).get('dngMound') === '0');
  const prof: [number, number][] = seat
    ? [[0, 0], [1.13, 0], [1.05, 0.14], [0.8, 0.34], [0.4, 0.47], [0, 0.49]]
    : [[0, 0], [0.95, 0], [0.98, 0.12], [0.78, 0.3], [0.4, 0.42], [0, 0.44]];
  out.append(lathe(prof, { segments: 7 }).setColor(mound[0]), { position: [0, seat ? -0.05 : 0, -12.9] });
  const rocks = makeRng(77);
  for (let i = 0; i < 6; i++) {
    const ang = (i / 6) * Math.PI * 2 + 0.4;
    const rr = rocks.range(0.75, 0.95);
    const sz = rocks.range(0.24, 0.36);
    out.append(bevelBox(sz, sz * 0.75, sz * 0.9, { bevel: 0.05, seed: 80 + i }).setColor(i % 2 ? mound[0] : mound[1]), {
      position: [Math.cos(ang) * rr, sz * 0.3, -12.9 + Math.sin(ang) * rr * 0.8],
      rotation: [rocks.spread(0.3), ang, rocks.spread(0.3)],
    });
  }
}

/** Right wall with the round doorway to the stairs. */
function addRightWall(out: MeshBuilder): void {
  const d = VEST.door;
  const R = d.span / 2;
  addWall(out, {
    axis: 'z', u0: VEST.zFar, u1: VEST.zNear, plane: VEST.halfW, facing: -1, seed: 41,
    yTop: () => VEST.spring,
    // blocks stop at the round head (its widest point in the course is the course bottom); the ring covers the joint
    clip: (ua, ub, ya) => {
      const lo = Math.min(ua, ub);
      const hi = Math.max(ua, ub);
      const rr = R + 0.06;
      const dy = Math.max(0, ya - d.spring);
      if (dy >= rr) return [[lo, hi]];
      const e = Math.sqrt(rr * rr - dy * dy);
      const keep: [number, number][] = [];
      if (lo < d.cz - e) keep.push([lo, Math.min(hi, d.cz - e)]);
      if (hi > d.cz + e) keep.push([Math.max(lo, d.cz + e), hi]);
      return keep;
    },
    opening: (z) => (Math.abs(z - d.cz) <= R ? d.spring + Math.sqrt(Math.max(0, R * R - (z - d.cz) * (z - d.cz))) : -1),
  });
  const ring = arch({ span: d.span, style: 'round', thickness: 0.44, depth: 0.86, stones: 15, gap: 0.03, bevel: 0.05, keystone: 0.2, arcSamples: 4 });
  ring.setColor(STONE.dress);
  jitterPartColors(ring, { value: 0.1, seed: 43 });
  out.append(ring, { position: [d.x, d.spring, d.cz], rotation: [0, Math.PI / 2, 0] });
  for (const s of [-1, 1]) {
    out.append(bevelBox(0.86, d.spring + 0.02, 0.5, { bevel: 0.04, seed: 44 + s }).setColor(STONE.dark), { position: [d.x, d.spring / 2, d.cz + s * (R + 0.2)] });
  }
}

function addLeftWall(out: MeshBuilder): void {
  addWall(out, { axis: 'z', u0: VEST.zFar, u1: VEST.zNear, plane: -VEST.halfW, facing: 1, seed: 51, yTop: () => VEST.spring });
}

/** `grateFill` receives the flagstone strips the 4A grate cuts away (shown while sixA is OFF). */
export function buildVestibuleStone(grateFill?: MeshBuilder): MeshBuilder {
  const out = new MeshBuilder();
  addFloor(out, grateFill);
  addLeftWall(out);
  addRightWall(out);
  addFarWall(out);
  addThreshold(out);
  addVault(out);
  addRidgeRib(out);
  addRib(out, TRANSVERSE_RIBS.z[0], { seed: 70 });
  addRib(out, TRANSVERSE_RIBS.z[1], { seed: 74 });
  addRib(out, TRANSVERSE_RIBS.z[2], { seed: 78 });
  return out;
}

// ---------------------------------------------------------------------------------------------
// Glow inlays: floor channel, medallion rings and ticks (vertex colour = glow colour)
// ---------------------------------------------------------------------------------------------

/** The cyan floor channel and the medallion's two rings + 12 ticks. Wave 6 (6A): in their own mesh while the gold-conduit
 *  A/B runs (`__sunlitDungeon.sixA`); goldConduits.ts replaces them. */
export function buildVestibuleChannelCyan(): MeshBuilder {
  const out = new MeshBuilder();
  const med = VEST.medallion;
  const cyan = PALETTE.crystalCyan;
  // channel segments (the medallion interrupts it)
  const seg = (z0: number, z1: number) => {
    const len = z0 - z1;
    out.append(bevelBox(0.075, 0.03, len, { bevel: 0.012, segments: 1 }).setColor(cyan), { position: [0, -0.025, (z0 + z1) / 2] });
  };
  seg(-0.25, med.z + med.r + 0.05);
  seg(med.z - med.r - 0.05, VEST.zFar + 0.2);
  // medallion: two rings + 12 ticks
  const flat: [number, number, number] = [-Math.PI / 2, 0, 0];
  for (const [r, w] of [[med.r - 0.22, 0.028], [med.r - 0.55, 0.022]] as const) {
    out.append(sweep(ellipsePath(r, r, 56), { closed: true, radius: w, radialSegments: 5 }).setColor(cyan), { position: [0, 0.056, med.z], rotation: flat });
  }
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2;
    const r0 = med.r - 0.5;
    const r1 = med.r - 0.27;
    const col = i % 3 === 0 ? PALETTE.emberGold : cyan;
    out.append(sweep([[Math.cos(a) * r0, 0, Math.sin(a) * r0], [Math.cos(a) * r1, 0, Math.sin(a) * r1]], { radius: 0.018, radialSegments: 5 }).setColor(col), { position: [0, 0.06, med.z] });
  }
  return out;
}

export function buildVestibuleInlays(): MeshBuilder {
  const out = new MeshBuilder();
  const med = VEST.medallion;
  // gold diamond studs in pairs beside the channel
  for (let z = -1.0; z > VEST.zFar + 0.6; z -= 1.15) {
    if (Math.abs(z - med.z) < med.r + 0.3) continue;
    for (const sx of [-1, 1]) {
      out.append(bevelBox(0.075, 0.03, 0.075, { bevel: 0.01, segments: 1 }).setColor(PALETTE.emberGold), { position: [sx * 0.19, -0.018, z], rotation: [0, Math.PI / 4, 0] });
    }
  }
  // a glowing rune star at the centre
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * Math.PI;
    out.append(sweep([[Math.cos(a) * -0.28, 0, Math.sin(a) * -0.28], [Math.cos(a) * 0.28, 0, Math.sin(a) * 0.28]], { radius: 0.02, radialSegments: 5 }).setColor(PALETTE.emberGold), { position: [0, 0.062, med.z] });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Lanterns (iron + brass, warm glass) and chains
// ---------------------------------------------------------------------------------------------

/** One lantern with its hook at the origin, hanging down to y = -0.8. */
export function buildLantern(): { iron: MeshBuilder; glass: MeshBuilder } {
  const iron = new MeshBuilder();
  const glass = new MeshBuilder();
  // hook ring
  iron.append(sweep(ellipsePath(0.05, 0.05, 12), { closed: true, radius: 0.013, radialSegments: 5 }).setColor(PALETTE.iron), { position: [0, -0.05, 0] });
  // brass pagoda cap
  iron.append(lathe([[0.29, -0.25], [0.31, -0.22], [0.2, -0.15], [0.08, -0.1], [0.045, -0.08], [0, -0.07]], { segments: 6 }).setColor(PALETTE.goldDeep));
  // bottom cup + finial drop
  iron.append(lathe([[0, -0.84], [0.035, -0.79], [0.05, -0.73], [0.14, -0.69], [0.22, -0.655], [0.0, -0.64]], { segments: 6 }).setColor(PALETTE.goldDeep));
  // six frame bars at the hexagon corners, two bands
  const rBar = 0.218;
  for (let j = 0; j < 6; j++) {
    const a = (j / 6) * Math.PI * 2;
    iron.append(sweep([[rBar * Math.sin(a), -0.66, rBar * Math.cos(a)], [rBar * Math.sin(a), -0.24, rBar * Math.cos(a)]], { radius: 0.014, radialSegments: 5 }).setColor(PALETTE.iron));
  }
  const hex = (r: number): Vec3[] => Array.from({ length: 6 }, (_, j) => [r * Math.sin((j / 6) * Math.PI * 2), 0, r * Math.cos((j / 6) * Math.PI * 2)] as Vec3);
  for (const y of [-0.45, -0.27]) iron.append(sweep(hex(rBar + 0.003), { closed: true, radius: 0.011, radialSegments: 4 }).setColor(PALETTE.iron), { position: [0, y, 0] });
  // warm glass: a hexagonal body, hotter at the top
  const g = lathe([[0, -0.665], [0.17, -0.65], [0.208, -0.5], [0.208, -0.3], [0.17, -0.245], [0, -0.235]], { segments: 6 });
  gradient(g, { stops: [[0, PALETTE.emberOrange], [0.55, PALETTE.emberGold], [1, 0xffe6a0]], axis: 'y' });
  glass.append(g);
  return { iron, glass };
}

/** Chain of alternating links from `top` straight down to `bottom` (y). */
export function buildChain(x: number, z: number, yTop: number, yBottom: number): MeshBuilder {
  const out = new MeshBuilder();
  const link = sweep(stadiumPath(0.085, 0.033, 5), { closed: true, radius: 0.011, radialSegments: 5 }).setColor(PALETTE.iron);
  const pitch = 0.118;
  let k = 0;
  for (let y = yBottom + 0.07; y < yTop; y += pitch, k++) {
    out.append(link, { position: [x, y, z], rotation: [0, k % 2 ? Math.PI / 2 : 0, 0] });
  }
  return out;
}

/** Wall bracket: a curled iron arm from the wall (+facing) out to a hook point. */
export function buildBracket(wx: number, wy: number, wz: number, nx: number, nz: number, reach: number): { arm: MeshBuilder; hook: Vec3 } {
  const p = (t: number, up: number): Vec3 => [wx + nx * reach * t, wy + up, wz + nz * reach * t];
  const path = [p(0, -0.25), p(0.25, -0.05), p(0.6, 0.06), p(1.0, 0.02), p(1.08, -0.06)];
  const arm = sweep(path, { radius: 0.022, radialSegments: 6 }).setColor(PALETTE.iron);
  // wall plate
  const plate = bevelBox(0.16, 0.42, 0.05, { bevel: 0.015, segments: 1 }).setColor(PALETTE.iron);
  arm.append(plate, { position: [wx + nx * 0.02, wy - 0.12, wz + nz * 0.02], rotation: [0, nx !== 0 ? Math.PI / 2 : 0, 0] });
  return { arm, hook: [wx + nx * reach, wy + 0.0, wz + nz * reach] };
}

// ---------------------------------------------------------------------------------------------
// Crystals (hexagonal prisms, vertex colour ramp: deep root -> saturated body -> pale tip)
// ---------------------------------------------------------------------------------------------

export const CRYSTAL_RAMP = {
  // roots stay saturated and mid-dark, so the crystals read down to the rock against a dark recess
  cyan: [0x1c6fb8, PALETTE.crystalCyan, 0xd6fbff] as const,
  magenta: [0x8a2696, PALETTE.crystalMagenta, 0xffd8f8] as const,
  // wave 6 (1A part 2): the hanging shards under the geode switch (the geode kit only takes up-pointing shards)
  amethyst: [PALETTE.magicAmethystDeep, PALETTE.magicAmethyst, 0xead6ff] as const,
};

/** Wave 6 1A part 2: the geode ramps of the vestibule shards by their old ramp (vestibule = amethyst + brass, brief s2). */
export const VEST_GEODE_RAMP = {
  cyan: [PALETTE.magicAmethystDeep, PALETTE.magicAmethyst, 0xead6ff] as const,
  magenta: [0x4a2c9e, 0x9a5cf2, 0xdccbff] as const,
};

export function crystalPrism(r: number, h: number, ramp: readonly [number, number, number]): MeshBuilder {
  const c = lathe([[r * 0.7, -0.3], [r, 0.0], [r * 0.97, h * 0.7], [r * 0.25, h * 0.94], [0, h]], { segments: 6, creaseAngle: 30 });
  gradient(c, { stops: [[0, ramp[0]], [0.22, ramp[1]], [0.84, ramp[1]], [1, ramp[2]]], axis: 'y' });
  return c;
}

export interface CrystalSpec {
  pos: Vec3;
  rot: Vec3;
  r: number;
  h: number;
  ramp: 'cyan' | 'magenta' | 'amethyst';
}

export function buildCrystals(specs: CrystalSpec[]): MeshBuilder {
  const out = new MeshBuilder();
  for (const s of specs) out.append(crystalPrism(s.r, s.h, CRYSTAL_RAMP[s.ramp]), { position: s.pos, rotation: s.rot });
  return out;
}

/** A radial cluster around `base`: one hero + satellites leaning outward. */
export function crystalCluster(base: Vec3, scale: number, ramp: 'cyan' | 'magenta', seed: number, count = 5, lean: Vec3 = [0, 0, 0], accent?: 'cyan' | 'magenta'): CrystalSpec[] {
  const rng: Rng = makeRng(seed);
  const out: CrystalSpec[] = [{ pos: base, rot: [lean[0], rng.spread(0.5), lean[2]], r: 0.16 * scale, h: 1.0 * scale, ramp }];
  for (let i = 0; i < count; i++) {
    const a = (i / count) * Math.PI * 2 + rng.spread(0.4);
    const d = rng.range(0.12, 0.26) * scale;
    const tilt = rng.range(0.35, 0.7);
    out.push({
      pos: [base[0] + Math.cos(a) * d, base[1], base[2] + Math.sin(a) * d],
      rot: [Math.sin(a) * tilt + lean[0], rng.spread(0.6), -Math.cos(a) * tilt + lean[2]],
      r: rng.range(0.06, 0.11) * scale,
      h: rng.range(0.35, 0.7) * scale,
      ramp: accent && i % 3 === 1 ? accent : ramp,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Floating runes: glyph strokes (+ optional ring), one part per glyph; uv.x = bob phase 0..1
// ---------------------------------------------------------------------------------------------

type Stroke = [number, number][];
const GLYPHS: Stroke[][] = [
  [[[-0.2, -0.5], [-0.2, 0.5]], [[-0.2, 0.15], [0.25, 0.45]], [[-0.2, -0.12], [0.25, 0.18]]], // fehu
  [[[-0.2, -0.5], [-0.2, 0.5]], [[-0.2, 0.5], [0.2, 0.25]], [[0.2, 0.25], [-0.2, 0.0]], [[-0.2, 0.0], [0.25, -0.5]]], // raido
  [[[0, -0.5], [0, 0.5]], [[0, 0.02], [-0.32, 0.45]], [[0, 0.02], [0.32, 0.45]]], // algiz
  [[[0, 0.5], [0.3, 0.15]], [[0.3, 0.15], [-0.25, -0.45]], [[0, 0.5], [-0.3, 0.15]], [[-0.3, 0.15], [0.25, -0.45]]], // othala
  [[[-0.15, -0.5], [-0.15, 0.5]], [[-0.15, 0.3], [0.22, 0.0]], [[0.22, 0.0], [-0.15, -0.3]]], // thurisaz
  [[[-0.25, -0.5], [-0.25, 0.5]], [[0.25, -0.5], [0.25, 0.5]], [[-0.25, 0.5], [0.25, -0.05]], [[0.25, 0.5], [-0.25, -0.05]]], // mannaz
  [[[-0.3, -0.4], [-0.3, 0.4]], [[0.3, -0.4], [0.3, 0.4]], [[-0.3, -0.4], [0.3, 0.4]], [[-0.3, 0.4], [0.3, -0.4]]], // dagaz
  [[[0, -0.5], [0, 0.5]], [[-0.3, 0.2], [0, 0.5]], [[0, 0.5], [0.3, 0.2]]], // tiwaz
];

export interface GlyphSpec {
  pos: Vec3;
  glyph: number;
  size: number;
  color: number;
  ring?: boolean;
  yaw?: number;
  phase: number;
}

export function buildGlyphs(specs: GlyphSpec[]): MeshBuilder {
  const out = new MeshBuilder();
  for (const s of specs) {
    const g = new MeshBuilder();
    const rad = 0.045 * s.size;
    for (const st of GLYPHS[s.glyph % GLYPHS.length]) {
      g.append(sweep(st.map(([x, y]) => [x * s.size, y * s.size, 0] as Vec3), { radius: rad, radialSegments: 5, caps: 'round', capSegments: 2 }));
    }
    if (s.ring) g.append(sweep(ellipsePath(0.68 * s.size, 0.68 * s.size, 40), { closed: true, radius: rad * 0.6, radialSegments: 4 }));
    g.setColor(s.color);
    const uv = g.uvs;
    for (let i = 0; i < g.vertexCount; i++) {
      uv[i * 2] = s.phase;
      uv[i * 2 + 1] = 0;
    }
    out.append(g, { position: s.pos, rotation: [0, s.yaw ?? 0, 0] });
  }
  return out;
}
