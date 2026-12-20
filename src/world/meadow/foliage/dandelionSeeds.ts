import { type Container3D, FlatMaterial, Geometry3D, Mesh3D } from '@pixi/3d';
import { mulberry32 } from '../../../geometry/kit/index.ts';
import { PALETTE, lin } from '../../../look/palette';
import { sampleCliffDrop, sampleMeadowHeight } from '../../Heightfield';
import { WIND } from '../wind';

/**
 * Dandelion seeds (owner: nature, wave 6 idea 1, nature 6). Small parachute seeds that leave the dandelion clocks of
 * FoliageBuilder.ts and float downwind over the meadow:
 *  - ambient: a few single seeds let go of the clocks all the time, rise a little, drift downwind on a slow meander,
 *    lift as the gust front passes and settle into the grass. Each slot has its own period; when a cycle starts it
 *    takes a clock 3-17 m in front of the camera (the clocks are sparse: ~57 over the meadow) and its flight from a
 *    seeded rng, then flies world-fixed (the meadow petals' pattern). A camera jump (> 5 m: bookmarks, trailer cuts)
 *    or a clock jump re-places every slot, so a capture at the same t (and a trailer frame) shows the same seeds.
 *  - bursts (free play only): a step into a clock or an F swipe's wind ring blows the whole clock apart (a few seeds,
 *    not a cloud). Closed-form flights from the burst time and a seeded rng, below eye height (<= ~1.3 m).
 * One seed = a camera-facing pappus: an umbrella of fine hairs (brighter at the rim), a soft core and a short stalk
 * with the dark seed under it. Thin parts keep at least ~0.6 px with less alpha, so a far seed fades to a soft dot.
 *
 * Cost: ONE dynamic geometry (every seed merged, rewritten on the CPU each frame) on ONE unlit blended material:
 * one transparent draw, no shadow, no outline (the windRibbons pattern). It replaces the old particle burst.
 */

const AMBIENT = 16;
const BURSTS = 5;
const BURST_SEEDS = 14;
const SEEDS = AMBIENT + BURSTS * BURST_SEEDS;
const SPOKES = 14;
/** Vertices / triangles per seed: hairs (2 quads each: stalk top, mid, rim), a 6-sided core fan, a stalk quad. */
const VPS = SPOKES * 6 + 7 + 4;
const TPS = SPOKES * 4 + 6 + 2;
/** Hair length shares (a ragged rim) by hair index. */
const HAIR_LEN = Array.from({ length: SPOKES }, (_, k) => 0.82 + 0.18 * (((k * 7 + 3) % 5) / 4));
const VERTS = SEEDS * VPS;
/** Pappus radius (m) at size 1: as wide as a clock (10 cm), so a seed still reads 10 m off (stylised, ~3x real). */
const PAPPUS_R = 0.05;
/** Burst seeds stay under this height over the ground (eye height is 1.7 m). */
const BURST_TOP = 1.3;
/** Clock-to-seed: a burst's seeds start on the clock (radius of the puff, m). */
const PUFF_R = 0.05;

/**
 * F1 hero (the windmill and the portal on the hill, TrailerDirector bookmark 1 at (0, 34), yaw 0, pitch -0.04):
 * no ambient flight ever crosses this screen box of the F1 view (NDC, margin included), from either eye height.
 */
const F1 = { x: 0, z: 34, pitch: -0.04, box: [-0.3, 0.11, 0.05, 0.66] as const };

export interface SeedPuff {
  /** Clock centre (m). */
  x: number;
  y: number;
  z: number;
}

export interface DandelionSeeds {
  /** Per frame, after updateWind. `popped(i, t)`: clock i had no seeds at time t (it burst). */
  update(popped: (i: number, t: number) => boolean): void;
  /**
   * Blow clock `i` apart at scene time `t0` (may be in the future: the swipe ring is still on its way). `dirX/dirZ`:
   * unit push on xz (the walk, or out from the ring centre). `swirl`: +-1 turns the seeds about +Y (a swipe), 0 = a step.
   */
  burst(i: number, t0: number, dirX: number, dirZ: number, swirl: number): void;
  /** Drop every burst (the scene clock went back). */
  reset(): void;
}

export interface DandelionSeedCheck {
  alive: number;
  ambient: number;
  burst: number;
  /** Highest seed over the ground (m) and the nearest seed to the camera (m), in the last update. */
  maxOver: number;
  nearest: number;
  /** Ambient cycles dropped by the F1 hero box since load. */
  f1Rejects: number;
  /** Clocks, and the horizontal distance from the camera to the nearest one (m). */
  clocks: number;
  nearestClock: number;
  /** Clock positions [x, z]. */
  clockXZ: number[][];
  /** Drawn seeds: [x, y, z, alpha, distance] (rounded). */
  seeds: number[][];
}
let checkFn: (() => DandelionSeedCheck) | null = null;
/**
 * drift-10 (WP-2D.1 step 2, Neon r1 E): the GPU drift's dandelion fluff (default ON, `?gpuDrift=0` off) spawns from these clock
 * centres, and while it runs only the first `ambientCap` ambient slots fly (16 -> 6; bursts untouched). Without the
 * GPU drift the cap stays AMBIENT, so this file behaves as before.
 */
let clockSites: ReadonlyArray<SeedPuff> = [];
let ambientCap = AMBIENT;
/** The dandelion clock centres (world m), set when the seeds are built. */
export function dandelionClockSites(): ReadonlyArray<SeedPuff> {
  return clockSites;
}
/** Ambient slots that fly (0..16); the rest stay hidden. */
export function setDandelionAmbientCap(n: number): void {
  ambientCap = Math.max(0, Math.min(AMBIENT, Math.floor(n)));
}
/** Check of the seeds drawn in the last update (harness: `import('/src/world/meadow/foliage/dandelionSeeds.ts')`). */
export function dandelionSeedCheck(): DandelionSeedCheck | null {
  return checkFn ? checkFn() : null;
}

const sstep = (e0: number, e1: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};
const gustAt = (x: number, z: number) => {
  const d = x * WIND.dirX + z * WIND.dirZ - WIND.gustCoord;
  return Math.exp(-(d * d) / 50);
};

/** True when (x, y, z) shows inside the F1 hero box from the F1 eye (ground + 1.7 m or + 2.8 m). */
function inF1Hero(x: number, y: number, z: number): boolean {
  const g = sampleMeadowHeight(F1.x, F1.z);
  const cp = Math.cos(F1.pitch), sp = Math.sin(F1.pitch);
  const tanV = Math.tan((31 * Math.PI) / 180);
  const tanH = tanV * (16 / 9);
  for (const eye of [1.7, 2.8]) {
    const rx = x - F1.x, ry = y - (g + eye), rz = z - F1.z;
    // yaw 0: forward (0, sin p, -cos p), right (1, 0, 0), up (0, cos p, sin p)
    const depth = ry * sp - rz * cp;
    if (depth < 0.5) continue;
    const nx = rx / (depth * tanH);
    const ny = (ry * cp + rz * sp) / (depth * tanV);
    if (nx > F1.box[0] && nx < F1.box[1] && ny > F1.box[2] && ny < F1.box[3]) return true;
  }
  return false;
}

interface Flight {
  ok: boolean;
  x0: number;
  y0: number;
  z0: number;
  /** Height of the start over the ground. */
  h0: number;
  /** Launch velocity (m/s) and its drag (1/s). */
  vx: number;
  vy: number;
  vz: number;
  k: number;
  /** Downwind speed the seed settles to (m/s). */
  wind: number;
  /** Meander across the wind: amplitude (m), rate (rad/s), phase. */
  mA: number;
  mW: number;
  ph: number;
  /** Ambient: peak height over the ground and the rise time. */
  peak: number;
  rise: number;
  /** Sink speed after the rise (m/s, bursts). */
  sink: number;
  /** Swirl: radius (m), turn (rad, total), start angle. */
  sR: number;
  sTurn: number;
  sA: number;
  life: number;
  spin: number;
  size: number;
}

const newFlight = (): Flight => ({
  ok: false, x0: 0, y0: 0, z0: 0, h0: 0, vx: 0, vy: 0, vz: 0, k: 1, wind: 0, mA: 0, mW: 0, ph: 0, peak: 0, rise: 1,
  sink: 0, sR: 0, sTurn: 0, sA: 0, life: 1, spin: 0, size: 1,
});

export function buildDandelionSeeds(root: Container3D, puffs: ReadonlyArray<SeedPuff>): DandelionSeeds {
  clockSites = puffs;
  const idx = new Uint16Array(SEEDS * TPS * 3);
  for (let s = 0, i = 0; s < SEEDS; s++) {
    const b = s * VPS;
    for (let k = 0; k < SPOKES; k++) {
      const v = b + k * 6;
      idx.set([v, v + 1, v + 2, v + 2, v + 1, v + 3, v + 2, v + 3, v + 4, v + 4, v + 3, v + 5], i);
      i += 12;
    }
    const c = b + SPOKES * 6;
    for (let k = 0; k < 6; k++) {
      idx.set([c, c + 1 + k, c + 1 + ((k + 1) % 6)], i);
      i += 3;
    }
    const st = c + 7;
    idx.set([st, st + 1, st + 2, st + 2, st + 1, st + 3], i);
    i += 6;
  }
  const geometry = new Geometry3D({
    positions: new Float32Array(VERTS * 3),
    colors: new Float32Array(VERTS * 4),
    indices: idx,
    dynamic: true,
  });
  // write straight into the attribute buffers (the geometry may hold copies of the arrays passed in)
  const pos = geometry.attributes.aPosition.buffer.data as Float32Array;
  const col = geometry.attributes.aColor.buffer.data as Float32Array;
  const material = new FlatMaterial({
    baseColor: 0xffffff,
    vertexColors: true,
    alphaMode: 'blend',
    doubleSided: true,
    label: 'meadow-dandelion-seeds',
  });
  const mesh = new Mesh3D({ geometry, material, castShadow: false, receiveShadow: false, label: 'meadow-dandelion-seeds', parent: root });

  // linear colours: warm white hairs (below the bloom threshold), a pale stalk, a brown seed
  const cream = lin(PALETTE.clothCream);
  const HAIR = [cream[0] * 0.4 + 0.55, cream[1] * 0.4 + 0.54, cream[2] * 0.4 + 0.5];
  const STALK = [0.62, 0.6, 0.5];
  const ACHENE = [0.3, 0.22, 0.13];

  // --- ambient slots: own period and phase each ---
  const rand = mulberry32(66173);
  const amb = Array.from({ length: AMBIENT }, (_, i) => {
    const period = 9 + rand() * 4.5;
    return { period, offset: rand() * period + i * 0.61, seed: 3100 + i * 7907, cycle: -1e9, start: 0, retry: -1, f: newFlight() };
  });
  let f1Rejects = 0;
  let camX = 0, camY = 0, camZ = 0, fwX = 0, fwZ = -1;
  let lastCX = Infinity, lastCY = Infinity, lastCZ = Infinity;
  const cand: number[] = [];
  let candReady = false;
  /** `salt` 0 = the cycle's own pick; k > 0 = the k-th retry of an empty slot (same cycle, its own rng). */
  const placeAmbient = (A: (typeof amb)[number], popped: (i: number, t: number) => boolean, salt: number, maxLife = Infinity) => {
    const F = A.f;
    const rng = mulberry32(A.seed + A.cycle * 104729 + salt * 7919);
    F.ok = false;
    if (!puffs.length) return;
    const release = salt ? WIND.time : A.cycle * A.period - A.offset;
    const P = { x: 0, y: 0, z: 0, over: 0 };
    // clocks 3-17 m in front of the camera (index order, so the pick repeats)
    if (!candReady) {
      cand.length = 0;
      puffs.forEach((p, i) => {
        const dx = p.x - camX, dz = p.z - camZ;
        const d = Math.hypot(dx, dz);
        if (d > 3 && d < 17 && (dx * fwX + dz * fwZ) / d > 0.35) cand.push(i);
      });
      candReady = true;
    }
    if (!cand.length) return;
    // up to 4 clocks from the cycle's own rng: a burst clock has no seed to give, and no flight ever crosses the
    // F1 hero (windmill, portal)
    for (let attempt = 0; attempt < 4 && !F.ok; attempt++) {
      const pi = cand[Math.floor(rng() * cand.length) % cand.length];
      const p = puffs[pi];
      const ang = rng() * Math.PI * 2;
      F.x0 = p.x + Math.cos(ang) * PUFF_R * 0.6;
      F.z0 = p.z + Math.sin(ang) * PUFF_R * 0.6;
      F.y0 = p.y + PUFF_R * 0.5;
      F.h0 = F.y0 - sampleMeadowHeight(F.x0, F.z0);
      F.wind = 0.45 + rng() * 0.35;
      F.k = 1.2;
      F.mA = 0.25 + rng() * 0.4;
      F.mW = 0.5 + rng() * 0.45;
      F.ph = rng() * Math.PI * 2;
      F.peak = 0.6 + rng() * 0.6;
      F.rise = 1.4 + rng() * 1.2;
      F.life = Math.min(A.period * (0.82 + rng() * 0.1), maxLife);
      F.spin = (rng() < 0.5 ? -1 : 1) * (0.3 + rng() * 0.5);
      F.size = 0.85 + rng() * 0.3;
      if (popped(pi, release)) continue;
      F.ok = true;
      for (let k = 0; k <= 20 && F.ok; k++) {
        ambientAt(F, (k / 20) * F.life, P, false);
        if (inF1Hero(P.x, P.y, P.z)) {
          F.ok = false;
          f1Rejects++;
        }
      }
    }
  };

  /** Ambient flight at age a. `live`: add the gust lift (a function of the scene clock, not of the cycle). */
  function ambientAt(F: Flight, a: number, P: { x: number; y: number; z: number; over: number }, live: boolean) {
    const dX = WIND.dirX, dZ = WIND.dirZ;
    const tau = 0.8;
    const along = F.wind * (a - tau * (1 - Math.exp(-a / tau)));
    const across = F.mA * (Math.sin(F.mW * a + F.ph) - Math.sin(F.ph)) * (1 - Math.exp(-a / 1.5));
    P.x = F.x0 + dX * along - dZ * across;
    P.z = F.z0 + dZ * along + dX * across;
    const u = a / F.life;
    let h = a < F.rise
      ? F.h0 + (F.peak - F.h0) * sstep(0, 1, a / F.rise)
      : F.peak + (0.1 - F.peak) * Math.pow(sstep(0, 1, (a - F.rise) / (F.life - F.rise)), 1.3);
    h += 0.05 * Math.sin(a * 1.7 + F.ph) * sstep(0, 1, a / F.rise);
    if (live) h += 0.25 * gustAt(P.x, P.z) * (1 - sstep(0.7, 1, u));
    P.over = h;
    P.y = sampleMeadowHeight(P.x, P.z) + h;
  }

  // --- bursts: a ring of records ---
  const bursts = Array.from({ length: BURSTS }, () => ({
    t0: -1e9, end: -1e9, puff: -1, seeds: Array.from({ length: BURST_SEEDS }, newFlight),
  }));

  function burstAt(F: Flight, a: number, P: { x: number; y: number; z: number; over: number }) {
    const dX = WIND.dirX * F.wind, dZ = WIND.dirZ * F.wind;
    const e = (1 - Math.exp(-F.k * a)) / F.k;
    let x = F.x0 + dX * a + (F.vx - dX) * e;
    let z = F.z0 + dZ * a + (F.vz - dZ) * e;
    // the slow meander across the wind, and (swipe) a turn round a small circle that winds down
    const m = F.mA * (Math.sin(F.mW * a + F.ph) - Math.sin(F.ph)) * (1 - Math.exp(-a / 1.5));
    x += -WIND.dirZ * m;
    z += WIND.dirX * m;
    if (F.sR > 0) {
      const ang = F.sA + F.sTurn * (1 - Math.exp(-0.9 * a));
      x += F.sR * (Math.cos(ang) - Math.cos(F.sA));
      z += F.sR * (Math.sin(ang) - Math.sin(F.sA));
    }
    let h = F.h0 + F.vy * e - F.sink * a + 0.04 * Math.sin(a * 1.9 + F.ph) * sstep(0, 1, a);
    // a soft ceiling under eye height, and the grass to land on
    if (h > BURST_TOP - 0.25) h = BURST_TOP - 0.25 * Math.exp(-(h - (BURST_TOP - 0.25)) / 0.25);
    h = Math.max(0.1, h);
    P.x = x;
    P.z = z;
    P.over = h;
    P.y = sampleMeadowHeight(x, z) + h;
  }

  let rX = 1, rY = 0, rZ = 0, uX = 0, uY = 1, uZ = 0;
  let pxPerM = 1;
  let lastT = -Infinity;
  const stats = { alive: 0, ambient: 0, burst: 0, maxOver: 0, nearest: Infinity };
  // the last drawn pose per seed (x, y, z, alpha, distance; alpha < 0 = hidden), read only by the check
  const last = new Float32Array(SEEDS * 5);
  for (let i = 0; i < SEEDS; i++) last[i * 5 + 3] = -1;
  // also on globalThis: a harness `import()` of this file can get a second module copy (Vite ?t= after a hot update)
  (globalThis as { __dandelionSeedCheck?: () => DandelionSeedCheck | null }).__dandelionSeedCheck = dandelionSeedCheck;
  checkFn = () => ({
    ...stats,
    f1Rejects,
    clocks: puffs.length,
    nearestClock: puffs.reduce((m, p) => Math.min(m, Math.hypot(p.x - camX, p.z - camZ)), Infinity),
    clockXZ: puffs.map((p) => [Math.round(p.x * 10) / 10, Math.round(p.z * 10) / 10]),
    seeds: Array.from({ length: SEEDS }, (_, i) => Array.from(last.subarray(i * 5, i * 5 + 5), (v) => Math.round(v * 100) / 100))
      .filter((r) => r[3] >= 0),
  });

  const P = { x: 0, y: 0, z: 0, over: 0 };
  // a hidden seed is written once, not every frame
  const shown = new Uint8Array(SEEDS).fill(1);
  const hideSeed = (s: number) => {
    last[s * 5 + 3] = -1;
    if (!shown[s]) return;
    shown[s] = 0;
    const b = s * VPS;
    for (let v = 0; v < VPS; v++) {
      pos[(b + v) * 3] = 0;
      pos[(b + v) * 3 + 1] = -500;
      pos[(b + v) * 3 + 2] = 0;
      col[(b + v) * 4 + 3] = 0;
    }
  };
  const put = (v: number, x: number, y: number, z: number, c: number[], a: number) => {
    pos[v * 3] = x;
    pos[v * 3 + 1] = y;
    pos[v * 3 + 2] = z;
    col[v * 4] = c[0];
    col[v * 4 + 1] = c[1];
    col[v * 4 + 2] = c[2];
    col[v * 4 + 3] = a;
  };

  /** Writes seed `s` at (x, y, z): size `S`, fade `alpha`, spin angle `spin`, tilt (tx, tz) of its axis. */
  const drawSeed = (s: number, x: number, y: number, z: number, S: number, alpha: number, spin: number, tx: number, tz: number) => {
    const b = s * VPS;
    let vx = camX - x, vy = camY - y, vz = camZ - z;
    const dist = Math.hypot(vx, vy, vz) || 1e-3;
    vx /= dist;
    vy /= dist;
    vz /= dist;
    // never in the lens, gone far off
    alpha *= sstep(0.45, 1.0, dist) * (1 - sstep(16, 24, dist));
    if (alpha < 0.004) {
      hideSeed(s);
      return;
    }
    shown[s] = 1;
    const px = dist / pxPerM; // metres per pixel here
    const minW = 0.6 * px;
    // the seed's axis n (up, tilted), and a basis round it
    let nx = tx, ny = 1, nz = tz;
    const nl = Math.hypot(nx, ny, nz);
    nx /= nl;
    ny /= nl;
    nz /= nl;
    let ax = 1 - nx * nx, ay = -nx * ny, az = -nx * nz;
    const al = Math.hypot(ax, ay, az) || 1;
    ax /= al;
    ay /= al;
    az /= al;
    const bx = ny * az - nz * ay, by = nz * ax - nx * az, bz = nx * ay - ny * ax;
    const R = PAPPUS_R * S;
    const cphi = Math.cos(0.5), sphi = Math.sin(0.5);
    // hairs: fine lines, faint at the stalk top, brightest two-thirds out, a soft fuzzy rim (the side hairs)
    const hb = 0.0005 * S, hm = 0.0011 * S, ht = 0.0026 * S;
    const wb = Math.max(hb, minW), wm = Math.max(hm, minW), wt = Math.max(ht, minW);
    const ab = alpha * 0.2 * (hb / wb), am = alpha * 0.9 * (hm / wm), at = alpha * 0.3 * (ht / wt);
    for (let k = 0; k < SPOKES; k++) {
      const th = spin + (k / SPOKES) * Math.PI * 2;
      const c = Math.cos(th) * cphi, sn = Math.sin(th) * cphi;
      const dx = ax * c + bx * sn + nx * sphi;
      const dy = ay * c + by * sn + ny * sphi;
      const dz = az * c + bz * sn + nz * sphi;
      // side = d x view (screen-facing width); end-on hairs fall back to the camera right
      let sx = dy * vz - dz * vy, sy = dz * vx - dx * vz, sz = dx * vy - dy * vx;
      const sl = Math.hypot(sx, sy, sz);
      if (sl < 1e-3) {
        sx = rX;
        sy = rY;
        sz = rZ;
      } else {
        sx /= sl;
        sy /= sl;
        sz /= sl;
      }
      const Rk = R * HAIR_LEN[k];
      const x0 = x + dx * R * 0.06, y0 = y + dy * R * 0.06, z0 = z + dz * R * 0.06;
      const xm = x + dx * Rk * 0.68, ym = y + dy * Rk * 0.68, zm = z + dz * Rk * 0.68;
      const x1 = x + dx * Rk, y1 = y + dy * Rk, z1 = z + dz * Rk;
      const v = b + k * 6;
      put(v, x0 - sx * wb, y0 - sy * wb, z0 - sz * wb, HAIR, ab);
      put(v + 1, x0 + sx * wb, y0 + sy * wb, z0 + sz * wb, HAIR, ab);
      put(v + 2, xm - sx * wm, ym - sy * wm, zm - sz * wm, HAIR, am);
      put(v + 3, xm + sx * wm, ym + sy * wm, zm + sz * wm, HAIR, am);
      put(v + 4, x1 - sx * wt, y1 - sy * wt, z1 - sz * wt, HAIR, at);
      put(v + 5, x1 + sx * wt, y1 + sy * wt, z1 + sz * wt, HAIR, at);
    }
    // soft core: the hairs' knot, and the whole seed once the hairs go sub-pixel
    const rc0 = 0.016 * S;
    const rc = Math.max(rc0, 1.3 * px);
    const ac = alpha * 0.8 * Math.min(1, (rc0 / rc) ** 2 * 1.6);
    const c0 = b + SPOKES * 6;
    put(c0, x + nx * R * 0.1, y + ny * R * 0.1, z + nz * R * 0.1, HAIR, ac);
    for (let k = 0; k < 6; k++) {
      const th = (k / 6) * Math.PI * 2;
      const cx = Math.cos(th) * rc, cy = Math.sin(th) * rc;
      put(c0 + 1 + k, x + nx * R * 0.1 + rX * cx + uX * cy, y + ny * R * 0.1 + rY * cx + uY * cy, z + nz * R * 0.1 + rZ * cx + uZ * cy, HAIR, 0);
    }
    // stalk and seed: down the axis
    const L = 0.035 * S;
    let qx = -ny * vz + nz * vy, qy = -nz * vx + nx * vz, qz = -nx * vy + ny * vx;
    const ql = Math.hypot(qx, qy, qz);
    if (ql < 1e-3) {
      qx = rX;
      qy = rY;
      qz = rZ;
    } else {
      qx /= ql;
      qy /= ql;
      qz /= ql;
    }
    const w0 = Math.max(0.001 * S, minW * 0.8), w1 = Math.max(0.0024 * S, minW * 0.8);
    const a0 = alpha * 0.5 * Math.min(1, (0.001 * S) / w0), a1 = alpha * 0.85 * Math.min(1, (0.0024 * S) / w1);
    const st = c0 + 7;
    const ex = x - nx * L, ey = y - ny * L, ez = z - nz * L;
    put(st, x - qx * w0, y - qy * w0, z - qz * w0, STALK, a0);
    put(st + 1, x + qx * w0, y + qy * w0, z + qz * w0, STALK, a0);
    put(st + 2, ex - qx * w1, ey - qy * w1, ez - qz * w1, ACHENE, a1);
    put(st + 3, ex + qx * w1, ey + qy * w1, ez + qz * w1, ACHENE, a1);
    stats.nearest = Math.min(stats.nearest, dist);
    last.set([x, y, z, alpha, dist], s * 5);
  };

  /** Meadow only: a seed fades out before it drifts off the cliff top. */
  const meadowK = (x: number, z: number) => 1 - sstep(0.01, 0.06, sampleCliffDrop(x, z));

  return {
    reset() {
      for (const B of bursts) {
        B.t0 = -1e9;
        B.end = -1e9;
        B.puff = -1;
      }
    },
    burst(i, t0, dirX, dirZ, swirl) {
      const p = puffs[i];
      if (!p) return;
      // a free record, else the one closest to its end (a second swipe must not cut the first one's seeds off)
      let B = bursts[0];
      for (const R of bursts) if (R.end < B.end) B = R;
      B.t0 = t0;
      B.puff = i;
      const rng = mulberry32(((i * 2654435761) ^ (Math.round(t0 * 60) * 40503)) >>> 0);
      const swipe = swirl !== 0;
      let end = t0;
      for (const F of B.seeds) {
        // on the clock (upper half), pushed along `dir` in a fan, up, then the wind takes over
        const az = rng() * Math.PI * 2, el = rng() * 1.2;
        F.x0 = p.x + Math.cos(az) * Math.cos(el) * PUFF_R;
        F.z0 = p.z + Math.sin(az) * Math.cos(el) * PUFF_R;
        F.y0 = p.y + Math.sin(el) * PUFF_R;
        F.h0 = F.y0 - sampleMeadowHeight(F.x0, F.z0);
        const fan = (rng() * 2 - 1) * (swipe ? 0.8 : 1.2);
        const c = Math.cos(fan), s = Math.sin(fan);
        const sp = swipe ? 1.4 + rng() * 1.0 : 0.8 + rng() * 0.8;
        // a little outward from the clock too, so the seeds open like a clock does
        F.vx = (dirX * c - dirZ * s) * sp + Math.cos(az) * 0.45;
        F.vz = (dirZ * c + dirX * s) * sp + Math.sin(az) * 0.45;
        F.vy = (swipe ? 1.1 : 0.9) + rng() * 0.5;
        F.k = 1.6 + rng() * 0.4;
        F.wind = 0.4 + rng() * 0.35;
        F.sink = 0.05 + rng() * 0.05;
        F.mA = 0.15 + rng() * 0.3;
        F.mW = 0.6 + rng() * 0.5;
        F.ph = rng() * Math.PI * 2;
        F.sR = swipe ? 0.2 + rng() * 0.3 : 0;
        F.sTurn = swipe ? swirl * (2.2 + rng() * 1.6) : 0;
        F.sA = rng() * Math.PI * 2;
        F.life = (swipe ? 7 : 6) + rng() * 2.5;
        F.spin = (rng() < 0.5 ? -1 : 1) * (0.6 + rng() * 0.8);
        F.size = 0.8 + rng() * 0.35;
        F.ok = true;
        end = Math.max(end, t0 + F.life);
      }
      B.end = end;
    },
    update(popped) {
      let cur: Container3D | null = mesh;
      while (cur) {
        if (!cur.visible) return;
        cur = cur.parent;
      }
      const view = mesh.view3d;
      const cam = view?.camera;
      if (!cam) return;
      const t = WIND.time;
      if (t < lastT - 1e-6) this.reset();
      camX = cam.position.x;
      camY = cam.position.y;
      camZ = cam.position.z;
      const q = cam.quaternion;
      {
        const fx = -2 * (q.x * q.z + q.w * q.y);
        const fz = -(1 - 2 * (q.x * q.x + q.y * q.y));
        const fl = Math.hypot(fx, fz) || 1;
        fwX = fx / fl;
        fwZ = fz / fl;
      }
      const jumped = Math.hypot(camX - lastCX, camY - lastCY, camZ - lastCZ) > 5 || t < lastT - 1e-6 || t - lastT > 0.25;
      lastCX = camX;
      lastCY = camY;
      lastCZ = camZ;
      lastT = t;
      candReady = false;
      rX = 1 - 2 * (q.y * q.y + q.z * q.z);
      rY = 2 * (q.x * q.y + q.w * q.z);
      rZ = 2 * (q.x * q.z - q.w * q.y);
      uX = 2 * (q.x * q.y - q.w * q.z);
      uY = 1 - 2 * (q.x * q.x + q.z * q.z);
      uZ = 2 * (q.y * q.z + q.w * q.x);
      const h = view.height > 0 ? view.height : 900;
      pxPerM = h / (2 * Math.tan(((cam.fov ?? 60) * Math.PI) / 360));
      stats.alive = 0;
      stats.ambient = 0;
      stats.burst = 0;
      stats.maxOver = 0;
      stats.nearest = Infinity;

      for (let i = 0; i < AMBIENT; i++) {
        if (i >= ambientCap) {
          hideSeed(i);
          continue;
        }
        const A = amb[i];
        const tt = t + A.offset;
        const cycle = Math.floor(tt / A.period);
        const cycStart = cycle * A.period - A.offset;
        if (cycle !== A.cycle || jumped) {
          A.cycle = cycle;
          A.retry = -1;
          A.start = cycStart;
          placeAmbient(A, popped, 0);
        } else if (!A.f.ok) {
          // an empty slot (no clock in front at the cut) tries again every 0.5 s with a fresh flight from age 0
          const k = Math.floor((t - cycStart) * 2);
          const left = cycStart + A.period - t;
          if (k !== A.retry && left > 4.5) {
            A.retry = k;
            placeAmbient(A, popped, k + 1, left - 0.3);
            if (A.f.ok) A.start = t;
          }
        }
        const a = t - A.start;
        const F = A.f;
        if (!F.ok || a >= F.life) {
          hideSeed(i);
          continue;
        }
        ambientAt(F, a, P, true);
        const u = a / F.life;
        const fade = sstep(0, 0.12, a) * (1 - sstep(0.82, 1, u)) * meadowK(P.x, P.z);
        const S = F.size * (0.55 + 0.45 * sstep(0, 0.5, a));
        drawSeed(i, P.x, P.y, P.z, S, fade, F.ph + F.spin * a, 0.2 * Math.sin(a * 1.3 + F.ph), 0.2 * Math.cos(a * 1.1 + F.ph * 2));
        if (fade > 0.05) {
          stats.alive++;
          stats.ambient++;
          stats.maxOver = Math.max(stats.maxOver, P.over);
        }
      }

      for (let j = 0; j < BURSTS; j++) {
        const B = bursts[j];
        for (let k = 0; k < BURST_SEEDS; k++) {
          const s = AMBIENT + j * BURST_SEEDS + k;
          const F = B.seeds[k];
          const a = t - B.t0;
          if (B.puff < 0 || a < 0 || a >= F.life) {
            hideSeed(s);
            continue;
          }
          burstAt(F, a, P);
          const u = a / F.life;
          const fade = sstep(0, 0.05, a) * (1 - sstep(0.78, 1, u)) * meadowK(P.x, P.z);
          const S = F.size * (0.7 + 0.3 * sstep(0, 0.4, a));
          // it tumbles out of the clock, then hangs under its parachute
          const tilt = 0.22 + 0.6 * Math.exp(-a / 1.1);
          drawSeed(s, P.x, P.y, P.z, S, fade, F.ph + F.spin * a, tilt * Math.sin(a * 2.3 + F.ph), tilt * Math.cos(a * 1.9 + F.ph));
          if (fade > 0.05) {
            stats.alive++;
            stats.burst++;
            stats.maxOver = Math.max(stats.maxOver, P.over);
          }
        }
      }
      geometry.attributes.aPosition.buffer.update();
      geometry.attributes.aColor.buffer.update();
    },
  };
}
