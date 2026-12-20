/**
 * Small, allocation-light vector / matrix helpers for the modeling kit.
 * Pure TypeScript (no DOM, no @pixi/3d), so it runs under `node --experimental-strip-types`.
 *
 * Conventions (same as @pixi/3d):
 * - Matrices are 16 numbers, COLUMN-MAJOR (like `Matrix4.elements`): element (row r, col c) is m[c * 4 + r].
 * - Euler angles are radians, XYZ order: the matrix is Rx * Ry * Rz (same as `Container3D.rotation`).
 * - Quaternions are { x, y, z, w }.
 */

export type Vec3 = [number, number, number];
export type Vec2 = [number, number];
export type Mat4 = Float64Array;

export interface XYZ {
  x: number;
  y: number;
  z: number;
}
export interface XYZW extends XYZ {
  w: number;
}

/** Anything accepted as a 3-vector: a tuple or an {x,y,z} object (Vector3, ObservablePoint3D). */
export type Vec3Like = Vec3 | readonly number[] | XYZ;

/**
 * A placement for `MeshBuilder.append` / `transform`:
 * - a TRS object (`position`, `rotation` Euler XYZ radians OR `quaternion`, `scale` number or vec), or
 * - 16 column-major numbers, or anything with `.elements` (e.g. a @pixi/3d `Matrix4`).
 */
export interface TRS {
  position?: Vec3Like;
  rotation?: Vec3Like;
  quaternion?: XYZW;
  scale?: number | Vec3Like;
}
export type TransformLike = TRS | ArrayLike<number> | { elements: ArrayLike<number> };

export function v3(v: Vec3Like): Vec3 {
  if (Array.isArray(v) || ArrayBuffer.isView(v)) {
    const a = v as readonly number[];
    return [a[0], a[1], a[2]];
  }
  const o = v as XYZ;
  return [o.x, o.y, o.z];
}

export const add3 = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub3 = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const scale3 = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
export const dot3 = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross3 = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const len3 = (a: Vec3): number => Math.hypot(a[0], a[1], a[2]);
export const lerp3 = (a: Vec3, b: Vec3, t: number): Vec3 => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];
export function normalize3(a: Vec3, fallback: Vec3 = [0, 1, 0]): Vec3 {
  const l = len3(a);
  return l > 1e-12 ? [a[0] / l, a[1] / l, a[2] / l] : [fallback[0], fallback[1], fallback[2]];
}
/** Rotates `v` around unit `axis` by `angle` radians (Rodrigues). */
export function rotateAxis3(v: Vec3, axis: Vec3, angle: number): Vec3 {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const k = cross3(axis, v);
  const d = dot3(axis, v) * (1 - c);
  return [v[0] * c + k[0] * s + axis[0] * d, v[1] * c + k[1] * s + axis[1] * d, v[2] * c + k[2] * s + axis[2] * d];
}
/** Any unit vector perpendicular to unit `n`. */
export function perpendicular3(n: Vec3): Vec3 {
  const a: Vec3 = Math.abs(n[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  return normalize3(cross3(a, n));
}

// ---------------------------------------------------------------- quaternions

export function quatFromEuler(x: number, y: number, z: number): XYZW {
  // XYZ order, q = qx * qy * qz (matches Rx * Ry * Rz)
  const c1 = Math.cos(x / 2), s1 = Math.sin(x / 2);
  const c2 = Math.cos(y / 2), s2 = Math.sin(y / 2);
  const c3 = Math.cos(z / 2), s3 = Math.sin(z / 2);
  return {
    x: s1 * c2 * c3 + c1 * s2 * s3,
    y: c1 * s2 * c3 - s1 * c2 * s3,
    z: c1 * c2 * s3 + s1 * s2 * c3,
    w: c1 * c2 * c3 - s1 * s2 * s3,
  };
}
export function quatFromAxisAngle(axis: Vec3Like, angle: number): XYZW {
  const a = normalize3(v3(axis));
  const s = Math.sin(angle / 2);
  return { x: a[0] * s, y: a[1] * s, z: a[2] * s, w: Math.cos(angle / 2) };
}

// ---------------------------------------------------------------- matrices

export function mat4Identity(): Mat4 {
  const m = new Float64Array(16);
  m[0] = m[5] = m[10] = m[15] = 1;
  return m;
}

/** out = a * b (column-major). */
export function mat4Multiply(a: ArrayLike<number>, b: ArrayLike<number>): Mat4 {
  const o = new Float64Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      o[c * 4 + r] =
        a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    }
  }
  return o;
}

export function mat4FromQuat(q: XYZW): Mat4 {
  const { x, y, z, w } = q;
  const l = Math.hypot(x, y, z, w) || 1;
  const qx = x / l, qy = y / l, qz = z / l, qw = w / l;
  const m = mat4Identity();
  m[0] = 1 - 2 * (qy * qy + qz * qz);
  m[1] = 2 * (qx * qy + qz * qw);
  m[2] = 2 * (qx * qz - qy * qw);
  m[4] = 2 * (qx * qy - qz * qw);
  m[5] = 1 - 2 * (qx * qx + qz * qz);
  m[6] = 2 * (qy * qz + qx * qw);
  m[8] = 2 * (qx * qz + qy * qw);
  m[9] = 2 * (qy * qz - qx * qw);
  m[10] = 1 - 2 * (qx * qx + qy * qy);
  return m;
}

/** Rx * Ry * Rz. */
export function mat4FromEuler(x: number, y: number, z: number): Mat4 {
  return mat4FromQuat(quatFromEuler(x, y, z));
}

/** T * R * S. */
export function mat4Compose(t: TRS): Mat4 {
  const r = t.quaternion
    ? mat4FromQuat(t.quaternion)
    : t.rotation
      ? (() => {
          const e = v3(t.rotation);
          return mat4FromEuler(e[0], e[1], e[2]);
        })()
      : mat4Identity();
  const s: Vec3 = t.scale === undefined ? [1, 1, 1] : typeof t.scale === 'number' ? [t.scale, t.scale, t.scale] : v3(t.scale);
  for (let i = 0; i < 3; i++) {
    r[i] *= s[0];
    r[4 + i] *= s[1];
    r[8 + i] *= s[2];
  }
  if (t.position) {
    const p = v3(t.position);
    r[12] = p[0];
    r[13] = p[1];
    r[14] = p[2];
  }
  return r;
}

export function toMat4(t: TransformLike | undefined): Mat4 {
  if (!t) return mat4Identity();
  if ('elements' in t && t.elements) return Float64Array.from(t.elements as ArrayLike<number>);
  if (typeof (t as ArrayLike<number>).length === 'number') {
    const a = t as ArrayLike<number>;
    if (a.length !== 16) throw new Error(`kit: matrix needs 16 numbers, got ${a.length}`);
    return Float64Array.from(a);
  }
  return mat4Compose(t as TRS);
}

/** Upper-left 3x3 determinant (negative = mirrored). */
export function mat4Det3(m: ArrayLike<number>): number {
  return (
    m[0] * (m[5] * m[10] - m[9] * m[6]) - m[4] * (m[1] * m[10] - m[9] * m[2]) + m[8] * (m[1] * m[6] - m[5] * m[2])
  );
}

/** Inverse-transpose of the upper 3x3, column-major 9 numbers (for transforming normals). */
export function normalMatrix(m: ArrayLike<number>): Float64Array {
  const a00 = m[0], a01 = m[1], a02 = m[2];
  const a10 = m[4], a11 = m[5], a12 = m[6];
  const a20 = m[8], a21 = m[9], a22 = m[10];
  const b01 = a22 * a11 - a12 * a21;
  const b11 = -a22 * a10 + a12 * a20;
  const b21 = a21 * a10 - a11 * a20;
  let det = a00 * b01 + a01 * b11 + a02 * b21;
  det = Math.abs(det) > 1e-20 ? 1 / det : 0;
  // inverse (column-major)
  const inv = [
    b01 * det,
    (-a22 * a01 + a02 * a21) * det,
    (a12 * a01 - a02 * a11) * det,
    b11 * det,
    (a22 * a00 - a02 * a20) * det,
    (-a12 * a00 + a02 * a10) * det,
    b21 * det,
    (-a21 * a00 + a01 * a20) * det,
    (a11 * a00 - a01 * a10) * det,
  ];
  // transpose
  return Float64Array.from([inv[0], inv[3], inv[6], inv[1], inv[4], inv[7], inv[2], inv[5], inv[8]]);
}

export function transformPoint(m: ArrayLike<number>, x: number, y: number, z: number): Vec3 {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ];
}

export function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}
export function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
}
