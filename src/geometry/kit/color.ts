/**
 * Color helpers. Vertex colors in @pixi/3d are LINEAR light RGBA; artists pick sRGB hex.
 * Always go through `hexToLinear` (or `linear()`) so mid tones don't come out pale.
 * Pure (no DOM / no @pixi/3d import) so the self-test can run in Node.
 */

export type RGBA = [number, number, number, number];
/** A color as accepted by kit functions: 0xRRGGBB sRGB hex, or an already-linear RGBA / RGB tuple. */
export type ColorLike = number | RGBA | [number, number, number] | readonly number[];

export function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
export function linearToSrgb(c: number): number {
  const v = c <= 0 ? 0 : c >= 1 ? 1 : c;
  return v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
}

/** sRGB hex (0xRRGGBB) -> linear RGBA. */
export function hexToLinear(hex: number, alpha = 1): RGBA {
  return [
    srgbToLinear(((hex >> 16) & 0xff) / 255),
    srgbToLinear(((hex >> 8) & 0xff) / 255),
    srgbToLinear((hex & 0xff) / 255),
    alpha,
  ];
}

/** Normalizes a ColorLike to linear RGBA (hex numbers are treated as sRGB). */
export function toLinear(c: ColorLike): RGBA {
  if (typeof c === 'number') return hexToLinear(c);
  return [c[0], c[1], c[2], c.length > 3 ? (c[3] as number) : 1];
}

export function mixRGBA(a: RGBA, b: RGBA, t: number): RGBA {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t, a[3] + (b[3] - a[3]) * t];
}

/** RGB (0..1, any space) -> HSV (h in 0..1). */
export function rgbToHsv(r: number, g: number, b: number): [number, number, number] {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d > 1e-9) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h /= 6;
    if (h < 0) h += 1;
  }
  return [h, max <= 0 ? 0 : d / max, max];
}
export function hsvToRgb(h: number, s: number, v: number): [number, number, number] {
  const hh = (((h % 1) + 1) % 1) * 6;
  const i = Math.floor(hh);
  const f = hh - i;
  const p = v * (1 - s);
  const q = v * (1 - s * f);
  const t = v * (1 - s * (1 - f));
  switch (i) {
    case 0: return [v, t, p];
    case 1: return [q, v, p];
    case 2: return [p, v, t];
    case 3: return [p, q, v];
    case 4: return [t, p, v];
    default: return [v, p, q];
  }
}

/**
 * Shifts a LINEAR color in perceptual (sRGB) HSV space: hue in turns (0.02 = 7°),
 * sat/val as multipliers-1 (0.1 = +10%). Returns linear RGBA.
 */
export function shiftHsv(c: RGBA, dh: number, ds: number, dv: number): RGBA {
  const [h, s, v] = rgbToHsv(linearToSrgb(c[0]), linearToSrgb(c[1]), linearToSrgb(c[2]));
  const ns = Math.min(1, Math.max(0, s * (1 + ds)));
  const nv = Math.min(1, Math.max(0, v * (1 + dv)));
  const [r, g, b] = hsvToRgb(h + dh, ns, nv);
  return [srgbToLinear(r), srgbToLinear(g), srgbToLinear(b), c[3]];
}
