import { Container3D, Geometry3D, Material3D, Mesh3D, type ShaderBit } from '@pixi/3d';
import { getLookTime } from '../../../look/lookClock';
import type { ToonMaterial } from '@pixi/3d/extras';
import { inkMaskBit, registerInkMaskMaterial } from '../../../look/inkMask';
import { lin } from '../../../look/palette';
import { MeshBuilder, createSimplexNoise3D, hexToLinear, makeRng, type RGBA } from '../../../geometry/kit/index.ts';
import { makeToon } from '../../../look/materials';
import { PALETTE } from '../../../look/palette';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { sampleMeadowHeight } from '../../Heightfield';
import { createPbrWaterMaterial } from '../stream/pbrWaterBit';
import { registerRefractiveMesh } from '../stream/refractiveRegistry';
import { createStreamBedMaterial } from '../stream/riverbed';
import { SPRING_SITE, STREAM_COURSE } from '../layout';
import type { BoulderSite } from './sites';

// water-9: `?water9=0` = the pre-water9 spring water + bed materials; stream/index.ts hands the legacy factories in
// (stream/w8, loaded only then) before any build call
let W8_WATER: { createPbrWaterMaterial: typeof createPbrWaterMaterial } | null = null;
let W8_BED: { createStreamBedMaterial: typeof createStreamBedMaterial } | null = null;
export function useLegacySpringWater(
  water: { createPbrWaterMaterial: typeof createPbrWaterMaterial },
  bed: { createStreamBedMaterial: typeof createStreamBedMaterial },
): void {
  W8_WATER = water;
  W8_BED = bed;
}

/**
 * Spring basin (owner: nature, wave 4 M1 item 4) at `SPRING_SITE` (layout.ts; its clearing r 2.4 is a late
 * clearing, so the lawn does not re-roll). A ring of low mossy curb stones (merged into the boulder mesh: 0 draws)
 * holds a flat disc of toon water (+1 opaque draw) a few cm above the highest ground under it: the water never
 * touches or carves the Heightfield, the curb hides the disc edge. The water is painted: a deep teal pool, two pale
 * ripple rings round the welling spring in the middle, a bright shallow band at the curb and a few sky glints.
 */

const mixC = (a: readonly number[], b: readonly number[], t: number): RGBA => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
  1,
];
const sstep = (e0: number, e1: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

/** Radius (m) of the water disc: it runs under the curb stones. */
export const SPRING_WATER_R = SPRING_SITE.r + 0.22;
/** Radius of the curb ring (stone centres). */
export const SPRING_CURB_R = SPRING_SITE.r + 0.3;

let curbCache: BoulderSite[] | null = null;

/**
 * (wave 5, stream seam) Outflow notch: the bearing of the stream's first point (`STREAM_COURSE[0]`)
 * from the spring. The curb stones within NOTCH_HALF of it are left out of the boulder mesh AFTER their rng draws
 * (springNotchStone), so the water leaves through a ~0.9 m gap between two stones; the stream (owner `stream`) starts its
 * bed there at the basin ground and its water at the pool surface.
 */
export const SPRING_OUTFLOW_A = STREAM_COURSE.length
  ? Math.atan2(STREAM_COURSE[0].z - SPRING_SITE.z, STREAM_COURSE[0].x - SPRING_SITE.x)
  : NaN;
const NOTCH_HALF = 0.4;
/**
 * True for a curb stone in the outflow notch. The list keeps EVERY stone (its readers draw rng per stone: the boulder
 * shapes, the curb-joint tufts), and the boulder mesh skips a notch stone after its draws, so nothing else re-rolls.
 */
export function springNotchStone(site: { x: number; z: number }): boolean {
  if (!Number.isFinite(SPRING_OUTFLOW_A)) return false;
  const a = Math.atan2(site.z - SPRING_SITE.z, site.x - SPRING_SITE.x);
  return Math.abs(Math.atan2(Math.sin(a - SPRING_OUTFLOW_A), Math.cos(a - SPRING_OUTFLOW_A))) < NOTCH_HALF;
}

/** The curb stones round the basin (own rng): 15 low stones (the notch ones included: see springNotchStone) and a
 *  taller mossy spring stone on the far side (-z). */
export function springCurbSites(): readonly BoulderSite[] {
  if (curbCache) return curbCache;
  const rng = makeRng(8891);
  const out: BoulderSite[] = [];
  const n = 15;
  const a0 = rng.range(0, Math.PI * 2);
  // the stones that face the F1 eye (0, 34) stay low (~0.15 m), so the water can show over them from the path
  const aF1 = Math.atan2(34 - SPRING_SITE.z, 0 - SPRING_SITE.x);
  for (let i = 0; i < n; i++) {
    const a = a0 + (i / n) * Math.PI * 2 + rng.spread(0.1);
    const big = rng() < 0.3;
    const r = big ? rng.range(0.48, 0.58) : rng.range(0.36, 0.48);
    const d = SPRING_CURB_R + rng.spread(0.08) + (big ? 0.08 : 0);
    const squash = rng.range(0.5, 0.68), moss = rng.range(0.55, 1.0);
    const facing = Math.cos(a - aF1) > Math.cos(0.95);
    out.push({
      x: SPRING_SITE.x + Math.cos(a) * d,
      z: SPRING_SITE.z + Math.sin(a) * d,
      r: facing ? Math.min(r, 0.44) : r,
      squash: facing ? 0.3 : squash,
      moss,
    });
  }
  // the spring stone the water wells beside: tall enough to read over the grass from the F1 eye
  out.push({ x: SPRING_SITE.x + 0.25, z: SPRING_SITE.z - SPRING_CURB_R - 0.35, r: 0.62, squash: 1.2, moss: 0.95 });
  curbCache = out;
  return out;
}

/** Water surface height: a few cm over the highest ground under the disc. */
export function springWaterY(): number {
  let hMax = -Infinity;
  for (let r = 0; r <= SPRING_WATER_R + 0.01; r += 0.2) {
    for (let k = 0; k < 24; k++) {
      const a = (k / 24) * Math.PI * 2;
      hMax = Math.max(hMax, sampleMeadowHeight(SPRING_SITE.x + Math.cos(a) * r, SPRING_SITE.z + Math.sin(a) * r));
    }
  }
  return hMax + 0.07;
}

/**
 * Water look (fragment, before the toon light): slow broken ripple rings travel out from the spring, grazing views
 * pick up the pale horizon (sky reflection), a soft ink rim darkens the water where it meets the curb, and the ink
 * picture turns the pool to paper. Material data: swTime (time, centre x, centre z, water radius),
 * swSky (horizon r, g, b linear, reflection strength), swInk (paper r, g, b, amount).
 */
const springWaterBit: ShaderBit = {
  name: 'springWater',
  bindings: { material: { swTime: 'vec4<f32>', swSky: 'vec4<f32>', swInk: 'vec4<f32>' } },
  gpu: {
    fragment: {
      material: /* wgsl */ `
  {
    let swP = input.vPosition.xz - material.swTime.yz;
    let swR = length(swP);
    let swRn = swR / material.swTime.w;
    let swA = atan2(swP.y, swP.x);
    let swT = material.swTime.x;
    // three slow rings at a time, each broken over part of its turn, fading out before the curb
    let swPh = fract(swR * 1.5 - swT * 0.2);
    let swBand = smoothstep(0.0, 0.05, swPh) * (1.0 - smoothstep(0.08, 0.2, swPh));
    let swBreak = smoothstep(-0.2, 0.7, sin(swA * 3.0 + swR * 2.3 - swT * 0.35));
    let swFade = smoothstep(0.08, 0.2, swRn) * (1.0 - smoothstep(0.7, 0.9, swRn));
    albedo = mix(albedo, material.swSky.rgb * 0.92, swBand * swBreak * swFade * 0.4);
    // (wave 4 M2) slow wind ripples: fine wavelets drift downwind across the pool (WIND dir 0.82, 0.57), in broken
    // patches that drift slower still; look clock, so a capture at a given look time is always the same
    let swWd = vec2<f32>(0.82, 0.57);
    let swU = dot(swP, swWd);
    let swS = dot(swP, vec2<f32>(-swWd.y, swWd.x));
    let swWave = sin(swU * 9.0 - swT * 0.9 + sin(swS * 3.1 + swT * 0.21) * 0.8);
    let swPatch = smoothstep(0.25, 0.9, sin(swU * 1.7 - swT * 0.27 + swS * 2.2) * 0.5 + 0.5);
    albedo = mix(albedo, material.swSky.rgb * 0.95, smoothstep(0.55, 0.95, swWave) * swPatch * swFade * 0.22);
    // sky reflection at grazing views (pale horizon, kept below the bloom knee)
    let swV = normalize(camera.uCameraPosition.xyz - input.vPosition);
    let swFr = pow(1.0 - clamp(swV.y, 0.0, 1.0), 3.0);
    albedo = mix(albedo, material.swSky.rgb * 0.9, swFr * material.swSky.w);
    // soft ink rim where the water meets the inner faces of the curb stones (their inner edge sits at ~0.7-0.8 R)
    albedo = albedo * (1.0 - 0.38 * smoothstep(0.64, 0.84, swRn));
    if (material.inkMask.x > 0.0 || material.inkMask.y < 1.19) {
      albedo = mix(albedo, material.swInk.rgb, inkMaskAt(input.vPosition) * material.swInk.w);
    }
  }
`,
    },
  },
};

let waterMat: ToonMaterial | null = null;
let pbrWaterMat: Material3D | null = null;
let pbrBedMat: Material3D | null = null;

export interface SeamVertex {
  x: number;
  y: number;
  z: number;
  u: number;
  fx: number;
  fz: number;
  depth: number;
  rapids: number;
}

/** Exact outflow arc vertices on the basin disc rim (u = 0 left bank .. 1 right bank), shared with ribbon.ts. */
export const SPRING_SEAM_ARC: SeamVertex[] = [];

const OUTFLOW_ACROSS = [0, 0.035, 0.1, 0.22, 0.38, 0.5, 0.62, 0.78, 0.9, 0.965, 1] as const;

/** Per frame (from the ground cover update): the ripple clock (the deterministic look clock, wave 4 M2). */
export function updateSpringWater(): void {
  const t = getLookTime();
  if (pbrWaterMat) {
    (pbrWaterMat.data.wfTime as Float32Array)[0] = t;
    pbrWaterMat.update();
  }
  if (pbrBedMat) {
    (pbrBedMat.data.sbTime as Float32Array)[0] = t;
    pbrBedMat.update();
  }
  if (!waterMat) return;
  (waterMat.data.swTime as Float32Array)[0] = t;
  waterMat.update();
}

function buildPbrSpringBasin(root: Container3D): Mesh3D {
  const basinY = springWaterY();
  const R = SPRING_WATER_R;
  const outA = Number.isFinite(SPRING_OUTFLOW_A) ? SPRING_OUTFLOW_A : 0;
  const outDirX = Math.cos(outA);
  const outDirZ = Math.sin(outA);
  const w0 = STREAM_COURSE.length ? STREAM_COURSE[0].w : 0.8;
  const halfAng = Math.asin(Math.min(0.9, (w0 * 0.5) / R));
  const aLeft = outA + halfAng;
  const aRight = outA - halfAng;

  // 1. Sculpted PBR pebbled basin floor + wet curb collar
  const bedRings = [0, 0.35, 0.75, 1.15, R, SPRING_CURB_R + 0.15, SPRING_CURB_R + 0.4];
  const BED_SEG = 44;
  const bedPos = new Float32Array((1 + (bedRings.length - 1) * BED_SEG) * 3);
  const bedNrm = new Float32Array(bedPos.length);
  const bedUv = new Float32Array((1 + (bedRings.length - 1) * BED_SEG) * 2);
  const bedCol = new Float32Array((1 + (bedRings.length - 1) * BED_SEG) * 4);
  const bedIdx: number[] = [];

  const setBedVert = (v: number, x: number, z: number, r: number, a: number) => {
    const gy = sampleMeadowHeight(x, z);
    const inNotch = Math.abs(Math.atan2(Math.sin(a - outA), Math.cos(a - outA))) < halfAng * 1.25;
    let y: number;
    if (r <= R) {
      const bowl = 0.14 * (1 - (r / R) * (r / R));
      y = Math.max(gy + 0.012, basinY - 0.035 - bowl);
    } else if (r <= SPRING_CURB_R + 0.15) {
      y = inNotch ? Math.max(gy + 0.012, basinY - 0.04) : Math.max(gy + 0.02, basinY + 0.04);
    } else {
      y = gy - 0.035;
    }
    bedPos[v * 3] = x;
    bedPos[v * 3 + 1] = y;
    bedPos[v * 3 + 2] = z;
    bedUv[v * 2] = x;
    bedUv[v * 2 + 1] = z;
    bedCol[v * 4] = r <= R ? 0.95 : 0.25;
    bedCol[v * 4 + 1] = r <= R + 0.08 ? 1.0 : 0.0;
    bedCol[v * 4 + 2] = Math.min(1, Math.max(0, (y - basinY) * 2.5 + 0.5));
    bedCol[v * 4 + 3] = 1;
  };

  setBedVert(0, SPRING_SITE.x, SPRING_SITE.z, 0, 0);
  let bv = 1;
  for (let ri = 1; ri < bedRings.length; ri++) {
    const r = bedRings[ri];
    for (let k = 0; k < BED_SEG; k++) {
      const a = (k / BED_SEG) * Math.PI * 2;
      setBedVert(bv++, SPRING_SITE.x + Math.cos(a) * r, SPRING_SITE.z + Math.sin(a) * r, r, a);
    }
  }
  for (let k = 0; k < BED_SEG; k++) {
    const j = (k + 1) % BED_SEG;
    bedIdx.push(0, 1 + j, 1 + k);
  }
  for (let ri = 1; ri < bedRings.length - 1; ri++) {
    const r0 = 1 + (ri - 1) * BED_SEG;
    const r1 = 1 + ri * BED_SEG;
    for (let k = 0; k < BED_SEG; k++) {
      const j = (k + 1) % BED_SEG;
      bedIdx.push(r0 + k, r0 + j, r1 + j, r0 + k, r1 + j, r1 + k);
    }
  }
  for (let i = 0; i < bedIdx.length; i += 3) {
    const i0 = bedIdx[i], i1 = bedIdx[i + 1], i2 = bedIdx[i + 2];
    const ax = bedPos[i1 * 3] - bedPos[i0 * 3], ay = bedPos[i1 * 3 + 1] - bedPos[i0 * 3 + 1], az = bedPos[i1 * 3 + 2] - bedPos[i0 * 3 + 2];
    const bx = bedPos[i2 * 3] - bedPos[i0 * 3], by = bedPos[i2 * 3 + 1] - bedPos[i0 * 3 + 1], bz = bedPos[i2 * 3 + 2] - bedPos[i0 * 3 + 2];
    const nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
    for (const idx of [i0, i1, i2]) {
      bedNrm[idx * 3] += nx;
      bedNrm[idx * 3 + 1] += ny;
      bedNrm[idx * 3 + 2] += nz;
    }
  }
  for (let v = 0; v < bedNrm.length / 3; v++) {
    const l = Math.hypot(bedNrm[v * 3], bedNrm[v * 3 + 1], bedNrm[v * 3 + 2]) || 1;
    bedNrm[v * 3] /= l;
    bedNrm[v * 3 + 1] /= l;
    bedNrm[v * 3 + 2] /= l;
  }
  pbrBedMat = (W8_BED?.createStreamBedMaterial ?? createStreamBedMaterial)('meadow-spring-bed'); // water-9: water9=0 = legacy
  new Mesh3D({
    geometry: new Geometry3D({ positions: bedPos, normals: bedNrm, uvs: bedUv, colors: bedCol, indices: new Uint32Array(bedIdx) }),
    material: pbrBedMat,
    castShadow: false,
    receiveShadow: true,
    label: 'meadow-spring-bed',
    parent: root,
  });

  // 2. Unified PBR water disc with exact shared outflow seam arc
  // Build ordered boundary angles from aRight -> aLeft (through outA) using OUTFLOW_ACROSS, then around the circle
  const angles: number[] = [];
  const uByAngle: number[] = [];
  for (let i = OUTFLOW_ACROSS.length - 1; i >= 0; i--) {
    const u = OUTFLOW_ACROSS[i];
    angles.push(aLeft + (aRight - aLeft) * u);
    uByAngle.push(u);
  }
  const restSpan = Math.PI * 2 - 2 * halfAng;
  const REST_SEG = 36;
  for (let k = 1; k < REST_SEG; k++) {
    angles.push(aLeft + (k / REST_SEG) * restSpan);
    uByAngle.push(-1);
  }
  const SEG = angles.length;
  const RINGS = [0, 0.18, 0.44, 0.76, 1.08, 1.36, R];
  const wb = new MeshBuilder();
  const ringIdx: number[] = [];
  SPRING_SEAM_ARC.length = 0;
  const seamMap = new Map<number, SeamVertex>();

  for (const r of RINGS) {
    ringIdx.push(wb.vertexCount);
    const segs = r === 0 ? 1 : SEG;
    for (let k = 0; k < segs; k++) {
      const a = angles[k];
      const u = uByAngle[k];
      const x = SPRING_SITE.x + Math.cos(a) * r;
      const z = SPRING_SITE.z + Math.sin(a) * r;
      const rn = r / R;
      // Smooth flow: gentle radial welling in center, curving smoothly toward outDir into the notch
      const radX = r > 1e-4 ? Math.cos(a) * 0.35 : 0;
      const radZ = r > 1e-4 ? Math.sin(a) * 0.35 : 0;
      const notchAlignment = Math.max(0, Math.cos(a - outA));
      const pull = sstep(0.15, 0.95, rn) * (0.25 + 0.75 * notchAlignment * notchAlignment);
      let fx = radX * (1 - pull) + outDirX * pull;
      let fz = radZ * (1 - pull) + outDirZ * pull;
      const fl = Math.hypot(fx, fz);
      if (fl > 1e-4) {
        fx /= fl;
        fz /= fl;
      }
      // Virtual depth: deep in pool center, shallower at curb stones, continuous across outflow throat
      const inNotch = u >= 0;
      const edgeFrac = inNotch ? Math.abs(2 * u - 1) : 1;
      const curbShallow = inNotch ? 0.42 * (1 - edgeFrac * edgeFrac) + 0.05 : 0.04;
      const vDepth = 0.82 * (1 - sstep(0.35, 1.0, rn)) + curbShallow * sstep(0.35, 1.0, rn);
      const rapids = inNotch ? sstep(0.55, 1.0, rn) * 0.22 * (1 - edgeFrac * 0.5) : 0;
      // UV in local metres so ripples/waves are uniform
      wb.addVertex(x, basinY, z, 0, 1, 0, x - SPRING_SITE.x, z - SPRING_SITE.z, [
        fx * 0.5 + 0.5,
        fz * 0.5 + 0.5,
        vDepth,
        rapids,
      ]);
      if (r === R && inNotch) {
        seamMap.set(u, { x, y: basinY, z, u, fx: outDirX, fz: outDirZ, depth: vDepth, rapids });
      }
    }
  }
  for (const u of OUTFLOW_ACROSS) {
    const sv = seamMap.get(u);
    if (sv) SPRING_SEAM_ARC.push(sv);
  }
  for (let k = 0; k < SEG; k++) {
    const j = (k + 1) % SEG;
    wb.triangle(ringIdx[0], ringIdx[1] + j, ringIdx[1] + k);
  }
  for (let ri = 1; ri < RINGS.length - 1; ri++) {
    for (let k = 0; k < SEG; k++) {
      const j = (k + 1) % SEG;
      wb.quad(ringIdx[ri] + k, ringIdx[ri] + j, ringIdx[ri + 1] + j, ringIdx[ri + 1] + k);
    }
  }

  pbrWaterMat = (W8_WATER?.createPbrWaterMaterial ?? createPbrWaterMaterial)('meadow-spring-water'); // water-9: water9=0 = legacy
  const mesh = new Mesh3D({
    geometry: wb.toGeometry(),
    material: pbrWaterMat,
    castShadow: false,
    receiveShadow: true,
    label: 'meadow-spring-water',
    parent: root,
  });
  registerRefractiveMesh(mesh);
  return mesh;
}

export function buildSpringWater(root: Container3D): Mesh3D {
  if (SLICE.on) return buildPbrSpringBasin(root);
  const nGlint = createSimplexNoise3D(8893);
  // clear spring water: teal over a mossy bed, mint shallows, pale sky in the ripples (not a saturated blue disc)
  const deep = mixC(hexToLinear(0x2f8f86), hexToLinear(PALETTE.leafDeep), 0.15);
  const mid = mixC(hexToLinear(0x5fbfae), hexToLinear(0x7fc8e0), 0.2);
  const shallow = mixC(hexToLinear(0xb2e2c6), hexToLinear(PALETTE.mossStone), 0.2);
  const ripple = mixC(hexToLinear(0xbfe3f2), hexToLinear(0xfff7e6), 0.45);
  // glints stay below the bloom knee (look-dev: HDR < 1.0)
  const glint = mixC(hexToLinear(0xfff7e6), hexToLinear(0xbfe3f2), 0.3);
  const y = springWaterY();
  const R = SPRING_WATER_R;
  // paired radii give crisp painted bands (vertex colours only blend inside a band)
  const RINGS = [0, 0.1, 0.2, 0.26, 0.31, 0.5, 0.56, 0.61, 0.85, 1.05, 1.12, 1.25, 1.4, R];
  const SEG = 40;
  const colourAt = (r: number, a: number): RGBA => {
    // deep pool, darkest just outside the spring, lighter toward the curb
    let c = mixC(deep, mid, sstep(0.2, 1.2, r) * 0.75);
    // the welling spring: a pale boil in the middle, two ripple rings round it
    c = mixC(c, ripple, (1 - sstep(0.04, 0.12, r)) * 0.85);
    const ring1 = sstep(0.22, 0.26, r) * (1 - sstep(0.31, 0.35, r));
    const ring2 = sstep(0.52, 0.56, r) * (1 - sstep(0.61, 0.66, r));
    // broken rings: each one fades out over part of its turn, so the pool is not a target
    const br1 = sstep(-0.3, 0.5, Math.sin(a * 2 + 0.7)), br2 = sstep(-0.2, 0.6, Math.sin(a * 3 - 1.3));
    c = mixC(c, ripple, ring1 * 0.6 * br1 + ring2 * 0.42 * br2);
    // bright shallow band at the curb
    c = mixC(c, shallow, sstep(1.05, 1.3, r));
    // a few sky glints: broken arcs on the far side of the pool (toward -z, the side F1 looks across)
    const g = nGlint(Math.cos(a) * 2.2, r * 3.1, Math.sin(a) * 2.2);
    const arc = sstep(0.84, 0.88, r) * (1 - sstep(1.0, 1.06, r)) * sstep(0.25, 0.45, g) * sstep(-0.2, 0.4, -Math.sin(a));
    return mixC(c, glint, arc * 0.85);
  };
  const b = new MeshBuilder();
  const rings: number[] = [];
  for (const r of RINGS) {
    rings.push(b.vertexCount);
    const segs = r === 0 ? 1 : SEG;
    for (let k = 0; k < segs; k++) {
      const a = (k / SEG) * Math.PI * 2;
      const x = SPRING_SITE.x + Math.cos(a) * r;
      const z = SPRING_SITE.z + Math.sin(a) * r;
      b.addVertex(x, y, z, 0, 1, 0, 0.5 + Math.cos(a) * r / (2 * R), 0.5 + Math.sin(a) * r / (2 * R), colourAt(r, a));
    }
  }
  // fan + quads, clockwise in (x, z) so they face +Y (same winding as the flagstones)
  for (let k = 0; k < SEG; k++) {
    const j = (k + 1) % SEG;
    b.triangle(rings[0], rings[1] + j, rings[1] + k);
  }
  for (let ri = 1; ri < RINGS.length - 1; ri++) {
    for (let k = 0; k < SEG; k++) {
      const j = (k + 1) % SEG;
      b.quad(rings[ri] + k, rings[ri] + j, rings[ri + 1] + j, rings[ri + 1] + k);
    }
  }
  const material = makeToon('stone', {
    vertexColors: true,
    outline: false,
    specularSize: 0.5,
    rimIntensity: 0,
    cloudShadows: 0.6,
    // a little own light: under the oak's shadow the pool stays clear water, not a blue hole
    emissive: { color: 0x7fd3c4, strength: 0.12 },
    extraBits: [springWaterBit, inkMaskBit],
    label: 'meadow-spring-water',
  });
  const sky = lin(0xbfe3f2);
  const paper = lin(PALETTE.paperMeadow);
  material.data.swTime = new Float32Array([0, SPRING_SITE.x, SPRING_SITE.z, R]);
  material.data.swSky = new Float32Array([sky[0], sky[1], sky[2], 0.55]);
  material.data.swInk = new Float32Array([paper[0], paper[1], paper[2], 0.85]);
  registerInkMaskMaterial(material);
  waterMat = material;
  return new Mesh3D({
    geometry: b.toGeometry(),
    material,
    castShadow: false,
    receiveShadow: true,
    label: 'meadow-spring-water',
    parent: root,
  });
}
