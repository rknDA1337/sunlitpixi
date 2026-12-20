import { CanvasSource, Texture } from 'pixi.js';
import type { ALPHA_MODES, SCALE_MODE } from 'pixi.js';
import { MeshBuilder } from './MeshBuilder.ts';
import type { ColorLike } from './color.ts';

/*
 * Canvas texture helpers (browser only: they create a <canvas>).
 * Base-color and emissive textures always decode as sRGB in @pixi/3d, so draw with normal CSS colors.
 * Texture V runs DOWN the image (v = 0 is the top row), so card geometry maps its top edge to the cell top.
 */

export type Draw2D = (ctx: CanvasRenderingContext2D, width: number, height: number) => void;

export interface CanvasTextureOptions {
  /** Wrap mode 'repeat' (tiling) instead of clamp. Default false. */
  repeat?: boolean;
  /** Generate mipmaps (recommended for anything minified in 3D). Default true. */
  mipmaps?: boolean;
  /** Filtering. Default 'linear'. */
  filter?: SCALE_MODE;
  /** Anisotropic filtering (1..16). Default 4 when mipmapped. */
  anisotropy?: number;
  /**
   * Upload alpha straight ('no-premultiply-alpha', default: keeps cut-out edge colors from going dark under
   * alphaMode 'mask') or 'premultiply-alpha-on-upload' (for alphaMode 'blend' in pixi's usual way).
   */
  alphaMode?: ALPHA_MODES;
  willReadFrequently?: boolean;
  label?: string;
}

function createCanvas(w: number, h: number): HTMLCanvasElement {
  if (typeof document === 'undefined') throw new Error('kit textures need a DOM (browser)');
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

/**
 * Draws into a fresh canvas and wraps it as a pixi Texture set up for 3D (mipmaps, wrap, filtering).
 * ```ts
 * const bark = makeCanvasTexture(256, 256, (ctx, w, h) => { ctx.fillStyle = '#6b4b32'; ctx.fillRect(0, 0, w, h); },
 *   { repeat: true });
 * new Material3D({ baseColorTexture: bark, uvTransform: new Matrix().scale(2, 4) });
 * ```
 */
export function makeCanvasTexture(width: number, height: number, draw: Draw2D, opts: CanvasTextureOptions = {}): Texture {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d', opts.willReadFrequently ? { willReadFrequently: true } : undefined);
  if (!ctx) throw new Error('kit.makeCanvasTexture: no 2D context');
  draw(ctx, width, height);
  const mip = opts.mipmaps ?? true;
  const source = new CanvasSource({
    resource: canvas,
    autoGenerateMipmaps: mip,
    addressMode: opts.repeat ? 'repeat' : 'clamp-to-edge',
    scaleMode: opts.filter ?? 'linear',
    mipmapFilter: opts.filter ?? 'linear',
    maxAnisotropy: opts.anisotropy ?? (mip ? 4 : 1),
    alphaMode: opts.alphaMode ?? 'no-premultiply-alpha',
    label: opts.label,
  });
  return new Texture({ source, label: opts.label });
}

export interface CardAtlasOptions extends Omit<CanvasTextureOptions, 'repeat'> {
  /** Number of cells. */
  cells: number;
  /** Cell size in pixels: number (square) or [w, h]. Default 128. */
  cellSize?: number | [number, number];
  /** Columns (default: ceil(sqrt(cells))). */
  cols?: number;
  /** Transparent gutter around each cell, in pixels (avoids mip/filter bleed). Default 4. */
  gutter?: number;
  /**
   * CSS color painted at near-zero alpha behind everything, so filtered cut-out edges pick up this color
   * instead of black. Usually the dominant leaf/petal color. Default none.
   */
  matte?: string;
  /** Draw cell `index`; the context is translated and clipped to the cell (0,0)-(w,h). */
  draw: (ctx: CanvasRenderingContext2D, index: number, width: number, height: number) => void;
}

export interface CardAtlas {
  texture: Texture;
  cols: number;
  rows: number;
  cellWidth: number;
  cellHeight: number;
  /** UV rect of cell i: [u0, vTop, u1, vBottom] (v grows downward). */
  uv(i: number): [number, number, number, number];
}

/**
 * N alpha-masked cells (leaf clusters, flowers, grass tufts, ferns) in one texture: one material and one
 * draw call for every card that uses it. Use with `Material3D({ alphaMode: 'mask', baseColorTexture })`.
 * ```ts
 * const leaves = makeCardAtlas({ cells: 4, cellSize: 128, matte: '#4c7a2c',
 *   draw: (ctx, i, w, h) => { ctx.fillStyle = '#4c7a2c'; ctx.beginPath(); ctx.ellipse(w / 2, h / 2, w * 0.4, h * 0.45, i, 0, 7); ctx.fill(); } });
 * const card = cardQuad(leaves.uv(2), 0.6, 0.6);
 * ```
 */
export function makeCardAtlas(o: CardAtlasOptions): CardAtlas {
  const [cw, ch] = typeof o.cellSize === 'number' ? [o.cellSize, o.cellSize] : (o.cellSize ?? [128, 128]);
  const cols = Math.max(1, o.cols ?? Math.ceil(Math.sqrt(o.cells)));
  const rows = Math.max(1, Math.ceil(o.cells / cols));
  const g = o.gutter ?? 4;
  const W = cols * (cw + 2 * g);
  const H = rows * (ch + 2 * g);
  const texture = makeCanvasTexture(
    W,
    H,
    (ctx) => {
      if (o.matte) {
        ctx.globalAlpha = 0.02;
        ctx.fillStyle = o.matte;
        ctx.fillRect(0, 0, W, H);
        ctx.globalAlpha = 1;
      }
      for (let i = 0; i < o.cells; i++) {
        const cx = (i % cols) * (cw + 2 * g) + g;
        const cy = Math.floor(i / cols) * (ch + 2 * g) + g;
        ctx.save();
        ctx.translate(cx, cy);
        ctx.beginPath();
        ctx.rect(0, 0, cw, ch);
        ctx.clip();
        o.draw(ctx, i, cw, ch);
        ctx.restore();
      }
    },
    { ...o, repeat: false },
  );
  return {
    texture,
    cols,
    rows,
    cellWidth: cw,
    cellHeight: ch,
    uv(i: number) {
      const cx = (i % cols) * (cw + 2 * g) + g;
      const cy = Math.floor(i / cols) * (ch + 2 * g) + g;
      return [cx / W, cy / H, (cx + cw) / W, (cy + ch) / H];
    },
  };
}

export interface CardOptions {
  /** Pivot: 'bottom' (default, stands on the ground) or 'center'. */
  pivot?: 'bottom' | 'center';
  /** Emit back faces too (no doubleSided material needed; back lit correctly). Default true. */
  doubleSided?: boolean;
  /** Bend the normals outward from the card center (fakes a rounded bush when lit). 0..1. Default 0. */
  normalBulge?: number;
  color?: ColorLike;
}

/**
 * A vertical quad in the XY plane facing +Z, mapped to an atlas cell (top of cell at the top of the card).
 * ```ts
 * const card = cardQuad(atlas.uv(0), 0.8, 1.0);
 * ```
 */
export function cardQuad(uv: readonly number[], width: number, height: number, o: CardOptions = {}): MeshBuilder {
  const [u0, vt, u1, vb] = uv;
  const y0 = o.pivot === 'center' ? -height / 2 : 0;
  const y1 = y0 + height;
  const hw = width / 2;
  const bulge = o.normalBulge ?? 0;
  const b = new MeshBuilder();
  b.beginPart();
  const corner = (x: number, y: number, u: number, v: number, nz: number) => {
    const cx = (x / hw) * bulge, cy = ((y - (y0 + y1) / 2) / (height / 2)) * bulge;
    const l = Math.hypot(cx, cy, 1);
    return b.addVertex(x, y, 0, cx / l, cy / l, nz / l, u, v, o.color ?? 0xffffff);
  };
  const a = corner(-hw, y0, u0, vb, 1), c = corner(hw, y0, u1, vb, 1), d = corner(hw, y1, u1, vt, 1), e = corner(-hw, y1, u0, vt, 1);
  b.quad(a, c, d, e);
  if (o.doubleSided ?? true) {
    const a2 = corner(-hw, y0, u0, vb, -1), c2 = corner(hw, y0, u1, vb, -1), d2 = corner(hw, y1, u1, vt, -1), e2 = corner(-hw, y1, u0, vt, -1);
    b.quad(a2, e2, d2, c2);
  }
  b.endPart();
  return b;
}

/**
 * `count` cards rotated evenly around Y (an X-shaped tuft for 2, a star for 3). One part per card.
 * ```ts
 * const tuft = crossedCards(atlas.uv(1), 0.5, 0.4, 3);
 * ```
 */
export function crossedCards(uv: readonly number[], width: number, height: number, count = 2, o: CardOptions = {}): MeshBuilder {
  const out = new MeshBuilder();
  const card = cardQuad(uv, width, height, o);
  for (let i = 0; i < count; i++) out.append(card, { rotation: [0, (i / count) * Math.PI, 0] });
  return out;
}
