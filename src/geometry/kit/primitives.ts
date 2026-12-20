import { MeshBuilder } from './MeshBuilder.ts';
import { add3, cross3, dot3, len3, normalize3, perpendicular3, rotateAxis3, scale3, sub3, v3 } from './math.ts';
import type { Vec2, Vec3, Vec3Like } from './math.ts';
import { createSimplexNoise3D, fbm3 } from './noise.ts';

/*
 * Primitive generators. All return a MeshBuilder with unit normals, CCW front faces, UVs and white
 * vertex colors. They are built around the origin; place them with `builder.append(part, { position, ... })`.
 */

// ====================================================================== curves

/** Samples a Catmull-Rom spline through `points` (centripetal-ish, uniform). `samplesPerSegment` >= 1. */
export function catmullRom(points: readonly Vec3Like[], samplesPerSegment = 8, closed = false): Vec3[] {
  const p = points.map(v3);
  const n = p.length;
  if (n < 2) return p;
  const out: Vec3[] = [];
  const get = (i: number): Vec3 => {
    if (closed) return p[((i % n) + n) % n];
    if (i < 0) return sub3(scale3(p[0], 2), p[1]);
    if (i >= n) return sub3(scale3(p[n - 1], 2), p[n - 2]);
    return p[i];
  };
  const segs = closed ? n : n - 1;
  for (let s = 0; s < segs; s++) {
    const p0 = get(s - 1), p1 = get(s), p2 = get(s + 1), p3 = get(s + 2);
    for (let k = 0; k < samplesPerSegment; k++) {
      const t = k / samplesPerSegment;
      const t2 = t * t, t3 = t2 * t;
      const o: Vec3 = [0, 0, 0];
      for (let c = 0; c < 3; c++) {
        o[c] =
          0.5 *
          (2 * p1[c] + (-p0[c] + p2[c]) * t + (2 * p0[c] - 5 * p1[c] + 4 * p2[c] - p3[c]) * t2 + (-p0[c] + 3 * p1[c] - 3 * p2[c] + p3[c]) * t3);
      }
      out.push(o);
    }
  }
  if (!closed) out.push(p[n - 1]);
  return out;
}

/** Points on a circle/ellipse in the XY plane (closed loop, `n` points, no duplicate end). */
export function ellipsePath(rx: number, ry: number, n = 24): Vec3[] {
  const out: Vec3[] = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    out.push([Math.cos(a) * rx, Math.sin(a) * ry, 0]);
  }
  return out;
}

/** A stadium (chain-link) loop in the XY plane: straight length `length`, end radius `r`. */
export function stadiumPath(length: number, r: number, nPerEnd = 10): Vec3[] {
  const out: Vec3[] = [];
  const h = length / 2;
  for (let i = 0; i <= nPerEnd; i++) {
    const a = (i / nPerEnd) * Math.PI; // over the top end, centered (0, h)
    out.push([Math.cos(a) * r, h + Math.sin(a) * r, 0]);
  }
  for (let i = 0; i <= nPerEnd; i++) {
    const a = Math.PI + (i / nPerEnd) * Math.PI; // under the bottom end, centered (0, -h)
    out.push([Math.cos(a) * r, -h + Math.sin(a) * r, 0]);
  }
  return out;
}

// ====================================================================== lathe

export interface LatheOptions {
  /** Radial segments. Default 24. */
  segments?: number;
  /** Profile corners sharper than this (degrees) get split normals (crisp rim). Default 75. 180 = always smooth. */
  creaseAngle?: number;
  /** Close an open end (radius > 0) with a flat disc. Default true. Prefer ending the profile at r = 0 instead. */
  caps?: boolean;
  /** V texture repeat per world unit along the profile (0 = normalized 0..1). Default 0. */
  vScale?: number;
}

/**
 * Revolves a profile around +Y. `profile` is `[radius, y][]` ordered BOTTOM to TOP (that order decides
 * the winding: outside faces outward). Points with radius 0 close the shape to a pole.
 * ```ts
 * const pot = lathe([[0, 0], [0.35, 0], [0.5, 0.3], [0.3, 0.7], [0.36, 0.8], [0.3, 0.8]], { segments: 20 });
 * ```
 */
export function lathe(profile: readonly Vec2[], opts: LatheOptions = {}): MeshBuilder {
  const seg = Math.max(3, opts.segments ?? 24);
  const crease = Math.cos(((opts.creaseAngle ?? 75) * Math.PI) / 180);
  const b = new MeshBuilder();
  b.beginPart();
  const n = profile.length;
  if (n < 2) throw new Error('kit.lathe: profile needs >= 2 points');
  // segment directions (dr, dy) normalized
  const dirs: Vec2[] = [];
  for (let i = 0; i < n - 1; i++) {
    const dr = profile[i + 1][0] - profile[i][0];
    const dy = profile[i + 1][1] - profile[i][1];
    const l = Math.hypot(dr, dy) || 1;
    dirs.push([dr / l, dy / l]);
  }
  // cumulative length for V
  const cum = [0];
  for (let i = 1; i < n; i++) cum.push(cum[i - 1] + Math.hypot(profile[i][0] - profile[i - 1][0], profile[i][1] - profile[i - 1][1]));
  const total = cum[n - 1] || 1;
  const vOf = (i: number) => (opts.vScale ? cum[i] * opts.vScale : cum[i] / total);
  const cosA: number[] = [];
  const sinA: number[] = [];
  for (let j = 0; j <= seg; j++) {
    const a = ((j % seg) / seg) * Math.PI * 2;
    cosA.push(Math.cos(a));
    sinA.push(Math.sin(a));
  }
  // profile-plane normal from a direction: (nr, ny) = (dy, -dr)
  const nrm = (d: Vec2): Vec2 => [d[1], -d[0]];
  /** rings: [ringStartVertex for the segment BELOW (incoming), ringStart for the segment ABOVE (outgoing)] */
  const ringIn: number[] = [];
  const ringOut: number[] = [];
  const addRing = (i: number, pn: Vec2): number => {
    const start = b.vertexCount;
    const [r, y] = profile[i];
    const l = Math.hypot(pn[0], pn[1]) || 1;
    const nr = pn[0] / l, ny = pn[1] / l;
    for (let j = 0; j <= seg; j++) {
      b.addVertex(r * sinA[j], y, r * cosA[j], nr * sinA[j], ny, nr * cosA[j], j / seg, vOf(i));
    }
    return start;
  };
  for (let i = 0; i < n; i++) {
    const dIn = i > 0 ? dirs[i - 1] : null;
    const dOut = i < n - 1 ? dirs[i] : null;
    if (dIn && dOut && dIn[0] * dOut[0] + dIn[1] * dOut[1] < crease) {
      ringIn[i] = addRing(i, nrm(dIn));
      ringOut[i] = addRing(i, nrm(dOut));
    } else {
      const d: Vec2 = dIn && dOut ? [dIn[0] + dOut[0], dIn[1] + dOut[1]] : (dIn ?? dOut)!;
      ringIn[i] = ringOut[i] = addRing(i, nrm(d));
    }
  }
  const eps = 1e-7;
  for (let i = 0; i < n - 1; i++) {
    const r0 = profile[i][0], r1 = profile[i + 1][0];
    const a0 = ringOut[i], a1 = ringIn[i + 1];
    for (let j = 0; j < seg; j++) {
      const a = a0 + j, bb = a0 + j + 1, c = a1 + j + 1, d = a1 + j;
      if (Math.abs(r0) > eps) b.triangle(a, bb, c);
      if (Math.abs(r1) > eps) b.triangle(a, c, d);
    }
  }
  if (opts.caps ?? true) {
    const capAt = (i: number, up: boolean) => {
      const [r, y] = profile[i];
      if (Math.abs(r) <= eps) return;
      const center = b.addVertex(0, y, 0, 0, up ? 1 : -1, 0, 0.5, 0.5);
      const start = b.vertexCount;
      for (let j = 0; j <= seg; j++) {
        b.addVertex(r * sinA[j], y, r * cosA[j], 0, up ? 1 : -1, 0, 0.5 + 0.5 * sinA[j], 0.5 + 0.5 * cosA[j]);
      }
      for (let j = 0; j < seg; j++) {
        if (up) b.triangle(center, start + j, start + j + 1);
        else b.triangle(center, start + j + 1, start + j);
      }
    };
    capAt(0, false);
    capAt(n - 1, true);
  }
  b.endPart();
  return b;
}

// ====================================================================== sweep / tube

export type RadiusSpec = number | readonly number[] | ((t: number, index: number) => number);

export interface SweepOptions {
  /** Radius: constant, one per path point, or a function of t (0..1 along the path). Default 0.1. */
  radius?: RadiusSpec;
  /** Segments around the tube. Default 8. */
  radialSegments?: number;
  /** Total twist of the cross-section along the path, radians. */
  twist?: number;
  /** Path is a closed loop (rings, chain links). No caps. */
  closed?: boolean;
  /** End caps for open paths. 'round' (default, outline-safe), 'flat', or 'none'. */
  caps?: 'round' | 'flat' | 'none';
  /** Rings in a round cap. Default radialSegments / 4 (min 2). */
  capSegments?: number;
  /** Cross-section scale [x, y] in the frame (ellipse tubes, flattened chain links). Default [1, 1]. */
  shapeScale?: Vec2;
  /** Initial frame normal hint (perpendicular to the first tangent after projection). */
  up?: Vec3Like;
  /** V texture repeat per world unit along the path (0 = normalized). Default 0. */
  vScale?: number;
}

interface Frame {
  p: Vec3;
  t: Vec3;
  n: Vec3;
  b: Vec3;
}

/** Rotation-minimizing (parallel transport) frames along a polyline. */
export function parallelTransportFrames(points: readonly Vec3[], closed = false, up?: Vec3Like): Frame[] {
  const n = points.length;
  const tangents: Vec3[] = [];
  for (let i = 0; i < n; i++) {
    let prev: Vec3, next: Vec3;
    if (closed) {
      prev = points[(i - 1 + n) % n];
      next = points[(i + 1) % n];
    } else {
      prev = points[Math.max(0, i - 1)];
      next = points[Math.min(n - 1, i + 1)];
    }
    tangents.push(normalize3(sub3(next, prev), [0, 1, 0]));
  }
  const t0 = tangents[0];
  let n0: Vec3;
  if (up) {
    const u = v3(up);
    n0 = normalize3(sub3(u, scale3(t0, dot3(u, t0))), perpendicular3(t0));
  } else n0 = perpendicular3(t0);
  const frames: Frame[] = [{ p: points[0], t: t0, n: n0, b: cross3(t0, n0) }];
  for (let i = 1; i < n; i++) {
    const prev = frames[i - 1];
    const t = tangents[i];
    const axis = cross3(prev.t, t);
    const al = len3(axis);
    let nn = prev.n;
    if (al > 1e-9) {
      const ang = Math.atan2(al, dot3(prev.t, t));
      nn = rotateAxis3(prev.n, scale3(axis, 1 / al), ang);
    }
    // re-orthogonalize
    nn = normalize3(sub3(nn, scale3(t, dot3(nn, t))), perpendicular3(t));
    frames.push({ p: points[i], t, n: nn, b: cross3(t, nn) });
  }
  if (closed && n > 2) {
    // transport the last frame back to the first and spread the angle error along the loop
    const last = frames[n - 1];
    const axis = cross3(last.t, t0);
    const al = len3(axis);
    let nb = last.n;
    if (al > 1e-9) nb = rotateAxis3(last.n, scale3(axis, 1 / al), Math.atan2(al, dot3(last.t, t0)));
    let err = Math.atan2(dot3(cross3(nb, n0), t0), dot3(nb, n0));
    if (!Number.isFinite(err)) err = 0;
    for (let i = 1; i < n; i++) {
      const f = frames[i];
      const a = (err * i) / n;
      f.n = rotateAxis3(f.n, f.t, a);
      f.b = cross3(f.t, f.n);
    }
  }
  return frames;
}

/**
 * Sweeps a circular (or elliptical) cross-section along a 3D polyline. Use `catmullRom` for smooth paths.
 * ```ts
 * const branch = sweep(catmullRom([[0, 0, 0], [0.2, 1, 0], [0.6, 1.8, 0.2]], 6), {
 *   radius: (t) => 0.15 * (1 - t * 0.7), radialSegments: 8, caps: 'round' });
 * const link = sweep(stadiumPath(0.5, 0.2), { closed: true, radius: 0.05 });
 * ```
 */
export function sweep(path: readonly Vec3Like[], opts: SweepOptions = {}): MeshBuilder {
  const pts = path.map(v3);
  const closed = opts.closed ?? false;
  if (pts.length < 2) throw new Error('kit.sweep: path needs >= 2 points');
  const radial = Math.max(3, opts.radialSegments ?? 8);
  const frames = parallelTransportFrames(pts, closed, opts.up);
  const n = pts.length;
  const [sx, sy] = opts.shapeScale ?? [1, 1];
  const rSpec = opts.radius ?? 0.1;
  const cum = [0];
  for (let i = 1; i < n; i++) cum.push(cum[i - 1] + len3(sub3(pts[i], pts[i - 1])));
  const loopLen = closed ? cum[n - 1] + len3(sub3(pts[0], pts[n - 1])) : cum[n - 1];
  const total = loopLen || 1;
  const radiusAt = (i: number): number => {
    const t = cum[i] / total;
    if (typeof rSpec === 'number') return rSpec;
    if (typeof rSpec === 'function') return rSpec(t, i);
    return rSpec[Math.min(i, rSpec.length - 1)];
  };
  const radii = pts.map((_, i) => radiusAt(i));
  const twist = opts.twist ?? 0;
  const vOf = (len: number) => (opts.vScale ? len * opts.vScale : len / total);
  const cosA: number[] = [];
  const sinA: number[] = [];
  for (let j = 0; j <= radial; j++) {
    const a = ((j % radial) / radial) * Math.PI * 2;
    cosA.push(Math.cos(a));
    sinA.push(Math.sin(a));
  }
  const b = new MeshBuilder();
  b.beginPart();
  // ring position/normal for frame i at angle index j, with optional extra radial scale and offset along t
  const ringPoint = (f: Frame, r: number, j: number, tw: number): { p: Vec3; d: Vec3 } => {
    const ca = Math.cos(tw), sa = Math.sin(tw);
    // rotate the cross-section by the twist
    const cx = cosA[j] * ca - sinA[j] * sa;
    const cy = cosA[j] * sa + sinA[j] * ca;
    const d: Vec3 = add3(scale3(f.n, cx * sx), scale3(f.b, cy * sy));
    // normal of an ellipse: scale by inverse
    const dn: Vec3 = add3(scale3(f.n, cx / sx), scale3(f.b, cy / sy));
    return { p: add3(f.p, scale3(d, r)), d: normalize3(dn) };
  };
  const ringCount = closed ? n + 1 : n;
  const ringStart: number[] = [];
  for (let k = 0; k < ringCount; k++) {
    const i = k % n;
    const f = frames[i];
    const r = radii[i];
    // slope of radius along path, to tilt normals on tapered tubes
    const iPrev = closed ? (i - 1 + n) % n : Math.max(0, i - 1);
    const iNext = closed ? (i + 1) % n : Math.min(n - 1, i + 1);
    const ds = len3(sub3(pts[iNext], pts[iPrev])) || 1;
    const slope = (radii[iNext] - radii[iPrev]) / ds;
    const lenHere = k === n ? loopLen : cum[i];
    const tw = twist * (lenHere / total);
    ringStart.push(b.vertexCount);
    for (let j = 0; j <= radial; j++) {
      const { p, d } = ringPoint(f, r, j, tw);
      const nn = normalize3(sub3(d, scale3(f.t, slope)));
      b.addVertex(p[0], p[1], p[2], nn[0], nn[1], nn[2], j / radial, vOf(lenHere));
    }
  }
  for (let k = 0; k < ringCount - 1; k++) {
    const a0 = ringStart[k], a1 = ringStart[k + 1];
    for (let j = 0; j < radial; j++) b.quad(a0 + j, a0 + j + 1, a1 + j + 1, a1 + j);
  }
  if (!closed) {
    const caps = opts.caps ?? 'round';
    const capEnd = (end: 0 | 1) => {
      const i = end === 0 ? 0 : n - 1;
      const f = frames[i];
      const r = radii[i];
      if (r <= 1e-7 || caps === 'none') return;
      const dir = end === 0 ? scale3(f.t, -1) : f.t;
      const tw = end === 0 ? 0 : twist;
      const vEnd = vOf(end === 0 ? 0 : loopLen);
      if (caps === 'flat') {
        const c = b.addVertex(f.p[0], f.p[1], f.p[2], dir[0], dir[1], dir[2], 0.5, vEnd);
        const s = b.vertexCount;
        for (let j = 0; j <= radial; j++) {
          const { p } = ringPoint(f, r, j, tw);
          b.addVertex(p[0], p[1], p[2], dir[0], dir[1], dir[2], 0.5 + 0.5 * cosA[j], 0.5 + 0.5 * sinA[j]);
        }
        for (let j = 0; j < radial; j++) {
          if (end === 1) b.triangle(c, s + j, s + j + 1);
          else b.triangle(c, s + j + 1, s + j);
        }
        return;
      }
      // round: hemisphere rings sharing the tube's last ring
      const cs = Math.max(2, opts.capSegments ?? Math.ceil(radial / 4));
      let prev = ringStart[end === 0 ? 0 : ringCount - 1];
      for (let k = 1; k <= cs; k++) {
        const phi = (k / cs) * (Math.PI / 2);
        const cr = Math.cos(phi), sr = Math.sin(phi);
        const start = b.vertexCount;
        for (let j = 0; j <= radial; j++) {
          const { d } = ringPoint(f, 1, j, tw);
          const off = ringPoint(f, r * cr, j, tw).p;
          const p = add3(off, scale3(dir, r * sr));
          const nn = normalize3(add3(scale3(d, cr), scale3(dir, sr)));
          b.addVertex(p[0], p[1], p[2], nn[0], nn[1], nn[2], j / radial, vEnd + (end === 0 ? -1 : 1) * (opts.vScale ? r * phi * opts.vScale : 0));
        }
        for (let j = 0; j < radial; j++) {
          if (end === 1) {
            if (k === cs) b.triangle(prev + j, prev + j + 1, start + j);
            else b.quad(prev + j, prev + j + 1, start + j + 1, start + j);
          } else {
            if (k === cs) b.triangle(prev + j + 1, prev + j, start + j);
            else b.quad(prev + j + 1, prev + j, start + j, start + j + 1);
          }
        }
        prev = start;
      }
    };
    capEnd(0);
    capEnd(1);
  }
  b.endPart();
  return b;
}

// ====================================================================== ribbon (grass blades, leaves, banners)

export interface RibbonOptions {
  /** Width: constant, one per point, or function of t. Default 0.1. */
  width?: RadiusSpec;
  /** Side direction hint (the ribbon spans along this, projected off the tangent). Default +X. */
  side?: Vec3Like;
  /** Fold across the midline (V-shaped grass blade), radians. Default 0. */
  fold?: number;
  /** Also emit back faces (flipped normals) so it shows from both sides without `doubleSided`. Default false. */
  doubleSided?: boolean;
}

/**
 * A flat strip along a polyline (grass blades, leaves, ribbons). U spans the width (0..1), V runs along
 * the path. Normals face side x tangent. A width of 0 at the end makes a pointed tip.
 * ```ts
 * const blade = ribbon(catmullRom([[0, 0, 0], [0.05, 0.4, 0.05], [0.18, 0.75, 0.15]], 3),
 *   { width: (t) => 0.06 * (1 - t), fold: 0.5, doubleSided: true });
 * ```
 */
export function ribbon(path: readonly Vec3Like[], opts: RibbonOptions = {}): MeshBuilder {
  const pts = path.map(v3);
  const n = pts.length;
  if (n < 2) throw new Error('kit.ribbon: path needs >= 2 points');
  const side0 = v3(opts.side ?? [1, 0, 0]);
  const wSpec = opts.width ?? 0.1;
  const cum = [0];
  for (let i = 1; i < n; i++) cum.push(cum[i - 1] + len3(sub3(pts[i], pts[i - 1])));
  const total = cum[n - 1] || 1;
  const fold = opts.fold ?? 0;
  const b = new MeshBuilder();
  b.beginPart();
  const rows: number[] = [];
  for (let i = 0; i < n; i++) {
    const t = normalize3(sub3(pts[Math.min(n - 1, i + 1)], pts[Math.max(0, i - 1)]));
    let s = sub3(side0, scale3(t, dot3(side0, t)));
    s = normalize3(s, perpendicular3(t));
    const nn = normalize3(cross3(s, t));
    const w =
      typeof wSpec === 'number' ? wSpec : typeof wSpec === 'function' ? wSpec(cum[i] / total, i) : wSpec[Math.min(i, wSpec.length - 1)];
    const hw = w / 2;
    // folded halves: edges lifted along the normal by sin(fold)
    const lift = Math.sin(fold) * hw;
    const across = Math.cos(fold) * hw;
    const v = cum[i] / total;
    rows.push(b.vertexCount);
    const pl = add3(add3(pts[i], scale3(s, -across)), scale3(nn, lift));
    const pr = add3(add3(pts[i], scale3(s, across)), scale3(nn, lift));
    // (edges lifted toward +n make a valley: each half's normal tilts toward the midline)
    const nl = normalize3(add3(scale3(nn, Math.cos(fold)), scale3(s, Math.sin(fold))));
    const nr = normalize3(add3(scale3(nn, Math.cos(fold)), scale3(s, -Math.sin(fold))));
    b.addVertex(pl[0], pl[1], pl[2], nl[0], nl[1], nl[2], 0, v);
    b.addVertex(pts[i][0], pts[i][1], pts[i][2], nn[0], nn[1], nn[2], 0.5, v);
    b.addVertex(pr[0], pr[1], pr[2], nr[0], nr[1], nr[2], 1, v);
  }
  for (let i = 0; i < n - 1; i++) {
    const a = rows[i], c = rows[i + 1];
    // CCW seen from +normal: left->right along s, up along t; s x t = n
    b.quad(a, a + 1, c + 1, c);
    b.quad(a + 1, a + 2, c + 2, c + 1);
  }
  if (opts.doubleSided) {
    const vc = b.vertexCount;
    const ic = b.indexCount;
    const idx = b.indices.slice(0, ic);
    for (let i = 0; i < vc; i++) {
      const p = b.getPosition(i);
      const nm = b.getNormal(i);
      const uv = b.uvs;
      b.addVertex(p[0], p[1], p[2], -nm[0], -nm[1], -nm[2], uv[i * 2], uv[i * 2 + 1]);
    }
    for (let i = 0; i < ic; i += 3) b.triangle(idx[i] + vc, idx[i + 2] + vc, idx[i + 1] + vc);
  }
  b.endPart();
  return b;
}

// ====================================================================== bevel box

export interface BevelBoxOptions {
  /** Bevel size (clamped to half the smallest side). Default 0.06. */
  bevel?: number;
  /** Bevel segments per face edge. Default 2. */
  segments?: number;
  /** 'round' (smooth analytic normals, outline-safe) or 'chamfer' (flat 45° cut, crisp normals). Default 'round'. */
  style?: 'round' | 'chamfer';
  /** Subdivisions of each flat face (more = jitter can bend the faces). Default 1, or 3 with jitter. */
  faceSegments?: number;
  /** Smooth noise displacement amplitude (world units) for hand-cut stones/planks. Default 0. */
  jitter?: number;
  /** Noise frequency for jitter (per unit). Default 1.7. */
  jitterFrequency?: number;
  seed?: number;
  /** UV repeats per world unit (box-mapped). Default 1. */
  uvScale?: number;
}

/**
 * Box centered at the origin with rounded or chamfered edges, optional smooth jitter (stone blocks, planks).
 * Jitter is a function of position, so shared edges never crack; normals follow the displacement.
 * ```ts
 * const block = bevelBox(0.8, 0.45, 0.5, { bevel: 0.05, jitter: 0.02, seed: 7 }).setColor(0x8a8478);
 * ```
 */
export function bevelBox(width: number, height: number, depth: number, opts: BevelBoxOptions = {}): MeshBuilder {
  const half: Vec3 = [width / 2, height / 2, depth / 2];
  const bevel = Math.max(0, Math.min(opts.bevel ?? 0.06, Math.min(...half) * 0.999));
  const style = opts.style ?? 'round';
  const segs = Math.max(1, opts.segments ?? 2);
  const jitter = opts.jitter ?? 0;
  const faceSegs = Math.max(1, opts.faceSegments ?? (jitter > 0 ? 3 : 1));
  const uvScale = opts.uvScale ?? 1;
  const inner: Vec3 = [half[0] - bevel, half[1] - bevel, half[2] - bevel];
  // per-axis grid coordinates on a face: [-h .. bevel .. -hi .. face .. hi .. bevel .. h]
  const axisCoords = (k: number): number[] => {
    const h = half[k], hi = inner[k];
    const out: number[] = [];
    if (bevel > 0) {
      for (let s = 0; s < segs; s++) {
        const u = style === 'round' ? Math.tan((Math.PI / 4) * (1 - s / segs)) : 1 - s / segs;
        out.push(-hi - bevel * u);
      }
    }
    for (let s = 0; s <= faceSegs; s++) out.push(-hi + (2 * hi * s) / faceSegs);
    if (bevel > 0) {
      for (let s = segs - 1; s >= 0; s--) {
        const u = style === 'round' ? Math.tan((Math.PI / 4) * (1 - s / segs)) : 1 - s / segs;
        out.push(hi + bevel * u);
      }
    }
    if (bevel <= 0) {
      out[0] = -h;
      out[out.length - 1] = h;
    }
    return out;
  };
  const project = (p: Vec3): { p: Vec3; n: Vec3 } => {
    const c: Vec3 = [
      Math.max(-inner[0], Math.min(inner[0], p[0])),
      Math.max(-inner[1], Math.min(inner[1], p[1])),
      Math.max(-inner[2], Math.min(inner[2], p[2])),
    ];
    const d = sub3(p, c);
    if (bevel <= 0) return { p, n: [0, 0, 0] };
    const l = style === 'round' ? len3(d) : Math.abs(d[0]) + Math.abs(d[1]) + Math.abs(d[2]);
    const dn = l > 1e-12 ? scale3(d, bevel / l) : d;
    return { p: add3(c, dn), n: normalize3(d) };
  };
  const b = new MeshBuilder();
  b.beginPart();
  // faces: [axis, sign, uAxis, vAxis] with u x v = sign * axis
  const faces: [number, number, number, number][] = [
    [0, 1, 2, 1],
    [0, -1, 1, 2],
    [1, 1, 0, 2],
    [1, -1, 2, 0],
    [2, 1, 0, 1],
    [2, -1, 1, 0],
  ];
  for (const [ax, sign, ua, va] of faces) {
    // ensure u x v == sign * axis for CCW winding
    const uvec: Vec3 = [0, 0, 0];
    uvec[ua] = 1;
    const vvec: Vec3 = [0, 0, 0];
    vvec[va] = 1;
    const cr = cross3(uvec, vvec);
    const flip = cr[ax] * sign < 0;
    const us = axisCoords(ua);
    const vs = axisCoords(va);
    const start = b.vertexCount;
    for (let j = 0; j < vs.length; j++) {
      for (let i = 0; i < us.length; i++) {
        const p: Vec3 = [0, 0, 0];
        p[ax] = sign * half[ax];
        p[ua] = us[i];
        p[va] = vs[j];
        const r = project(p);
        const nn: Vec3 = bevel > 0 ? r.n : ([0, 0, 0].map((_, k) => (k === ax ? sign : 0)) as Vec3);
        b.addVertex(r.p[0], r.p[1], r.p[2], nn[0], nn[1], nn[2], (r.p[ua] + half[ua]) * uvScale, (r.p[va] + half[va]) * uvScale);
      }
    }
    const W = us.length;
    for (let j = 0; j < vs.length - 1; j++) {
      for (let i = 0; i < W - 1; i++) {
        const a = start + j * W + i, bb = a + 1, c = a + W + 1, d = a + W;
        if (flip) b.quad(a, d, c, bb);
        else b.quad(a, bb, c, d);
      }
    }
  }
  b.endPart();
  if (style === 'chamfer' || bevel <= 0) b.computeNormals({ mode: 'angle', angle: 30 });
  else b.normalMode = { mode: 'smooth' };
  if (jitter > 0) {
    const noise = createSimplexNoise3D(opts.seed ?? 1);
    const f = opts.jitterFrequency ?? 1.7;
    jitterDeform(b, (x, y, z) => [
      x + jitter * fbm3(noise, x * f, y * f, z * f, { octaves: 2 }),
      y + jitter * fbm3(noise, x * f + 31.7, y * f, z * f, { octaves: 2 }),
      z + jitter * fbm3(noise, x * f, y * f + 57.1, z * f, { octaves: 2 }),
    ]);
  }
  return b;
}

/** Applies a smooth position map and transforms normals by its Jacobian (keeps creases crisp). */
export function jitterDeform(b: MeshBuilder, fn: (x: number, y: number, z: number) => Vec3, eps = 1e-3): void {
  const pos = b.positions;
  const nrm = b.normals;
  for (let i = 0; i < b.vertexCount; i++) {
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
    const p = fn(x, y, z);
    const dx = sub3(fn(x + eps, y, z), fn(x - eps, y, z));
    const dy = sub3(fn(x, y + eps, z), fn(x, y - eps, z));
    const dz = sub3(fn(x, y, z + eps), fn(x, y, z - eps));
    // J columns = dx, dy, dz (scaled by 2eps; scale irrelevant for normal direction). n' = cof(J) n = (dy x dz, dz x dx, dx x dy) n
    const c0 = cross3(dy, dz), c1 = cross3(dz, dx), c2 = cross3(dx, dy);
    const nx = nrm[i * 3], ny = nrm[i * 3 + 1], nz = nrm[i * 3 + 2];
    let n: Vec3 = [c0[0] * nx + c1[0] * ny + c2[0] * nz, c0[1] * nx + c1[1] * ny + c2[1] * nz, c0[2] * nx + c1[2] * ny + c2[2] * nz];
    if (dot3(dx, c0) < 0) n = scale3(n, -1); // det < 0 (mirroring map)
    n = normalize3(n, [nx, ny, nz]);
    pos[i * 3] = p[0];
    pos[i * 3 + 1] = p[1];
    pos[i * 3 + 2] = p[2];
    nrm[i * 3] = n[0];
    nrm[i * 3 + 1] = n[1];
    nrm[i * 3 + 2] = n[2];
  }
}

// ====================================================================== icosphere / blob

/**
 * Geodesic sphere (no UV seam duplicates; UVs are spherical and smear at the poles/seam).
 * `detail` 0 = 20 tris, each step x4 (3 -> 1280 tris).
 */
export function icosphere(radius = 1, detail = 2): MeshBuilder {
  const t = (1 + Math.sqrt(5)) / 2;
  let verts: Vec3[] = [
    [-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0],
    [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t],
    [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1],
  ].map((v) => normalize3(v as Vec3));
  let faces: number[][] = [
    [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11],
    [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
    [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9],
    [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
  ];
  for (let d = 0; d < Math.min(detail, 6); d++) {
    const cache = new Map<number, number>();
    const mid = (a: number, c: number): number => {
      const key = a < c ? a * 100000 + c : c * 100000 + a;
      let m = cache.get(key);
      if (m === undefined) {
        m = verts.length;
        verts.push(normalize3(scale3(add3(verts[a], verts[c]), 0.5)));
        cache.set(key, m);
      }
      return m;
    };
    const nf: number[][] = [];
    for (const [a, bb, c] of faces) {
      const ab = mid(a, bb), bc = mid(bb, c), ca = mid(c, a);
      nf.push([a, ab, ca], [bb, bc, ab], [c, ca, bc], [ab, bc, ca]);
    }
    faces = nf;
    verts = verts.slice();
  }
  const b = new MeshBuilder();
  b.beginPart();
  for (const v of verts) {
    const u = 0.5 + Math.atan2(v[0], v[2]) / (2 * Math.PI);
    const vv = 0.5 + Math.asin(Math.max(-1, Math.min(1, v[1]))) / Math.PI;
    b.addVertex(v[0] * radius, v[1] * radius, v[2] * radius, v[0], v[1], v[2], u, vv);
  }
  for (const [a, bb, c] of faces) b.triangle(a, bb, c);
  b.endPart();
  return b;
}

export interface BlobOptions {
  detail?: number;
  /** Displacement amplitude as a fraction of radius. Default 0.18. */
  amount?: number;
  /** Noise frequency (per unit of the unit sphere). Default 1.6. */
  frequency?: number;
  octaves?: number;
  seed?: number;
  /** Non-uniform scale of the blob, e.g. [1, 0.6, 1] for a boulder. */
  scale?: Vec3Like;
}

/**
 * Noisy icosphere: boulders, bushes, cloud puffs, snail bodies.
 * ```ts
 * const rock = blob(0.6, { amount: 0.22, scale: [1, 0.65, 0.9], seed: 3 }).setColor(0x9a948a);
 * ```
 */
export function blob(radius = 1, opts: BlobOptions = {}): MeshBuilder {
  const b = icosphere(1, opts.detail ?? 3);
  const noise = createSimplexNoise3D(opts.seed ?? 1);
  const amt = opts.amount ?? 0.18;
  const f = opts.frequency ?? 1.6;
  const s = v3(opts.scale ?? [1, 1, 1]);
  const pos = b.positions;
  for (let i = 0; i < b.vertexCount; i++) {
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
    const k = radius * (1 + amt * fbm3(noise, x * f, y * f, z * f, { octaves: opts.octaves ?? 3 }));
    pos[i * 3] = x * k * s[0];
    pos[i * 3 + 1] = y * k * s[1];
    pos[i * 3 + 2] = z * k * s[2];
  }
  return b.computeNormals({ mode: 'smooth' });
}

// ====================================================================== extrude polygon

export interface ExtrudeOptions {
  /** Thickness along Z (centered). Default 0.2. */
  depth?: number;
  /** Bevel size on both faces. Default 0.03 (0 = sharp). Large bevels on concave shapes can self-intersect. */
  bevel?: number;
  /** Bevel segments. Default 2. */
  bevelSegments?: number;
  /** Crease angle (deg) for normals. Default 40. */
  creaseAngle?: number;
  /** UV repeats per world unit. Default 1. */
  uvScale?: number;
}

function signedArea(poly: readonly Vec2[]): number {
  let a = 0;
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i], q = poly[(i + 1) % poly.length];
    a += p[0] * q[1] - q[0] * p[1];
  }
  return a / 2;
}

/** Ear-clipping triangulation of a simple CCW polygon (no holes). Returns index triples. */
export function triangulatePolygon(poly: readonly Vec2[]): number[] {
  const n = poly.length;
  const idx = Array.from({ length: n }, (_, i) => i);
  const out: number[] = [];
  const cross = (a: Vec2, b: Vec2, c: Vec2) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  const inside = (p: Vec2, a: Vec2, b: Vec2, c: Vec2) =>
    cross(a, b, p) >= -1e-12 && cross(b, c, p) >= -1e-12 && cross(c, a, p) >= -1e-12;
  let guard = 0;
  while (idx.length > 3 && guard++ < n * n) {
    let clipped = false;
    for (let i = 0; i < idx.length; i++) {
      const i0 = idx[(i - 1 + idx.length) % idx.length], i1 = idx[i], i2 = idx[(i + 1) % idx.length];
      const a = poly[i0], b = poly[i1], c = poly[i2];
      if (cross(a, b, c) <= 1e-12) continue; // reflex or degenerate
      let ok = true;
      for (const j of idx) {
        if (j === i0 || j === i1 || j === i2) continue;
        if (inside(poly[j], a, b, c)) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      out.push(i0, i1, i2);
      idx.splice(i, 1);
      clipped = true;
      break;
    }
    if (!clipped) break; // degenerate input; fan the rest
  }
  for (let i = 1; i + 1 < idx.length; i++) out.push(idx[0], idx[i], idx[i + 1]);
  return out;
}

/** Offsets a CCW polygon inward by `d` along vertex miters (clamped). */
function insetPolygon(poly: readonly Vec2[], d: number): Vec2[] {
  const n = poly.length;
  return poly.map((p, i) => {
    const a = poly[(i - 1 + n) % n], c = poly[(i + 1) % n];
    const e0 = normalize3([p[0] - a[0], p[1] - a[1], 0]);
    const e1 = normalize3([c[0] - p[0], c[1] - p[1], 0]);
    // inward normals of a CCW polygon: (-dy, dx)
    const n0: Vec2 = [-e0[1], e0[0]], n1: Vec2 = [-e1[1], e1[0]];
    let mx = n0[0] + n1[0], my = n0[1] + n1[1];
    const ml = Math.hypot(mx, my) || 1;
    mx /= ml;
    my /= ml;
    const cosHalf = Math.max(0.35, mx * n0[0] + my * n0[1]);
    return [p[0] + (mx * d) / cosHalf, p[1] + (my * d) / cosHalf];
  });
}

/**
 * Extrudes a 2D polygon (XY plane, any winding, no holes, concave OK) along Z, centered, with a bevel on both
 * faces. Front face looks +Z.
 * ```ts
 * const slab = extrudePolygon([[-0.4, 0], [0.4, 0], [0.35, 1.1], [0, 1.3], [-0.35, 1.1]], { depth: 0.15, bevel: 0.03 });
 * ```
 */
export function extrudePolygon(shape: readonly Vec2[], opts: ExtrudeOptions = {}): MeshBuilder {
  let poly = shape.map((p) => [p[0], p[1]] as Vec2);
  if (poly.length > 2 && Math.hypot(poly[0][0] - poly[poly.length - 1][0], poly[0][1] - poly[poly.length - 1][1]) < 1e-9) poly.pop();
  if (poly.length < 3) throw new Error('kit.extrudePolygon: needs >= 3 points');
  if (signedArea(poly) < 0) poly = poly.reverse();
  const depth = opts.depth ?? 0.2;
  const bevel = Math.max(0, Math.min(opts.bevel ?? 0.03, depth / 2 - 1e-4));
  const bs = bevel > 0 ? Math.max(1, opts.bevelSegments ?? 2) : 0;
  const uvs = opts.uvScale ?? 1;
  const hz = depth / 2;
  // layers from front (+z) to back: [insetAmount, z]
  const layers: [number, number][] = [];
  for (let k = 0; k <= bs; k++) {
    const th = bs ? (Math.PI / 2) * (k / bs) : 0;
    layers.push([bevel * (1 - Math.sin(th)), hz - bevel * (1 - Math.cos(th))]);
  }
  for (let k = bs; k >= 0; k--) {
    const th = bs ? (Math.PI / 2) * (k / bs) : 0;
    layers.push([bevel * (1 - Math.sin(th)), -hz + bevel * (1 - Math.cos(th))]);
  }
  const n = poly.length;
  // perimeter for U
  const per = [0];
  for (let i = 1; i <= n; i++) per.push(per[i - 1] + Math.hypot(poly[i % n][0] - poly[i - 1][0], poly[i % n][1] - poly[i - 1][1]));
  const b = new MeshBuilder();
  b.beginPart();
  const rings: number[] = [];
  let vAcc = 0;
  for (let L = 0; L < layers.length; L++) {
    const [ins, z] = layers[L];
    if (L > 0) vAcc += Math.hypot(layers[L][0] - layers[L - 1][0], layers[L][1] - layers[L - 1][1]);
    const ring = ins > 0 ? insetPolygon(poly, ins) : poly;
    rings.push(b.vertexCount);
    for (let i = 0; i <= n; i++) {
      const p = ring[i % n];
      b.addVertex(p[0], p[1], z, 0, 0, 1, per[i] * uvs, vAcc * uvs);
    }
  }
  // side quads: ring L (front side) -> ring L+1 (towards back). For CCW polygon seen from +Z, outward side
  // faces need (i -> i+1) along the outline and front->back: quad (L,i), (L+1,i), (L+1,i+1), (L,i+1)
  for (let L = 0; L < layers.length - 1; L++) {
    const a0 = rings[L], a1 = rings[L + 1];
    if (Math.abs(layers[L][1] - layers[L + 1][1]) < 1e-12 && Math.abs(layers[L][0] - layers[L + 1][0]) < 1e-12) continue;
    for (let i = 0; i < n; i++) b.quad(a0 + i, a1 + i, a1 + i + 1, a0 + i + 1);
  }
  // caps
  const tris = triangulatePolygon(poly);
  const capFront = insetPolygon(poly, layers[0][0]);
  const capBack = insetPolygon(poly, layers[layers.length - 1][0]);
  const fs = b.vertexCount;
  for (const p of capFront) b.addVertex(p[0], p[1], layers[0][1], 0, 0, 1, p[0] * uvs, p[1] * uvs);
  const bsI = b.vertexCount;
  for (const p of capBack) b.addVertex(p[0], p[1], layers[layers.length - 1][1], 0, 0, -1, -p[0] * uvs, p[1] * uvs);
  for (let t = 0; t < tris.length; t += 3) {
    b.triangle(fs + tris[t], fs + tris[t + 1], fs + tris[t + 2]);
    b.triangle(bsI + tris[t], bsI + tris[t + 2], bsI + tris[t + 1]);
  }
  b.endPart();
  return b.computeNormals({ mode: 'angle', angle: opts.creaseAngle ?? 40 });
}

// ====================================================================== arch

export interface ArchOptions {
  /** Clear opening width between the springing points. Default 2. */
  span?: number;
  /** 'round' (semicircle) or 'pointed' (gothic, two arcs). Default 'round'. */
  style?: 'round' | 'pointed';
  /** Pointed arches: arc radius as a multiple of span (1 = equilateral, 0.5 = round). Default 0.85. */
  pointedness?: number;
  /** Radial size of the voussoirs (ring thickness). Default 0.35. */
  thickness?: number;
  /** Wall depth along Z. Default 0.5. */
  depth?: number;
  /** Number of voussoirs (odd gives a keystone on round arches). Default 9. */
  stones?: number;
  /** Mortar gap between stones (world units). Default 0.03. */
  gap?: number;
  /** Bevel per stone. Default 0.03. */
  bevel?: number;
  /** Arc samples per stone (curvature). Default 3. */
  arcSamples?: number;
  /** Keystone enlargement (radial, fraction of thickness). Default 0.15. */
  keystone?: number;
}

/**
 * Arch made of wedge voussoirs (each a beveled extrusion, one `part` each so `jitterPartColors` /
 * `jitterParts` can vary them). Springline at y = 0, centered on x, depth along Z.
 * ```ts
 * const gate = arch({ span: 2.4, style: 'pointed', stones: 10, thickness: 0.4, depth: 0.6 });
 * ```
 */
export function arch(opts: ArchOptions = {}): MeshBuilder {
  const span = opts.span ?? 2;
  const th = opts.thickness ?? 0.35;
  const depth = opts.depth ?? 0.5;
  const stones = Math.max(2, opts.stones ?? 9);
  const gap = opts.gap ?? 0.03;
  const samples = Math.max(2, opts.arcSamples ?? 3);
  const key = opts.keystone ?? 0.15;
  const out = new MeshBuilder();
  /** arcs: list of [cx, radius, a0, a1] (angles, CCW from +X; stones run from a0 to a1) */
  const arcs: [number, number, number, number, number][] = []; // cx, R, aStart, aEnd, count
  if ((opts.style ?? 'round') === 'round') {
    arcs.push([0, span / 2, Math.PI, 0, stones]);
  } else {
    const R = Math.max(span / 2 + 1e-3, span * (opts.pointedness ?? 0.85));
    const cL = -span / 2 + R; // left arc center (springs from x=-span/2)
    const aApexL = Math.acos(Math.min(1, -cL / R));
    const cR = span / 2 - R;
    const aApexR = Math.acos(Math.max(-1, -cR / R));
    const half = Math.ceil(stones / 2);
    arcs.push([cL, R, Math.PI, aApexL, half]);
    arcs.push([cR, R, aApexR, 0, half]);
  }
  arcs.forEach(([cx, R, aS, aE, count], arcIndex) => {
    for (let s = 0; s < count; s++) {
      const g = gap / 2 / R;
      const dir = Math.sign(aE - aS);
      let a0 = aS + ((aE - aS) * s) / count;
      let a1 = aS + ((aE - aS) * (s + 1)) / count;
      const pointed = arcs.length === 2;
      if (s > 0 || (pointed && arcIndex === 1)) a0 += dir * g; // joint before this stone
      if (s < count - 1 || (pointed && arcIndex === 0)) a1 -= dir * g; // joint after this stone
      const isKey = arcs.length === 1 && count % 2 === 1 && s === (count - 1) / 2;
      const rOut = R + th * (isKey ? 1 + key : 1);
      const poly: Vec2[] = [];
      for (let k = 0; k <= samples; k++) {
        const a = a0 + ((a1 - a0) * k) / samples;
        poly.push([cx + Math.cos(a) * R, Math.sin(a) * R]);
      }
      for (let k = samples; k >= 0; k--) {
        const a = a0 + ((a1 - a0) * k) / samples;
        poly.push([cx + Math.cos(a) * rOut, Math.sin(a) * rOut]);
      }
      out.append(extrudePolygon(poly, { depth, bevel: opts.bevel ?? 0.03, bevelSegments: 2 }));
    }
  });
  out.normalMode = { mode: 'angle', angle: 40 };
  return out;
}
