import { MeshBuilder, hexToLinear, icosphere, makeRng, type RGBA, type Rng } from '../../../geometry/kit/index.ts';
import { PALETTE } from '../../../look/palette';
import { GREEN } from './meadowPatches';

/**
 * Ground-cover geometry (owner: meadow), built with the kit's MeshBuilder. Every piece follows the
 * meadowGrassBit contract: uv.y = 0 root .. 1 tip (bend weight), painted LINEAR vertex colours, and
 * "clump normals" (up + a little radial) on every vertex so the clump lights as one soft volume
 * instead of per-blade noise. Blades are single-sided strips; the material is doubleSided and the bit
 * re-points flipped normals up.
 */

type C = RGBA;
const lin = (hex: number): C => hexToLinear(hex);
const mixC = (a: readonly number[], b: readonly number[], t: number): C => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
  1,
];
const scaleC = (a: readonly number[], s: number): C => [a[0] * s, a[1] * s, a[2] * s, 1];

const GOLD = lin(PALETTE.gold);
const GOLD_DEEP = lin(PALETTE.goldDeep);
const EMBER_GOLD = lin(PALETTE.emberGold);
const PATH_LIGHT = lin(PALETTE.pathLight);
const WOOD_PALE = lin(PALETTE.woodPale);
const RED = lin(PALETTE.clothRed);
const ROOF_RED = lin(PALETTE.roofRed);
const EMBER = lin(PALETTE.emberOrange);
const INK = lin(PALETTE.inkEspresso);
const CREAM = lin(PALETTE.clothCream);

/** A multi-stop gradient along t (0 root .. 1 tip). */
export function ramp(stops: [number, C][]): (t: number) => C {
  return (t) => {
    if (t <= stops[0][0]) return stops[0][1];
    for (let i = 1; i < stops.length; i++) {
      if (t <= stops[i][0]) {
        const [t0, c0] = stops[i - 1];
        const [t1, c1] = stops[i];
        return mixC(c0, c1, (t - t0) / Math.max(1e-6, t1 - t0));
      }
    }
    return stops[stops.length - 1][1];
  };
}

export interface BladeSpec {
  /** Root position in the clump (m). */
  x: number;
  y?: number;
  z: number;
  /** Height (m). */
  h: number;
  /** Base width (m). */
  w: number;
  /** Outward reach as a fraction of h (curve). */
  lean: number;
  /** Lean direction (radians around Y). */
  dir: number;
  /** Twist of the blade face away from the lean plane (radians). */
  twist?: number;
  segs: number;
  color: (t: number) => C;
  /** Radial weight of the clump normal. */
  radial?: number;
  /** uv.y at the root / tip (default 0 / 1). */
  v0?: number;
  v1?: number;
  /** Width profile exponent (default 0.7) and tip width fraction (0 = pointed). */
  taper?: number;
  tipWidth?: number;
}

function clumpNormal(x: number, z: number, fallbackDir: number, radial: number): [number, number, number] {
  let rx = x, rz = z;
  const rl = Math.hypot(rx, rz);
  if (rl < 0.02) {
    rx = Math.cos(fallbackDir) * 0.02;
    rz = Math.sin(fallbackDir) * 0.02;
  }
  const k = radial / Math.max(Math.hypot(rx, rz), 1e-6);
  const nx = rx * k, ny = 1, nz = rz * k;
  const l = Math.hypot(nx, ny, nz);
  return [nx / l, ny / l, nz / l];
}

/** One curved, tapered blade strip (2 vertices per row, single tip vertex unless tipWidth > 0). */
export function addBlade(b: MeshBuilder, s: BladeSpec): void {
  const dx = Math.cos(s.dir), dz = Math.sin(s.dir);
  const tw = s.twist ?? 0;
  // side vector: perpendicular to the lean direction, twisted
  const sx = -dz * Math.cos(tw) + dx * Math.sin(tw);
  const sz = dx * Math.cos(tw) + dz * Math.sin(tw);
  const radial = s.radial ?? 0.55;
  const v0 = s.v0 ?? 0, v1 = s.v1 ?? 1;
  const y0 = s.y ?? 0;
  const taper = s.taper ?? 0.7;
  const tipW = s.tipWidth ?? 0;
  const rows: number[] = [];
  for (let i = 0; i <= s.segs; i++) {
    const t = i / s.segs;
    const reach = s.lean * s.h * Math.pow(t, 1.8);
    const px = s.x + dx * reach;
    const pz = s.z + dz * reach;
    const py = y0 + s.h * t * (1 - 0.32 * s.lean * t);
    const width = s.w * (tipW + (1 - tipW) * Math.pow(1 - t, taper)) * (t < 0.12 ? 0.75 + 2.1 * t : 1);
    const n = clumpNormal(px, pz, s.dir, radial);
    const c = s.color(t);
    const v = v0 + (v1 - v0) * t;
    if (i === s.segs && tipW <= 0) {
      rows.push(b.addVertex(px, py, pz, n[0], n[1], n[2], 0.5, v, c));
    } else {
      const hw = width / 2;
      rows.push(b.addVertex(px - sx * hw, py, pz - sz * hw, n[0], n[1], n[2], 0, v, c));
      b.addVertex(px + sx * hw, py, pz + sz * hw, n[0], n[1], n[2], 1, v, c);
    }
  }
  for (let i = 0; i < s.segs; i++) {
    const a = rows[i];
    const c = rows[i + 1];
    if (i === s.segs - 1 && tipW <= 0) b.triangle(a, a + 1, c);
    else b.quad(a, a + 1, c + 1, c);
  }
}

/** Point on a blade's centre line at t (same curve as addBlade). */
export function bladePoint(s: BladeSpec, t: number): [number, number, number] {
  const reach = s.lean * s.h * Math.pow(t, 1.8);
  return [s.x + Math.cos(s.dir) * reach, (s.y ?? 0) + s.h * t * (1 - 0.32 * s.lean * t), s.z + Math.sin(s.dir) * reach];
}

// ------------------------------------------------------------------------------------------------
// Species A: lush meadow clump (fountain of broad curved blades, dark roots -> bright sunny tips)
// ------------------------------------------------------------------------------------------------
export function buildLushClump(seed: number, opts: { blades?: number; height?: number; spread?: number } = {}): MeshBuilder {
  const r = makeRng(seed);
  const b = new MeshBuilder();
  const n = opts.blades ?? r.int(12, 15);
  const H = opts.height ?? 0.5;
  const spread = opts.spread ?? 0.13;
  const root = scaleC(GREEN.deep, 0.34);
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2 + r.spread(0.35);
    const rr = spread * Math.sqrt(r.range(0.04, 1));
    const out = rr / spread; // 0 centre .. 1 rim
    const x = Math.cos(a) * rr, z = Math.sin(a) * rr;
    const h = H * (1.05 - 0.38 * out) * r.range(0.72, 1.12);
    const lean = 0.18 + 0.55 * out + r.range(0, 0.22);
    const value = r.range(0.86, 1.1) * (0.9 + 0.12 * out);
    const sunny = r.chance(0.5 + 0.3 * out);
    const top = sunny ? mixC(GREEN.light, GREEN.tip, r.range(0.5, 0.95)) : mixC(GREEN.mid, GREEN.light, r.range(0.6, 1));
    const color = ramp([
      [0, root],
      [0.2, scaleC(GREEN.deep, 0.8 * value)],
      [0.5, scaleC(mixC(GREEN.deep, GREEN.mid, 0.8), value)],
      [0.8, scaleC(mixC(GREEN.mid, top, 0.65), value)],
      [1, scaleC(top, value * 1.04)],
    ]);
    addBlade(b, {
      x, z, h,
      w: r.range(0.034, 0.056),
      lean,
      dir: a + r.spread(0.5),
      twist: r.spread(0.5),
      segs: 3,
      color,
    });
  }
  return b;
}

// ------------------------------------------------------------------------------------------------
// Species B: golden-tipped wheat / reed drift (tall thin stems, ripe seed heads, a few leaves)
// ------------------------------------------------------------------------------------------------
export function buildWheatClump(seed: number): MeshBuilder {
  const r = makeRng(seed);
  const b = new MeshBuilder();
  const stems = r.int(9, 12);
  const root = scaleC(GREEN.deep, 0.45);
  for (let i = 0; i < stems; i++) {
    const a = (i / stems) * Math.PI * 2 + r.spread(0.5);
    const rr = 0.13 * Math.sqrt(r.range(0.05, 1));
    const x = Math.cos(a) * rr, z = Math.sin(a) * rr;
    const h = r.range(0.6, 0.92);
    const lean = r.range(0.08, 0.26);
    const ripe = r.range(0, 1);
    const stemTop = mixC(GREEN.warm, WOOD_PALE, 0.35 + 0.5 * ripe);
    const spec: BladeSpec = {
      x, z, h,
      w: r.range(0.013, 0.019),
      lean,
      dir: a + r.spread(0.4),
      twist: r.spread(0.8),
      segs: 4,
      tipWidth: 0.55,
      color: ramp([
        [0, root],
        [0.25, GREEN.deep],
        [0.55, mixC(GREEN.mid, GREEN.warm, 0.4)],
        [1, stemTop],
      ]),
      radial: 0.35,
    };
    addBlade(b, spec);
    if (r.chance(0.9)) {
      // seed head: two crossed spindles continuing the stem
      const p = bladePoint(spec, 0.985);
      const q = bladePoint(spec, 0.9);
      let ddx = p[0] - q[0], ddy = p[1] - q[1], ddz = p[2] - q[2];
      const dl = Math.hypot(ddx, ddy, ddz) || 1;
      ddx /= dl; ddy /= dl; ddz /= dl;
      const len = r.range(0.12, 0.17);
      const headC = ramp([
        [0, mixC(GOLD_DEEP, GREEN.warm, 0.4)],
        [0.35, mixC(GOLD, PATH_LIGHT, 0.3 + 0.3 * ripe)],
        [1, mixC(PATH_LIGHT, CREAM, 0.25)],
      ]);
      for (let k = 0; k < 2; k++) {
        const side = spec.dir + k * Math.PI * 0.5 + Math.PI * 0.25;
        const cx = Math.cos(side), cz = Math.sin(side);
        const rows: number[] = [];
        const segs = 2;
        for (let j = 0; j <= segs; j++) {
          const t = j / segs;
          const px = p[0] + ddx * len * t, py = p[1] + ddy * len * t, pz = p[2] + ddz * len * t;
          const hw = 0.5 * 0.04 * Math.sin(Math.PI * Math.min(1, 0.2 + t * 0.78)) + 0.002;
          const c = headC(t);
          const nn = clumpNormal(cx, cz, side, 0.4);
          rows.push(b.addVertex(px - cx * hw, py, pz - cz * hw, nn[0], nn[1], nn[2], 0, 1, c));
          b.addVertex(px + cx * hw, py, pz + cz * hw, nn[0], nn[1], nn[2], 1, 1, c);
        }
        for (let j = 0; j < segs; j++) b.quad(rows[j], rows[j] + 1, rows[j + 1] + 1, rows[j + 1]);
      }
    }
  }
  // leaves at the base
  const leaves = r.int(3, 4);
  for (let i = 0; i < leaves; i++) {
    const a = r.range(0, Math.PI * 2);
    addBlade(b, {
      x: Math.cos(a) * 0.04, z: Math.sin(a) * 0.04,
      h: r.range(0.3, 0.48),
      w: r.range(0.026, 0.036),
      lean: r.range(0.55, 0.8),
      dir: a,
      twist: r.spread(0.4),
      segs: 3,
      color: ramp([
        [0, root],
        [0.3, GREEN.deep],
        [0.75, mixC(GREEN.mid, GREEN.warm, 0.5)],
        [1, mixC(GREEN.warm, WOOD_PALE, 0.3)],
      ]),
    });
  }
  return b;
}

// ------------------------------------------------------------------------------------------------
// Species C: short path-edge tuft (dense, low, mossy), cheap
// ------------------------------------------------------------------------------------------------
export function buildTuft(seed: number): MeshBuilder {
  const r = makeRng(seed);
  const b = new MeshBuilder();
  const n = r.int(7, 9);
  const root = scaleC(GREEN.deep, 0.45);
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2 + r.spread(0.4);
    const rr = 0.06 * Math.sqrt(r.range(0.05, 1));
    const top = r.chance(0.4) ? mixC(GREEN.light, GREEN.moss, 0.4) : mixC(GREEN.mid, GREEN.light, r.range(0.3, 0.9));
    addBlade(b, {
      x: Math.cos(a) * rr, z: Math.sin(a) * rr,
      h: r.range(0.1, 0.21),
      w: r.range(0.024, 0.034),
      lean: r.range(0.45, 0.9),
      dir: a + r.spread(0.4),
      twist: r.spread(0.5),
      segs: 2,
      color: ramp([[0, root], [0.4, GREEN.deep], [1, top]]),
      radial: 0.7,
    });
  }
  return b;
}

/**
 * (wave 5 M2) Far tuft: the grass ring's LOD2 (34-75 m from the eye, MeadowGroundCover section 12). Three broad
 * one-triangle blades fanned apart (3 tris): at 40-75 m a tuft is 6-12 px tall, enough to break the flat painted
 * green into grass texture. Dark root to light tip, so the toon light and the gust sheen read on it.
 */
export function buildFarTuft(seed: number): MeshBuilder {
  const r = makeRng(seed);
  const b = new MeshBuilder();
  // a light root: at 40-75 m the tufts must lift the lawn (sunlit flecks), not darken it
  const root = scaleC(mixC(GREEN.deep, GREEN.mid, 0.35), 0.85);
  const a0 = r.range(0, Math.PI * 2);
  for (let i = 0; i < 3; i++) {
    const a = a0 + (i / 3) * Math.PI * 2 + r.spread(0.5);
    const top = mixC(GREEN.mid, GREEN.light, r.range(0.45, 0.95));
    addBlade(b, {
      x: Math.cos(a) * 0.04, z: Math.sin(a) * 0.04,
      h: r.range(0.34, 0.5),
      w: r.range(0.11, 0.16),
      lean: r.range(0.3, 0.6),
      dir: a,
      twist: r.spread(0.4),
      segs: 1,
      color: ramp([[0, root], [0.5, mixC(GREEN.deep, GREEN.mid, 0.6)], [1, top]]),
      radial: 0.7,
    });
  }
  return b;
}

/** Short mown turf (portal plaza): a low dense mat of small blades, lighter and warmer than the meadow tuft. */
export function buildTurf(seed: number): MeshBuilder {
  const r = makeRng(seed);
  const b = new MeshBuilder();
  const n = r.int(13, 16);
  const root = scaleC(GREEN.deep, 0.55);
  for (let i = 0; i < n; i++) {
    const a = r.range(0, Math.PI * 2);
    const rr = 0.13 * Math.sqrt(r.range(0.02, 1));
    const top = r.chance(0.3) ? mixC(GREEN.light, GREEN.tip, r.range(0.2, 0.6)) : mixC(GREEN.mid, GREEN.light, r.range(0.35, 0.95));
    addBlade(b, {
      x: Math.cos(a) * rr, z: Math.sin(a) * rr,
      h: r.range(0.055, 0.12),
      w: r.range(0.02, 0.03),
      lean: r.range(0.5, 1.0),
      dir: r.range(0, Math.PI * 2),
      twist: r.spread(0.6),
      segs: 2,
      color: ramp([[0, root], [0.45, mixC(GREEN.deep, GREEN.mid, 0.5)], [1, top]]),
      radial: 0.8,
    });
  }
  return b;
}

const CLOVER = mixC(mixC(GREEN.leafDeep, GREEN.mid, 0.35), [0.02, 0.08, 0.09], 0.25);
const CLOVER_PALE = mixC(GREEN.light, CREAM, 0.4);
const CLOVER_HEAD = mixC(CREAM, [1, 1, 1], 0.3);
const CLOVER_HEAD_OLD = mixC(lin(PALETTE.earth), RED, 0.25);

/**
 * White clover patch: trefoil leaves on short stalks (cool blue-green, pale chevron), optional round white
 * flower heads. uv.y 0.6 on the leaves (barely sway, no root darkening), 1 on the heads.
 */
export function buildClover(seed: number, heads: number): MeshBuilder {
  const r = makeRng(seed);
  const b = new MeshBuilder();
  const root = scaleC(GREEN.deep, 0.5);
  const leaves = r.int(7, 10);
  // heart-shaped leaflet outline (along, across), notched tip
  const OUT: [number, number][] = [[0.2, -0.3], [0.68, -0.5], [1.0, -0.26], [0.86, 0], [1.0, 0.26], [0.68, 0.5], [0.2, 0.3]];
  for (let i = 0; i < leaves; i++) {
    const a = r.range(0, Math.PI * 2);
    const rr = 0.12 * Math.sqrt(r.range(0.02, 1));
    const px = Math.cos(a) * rr, pz = Math.sin(a) * rr;
    const h = r.range(0.03, 0.075);
    addBlade(b, {
      x: px, z: pz, h, w: 0.006, lean: 0.1, dir: a, segs: 1, tipWidth: 0.8, v1: 0.6,
      color: ramp([[0, root], [1, mixC(GREEN.deep, CLOVER, 0.6)]]), radial: 0.3,
    });
    const L = r.range(0.034, 0.046);
    const tone = r.range(0.85, 1.12);
    const body = scaleC(CLOVER, tone);
    const pale = mixC(body, CLOVER_PALE, r.range(0.45, 0.7));
    const base = scaleC(CLOVER, tone * 0.7);
    const tilt = r.range(0.05, 0.3);
    const spin = r.range(0, Math.PI * 2);
    const cy = h + 0.004;
    for (let k = 0; k < 3; k++) {
      const phi = spin + (k / 3) * Math.PI * 2 + r.spread(0.12);
      const dx = Math.cos(phi), dz = Math.sin(phi);
      const tx = -dz, tz = dx;
      const ny = Math.cos(tilt), nh = Math.sin(tilt);
      const n: [number, number, number] = [dx * nh * 0.6, ny, dz * nh * 0.6];
      const P = (al: number, ac: number, s: number): [number, number, number] => [
        px + (dx * al + tx * ac * 0.9) * L * s,
        cy + al * L * s * Math.sin(tilt) * 0.8 + 0.0015 * k,
        pz + (dz * al + tz * ac * 0.9) * L * s,
      ];
      const c0 = b.addVertex(px, cy + 0.0015 * k, pz, n[0], n[1], n[2], 0.5, 0.6, base);
      const inner = b.vertexCount;
      for (const [al, ac] of OUT) {
        const q = P(al, ac, 0.5);
        b.addVertex(q[0], q[1], q[2], n[0], n[1], n[2], 0.5, 0.6, pale);
      }
      const outer = b.vertexCount;
      for (const [al, ac] of OUT) {
        const q = P(al, ac, 1);
        b.addVertex(q[0], q[1], q[2], n[0], n[1], n[2], 0.5, 0.6, body);
      }
      for (let j = 0; j < OUT.length - 1; j++) {
        b.triangle(c0, inner + j + 1, inner + j);
        b.quad(inner + j, inner + j + 1, outer + j + 1, outer + j);
      }
      // close the leaflet base between the first and last outline points
      const last = OUT.length - 1;
      b.triangle(c0, inner, inner + last);
      b.quad(inner + last, inner, outer, outer + last);
    }
  }
  for (let i = 0; i < heads; i++) {
    const a = r.range(0, Math.PI * 2);
    const rr = 0.09 * Math.sqrt(r.range(0.1, 1));
    const stem: BladeSpec = {
      x: Math.cos(a) * rr, z: Math.sin(a) * rr, h: r.range(0.1, 0.16), w: 0.006, lean: r.range(0.05, 0.18), dir: a, segs: 3,
      tipWidth: 0.8, color: ramp([[0, root], [1, mixC(GREEN.mid, GREEN.light, 0.3)]]), radial: 0.3,
    };
    addBlade(b, stem);
    const top = bladePoint(stem, 1);
    const R = r.range(0.014, 0.019);
    const head = new MeshBuilder();
    head.append(icosphere(R, 1), { position: [top[0], top[1] + R * 0.7, top[2]] });
    head.forEachVertex((v) => {
      const k = Math.min(1, Math.max(0, (v.y - top[1]) / (1.7 * R)));
      // older florets droop and brown at the bottom of the head
      head.setColorAt(v.index, mixC(CLOVER_HEAD_OLD, CLOVER_HEAD, Math.min(1, k * 1.6)));
    });
    for (let j = 0; j < head.vertexCount; j++) head.uvs[j * 2 + 1] = 1;
    b.append(head);
  }
  return b;
}

// ------------------------------------------------------------------------------------------------
// Flowers: poppy / buttercup tufts (a few flowers + leaves per instance; drifts come from scatter)
// ------------------------------------------------------------------------------------------------
type Species = 'poppy' | 'buttercup';

function addFlowerHead(
  b: MeshBuilder,
  r: Rng,
  p: [number, number, number],
  face: [number, number, number],
  species: Species,
): void {
  // orthonormal frame around the facing direction
  let ux = 0, uy = 1, uz = 0;
  if (Math.abs(face[1]) > 0.9) { ux = 1; uy = 0; uz = 0; }
  let t1x = uy * face[2] - uz * face[1], t1y = uz * face[0] - ux * face[2], t1z = ux * face[1] - uy * face[0];
  const tl = Math.hypot(t1x, t1y, t1z) || 1;
  t1x /= tl; t1y /= tl; t1z /= tl;
  const t2x = face[1] * t1z - face[2] * t1y, t2y = face[2] * t1x - face[0] * t1z, t2z = face[0] * t1y - face[1] * t1x;

  const poppy = species === 'poppy';
  const petals = poppy ? 4 : 5;
  const L = poppy ? r.range(0.05, 0.068) : r.range(0.034, 0.043);
  const W = poppy ? L * 1.25 : L * 0.95;
  const cup = poppy ? r.range(0.45, 0.75) : r.range(0.65, 0.9); // radians up from the head plane
  const base = poppy ? mixC(INK, RED, 0.35) : mixC(GOLD_DEEP, GREEN.warm, 0.25);
  const body = poppy ? RED : GOLD;
  const edge = poppy ? mixC(ROOF_RED, EMBER, 0.35) : mixC(GOLD, EMBER_GOLD, 0.7);
  const phase = r.range(0, Math.PI * 2);
  for (let k = 0; k < petals; k++) {
    const phi = phase + (k / petals) * Math.PI * 2 + r.spread(0.15);
    const ax = Math.cos(phi) * t1x + Math.sin(phi) * t2x;
    const ay = Math.cos(phi) * t1y + Math.sin(phi) * t2y;
    const az = Math.cos(phi) * t1z + Math.sin(phi) * t2z;
    // tangent across the petal
    const tx = face[1] * az - face[2] * ay, ty = face[2] * ax - face[0] * az, tz = face[0] * ay - face[1] * ax;
    const cc = Math.cos(cup), sc = Math.sin(cup);
    const dx = ax * cc + face[0] * sc, dy = ay * cc + face[1] * sc, dz = az * cc + face[2] * sc;
    const lift = 0.004 + k * 0.0012; // stagger petals so overlaps never z-fight
    const B: [number, number, number] = [p[0] + face[0] * lift, p[1] + face[1] * lift, p[2] + face[2] * lift];
    // normal: mostly up/face, a bit along the petal
    let nx = face[0] * 0.6 + ax * 0.25, ny = face[1] * 0.6 + 0.55 + ay * 0.25, nz = face[2] * 0.6 + az * 0.25;
    const nl = Math.hypot(nx, ny, nz);
    nx /= nl; ny /= nl; nz /= nl;
    const pt = (along: number, across: number, curl: number): [number, number, number] => [
      B[0] + dx * along * L + tx * across * W + face[0] * curl * L,
      B[1] + dy * along * L + ty * across * W + face[1] * curl * L,
      B[2] + dz * along * L + tz * across * W + face[2] * curl * L,
    ];
    const outline: [[number, number, number], C][] = poppy
      ? [
          [pt(0.32, -0.36, 0), body],
          [pt(0.72, -0.5, 0.06), mixC(body, edge, 0.5)],
          [pt(0.98, -0.24, 0.12), edge],
          [pt(1.04, 0.0, 0.14), edge],
          [pt(0.98, 0.24, 0.12), edge],
          [pt(0.72, 0.5, 0.06), mixC(body, edge, 0.5)],
          [pt(0.32, 0.36, 0), body],
        ]
      : [
          [pt(0.4, -0.4, 0.02), body],
          [pt(0.9, -0.36, 0.1), mixC(body, edge, 0.6)],
          [pt(1.04, 0.0, 0.14), edge],
          [pt(0.9, 0.36, 0.1), mixC(body, edge, 0.6)],
          [pt(0.4, 0.4, 0.02), body],
        ];
    const c0 = b.addVertex(B[0], B[1], B[2], nx, ny, nz, 0.5, 1, base);
    const first = b.vertexCount;
    for (const [q, c] of outline) b.addVertex(q[0], q[1], q[2], nx, ny, nz, 0.5, 1, c);
    for (let i = 0; i < outline.length - 1; i++) b.triangle(c0, first + i, first + i + 1);
  }
  // centre boss
  const cr = poppy ? 0.013 : 0.008;
  const cy = poppy ? 0.012 : 0.009;
  const cc = poppy ? mixC(INK, GREEN.leafDeep, 0.35) : mixC(GREEN.warm, GOLD, 0.4);
  const ring = poppy ? mixC(INK, GREEN.deep, 0.2) : mixC(GOLD_DEEP, GREEN.warm, 0.3);
  const top = b.addVertex(p[0] + face[0] * cy, p[1] + face[1] * cy, p[2] + face[2] * cy, face[0], face[1] + 0.3, face[2], 0.5, 1, cc);
  const first = b.vertexCount;
  const seg = 6;
  for (let i = 0; i < seg; i++) {
    const a = (i / seg) * Math.PI * 2;
    const ox = (Math.cos(a) * t1x + Math.sin(a) * t2x) * cr;
    const oy = (Math.cos(a) * t1y + Math.sin(a) * t2y) * cr;
    const oz = (Math.cos(a) * t1z + Math.sin(a) * t2z) * cr;
    const h = cy * 0.55;
    b.addVertex(p[0] + ox + face[0] * h, p[1] + oy + face[1] * h, p[2] + oz + face[2] * h, face[0], face[1] + 0.3, face[2], 0.5, 1, ring);
  }
  for (let i = 0; i < seg; i++) b.triangle(top, first + i, first + ((i + 1) % seg));
}

export function buildFlowerTuft(seed: number, species: Species): MeshBuilder {
  const r = makeRng(seed);
  const b = new MeshBuilder();
  const poppy = species === 'poppy';
  const root = scaleC(GREEN.deep, 0.45);
  // leaves
  const leaves = r.int(4, 6);
  for (let i = 0; i < leaves; i++) {
    const a = r.range(0, Math.PI * 2);
    addBlade(b, {
      x: Math.cos(a) * 0.03, z: Math.sin(a) * 0.03,
      h: poppy ? r.range(0.14, 0.22) : r.range(0.08, 0.14),
      w: poppy ? r.range(0.04, 0.055) : r.range(0.035, 0.05),
      lean: r.range(0.7, 1.0),
      dir: a,
      twist: r.spread(0.3),
      segs: 2,
      color: ramp([[0, root], [0.4, GREEN.deep], [1, mixC(GREEN.mid, GREEN.light, 0.4)]]),
      radial: 0.6,
      taper: 0.5,
    });
  }
  const flowers = poppy ? r.int(2, 4) : r.int(4, 6);
  for (let i = 0; i < flowers; i++) {
    const a = r.range(0, Math.PI * 2);
    const rr = 0.13 * Math.sqrt(r.range(0.05, 1));
    const h = poppy ? r.range(0.34, 0.6) : r.range(0.24, 0.42);
    const stem: BladeSpec = {
      x: Math.cos(a) * rr, z: Math.sin(a) * rr,
      h,
      w: poppy ? 0.011 : 0.008,
      lean: r.range(0.06, 0.2),
      dir: a + r.spread(0.6),
      twist: r.spread(1),
      segs: 4,
      tipWidth: 0.7,
      color: ramp([[0, root], [0.3, GREEN.deep], [1, mixC(GREEN.mid, GREEN.light, 0.35)]]),
      radial: 0.3,
    };
    addBlade(b, stem);
    const p = bladePoint(stem, 1);
    // head faces up, tilted outward (poppies nod a little more)
    const tilt = poppy ? r.range(0.25, 0.6) : r.range(0.1, 0.45);
    const fd = stem.dir + r.spread(0.5);
    const face: [number, number, number] = [Math.cos(fd) * Math.sin(tilt), Math.cos(tilt), Math.sin(fd) * Math.sin(tilt)];
    addFlowerHead(b, r, p, face, species);
  }
  return b;
}

// ------------------------------------------------------------------------------------------------
// Dandelion clock: thin stem and leaves. The seed head (wave 6, nature 6) is a camera-facing sprite in
// dandelionPuffs.ts, centred just over the stem top (~`PUFF_HEIGHT`).
// ------------------------------------------------------------------------------------------------
export const DANDELION_PUFF_HEIGHT = 0.34;
/**
 * `puff` true: the stalk of a whole clock (its head is the sprite); false (wave 6, nature 6): a blown clock, the same
 * stalk with a small bare seed head. `top` (optional) receives the stem top in mesh space.
 */
export function buildDandelion(seed: number, puff = true, top?: number[]): MeshBuilder {
  const r = makeRng(seed);
  const b = new MeshBuilder();
  const root = scaleC(GREEN.deep, 0.45);
  for (let i = 0; i < 3; i++) {
    const a = r.range(0, Math.PI * 2);
    addBlade(b, {
      x: 0, z: 0, h: r.range(0.08, 0.12), w: 0.04, lean: 0.9, dir: a, segs: 2,
      color: ramp([[0, root], [1, mixC(GREEN.mid, GREEN.light, 0.3)]]), radial: 0.6, taper: 0.5,
    });
  }
  const stem: BladeSpec = {
    x: 0, z: 0, h: DANDELION_PUFF_HEIGHT - 0.015, w: 0.008, lean: 0.06, dir: r.range(0, 6.28), segs: 3, tipWidth: 0.7,
    color: ramp([[0, root], [1, mixC(GREEN.mid, GREEN.light, 0.5)]]), radial: 0.3,
  };
  addBlade(b, stem);
  const tip = bladePoint(stem, 1);
  if (top) top.splice(0, top.length, ...tip);
  if (puff) return b;
  // the bare receptacle: a small pale-olive knob (uv.y = 1: it sways with the stem top)
  const head = new MeshBuilder();
  head.append(icosphere(0.012, 1), { position: [tip[0], tip[1] + 0.004, tip[2]] });
  head.forEachVertex((v) => head.setColorAt(v.index, mixC(GREEN.light, CREAM, 0.45)));
  for (let i = 0; i < head.vertexCount; i++) head.uvs[i * 2 + 1] = 1;
  b.append(head);
  return b;
}

// ------------------------------------------------------------------------------------------------
// Butterfly wing pair (one side). Body along +Z, wings span +X (side = 1) or -X (side = -1); the
// batch rolls each side around Z to flap. Simple graphic ligne-claire markings in vertex colours.
// ------------------------------------------------------------------------------------------------
export const BUTTERFLY_STYLES = [
  { body: PALETTE.gold, edge: PALETTE.goldDeep, spot: PALETTE.emberOrange }, // brimstone
  { body: PALETTE.emberOrange, edge: PALETTE.inkEspresso, spot: PALETTE.clothCream }, // small tortoiseshell
  { body: PALETTE.clothCream, edge: PALETTE.inkEspresso, spot: PALETTE.gold }, // cabbage white
  { body: PALETTE.clothBlue, edge: PALETTE.inkEspresso, spot: PALETTE.clothCream }, // common blue
] as const;

export function buildButterflyWing(style: number, side: 1 | -1): MeshBuilder {
  const st = BUTTERFLY_STYLES[style % BUTTERFLY_STYLES.length];
  const body = lin(st.body), edge = lin(st.edge), spot = lin(st.spot);
  const inner = mixC(body, edge, 0.35);
  const b = new MeshBuilder();
  const fan = (base: [number, number], pts: [number, number, C][], baseC: C) => {
    const c0 = b.addVertex(base[0] * side, 0, base[1], 0, 1, 0, 0.5, 1, baseC);
    const first = b.vertexCount;
    for (const [x, z, c] of pts) b.addVertex(x * side, 0.004 * Math.abs(x) * 10, z, 0, 1, 0, 0.5, 1, c);
    for (let i = 0; i < pts.length - 1; i++) {
      if (side > 0) b.triangle(c0, first + i + 1, first + i);
      else b.triangle(c0, first + i, first + i + 1);
    }
  };
  // forewing (larger, dark rounded tip with a pale spot)
  fan([0.004, 0.006], [
    [0.012, 0.03, inner],
    [0.045, 0.05, body],
    [0.075, 0.052, mixC(body, edge, 0.6)],
    [0.095, 0.038, edge],
    [0.092, 0.02, mixC(edge, spot, 0.6)],
    [0.072, 0.004, body],
    [0.035, -0.004, body],
    [0.008, -0.002, inner],
  ], inner);
  // hindwing (rounder, a little darker)
  fan([0.004, -0.004], [
    [0.012, -0.002, inner],
    [0.05, -0.008, body],
    [0.07, -0.03, mixC(body, spot, 0.35)],
    [0.06, -0.055, mixC(body, edge, 0.55)],
    [0.03, -0.062, edge],
    [0.008, -0.035, inner],
  ], inner);
  // half of the slim dark body
  const ink = mixC(INK, edge, 0.2);
  const r0 = b.addVertex(0, 0.002, 0.035, 0, 1, 0, 0.5, 1, ink);
  const r1 = b.addVertex(0.006 * side, 0.002, 0.0, 0, 1, 0, 0.5, 1, ink);
  const r2 = b.addVertex(0, 0.002, -0.04, 0, 1, 0, 0.5, 1, ink);
  const r3 = b.addVertex(0, 0.006, 0.0, 0, 1, 0, 0.5, 1, ink);
  if (side > 0) { b.triangle(r0, r1, r3); b.triangle(r3, r1, r2); } else { b.triangle(r0, r3, r1); b.triangle(r3, r2, r1); }
  return b;
}

// ------------------------------------------------------------------------------------------------
// Drifting leaf (wave 2 M4): one flat leaf, ~12 cm (storybook scale), lighter midrib; flat in XZ, tip at +Z.
// variant 0 = fresh green, 1 = sun-yellowed
// ------------------------------------------------------------------------------------------------
export function buildDriftLeaf(variant: number): MeshBuilder {
  const b = new MeshBuilder();
  const body = variant === 0 ? mixC(GREEN.light, GREEN.warm, 0.35) : mixC(GREEN.warm, GOLD, 0.45);
  const edge = variant === 0 ? mixC(GREEN.mid, GREEN.light, 0.4) : mixC(GREEN.warm, GOLD_DEEP, 0.35);
  const rib = mixC(body, CREAM, 0.35);
  const L = 0.12;
  // half outline from the stalk (z = -L/2) to the tip (z = +L/2): (z, half-width)
  const prof: [number, number][] = [[-0.5, 0.0], [-0.36, 0.16], [-0.15, 0.27], [0.08, 0.27], [0.28, 0.19], [0.44, 0.08], [0.5, 0]];
  const ribIdx: number[] = [];
  const left: number[] = [];
  const right: number[] = [];
  for (const [zz, hw] of prof) {
    ribIdx.push(b.addVertex(0, 0.004 * Math.sin(Math.PI * (zz + 0.5)), zz * L, 0, 1, 0, 0.5, 1, rib));
    left.push(b.addVertex(-hw * L, 0, zz * L, 0, 1, 0, 0.5, 1, hw > 0 ? edge : rib));
    right.push(b.addVertex(hw * L, 0, zz * L, 0, 1, 0, 0.5, 1, hw > 0 ? edge : rib));
  }
  // body colour between the rib and the edge: one inner ring at 55 % width
  const inL: number[] = [];
  const inR: number[] = [];
  for (const [zz, hw] of prof) {
    inL.push(b.addVertex(-hw * L * 0.55, 0.002, zz * L, 0, 1, 0, 0.5, 1, body));
    inR.push(b.addVertex(hw * L * 0.55, 0.002, zz * L, 0, 1, 0, 0.5, 1, body));
  }
  for (let i = 0; i < prof.length - 1; i++) {
    b.quad(ribIdx[i], inL[i], inL[i + 1], ribIdx[i + 1]);
    b.quad(inL[i], left[i], left[i + 1], inL[i + 1]);
    b.quad(ribIdx[i], ribIdx[i + 1], inR[i + 1], inR[i]);
    b.quad(inR[i], inR[i + 1], right[i + 1], right[i]);
  }
  return b;
}

// ------------------------------------------------------------------------------------------------
// Draped grass (cliff lip, wave 2 M4): a fringe of long blades rooted just inside a rock edge (local x <= 0) that
// rise a little, arch out over the edge (+X) and hang down the rock face. uv.y = 0 root .. 1 tip as usual, so the
// tips sway in the wind and take the tip glow.
// ------------------------------------------------------------------------------------------------
export function buildDrape(seed: number): MeshBuilder {
  const r = makeRng(seed);
  const b = new MeshBuilder();
  const n = r.int(10, 13);
  const root = scaleC(GREEN.deep, 0.5);
  const SEG = 6;
  for (let i = 0; i < n; i++) {
    const z0 = (i / (n - 1) - 0.5) * 0.5 + r.spread(0.04);
    const x0 = r.range(-0.12, 0.0);
    const az = r.spread(0.38);
    const ca = Math.cos(az), sa = Math.sin(az);
    const L = r.range(0.38, 0.72);
    const th0 = r.range(0.35, 0.8);
    const th1 = r.range(-1.4, -1.05);
    const w0 = r.range(0.03, 0.045);
    const top = r.chance(0.35) ? mixC(GREEN.light, GREEN.tip, r.range(0.2, 0.6)) : mixC(GREEN.mid, GREEN.light, r.range(0.3, 0.9));
    const col = ramp([[0, root], [0.3, GREEN.deep], [0.7, GREEN.mid], [1, top]]);
    const nl = Math.hypot(0.35, 1);
    const nx = (0.35 * ca) / nl, ny = 1 / nl, nz = (0.35 * sa) / nl;
    const twist = r.spread(0.35);
    let px = x0, py = 0, pz = z0;
    const rows: number[] = [];
    for (let k = 0; k <= SEG; k++) {
      const t = k / SEG;
      if (k > 0) {
        const th = th0 + (th1 - th0) * Math.pow((k - 0.5) / SEG, 1.25);
        const step = L / SEG;
        px += Math.cos(th) * ca * step;
        py += Math.sin(th) * step;
        pz += Math.cos(th) * sa * step;
      }
      const sx = -sa * Math.cos(twist), sy = Math.sin(twist) * 0.3, sz = ca * Math.cos(twist);
      const hw = (w0 * Math.pow(1 - t, 0.7) * (t < 0.12 ? 0.75 + 2.1 * t : 1)) / 2;
      const c = col(t);
      if (k === SEG) {
        rows.push(b.addVertex(px, py, pz, nx, ny, nz, 0.5, t, c));
      } else {
        rows.push(b.addVertex(px - sx * hw, py - sy * hw, pz - sz * hw, nx, ny, nz, 0, t, c));
        b.addVertex(px + sx * hw, py + sy * hw, pz + sz * hw, nx, ny, nz, 1, t, c);
      }
    }
    for (let k = 0; k < SEG; k++) {
      const a0 = rows[k];
      const c0 = rows[k + 1];
      if (k === SEG - 1) b.triangle(a0, a0 + 1, c0);
      else b.quad(a0, a0 + 1, c0 + 1, c0);
    }
  }
  return b;
}

// ------------------------------------------------------------------------------------------------
// (wave 5, nature 6) Updraft plume grass for the F2 lip band (MeadowGroundCover section 13): tall thin straw stems,
// each ending in a long silky seed plume (feather grass) that streams toward local +X, plus a few arching basal
// leaves. The section turns local +X downwind (inland at the west lip), so the whole clump reads as grass combed
// over by the updraft. Plumes are two crossed soft strips at full bend weight (uv.y = 1): they sway with the stem
// tops and take the tip glow and the gust sheen. (Three 1.5 cm awns per plume vanish past ~8 m: two 3-4 cm strips.)
// ------------------------------------------------------------------------------------------------
export function buildPlumeGrass(seed: number): MeshBuilder {
  const r = makeRng(seed);
  const b = new MeshBuilder();
  const root = scaleC(GREEN.deep, 0.42);
  const stems = 11;
  for (let i = 0; i < stems; i++) {
    const a = (i / stems) * Math.PI * 2 + r.spread(0.6);
    const rr = 0.12 * Math.sqrt(r.range(0.05, 1));
    const x = Math.cos(a) * rr, z = Math.sin(a) * rr;
    const ripe = r.range(0, 1);
    const spec: BladeSpec = {
      x, z,
      h: r.range(0.6, 0.95),
      w: r.range(0.01, 0.014),
      lean: r.range(0.12, 0.34),
      // most stems bow downwind (local +X), a few stand off it
      dir: r.spread(1.1),
      twist: r.spread(0.8),
      segs: 5,
      tipWidth: 0.6,
      color: ramp([
        [0, root],
        [0.3, GREEN.deep],
        [0.65, mixC(GREEN.mid, GREEN.warm, 0.6)],
        [1, mixC(GREEN.warm, WOOD_PALE, 0.45 + 0.4 * ripe)],
      ]),
      radial: 0.35,
    };
    addBlade(b, spec);
    // the plume: a nodding feather that continues the stem and turns downwind and down over its length
    const p = bladePoint(spec, 1);
    const q = bladePoint(spec, 0.9);
    let dx = p[0] - q[0], dy = p[1] - q[1], dz = p[2] - q[2];
    const dl = Math.hypot(dx, dy, dz) || 1;
    dx /= dl; dy /= dl; dz /= dl;
    const sway = r.spread(0.45);
    let ex = Math.cos(sway) * 0.8, ey = -0.6, ez = Math.sin(sway) * 0.8;
    const el = Math.hypot(ex, ey, ez);
    ex /= el; ey /= el; ez /= el;
    const len = r.range(0.18, 0.26);
    const nod = r.range(0.35, 0.6);
    const W = r.range(0.03, 0.042);
    const col = ramp([
      [0, mixC(GOLD_DEEP, WOOD_PALE, 0.5)],
      [0.4, mixC(GOLD, CREAM, 0.35 + 0.25 * ripe)],
      [1, mixC(CREAM, [1, 1, 1, 1], 0.25)],
    ]);
    // side of strip 1: level, across the downwind direction
    const s1x = -ez, s1z = ex;
    const s1l = Math.hypot(s1x, s1z) || 1;
    const SEG = 5;
    let cx = p[0], cy = p[1], cz = p[2];
    const centre: [number, number, number, number, number, number][] = [];
    for (let k = 0; k <= SEG; k++) {
      const t = k / SEG;
      const w = Math.min(1, nod * t * 1.6);
      let tx = dx + (ex - dx) * w, ty = dy + (ey - dy) * w, tz = dz + (ez - dz) * w;
      const tl = Math.hypot(tx, ty, tz) || 1;
      tx /= tl; ty /= tl; tz /= tl;
      centre.push([cx, cy, cz, tx, ty, tz]);
      cx += tx * (len / SEG);
      cy += ty * (len / SEG);
      cz += tz * (len / SEG);
    }
    // two crossed soft strips: level across the wind, and across that and the plume
    for (let strip = 0; strip < 2; strip++) {
      const rows: number[] = [];
      for (let k = 0; k <= SEG; k++) {
        const t = k / SEG;
        const [px, py, pz, tx, ty, tz] = centre[k];
        let sx = s1x / s1l, sy = 0, sz = s1z / s1l;
        if (strip === 1) {
          const ax = sx, az = sz;
          sx = ty * az;
          sy = tz * ax - tx * az;
          sz = -ty * ax;
          const sl = Math.hypot(sx, sy, sz) || 1;
          sx /= sl; sy /= sl; sz /= sl;
        }
        const hw = 0.5 * W * Math.pow(Math.sin(Math.PI * Math.min(1, 0.1 + 0.9 * t)), 1.1) + 0.001;
        const n = clumpNormal(px, pz, spec.dir, 0.4);
        const c = col(t);
        rows.push(b.addVertex(px - sx * hw, py - sy * hw, pz - sz * hw, n[0], n[1], n[2], 0, 1, c));
        b.addVertex(px + sx * hw, py + sy * hw, pz + sz * hw, n[0], n[1], n[2], 1, 1, c);
      }
      for (let k = 0; k < SEG; k++) b.quad(rows[k], rows[k] + 1, rows[k + 1] + 1, rows[k + 1]);
    }
  }
  // arching basal leaves
  for (let i = 0; i < 4; i++) {
    const a = r.range(0, Math.PI * 2);
    addBlade(b, {
      x: Math.cos(a) * 0.05, z: Math.sin(a) * 0.05,
      h: r.range(0.3, 0.46),
      w: r.range(0.022, 0.03),
      lean: r.range(0.6, 0.85),
      dir: a,
      twist: r.spread(0.4),
      segs: 3,
      color: ramp([
        [0, root],
        [0.3, GREEN.deep],
        [0.75, mixC(GREEN.mid, GREEN.warm, 0.5)],
        [1, mixC(GREEN.warm, WOOD_PALE, 0.35)],
      ]),
    });
  }
  return b;
}
