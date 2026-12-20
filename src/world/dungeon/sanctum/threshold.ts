import { MeshBuilder, arch, bevelBox, jitterPartColors, lathe, sweep, ellipsePath, type Vec3 } from '../../../geometry/kit/index.ts';
import { PALETTE } from '../../../look/palette';
import { NAVE, NAVE_STONE, flagstones, paintBlock } from '../nave/naveKit';
import { buildGlyphs } from '../vestibule/vestibuleKit';

/**
 * The sanctum threshold (owner: architecture, milestone 3): a grand ceremonial portal in the nave's south gable,
 * seen down the whole nave (F5) and in the trailer's last nave shots. Dungeon-local metres, nave rig materials.
 *
 * Three receding pointed orders (archivolts) step back from the gable face into a short vaulted passage that opens
 * into the sanctum. Nook shafts with capitals stand in the re-entrant corners and carry roll mouldings over the
 * arch; the inner order's voussoirs bear cyan runes; a hood mould, a steep gable (wimperg) with crockets and a gold
 * finial, and two buttress pinnacles with rune columns frame it all. The passage floor carries a gold sill inlay.
 *
 * All orders share the south arch's arc centres (offset C0 from the axis), so the rings stay concentric.
 */
const S = NAVE.southArch;
const CX = S.cx;
const SPRING = S.spring;
/** Right-half arc centre offset from the axis (negative: the arcs cross, as in every pointed arch). */
const C0 = S.span / 2 - S.span * S.pointed;
const FT = NAVE.floorY + NAVE.floorTop; // floor top

interface Order {
  /** Intrados radius (from the shared arc centres). */
  rIn: number;
  th: number;
  /** Z of the ring's centre plane; depth along z. */
  z: number;
  depth: number;
  stones: number;
}

export const THRESHOLD_ORDERS: Order[] = [
  { rIn: S.span * S.pointed, th: 0.55, z: NAVE.zSouth, depth: 0.6, stones: 17 },
  { rIn: S.span * S.pointed - 0.4, th: 0.48, z: NAVE.zSouth - 0.6, depth: 0.6, stones: 15 },
  { rIn: S.span * S.pointed - 0.78, th: 0.46, z: NAVE.zSouth - 1.2, depth: 0.6, stones: 13 },
];
/** Passage behind the inner order: z range and its sanctum end. */
export const THRESHOLD_PASSAGE = { z0: NAVE.zSouth - 1.5, z1: NAVE.zSouth - 2.05 };

const spanOf = (rIn: number) => 2 * (rIn + C0);
const halfOf = (rIn: number) => rIn + C0;

/** Point on the pointed arc of radius r (shared centres) at angle a on the right (side 1) or left (side -1) half. */
function arcPoint(r: number, a: number, side: 1 | -1): [number, number] {
  return [CX + side * (C0 + Math.cos(a) * r), SPRING + Math.sin(a) * r];
}
/** Apex angle of an arc of radius r (where it meets the axis). */
const apexAngle = (r: number) => Math.acos(Math.min(1, -C0 / r));

/** Pointed arc polyline at radius r, left springline -> apex -> right springline, at depth z. */
function arcPath(r: number, z: number, n = 18, yBelow = 0): Vec3[] {
  const aA = apexAngle(r);
  const pts: Vec3[] = [];
  if (yBelow > 0) {
    const [x] = arcPoint(r, 0, -1);
    pts.push([x, SPRING - yBelow, z]);
  }
  for (let i = 0; i <= n; i++) {
    const [x, y] = arcPoint(r, (aA * i) / n, -1);
    pts.push([x, y, z]);
  }
  for (let i = n - 1; i >= 0; i--) {
    const [x, y] = arcPoint(r, (aA * i) / n, 1);
    pts.push([x, y, z]);
  }
  if (yBelow > 0) {
    const [x] = arcPoint(r, 0, 1);
    pts.push([x, SPRING - yBelow, z]);
  }
  return pts;
}

/** Ashlar jamb: alternating courses of one block (width w across x, depth d) from the floor to the springline. */
function jamb(out: MeshBuilder, xc: number, zc: number, w: number, d: number, seed: number, colors: number[]): void {
  let y = FT - 0.02;
  let k = 0;
  while (y < SPRING - 0.05) {
    const h = Math.min(0.62 + 0.12 * ((k + seed) % 2), SPRING - y);
    const blk = bevelBox(w - 0.02, h - 0.03, d - 0.02, { bevel: 0.05, segments: 1 }).setColor(colors[(k + seed) % colors.length]);
    paintBlock(blk, 1.15, 0.7, 1.3);
    out.append(blk, { position: [xc, y + h / 2, zc] });
    y += h;
    k++;
  }
}

/** Nook shaft: base, shaft and bell capital (capital top at the springline). */
function nookShaft(r: number): MeshBuilder {
  const H = SPRING - FT;
  const s = lathe(
    [
      [r + 0.09, 0],
      [r + 0.09, 0.1],
      [r + 0.05, 0.14],
      [r + 0.02, 0.2],
      [r, 0.24],
      [r, H - 0.32],
      [r + 0.02, H - 0.26],
      [r + 0.09, H - 0.1],
      [r + 0.11, H - 0.04],
      [r + 0.11, H],
      [0, H],
    ],
    { segments: 10 },
  );
  s.colorBy((v) => (v.y > H - 0.34 || v.y < 0.25 ? NAVE_STONE.dress : 0x5e66a8));
  return s;
}

export interface ThresholdParts {
  /** Rig-lit stone (nave stone material). */
  stone: MeshBuilder;
  /** Glowing inlays (nave glow material, vertex colours: cyan runes, gold emblem). */
  glow: MeshBuilder;
}

export function buildThreshold(seed = 700): ThresholdParts {
  const stone = new MeshBuilder();
  const glow = new MeshBuilder();
  const cyan = PALETTE.crystalCyan;
  const gold = PALETTE.emberGold;
  const ringColors = [NAVE_STONE.dress, 0x6470b0, 0x5b62a6];

  // --- the three orders: voussoir rings + ashlar jambs ---
  THRESHOLD_ORDERS.forEach((o, i) => {
    const span = spanOf(o.rIn);
    const ring = arch({ span, style: 'pointed', pointedness: o.rIn / span, thickness: o.th, depth: o.depth, stones: o.stones, gap: 0.03, bevel: 0.05, arcSamples: 4 });
    ring.setColor(ringColors[i]);
    jitterPartColors(ring, { value: 0.1, seed: seed + i });
    paintBlock(ring, 1.12, 0.72, 1.25);
    stone.append(ring, { position: [CX, SPRING, o.z] });
    const h = halfOf(o.rIn);
    for (const side of [-1, 1]) {
      jamb(stone, CX + side * (h + o.th / 2), o.z, o.th, o.depth, seed + i * 3 + (side > 0 ? 1 : 0), [NAVE_STONE.dress, 0x5e68aa]);
    }
  });

  // --- inner order: a cyan rune on every voussoir (stone midpoints, as arch() lays them out) ---
  {
    const o = THRESHOLD_ORDERS[2];
    const span = spanOf(o.rIn);
    const R = o.rIn;
    const half = Math.ceil(o.stones / 2);
    const rm = R + o.th / 2;
    const aApex = apexAngle(R);
    const zf = o.z + o.depth / 2 + 0.006;
    let gi = 0;
    for (const side of [-1, 1] as const) {
      for (let s = 0; s < half; s++) {
        const a = (aApex * (s + 0.5)) / half;
        const [x, y] = arcPoint(rm, a, side);
        // radial direction in XY; glyph up = radial
        const ang = side > 0 ? a : Math.PI - a;
        const g = buildGlyphs([{ pos: [0, 0, 0], glyph: (gi * 3 + 1) % 8, size: 0.34, color: cyan, phase: 0 }]);
        glow.append(g, { position: [x, y, zf], rotation: [0, 0, ang - Math.PI / 2], scale: [1, 1, 0.4] });
        gi++;
      }
    }
    void span;
  }

  // --- nook shafts in the re-entrant corners, roll mouldings carrying them over the arch ---
  for (let i = 0; i < 2; i++) {
    const outer = THRESHOLD_ORDERS[i];
    const inner = THRESHOLD_ORDERS[i + 1];
    const r = i === 0 ? 0.11 : 0.1;
    const rr = outer.rIn - (r + 0.02); // arc radius of the shaft axis
    const zf = inner.z + inner.depth / 2 + r + 0.02; // in front of the inner order's face
    for (const side of [-1, 1]) {
      const sh = nookShaft(r);
      stone.append(sh, { position: [CX + side * halfOf(rr), FT - 0.02, zf] });
    }
    const roll = sweep(arcPath(rr, zf, 22), { radius: r, radialSegments: 8 });
    roll.setColor(NAVE_STONE.dress);
    stone.append(roll);
  }

  // --- hood mould over the outer order with carved label stops ---
  {
    const o = THRESHOLD_ORDERS[0];
    const rh = o.rIn + o.th + 0.07;
    const zf = o.z + o.depth / 2 - 0.12;
    const hood = sweep(arcPath(rh, zf, 24, 0.22), { radius: 0.1, radialSegments: 6 });
    hood.setColor(NAVE_STONE.dress);
    stone.append(hood);
    for (const side of [-1, 1]) {
      const [x] = arcPoint(rh, 0, side as 1 | -1);
      const stop = bevelBox(0.3, 0.34, 0.3, { bevel: 0.07, segments: 2 }).setColor(NAVE_STONE.dress);
      paintBlock(stop, 1.15, 0.7, 1.3);
      stone.append(stop, { position: [x, SPRING - 0.38, zf] });
    }
  }

  // --- wimperg: steep gable with crockets, framing a gold-ringed eye; gold-crystal finial ---
  const apexY = 4.55;
  const baseHalf = 4.3;
  const baseY = SPRING + 0.25;
  const zW = NAVE.zSouth + 0.22;
  {
    const run = baseHalf;
    const rise = apexY - baseY;
    const L = Math.hypot(run, rise);
    const ang = Math.atan2(rise, run);
    for (const side of [-1, 1]) {
      const mx = CX + (side * run) / 2;
      const my = baseY + rise / 2;
      const coping = bevelBox(L + 0.2, 0.34, 0.5, { bevel: 0.06, segments: 2 }).setColor(NAVE_STONE.dress);
      paintBlock(coping, 1.2, 0.7, 1.3);
      stone.append(coping, { position: [mx, my, zW], rotation: [0, 0, side > 0 ? -ang : ang] });
      // crockets: curled leaf knobs along the upper edge
      const n = 6;
      for (let k = 1; k < n; k++) {
        const t = k / n;
        const x = CX + side * run * (1 - t);
        const y = baseY + rise * t;
        const nx = Math.sin(ang) * side;
        const ny = Math.cos(ang);
        const knob = lathe([[0, 0], [0.09, 0.04], [0.12, 0.13], [0.06, 0.22], [0, 0.24]], { segments: 6 }).setColor(0x7880c4);
        stone.append(knob, { position: [x + nx * 0.16, y + ny * 0.16, zW], rotation: [0, 0, side > 0 ? -ang * 0.4 : ang * 0.4] });
      }
    }
    // finial: a short pinnacle with a gold crystal on top
    const fin = lathe([[0.2, 0], [0.2, 0.1], [0.12, 0.18], [0.1, 0.45], [0.16, 0.52], [0.05, 0.62], [0, 0.66]], { segments: 8 }).setColor(NAVE_STONE.dress);
    stone.append(fin, { position: [CX, apexY + 0.05, zW] });
    const gem = lathe([[0, 0], [0.11, 0.14], [0, 0.34]], { segments: 6 }).setColor(gold);
    glow.append(gem, { position: [CX, apexY + 0.68, zW] });
    // the eye in the gable field (same emblem as the banners), gold ring + cyan lens
    const ey = 3.66;
    const ez = NAVE.zSouth + 0.06;
    const ringG = sweep(ellipsePath(0.32, 0.32, 40), { closed: true, radius: 0.045, radialSegments: 5 }).setColor(gold);
    glow.append(ringG, { position: [CX, ey, ez] });
    const lens = sweep(ellipsePath(0.2, 0.1, 28), { closed: true, radius: 0.03, radialSegments: 5 }).setColor(cyan);
    glow.append(lens, { position: [CX, ey, ez] });
    glow.append(lathe([[0, -0.03], [0.055, 0], [0, 0.03]], { segments: 10 }).setColor(cyan), { position: [CX, ey, ez + 0.02], rotation: [Math.PI / 2, 0, 0] });
    // the field behind the eye: a smooth dressed panel, proud of the gable masonry
    const field = bevelBox(0.95, 0.95, 0.08, { bevel: 0.04, segments: 1 }).setColor(0x4a5292);
    stone.append(field, { position: [CX, ey, NAVE.zSouth + 0.01], rotation: [0, 0, Math.PI / 4] });
  }

  // --- buttress pinnacles flanking the gable, with a column of cyan runes ---
  const pinX = baseHalf + 0.33;
  for (const side of [-1, 1]) {
    const x = CX + side * pinX;
    const z = NAVE.zSouth + 0.25;
    const plinth = bevelBox(0.78, 0.7, 0.78, { bevel: 0.06, segments: 1 }).setColor(0x5e68aa);
    paintBlock(plinth, 1.2, 0.7, 1.3);
    stone.append(plinth, { position: [x, FT + 0.35, z] });
    const shaftTop = 3.4;
    const shaft = bevelBox(0.58, shaftTop - (FT + 0.7), 0.58, { bevel: 0.05, segments: 1 }).setColor(NAVE_STONE.dress);
    paintBlock(shaft, 1.15, 0.7, 1.3);
    stone.append(shaft, { position: [x, (shaftTop + FT + 0.7) / 2, z] });
    // set-off bands
    for (const yb of [FT + 0.72, 0.2, shaftTop]) {
      const band = bevelBox(0.68, 0.12, 0.68, { bevel: 0.04, segments: 1 }).setColor(0x7880c4);
      stone.append(band, { position: [x, yb, z] });
    }
    // pyramidal cap with crockets and a knob
    const cap = lathe([[0.42, 0], [0.38, 0.06], [0, 1.25]], { segments: 4 }).setColor(NAVE_STONE.dress);
    stone.append(cap, { position: [x, shaftTop + 0.06, z], rotation: [0, Math.PI / 4, 0] });
    for (const k of [0.35, 0.7]) {
      for (let q = 0; q < 4; q++) {
        const a = (q / 4) * Math.PI * 2;
        const rr = 0.38 * (1 - k) + 0.05;
        const knob = lathe([[0, 0], [0.06, 0.03], [0.08, 0.09], [0, 0.15]], { segments: 5 }).setColor(0x7880c4);
        stone.append(knob, { position: [x + Math.cos(a) * rr, shaftTop + 0.06 + 1.25 * k, z + Math.sin(a) * rr] });
      }
    }
    const knob = lathe([[0, 0], [0.1, 0.06], [0.12, 0.16], [0, 0.3]], { segments: 6 }).setColor(NAVE_STONE.dress);
    stone.append(knob, { position: [x, shaftTop + 1.28, z] });
    // rune column on the front face
    for (let k = 0; k < 4; k++) {
      const g = buildGlyphs([{ pos: [0, 0, 0], glyph: (k * 5 + (side > 0 ? 3 : 0)) % 8, size: 0.3, color: cyan, phase: 0 }]);
      glow.append(g, { position: [x, -2.9 + k * 1.05, z + 0.296], scale: [1, 1, 0.4] });
    }
  }

  // --- the passage floor: flagstones through the orders to the sanctum wall, a gold sill inlay ---
  const inner = THRESHOLD_ORDERS[2];
  const ph = halfOf(inner.rIn);
  const P = THRESHOLD_PASSAGE;
  // passage floor (the nave flagstones stop at the gable face)
  stone.append(flagstones(CX - ph - 0.5, CX + ph + 0.5, P.z1 - 0.05, NAVE.zSouth, FT, seed + 30));
  // gold sill: a thin inlaid line across the passage where the inner order ends, with diamond ends
  const sill = bevelBox(2 * ph - 0.3, 0.02, 0.07, { bevel: 0 }).setColor(gold);
  glow.append(sill, { position: [CX, FT + 0.006, P.z0 + 0.05] });
  for (const side of [-1, 1]) {
    const d = bevelBox(0.16, 0.02, 0.16, { bevel: 0 }).setColor(gold);
    glow.append(d, { position: [CX + side * (ph - 0.15), FT + 0.006, P.z0 + 0.05], rotation: [0, Math.PI / 4, 0] });
  }

  return { stone, glow };
}

/** Pinnacle x offset from the axis, for the banner layout (banners must clear the pinnacles). */
export const THRESHOLD_PINNACLE_HALF = 4.3 + 0.33 + 0.29;
