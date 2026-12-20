import { Texture } from 'pixi.js';
import { FINALE, PALETTE } from '../look/palette';

/**
 * Small graphic comic glyphs drawn on a canvas (creatures-owned; the shared ProceduralTextures.ts is frozen).
 * Ligne claire: flat palette fills, one thick espresso contour, no gradients.
 */

const css = (hex: number) => `#${hex.toString(16).padStart(6, '0')}`;

/** Texture aspect (width / height) of the alert glyph, for Sprite3D sizing. */
export const ALERT_GLYPH_ASPECT = 160 / 256;

/**
 * Enemy "!" alert: a slim tapered exclamation mark (gold, cream highlight stripe, espresso contour)
 * with two short manga surprise ticks on each side. No starburst plaque: it reads at 10 m without
 * covering the creature.
 */
export function createAlertGlyphTexture(): Texture {
  const w = 160;
  const h = 256;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;
  ctx.clearRect(0, 0, w, h);
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  const ink = css(PALETTE.inkEspresso);
  const cx = w / 2;

  // Surprise ticks (emanata): short strokes fanning out from the top of the bar.
  ctx.strokeStyle = ink;
  ctx.lineWidth = 12;
  const ticks: [number, number, number, number][] = [
    [cx - 38, 40, cx - 62, 20],
    [cx - 42, 78, cx - 70, 74],
    [cx + 38, 40, cx + 62, 20],
    [cx + 42, 78, cx + 70, 74],
  ];
  for (const [x0, y0, x1, y1] of ticks) {
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    ctx.stroke();
  }

  // Tapered bar: wide rounded top, narrow foot, a slight forward lean.
  const bar = new Path2D();
  const top = 20;
  const foot = 176;
  bar.moveTo(cx - 25, top + 14);
  bar.quadraticCurveTo(cx - 24, top - 4, cx + 2, top - 2);
  bar.quadraticCurveTo(cx + 28, top, cx + 26, top + 16);
  bar.lineTo(cx + 9, foot);
  bar.quadraticCurveTo(cx, foot + 8, cx - 8, foot);
  bar.closePath();
  const dot = new Path2D();
  dot.ellipse(cx - 2, 218, 17, 16, -0.15, 0, Math.PI * 2);

  for (const p of [bar, dot]) {
    ctx.lineWidth = 12;
    ctx.strokeStyle = ink;
    ctx.stroke(p);
    ctx.fillStyle = css(PALETTE.emberGold);
    ctx.fill(p);
  }

  // Cream highlight stripe down the lit (left) side of the bar, and a fleck on the dot.
  ctx.save();
  ctx.clip(bar);
  ctx.strokeStyle = css(FINALE.cream);
  ctx.lineWidth = 8;
  ctx.beginPath();
  ctx.moveTo(cx - 13, top + 10);
  ctx.lineTo(cx - 4, foot - 26);
  ctx.stroke();
  ctx.restore();
  ctx.fillStyle = css(FINALE.cream);
  ctx.beginPath();
  ctx.ellipse(cx - 8, 212, 5, 4, -0.4, 0, Math.PI * 2);
  ctx.fill();

  return Texture.from(canvas);
}

/**
 * Swipe impact star (M5): a 4-point comic hit star, long vertical and horizontal points with concave sides.
 * Gold body, cream-white core star, one thick espresso contour. Square texture (aspect 1).
 */
export function createImpactStarTexture(): Texture {
  const size = 192;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const c = size / 2;
  const star = (rLong: number, rShort: number, pinch: number) => {
    const p = new Path2D();
    const pts = [
      [c, c - rLong],
      [c + rShort, c],
      [c, c + rLong],
      [c - rShort, c],
    ];
    p.moveTo(pts[0][0], pts[0][1]);
    for (let i = 0; i < 4; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % 4];
      // concave side: the control point is pulled toward the centre
      const mx = c + ((a[0] + b[0]) / 2 - c) * pinch;
      const my = c + ((a[1] + b[1]) / 2 - c) * pinch;
      p.quadraticCurveTo(mx, my, b[0], b[1]);
    }
    p.closePath();
    return p;
  };
  const outer = star(84, 70, 0.18);
  ctx.lineJoin = 'round';
  ctx.lineWidth = 11;
  ctx.strokeStyle = css(PALETTE.inkEspresso);
  ctx.stroke(outer);
  ctx.fillStyle = css(PALETTE.emberGold);
  ctx.fill(outer);
  ctx.fillStyle = css(FINALE.cream);
  ctx.fill(star(52, 40, 0.16));
  ctx.fillStyle = '#ffffff';
  ctx.fill(star(22, 17, 0.2));
  return Texture.from(canvas);
}
