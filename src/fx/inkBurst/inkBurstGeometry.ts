import { Geometry } from 'pixi.js';
import { INK_BURST } from './inkBurstConfig';

/** Seeded PRNG (mulberry32): the burst's geometry is the same on every load. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type V3 = [number, number, number];

function norm(v: V3): V3 {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}

/** Rotates unit vector `a` toward unit vector `b` by `ang` rad (at most the angle between them). */
function turnToward(a: V3, b: V3, ang: number): V3 {
  const d = Math.min(1, Math.max(-1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]));
  const full = Math.acos(d);
  if (full < 1e-5) return a;
  const t = Math.min(ang, full) / full;
  // slerp(a, b, t)
  const s = Math.sin(full);
  const wa = Math.sin((1 - t) * full) / s;
  const wb = Math.sin(t * full) / s;
  return norm([a[0] * wa + b[0] * wb, a[1] * wa + b[1] * wb, a[2] * wa + b[2] * wb]);
}

function randomUnit(rnd: () => number): V3 {
  const z = rnd() * 2 - 1;
  const p = rnd() * Math.PI * 2;
  const r = Math.sqrt(Math.max(0, 1 - z * z));
  return [r * Math.cos(p), z, r * Math.sin(p)];
}

/** Jitters a unit vector by a random rotation of at most `ang` rad. */
function jitterDir(v: V3, ang: number, rnd: () => number): V3 {
  const tangentSeed: V3 = Math.abs(v[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0];
  const t1 = norm([
    v[1] * tangentSeed[2] - v[2] * tangentSeed[1],
    v[2] * tangentSeed[0] - v[0] * tangentSeed[2],
    v[0] * tangentSeed[1] - v[1] * tangentSeed[0],
  ]);
  const t2: V3 = [v[1] * t1[2] - v[2] * t1[1], v[2] * t1[0] - v[0] * t1[2], v[0] * t1[1] - v[1] * t1[0]];
  const phi = rnd() * Math.PI * 2;
  const a = ang * Math.sqrt(rnd());
  const off: V3 = [
    t1[0] * Math.cos(phi) + t2[0] * Math.sin(phi),
    t1[1] * Math.cos(phi) + t2[1] * Math.sin(phi),
    t1[2] * Math.cos(phi) + t2[2] * Math.sin(phi),
  ];
  return norm([v[0] * Math.cos(a) + off[0] * Math.sin(a), v[1] * Math.cos(a) + off[1] * Math.sin(a), v[2] * Math.cos(a) + off[2] * Math.sin(a)]);
}

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/**
 * The fleck cloud: one static geometry of `count` camera-facing quads (4 vertices, 6 indices each). Per vertex:
 * `aDir` (unit burst direction: a Fibonacci sphere, shuffled, warped toward 9 seeded filaments, jittered),
 * `aSeed` (speed multiplier, size seed, life end 0..1, shape seed), `aCorner` (-1..1). The shader does all motion.
 * Cohorts (Neon): shell 65 % (speed 0.88-1.12), inner wake 25 % (speed 0.42-0.86, life 0.48-0.80),
 * stragglers 10 % (speed 1.12-1.32, size x0.55-0.85, life 0.78-1.00).
 */
export function buildInkBurstGeometry(): Geometry {
  const { count, cohorts, seed, filaments, filamentPull, jitter } = INK_BURST;
  const rnd = mulberry32(seed);

  // 1. Fibonacci sphere (even, no polar pinch), shuffled so every cohort covers the whole sphere.
  const golden = Math.PI * (3 - Math.sqrt(5));
  const dirs: V3[] = [];
  for (let i = 0; i < count; i++) {
    const y = 1 - ((i + 0.5) / count) * 2;
    const r = Math.sqrt(Math.max(0, 1 - y * y));
    const th = golden * i;
    dirs.push([Math.cos(th) * r, y, Math.sin(th) * r]);
  }
  for (let i = count - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    const t = dirs[i];
    dirs[i] = dirs[j];
    dirs[j] = t;
  }

  // 2. Organic clustering: lean toward the nearest of 9 seeded filaments (closer = stronger pull), then jitter.
  const fil: V3[] = [];
  for (let k = 0; k < filaments; k++) fil.push(randomUnit(rnd));
  for (let i = 0; i < count; i++) {
    let best = fil[0];
    let bestDot = -2;
    for (const f of fil) {
      const d = dirs[i][0] * f[0] + dirs[i][1] * f[1] + dirs[i][2] * f[2];
      if (d > bestDot) {
        bestDot = d;
        best = f;
      }
    }
    const ang = Math.acos(Math.min(1, Math.max(-1, bestDot)));
    // full pull within ~0.5 rad of a filament, fading to none at ~1.2 rad
    const w = 1 - Math.min(1, Math.max(0, (ang - 0.5) / 0.7));
    dirs[i] = jitterDir(turnToward(dirs[i], best, filamentPull * w), jitter, rnd);
  }

  const aDir = new Float32Array(count * 4 * 3);
  const aSeed = new Float32Array(count * 4 * 4);
  const aCorner = new Float32Array(count * 4 * 2);
  const index = new Uint16Array(count * 6);
  const corners = [-1, -1, 1, -1, 1, 1, -1, 1];
  const sizeOf = (s: number) => 0.022 + 0.098 * Math.pow(s, 2.0);

  for (let i = 0; i < count; i++) {
    let speed: number;
    let size = rnd();
    let life: number;
    if (i < cohorts.shell) {
      speed = lerp(0.92, 1.04, rnd());
      // shell life end: spread over the tail so the shell thins progressively
      life = lerp(0.68, 0.96, rnd());
    } else if (i < cohorts.shell + cohorts.wake) {
      speed = lerp(0.55, 0.86, rnd());
      life = lerp(0.28, 0.5, rnd());
      const want = sizeOf(size) * lerp(0.45, 0.7, rnd());
      size = Math.pow(Math.max(0, (want - 0.022) / 0.098), 0.5);
    } else {
      speed = lerp(0.98, 1.12, rnd());
      life = lerp(0.76, 1.0, rnd());
      // fine stragglers that become the late golden-ink fireflies
      const want = sizeOf(size) * lerp(0.35, 0.58, rnd());
      size = Math.pow(Math.max(0, (want - 0.022) / 0.098), 0.5);
    }
    const shape = rnd();
    const d = dirs[i];
    for (let c = 0; c < 4; c++) {
      const v = i * 4 + c;
      aDir.set(d, v * 3);
      aSeed.set([speed, size, life, shape], v * 4);
      aCorner.set([corners[c * 2], corners[c * 2 + 1]], v * 2);
    }
    const b = i * 4;
    index.set([b, b + 1, b + 2, b, b + 2, b + 3], i * 6);
  }

  return new Geometry({
    attributes: {
      aDir: { buffer: aDir, format: 'float32x3' },
      aSeed: { buffer: aSeed, format: 'float32x4' },
      aCorner: { buffer: aCorner, format: 'float32x2' },
    },
    indexBuffer: index,
  });
}
