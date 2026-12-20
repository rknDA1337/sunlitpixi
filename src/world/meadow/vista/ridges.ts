import { Geometry3D } from '@pixi/3d';
import { PALETTE, SNOW, lin } from '../../../look/palette';
import { SLICE } from '../../../look/pbr/sliceFlag';

/**
 * Procedural craggy mountain ridge band for the meadow vista (owner: look-dev).
 * One merged heightfield strip on a polar grid around the meadow: ridged-noise crags, named peaks along the
 * arc (horns, massifs, shoulders) over a noisy base crest, snow that follows the crests (caps plus streaks
 * down the aretes, bare rock on steep faces), moss only on gentle low slopes. Vertex colour = albedo
 * (linear), rendered with makeToon('cliff', { vertexColors: true, fog: false }) + vistaHazeBit.
 * Several layers (foothills, main range, high far range) with their own haze give the aerial perspective.
 */
export interface RidgePeak {
  /** Azimuth (deg, same convention as the arc). */
  deg: number;
  /** Peak height (m, absolute y). */
  h: number;
  /** Half width along the arc (deg). */
  w: number;
  /** Summit shape: below ~1.3 a broad bell massif; 1.45+ a horn (use for one accent peak per range). Default 1. */
  sharp?: number;
}

export interface RidgeLayerOptions {
  /** Ring centre on XZ. */
  centerX: number;
  centerZ: number;
  /** Angular span in degrees (math convention on XZ: 180 = west, 270 = north, 360 = east). */
  fromDeg: number;
  toDeg: number;
  /** Crest radius (m) and its jitter. */
  radius: number;
  radiusJitter: number;
  /** Half width of the mountain band across the ring, front side toward the meadow (m). */
  depth: number;
  /** Back half width (m, default = depth). */
  depthBack?: number;
  /** Foot height (hidden under cloud sea / fog) and base crest heights between peaks (m). */
  baseY: number;
  peakMin: number;
  peakMax: number;
  /** Snow line (m) before noise; crests carry snow lower than faces. */
  snowLine: number;
  seed: number;
  segAngle: number;
  segDepth: number;
  /** Named peaks along the arc (optional). */
  peaks?: RidgePeak[];
  /** Moss amount on gentle low slopes, 0..1 (default 1). */
  moss?: number;
  /** Pull the rock toward cool stone, 0..1 (far ranges read bluer), default 0. */
  coolRock?: number;
  /** Scales every crest height above baseY (named peaks, base crest, notches), default 1. */
  heightScale?: number;
  /** How far snow runs down the crests below the snow line (m, default 12). */
  crestSnow?: number;
}

// --- deterministic value noise (integer hash) ---
function hash2(ix: number, iz: number, seed: number): number {
  let h = Math.imul(ix | 0, 374761393) ^ Math.imul(iz | 0, 668265263) ^ Math.imul(seed | 0, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function noise2(x: number, z: number, seed: number): number {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uz = fz * fz * (3 - 2 * fz);
  const a = hash2(ix, iz, seed);
  const b = hash2(ix + 1, iz, seed);
  const c = hash2(ix, iz + 1, seed);
  const d = hash2(ix + 1, iz + 1, seed);
  return a + (b - a) * ux + (c - a) * uz + (a - b - c + d) * ux * uz;
}

function fbm(x: number, z: number, seed: number, oct: number): number {
  let v = 0;
  let amp = 0.5;
  let norm = 0;
  for (let o = 0; o < oct; o++) {
    v += noise2(x, z, seed + o * 17) * amp;
    norm += amp;
    x = x * 2.03 + 3.1;
    z = z * 2.03 - 1.7;
    amp *= 0.5;
  }
  return v / norm;
}

/** Ridged multifractal: sharp crests (1) and soft valleys (0). */
function ridged(x: number, z: number, seed: number, oct: number): number {
  let v = 0;
  let amp = 0.55;
  let weight = 1;
  let norm = 0;
  for (let o = 0; o < oct; o++) {
    let n = 1 - Math.abs(noise2(x, z, seed + o * 31) * 2 - 1);
    n *= n;
    n *= weight;
    weight = Math.min(1, n * 1.6);
    v += n * amp;
    norm += amp;
    x = x * 2.1 + 5.3;
    z = z * 2.1 + 1.9;
    amp *= 0.5;
  }
  return v / norm;
}

const smooth = (a: number, b: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** Polynomial smooth max (blend width s): saddles instead of cusps where two flanks meet. */
const smax = (a: number, b: number, s: number): number => {
  const t = Math.min(1, Math.max(0, 0.5 + (0.5 * (b - a)) / s));
  return a + (b - a) * t + s * t * (1 - t);
};

/** Snow white with a cool cast (kept for older imports; the colour lives in palette.ts SNOW.lit). */
export const VISTA_SNOW = SNOW.lit;

/**
 * vista-11 (WP-1B.4, slice only; default ON, `?vista11=0` off): about 2x the tessellation along the
 * arc and across the band, ridged-multifractal erosion spurs and gullies that run downslope on every flank (the noise
 * is stretched along the fall line), and pale scree aprons at the foot of the gullies. Off: the shipped ridges.
 */
const V11 = typeof location !== 'undefined' && new URLSearchParams(location.search).get('vista11') !== '0' && SLICE.on;

export function buildRidgeGeometry(o: RidgeLayerOptions): Geometry3D {
  const na = V11 ? Math.round(o.segAngle * 2) : o.segAngle;
  const nd = V11 ? Math.round(o.segDepth * 2) : o.segDepth;
  const cols = na + 1;
  const rows = nd + 1;
  const count = cols * rows;
  const positions = new Float32Array(count * 3);
  const normals = new Float32Array(count * 3);
  const uvs = new Float32Array(count * 2);
  const colors = new Float32Array(count * 4);
  const heights = new Float32Array(count);
  const crestK = new Float32Array(count);
  const screeK = new Float32Array(count);
  const colPeak = new Float32Array(cols);

  const a0 = (o.fromDeg * Math.PI) / 180;
  const a1 = (o.toDeg * Math.PI) / 180;
  const span = a1 - a0;

  for (let i = 0; i < cols; i++) {
    const t = i / na;
    const a = a0 + span * t;
    const deg = o.fromDeg + (o.toDeg - o.fromDeg) * t;
    // crest line along the ring (1D noise over the arc length)
    const arc = a * o.radius;
    const crestR = o.radius + (fbm(arc * 0.008, 0.5, o.seed + 3, 3) - 0.5) * 2 * o.radiusJitter;
    const massif = Math.pow(fbm(arc * 0.006, 7.3, o.seed + 9, 3), 1.5);
    let peak = o.peakMin + (o.peakMax - o.peakMin) * smooth(0.12, 0.62, massif);
    // named peaks: broad massifs with a rounded (bell) summit, each with two wide, low shoulders; a soft max
    // joins them in saddles (no cusps, no needles). Only sharp >= ~1.35 adds a horn: one accent per range.
    for (const p of o.peaks ?? []) {
      const hornAmt = smooth(1.3, 1.45, p.sharp ?? 1);
      const rise = p.h - o.baseY;
      const parts: [number, number, number][] = [
        [p.deg, p.h, p.w],
        [p.deg - p.w * 0.62, o.baseY + rise * 0.6, p.w * 0.62],
        [p.deg + p.w * 0.66, o.baseY + rise * 0.52, p.w * 0.58],
      ];
      for (const [pd, ph, pw] of parts) {
        const k = Math.max(0, 1 - Math.abs(deg - pd) / pw);
        if (k <= 0) continue;
        const bell = Math.pow(smooth(0, 1, k), 0.75);
        const horn = Math.pow(k, 1.5) * (0.6 + 0.4 * k);
        const bump = o.baseY + (ph - o.baseY) * (bell + (horn - bell) * hornAmt);
        peak = smax(peak, bump, Math.max(2, rise * 0.1));
      }
    }
    // notched crest: ridged noise along the arc breaks the straight flanks into steps and gendarmes
    const notch = ridged(arc * 0.03, 3.7, o.seed + 13, 3);
    peak = o.baseY + (peak - o.baseY) * (0.8 + 0.2 * notch) + (fbm(arc * 0.11, 9.1, o.seed + 5, 2) - 0.5) * 3;
    peak = o.baseY + (peak - o.baseY) * (o.heightScale ?? 1);
    colPeak[i] = peak;
    const endTaper = smooth(0, 0.07, t) * smooth(1, 0.93, t);
    for (let j = 0; j < rows; j++) {
      const u = (j / nd) * 2 - 1; // -1 front foot .. +1 back foot
      const r = crestR + u * (u < 0 ? o.depth : (o.depthBack ?? o.depth));
      const x = o.centerX + Math.cos(a) * r;
      const z = o.centerZ + Math.sin(a) * r;
      // asymmetric cross-section: steeper back, broad front buttresses
      const prof = Math.pow(Math.max(0, 1 - Math.pow(Math.abs(u - 0.08), 1.6)), 1.15);
      const crag = ridged(x * 0.022, z * 0.022, o.seed, 5);
      const fine = fbm(x * 0.09, z * 0.09, o.seed + 41, 2);
      // ridged-noise carving everywhere, crests included: sub-summits, gendarmes and gullies on every massif
      const carve = 0.6 + 0.4 * crag;
      let h = o.baseY + (peak - o.baseY) * prof * endTaper * carve + (fine - 0.5) * 3.5 * prof;
      const k = i * rows + j;
      if (V11) {
        // erosion (vista-11): spurs and gullies along the fall line on the flanks (0 on the crest and at the foot)
        const rise = (peak - o.baseY) * endTaper;
        const across = u * (u < 0 ? o.depth : (o.depthBack ?? o.depth));
        const fl = Math.min(1, prof * (1 - prof) * 4.5);
        const warp = (fbm(arc * 0.015, across * 0.02, o.seed + 61, 2) - 0.5) * 18;
        const spur = ridged((arc + warp) * 0.055, across * 0.012, o.seed + 57, 4);
        const gully = 1 - ridged((arc + warp * 0.7) * 0.11 + 7.3, across * 0.02, o.seed + 83, 3);
        h += rise * fl * (0.22 * (spur - 0.45) - 0.11 * gully * gully);
        // scree aprons: concave debris ramps at the foot of the front flank
        const apron = o.baseY + rise * (0.14 + 0.1 * fbm(arc * 0.03, 2.3, o.seed + 71, 2)) * Math.pow(smooth(-1.05, -0.3, u), 1.7);
        if (apron > h - 2.5) {
          screeK[k] = smooth(-2.5, 1.5, apron - h);
          h = smax(h, apron, 2.5);
        }
      }
      positions[k * 3] = x;
      positions[k * 3 + 1] = h;
      positions[k * 3 + 2] = z;
      heights[k] = h;
      // crest-ness: on the main crest and on the ridged-noise aretes
      crestK[k] = Math.max(smooth(0.86, 0.98, prof), smooth(0.62, 0.9, crag) * smooth(0.45, 0.75, prof));
      uvs[k * 2] = t * 24;
      uvs[k * 2 + 1] = j / nd;
    }
  }

  // normals from the grid (A = along the arc, B = outward; A x B points up)
  const P = (i: number, j: number, c: number): number => positions[(Math.min(na, Math.max(0, i)) * rows + Math.min(nd, Math.max(0, j))) * 3 + c];
  for (let i = 0; i < cols; i++) {
    for (let j = 0; j < rows; j++) {
      const ax = P(i + 1, j, 0) - P(i - 1, j, 0);
      const ay = P(i + 1, j, 1) - P(i - 1, j, 1);
      const az = P(i + 1, j, 2) - P(i - 1, j, 2);
      const bx = P(i, j + 1, 0) - P(i, j - 1, 0);
      const by = P(i, j + 1, 1) - P(i, j - 1, 1);
      const bz = P(i, j + 1, 2) - P(i, j - 1, 2);
      let nx = ay * bz - az * by;
      let ny = az * bx - ax * bz;
      let nz = ax * by - ay * bx;
      const l = Math.hypot(nx, ny, nz) || 1;
      nx /= l;
      ny /= l;
      nz /= l;
      if (ny < 0) {
        nx = -nx;
        ny = -ny;
        nz = -nz;
      }
      const k = i * rows + j;
      normals[k * 3] = nx;
      normals[k * 3 + 1] = ny;
      normals[k * 3 + 2] = nz;
    }
  }

  // vertex colours (linear albedo): cool/warm rock by noise, moss on gentle low slopes, snow along the crests
  const rockCool = lin(PALETTE.stoneCool);
  const rockWarm = lin(PALETTE.cliffRock);
  const rockLight = lin(PALETTE.stoneMid);
  const rockDark = lin(SNOW.rockDark);
  const moss = lin(PALETTE.mossStone);
  const mossDeep = lin(PALETTE.leafDeep);
  const snow = lin(SNOW.lit);
  const snowShade = lin(SNOW.shade);
  const mossAmt = o.moss ?? 1;
  const cool = o.coolRock ?? 0;
  const crestRun = o.crestSnow ?? 12;
  for (let k = 0; k < count; k++) {
    const x = positions[k * 3];
    const z = positions[k * 3 + 2];
    const h = heights[k];
    const ny = normals[k * 3 + 1];
    const ck = crestK[k];
    const n1 = fbm(x * 0.05, z * 0.05, o.seed + 77, 2);
    const n2 = noise2(x * 0.21, z * 0.21, o.seed + 91);
    let c = [0, 0, 0];
    const rk = smooth(0.35, 0.65, n1) * (1 - cool);
    for (let q = 0; q < 3; q++) c[q] = rockCool[q] + (rockWarm[q] - rockCool[q]) * rk;
    // dark bare rock on steep high faces (snow and strata read against it through the haze)
    const darkK = smooth(0.72, 0.45, ny) * smooth(o.snowLine * 0.3, o.snowLine * 0.7, h) * 0.85;
    for (let q = 0; q < 3; q++) c[q] += (rockDark[q] - c[q]) * darkK;
    // sun-bleached strata on upward faces
    const strata = smooth(0.55, 0.8, ny) * smooth(0.45, 0.7, n2) * 0.5;
    for (let q = 0; q < 3; q++) c[q] += (rockLight[q] - c[q]) * strata;
    // (vista-11) pale scree on the aprons
    if (screeK[k] > 0) {
      const sk = screeK[k] * 0.75;
      for (let q = 0; q < 3; q++) c[q] += (rockLight[q] + (rockCool[q] - rockLight[q]) * n2 * 0.5 - c[q]) * sk;
    }
    // moss / alpine meadow on gentle low slopes
    const mossK = smooth(0.72, 0.86, ny) * (1 - smooth(o.snowLine * 0.35, o.snowLine * 0.6, h)) * mossAmt;
    const mossCol = [0, 1, 2].map((q) => mossDeep[q] + (moss[q] - mossDeep[q]) * n2);
    for (let q = 0; q < 3; q++) c[q] += (mossCol[q] - c[q]) * mossK;
    // snow: noisy line, lower along the crests (streaks down the aretes); faces hold snow only where they are
    // gentle enough, crests hold it on steeper ground; crisp painted edge
    const line = o.snowLine + (n1 - 0.5) * 16 + (n2 - 0.5) * 5 - crestRun * ck;
    const hold = smooth(0.3 - 0.12 * ck, 0.48 - 0.14 * ck, ny);
    const snowK = smooth(line - 1.5, line + 1.5, h) * hold;
    const snowCol = [0, 1, 2].map((q) => snowShade[q] + (snow[q] - snowShade[q]) * smooth(0.6, 0.9, ny));
    for (let q = 0; q < 3; q++) c[q] += (snowCol[q] - c[q]) * snowK;
    c = c.map((v) => Math.min(0.95, Math.max(0, v)));
    colors[k * 4] = c[0];
    colors[k * 4 + 1] = c[1];
    colors[k * 4 + 2] = c[2];
    colors[k * 4 + 3] = 1;
  }

  // indices: (a, a + rows, a + 1) keeps A x B = up, the terrain's winding
  const indices = new Uint32Array(na * nd * 6);
  let w = 0;
  for (let i = 0; i < na; i++) {
    for (let j = 0; j < nd; j++) {
      const a = i * rows + j;
      const b = a + rows;
      indices[w++] = a;
      indices[w++] = b;
      indices[w++] = a + 1;
      indices[w++] = a + 1;
      indices[w++] = b;
      indices[w++] = b + 1;
    }
  }

  return new Geometry3D({ positions, normals, uvs, colors, indices });
}
