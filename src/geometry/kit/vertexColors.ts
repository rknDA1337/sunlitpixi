import { MeshBuilder } from './MeshBuilder.ts';
import { mixRGBA, shiftHsv, toLinear } from './color.ts';
import type { ColorLike, RGBA } from './color.ts';
import { normalize3, smoothstep, v3 } from './math.ts';
import type { Vec3Like } from './math.ts';
import { createSimplexNoise3D, fbm3, makeRng } from './noise.ts';
import type { Rng } from './noise.ts';

/*
 * Vertex color helpers. Colors are stored LINEAR; hex inputs are sRGB and converted.
 * 'multiply' blends multiply the existing color (use after a base `setColor`).
 */

export type BlendMode = 'set' | 'multiply';

function applyColorInPlace(col: Float32Array, i: number, cr: number, cg: number, cb: number, ca: number, mode: BlendMode, weight = 1): void {
  const o = i * 4;
  const tr = mode === 'multiply' ? col[o] * cr : cr;
  const tg = mode === 'multiply' ? col[o + 1] * cg : cg;
  const tb = mode === 'multiply' ? col[o + 2] * cb : cb;
  const ta = mode === 'multiply' ? col[o + 3] * ca : ca;
  if (weight >= 1) {
    col[o] = tr;
    col[o + 1] = tg;
    col[o + 2] = tb;
    col[o + 3] = ta;
  } else {
    col[o] += (tr - col[o]) * weight;
    col[o + 1] += (tg - col[o + 1]) * weight;
    col[o + 2] += (tb - col[o + 2]) * weight;
    col[o + 3] += (ta - col[o + 3]) * weight;
  }
}

function sampleStops(stops: ReadonlyArray<readonly [number, RGBA]>, t: number): RGBA {
  if (t <= stops[0][0]) return stops[0][1];
  for (let i = 1; i < stops.length; i++) {
    if (t <= stops[i][0]) {
      const [t0, c0] = stops[i - 1];
      const [t1, c1] = stops[i];
      return mixRGBA(c0, c1, (t - t0) / Math.max(1e-9, t1 - t0));
    }
  }
  return stops[stops.length - 1][1];
}

export interface GradientOptions {
  /** 'x' | 'y' | 'z' or any direction vector. Default 'y'. */
  axis?: 'x' | 'y' | 'z' | Vec3Like;
  /** Color stops [t, color], t in 0..1 over [min, max]. */
  stops: ReadonlyArray<readonly [number, ColorLike]>;
  /** Range along the axis. Default: the builder's bounds. */
  min?: number;
  max?: number;
  /** 'set' (default) or 'multiply'. */
  mode?: BlendMode;
}

/**
 * Colors by position along an axis: trunk dark at the root -> light at the top, grass root -> tip.
 * ```ts
 * gradient(blade, { stops: [[0, 0x2f5e24], [0.6, 0x74c947], [1, 0xcff26b]] });
 * ```
 */
export function gradient(b: MeshBuilder, o: GradientOptions): MeshBuilder {
  const ax = o.axis ?? 'y';
  const dir = typeof ax === 'string' ? (ax === 'x' ? [1, 0, 0] : ax === 'y' ? [0, 1, 0] : [0, 0, 1]) : normalize3(v3(ax));
  const stops = [...o.stops].sort((a, c) => a[0] - c[0]).map(([t, c]) => [t, toLinear(c)] as const);
  const pos = b.positions;
  let lo = Infinity, hi = -Infinity;
  const proj = new Float64Array(b.vertexCount);
  for (let i = 0; i < b.vertexCount; i++) {
    const d = pos[i * 3] * dir[0] + pos[i * 3 + 1] * dir[1] + pos[i * 3 + 2] * dir[2];
    proj[i] = d;
    lo = Math.min(lo, d);
    hi = Math.max(hi, d);
  }
  const mn = o.min ?? lo, mx = o.max ?? hi;
  const span = Math.max(1e-9, mx - mn);
  const mode = o.mode ?? 'set';
  const col = b.colors;
  for (let i = 0; i < b.vertexCount; i++) {
    const s = sampleStops(stops, (proj[i] - mn) / span);
    applyColorInPlace(col, i, s[0], s[1], s[2], s[3], mode);
  }
  return b;
}

export interface FakeAOOptions {
  /** Darkening toward the bottom of the bounds (0..1). Default 0.35. */
  height?: number;
  /** World height over which the bottom darkening fades. Default 40% of the bounds height. */
  heightRange?: number;
  /** Override the ground level (default bounds min y). */
  groundY?: number;
  /** Cavity darkening strength (concave creases), 0..1. Default 0.4. */
  cavity?: number;
  /** Cavity sensitivity (higher = more contrast). Default 4. */
  cavityScale?: number;
  /** Darkening for downward-facing surfaces (0..1). Default 0.2. */
  underside?: number;
}

/**
 * Bakes a cheap ambient occlusion into vertex colors (multiplies): darker near the ground, in concave
 * creases (Laplacian over position-welded neighbours) and under overhangs.
 * ```ts
 * fakeAO(trunk, { height: 0.4, cavity: 0.5 });
 * ```
 */
export function fakeAO(b: MeshBuilder, o: FakeAOOptions = {}): MeshBuilder {
  const vc = b.vertexCount;
  const pos = b.positions, nrm = b.normals, idx = b.indices;
  const bb = b.bounds();
  const ground = o.groundY ?? bb.min[1];
  const hRange = o.heightRange ?? Math.max(1e-6, (bb.max[1] - bb.min[1]) * 0.4);
  const hStr = o.height ?? 0.35;
  const cStr = o.cavity ?? 0.4;
  const cScale = o.cavityScale ?? 4;
  const under = o.underside ?? 0.2;
  // welded neighbour average
  const weld = b.weldMap();
  const sum = new Float64Array(vc * 3);
  const cnt = new Float64Array(vc);
  const nsum = new Float64Array(vc * 3);
  const elen = new Float64Array(vc);
  for (let t = 0; t < idx.length; t += 3) {
    for (let k = 0; k < 3; k++) {
      const a = idx[t + k], c = idx[t + ((k + 1) % 3)];
      const ga = weld[a], gc = weld[c];
      if (ga === gc) continue;
      const dx = pos[gc * 3] - pos[ga * 3];
      const dy = pos[gc * 3 + 1] - pos[ga * 3 + 1];
      const dz = pos[gc * 3 + 2] - pos[ga * 3 + 2];
      const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
      sum[ga * 3] += pos[gc * 3];
      sum[ga * 3 + 1] += pos[gc * 3 + 1];
      sum[ga * 3 + 2] += pos[gc * 3 + 2];
      cnt[ga]++;
      elen[ga] += len;
      sum[gc * 3] += pos[ga * 3];
      sum[gc * 3 + 1] += pos[ga * 3 + 1];
      sum[gc * 3 + 2] += pos[ga * 3 + 2];
      cnt[gc]++;
      elen[gc] += len;
    }
  }
  for (let i = 0; i < vc; i++) {
    const g = weld[i] * 3;
    nsum[g] += nrm[i * 3];
    nsum[g + 1] += nrm[i * 3 + 1];
    nsum[g + 2] += nrm[i * 3 + 2];
  }
  const col = b.colors;
  for (let i = 0; i < vc; i++) {
    const g = weld[i];
    let shade = 1;
    // height
    const h = (pos[i * 3 + 1] - ground) / hRange;
    shade *= 1 - hStr * (1 - smoothstep(0, 1, h));
    // cavity: neighbour centroid above the surface (along normal) = concave
    if (cnt[g] > 0 && cStr > 0) {
      const ax = sum[g * 3] / cnt[g] - pos[g * 3];
      const ay = sum[g * 3 + 1] / cnt[g] - pos[g * 3 + 1];
      const az = sum[g * 3 + 2] / cnt[g] - pos[g * 3 + 2];
      const nx = nsum[g * 3], ny = nsum[g * 3 + 1], nz = nsum[g * 3 + 2];
      const nl = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
      const conc = (ax * nx + ay * ny + az * nz) / nl / (elen[g] / cnt[g] || 1);
      shade *= 1 - cStr * smoothstep(0, 1, conc * cScale);
    }
    // underside
    const ny = nrm[i * 3 + 1];
    if (ny < 0) shade *= 1 - under * -ny;
    const o4 = i * 4;
    col[o4] *= shade;
    col[o4 + 1] *= shade;
    col[o4 + 2] *= shade;
  }
  return b;
}

export interface PartJitterOptions {
  /** Max hue shift in turns (0.02 = +-7 degrees). Default 0.015. */
  hue?: number;
  /** Max saturation change (fraction). Default 0.08. */
  saturation?: number;
  /** Max value change (fraction). Default 0.12. */
  value?: number;
  seed?: number;
  rng?: Rng;
}

/**
 * Gives every part (each `append`ed piece / arch stone) its own small hue/saturation/value shift,
 * so merged stones, planks or leaves don't look copy-pasted.
 */
export function jitterPartColors(b: MeshBuilder, o: PartJitterOptions = {}): MeshBuilder {
  const rng = o.rng ?? makeRng(o.seed ?? 1);
  b.endPart();
  const parts = b.parts.length ? b.parts : [{ vertexStart: 0, vertexCount: b.vertexCount, indexStart: 0, indexCount: b.indexCount }];
  const col = b.colors;
  const scratch: RGBA = [0, 0, 0, 1];
  for (const p of parts) {
    const dh = rng.spread(o.hue ?? 0.015);
    const ds = rng.spread(o.saturation ?? 0.08);
    const dv = rng.spread(o.value ?? 0.12);
    let prevR = Number.NaN, prevG = 0, prevB = 0, prevA = 0;
    let outR = 0, outG = 0, outB = 0, outA = 1;
    const end = p.vertexStart + p.vertexCount;
    for (let i = p.vertexStart; i < end; i++) {
      const i4 = i * 4;
      const r = col[i4], g = col[i4 + 1], bl = col[i4 + 2], a = col[i4 + 3];
      if (r !== prevR || g !== prevG || bl !== prevB || a !== prevA) {
        prevR = r; prevG = g; prevB = bl; prevA = a;
        scratch[0] = r; scratch[1] = g; scratch[2] = bl; scratch[3] = a;
        const shifted = shiftHsv(scratch, dh, ds, dv);
        outR = shifted[0]; outG = shifted[1]; outB = shifted[2]; outA = shifted[3];
      }
      col[i4] = outR; col[i4 + 1] = outG; col[i4 + 2] = outB; col[i4 + 3] = outA;
    }
  }
  return b;
}

export interface MossOptions {
  /** Moss color. Default 0x6f8f3a. */
  color?: ColorLike;
  /** Normal.y where moss starts. Default 0.45. */
  threshold?: number;
  /** Fade width in normal.y. Default 0.3. */
  softness?: number;
  /** Max coverage 0..1. Default 1. */
  strength?: number;
  /** Noise breakup amount 0..1 (patchy moss). Default 0.5. */
  breakup?: number;
  /** Noise frequency. Default 2.5. */
  frequency?: number;
  seed?: number;
}

/**
 * Tints surfaces whose normal points up ("moss on top", snow, dust on ledges), with noisy edges.
 * ```ts
 * mossOnTop(wall, { color: 0x5f7f2f, threshold: 0.5, breakup: 0.6 });
 * ```
 */
export function mossOnTop(b: MeshBuilder, o: MossOptions = {}): MeshBuilder {
  const moss = toLinear(o.color ?? 0x6f8f3a);
  const th = o.threshold ?? 0.45;
  const soft = o.softness ?? 0.3;
  const str = o.strength ?? 1;
  const breakup = o.breakup ?? 0.5;
  const f = o.frequency ?? 2.5;
  const noise = createSimplexNoise3D(o.seed ?? 11);
  const pos = b.positions, nrm = b.normals, col = b.colors;
  const vc = b.vertexCount;
  const mr = moss[0], mg = moss[1], mb = moss[2], ma = moss[3];
  for (let i = 0; i < vc; i++) {
    const i3 = i * 3;
    const n = breakup > 0 ? fbm3(noise, pos[i3] * f, pos[i3 + 1] * f, pos[i3 + 2] * f, { octaves: 2 }) * breakup * 0.5 : 0;
    const w = smoothstep(th, th + soft, nrm[i3 + 1] + n) * str;
    if (w > 0) applyColorInPlace(col, i, mr, mg, mb, ma, 'set', w);
  }
  return b;
}

/** Multiplies all colors by a factor or color (quick value tweaks). */
export function tint(b: MeshBuilder, c: ColorLike | number[], range?: { vertexStart: number; vertexCount: number }): MeshBuilder {
  const t = toLinear(c as ColorLike);
  const tr = t[0], tg = t[1], tb = t[2], ta = t[3];
  const s = range ? range.vertexStart : 0;
  const e = range ? s + range.vertexCount : b.vertexCount;
  const col = b.colors;
  for (let i = s; i < e; i++) {
    const o = i * 4;
    col[o] *= tr; col[o + 1] *= tg; col[o + 2] *= tb; col[o + 3] *= ta;
  }
  return b;
}
