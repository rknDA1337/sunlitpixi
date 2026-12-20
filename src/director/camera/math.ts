/**
 * Pure 3D math, quaternion Lie-algebra so(3) springs, lookRotation, and deterministic seeded
 * multi-octave quintic fBm noise for the camera rig (camera rig plan, wave 5).
 * Conventions match @pixi/3d exactly: right-handed, +Y up, cameras face local -Z,
 * local +Z roll rotates +X toward +Y (positive bank = left wing down / left turn).
 */
import type { MutableQ4, MutableV3, Q4, V3 } from './types.ts';

export const DEG2RAD = Math.PI / 180;
export const RAD2DEG = 180 / Math.PI;

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** C1 cubic smoothstep on [0, 1]. */
export function smoothstep01(x: number): number {
  const c = clamp(x, 0, 1);
  return c * c * (3 - 2 * c);
}

/** C2 quintic smootherstep on [0, 1]: zero 1st and 2nd derivative at both ends. */
export function smootherstep01(x: number): number {
  const c = clamp(x, 0, 1);
  return c * c * c * (c * (c * 6 - 15) + 10);
}

/** Asymmetric C2 window envelope: ramps 0->1 over fadeIn before tIn, holds 1 on [tIn, tOut], ramps 1->0 over fadeOut. */
export function asymmetricWindow(t: number, tIn: number, tOut: number, fadeIn: number, fadeOut: number): number {
  if (t >= tIn && t <= tOut) return 1;
  if (t < tIn) {
    if (fadeIn <= 1e-5) return 0;
    const start = tIn - fadeIn;
    if (t <= start) return 0;
    return smootherstep01((t - start) / fadeIn);
  }
  if (fadeOut <= 1e-5) return 0;
  const end = tOut + fadeOut;
  if (t >= end) return 0;
  return smootherstep01((end - t) / fadeOut);
}

// ------------------------------------------------------------------------------------------------
// 3D Vector helpers (tuple-based, allocation-free hot paths)
// ------------------------------------------------------------------------------------------------

export function v3Len(x: number, y: number, z: number): number {
  return Math.hypot(x, y, z);
}

export function v3Dist(a: V3, b: V3): number {
  return Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
}

export function v3Dot(a: V3, b: V3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function v3Normalize(a: V3, out: MutableV3 = [0, 0, 0]): MutableV3 {
  const len = Math.hypot(a[0], a[1], a[2]);
  if (len < 1e-9) {
    out[0] = 0;
    out[1] = 0;
    out[2] = -1;
    return out;
  }
  const inv = 1 / len;
  out[0] = a[0] * inv;
  out[1] = a[1] * inv;
  out[2] = a[2] * inv;
  return out;
}

/** Geodesic spherical interpolation between two unit 3D direction vectors on S^2. */
export function slerpDir(a: V3, b: V3, t: number, out: MutableV3 = [0, 0, 0]): MutableV3 {
  const k = clamp(t, 0, 1);
  if (k <= 0) {
    out[0] = a[0];
    out[1] = a[1];
    out[2] = a[2];
    return out;
  }
  if (k >= 1) {
    out[0] = b[0];
    out[1] = b[1];
    out[2] = b[2];
    return out;
  }
  const dot = clamp(v3Dot(a, b), -1, 1);
  if (dot > 0.9995) {
    out[0] = a[0] + (b[0] - a[0]) * k;
    out[1] = a[1] + (b[1] - a[1]) * k;
    out[2] = a[2] + (b[2] - a[2]) * k;
    return v3Normalize(out, out);
  }
  if (dot < -0.9995) {
    // Near-antipodal: rotate around world +Y so the camera pans horizontally rather than flipping upside-down.
    const yaw = Math.PI * k;
    const c = Math.cos(yaw);
    const s = Math.sin(yaw);
    out[0] = a[0] * c + a[2] * s;
    out[1] = lerp(a[1], b[1], k);
    out[2] = -a[0] * s + a[2] * c;
    return v3Normalize(out, out);
  }
  const theta = Math.acos(dot);
  const sinT = Math.sin(theta);
  const wA = Math.sin((1 - k) * theta) / sinT;
  const wB = Math.sin(k * theta) / sinT;
  out[0] = a[0] * wA + b[0] * wB;
  out[1] = a[1] * wA + b[1] * wB;
  out[2] = a[2] * wA + b[2] * wB;
  return v3Normalize(out, out);
}

// ------------------------------------------------------------------------------------------------
// Unit Quaternions & Lie algebra so(3) matching @pixi/3d conventions
// ------------------------------------------------------------------------------------------------

export function quatNormalize(q: MutableQ4): MutableQ4 {
  const len = Math.hypot(q[0], q[1], q[2], q[3]);
  if (len < 1e-12) {
    q[0] = 0;
    q[1] = 0;
    q[2] = 0;
    q[3] = 1;
    return q;
  }
  const inv = 1 / len;
  q[0] *= inv;
  q[1] *= inv;
  q[2] *= inv;
  q[3] *= inv;
  return q;
}

/** Hamilton product out = a * b (matching @pixi/3d Quaternion.multiply). */
export function quatMul(a: Q4, b: Q4, out: MutableQ4 = [0, 0, 0, 1]): MutableQ4 {
  const ax = a[0], ay = a[1], az = a[2], aw = a[3];
  const bx = b[0], by = b[1], bz = b[2], bw = b[3];
  out[0] = aw * bx + ax * bw + ay * bz - az * by;
  out[1] = aw * by - ax * bz + ay * bw + az * bx;
  out[2] = aw * bz + ax * by - ay * bx + az * bw;
  out[3] = aw * bw - ax * bx - ay * by - az * bz;
  return out;
}

/** Conjugate (= inverse for unit quaternions). */
export function quatConj(q: Q4, out: MutableQ4 = [0, 0, 0, 1]): MutableQ4 {
  out[0] = -q[0];
  out[1] = -q[1];
  out[2] = -q[2];
  out[3] = q[3];
  return out;
}

/** Rotate vector v by unit quaternion q. */
export function quatRotateVec(q: Q4, v: V3, out: MutableV3 = [0, 0, 0]): MutableV3 {
  const qx = q[0], qy = q[1], qz = q[2], qw = q[3];
  const vx = v[0], vy = v[1], vz = v[2];
  // t = 2 * cross(q.xyz, v)
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  out[0] = vx + qw * tx + (qy * tz - qz * ty);
  out[1] = vy + qw * ty + (qz * tx - qx * tz);
  out[2] = vz + qw * tz + (qx * ty - qy * tx);
  return out;
}

/** Camera forward vector (-Z rotated by q). */
export function quatForward(q: Q4, out: MutableV3 = [0, 0, 0]): MutableV3 {
  return quatRotateVec(q, [0, 0, -1], out);
}

/** Rotation quaternion around unit axis (ax, ay, az) by angleRad. */
export function quatFromAxisAngle(ax: number, ay: number, az: number, angleRad: number, out: MutableQ4 = [0, 0, 0, 1]): MutableQ4 {
  const half = angleRad * 0.5;
  const s = Math.sin(half);
  out[0] = ax * s;
  out[1] = ay * s;
  out[2] = az * s;
  out[3] = Math.cos(half);
  return out;
}

/**
 * Builds a horizon-level camera quaternion facing unit forward `fwd` (-Z camera axis, +Y world up).
 * Matches `@pixi/3d` `Matrix4.lookAt(eye, eye + fwd, up)` -> `Quaternion.setFromRotationMatrix`.
 */
export function lookRotation(fwd: V3, out: MutableQ4 = [0, 0, 0, 1]): MutableQ4 {
  const fl = Math.hypot(fwd[0], fwd[1], fwd[2]);
  const fx = fl > 1e-9 ? fwd[0] / fl : 0;
  const fy = fl > 1e-9 ? fwd[1] / fl : 0;
  const fz = fl > 1e-9 ? fwd[2] / fl : -1;

  // Camera local +Z points backward (-fwd)
  const zx = -fx, zy = -fy, zz = -fz;

  // Camera local +X = normalize(worldUp x zCol) = normalize(fwd x worldUp)
  let xx = -fz;
  let xy = 0;
  let xz = fx;
  let xl = Math.hypot(xx, xy, xz);
  if (xl < 1e-6) {
    // Looking straight up/down fallback: +X = (1, 0, 0)
    xx = 1;
    xy = 0;
    xz = 0;
    xl = 1;
  }
  xx /= xl;
  xz /= xl;

  // Camera local +Y = zCol x xCol
  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;

  // Shepperd's method: rotation matrix R = [xCol yCol zCol] -> unit quaternion
  const m00 = xx, m01 = yx, m02 = zx;
  const m10 = xy, m11 = yy, m12 = zy;
  const m20 = xz, m21 = yz, m22 = zz;
  const trace = m00 + m11 + m22;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1.0);
    out[3] = 0.25 / s;
    out[0] = (m21 - m12) * s;
    out[1] = (m02 - m20) * s;
    out[2] = (m10 - m01) * s;
  } else if (m00 > m11 && m00 > m22) {
    const s = 2.0 * Math.sqrt(Math.max(1e-12, 1.0 + m00 - m11 - m22));
    out[3] = (m21 - m12) / s;
    out[0] = 0.25 * s;
    out[1] = (m01 + m10) / s;
    out[2] = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = 2.0 * Math.sqrt(Math.max(1e-12, 1.0 + m11 - m00 - m22));
    out[3] = (m02 - m20) / s;
    out[0] = (m01 + m10) / s;
    out[1] = 0.25 * s;
    out[2] = (m12 + m21) / s;
  } else {
    const s = 2.0 * Math.sqrt(Math.max(1e-12, 1.0 + m22 - m00 - m11));
    out[3] = (m10 - m01) / s;
    out[0] = (m02 + m20) / s;
    out[1] = (m12 + m21) / s;
    out[2] = 0.25 * s;
  }
  return quatNormalize(out);
}

/** Shortest-arc spherical linear interpolation between unit quaternions a and b. */
export function quatSlerp(a: Q4, b: Q4, t: number, out: MutableQ4 = [0, 0, 0, 1]): MutableQ4 {
  const k = clamp(t, 0, 1);
  let bx = b[0], by = b[1], bz = b[2], bw = b[3];
  let dot = a[0] * bx + a[1] * by + a[2] * bz + a[3] * bw;
  if (dot < 0) {
    dot = -dot;
    bx = -bx;
    by = -by;
    bz = -bz;
    bw = -bw;
  }
  if (dot > 0.9995) {
    out[0] = a[0] + (bx - a[0]) * k;
    out[1] = a[1] + (by - a[1]) * k;
    out[2] = a[2] + (bz - a[2]) * k;
    out[3] = a[3] + (bw - a[3]) * k;
    return quatNormalize(out);
  }
  const theta = Math.acos(clamp(dot, -1, 1));
  const sinT = Math.sin(theta);
  const wA = Math.sin((1 - k) * theta) / sinT;
  const wB = Math.sin(k * theta) / sinT;
  out[0] = a[0] * wA + bx * wB;
  out[1] = a[1] * wA + by * wB;
  out[2] = a[2] * wA + bz * wB;
  out[3] = a[3] * wA + bw * wB;
  return quatNormalize(out);
}

/** Shortest angle (radians, 0..pi) between two unit quaternions. */
export function quatAngle(a: Q4, b: Q4): number {
  const dot = Math.abs(clamp(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3], -1, 1));
  return 2 * Math.acos(dot);
}

/** Lie algebra log(q): maps unit quaternion q to shortest rotation vector (axis * angleRad) in R^3. */
export function quatToRotVec(q: Q4, out: MutableV3 = [0, 0, 0]): MutableV3 {
  let x = q[0], y = q[1], z = q[2], w = q[3];
  if (w < 0) {
    x = -x;
    y = -y;
    z = -z;
    w = -w;
  }
  const vLen = Math.hypot(x, y, z);
  if (vLen < 1e-8) {
    // Small-angle Taylor limit: 2 * v / w
    const k = 2 / Math.max(w, 1e-8);
    out[0] = x * k;
    out[1] = y * k;
    out[2] = z * k;
    return out;
  }
  const angle = 2 * Math.atan2(vLen, w);
  const s = angle / vLen;
  out[0] = x * s;
  out[1] = y * s;
  out[2] = z * s;
  return out;
}

/** Lie algebra exp(r): maps rotation vector r = axis * angleRad to a unit quaternion. */
export function rotVecToQuat(r: V3, out: MutableQ4 = [0, 0, 0, 1]): MutableQ4 {
  const angle = Math.hypot(r[0], r[1], r[2]);
  if (angle < 1e-8) {
    out[0] = r[0] * 0.5;
    out[1] = r[1] * 0.5;
    out[2] = r[2] * 0.5;
    out[3] = 1;
    return quatNormalize(out);
  }
  const half = angle * 0.5;
  const s = Math.sin(half) / angle;
  out[0] = r[0] * s;
  out[1] = r[1] * s;
  out[2] = r[2] * s;
  out[3] = Math.cos(half);
  return out;
}

// ------------------------------------------------------------------------------------------------
// Exact Analytical Critically Damped Springs (unconditionally stable, zero overshoot)
// ------------------------------------------------------------------------------------------------

export interface ScalarSpringState {
  x: number;
  v: number;
}

/** Advances a scalar critically damped spring toward `target` with angular frequency `omega` (rad/s). */
export function stepScalarSpring(state: ScalarSpringState, target: number, omega: number, dt: number): number {
  const x0 = state.x - target;
  const v0 = state.v;
  const e = Math.exp(-omega * dt);
  const j1 = v0 + omega * x0;
  state.x = target + (x0 + j1 * dt) * e;
  state.v = (v0 - omega * j1 * dt) * e;
  return state.x;
}

export interface QuatSpringState {
  q: MutableQ4;
  /** World-space angular velocity vector (rad/s) in so(3). */
  w: MutableV3;
}

const SCRATCH_CONJ: MutableQ4 = [0, 0, 0, 1];
const SCRATCH_REL: MutableQ4 = [0, 0, 0, 1];
const SCRATCH_EXP: MutableQ4 = [0, 0, 0, 1];
const SCRATCH_RV: MutableV3 = [0, 0, 0];

/**
 * Exact analytical critically damped quaternion spring in so(3) (Orange Duck / Holden formulation).
 * Moves `state.q` smoothly toward `target` with continuous angular velocity `state.w` and zero overshoot.
 */
export function stepQuatSpring(state: QuatSpringState, target: Q4, omega: number, dt: number): Q4 {
  // Displacement x0 = log(q * target^-1) so q = exp(x0) * target
  quatConj(target, SCRATCH_CONJ);
  quatMul(state.q, SCRATCH_CONJ, SCRATCH_REL);
  quatToRotVec(SCRATCH_REL, SCRATCH_RV);

  const e = Math.exp(-omega * dt);
  const x0 = SCRATCH_RV[0], y0 = SCRATCH_RV[1], z0 = SCRATCH_RV[2];
  const vx = state.w[0], vy = state.w[1], vz = state.w[2];

  const jx = vx + omega * x0;
  const jy = vy + omega * y0;
  const jz = vz + omega * z0;

  SCRATCH_RV[0] = (x0 + jx * dt) * e;
  SCRATCH_RV[1] = (y0 + jy * dt) * e;
  SCRATCH_RV[2] = (z0 + jz * dt) * e;

  state.w[0] = (vx - omega * jx * dt) * e;
  state.w[1] = (vy - omega * jy * dt) * e;
  state.w[2] = (vz - omega * jz * dt) * e;

  rotVecToQuat(SCRATCH_RV, SCRATCH_EXP);
  quatMul(SCRATCH_EXP, target, state.q);
  quatNormalize(state.q);
  return state.q;
}

/**
 * Soft-knee limiter: linear up to `knee * cap` (default 0.8), smoothly approaches `cap` via tanh.
 * Prevents abrupt acceleration cliffs when an angular-rate ceiling engages.
 */
export function softLimit(value: number, cap: number, knee = 0.8): number {
  const abs = Math.abs(value);
  const start = cap * knee;
  if (abs <= start || cap <= 1e-6) return value;
  const head = cap - start;
  const limited = start + head * Math.tanh((abs - start) / Math.max(head, 1e-6));
  return value < 0 ? -limited : limited;
}

// ------------------------------------------------------------------------------------------------
// Deterministic Seeded 1D Quintic Value-Noise fBm (non-periodic, C2-smooth, pure f(t))
// ------------------------------------------------------------------------------------------------

function hash1D(n: number, seed: number): number {
  let h = Math.imul(n ^ seed, 0x27d4eb2d);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h ^= h >>> 16;
  // Map uint32 to [-1, 1]
  return ((h >>> 0) / 2147483648) - 1;
}

function valueNoise1D(x: number, seed: number): number {
  const i = Math.floor(x);
  const f = x - i;
  const u = smootherstep01(f);
  return lerp(hash1D(i, seed), hash1D(i + 1, seed), u);
}

/** Deterministic 3-octave C2 non-periodic fBm in roughly [-1, 1], pure function of x and seed. */
export function fbm1D(x: number, seed: number): number {
  let sum = 0;
  let amp = 1.0;
  let freq = 1.0;
  let norm = 0;
  for (let oct = 0; oct < 3; oct++) {
    sum += amp * valueNoise1D(x * freq + oct * 19.37, (seed + oct * 1013904223) | 0);
    norm += amp;
    freq *= 2.07;
    amp *= 0.45;
  }
  return sum / norm;
}
