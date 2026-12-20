import { MeshBuilder, hexToLinear, makeRng, type RGBA } from '../../../geometry/kit/index.ts';
import { PALETTE } from '../../../look/palette';
import { GREEN } from './meadowPatches';
import { addBlade, bladePoint, ramp, type BladeSpec } from './groundCoverGeometry';

/**
 * Meadow species of wave 2 M4 (owner: meadow): broadleaf fern, fly-agaric toadstool clusters, bluebells and
 * Queen Anne's lace. Same contract as groundCoverGeometry (meadowGrassBit): uv.y = bend weight (0 root .. 1 tip),
 * LINEAR vertex colours, normals that light each plant as one soft volume.
 */

type C = RGBA;
type V3 = [number, number, number];
const lin = (hex: number): C => hexToLinear(hex);
const mixC = (a: readonly number[], b: readonly number[], t: number): C => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
  1,
];
const scaleC = (a: readonly number[], s: number): C => [a[0] * s, a[1] * s, a[2] * s, 1];
const norm = (v: V3): V3 => {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
};
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const add = (a: V3, b: V3, s = 1): V3 => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];
/** Two unit vectors perpendicular to `axis` (and to each other). */
function basis(axis: V3): [V3, V3] {
  const ref: V3 = Math.abs(axis[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0];
  const t1 = norm(cross(axis, ref));
  return [t1, cross(axis, t1)];
}

const CREAM = lin(PALETTE.clothCream);
const BONE = lin(PALETTE.bone);
const INK = lin(PALETTE.inkEspresso);
const RED = lin(PALETTE.clothRed);
const ROOF_RED = lin(PALETTE.roofRed);
const EMBER = lin(PALETTE.emberOrange);
const BLUE = lin(PALETTE.clothBlue);
const MAGENTA = lin(PALETTE.crystalMagenta);

// ------------------------------------------------------------------------------------------------
// Broadleaf fern: 5-7 arching fronds, slim comb leaflets, dark crown -> fresh yellow-green tips
// ------------------------------------------------------------------------------------------------
export function buildFern(seed: number): MeshBuilder {
  const r = makeRng(seed);
  const b = new MeshBuilder();
  const fronds = r.int(5, 7);
  const crown = mixC(GREEN.leafDeep, [0.01, 0.03, 0.015], 0.4);
  const body = mixC(GREEN.leafDeep, GREEN.mid, 0.5);
  const tipC = mixC(GREEN.light, GREEN.warm, 0.45);
  const SEG = 9;
  for (let f = 0; f < fronds; f++) {
    const a = (f / fronds) * Math.PI * 2 + r.spread(0.35);
    const ca = Math.cos(a), sa = Math.sin(a);
    const len = r.range(0.5, 0.78);
    const th0 = r.range(1.1, 1.38);
    const th1 = r.range(-0.55, -0.25);
    const side: V3 = [-sa, 0, ca];
    const nrm = norm([ca * 0.45, 1, sa * 0.45]);
    const tone = r.range(0.88, 1.1);
    // rachis centre line: elevation falls from th0 to th1 (rises steeply, arches over, tip droops)
    const P: V3[] = [[ca * 0.02, 0, sa * 0.02]];
    const D: V3[] = [];
    for (let i = 0; i < SEG; i++) {
      const t = (i + 0.5) / SEG;
      const th = th0 + (th1 - th0) * Math.pow(t, 1.7);
      const d: V3 = [Math.cos(th) * ca, Math.sin(th), Math.cos(th) * sa];
      D.push(d);
      P.push(add(P[i], d, len / SEG));
    }
    D.push(D[SEG - 1]);
    // rachis strip
    const rows: number[] = [];
    for (let i = 0; i <= SEG; i++) {
      const t = i / SEG;
      const w = 0.009 * (1 - 0.7 * t);
      const c = scaleC(mixC(crown, body, Math.min(1, t * 2.5)), tone * 0.85);
      rows.push(b.addVertex(P[i][0] - side[0] * w, P[i][1], P[i][2] - side[2] * w, nrm[0], nrm[1], nrm[2], 0, t, c));
      b.addVertex(P[i][0] + side[0] * w, P[i][1], P[i][2] + side[2] * w, nrm[0], nrm[1], nrm[2], 1, t, c);
    }
    for (let i = 0; i < SEG; i++) b.quad(rows[i], rows[i] + 1, rows[i + 1] + 1, rows[i + 1]);
    // pinnae (wave 5, nature 6: soft frond edges): 16 slim one-triangle leaflets per side at half the rachis step,
    // the same 32 tris per frond as the old 8 diamond pairs, longest at mid-frond. Each leaflet's base runs along the
    // rachis edge, 0.72 steps wide, so neighbours overlap and the frond has no holes; its edge is a fine swept comb
    // (~4 px pitch at the F2 tor) that the scene MSAA smooths. The old diamonds met only at their corners and left a
    // dark hole on the rachis between pairs: a regular ladder of light chevrons on dark that read as stair-stepped
    // aliasing at 1:1. Colour depends only on the frond position and the distance from the rachis (a little darker
    // than the old leaflets: the fronds cover ~1.3x the area). Odd leaflets sit 1.5 mm higher (no z-fight where bases overlap); uv.y follows the true rachis position,
    // so overlapping bases bend together. The rng draws are the same as before (one L per old pinna).
    const maxL = len * r.range(0.26, 0.32);
    const Ls: number[] = [0];
    for (let i = 1; i < SEG; i++) {
      const t = i / SEG;
      const env = Math.pow(Math.sin(Math.PI * Math.min(1, 0.12 + 0.9 * t)), 0.75);
      Ls[i] = Math.max(0.012, maxL * env * r.range(0.9, 1.08));
    }
    Ls[SEG] = Ls[SEG - 1] * 0.35;
    const lerp3 = (p: readonly number[], q: readonly number[], k: number): V3 => [
      p[0] + (q[0] - p[0]) * k,
      p[1] + (q[1] - p[1]) * k,
      p[2] + (q[2] - p[2]) * k,
    ];
    /** rachis point at u rachis steps from the crown (clamped to the frond) */
    const rachisAt = (u: number): V3 => {
      const uu = Math.min(SEG, Math.max(0, u));
      const k = Math.min(SEG - 1, Math.floor(uu));
      return lerp3(P[k], P[k + 1], uu - k);
    };
    const cIn = (t: number): C => scaleC(mixC(crown, body, Math.min(1, 0.85 + 0.4 * t)), tone);
    const cOut = (t: number): C => scaleC(mixC(body, tipC, Math.min(1, 0.45 + 0.5 * t)), tone);
    const HB = 0.36; // half base of a leaflet, in rachis steps
    for (let j = 0; j < 16; j++) {
      const u = 1.25 + 0.5 * j;
      const k = Math.floor(u);
      const fu = u - k;
      const pu = lerp3(P[k], P[k + 1], fu);
      const du = norm(lerp3(D[k], D[k + 1], fu));
      const L = Ls[k] + (Ls[k + 1] - Ls[k]) * fu;
      const t = u / SEG;
      const t0 = Math.max(0, (u - HB) / SEG);
      const t1 = Math.min(1, (u + HB) / SEG);
      const p0 = rachisAt(u - HB);
      const p1 = rachisAt(u + HB);
      const w0 = 0.009 * (1 - 0.7 * t0);
      const w1 = 0.009 * (1 - 0.7 * t1);
      const lift = 0.002 + (j & 1) * 0.0015;
      for (const s of [-1, 1]) {
        const dir = norm([side[0] * s * 0.86 + du[0] * 0.6, -0.22 + du[1] * 0.3, side[2] * s * 0.86 + du[2] * 0.6]);
        const tip = add(pu, dir, L);
        const i0 = b.addVertex(p0[0] + side[0] * s * w0, p0[1] + lift, p0[2] + side[2] * s * w0, nrm[0], nrm[1], nrm[2], 0.5, t0, cIn(t0));
        b.addVertex(tip[0], tip[1] + 0.006, tip[2], nrm[0], nrm[1], nrm[2], 0.5, t + 0.06, cOut(t));
        b.addVertex(p1[0] + side[0] * s * w1, p1[1] + lift, p1[2] + side[2] * s * w1, nrm[0], nrm[1], nrm[2], 0.5, t1, cIn(t1));
        b.triangle(i0, i0 + 1, i0 + 2);
      }
    }
  }
  return b;
}

// ------------------------------------------------------------------------------------------------
// Fly-agaric toadstool cluster: cream stems, glossy red caps (button, convex, flat), white spots
// ------------------------------------------------------------------------------------------------
const CAP_TOP = mixC(RED, ROOF_RED, 0.35);
const CAP_RIM = mixC(RED, EMBER, 0.35);
const GILL = scaleC(BONE, 0.82);
const STEM = mixC(CREAM, BONE, 0.5);

function addToadstool(b: MeshBuilder, r: ReturnType<typeof makeRng>, x: number, z: number, s: number, stage: number): void {
  const SEG = 9;
  const R = (stage === 0 ? 0.048 : 0.078) * s;
  const capH = R * [0.85, 0.55, 0.3][stage];
  const h = (stage === 0 ? 0.06 : 0.15) * s * r.range(0.85, 1.15);
  const rs = 0.016 * s;
  const lean: V3 = [r.spread(0.12), 1, r.spread(0.12)];
  const top: V3 = [x + lean[0] * h, h, z + lean[2] * h];
  const rimY = top[1] - 0.15 * R;
  const ring = (cx: number, cy: number, cz: number, rad: number, ny: number, v: number, col: (k: number) => C, ox = 0): number => {
    const start = b.vertexCount;
    for (let k = 0; k < SEG; k++) {
      const a = ((k + ox) / SEG) * Math.PI * 2;
      const n = norm([Math.cos(a), ny, Math.sin(a)]);
      b.addVertex(cx + Math.cos(a) * rad, cy, cz + Math.sin(a) * rad, n[0], n[1], n[2], 0.5, v, col(k));
    }
    return start;
  };
  const band = (lo: number, hi: number) => {
    for (let k = 0; k < SEG; k++) {
      const j = (k + 1) % SEG;
      b.quad(lo + k, lo + j, hi + j, hi + k);
    }
  };
  // stem: bulb at the base, slim under the cap
  const sb = ring(x, 0, z, rs * 1.35, 0.15, 0.25, () => scaleC(STEM, 0.78));
  const sm = ring(x + lean[0] * h * 0.45, h * 0.45, z + lean[2] * h * 0.45, rs * 1.05, 0.1, 0.38, () => STEM);
  const st = ring(top[0], rimY + 0.004, top[2], rs * 0.95, 0.1, 0.45, () => mixC(STEM, CREAM, 0.4));
  band(sb, sm);
  band(sm, st);
  // gills: underside disc from the stem top out to the rolled rim
  const under = ring(top[0], rimY - 0.006, top[2], R * 0.9, -1, 0.55, () => GILL);
  band(st, under);
  // cap dome: rim -> apex
  const PH = [0, 0.4, 0.8, 1.2];
  let prev = under;
  for (const ph of PH) {
    const rad = R * Math.pow(Math.cos(ph), 0.8);
    const y = rimY + capH * Math.sin(ph);
    const t = ph / 1.57;
    const cur = ring(top[0], y, top[2], rad, Math.sin(ph) * (R / Math.max(capH, 0.001)) * 0.6 + 0.15, 0.6, () =>
      scaleC(mixC(CAP_RIM, CAP_TOP, Math.min(1, t * 1.3)), 0.95 + 0.1 * t),
    );
    band(prev, cur);
    prev = cur;
  }
  const apex = b.addVertex(top[0], rimY + capH, top[2], 0, 1, 0, 0.5, 0.6, scaleC(CAP_TOP, 0.92));
  for (let k = 0; k < SEG; k++) b.triangle(prev + k, apex, prev + ((k + 1) % SEG));
  // white spots: small raised pentagons on the upper cap
  const spots = stage === 0 ? r.int(4, 6) : r.int(6, 9);
  for (let i = 0; i < spots; i++) {
    const ph = r.range(0.3, 1.3);
    const a = r.range(0, Math.PI * 2);
    const rad = R * Math.pow(Math.cos(ph), 0.8);
    const c: V3 = [top[0] + Math.cos(a) * rad, rimY + capH * Math.sin(ph), top[2] + Math.sin(a) * rad];
    const n = norm([Math.cos(a) * Math.cos(ph), Math.sin(ph) * (R / Math.max(capH, 0.001)) * 0.6 + 0.15, Math.sin(a) * Math.cos(ph)]);
    const [t1, t2] = basis(n);
    const sr = R * r.range(0.1, 0.17);
    const lift = 0.0025;
    const c0 = b.addVertex(c[0] + n[0] * lift * 1.6, c[1] + n[1] * lift * 1.6, c[2] + n[2] * lift * 1.6, n[0], n[1], n[2], 0.5, 0.6, CREAM);
    for (let k = 0; k < 5; k++) {
      const aa = (k / 5) * Math.PI * 2 + r.spread(0.3);
      const rr = sr * r.range(0.75, 1.1);
      const q = add(add(add(c, t1, Math.cos(aa) * rr), t2, Math.sin(aa) * rr), n, lift);
      b.addVertex(q[0], q[1], q[2], n[0], n[1], n[2], 0.5, 0.6, mixC(CREAM, BONE, 0.3));
    }
    for (let k = 0; k < 5; k++) b.triangle(c0, c0 + 1 + ((k + 1) % 5), c0 + 1 + k);
  }
}

/** A cluster of `count` fly agarics of mixed age (one big mature cap, smaller ones and buttons around it). */
export function buildToadstools(seed: number, count: number): MeshBuilder {
  const r = makeRng(seed);
  const b = new MeshBuilder();
  for (let i = 0; i < count; i++) {
    const a = r.range(0, Math.PI * 2);
    const d = i === 0 ? 0 : r.range(0.12, 0.26);
    // storybook scale: caps read from a few metres away
    const s = (i === 0 ? r.range(0.95, 1.15) : r.range(0.5, 0.85)) * 1.65;
    const stage = i === 0 ? r.int(1, 2) : r.int(0, 2);
    addToadstool(b, r, Math.cos(a) * d, Math.sin(a) * d, s, stage);
  }
  return b;
}

// ------------------------------------------------------------------------------------------------
// Bluebell: glossy strap leaves, arching stems with nodding violet-blue bells on one side
// ------------------------------------------------------------------------------------------------
const BELL = mixC(BLUE, MAGENTA, 0.16);
const BELL_DEEP = scaleC(mixC(BLUE, MAGENTA, 0.3), 0.62);
const BELL_MOUTH = mixC(BELL, CREAM, 0.28);

export function buildBluebell(seed: number): MeshBuilder {
  const r = makeRng(seed);
  const b = new MeshBuilder();
  const root = scaleC(GREEN.deep, 0.45);
  const leafC = mixC(GREEN.leafDeep, GREEN.mid, 0.35);
  for (let i = r.int(4, 6); i > 0; i--) {
    const a = r.range(0, Math.PI * 2);
    addBlade(b, {
      x: Math.cos(a) * 0.015, z: Math.sin(a) * 0.015,
      h: r.range(0.13, 0.2), w: r.range(0.02, 0.028), lean: r.range(0.9, 1.25), dir: a, twist: r.spread(0.4), segs: 3,
      color: ramp([[0, root], [0.4, scaleC(leafC, 0.8)], [1, leafC]]), radial: 0.6, taper: 0.45,
    });
  }
  const stems = r.int(3, 4);
  for (let i = 0; i < stems; i++) {
    const a = r.range(0, Math.PI * 2);
    const stem: BladeSpec = {
      x: Math.cos(a) * 0.03, z: Math.sin(a) * 0.03,
      h: r.range(0.34, 0.48), w: 0.009, lean: r.range(0.35, 0.55), dir: a, segs: 4, tipWidth: 0.8,
      color: ramp([[0, root], [0.4, GREEN.deep], [1, mixC(GREEN.mid, BELL, 0.25)]]), radial: 0.3,
    };
    addBlade(b, stem);
    const nb = r.int(3, 5);
    for (let k = 0; k < nb; k++) {
      const t = 0.45 + 0.52 * (k / nb);
      const p = bladePoint(stem, t);
      const out: V3 = [Math.cos(a), 0, Math.sin(a)];
      const sc = 1 - 0.35 * (k / nb);
      const Lb = 0.064 * sc;
      // hangs down on the outer side of the arch, mouth a little outward
      const axis = norm([out[0] * 0.4 + r.spread(0.15), -1, out[2] * 0.4 + r.spread(0.15)]);
      const topP = add(add(p, out, 0.012 * sc), axis, 0.006);
      const [t1, t2] = basis(axis);
      const SEG = 5;
      const rings = [
        { d: 0, r: 0.008 * sc, c: BELL_DEEP },
        { d: 0.5, r: 0.02 * sc, c: BELL },
        { d: 1, r: 0.031 * sc, c: BELL_MOUTH, back: 0.18 },
      ];
      const starts: number[] = [];
      for (const rg of rings) {
        const start = b.vertexCount;
        for (let j = 0; j < SEG; j++) {
          const aa = (j / SEG) * Math.PI * 2;
          const dir: V3 = add([t1[0] * Math.cos(aa), t1[1] * Math.cos(aa), t1[2] * Math.cos(aa)], t2, Math.sin(aa));
          const q = add(add(topP, axis, Lb * (rg.d - (rg.back ?? 0) * 0.3)), dir, rg.r);
          const n = norm([dir[0] - axis[0] * 0.4, dir[1] - axis[1] * 0.4 + 0.3, dir[2] - axis[2] * 0.4]);
          b.addVertex(q[0], q[1], q[2], n[0], n[1], n[2], 0.5, 1, rg.c);
        }
        starts.push(start);
      }
      for (let g = 0; g < rings.length - 1; g++) {
        for (let j = 0; j < SEG; j++) {
          const jj = (j + 1) % SEG;
          b.quad(starts[g] + j, starts[g] + jj, starts[g + 1] + jj, starts[g + 1] + j);
        }
      }
    }
  }
  return b;
}

// ------------------------------------------------------------------------------------------------
// Queen Anne's lace: tall slim stems, flat lacy umbels of small cream umbellets (one dark floret in the centre)
// ------------------------------------------------------------------------------------------------
export function buildLace(seed: number): MeshBuilder {
  const r = makeRng(seed);
  const b = new MeshBuilder();
  const root = scaleC(GREEN.deep, 0.45);
  for (let i = r.int(3, 4); i > 0; i--) {
    const a = r.range(0, Math.PI * 2);
    addBlade(b, {
      x: Math.cos(a) * 0.02, z: Math.sin(a) * 0.02,
      h: r.range(0.12, 0.2), w: r.range(0.03, 0.04), lean: r.range(0.8, 1.1), dir: a, twist: r.spread(0.5), segs: 3,
      color: ramp([[0, root], [1, mixC(GREEN.mid, GREEN.light, 0.25)]]), radial: 0.6, taper: 0.35,
    });
  }
  const stems = r.int(2, 3);
  for (let i = 0; i < stems; i++) {
    const a = r.range(0, Math.PI * 2);
    const stem: BladeSpec = {
      x: Math.cos(a) * 0.05, z: Math.sin(a) * 0.05,
      h: r.range(0.52, 0.85), w: 0.0075, lean: r.range(0.06, 0.18), dir: a, segs: 5, tipWidth: 0.8,
      color: ramp([[0, root], [0.3, GREEN.deep], [1, mixC(GREEN.mid, GREEN.light, 0.35)]]), radial: 0.3,
    };
    addBlade(b, stem);
    const p = bladePoint(stem, 1);
    const tilt = r.range(0.05, 0.3);
    const fd = a + r.spread(0.6);
    const n: V3 = norm([Math.cos(fd) * Math.sin(tilt), Math.cos(tilt), Math.sin(fd) * Math.sin(tilt)]);
    const [t1, t2] = basis(n);
    const R = r.range(0.055, 0.078);
    const lets = r.int(8, 10);
    const centres: [number, number][] = [[0, 0]];
    const ph = r.range(0, 6.28);
    for (let k = 0; k < lets; k++) {
      const aa = ph + (k / lets) * Math.PI * 2;
      centres.push([Math.cos(aa) * R * 0.66, Math.sin(aa) * R * 0.66]);
    }
    centres.forEach(([u, v], ci) => {
      const hr = R * (ci === 0 ? 0.3 : 0.31) * r.range(0.85, 1.1);
      // slight dome: umbellets toward the rim sit a little lower
      const drop = ci === 0 ? 0.004 : -0.002;
      const c = add(add(add(p, t1, u), t2, v), n, 0.012 + drop);
      const mid = ci === 0 ? mixC(INK, RED, 0.35) : mixC(CREAM, GREEN.light, 0.18);
      const c0 = b.addVertex(c[0], c[1], c[2], n[0], n[1], n[2], 0.5, 1, mid);
      for (let k = 0; k < 6; k++) {
        const aa = (k / 6) * Math.PI * 2 + r.spread(0.25);
        const q = add(add(c, t1, Math.cos(aa) * hr), t2, Math.sin(aa) * hr);
        b.addVertex(q[0], q[1] - 0.002, q[2], n[0], n[1], n[2], 0.5, 1, ci === 0 ? CREAM : mixC(CREAM, BONE, r.range(0, 0.35)));
      }
      for (let k = 0; k < 6; k++) b.triangle(c0, c0 + 1 + ((k + 1) % 6), c0 + 1 + k);
    });
  }
  return b;
}
