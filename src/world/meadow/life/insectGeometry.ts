import { MeshBuilder, hexToLinear, type RGBA } from '../../../geometry/kit/index.ts';
import { LIFE_BUTTERFLIES, lifeStyle } from './lifeHabitats';

/**
 * sim-10 (camera-wake insects, render half; r6 = Neon insects round 2): one merged mesh for all 168 GPU butterflies.
 * Each butterfly is two sculpted wing halves (forewing + hindwing lobes, a slim dark body) in wing-pair space, in one of
 * four bold storybook palettes (lifeStyle(id), the same as lifeHabitats): a saturated inner field, a dark outer margin,
 * a pale spot. uv.x = agent id + 0.25 (right half) or + 0.75 (left half) tells the vertex stage (lifeRenderBit.ts) which
 * agent and which side; uv.y = 0 at the wing root .. 0.74 (inner ring) .. 1 at the margin (the fragment draws the ink
 * border from it, the vertex stage lags the tips), -1 on the body. Two padding vertices in one degenerate triangle give
 * the mesh the meadow's world bounds (the vertex stage places everything, so the rest shape alone would be culled).
 */
export const LIFE_BOUNDS = { min: [-48, -26, -52] as const, max: [66, 24, 62] as const };

const L = (hex: number): RGBA => hexToLinear(hex);
const mixC = (a: RGBA, b: RGBA, t: number): RGBA => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t, 1];

/** Monarch flame, morpho azure, saffron brimstone, swallowtail ivory and ink. */
const BOLD_STYLES = [
  { root: L(0xd9380c), body: L(0xff6218), mid: L(0xff9b26), edge: L(0x1b1410), spot: L(0xfff4dc) },
  { root: L(0x1e50cc), body: L(0x2884ff), mid: L(0x5cc8ff), edge: L(0x1a172c), spot: L(0xeef6ff) },
  { root: L(0xe07810), body: L(0xffc61c), mid: L(0xffe048), edge: L(0x2a1b10), spot: L(0xfff6d8) },
  { root: L(0xffe49c), body: L(0xfff2d2), mid: L(0xfff8e8), edge: L(0x1a1410), spot: L(0xe84228) },
] as const;

function buildBoldWing(style: number, side: 1 | -1): MeshBuilder {
  const st = BOLD_STYLES[style % BOLD_STYLES.length];
  const b = new MeshBuilder();
  // one lobe: a fan from the root to an inner ring (76 %, the field colour) and a band out to the margin (edge colour)
  const addLobe = (base: [number, number], pts: [number, number, RGBA, RGBA][]): void => {
    const c0 = b.addVertex(base[0] * side, 0, base[1], 0, 1, 0, 0, 0, st.root);
    const inner = b.vertexCount;
    for (const [x, z, ci] of pts) {
      const ix = base[0] + (x - base[0]) * 0.76;
      const iz = base[1] + (z - base[1]) * 0.76;
      b.addVertex(ix * side, 0.004 * Math.abs(ix) * 8, iz, 0, 1, 0, 0, 0.74, ci);
    }
    const outer = b.vertexCount;
    for (const [x, z, , co] of pts) b.addVertex(x * side, 0.004 * Math.abs(x) * 10, z, 0, 1, 0, 0, 1, co);
    for (let i = 0; i < pts.length - 1; i++) {
      if (side > 0) {
        b.triangle(c0, inner + i + 1, inner + i);
        b.quad(inner + i, inner + i + 1, outer + i + 1, outer + i);
      } else {
        b.triangle(c0, inner + i, inner + i + 1);
        b.quad(inner + i, outer + i, outer + i + 1, inner + i + 1);
      }
    }
  };
  // forewing (0.106 m half-span before the size factor) and the rounder hindwing
  addLobe([0.004, 0.006], [
    [0.014, 0.036, st.body, st.edge],
    [0.052, 0.058, st.mid, st.edge],
    [0.086, 0.06, st.mid, st.edge],
    [0.106, 0.042, st.body, st.edge],
    [0.102, 0.02, mixC(st.body, st.spot, 0.55), mixC(st.edge, st.spot, 0.45)],
    [0.08, 0.003, st.body, st.edge],
    [0.038, -0.005, st.body, mixC(st.body, st.edge, 0.65)],
    [0.008, -0.002, st.root, st.root],
  ]);
  addLobe([0.004, -0.004], [
    [0.012, -0.002, st.root, st.root],
    [0.056, -0.008, st.body, st.edge],
    [0.078, -0.034, mixC(st.body, st.spot, 0.35), st.edge],
    [0.066, -0.064, st.mid, st.edge],
    [0.032, -0.07, st.body, st.edge],
    [0.008, -0.04, st.root, st.edge],
  ]);
  // half of the slim espresso body (uv.y = -1)
  const ink = L(0x1b1410);
  const r0 = b.addVertex(0, 0.002, 0.042, 0, 1, 0, 0, -1, ink);
  const r1 = b.addVertex(0.007 * side, 0.002, 0, 0, 1, 0, 0, -1, ink);
  const r2 = b.addVertex(0, 0.002, -0.046, 0, 1, 0, 0, -1, ink);
  const r3 = b.addVertex(0, 0.008, 0, 0, 1, 0, 0, -1, ink);
  if (side > 0) {
    b.triangle(r0, r1, r3);
    b.triangle(r3, r1, r2);
  } else {
    b.triangle(r0, r3, r1);
    b.triangle(r3, r2, r1);
  }
  return b;
}

export function buildButterflySwarm(count = LIFE_BUTTERFLIES): MeshBuilder {
  const wings = BOLD_STYLES.map((_, s) => [buildBoldWing(s, 1), buildBoldWing(s, -1)] as const);
  const b = new MeshBuilder().reserve(
    count * (wings[0][0].vertexCount + wings[0][1].vertexCount) + 4,
    count * (wings[0][0].indexCount + wings[0][1].indexCount) + 6,
  );
  for (let id = 0; id < count; id++) {
    const pair = wings[lifeStyle(id) % wings.length];
    for (let k = 0; k < 2; k++) {
      const start = b.vertexCount;
      b.append(pair[k]);
      const uv = b.uvs;
      for (let v = start; v < b.vertexCount; v++) uv[v * 2] = id + (k === 0 ? 0.25 : 0.75);
    }
  }
  // bounds padding (degenerate: two of its corners are the same vertex)
  const p0 = b.addVertex(LIFE_BOUNDS.min[0], LIFE_BOUNDS.min[1], LIFE_BOUNDS.min[2], 0, 1, 0, 0.25, 0, [1, 1, 1, 1]);
  const p1 = b.addVertex(LIFE_BOUNDS.max[0], LIFE_BOUNDS.max[1], LIFE_BOUNDS.max[2], 0, 1, 0, 0.25, 0, [1, 1, 1, 1]);
  b.triangle(p0, p0, p1);
  return b;
}
