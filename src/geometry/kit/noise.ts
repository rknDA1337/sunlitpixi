import { mulberry32 } from '../../engine/mathUtils.ts';

/** A 3D noise function returning roughly -1..1. */
export type Noise3D = (x: number, y: number, z: number) => number;

export { mulberry32 };

/** Seeded RNG helpers on top of mulberry32. */
export interface Rng {
  /** 0..1 */
  (): number;
  range(min: number, max: number): number;
  /** Symmetric: -amount..amount */
  spread(amount: number): number;
  int(min: number, maxInclusive: number): number;
  pick<T>(items: readonly T[]): T;
  chance(p: number): boolean;
}

export function makeRng(seed: number): Rng {
  const r = mulberry32(seed) as Rng;
  r.range = (a, b) => a + (b - a) * r();
  r.spread = (a) => (r() * 2 - 1) * a;
  r.int = (a, b) => a + Math.floor(r() * (b - a + 1));
  r.pick = <T>(items: readonly T[]): T => items[Math.floor(r() * items.length) % items.length];
  r.chance = (p) => r() < p;
  return r;
}

function permutation(seed: number): Uint8Array {
  const rand = mulberry32(seed);
  const p = new Uint8Array(512);
  const base = new Uint8Array(256);
  for (let i = 0; i < 256; i++) base[i] = i;
  for (let i = 255; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const t = base[i];
    base[i] = base[j];
    base[j] = t;
  }
  for (let i = 0; i < 512; i++) p[i] = base[i & 255];
  return p;
}

const GRAD3 = new Float32Array([
  1, 1, 0, -1, 1, 0, 1, -1, 0, -1, -1, 0, 1, 0, 1, -1, 0, 1, 1, 0, -1, -1, 0, -1, 0, 1, 1, 0, -1, 1, 0, 1, -1, 0, -1, -1,
]);

/** Seeded 3D simplex noise (Gustavson), output ~ -1..1. */
export function createSimplexNoise3D(seed = 1): Noise3D {
  const perm = permutation(seed);
  const gradX = new Int8Array(512);
  const gradY = new Int8Array(512);
  const gradZ = new Int8Array(512);
  for (let i = 0; i < 512; i++) {
    const g = (perm[i] % 12) * 3;
    gradX[i] = GRAD3[g];
    gradY[i] = GRAD3[g + 1];
    gradZ[i] = GRAD3[g + 2];
  }
  const F3 = 1 / 3;
  const G3 = 1 / 6;
  return (xin, yin, zin) => {
    let n0 = 0, n1 = 0, n2 = 0, n3 = 0;
    const s = (xin + yin + zin) * F3;
    const i = Math.floor(xin + s);
    const j = Math.floor(yin + s);
    const k = Math.floor(zin + s);
    const t = (i + j + k) * G3;
    const x0 = xin - (i - t);
    const y0 = yin - (j - t);
    const z0 = zin - (k - t);
    let i1, j1, k1, i2, j2, k2;
    if (x0 >= y0) {
      if (y0 >= z0) { i1 = 1; j1 = 0; k1 = 0; i2 = 1; j2 = 1; k2 = 0; }
      else if (x0 >= z0) { i1 = 1; j1 = 0; k1 = 0; i2 = 1; j2 = 0; k2 = 1; }
      else { i1 = 0; j1 = 0; k1 = 1; i2 = 1; j2 = 0; k2 = 1; }
    } else {
      if (y0 < z0) { i1 = 0; j1 = 0; k1 = 1; i2 = 0; j2 = 1; k2 = 1; }
      else if (x0 < z0) { i1 = 0; j1 = 1; k1 = 0; i2 = 0; j2 = 1; k2 = 1; }
      else { i1 = 0; j1 = 1; k1 = 0; i2 = 1; j2 = 1; k2 = 0; }
    }
    const x1 = x0 - i1 + G3, y1 = y0 - j1 + G3, z1 = z0 - k1 + G3;
    const x2 = x0 - i2 + 2 * G3, y2 = y0 - j2 + 2 * G3, z2 = z0 - k2 + 2 * G3;
    const x3 = x0 - 1 + 3 * G3, y3 = y0 - 1 + 3 * G3, z3 = z0 - 1 + 3 * G3;
    const ii = i & 255, jj = j & 255, kk = k & 255;
    let t0 = 0.6 - x0 * x0 - y0 * y0 - z0 * z0;
    if (t0 > 0) {
      const p = ii + perm[jj + perm[kk]];
      t0 *= t0;
      n0 = t0 * t0 * (gradX[p] * x0 + gradY[p] * y0 + gradZ[p] * z0);
    }
    let t1 = 0.6 - x1 * x1 - y1 * y1 - z1 * z1;
    if (t1 > 0) {
      const p = ii + i1 + perm[jj + j1 + perm[kk + k1]];
      t1 *= t1;
      n1 = t1 * t1 * (gradX[p] * x1 + gradY[p] * y1 + gradZ[p] * z1);
    }
    let t2 = 0.6 - x2 * x2 - y2 * y2 - z2 * z2;
    if (t2 > 0) {
      const p = ii + i2 + perm[jj + j2 + perm[kk + k2]];
      t2 *= t2;
      n2 = t2 * t2 * (gradX[p] * x2 + gradY[p] * y2 + gradZ[p] * z2);
    }
    let t3 = 0.6 - x3 * x3 - y3 * y3 - z3 * z3;
    if (t3 > 0) {
      const p = ii + 1 + perm[jj + 1 + perm[kk + 1]];
      t3 *= t3;
      n3 = t3 * t3 * (gradX[p] * x3 + gradY[p] * y3 + gradZ[p] * z3);
    }
    return 32 * (n0 + n1 + n2 + n3);
  };
}

/** Seeded 3D value noise (trilinear, smoothstep-faded lattice values), output -1..1. Cheaper and blobbier. */
export function createValueNoise3D(seed = 1): Noise3D {
  const perm = permutation(seed);
  const vals = new Float32Array(256);
  const rand = mulberry32(seed ^ 0x9e3779b9);
  for (let i = 0; i < 256; i++) vals[i] = rand() * 2 - 1;
  const lat = (x: number, y: number, z: number) => vals[perm[(x & 255) + perm[(y & 255) + perm[z & 255]]]];
  const fade = (t: number) => t * t * (3 - 2 * t);
  return (x, y, z) => {
    const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
    const fx = fade(x - xi), fy = fade(y - yi), fz = fade(z - zi);
    const c000 = lat(xi, yi, zi), c100 = lat(xi + 1, yi, zi);
    const c010 = lat(xi, yi + 1, zi), c110 = lat(xi + 1, yi + 1, zi);
    const c001 = lat(xi, yi, zi + 1), c101 = lat(xi + 1, yi, zi + 1);
    const c011 = lat(xi, yi + 1, zi + 1), c111 = lat(xi + 1, yi + 1, zi + 1);
    const x00 = c000 + (c100 - c000) * fx, x10 = c010 + (c110 - c010) * fx;
    const x01 = c001 + (c101 - c001) * fx, x11 = c011 + (c111 - c011) * fx;
    const y0 = x00 + (x10 - x00) * fy, y1 = x01 + (x11 - x01) * fy;
    return y0 + (y1 - y0) * fz;
  };
}

export interface FbmOptions {
  octaves?: number;
  /** Frequency multiplier per octave. Default 2. */
  lacunarity?: number;
  /** Amplitude multiplier per octave. Default 0.5. */
  gain?: number;
  /** Base frequency. Default 1. */
  frequency?: number;
}

/** Fractal sum of `noise`, normalized back to ~ -1..1. */
export function fbm3(noise: Noise3D, x: number, y: number, z: number, opts: FbmOptions = {}): number {
  const oct = opts.octaves ?? 4;
  const lac = opts.lacunarity ?? 2;
  const gain = opts.gain ?? 0.5;
  let f = opts.frequency ?? 1;
  let a = 1, sum = 0, norm = 0;
  for (let o = 0; o < oct; o++) {
    sum += a * noise(x * f + o * 17.13, y * f - o * 9.71, z * f + o * 3.37);
    norm += a;
    a *= gain;
    f *= lac;
  }
  return sum / norm;
}

/** Convenience: a seeded fbm field `(x,y,z) => -1..1`. */
export function createFbm3D(seed = 1, opts: FbmOptions & { kind?: 'simplex' | 'value' } = {}): Noise3D {
  const n = opts.kind === 'value' ? createValueNoise3D(seed) : createSimplexNoise3D(seed);
  return (x, y, z) => fbm3(n, x, y, z, opts);
}

/** Deterministic hash of a 3D lattice point -> 0..1 (for per-position jitter without a noise field). */
export function hash3(x: number, y: number, z: number, seed = 0): number {
  let h = Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1) ^ Math.imul(z | 0, 0x1b873593) ^ Math.imul(seed | 0, 0x68e31da4);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}
