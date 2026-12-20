/**
 * Rune mask (owner: pbr-7, wave 7 slice): an original stave-and-branch glyph row for the rune slab panel.
 * The glyphs are authored here (not a historical alphabet): a stave plus branches, chevrons, a diamond or a hook,
 * with small dots between word groups. R = groove depth 0..1 (flat floor, soft walls), G = a wide soft halo (the
 * glow spilling onto the stone around the groove), drawn in white on black.
 * Canvas u = panel local +x (reader's right), v = panel local +z (toward the reader).
 */
type Seg = [number, number, number, number];
interface Glyph {
  segs: Seg[];
  dots?: [number, number][];
  arcs?: [number, number, number, number, number][];
}

// unit box: x 0..1 (left to right), y 0..1 (top to bottom)
// pbr-7b (creative-7 r1: the old row read as Latin "Y T H P X"): angular, asymmetric stave-and-branch forms with
// notches, combs and offset chevrons, no letter shapes; cut with square ends and mitred joins.
const GLYPHS: Glyph[] = [
  // stave, a notch (two branches meeting on the right), a short down-left foot
  { segs: [[0.42, 0, 0.42, 1], [0.42, 0.12, 0.86, 0.34], [0.86, 0.34, 0.42, 0.56], [0.42, 0.8, 0.14, 0.98]] },
  // leaning stave with a two-step comb on its left
  { segs: [[0.62, 0, 0.4, 1], [0.58, 0.18, 0.18, 0.3], [0.52, 0.44, 0.12, 0.56]] },
  // stave with an offset chevron opening left and a high tick
  { segs: [[0.5, 0, 0.5, 1], [0.86, 0.36, 0.5, 0.56], [0.5, 0.56, 0.86, 0.76], [0.5, 0.14, 0.2, 0.02]] },
  // split stave: two short staves joined by a zigzag
  { segs: [[0.2, 0, 0.2, 0.5], [0.8, 0.5, 0.8, 1], [0.2, 0.5, 0.5, 0.32], [0.5, 0.32, 0.8, 0.5]] },
  // stave with a closed angular loop low on the right and a dot
  { segs: [[0.34, 0, 0.34, 1], [0.34, 0.5, 0.8, 0.64], [0.8, 0.64, 0.34, 0.86]], dots: [[0.76, 0.18]] },
  // bent stave (a knee) with a crossbar through the knee
  { segs: [[0.3, 0, 0.62, 0.5], [0.62, 0.5, 0.3, 1], [0.24, 0.42, 0.86, 0.58]] },
  // stave with branches up-left and down-right (a lightning stroke)
  { segs: [[0.5, 0, 0.5, 1], [0.5, 0.36, 0.14, 0.12], [0.5, 0.64, 0.86, 0.88]] },
  // open triangle hanging from a short bar, stave below its apex
  { segs: [[0.16, 0.06, 0.84, 0.06], [0.16, 0.06, 0.5, 0.56], [0.84, 0.06, 0.5, 0.56], [0.5, 0.56, 0.5, 1]] },
  // stave with a hooked top (right then down) and a mid branch to the left
  { segs: [[0.4, 0, 0.4, 1], [0.4, 0, 0.82, 0.12], [0.82, 0.12, 0.82, 0.38], [0.4, 0.62, 0.12, 0.44]] },
];

/** The row: glyph indices, -1 = a word dot. */
// pbr-7b (creative-7 r2): six bold glyphs (at ff the nine small ones read as pale dashes)
const ROW = [0, 3, 7, -1, 6, 8, 5];

export interface RuneMaskOptions {
  /** panel size in metres (canvas aspect follows it) */
  width: number;
  depth: number;
  /** glyph height, stroke width (m) */
  glyphH?: number;
  stroke?: number;
  px?: number;
}

/**
 * Procedural geometric rune glyph atlas from tools/pbr/runeAtlas.py (V groove in R, halo in G):
 * 3 x 3 cells of ATLAS_CELL px, each glyph ATLAS_GH px tall and centred. Cells 0..7 are original
 * stave-and-node glyphs, cell 8 is the word dot. Each glyph gets its own slot (its measured width
 * incl. the V, runeAtlas.py W 40, + a gap).
 */
const ATLAS_CELL = 384;
const ATLAS_GH = 256;
const ATLAS_ROW = [0, 1, 2, 8, 6, 4, 5];
/** glyph widths in glyph heights (runeAtlas.py output, W 40) and the gap between slots */
const ATLAS_W = [0.641, 0.617, 0.695, 0.625, 0.75, 0.652, 0.75, 0.633, 0.176];
const ATLAS_GAP = 0.08;

export function makeRuneMask(o: RuneMaskOptions, atlas?: CanvasImageSource): HTMLCanvasElement {
  const W = o.px ?? 1024;
  const ppm = W / o.width;
  const H = Math.round(o.depth * ppm);
  const gh = (o.glyphH ?? 0.34) * ppm;
  const sw = (o.stroke ?? 0.03) * ppm;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const g = c.getContext('2d', { willReadFrequently: true })!;
  g.fillStyle = '#000';
  g.fillRect(0, 0, W, H);
  // layout: glyphs 0.62 x gh wide, dots narrower; centred
  const slot = (k: number): number => (k < 0 ? gh * 0.32 : gh * 0.72);
  const total = ROW.reduce((a, k) => a + slot(k), 0);
  const draw = (width: number, blur: number, alpha: number): void => {
    g.save();
    g.filter = blur > 0 ? `blur(${blur}px)` : 'none';
    g.strokeStyle = `rgba(255,255,255,${alpha})`;
    g.fillStyle = g.strokeStyle;
    g.lineWidth = width;
    // angular cuts (pbr-7b): square ends, mitred joins; the blurred passes still give soft walls
    g.lineCap = 'square';
    g.lineJoin = 'miter';
    g.miterLimit = 3;
    let x = (W - total) / 2;
    const y0 = (H - gh) / 2;
    for (const k of ROW) {
      const sx = slot(k);
      if (k < 0) {
        g.beginPath();
        g.arc(x + sx / 2, y0 + gh * 0.5, width * 0.75, 0, Math.PI * 2);
        g.fill();
      } else {
        const gl = GLYPHS[k];
        const ox = x + (sx - gh * 0.5) / 2;
        const P = (u: number, v: number): [number, number] => [ox + u * gh * 0.5, y0 + v * gh];
        g.beginPath();
        for (const [a, b, cc, d] of gl.segs) {
          g.moveTo(...P(a, b));
          g.lineTo(...P(cc, d));
        }
        for (const [cx, cy, r, a0, a1] of gl.arcs ?? []) {
          const [px, py] = P(cx, cy);
          g.moveTo(px + Math.cos(a0) * r * gh * 0.5, py + Math.sin(a0) * r * gh);
          g.ellipse(px, py, r * gh * 0.5, r * gh, 0, a0, a1);
        }
        g.stroke();
        for (const [dx, dy] of gl.dots ?? []) {
          g.beginPath();
          g.arc(...P(dx, dy), width * 0.62, 0, Math.PI * 2);
          g.fill();
        }
      }
      x += sx;
    }
    g.restore();
  };
  if (atlas) {
    // each cell is drawn so its glyph is gh tall, centred in its slot; 'lighten' keeps the max where halos overlap
    const k = gh / ATLAS_GH;
    const cw = ATLAS_CELL * k;
    const slotA = (i: number): number => gh * (ATLAS_W[i] + ATLAS_GAP);
    const totalA = ATLAS_ROW.reduce((a, i) => a + slotA(i), 0);
    let xa = (W - totalA) / 2;
    g.globalCompositeOperation = 'lighten';
    for (const i of ATLAS_ROW) {
      const sx = slotA(i);
      g.drawImage(atlas, (i % 3) * ATLAS_CELL, Math.floor(i / 3) * ATLAS_CELL, ATLAS_CELL, ATLAS_CELL, xa + sx / 2 - cw / 2, H / 2 - cw / 2, cw, cw);
      xa += sx;
    }
    g.globalCompositeOperation = 'source-over';
    return c;
  }
  // halo first (copied to G below), then the groove: soft wall, flat floor on top (lighten keeps the max)
  draw(sw * 2.2, sw * 1.6, 1);
  const halo = g.getImageData(0, 0, W, H);
  g.fillStyle = '#000';
  g.fillRect(0, 0, W, H);
  draw(sw * 1.25, sw * 0.22, 1);
  g.globalCompositeOperation = 'lighten';
  draw(sw * 0.62, 0, 1);
  g.globalCompositeOperation = 'source-over';
  const groove = g.getImageData(0, 0, W, H);
  for (let i = 0; i < groove.data.length; i += 4) {
    groove.data[i + 1] = halo.data[i];
    groove.data[i + 2] = 0;
    groove.data[i + 3] = 255;
  }
  g.putImageData(groove, 0, 0);
  return c;
}
