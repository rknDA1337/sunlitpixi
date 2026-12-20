import type { Material3D, ShaderBit } from '@pixi/3d';
import type { Texture } from 'pixi.js';
import { makeCanvasTexture } from '../../geometry/kit/index.ts';
import { CLIFF_LIP_CAPS, CLIFF_LIP_CROWNS } from '../../world/meadow/foliage/cliffLipData';
import { SLICE } from './sliceFlag';

/**
 * natRim (owner: nature-8, wave 8, Neon j3 nature-8 #2): with natStrata on, the hard line where the flat turf caps of the
 * cliff lip meet the rock bevel shows (windsock, F2). A weathered, mossy band on the outer edge of each cap: olive moss
 * on the cap's last 15-25 cm (width warped by noise, so it is no second clean line), weathered grey-green rock on the
 * bevel, and a little moss creeping 15-40 cm down over the rim. Colours derive from the surface under them (value = its
 * luma, hue = a share of the band hue), so the band sits in the painted light.
 * The caps are large flat polygons (no inner vertices), so the shader cannot know the distance to the rim from the mesh:
 * a CPU texture over the lip (NR_RES_M m per texel) holds, per xz, the signed distance to the nearest cap rim (the
 * cap footprint polygons of cliffLipData.ts: their outline is the foot of the bevel, ~5 cm outside the flat top) and
 * that cap's top y; caps overlap in xz at different heights, so the shader gates the band by the fragment's height
 * against that cap's top.
 * Lip material only (natCliff.ts, label 'meadow-cliff-lip'), after natCliffCap. Default ON in the slice (Neon j3 round);
 * `?natRim=0` = off (no bit, no texture). Dev handle `__natRim({...})`.
 */
export const NAT_RIM_ON =
  SLICE.on && !(typeof location !== 'undefined' && new URLSearchParams(location.search).get('natRim') === '0');

type Season = 'summer' | 'autumn';

export interface NatRimLook {
  /** band amount, inner width min / max (m, from the bevel foot; noise warped), drape depth below the cap top (m) */
  amount: number;
  w0: number;
  w1: number;
  drape: number;
  /** moss (inner band): hue (display hex), hue share, value x the surface luma; weathered rock (bevel): same */
  mossCol: number;
  mossShare: number;
  mossVal: number;
  rockCol: number;
  rockShare: number;
  rockVal: number;
  /** noise scale of the width warp and the moss break-up (per m) */
  noise: number;
}

// r1 (08:4x): Neon j3 #6E7A40 -> #5E625A as hue shares, not pasted colours; r2 (09:1x): r1 read faint (mean diff 1.0):
// darker, more of the band hue
export const NAT_RIM: Record<Season, NatRimLook> = {
  summer: { amount: 1, w0: 0.15, w1: 0.3, drape: 0.35, mossCol: 0x6e7a40, mossShare: 0.8, mossVal: 0.72, rockCol: 0x5e625a, rockShare: 0.65, rockVal: 0.82, noise: 2.6 },
  autumn: { amount: 1, w0: 0.15, w1: 0.3, drape: 0.35, mossCol: 0x7a7444, mossShare: 0.7, mossVal: 0.78, rockCol: 0x66645a, rockShare: 0.6, rockVal: 0.85, noise: 2.6 },
};

/** texel size (m), distance range (+-, m), cap y range */
const NR_RES_M = 0.05;
const NR_RANGE = 0.5;
const NR_Y0 = -3;
const NR_Y1 = 1.5;
const NR_PAD = 0.7;

interface RimTex {
  tex: Texture;
  /** world xz -> layer uv: (1 / width m, 1 / depth m, -x0 / width, -z0 / depth) */
  map: [number, number, number, number];
  /** layer count, half a texel in layer u */
  layers: number;
  halfU: number;
}
let rimTex: RimTex | null = null;

type Poly = readonly (readonly [number, number])[];

function inPoly(px: number, pz: number, poly: Poly): boolean {
  let inside = false;
  for (let i = 0, n = poly.length; i < n; i++) {
    const [ax, az] = poly[i];
    const [bx, bz] = poly[(i + 1) % n];
    if (az > pz !== bz > pz && px < ((bx - ax) * (pz - az)) / (bz - az) + ax) inside = !inside;
  }
  return inside;
}

function edgeDist(px: number, pz: number, poly: Poly): number {
  let d2 = Infinity;
  for (let i = 0, n = poly.length; i < n; i++) {
    const [ax, az] = poly[i];
    const [bx, bz] = poly[(i + 1) % n];
    const ex = bx - ax, ez = bz - az;
    const t = Math.max(0, Math.min(1, ((px - ax) * ex + (pz - az) * ez) / (ex * ex + ez * ez)));
    const dx = px - ax - t * ex, dz = pz - az - t * ez;
    d2 = Math.min(d2, dx * dx + dz * dz);
  }
  return Math.sqrt(d2);
}

function signedDist(px: number, pz: number, poly: Poly): number {
  const d = edgeDist(px, pz, poly);
  return inPoly(px, pz, poly) ? d : -d;
}

/** distance between two cap footprints (0 when they overlap) */
function polyDist(a: Poly, b: Poly): number {
  if (a.some(([x, z]) => inPoly(x, z, b)) || b.some(([x, z]) => inPoly(x, z, a))) return 0;
  return Math.min(...a.map(([x, z]) => edgeDist(x, z, b)), ...b.map(([x, z]) => edgeDist(x, z, a)));
}

/**
 * The rim texture (built once): NR_LAYERS layers side by side (u = (layer + local u) / layers). The caps are coloured
 * greedily so that two caps within 2 x NR_RANGE + 0.1 m never share a layer: inside one layer a texel sees at most one
 * cap rim so bilinear filtering never mixes two separate caps across layer seams.
 * r = signed distance to that cap's rim ((d + RANGE) / 2 RANGE; inside > 0.5), g = its top y ((y - Y0) / (Y1 - Y0)),
 * b = 1 where a cap is within RANGE (0 = none).
 */
function buildRimTex(): RimTex {
  const caps = [...CLIFF_LIP_CAPS, ...CLIFF_LIP_CROWNS];
  const n = caps.length;
  const adj = caps.map((a, i) => caps.map((b, j) => (i !== j && polyDist(a[1], b[1]) < 2 * NR_RANGE + 0.1 ? j : -1)).filter((j) => j >= 0));
  const order = [...Array(n).keys()].sort((p, q) => adj[q].length - adj[p].length || p - q);
  const layerOf = new Array<number>(n).fill(-1);
  for (const i of order) {
    let c = 0;
    while (adj[i].some((j) => layerOf[j] === c)) c++;
    layerOf[i] = c;
  }
  const layers = Math.max(...layerOf) + 1;
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const [, poly] of caps) {
    for (const [x, z] of poly) {
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z);
    }
  }
  x0 -= NR_PAD; x1 += NR_PAD; z0 -= NR_PAD; z1 += NR_PAD;
  const W = Math.ceil((x1 - x0) / NR_RES_M), H = Math.ceil((z1 - z0) / NR_RES_M);
  const TW = W * layers;
  const sd = new Float32Array(TW * H).fill(NaN);
  const cy = new Float32Array(TW * H);
  caps.forEach(([y, poly], c) => {
    const L = layerOf[c];
    let px0 = Infinity, px1 = -Infinity, pz0 = Infinity, pz1 = -Infinity;
    for (const [x, z] of poly) {
      px0 = Math.min(px0, x); px1 = Math.max(px1, x); pz0 = Math.min(pz0, z); pz1 = Math.max(pz1, z);
    }
    const i0 = Math.max(0, Math.floor((px0 - NR_RANGE - x0) / NR_RES_M)), i1 = Math.min(W - 1, Math.ceil((px1 + NR_RANGE - x0) / NR_RES_M));
    const j0 = Math.max(0, Math.floor((pz0 - NR_RANGE - z0) / NR_RES_M)), j1 = Math.min(H - 1, Math.ceil((pz1 + NR_RANGE - z0) / NR_RES_M));
    for (let j = j0; j <= j1; j++) {
      const z = z0 + (j + 0.5) * NR_RES_M;
      for (let i = i0; i <= i1; i++) {
        const d = signedDist(x0 + (i + 0.5) * NR_RES_M, z, poly);
        if (d < -NR_RANGE) continue;
        const k = j * TW + L * W + i;
        // (same-layer caps are > 1.1 m apart; a crown inside a cap would share it: the higher one wins)
        if (Number.isNaN(sd[k]) || y > cy[k]) {
          sd[k] = d;
          cy[k] = y;
        }
      }
    }
  });
  const tex = makeCanvasTexture(
    TW,
    H,
    (ctx) => {
      const img = ctx.createImageData(TW, H);
      const px = img.data;
      for (let k = 0; k < TW * H; k++) {
        const ok = !Number.isNaN(sd[k]);
        px[k * 4] = ok ? Math.round(Math.max(0, Math.min(1, (sd[k] + NR_RANGE) / (2 * NR_RANGE))) * 255) : 0;
        px[k * 4 + 1] = ok ? Math.round(Math.max(0, Math.min(1, (cy[k] - NR_Y0) / (NR_Y1 - NR_Y0))) * 255) : 0;
        px[k * 4 + 2] = ok ? 255 : 0;
        px[k * 4 + 3] = 255;
      }
      ctx.putImageData(img, 0, 0);
    },
    { repeat: false, mipmaps: false, label: 'nat-rim' },
  );
  const w = W * NR_RES_M, h = H * NR_RES_M;
  return { tex, map: [1 / w, 1 / h, -x0 / w, -z0 / h], layers, halfU: 0.5 / W };
}

/** max layers the shader unrolls (the colouring needs 5 for the current caps) */
const NR_MAX_LAYERS = 6;

function layerWgsl(L: number): string {
  return `
    {
      let nrU = vec2<f32>((${L.toFixed(1)} + clamp(nrUv.x, material.nrLay.y, 1.0 - material.nrLay.y)) / material.nrLay.x, nrUv.y);
      let nrT = sampleNrTex(nrU);
      let nrD = (nrT.r * 2.0 - 1.0) * ${NR_RANGE.toFixed(3)};
      let nrDy = input.vPosition.y - mix(${NR_Y0.toFixed(2)}, ${NR_Y1.toFixed(2)}, nrT.g);
      let nrInner = 1.0 - smoothstep(nrW * 0.45, nrW, nrD + (nrN2 - 0.5) * 0.06);
      let nrOuter = smoothstep(-0.45, -0.2, nrD);
      let nrY = smoothstep(-material.nrBand.w, -material.nrBand.w * 0.4, nrDy) * (1.0 - smoothstep(0.06, 0.14, nrDy));
      let nrKl = nrInner * nrOuter * nrY * step(0.5, nrT.b) * step(${L.toFixed(1)}, material.nrLay.x - 0.5);
      if (nrKl > nrK) {
        nrK = nrKl;
        nrDk = nrD;
      }
    }`;
}

export const natRimBit: ShaderBit = {
  name: 'natRim',
  textures: ['nrTex'],
  bindings: {
    material: {
      nrMap: 'vec4<f32>', // world xz -> layer uv
      nrLay: 'vec4<f32>', // (layers, half texel u, -, -)
      nrBand: 'vec4<f32>', // (amount, width min, width max, drape depth)
      nrMoss: 'vec4<f32>', // (moss hue rgb at luma 1, share)
      nrRock: 'vec4<f32>', // (weathered rock hue rgb at luma 1, share)
      nrVal: 'vec4<f32>', // (moss value, rock value, noise scale, -)
    },
  },
  gpu: {
    fragment: {
      material: /* wgsl */ `
  {
    // natRim (nature-8): weathered mossy band on the cap rims of the cliff lip (one texture layer per cap colour)
    let nrUv = input.vPosition.xz * material.nrMap.xy + material.nrMap.zw;
    let nrIn = step(0.0, nrUv.x) * step(nrUv.x, 1.0) * step(0.0, nrUv.y) * step(nrUv.y, 1.0);
    let nrP = input.vPosition * material.nrVal.z;
    let nrN1 = noNoiseR(nrP);
    let nrN2 = noNoiseR(nrP * 3.7 + vec3<f32>(4.1, 2.3, 7.9));
    // inner edge warped (no second clean line)
    let nrW = 0.05 + mix(material.nrBand.y, material.nrBand.z, nrN1);
    var nrK = 0.0;
    var nrDk = 0.0;
${Array.from({ length: NR_MAX_LAYERS }, (_, L) => layerWgsl(L)).join('')}
    nrK *= nrIn * material.nrBand.x;
    let nrD = nrDk;
    // moss on the top part, weathered grey-green on the bevel / drape (by the distance and a break-up noise)
    let nrMossT = smoothstep(-0.02, 0.1, nrD) * smoothstep(0.3, 0.6, nrN2 * 0.6 + nrN1 * 0.4 + 0.15);
    let nrMossT2 = max(nrMossT, (1.0 - smoothstep(-0.25, 0.02, nrD)) * smoothstep(0.55, 0.75, nrN2) * 0.8);
    let nrL = dot(albedo, vec3<f32>(0.2126, 0.7152, 0.0722));
    let nrHue0 = albedo / max(nrL, 1e-4);
    let nrMoss = mix(nrHue0, material.nrMoss.rgb, material.nrMoss.w) * (nrL * material.nrVal.x * (0.85 + 0.3 * nrN2));
    let nrRock = mix(nrHue0, material.nrRock.rgb, material.nrRock.w) * (nrL * material.nrVal.y * (0.9 + 0.2 * nrN1));
    albedo = mix(albedo, mix(nrRock, nrMoss, nrMossT2), nrK);
    roughness = mix(roughness, 0.95, nrK);
  }
`,
    },
    header: /* wgsl */ `
fn noHashR(p: vec3<f32>) -> f32 {
  var q = fract(p * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
fn noNoiseR(p: vec3<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let a = mix(mix(noHashR(i), noHashR(i + vec3<f32>(1.0, 0.0, 0.0)), u.x), mix(noHashR(i + vec3<f32>(0.0, 1.0, 0.0)), noHashR(i + vec3<f32>(1.0, 1.0, 0.0)), u.x), u.y);
  let b = mix(mix(noHashR(i + vec3<f32>(0.0, 0.0, 1.0)), noHashR(i + vec3<f32>(1.0, 0.0, 1.0)), u.x), mix(noHashR(i + vec3<f32>(0.0, 1.0, 1.0)), noHashR(i + vec3<f32>(1.0, 1.0, 1.0)), u.x), u.y);
  return mix(a, b, u.z);
}
`,
  },
};

function hueAtLuma1(hex: number): [number, number, number] {
  const f = (v: number): number => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  const c: [number, number, number] = [f(((hex >> 16) & 255) / 255), f(((hex >> 8) & 255) / 255), f((hex & 255) / 255)];
  const l = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  return [c[0] / l, c[1] / l, c[2] / l];
}

const look: NatRimLook = { ...(NAT_RIM[SLICE.season as Season] ?? NAT_RIM.summer) };

function write(m: Material3D): void {
  m.data.nrMap = [...rimTex!.map];
  m.data.nrLay = [rimTex!.layers, rimTex!.halfU, 0, 0];
  m.data.nrBand = [look.amount, look.w0, look.w1, look.drape];
  m.data.nrMoss = [...hueAtLuma1(look.mossCol), look.mossShare];
  m.data.nrRock = [...hueAtLuma1(look.rockCol), look.rockShare];
  m.data.nrVal = [look.mossVal, look.rockVal, look.noise, 0];
}

/** The rim texture for the lip material's extraTextures (built once). */
export function natRimTexture(): Texture {
  rimTex ??= buildRimTex();
  return rimTex.tex;
}

/** Writes the band data on the lip material + the dev handle. */
export function natRimRegister(m: Material3D): void {
  natRimTexture();
  write(m);
  const g = globalThis as unknown as Record<string, unknown>;
  g.__natRimMat = m;
  g.__natRim = (p: Partial<NatRimLook> = {}) => {
    Object.assign(look, p);
    write(m);
    m.update?.();
    return { ...look };
  };
}
