import type { ShaderBit } from '@pixi/3d';
import type { Texture } from 'pixi.js';
import { LIGHTS, lin } from '../palette';
import { SLICE } from './sliceFlag';

/**
 * Canopy PBR bridge (owner: nature-8, wave 8; Neon w8-j1 §2 "Canopy"). With `?slice=1` (and the sub-flag NAT_CANOPY_ON) only: the toon leaf cards get
 * shading that sits with the PBR bark instead of reading as flat cartoon discs. Flag off: every export is empty and
 * forest.ts / forestLeafBit.ts / leafAtlas.ts build the shipped canopy.
 *
 *  1. Card dome (vertex, forestLeafBit via NAT_DOME_VERT): each billboard corner tilts its normal outward along the
 *     card plane, so a card shades as a small rounded cluster (one normal per card made every card one flat value).
 *  2. Leaf micro-normal (fragment material slot, natCanopyMatBit, before celToonBit): a tangent-space normal atlas
 *     drawn with the colour atlas's leaf layout (leafAtlas.ts getLeafNormalAtlas: each leaf domed across its width and
 *     tilted on its own), on a tangent frame from screen derivatives; faded with distance. The toon bands then break
 *     leaf by leaf, and celToonBit softens them where the normal varies (fwidth(normal)).
 *  3. Back-lit translucency (post bit, natCanopyPostBit, after celToonBit's soft cap; before the ink tag):
 *     albedo x sun x tint x strength x pow(dot(-V, L), power) x a thin-shell term (crown edge on, crown body low),
 *     added with a peak limit (no pixel passes ncTr2.w: under the white-burn 1.3 and the bloom threshold 2.0). The
 *     light loop skips nDotL <= 0 (the back-lit leaves), so the term reads the sun from uniforms (tlSun, ncTr).
 *     Autumn keeps neutral transmission tint (sun luminance / sun colour) so transmitted light preserves the albedo hue.
 *     Ink picture: off (inkMaskAt), so the crown key stays exact.
 * Cores (kind 2) take none of it. Leaf cards stay out of the shadow pass. 0 extra draws (same meshes, same material).
 *
 * Uniforms (leafMat.data; run-time sweeps: globalThis.__natCanopy({ ... }) then reads back the values):
 *  ncDome  (dome tilt, -, -, -)
 *  ncMicro (strength, fade start m, fade end m, per-leaf transmission mix from the normal atlas b)
 *  ncTr    (sun x tint r, g, b (linear, x intensity), strength)
 *  ncTr2   (power, thin floor, thin power, peak limit)
 *  ncTr3   (transmitted hue rgb linear at luma 1, hue mix: summer #C8E050, autumn 0 = albedo olive-gold)
 */

/**
 * Sub-flag (nature-8, read once at boot): the canopy bridge inside the slice. Default ON with `?slice=1` (since
 * 2026-12-06 02:1x, after the first proof); `natCanopy=0` turns it off (A/B).
 */
export const NAT_CANOPY_ON =
  SLICE.on && !(typeof location !== 'undefined' && new URLSearchParams(location.search).get('natCanopy') === '0');

/**
 * natAerial (nature-9, wave 9 trailer note "meadow nature" 1; Neon j4 #2): the aerial trailer shots (classic 1.1-3.8 s,
 * firefly 1.2-10.5 s + 17.6-19.8 s) read the canopy tops as neon lime: from above every visible card is an up face in
 * the full toon sun band, and from above toward the sun the translucency adds on top. With natCanopy, summer only
 * (autumn keeps b15; `natAerial=1` forces it there for an A/B, `natAerial=0` turns it off):
 *  1. natAerialBit (post, after natCanopyPostBit): where the camera sits ABOVE a leaf (naView.xy: metres of camera
 *     height over the leaf; the aerial rays to the crowns are nearly level, so not the ray angle), on up faces (naView.zw on normal.y) and on bright pixels (naLook.xy on the lit luma), the colour
 *     moves toward a cooler leaf green (naHue, naLook.w) and loses naLook.z of its value. Eye level (camera under the
 *     crowns) never qualifies, so the hero frames (ff, classic 12-16 s) keep their light.
 *  2. Translucency gate (natCanopyPostBit, injected): seen from above, a leaf that faces the sun transmits nothing
 *     (the sun and the camera sit on the same side of it): x (1 - A x naHue.w x smoothstep(-0.1, 0.3, N.L)).
 *  3. Transmitted hue: tHue / tHueMix replace hue / hueMix, and tGlow replaces forestLeafBit's look-into-sun glow
 *     colour (tlGlow, shipped leafWarm): cooler, less acid (the backlit stream flight and the birch).
 * Ink picture: off (inkMaskAt). 0 draws, same material.
 */
export const NAT_AERIAL_ON = (() => {
  if (!NAT_CANOPY_ON) return false;
  const q = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('natAerial') : null;
  if (q === '0') return false;
  return q === '1' || SLICE.season !== 'autumn';
})();

type Season = 'summer' | 'autumn';

export interface NatCanopyLook {
  dome: number;
  micro: number;
  microFade: readonly [number, number];
  trans: number;
  transPow: number;
  thinFloor: number;
  thinPow: number;
  peak: number;
  /** Transmission tint (summer); autumn is hue-neutral (see header). */
  tint: readonly [number, number, number];
  /** Per-leaf transmission from the leaf normal atlas b (thick leaves stay dark), 0..1 (ncMicro.w). */
  leafVar: number;
  /** Transmitted hue (sRGB hex) and its mix over the albedo hue (0 = albedo hue). */
  hue: number;
  hueMix: number;
  /** The shipped warm look-into-sun albedo mix in forestLeafBit (tlSun.w; shipped 1.6). */
  oldTrans: number;
  /** natAerial (see NAT_AERIAL_ON): camera-above-leaf ramp in m (start, full), up-face ramp on normal.y (start, full). */
  aView: readonly [number, number, number, number];
  /** natAerial: lit luma ramp (linear, start, full). */
  aLum: readonly [number, number];
  /** natAerial: value loss on the qualifying pixels (0..1). */
  aDamp: number;
  /** natAerial: cool top hue (sRGB hex) and its mix. */
  aHue: number;
  aHueMix: number;
  /** natAerial: translucency gate strength from above on sun-facing leaves (0..1). */
  aGate: number;
  /** natAerial: transmitted hue (sRGB hex) and mix, in place of hue / hueMix. */
  tHue: number;
  tHueMix: number;
  /** natAerial: forestLeafBit's warm look-into-sun glow colour tlGlow (sRGB hex; shipped PALETTE.leafWarm). */
  tGlow: number;
}

export const NAT_CANOPY: Record<Season, NatCanopyLook> = {
  // Summer canopy calibration (trans 0.8, pow 2.0, thinFloor 0.45, peak 1.25, #C8E050 @ 0.7, leafVar from atlas b)
  // plus natAerial (aView camera-height gating, damp 0.28, cool top hue #6FAE58 @ 0.85, #9CCC6A warm glow).
  summer: { dome: 0.8, micro: 1.0, microFade: [18, 46], trans: 0.8, transPow: 2.0, thinFloor: 0.45, thinPow: 1.5, peak: 1.25, tint: [1, 1, 1], hue: 0xc8e050, hueMix: 0.7, leafVar: 1, oldTrans: 0.6, aView: [0, 2.5, 0.1, 0.5], aLum: [0.12, 0.4], aDamp: 0.28, aHue: 0x6fae58, aHueMix: 0.85, aGate: 1.0, tHue: 0x98cc70, tHueMix: 0.8, tGlow: 0x9ccc6a },
  autumn: { dome: 0.8, micro: 1.0, microFade: [18, 46], trans: 0.8, transPow: 2.0, thinFloor: 0.45, thinPow: 1.5, peak: 1.25, tint: [1, 1, 1], hue: 0xc8e050, hueMix: 0, leafVar: 1, oldTrans: 0.6, aView: [0, 2.5, 0.1, 0.5], aLum: [0.12, 0.4], aDamp: 0.28, aHue: 0x6fae58, aHueMix: 0.85, aGate: 1.0, tHue: 0x98cc70, tHueMix: 0.8, tGlow: 0x9ccc6a },
};

/** forestLeafBit binding (slice only). */
export const NAT_DOME_BINDING: Record<string, 'vec4<f32>'> = NAT_CANOPY_ON ? { ncDome: 'vec4<f32>' } : {};

/**
 * forestLeafBit vertex afterTransform, after its worldNormal line (slice only). Uses its locals tlRight, tlUp, tlOx,
 * tlOy, tlHalf, tlCardK, tlBack: the corner's unit offset in the card plane tilts the shared card normal.
 */
export const NAT_DOME_VERT = NAT_CANOPY_ON
  ? /* wgsl */ `
        let ncCorner = (tlRight * tlOx + tlUp * tlOy) / max(tlHalf, 1e-4);
        worldNormal = normalize(worldNormal + ncCorner * material.ncDome.x * tlCardK * (1.0 - tlBack));
`
  : '';

/** Leaf micro-normal (material slot, before celToonBit). Needs forestLeafBit (input.tlLeaf). */
const natCanopyMatBit: ShaderBit = {
  name: 'natCanopyMicro',
  textures: ['natLeafN'],
  bindings: { material: { ncMicro: 'vec4<f32>' } },
  gpu: {
    fragment: {
      material: /* wgsl */ `
  let ncLeafSample = sampleNatLeafN(input.vUV);
  let ncPx = dpdx(input.vPosition.xyz);
  let ncPy = dpdy(input.vPosition.xyz);
  let ncUx = dpdx(input.vUV);
  let ncUy = dpdy(input.vUV);
  {
    let ncCard = 1.0 - step(1.5, input.tlLeaf.x);
    let ncD = distance(camera.uCameraPosition.xyz, input.vPosition.xyz);
    let ncFade = material.ncMicro.x * (1.0 - smoothstep(material.ncMicro.y, material.ncMicro.z, ncD)) * ncCard;
    if (ncFade > 0.001) {
      let ncS = ncLeafSample.xy * 2.0 - 1.0;
      let ncDet = ncUx.x * ncUy.y - ncUx.y * ncUy.x;
      let ncDetOk = abs(ncDet) > 1e-14;
      let ncInv = select(0.0, 1.0, ncDetOk) / select(1.0, ncDet, ncDetOk);
      let ncT = (ncPx * ncUy.y - ncPy * ncUx.y) * ncInv;
      let ncB = (ncPy * ncUx.x - ncPx * ncUy.x) * ncInv;
      let ncTl = length(ncT);
      let ncBl = length(ncB);
      let ncOk = step(1e-6, ncTl) * step(1e-6, ncBl);
      let ncK = ncFade * ncOk;
      let ncOff = ncT / max(ncTl, 1e-6) * ncS.x + ncB / max(ncBl, 1e-6) * ncS.y;
      normal = normalize(normal + ncOff * ncK);
    }
  }`,
    },
  },
};

/** natAerial translucency gate (in natCanopyPostBit; empty with natAerial off, so that bit stays the w8 one). */
const NAT_AERIAL_GATE = NAT_AERIAL_ON
  ? /* wgsl */ `    ncAdd *= 1.0 - smoothstep(material.naView.x, material.naView.y, camera.uCameraPosition.y - input.vPosition.y) * material.naHue.w
      * smoothstep(-0.1, 0.3, dot(normal, ncL));
`
  : '';

/** natAerial top damp (post bit, after natCanopyPostBit, before the ink tag). Needs inkMaskBit + natCanopyPostBit (ncInk). */
const natAerialBit: ShaderBit = {
  name: 'natAerialTop',
  bindings: { material: { naView: 'vec4<f32>', naLook: 'vec4<f32>', naHue: 'vec4<f32>' } },
  gpu: {
    fragment: {
      lobePostLighting: /* wgsl */ `
  {
    let naA = smoothstep(material.naView.x, material.naView.y, camera.uCameraPosition.y - input.vPosition.y);
    let naTop = smoothstep(material.naView.z, material.naView.w, normal.y);
    let naL = dot(finalColor, vec3<f32>(0.2126, 0.7152, 0.0722));
    let naK = naA * naTop * smoothstep(material.naLook.x, material.naLook.y, naL) * (1.0 - ncInk);
    let naC = mix(finalColor, material.naHue.rgb * naL, material.naLook.w) * (1.0 - material.naLook.z);
    finalColor = mix(finalColor, naC, naK);
  }
`,
    },
  },
};

/** Back-lit translucency (post bit: after celToonBit, before the ink tag). Needs forestLeafBit + inkMaskBit + natCanopyMatBit (ncLeafSample). */
const natCanopyPostBit: ShaderBit = {
  name: 'natCanopyTrans',
  bindings: { material: { ncTr: 'vec4<f32>', ncTr2: 'vec4<f32>', ncTr3: 'vec4<f32>' } },
  gpu: {
    fragment: {
      lobePostLighting: /* wgsl */ `
  var ncInk = 0.0;
  if (material.inkMask.x > 0.0 || material.inkMask.y < 1.19) {
    ncInk = inkMaskAt(input.vPosition.xyz);
  }
  {
    let ncCardT = 1.0 - step(1.5, input.tlLeaf.x);
    let ncV = normalize(camera.uCameraPosition.xyz - input.vPosition.xyz);
    let ncL = material.tlSun.xyz;
    let ncInto = pow(max(dot(-ncV, ncL), 0.0), max(material.ncTr2.x, 0.5));
    // thin shell: the crown's silhouette (normal across the view) is thin, its body toward the camera is thick
    let ncThin = mix(material.ncTr2.y, 1.0, pow(1.0 - clamp(abs(dot(normal, ncV)), 0.0, 1.0), max(material.ncTr2.z, 0.1)));
    let ncLeafT = mix(1.0, ncLeafSample.b, material.ncMicro.w);
    let ncAlb = mix(albedo, material.ncTr3.rgb * dot(albedo, vec3<f32>(0.2126, 0.7152, 0.0722)), material.ncTr3.w);
    var ncAdd = ncAlb * material.ncTr.rgb * (material.ncTr.w * ncInto * ncThin * ncLeafT * ncCardT * (1.0 - ncInk));
${NAT_AERIAL_GATE}    let ncPk0 = max(finalColor.r, max(finalColor.g, finalColor.b));
    let ncPkA = max(ncAdd.r, max(ncAdd.g, ncAdd.b));
    let ncRoom = max(material.ncTr2.w - ncPk0, 0.0);
    ncAdd *= min(1.0, ncRoom / max(ncPkA, 1e-5));
    finalColor += ncAdd;
  }
`,
    },
  },
};

/** Extra bits for the leaf material (after forestLeafBit + inkMaskBit). Empty with the flag off. */
export const NAT_CANOPY_PRE: ShaderBit[] = NAT_CANOPY_ON ? [natCanopyMatBit] : [];
/** Post bits for the leaf material. Empty with the flag off. */
export const NAT_CANOPY_POST: ShaderBit[] = NAT_CANOPY_ON ? [natCanopyPostBit, ...(NAT_AERIAL_ON ? [natAerialBit] : [])] : [];

interface LeafMat {
  data: Record<string, unknown>;
  textures: Record<string, unknown>;
  update(): void;
}

function write(m: LeafMat, L: NatCanopyLook): void {
  const sun = lin(LIGHTS.meadow.sunColor).slice(0, 3);
  const I = LIGHTS.meadow.sunIntensity;
  const luma = 0.2126 * sun[0] + 0.7152 * sun[1] + 0.0722 * sun[2];
  const autumn = SLICE.season === 'autumn';
  const tr = sun.map((c, i) => (autumn ? luma : c * L.tint[i]) * I);
  m.data.ncDome = [L.dome, 0, 0, 0];
  m.data.ncMicro = [L.micro, L.microFade[0], L.microFade[1], L.leafVar];
  m.data.ncTr = [tr[0], tr[1], tr[2], L.trans];
  m.data.ncTr2 = [L.transPow, L.thinFloor, L.thinPow, L.peak];
  const h = lin(NAT_AERIAL_ON ? L.tHue : L.hue);
  const hl = 0.2126 * h[0] + 0.7152 * h[1] + 0.0722 * h[2];
  m.data.ncTr3 = [h[0] / hl, h[1] / hl, h[2] / hl, NAT_AERIAL_ON ? L.tHueMix : L.hueMix];
  if (NAT_AERIAL_ON) {
    const a = lin(L.aHue);
    const al = 0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2];
    m.data.naView = [...L.aView];
    m.data.naLook = [L.aLum[0], L.aLum[1], L.aDamp, L.aHueMix];
    m.data.naHue = [a[0] / al, a[1] / al, a[2] / al, L.aGate];
    m.data.tlGlow = lin(L.tGlow);
  }
  const s = m.data.tlSun as Float32Array | number[];
  s[3] = L.oldTrans;
  m.data.tlSun = s;
  m.update();
}

/** forest.ts, after makeToon (slice only): binds the leaf normal atlas, writes the uniforms, adds the dev handle. */
export function natCanopySetup(m: LeafMat, leafNormal: Texture): void {
  if (!NAT_CANOPY_ON) return;
  m.textures.natLeafN = leafNormal;
  const L = { ...NAT_CANOPY[SLICE.season as Season] };
  write(m, L);
  const g = globalThis as unknown as Record<string, unknown>;
  g.__natCanopyMat = m;
  g.__natCanopy = (o: Partial<NatCanopyLook> = {}) => {
    Object.assign(L, o);
    write(m, L);
    return { ...L };
  };
}
