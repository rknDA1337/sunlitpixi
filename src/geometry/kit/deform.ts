import { MeshBuilder } from './MeshBuilder.ts';
import { sub3 } from './math.ts';
import type { Vec3 } from './math.ts';
import { createSimplexNoise3D, fbm3, makeRng } from './noise.ts';
import type { FbmOptions, Noise3D, Rng } from './noise.ts';
import { jitterDeform } from './primitives.ts';

export type Axis = 'x' | 'y' | 'z';
const AX: Record<Axis, number> = { x: 0, y: 1, z: 2 };

/**
 * Applies any smooth position map `fn` to every vertex. Normals are carried through the map's Jacobian
 * (finite differences), so creases and seams stay exactly as they were: no recompute needed.
 * ```ts
 * deform(trunk, (x, y, z) => [x + Math.sin(y * 2) * 0.1, y, z]);
 * ```
 */
export function deform(b: MeshBuilder, fn: (x: number, y: number, z: number) => Vec3, eps = 1e-3): MeshBuilder {
  jitterDeform(b, fn, eps);
  return b;
}

/** Range of `b` along an axis. */
function axisRange(b: MeshBuilder, k: number): [number, number] {
  const bb = b.bounds();
  return [bb.min[k], bb.max[k]];
}

export interface BendOptions {
  /** Axis the shape runs along. Default 'y'. */
  axis?: Axis;
  /** Axis it bends toward. Default 'x' (or 'y' when axis is 'x'). */
  toward?: Axis;
  /** Total bend angle in radians over the range (negative bends the other way). */
  angle: number;
  /** Coordinate range along `axis` that bends; outside it the shape continues rigidly. Default: bounds. */
  range?: [number, number];
}

/**
 * Bends a shape around a circular arc (trunks leaning, horns, bananas). Pivot is at range[0].
 * ```ts
 * bend(trunk, { axis: 'y', toward: 'x', angle: 0.6 });
 * ```
 */
export function bend(b: MeshBuilder, o: BendOptions): MeshBuilder {
  const k = AX[o.axis ?? 'y'];
  const tk = AX[o.toward ?? (k === 0 ? 'y' : 'x')];
  const [r0, r1] = o.range ?? axisRange(b, k);
  const L = Math.max(1e-6, r1 - r0);
  if (Math.abs(o.angle) < 1e-6) return b;
  const R = L / o.angle; // signed radius
  return deform(b, (x, y, z) => {
    const p: Vec3 = [x, y, z];
    const s = p[k] - r0;
    const sc = Math.max(0, Math.min(L, s));
    const th = sc / R;
    const d = p[tk];
    // point on the arc at arclength sc, offset d toward the center axis
    const out: Vec3 = [x, y, z];
    const c = Math.cos(th), si = Math.sin(th);
    out[k] = r0 + (R - d) * si;
    out[tk] = R - (R - d) * c;
    // continue rigidly past the range end
    const extra = s - sc;
    if (extra !== 0) {
      out[k] += extra * c;
      out[tk] += extra * si;
    }
    return out;
  });
}

export interface TaperOptions {
  axis?: Axis;
  /** Scale at range start. Default 1. */
  from?: number;
  /** Scale at range end. Default 0.5. */
  to?: number;
  /** Custom profile: scale as a function of t (0..1 along the axis). Overrides from/to. */
  curve?: (t: number) => number;
  range?: [number, number];
}

/** Scales the cross-section along an axis (cones from cylinders, bulging pots). */
export function taper(b: MeshBuilder, o: TaperOptions = {}): MeshBuilder {
  const k = AX[o.axis ?? 'y'];
  const [r0, r1] = o.range ?? axisRange(b, k);
  const L = Math.max(1e-6, r1 - r0);
  const f = o.curve ?? ((t: number) => (o.from ?? 1) + ((o.to ?? 0.5) - (o.from ?? 1)) * t);
  return deform(b, (x, y, z) => {
    const p: Vec3 = [x, y, z];
    const t = Math.max(0, Math.min(1, (p[k] - r0) / L));
    const s = f(t);
    const out: Vec3 = [x * s, y * s, z * s];
    out[k] = p[k];
    return out;
  });
}

export interface TwistOptions {
  axis?: Axis;
  /** Total twist over the range, radians. */
  angle: number;
  range?: [number, number];
}

/** Rotates cross-sections progressively around an axis (twisted horns, rope, gnarled trunks). */
export function twist(b: MeshBuilder, o: TwistOptions): MeshBuilder {
  const k = AX[o.axis ?? 'y'];
  const [r0, r1] = o.range ?? axisRange(b, k);
  const L = Math.max(1e-6, r1 - r0);
  const i1 = (k + 1) % 3, i2 = (k + 2) % 3;
  return deform(b, (x, y, z) => {
    const p: Vec3 = [x, y, z];
    const t = (p[k] - r0) / L;
    const a = o.angle * Math.max(0, Math.min(1, t));
    const c = Math.cos(a), s = Math.sin(a);
    const out: Vec3 = [x, y, z];
    out[i1] = p[i1] * c - p[i2] * s;
    out[i2] = p[i1] * s + p[i2] * c;
    return out;
  });
}

export interface DisplaceOptions extends FbmOptions {
  /** Displacement amplitude (world units). Default 0.05. */
  amount?: number;
  seed?: number;
  /** Custom field instead of fbm noise; return a signed distance to move along the normal. */
  field?: (x: number, y: number, z: number) => number;
  /** Noise function to use instead of seeded simplex. */
  noise?: Noise3D;
}

/**
 * Moves every vertex along its (position-welded, averaged) normal by noise. Seam duplicates move together,
 * so no cracks. Normals are recomputed with the builder's last normal mode.
 * ```ts
 * displaceAlongNormal(rock, { amount: 0.06, frequency: 3, octaves: 3, seed: 9 });
 * ```
 */
export function displaceAlongNormal(b: MeshBuilder, o: DisplaceOptions = {}): MeshBuilder {
  const amt = o.amount ?? 0.05;
  const noise = o.noise ?? createSimplexNoise3D(o.seed ?? 1);
  const field = o.field ?? ((x: number, y: number, z: number) => amt * fbm3(noise, x, y, z, { frequency: 1, ...o }));
  const weld = b.weldMap();
  const pos = b.positions;
  const nrm = b.normals;
  const acc = new Float64Array(b.vertexCount * 3);
  for (let i = 0; i < b.vertexCount; i++) {
    const g = weld[i] * 3;
    acc[g] += nrm[i * 3];
    acc[g + 1] += nrm[i * 3 + 1];
    acc[g + 2] += nrm[i * 3 + 2];
  }
  const disp = new Float64Array(b.vertexCount);
  for (let i = 0; i < b.vertexCount; i++) {
    if (weld[i] === i) disp[i] = field(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]);
  }
  for (let i = 0; i < b.vertexCount; i++) {
    const g = weld[i];
    const l = Math.hypot(acc[g * 3], acc[g * 3 + 1], acc[g * 3 + 2]) || 1;
    const d = disp[g] / l;
    pos[i * 3] += acc[g * 3] * d;
    pos[i * 3 + 1] += acc[g * 3 + 1] * d;
    pos[i * 3 + 2] += acc[g * 3 + 2] * d;
  }
  return b.computeNormals(b.normalMode);
}

export interface JitterPartsOptions {
  /** Max rotation per axis, radians (number or [x, y, z]). Default 0.05. */
  rotation?: number | Vec3;
  /** Max translation per axis (number or [x, y, z]). Default 0. */
  offset?: number | Vec3;
  /** Max uniform scale deviation (0.1 = +-10%). Default 0. */
  scale?: number;
  seed?: number;
  rng?: Rng;
}

/**
 * Randomly rotates / offsets / scales each part of `b` around its own centroid (stones in a wall,
 * arch voussoirs, planks). Parts come from `append` or the generators.
 */
export function jitterParts(b: MeshBuilder, o: JitterPartsOptions = {}): MeshBuilder {
  const rng = o.rng ?? makeRng(o.seed ?? 1);
  const rot: Vec3 = typeof o.rotation === 'number' || o.rotation === undefined ? [o.rotation ?? 0.05, o.rotation ?? 0.05, o.rotation ?? 0.05] : o.rotation;
  const off: Vec3 = typeof o.offset === 'number' || o.offset === undefined ? [o.offset ?? 0, o.offset ?? 0, o.offset ?? 0] : o.offset;
  b.endPart();
  for (const part of b.parts) {
    if (part.vertexCount <= 0) continue;
    const pos = b.positions;
    let cx = 0, cy = 0, cz = 0;
    for (let i = part.vertexStart; i < part.vertexStart + part.vertexCount; i++) {
      cx += pos[i * 3];
      cy += pos[i * 3 + 1];
      cz += pos[i * 3 + 2];
    }
    const c: Vec3 = [cx / part.vertexCount, cy / part.vertexCount, cz / part.vertexCount];
    const s = 1 + rng.spread(o.scale ?? 0);
    const r: Vec3 = [rng.spread(rot[0]), rng.spread(rot[1]), rng.spread(rot[2])];
    const t: Vec3 = [rng.spread(off[0]), rng.spread(off[1]), rng.spread(off[2])];
    // T(c + t) * R * S * T(-c)
    b.transform({ position: sub3([0, 0, 0], c) }, part);
    b.transform({ rotation: r, scale: s, position: [c[0] + t[0], c[1] + t[1], c[2] + t[2]] }, part);
  }
  return b;
}

