import type { Texture } from 'pixi.js';
import { makeCanvasTexture, makeCardAtlas, makeRng, type CardAtlas } from '../../../geometry/kit/index.ts';
import { NAT_CANOPY_ON } from '../../../look/pbr/natCanopy';

/**
 * Painted leaf-cluster atlas for every tree canopy (owner: trees). One texture -> one material -> one draw.
 *
 * The texture carries only VALUE and a little warm/cool temperature (near-white greens); the hue comes from
 * the card vertex colours (palette leafDeep..leafWarm), so one atlas serves oaks, birches and blossoms.
 * Each cell is a rosette of fat almond leaves, painted two-tone (sunny half / cool half + light midrib),
 * back leaves darker than front leaves, so a single card already reads as a little hand-painted sprig.
 * Fat shapes + gutters + a matte colour keep the alpha cut-out stable under mipmapping (no shimmer).
 *
 * (wave 8, nature-8; `?slice=1` + NAT_CANOPY_ON only) The leaves get a cut, serrated edge (coarse forward-pointing teeth, >= 3 px
 * at mip 0, so they survive the first mips and then melt into the almond), and `getLeafNormalAtlas()` draws a
 * tangent-space normal atlas with the SAME leaf layout (same rng replay): each leaf domed across its width plus a tilt
 * of its own (natCanopy.ts reads it as the leaf micro-normal). Flag off: the shipped atlas, call for call.
 */
export const LEAF_ATLAS_CELL = 256;
export const LEAF_CELLS = 6;
const COLS = 3;
const GUTTER = 8;

let cached: CardAtlas | null = null;
let cachedNormal: Texture | null = null;

function leaf(ctx: CanvasRenderingContext2D, len: number, wid: number, value: number, warm: number): void {
  // Almond leaf from the base (0,0) to the tip (len,0).
  const shade = (v: number, t: number) => {
    // t: 0 = cool (blue-green grey), 1 = warm (sunny yellow-white)
    const r = Math.round(255 * v * (0.9 + 0.06 * t));
    const g = Math.round(255 * v * (0.97 + 0.02 * t));
    const b = Math.round(255 * v * (0.92 - 0.1 * t));
    return `rgb(${Math.min(r, 255)},${Math.min(g, 255)},${Math.max(b, 0)})`;
  };
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.bezierCurveTo(len * 0.25, -wid * 1.05, len * 0.72, -wid * 0.8, len, 0);
  ctx.bezierCurveTo(len * 0.72, wid * 0.8, len * 0.25, wid * 1.05, 0, 0);
  ctx.closePath();
  ctx.fillStyle = shade(value * 0.86, 0.15 * warm);
  ctx.fill();
  // sunny half (one side of the midrib)
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.bezierCurveTo(len * 0.25, -wid * 1.0, len * 0.72, -wid * 0.76, len * 0.98, -wid * 0.02);
  ctx.lineTo(0, 0);
  ctx.closePath();
  ctx.fillStyle = shade(value, 0.55 + 0.45 * warm);
  ctx.fill();
  // midrib
  ctx.strokeStyle = shade(Math.min(1, value * 1.08), 1);
  ctx.lineWidth = Math.max(1.5, wid * 0.12);
  ctx.beginPath();
  ctx.moveTo(len * 0.04, 0);
  ctx.quadraticCurveTo(len * 0.5, -wid * 0.06, len * 0.9, 0);
  ctx.stroke();
  // soft painted edge (darker rim, low alpha) gives each leaf a readable shape against the next
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.bezierCurveTo(len * 0.25, -wid * 1.05, len * 0.72, -wid * 0.8, len, 0);
  ctx.bezierCurveTo(len * 0.72, wid * 0.8, len * 0.25, wid * 1.05, 0, 0);
  ctx.strokeStyle = 'rgba(70, 100, 60, 0.35)';
  ctx.lineWidth = 2.5;
  ctx.stroke();
}

/** One leaf of a cell, in the order the shipped draw consumed its rng. */
interface LeafSpec {
  x: number;
  y: number;
  a: number;
  len: number;
  wid: number;
  value: number;
  warm: number;
  layer: number;
}

/** Replays the shipped cell rng (same calls, same order) into a leaf list. */
function cellLeaves(i: number, w: number, h: number): LeafSpec[] {
  const rng = makeRng(9100 + i * 31);
  const cx = w / 2;
  const cy = h / 2;
  // Fat rounded rosettes: back ring of darker leaves, front ring lighter and shorter.
  const n = 11 + (i % 3) * 2;
  const rot = rng.range(0, Math.PI * 2);
  const out: LeafSpec[] = [];
  for (let k = 0; k < n; k++) {
    const layer = k / (n - 1); // 0 = back, 1 = front
    const a = rot + k * 2.399963 + rng.spread(0.35); // golden-angle spiral: even coverage
    const len = w * rng.range(0.27, 0.37) * (1 - 0.3 * layer);
    const d = rng.range(0.03, 0.12) * w * (1 - layer * 0.7);
    const wid = len * rng.range(0.38, 0.48);
    const value = Math.min(1, 0.8 + 0.2 * layer + rng.spread(0.03));
    const warm = rng.range(0, 1) * (0.4 + 0.6 * layer);
    out.push({ x: cx + Math.cos(a) * d, y: cy + Math.sin(a) * d, a, len, wid, value, warm, layer });
  }
  return out;
}

/**
 * (slice) The almond outline with coarse forward-pointing teeth (birch / lime style double-serrate, simplified),
 * leaf-local: base (0,0) to tip (len,0). Teeth from 14 % to 94 % of the length; none at the base and the tip.
 */
function serratedPath(ctx: CanvasRenderingContext2D, len: number, wid: number): void {
  const bz = (t: number, p0: number, p1: number, p2: number, p3: number) => {
    const u = 1 - t;
    return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3;
  };
  const N = 44;
  const teeth = Math.max(6, Math.round(len / 11));
  const depth = Math.max(2.6, len * 0.045);
  const pts: number[] = [];
  for (const side of [-1, 1]) {
    for (let s = 0; s <= N; s++) {
      const t = side < 0 ? s / N : 1 - s / N;
      const x = bz(t, 0, len * 0.25, len * 0.72, len);
      const y = side * bz(t, 0, wid * 1.05, wid * 0.8, 0);
      let off = 0;
      if (t > 0.14 && t < 0.94) {
        const q = ((t - 0.14) / 0.8) * teeth;
        const f = q - Math.floor(q); // sawtooth: ramps out toward the tip, drops back (teeth point forward)
        off = -depth * (1 - f) * (Math.floor(q) % 2 === 0 ? 1 : 0.55);
      }
      pts.push(x, y + side * off);
    }
  }
  ctx.beginPath();
  ctx.moveTo(pts[0], pts[1]);
  for (let p = 2; p < pts.length; p += 2) ctx.lineTo(pts[p], pts[p + 1]);
  ctx.closePath();
}

/**
 * (slice) The leaf, cut along the serrated outline, painted nearly flat (the sunny / cool halves only 4 % apart, not
 * 14 %; mean value 0.92 = the shipped mean, so the autumn ramp's tip stop (hue 52) takes no more pixels: GI key): the light comes from the micro-normal atlas, so a painted fixed light would fight it. A light midrib and
 * three faint pairs of side veins give the leaf surface its micro detail.
 */
function leafSerrated(ctx: CanvasRenderingContext2D, len: number, wid: number, value: number, warm: number): void {
  const shade = (v: number, t: number, a = 1) => {
    const r = Math.round(255 * v * (0.9 + 0.06 * t));
    const g = Math.round(255 * v * (0.97 + 0.02 * t));
    const b = Math.round(255 * v * (0.92 - 0.1 * t));
    return `rgba(${Math.min(r, 255)},${Math.min(g, 255)},${Math.max(b, 0)},${a})`;
  };
  ctx.save();
  serratedPath(ctx, len, wid);
  ctx.clip();
  ctx.fillStyle = shade(value * 0.9, 0.3 * warm);
  ctx.fillRect(-2, -wid * 1.3, len + 4, wid * 2.6);
  ctx.fillStyle = shade(value * 0.94, 0.5 + 0.45 * warm);
  ctx.fillRect(-2, -wid * 1.3, len + 4, wid * 1.3);
  // veins: midrib + 3 pairs of side veins toward the tip
  ctx.strokeStyle = shade(Math.min(1, value * 1.1), 1, 0.85);
  ctx.lineWidth = Math.max(1.4, wid * 0.1);
  ctx.beginPath();
  ctx.moveTo(len * 0.04, 0);
  ctx.quadraticCurveTo(len * 0.5, -wid * 0.06, len * 0.9, 0);
  ctx.stroke();
  ctx.lineWidth = Math.max(0.9, wid * 0.045);
  ctx.strokeStyle = shade(Math.min(1, value * 1.06), 1, 0.45);
  for (let k = 0; k < 3; k++) {
    const x0 = len * (0.2 + 0.22 * k);
    for (const side of [-1, 1]) {
      ctx.beginPath();
      ctx.moveTo(x0, 0);
      ctx.quadraticCurveTo(x0 + len * 0.08, side * wid * 0.35, x0 + len * 0.17, side * wid * 0.62);
      ctx.stroke();
    }
  }
  ctx.restore();
  serratedPath(ctx, len, wid);
  ctx.strokeStyle = 'rgba(60, 90, 50, 0.3)';
  ctx.lineWidth = 1.6;
  ctx.stroke();
}

/** Normal xy in r, g; b = the leaf's transmission (1 = thin, glows fully; natCanopy ncMicro.w mixes it in). */
function encode(nx: number, ny: number, tr = 1): string {
  const c = (v: number) => Math.max(0, Math.min(255, Math.round(128 + 127 * Math.max(-1, Math.min(1, v)))));
  return `rgb(${c(nx)},${c(ny)},${Math.round(255 * Math.max(0, Math.min(1, tr)))})`;
}

/**
 * (slice) One leaf of the normal atlas: tangent-space tilt in CANVAS axes (x right = +u, y down = +v), encoded
 * 0.5 + 0.5 x tilt. Each half domes from the midrib (the leaf's own tilt) to the edge (tilted outward by `cup`).
 */
function leafNormal(ctx: CanvasRenderingContext2D, s: LeafSpec, tx: number, ty: number, tr = 1): void {
  const cup = 0.85;
  const ca = Math.cos(s.a);
  const sa = Math.sin(s.a);
  // leaf-local (x along the midrib, y across) -> canvas
  const toCanvas = (lx: number, ly: number): [number, number] => [lx * ca - ly * sa, lx * sa + ly * ca];
  for (const side of [-1, 1]) {
    ctx.save();
    serratedPath(ctx, s.len, s.wid);
    ctx.clip();
    ctx.beginPath();
    ctx.rect(-2, side < 0 ? -s.wid * 1.3 : 0, s.len + 4, s.wid * 1.3);
    const g = ctx.createLinearGradient(0, 0, 0, side * s.wid * 0.85);
    const [c0x, c0y] = toCanvas(tx, ty);
    const [c1x, c1y] = toCanvas(tx, ty + side * cup);
    // thicker along the midrib, thin at the edge (lead r2: transmission by leaf thickness and edge)
    g.addColorStop(0, encode(c0x, c0y, tr * 0.8));
    g.addColorStop(1, encode(c1x, c1y, tr));
    ctx.fillStyle = g;
    ctx.fill();
    ctx.restore();
  }
}

/** The shared canopy leaf atlas (built once, browser only). */
export function getLeafAtlas(): CardAtlas {
  if (cached) return cached;
  cached = makeCardAtlas({
    cells: LEAF_CELLS,
    cellSize: LEAF_ATLAS_CELL,
    cols: COLS,
    gutter: GUTTER,
    matte: '#c9d9b2',
    willReadFrequently: true,
    label: 'tree-leaf-atlas',
    draw: (ctx, i, w, h) => {
      for (const s of cellLeaves(i, w, h)) {
        ctx.save();
        ctx.translate(s.x, s.y);
        ctx.rotate(s.a);
        if (NAT_CANOPY_ON) leafSerrated(ctx, s.len, s.wid, s.value, s.warm);
        else leaf(ctx, s.len, s.wid, s.value, s.warm);
        ctx.restore();
      }
    },
  });
  return cached;
}

/**
 * (slice) Tangent-space normal atlas in the leaf atlas's layout (opaque; flat (0.5, 0.5) between leaves). Raw
 * values (not sRGB-decoded: only base colour / emissive slots decode). Each leaf: back leaves lean out of the rosette,
 * front leaves face the viewer, every leaf a seeded tilt of its own.
 */
export function getLeafNormalAtlas(): Texture {
  if (cachedNormal) return cachedNormal;
  const cw = LEAF_ATLAS_CELL;
  const rows = Math.ceil(LEAF_CELLS / COLS);
  const W = COLS * (cw + 2 * GUTTER);
  const H = rows * (cw + 2 * GUTTER);
  cachedNormal = makeCanvasTexture(
    W,
    H,
    (ctx) => {
      ctx.fillStyle = encode(0, 0);
      ctx.fillRect(0, 0, W, H);
      for (let i = 0; i < LEAF_CELLS; i++) {
        const x0 = (i % COLS) * (cw + 2 * GUTTER) + GUTTER;
        const y0 = Math.floor(i / COLS) * (cw + 2 * GUTTER) + GUTTER;
        const trng = makeRng(9300 + i * 31);
        // per-leaf transmission (own seed: the tilts above stay as they were): ~40 % thick leaves stay dark
        const vrng = makeRng(9700 + i * 37);
        ctx.save();
        ctx.translate(x0, y0);
        ctx.beginPath();
        ctx.rect(0, 0, cw, cw);
        ctx.clip();
        for (const s of cellLeaves(i, cw, cw)) {
          // leaf-local tilt: back leaves lean out along their midrib, plus a seeded tilt of their own
          const tx = 0.42 * (1 - s.layer) + trng.spread(0.45);
          const ty = trng.spread(0.5);
          const tr = vrng.chance(0.4) ? vrng.range(0.2, 0.45) : vrng.range(0.75, 1.0);
          ctx.save();
          ctx.translate(s.x, s.y);
          ctx.rotate(s.a);
          leafNormal(ctx, s, tx, ty, tr);
          ctx.restore();
        }
        ctx.restore();
      }
    },
    { repeat: false, label: 'tree-leaf-normal-atlas' },
  );
  return cachedNormal;
}
