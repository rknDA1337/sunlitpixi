import { Geometry3D } from '@pixi/3d';
import { MeshBuilder, hexToLinear, icosphere, makeRng, mixRGBA, type RGBA } from '../../../geometry/kit/index.ts';

/**
 * Leaf-card canopy generator for every tree (owner: nature). Pure geometry, tree-local space (trunk base at the
 * origin). Read by forest.ts; shaded by forestLeafBit.ts (contract in that file's header).
 *
 * A canopy is a set of ellipsoid "blobs" (painted cloud masses at the bough tips). Cards sit in each blob's outer
 * shell; their four corners share one RADIATING normal (blob-surface direction blended with the canopy-centre
 * direction), so the cel bands wrap each mass like a painted cloud instead of lighting thousands of flat cards.
 *
 * Value structure (no light baked in, only albedo):
 *  - each mass shades from a cool deep underside to a warm sunny top (blob-local facing), the crown gets lighter
 *    toward the top; sunny tops lean to leafLight/leafWarm at a capped value (so the soft cap never bleaches them);
 *  - SEAMS: cards in the valley where two masses meet, facing the neighbour, go dark (mass separation at 25-40 m);
 *  - deeper in the shell = darker; a few sprigs poke out of the shell (less uniform lumps);
 *  - back-lit flecks: a fraction of the underside cards are flagged (aColor1.x) and painted warm; the bit turns
 *    them toward the sun so they read as light through the leaves.
 * The opaque core (one flattened ellipsoid per mass, dark leafDeep) plugs sky holes and is the only shadow caster.
 *
 * Every tree is written into SHARED world-space arrays (CanopyArrays): one geometry for all cards, one for all cores,
 * so the whole forest costs one card draw and one core draw (+ its shadow draw). Per-tree yaw/lean/scale go into the
 * positions and normals, the per-tree tint into the vertex colour, and (kind, bend, phase, cardSize) into colors1.
 */

/** Where one tree stands: world base, rotation quaternion, uniform scale, albedo tint, sway phase, card size (m). */
export interface TreePlace {
  t: readonly [number, number, number];
  q: readonly [number, number, number, number];
  s: number;
  tint: readonly [number, number, number];
  phase: number;
  cardSize: number;
}

const rot = { x: 0, y: 0, z: 0 };
/** Rotates (x, y, z) by unit quaternion q into `rot`. */
function qrot(q: readonly number[], x: number, y: number, z: number): typeof rot {
  const qx = q[0], qy = q[1], qz = q[2], qw = q[3];
  const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
  rot.x = x + qw * tx + (qy * tz - qz * ty);
  rot.y = y + qw * ty + (qz * tx - qx * tz);
  rot.z = z + qw * tz + (qx * ty - qy * tx);
  return rot;
}

export interface CanopyBlob {
  /** Centre (x, y, z), tree-local metres. */
  c: readonly number[];
  /** Radii (x, y, z). */
  r: readonly number[];
}

export interface CanopyLook {
  deep: number;
  mid: number;
  light: number;
  warm: number;
  /** -1..1: shifts the canopy toward cool deep (-) or toward sunny light/warm (+). */
  warmth: number;
  /** Value of the sunniest tops (1 = palette value). Keep < 1 so the lit band stays green, not pale. */
  topValue: number;
}

export interface CanopyOptions {
  seed: number;
  /** Atlas cells to pick from: [u0, vTop, u1, vBottom] each. */
  cells: readonly (readonly number[])[];
  look: CanopyLook;
  /** Cards per square metre of blob surface. */
  density?: number;
  /** Shell depth: cards sit between inner*R and 1.0*R (biased outward). */
  inner?: number;
  /** 0 = pure blob-radial normals, 1 = pure canopy-radial. */
  centerBlend?: number;
  /** Underside flattening (scale of the lower half's y radius). */
  flatten?: number;
  /** Fraction of underside cards that are back-lit flecks. */
  backlit?: number;
  /** Fraction of cards pushed out of the shell (silhouette breakup). */
  sprigs?: number;
  /** Seam darkening strength (0..1). */
  seam?: number;
}

export interface CanopyStats {
  cards: number;
  minY: number;
  maxY: number;
  center: [number, number, number];
}

const tmp = { x: 0, y: 0, z: 0 };
function norm(x: number, y: number, z: number): { x: number; y: number; z: number } {
  const l = Math.hypot(x, y, z) || 1;
  tmp.x = x / l;
  tmp.y = y / l;
  tmp.z = z / l;
  return tmp;
}
const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

function ellipsoidArea(r: readonly number[]): number {
  const p = 1.6;
  const [a, b, c] = r;
  return 4 * Math.PI * (((a * b) ** p + (a * c) ** p + (b * c) ** p) / 3) ** (1 / p);
}

/** Normalised distance of point p from blob b (1 = on the surface). */
function blobDist(b: CanopyBlob, x: number, y: number, z: number, flatten: number): number {
  const dy = y - b.c[1];
  const ry = dy < 0 ? b.r[1] * flatten : b.r[1];
  return Math.hypot((x - b.c[0]) / b.r[0], dy / ry, (z - b.c[2]) / b.r[2]);
}

/** Growable arrays for one merged world-space geometry (positions, normals, uvs, colors, colors1, indices). */
export class CanopyArrays {
  lo = [Infinity, Infinity, Infinity];
  hi = [-Infinity, -Infinity, -Infinity];
  pos: number[] = [];
  nrm: number[] = [];
  uv: number[] = [];
  col: number[] = [];
  col1: number[] = [];
  idx: number[] = [];
  get count(): number {
    return this.pos.length / 3;
  }
  vertex(x: number, y: number, z: number, nx: number, ny: number, nz: number, u: number, v: number, c: RGBA, d: readonly number[]): number {
    const i = this.count;
    this.pos.push(x, y, z);
    if (x < this.lo[0]) this.lo[0] = x;
    if (y < this.lo[1]) this.lo[1] = y;
    if (z < this.lo[2]) this.lo[2] = z;
    if (x > this.hi[0]) this.hi[0] = x;
    if (y > this.hi[1]) this.hi[1] = y;
    if (z > this.hi[2]) this.hi[2] = z;
    this.nrm.push(nx, ny, nz);
    this.uv.push(u, v);
    this.col.push(c[0], c[1], c[2], 1);
    this.col1.push(d[0], d[1], d[2], d[3]);
    return i;
  }
  /** Two unindexed vertices that widen the bounds (billboards and wind reach past the card centres). */
  pad(m: number): void {
    const z = [0, 0, 0, 0];
    const c: RGBA = [0, 0, 0, 1];
    const lo = [...this.lo];
    const hi = [...this.hi];
    this.vertex(lo[0] - m, lo[1] - m, lo[2] - m, 0, 1, 0, 0, 0, c, z);
    this.vertex(hi[0] + m, hi[1] + m, hi[2] + m, 0, 1, 0, 0, 0, c, z);
  }
  /** Adds a vertex given in tree-local space: placed by `p` (rotation, scale, translation), normal rotated. */
  placed(p: TreePlace, x: number, y: number, z: number, nx: number, ny: number, nz: number, u: number, v: number, c: RGBA, d: readonly number[]): number {
    const n = qrot(p.q, nx, ny, nz);
    const nwx = n.x, nwy = n.y, nwz = n.z;
    const w = qrot(p.q, x * p.s, y * p.s, z * p.s);
    return this.vertex(w.x + p.t[0], w.y + p.t[1], w.z + p.t[2], nwx, nwy, nwz, u, v, c, d);
  }
  toGeometry(): Geometry3D {
    const n = this.count;
    return new Geometry3D({
      positions: new Float32Array(this.pos),
      normals: new Float32Array(this.nrm),
      uvs: new Float32Array(this.uv),
      colors: new Float32Array(this.col),
      colors1: new Float32Array(this.col1),
      indices: n > 65535 ? new Uint32Array(this.idx) : new Uint16Array(this.idx),
    });
  }
}

/** Canopy extents in tree-local space (before placement). */
export function canopyStats(blobs: readonly CanopyBlob[], flatten: number): CanopyStats {
  let minY = Infinity, maxY = -Infinity, cx = 0, cy = 0, cz = 0, wsum = 0;
  for (const b of blobs) {
    minY = Math.min(minY, b.c[1] - b.r[1] * flatten);
    maxY = Math.max(maxY, b.c[1] + b.r[1]);
    const w = b.r[0] * b.r[1] * b.r[2];
    cx += b.c[0] * w;
    cy += b.c[1] * w;
    cz += b.c[2] * w;
    wsum += w;
  }
  return { cards: 0, minY, maxY, center: [cx / wsum, cy / wsum, cz / wsum] };
}

/** Wind bend of a tree-local point: 0 at the trunk base .. 1 at the crown top (after placement). */
function bendOf(out: CanopyArrays, p: TreePlace, maxY: number): number {
  const wy = out.pos[out.pos.length - 2];
  return clamp01((wy - p.t[1]) / Math.max(maxY * p.s, 1)) * 1.0;
}

/** Writes the leaf cards of one tree into the shared card arrays; returns the canopy stats (cards counted). */
export function addCanopyCards(out: CanopyArrays, blobs: readonly CanopyBlob[], o: CanopyOptions, place: TreePlace): CanopyStats {
  const rng = makeRng(o.seed);
  const density = o.density ?? 7;
  const inner = o.inner ?? 0.72;
  const cb = o.centerBlend ?? 0.3;
  const flatten = o.flatten ?? 0.7;
  const backlit = o.backlit ?? 0.14;
  const sprigs = o.sprigs ?? 0.06;
  const seamK = o.seam ?? 0.5;
  const L = o.look;

  const st = canopyStats(blobs, flatten);
  const { minY, maxY } = st;
  const [cx, cy, cz] = st.center;

  const deep = hexToLinear(L.deep);
  const mid = hexToLinear(L.mid);
  const light = hexToLinear(L.light);
  const warm = hexToLinear(L.warm);
  // cool, slightly blue-shifted underside (stays inside the leaf family)
  const cool: RGBA = [deep[0] * 0.8, deep[1] * 0.93, deep[2] * 1.25, 1];
  const fleck = mixRGBA(light, warm, 0.45);

  const tint = place.tint;
  let cards = 0;
  for (let bi = 0; bi < blobs.length; bi++) {
    const b = blobs[bi];
    const n = Math.round(ellipsoidArea(b.r) * density);
    const blobWarm = rng.range(-0.14, 0.16) + L.warmth * 0.2; // some masses sunnier, some cooler
    const blobVal = 1 + rng.spread(0.1); // neighbouring masses step in value: they separate at 25-40 m
    for (let k = 0; k < n; k++) {
      // uniform direction on the sphere
      const uy = rng.range(-1, 1);
      const ua = rng.range(0, Math.PI * 2);
      const ur = Math.sqrt(1 - uy * uy);
      const ux = Math.cos(ua) * ur;
      const uz = Math.sin(ua) * ur;
      const sprig = rng() < sprigs;
      const depth = sprig ? 1.0 + rng.range(0.03, 0.14) : inner + (1 - inner) * Math.sqrt(rng());
      const ry = uy < 0 ? b.r[1] * flatten : b.r[1];
      const px = b.c[0] + ux * b.r[0] * depth;
      const py = b.c[1] + uy * ry * depth;
      const pz = b.c[2] + uz * b.r[2] * depth;
      // skip cards buried inside a neighbouring mass (never seen, pure overdraw); find the nearest neighbour
      let buried = false;
      let dmin = Infinity;
      let nj = -1;
      for (let bj = 0; bj < blobs.length; bj++) {
        if (bj === bi) continue;
        const d = blobDist(blobs[bj], px, py, pz, flatten);
        if (d < 0.8) {
          buried = true;
          break;
        }
        if (d < dmin) {
          dmin = d;
          nj = bj;
        }
      }
      if (buried) continue;

      // surface normal of the ellipsoid at u (gradient), blended with the canopy-centre direction
      const sn = norm(ux / b.r[0], uy / ry, uz / b.r[2]);
      const snx = sn.x, sny = sn.y, snz = sn.z;
      const cn = norm(px - cx, (py - cy) * 1.25, pz - cz);
      const nn = norm(snx * (1 - cb) + cn.x * cb, sny * (1 - cb) + cn.y * cb + 0.04, snz * (1 - cb) + cn.z * cb);
      const nx = nn.x, ny = nn.y, nz = nn.z;

      // seam: card near a neighbouring mass AND facing it = in the valley between two lumps
      let seam = 0;
      if (nj >= 0) {
        const o2 = blobs[nj];
        const tn = norm(o2.c[0] - px, o2.c[1] - py, o2.c[2] - pz);
        const facing = clamp01((snx * tn.x + sny * tn.y + snz * tn.z) * 1.6 + 0.2);
        seam = clamp01((1.9 - dmin) / 0.8) * facing;
      }

      // colour ramp: cool underside -> deep -> mid -> light -> warm on the sunniest tops
      const h = clamp01((py - minY) / (maxY - minY));
      const up = sny * 0.72 + ny * 0.28; // blob-local facing dominates: every lump reads as its own mass
      let c = mixRGBA(cool, deep, clamp01((up + 0.75) / 0.6));
      c = mixRGBA(c, mid, clamp01((up + 0.1) * 1.25 + (h - 0.45) * 0.6 + blobWarm * 0.5));
      const sunny = clamp01((up - 0.28) * 1.45 + (h - 0.5) * 0.7 + blobWarm);
      // sunny tops: a little leafLight, then an olive-warm leafWarm mix (warm, never acid lime)
      c = mixRGBA(c, light, sunny * 0.42);
      c = mixRGBA(c, warm, clamp01(sunny - 0.4) * 0.7 * (1.0 + blobWarm));
      // value: deeper in the shell and in seams = darker; sunny tops capped at topValue
      const dk = sprig ? 0.92 : 0.64 + 0.3 * ((depth - inner) / (1 - inner));
      const top = 1 - (1 - L.topValue) * sunny;
      const sv = 1 - seamK * seam * (0.75 + 0.25 * (1 - sunny));
      const jv = (1 + rng.spread(0.07)) * blobVal;
      const jw = rng.spread(0.05); // tiny warm/cool shift
      const v = dk * top * sv * jv;
      let col: RGBA = [c[0] * v * (1 + jw) * tint[0], c[1] * v * tint[1], c[2] * v * (1 - jw) * tint[2], 1];

      // back-lit flecks on the underside (the bit bends their normal toward the sun)
      let flag = 0;
      if (uy < -0.45 && !sprig && rng() < backlit) {
        flag = 1;
        col = [fleck[0] * 0.72 * tint[0], fleck[1] * 0.72 * tint[1], fleck[2] * 0.72 * tint[2], 1];
      }

      const cell = o.cells[(rng() * o.cells.length) | 0];
      const [u0, vt, u1, vb] = cell;
      const d = [flag, 0, place.phase, place.cardSize];
      const i0 = out.placed(place, px, py, pz, nx, ny, nz, u0, vb, col, d);
      const bend = bendOf(out, place, maxY);
      out.col1[i0 * 4 + 1] = bend;
      const i1 = out.vertex(out.pos[i0 * 3], out.pos[i0 * 3 + 1], out.pos[i0 * 3 + 2], out.nrm[i0 * 3], out.nrm[i0 * 3 + 1], out.nrm[i0 * 3 + 2], u1, vb, col, out.col1.slice(i0 * 4, i0 * 4 + 4));
      const i2 = out.vertex(out.pos[i0 * 3], out.pos[i0 * 3 + 1], out.pos[i0 * 3 + 2], out.nrm[i0 * 3], out.nrm[i0 * 3 + 1], out.nrm[i0 * 3 + 2], u1, vt, col, out.col1.slice(i0 * 4, i0 * 4 + 4));
      const i3 = out.vertex(out.pos[i0 * 3], out.pos[i0 * 3 + 1], out.pos[i0 * 3 + 2], out.nrm[i0 * 3], out.nrm[i0 * 3 + 1], out.nrm[i0 * 3 + 2], u0, vt, col, out.col1.slice(i0 * 4, i0 * 4 + 4));
      out.idx.push(i0, i1, i2, i0, i2, i3);
      cards++;
    }
  }
  return { ...st, cards };
}

/**
 * Opaque inner core: one low-poly ellipsoid per blob at `scale` x the shell, dark leafDeep. It plugs sky holes
 * between cards and is the canopy's only shadow caster (thousands of cards never enter the shadow pass).
 * `solidUv` must point at an opaque texel of the leaf atlas (a cell centre).
 */
export function addCanopyCore(
  out: CanopyArrays,
  blobs: readonly CanopyBlob[],
  deepHex: number,
  solidUv: readonly [number, number],
  place: TreePlace,
  maxY: number,
  scale = 0.68,
  flatten = 0.7,
): void {
  const deep = hexToLinear(deepHex);
  const t = place.tint;
  const col: RGBA = [deep[0] * 0.74 * t[0], deep[1] * 0.8 * t[1], deep[2] * 0.92 * t[2], 1];
  const ball: MeshBuilder = icosphere(1, 2);
  const vc = ball.vertexCount;
  for (const b of blobs) {
    const base = out.count;
    for (let i = 0; i < vc; i++) {
      const x = ball.positions[i * 3], y = ball.positions[i * 3 + 1], z = ball.positions[i * 3 + 2];
      const ys = y < 0 ? flatten : 1;
      const n = norm(x / b.r[0], y / (b.r[1] * ys), z / b.r[2]);
      const k = out.placed(place, b.c[0] + x * b.r[0] * scale, b.c[1] + y * b.r[1] * scale * ys, b.c[2] + z * b.r[2] * scale, n.x, n.y, n.z, solidUv[0], solidUv[1], col, [2, 0, place.phase, 0]);
      out.col1[k * 4 + 1] = bendOf(out, place, maxY);
    }
    const ic = ball.indexCount;
    for (let i = 0; i < ic; i++) out.idx.push(base + ball.indices[i]);
  }
}
