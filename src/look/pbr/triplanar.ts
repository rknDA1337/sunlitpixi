import { Material3D } from '@pixi/3d';
import type { ShaderBit } from '@pixi/3d';
import { BufferImageSource, Color, Texture } from 'pixi.js';
import { probeMaterial } from '../gi/probes/probeLook';
import { SLICE } from './sliceFlag';
import { applyPbrLight, pbrLightGiBit, type PbrLightOptions } from './pbrLight';
import { texMeanLin } from './texLoad';
import { POM12, POM12_LOOK } from './pom12Flag';
import { PERF15 } from '../perf15Flag';

const PLANE_SKIP = PERF15.shaderOpt ? '0.02' : '0.004';

/**
 * makePbrTriplanar (owner: pbr-7, wave 7 slice M2): a Material3D for the slice surfaces.
 * World-space triplanar (planes (z,-y), (x,-z), (x,-y): image up = world up on the side planes), abs(N)^k blend,
 * reoriented normal mapping (RNM) per plane, packed sets (texLoad.ts: A = albedo + height, B = normal xy + rough + AO).
 * - grade (display space, before pow 2.2): saturation, value, tint, lichen darkening (chroma mask).
 * - moss: world-up, value noise + low height areas, olive tint.
 * - micro detail: the B normal at `detail.freq` x the scale, fading in within detail.fadeFar..fadeNear m.
 * - vertex colours (docs/pbr/README.md): vertexColorBit has already multiplied albedo by COLOR_0 when the bit runs
 *   (baseColor is white), so the bit reads it from albedo and then overwrites albedo:
 *     'ao'    GLB COLOR_0 = albedo x baked AO: luminance / ref -> AO (clamped aoMin..1), partly into the albedo;
 *     'value' authored per-vertex value + hue (path stones): albedo x (colour / ref) by `albedoK`; `sat` (< 1) keeps
 *             that much of the vertex chroma on flat tops (N.y > ~0.9) only (pbr-8 w8: path crowns, moss in the bevels).
 *     'tone'  (M3, arch + bark: preserves toon hue) the toon colour COLOR_0 (hue, level, baked AO) x the texture
 *             luminance / its mean, ^ `detail` (< 1 = softer speckle); `hueK` mixes in the texture's own chroma.
 * - wear (M3): low-frequency weathering patches (value), lighter worn edges (curvature from screen derivatives:
 *   |d normal| / |d position| = 1 / radius, distance independent), darker grooves (albedo x texture AO), moss in the
 *   block-scale crevices (COLOR_0 AO below the reference, 'tone' only).
 * - the shading normal is bent back toward the eye when N.V < 0.05 (POM / RNM / detail can tilt it away).
 * - specular AA (kit v2, `specAA`, on by default): normal variance widens the lobe (SPEC_AA below).
 * - pom (variant): parallax occlusion on the dominant plane (no mesh UV needed: the arch has none), 10 steps + 5-step
 *   self-shadow toward the sun, fading out by distance.
 *   pom-12 (`?pom12=1`, pom12Flag.ts; not with rune): the adaptive variant (key 'A'): 4..16 steps by view angle and
 *   distance, none past the fade (per-fragment branch), depth attenuated at grazing view, at plane blend seams and
 *   where the height is minified; the march reads ptH, a 256 px prefiltered copy of the set's height (pomHeightTex),
 *   through the zero-gradient getter (implicit-derivative samples are illegal in the branch); 3..6 self-shadow steps;
 *   cavity darkening (ptPom.y) by hit depth.
 * - rune (variant): an authored rune mask (R = groove 0..1) on a rectangle of the up-facing plane, carved into the
 *   POM height and lit as emissive gold (rune slab).
 * Light: pbrLightGiBit (toon light units, lift, lit ambient cut, GI probes, soft cap). `postBits` run after it
 * (archGlowBit). Ink outline on when SLICE.ink and `outline`.
 */
export interface PbrTriplanarOptions {
  label: string;
  texA: Texture;
  texB: Texture;
  /** texture repeats per metre */
  scale: number;
  sharpness?: number;
  normalStrength?: number;
  aoStrength?: number;
  roughMul?: number;
  roughAdd?: number;
  /** contrast: display-space value range around 0.45 (1 = as authored) */
  grade?: { sat?: number; value?: number; contrast?: number; tint?: [number, number, number]; lichen?: number; lichenDark?: number };
  moss?: { amount: number; color?: number; upStart?: number; upEnd?: number; heightBias?: number; noiseScale?: number; roughness?: number };
  detail?: { freq: number; strength: number; fadeNear: number; fadeFar: number };
  /** 'tone': detail = texture luminance power, hueK = texture chroma mix, sat = saturation of the result (1 = toon).
   *  'value': sat = the vertex chroma kept on flat tops (N.y > ~0.9; 1 = as authored, the default) */
  vc?: { mode: 'ao' | 'value' | 'tone'; ref: number; aoMin?: number; albedoK?: number; detail?: number; hueK?: number; sat?: number };
  wear?: { weather?: number; weatherFreq?: number; edge?: number; edgeCurv?: [number, number]; crevMoss?: number; groove?: number };
  /** cavity (pom-12 adaptive variant only): albedo darkening at full hit depth; default POM12_LOOK.kitCav with
   *  `pom12=1`, else 0 (the old variant does not read it) */
  pom?: { depth: number; fadeNear: number; fadeFar: number; sun: readonly [number, number, number]; cavity?: number };
  /** specular AA (kit v2): strength 1 = on (default), 0 = off; variance / threshold as in Filament (0.15 / 0.2) */
  specAA?: { strength?: number; variance?: number; threshold?: number };
  /**
   * strata stretch (opt-in, wave 8, nature-8 / Neon x1.6): the side projections (X and Z planes) sample world y at
   * `scale x strata`, so a texture's bands read as long, flat strata on cliffs. The top plane keeps `scale`. Default 1 =
   * the old frame (the stream banks keep it off: docs/water-external.md). Binding ptAa.w; 0 or unset reads as 1.
   */
  strata?: number;
  /** panel frame in world space: origin = panel centre on the top, ex / ez = the slab's unit local x / z axes,
   *  half = panel half size along them (m); depth = groove depth in POM height units; glow = rgb (linear) + strength */
  rune?: { tex: Texture; origin: [number, number, number]; ex: [number, number, number]; ez: [number, number, number]; half: [number, number]; depth: number; glow: [number, number, number, number]; wall?: [number, number, number, number] };
  light?: PbrLightOptions;
  family?: 'stone' | 'bark';
  /** baseColor (display hex): only the probe bake reads it (albedo = baseColor x COLOR_0); the bit overwrites the
   *  albedo. White for the vertex-coloured swaps; the texture's mean for a mesh without COLOR_0 (rune slab). */
  bakeColor?: number;
  outline?: boolean;
  vertexColors?: boolean;
  /** bits that run before the triplanar bit (material slot: e.g. pathFadeBit, so the bit reads the faded colour) */
  preBits?: ShaderBit[];
  extraBits?: ShaderBit[];
  postBits?: ShaderBit[];
  extraTextures?: Record<string, Texture>;
}

const HEADER = /* wgsl */ `
fn ptRnm(n1In: vec3<f32>, n2In: vec3<f32>) -> vec3<f32> {
  let n1 = n1In + vec3<f32>(0.0, 0.0, 1.0);
  let n2 = n2In * vec3<f32>(-1.0, -1.0, 1.0);
  return n1 * dot(n1, n2) / n1.z - n2;
}
fn ptUnpack(b: vec4<f32>, k: f32) -> vec3<f32> {
  let xy = b.xy * 2.0 - 1.0;
  let z = sqrt(max(1.0 - dot(xy, xy), 0.0));
  return normalize(vec3<f32>(xy * k, max(z, 0.05)));
}
fn ptHash3(p: vec3<f32>) -> f32 {
  var q = fract(p * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
fn ptNoise3(p: vec3<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let a = mix(mix(ptHash3(i), ptHash3(i + vec3<f32>(1.0, 0.0, 0.0)), u.x),
              mix(ptHash3(i + vec3<f32>(0.0, 1.0, 0.0)), ptHash3(i + vec3<f32>(1.0, 1.0, 0.0)), u.x), u.y);
  let b = mix(mix(ptHash3(i + vec3<f32>(0.0, 0.0, 1.0)), ptHash3(i + vec3<f32>(1.0, 0.0, 1.0)), u.x),
              mix(ptHash3(i + vec3<f32>(0.0, 1.0, 1.0)), ptHash3(i + vec3<f32>(1.0, 1.0, 1.0)), u.x), u.y);
  return mix(a, b, u.z);
}
`;

/** Rune helpers (variant): world xz of a Y-plane uv, panel uv, groove depth. */
const RUNE_HEADER = /* wgsl */ `
fn ptRuneUv(uvY: vec2<f32>, py: f32) -> vec3<f32> {
  // Y plane uv = (x, -z) * scale -> world point (x, py, z); panel-local along the slab's own axes (ptRuneX / ptRuneZ),
  // -1..1 -> 0..1; z = inside the panel (0/1)
  let d = vec3<f32>(uvY.x / material.ptA.x, py, -uvY.y / material.ptA.x) - material.ptRune.xyz;
  let r = vec2<f32>(dot(d, material.ptRuneX.xyz) / material.ptRuneX.w, dot(d, material.ptRuneZ.xyz) / material.ptRuneZ.w);
  let inside = step(abs(r.x), 1.0) * step(abs(r.y), 1.0);
  return vec3<f32>(r * 0.5 + 0.5, inside);
}
fn ptGroove(uvY: vec2<f32>, py: f32, isTop: f32) -> f32 {
  let ru = ptRuneUv(uvY, py);
  return samplePtR(ru.xy).r * ru.z * isTop;
}
fn ptGrooveDirect(uvY: vec2<f32>, py: f32, isTop: f32) -> f32 {
  if (isTop < 0.5) { return 0.0; }
  let ru = ptRuneUv(uvY, py);
  if (ru.z < 0.5) { return 0.0; }
  return samplePtRDirect(ru.xy).r;
}
fn ptRuneHaloDirect(uvY: vec2<f32>, py: f32, isTop: f32) -> f32 {
  if (isTop < 0.5) { return 0.0; }
  let ru = ptRuneUv(uvY, py);
  if (ru.z < 0.5) { return 0.0; }
  return samplePtRDirect(ru.xy).g;
}
`;

/**
 * Specular AA (pbr-8, kit v2; Kaplanyan & Hoffmann 2016 in Filament's form): the screen-space variance of the final
 * shading normal widens the GGX lobe, alpha^2 += min(2 x variance x (|dN/dx|^2 + |dN/dy|^2), threshold), so sub-pixel
 * normal-map detail (path crowns, arch blocks, bark furrows at distance) stops sparkling in motion. Roughness is
 * perceptual here (@pixi/3d alpha = r^2). ptAa = [strength (0 = off), variance, threshold, strata (the side planes'
 * y scale factor, PbrTriplanarOptions.strata)]. Spec AA: PBR host only.
 */
const SPEC_AA = /* wgsl */ `specularNormal = normal;
    let ptDu = dpdx(normal);
    let ptDv = dpdy(normal);
    let ptKr = min(2.0 * material.ptAa.y * (dot(ptDu, ptDu) + dot(ptDv, ptDv)), material.ptAa.z) * material.ptAa.x;
    let ptR2 = roughness * roughness;
    roughness = sqrt(sqrt(min(ptR2 * ptR2 + ptKr, 1.0)));`;

/** pom-12: edge of the prefiltered height copy the adaptive march reads (pomHeightTex). */
const PT_H_SIZE = 256;

/**
 * pom-12 adaptive POM (WGSL; replaces the fixed block when `adaptive`). Same plane frame and offset as the fixed march.
 * Everything that needs implicit derivatives (fwidth here, dpdx/dpdy after the block) stays outside the
 * per-fragment branch; inside it only samplePtHDirect / samplePtRDirect (zero gradients = mip 0).
 */
function pomAdaptiveWgsl(rune: boolean): string {
  const sampleHDirect = rune
    ? `min(mix(samplePtHDirect(UV).r, 1.0, 0.55), 1.0 - ptGrooveDirect(UV, ptP.y, ptTop) * material.ptRune.w)`
    : `samplePtHDirect(UV).r`;
  return /* wgsl */ `
    // pom-12 adaptive POM on the dominant plane (uv directions in world space: X (z,-y), Y (x,-z), Z (x,-y))
    let ptT = select(vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(0.0, 0.0, 1.0), ptIsX);
    let ptBv = select(select(vec3<f32>(0.0, -1.0, 0.0), vec3<f32>(0.0, 0.0, -1.0), ptIsY), vec3<f32>(0.0, -1.0, 0.0), ptIsX);
    let ptNp = select(select(vec3<f32>(0.0, 0.0, ptSg.z), vec3<f32>(0.0, ptSg.y, 0.0), ptIsY), vec3<f32>(ptSg.x, 0.0, 0.0), ptIsX);
    let ptUv0 = select(select(ptUvZ, ptUvY, ptIsY), ptUvX, ptIsX);
    let ptV = normalize(camera.uCameraPosition.xyz - ptP);
    let ptVn = max(dot(ptV, ptNp), 0.15);
    // height texels (of the ${PT_H_SIZE} px copy) per pixel: the mip-0 march aliases past ~6 (world footprint, before the branch)
    let ptFp = length(ptFwP) * 0.7 * material.ptA.x * ${PT_H_SIZE}.0;
    // depth weight: distance fade, grazing view (geometric normal), grazing view of the projection plane (a steep
    // shoulder on the top plane: the offset / ptVn blew up into dark shards), plane blend seam (dominant weight), footprint
    let ptFade = (1.0 - smoothstep(material.ptPom.z, material.ptPom.w, ptDist))
      * smoothstep(0.12, 0.35, dot(ptV, ptN0))
      * smoothstep(0.12, 0.35, dot(ptV, ptNp))
      * smoothstep(0.55, 0.8, max(ptW.x, max(ptW.y, ptW.z)))
      * (1.0 - smoothstep(6.0, 16.0, ptFp));
    // (the side planes' v runs along world y: it takes the strata factor; the top plane's v is world z)
    let ptPomS = vec2<f32>(1.0, select(ptYs, 1.0, ptIsY));
    let ptFull = -vec2<f32>(dot(ptV, ptT), dot(ptV, ptBv)) / ptVn * (material.ptPom.x * material.ptA.x) * ptFade * ptPomS;
    var ptOut = ptUv0;
    var ptOutD = 0.0;
    if (ptDist < material.ptPom.w && ptFade > 0.002) {
      // steps: 5 head-on .. 14 oblique, x 0.55 toward the fade-out, x 0.6 where the depth is attenuated; 4..16
      let ptNear = 1.0 - smoothstep(material.ptPom.z * 0.5, material.ptPom.w, ptDist);
      let ptNi = i32(clamp(ceil(mix(5.0, 14.0, (1.0 - ptVn) / 0.85) * mix(0.55, 1.0, ptNear) * mix(0.6, 1.0, ptFade)), 4.0, 16.0));
      let ptDl = 1.0 / f32(ptNi);
      let ptStep = ptFull * ptDl;
      var ptCur = ptUv0;
      var ptPrev = ptUv0;
      var ptRay = 0.0;
      var ptPrevGap = 0.0;
      ptOut = ptUv0 + ptFull;
      ptOutD = 1.0;
      for (var i = 0; i <= 16; i = i + 1) {
        if (i > ptNi) {
          break;
        }
        let gap = 1.0 - ${sampleHDirect.replace(/UV/g, 'ptCur')} - ptRay;
        if (gap <= 0.0) {
          let t = clamp(ptPrevGap / max(ptPrevGap - gap, 1e-5), 0.0, 1.0);
          ptOut = mix(ptPrev, ptCur, t);
          ptOutD = max(mix(ptRay - ptDl, ptRay, t), 0.0);
          break;
        }
        ptPrevGap = gap;
        ptPrev = ptCur;
        ptCur = ptCur + ptStep;
        ptRay = ptRay + ptDl;
      }
      // self-shadow: from the hit toward the sun, 3..6 steps; none when the sun is behind the plane
      let ptL = normalize(material.ptSun.xyz);
      let ptLn = dot(ptL, ptNp);
      if (ptLn > 0.0) {
        let ptLs = vec2<f32>(dot(ptL, ptT), dot(ptL, ptBv)) / max(ptLn, 0.15) * (material.ptPom.x * material.ptA.x) * ptFade * ptPomS;
        let ptSn = i32(clamp(round(mix(3.0, 6.0, ptNear)), 3.0, 6.0));
        var ptSh = 1.0;
        for (var j = 1; j <= 6; j = j + 1) {
          if (j > ptSn) {
            break;
          }
          let f = f32(j) / f32(ptSn);
          let rayD = ptOutD * (1.0 - f);
          let sd = 1.0 - ${sampleHDirect.replace(/UV/g, '(ptOut + ptLs * f * ptOutD)')};
          // (softer than the fixed march's x 10: hard edges read as dark stains on the toon-lit stone)
          ptSh = min(ptSh, clamp(1.0 - (rayD - sd) * 5.0, 0.0, 1.0));
        }
        ptShadow = mix(1.0, ptSh, ptFade * 0.8);
      }
      // cavity: the deeper the hit, the darker (ptPom.y at full depth)
      ptShadow *= 1.0 - material.ptPom.y * ptOutD * ptFade;
    }
    ptUvX = select(ptUvX, ptOut, ptIsX);
    ptUvY = select(ptUvY, ptOut, ptIsY);
    ptUvZ = select(ptUvZ, ptOut, !ptIsX && !ptIsY);
    ${rune ? 'ptGr = ptGrooveDirect(ptOut, ptP.y, ptTop) * select(0.0, 1.0, ptIsY);' : ''}
`;
}

function bitWgsl(o: { pom: boolean; rune: boolean; detail: boolean; toon?: boolean; adaptive?: boolean }): string {
  const slotA = o.toon ? 1 : 4;
  const slotB = o.toon ? 2 : 5;
  const sampleH = o.rune
    ? `min(mix(samplePtA(UV).a, 1.0, 0.55), 1.0 - ptGroove(UV, ptP.y, ptTop) * material.ptRune.w)`
    : `samplePtA(UV).a`;
  const pom = !o.pom
    ? ''
    : o.adaptive
    ? pomAdaptiveWgsl(o.rune)
    : /* wgsl */ `
    // POM on the dominant plane (uv directions in world space: X (z,-y), Y (x,-z), Z (x,-y))
    let ptT = select(vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(0.0, 0.0, 1.0), ptIsX);
    let ptBv = select(select(vec3<f32>(0.0, -1.0, 0.0), vec3<f32>(0.0, 0.0, -1.0), ptIsY), vec3<f32>(0.0, -1.0, 0.0), ptIsX);
    let ptNp = select(select(vec3<f32>(0.0, 0.0, ptSg.z), vec3<f32>(0.0, ptSg.y, 0.0), ptIsY), vec3<f32>(ptSg.x, 0.0, 0.0), ptIsX);
    let ptUv0 = select(select(ptUvZ, ptUvY, ptIsY), ptUvX, ptIsX);
    let ptV = normalize(camera.uCameraPosition.xyz - ptP);
    let ptVn = max(dot(ptV, ptNp), 0.15);
    let ptFade = 1.0 - smoothstep(material.ptPom.z, material.ptPom.w, ptDist);
    // (the side planes' v runs along world y: it takes the strata factor; the top plane's v is world z)
    let ptPomS = vec2<f32>(1.0, select(ptYs, 1.0, ptIsY));
    let ptFull = -vec2<f32>(dot(ptV, ptT), dot(ptV, ptBv)) / ptVn * (material.ptPom.x * material.ptA.x) * ptFade * ptPomS;
    let ptStep = ptFull / 10.0;
    var ptCur = ptUv0;
    var ptPrev = ptUv0;
    var ptRay = 0.0;
    var ptPrevGap = 0.0;
    var ptFound = 0.0;
    var ptOut = ptUv0 + ptFull;
    var ptOutD = 1.0;
    for (var i = 0; i < 10; i = i + 1) {
      let d = 1.0 - ${sampleH.replace(/UV/g, 'ptCur')};
      let gap = d - ptRay;
      let hit = select(0.0, 1.0, gap <= 0.0) * (1.0 - ptFound);
      let t = clamp(ptPrevGap / max(ptPrevGap - gap, 1e-5), 0.0, 1.0);
      ptOut = mix(ptOut, mix(ptPrev, ptCur, t), hit);
      ptOutD = mix(ptOutD, mix(ptRay - 0.1, ptRay, t), hit);
      ptFound = max(ptFound, hit);
      ptPrevGap = gap;
      ptPrev = ptCur;
      ptCur = ptCur + ptStep;
      ptRay = ptRay + 0.1;
    }
    // self-shadow: from the hit toward the sun
    let ptL = normalize(material.ptSun.xyz);
    let ptLn = max(dot(ptL, ptNp), 0.15);
    let ptLs = vec2<f32>(dot(ptL, ptT), dot(ptL, ptBv)) / ptLn * (material.ptPom.x * material.ptA.x) * ptFade * ptPomS;
    for (var j = 1; j < 6; j = j + 1) {
      let f = f32(j) / 5.0;
      let rayD = max(ptOutD * (1.0 - f), 0.0);
      let sd = 1.0 - ${sampleH.replace(/UV/g, '(ptOut + ptLs * f * ptOutD)')};
      ptShadow = min(ptShadow, clamp(1.0 - (rayD - sd) * 10.0, 0.0, 1.0));
    }
    ptShadow = mix(1.0, ptShadow, ptFade * step(0.0, dot(ptL, ptNp)));
    ptUvX = select(ptUvX, ptOut, ptIsX);
    ptUvY = select(ptUvY, ptOut, ptIsY);
    ptUvZ = select(ptUvZ, ptOut, !ptIsX && !ptIsY);
    ${o.rune ? 'ptGr = ptGroove(ptOut, ptP.y, ptTop) * select(0.0, 1.0, ptIsY);' : ''}
`;
  const detail = !o.detail
    ? ''
    : /* wgsl */ `
    let ptDk = (1.0 - smoothstep(material.ptDetail.z, material.ptDetail.w, ptDist)) * material.ptDetail.y;
    if (ptDk > 0.001) {
      let ptDetS = material.ptDetail.x;
      if (ptW.x > ${PLANE_SKIP}) {
        let ptDX = textureSampleGrad(uMaterialTexture${slotB}, uMaterialSampler${slotB}, ptUvX * ptDetS + vec2<f32>(0.37, 0.11), ptDdxX * ptDetS, ptDdyX * ptDetS).xy * 2.0 - 1.0;
        ptTnX = normalize(vec3<f32>(ptTnX.xy + ptDX * ptDk, ptTnX.z));
      }
      if (ptW.y > ${PLANE_SKIP}) {
        let ptDY = textureSampleGrad(uMaterialTexture${slotB}, uMaterialSampler${slotB}, ptUvY * ptDetS + vec2<f32>(0.71, 0.53), ptDdxY * ptDetS, ptDdyY * ptDetS).xy * 2.0 - 1.0;
        ptTnY = normalize(vec3<f32>(ptTnY.xy + ptDY * ptDk, ptTnY.z));
      }
      if (ptW.z > ${PLANE_SKIP}) {
        let ptDZ = textureSampleGrad(uMaterialTexture${slotB}, uMaterialSampler${slotB}, ptUvZ * ptDetS + vec2<f32>(0.19, 0.83), ptDdxZ * ptDetS, ptDdyZ * ptDetS).xy * 2.0 - 1.0;
        ptTnZ = normalize(vec3<f32>(ptTnZ.xy + ptDZ * ptDk, ptTnZ.z));
      }
    }
`;
  const rune = !o.rune
    ? ''
    : /* wgsl */ `
    // carved runes: dark groove walls, a glowing floor (emissive gold, added after the soft cap by pbrLight) with a
    // hotter core; the floor albedo goes near black so the lit granite does not wash the glow out
    // (pbr-7b, creative-7 21:45: "cut, not painted") the mask is a V groove (R 0 at the cut edge, 1 on the floor line):
    // a dark cut lip (albedo x0.28) over the outer ~1.5 cm, then the walls and floor near black under the glow
    // (R5, creative-7 r4: the inner panel x0.85 with a 25 % pull toward neutral, so the gold reads on a quieter stone)
    let ptPanel = ptRuneUv(ptUvY, ptP.y).z * ptTop;
    if (ptTop > 0.5 && ptPanel > 0.5) {
      ptLin = mix(ptLin, mix(ptLin, vec3<f32>(dot(ptLin, vec3<f32>(0.2126, 0.7152, 0.0722))), 0.25) * 0.85, ptPanel);
      ptLin = mix(ptLin, ptLin * 0.28, smoothstep(0.01, 0.1, ptGr));
      ptLin = mix(ptLin, ptLin * 0.12, smoothstep(0.25, 0.45, ptGr));
      ptRough = mix(ptRough, 0.95, smoothstep(0.05, 0.4, ptGr));
      // (R5: floor band 0.45..0.7 = ~3.2 cm wide at the 7.5 cm V of tools/pbr/runeAtlas.py W 40)
      let ptFloor = smoothstep(0.45, 0.7, ptGr);
      // the walls glow a deeper orange (ptRuneWall, #D95A0E) under the gold floor (so the glow still reads at grazing
      // angles, where the walls hide the floor); a faint halo spills onto the stone around each stroke
      let ptWall = smoothstep(0.22, 0.42, ptGr) * (1.0 - ptFloor);
      let ptHalo = ptRuneHaloDirect(ptUvY, ptP.y, ptTop) * (1.0 - smoothstep(0.05, 0.3, ptGr));
      // (R5: the atlas halo is a narrow face spill now, 2-3 cm; x0.3 -> peak ~0.25, no bloom)
      emissive += material.ptRuneGlow.rgb * material.ptRuneGlow.w * (ptFloor + 0.3 * ptHalo)
                + material.ptRuneWall.rgb * material.ptRuneWall.w * ptWall
                + vec3<f32>(0.03, 0.02, 0.004) * material.ptRuneGlow.w * smoothstep(0.95, 1.0, ptGr);
      // (peak kept under 1.3: inkFilterEffect tonemapHue burns cores above it toward white; R5 floor 1.26 + core 0.04)
    }
`;
  return /* wgsl */ `
  var ptFloorA = vec4<f32>(0.0);
  var ptFloorB = vec4<f32>(0.0);
  {
    let ptVc = albedo;
    let ptN0 = normalize(normal);
    let ptP = input.vPosition;
    // strata stretch (ptAa.w, opt-in; 0 / unset = 1 = the old frame): world y on the side planes at scale x strata
    let ptYs = select(1.0, material.ptAa.w, material.ptAa.w > 0.0);
    let ptQ = ptP * material.ptA.x * vec3<f32>(1.0, ptYs, 1.0);
    let ptAbs = abs(ptN0);
    let ptSg = select(vec3<f32>(-1.0), vec3<f32>(1.0), ptN0 >= vec3<f32>(0.0));
    var ptW = pow(max(ptAbs, vec3<f32>(0.0)), vec3<f32>(material.ptA.y));
    ptW = ptW / max(ptW.x + ptW.y + ptW.z, 1e-5);
    var ptUvX = vec2<f32>(ptQ.z, -ptQ.y);
    var ptUvY = vec2<f32>(ptQ.x, -ptQ.z);
    var ptUvZ = vec2<f32>(ptQ.x, -ptQ.y);
    let ptDist = distance(camera.uCameraPosition.xyz, ptP);
    // curvature (1 / radius): screen derivatives of the geometric normal over those of the position
    let ptFwP = fwidth(ptP);
    let ptCurv = length(fwidth(ptN0)) / max(length(ptFwP), 1e-5);
    var ptShadow = 1.0;
    var ptGr = 0.0;
    let ptIsX = ptAbs.x >= ptAbs.y && ptAbs.x >= ptAbs.z;
    let ptIsY = !ptIsX && ptAbs.y >= ptAbs.z;
    let ptTop = select(0.0, 1.0, ptIsY && ptN0.y > 0.9);
${pom}
    let ptDdxX = dpdx(ptUvX);
    let ptDdyX = dpdy(ptUvX);
    let ptDdxY = dpdx(ptUvY);
    let ptDdyY = dpdy(ptUvY);
    let ptDdxZ = dpdx(ptUvZ);
    let ptDdyZ = dpdy(ptUvZ);
    let ptWm = select(vec3<f32>(0.0), ptW, ptW > vec3<f32>(${PLANE_SKIP}));
    let ptWs = ptWm.x + ptWm.y + ptWm.z;
    ptW = select(ptW, ptWm / max(ptWs, 1e-5), ptWs > 0.0);
    var ptAX = vec4<f32>(0.0);
    var ptAY = vec4<f32>(0.0);
    var ptAZ = vec4<f32>(0.0);
    var ptBX = vec4<f32>(0.0);
    var ptBY = vec4<f32>(0.0);
    var ptBZ = vec4<f32>(0.0);
    var ptTnX = vec3<f32>(0.0, 0.0, 1.0);
    var ptTnY = vec3<f32>(0.0, 0.0, 1.0);
    var ptTnZ = vec3<f32>(0.0, 0.0, 1.0);
    if (ptW.x > ${PLANE_SKIP}) {
      ptAX = textureSampleGrad(uMaterialTexture${slotA}, uMaterialSampler${slotA}, ptUvX, ptDdxX, ptDdyX);
      ptBX = textureSampleGrad(uMaterialTexture${slotB}, uMaterialSampler${slotB}, ptUvX, ptDdxX, ptDdyX);
      ptTnX = ptUnpack(ptBX, material.ptA.z);
    }
    if (ptW.y > ${PLANE_SKIP}) {
      ptAY = textureSampleGrad(uMaterialTexture${slotA}, uMaterialSampler${slotA}, ptUvY, ptDdxY, ptDdyY);
      ptBY = textureSampleGrad(uMaterialTexture${slotB}, uMaterialSampler${slotB}, ptUvY, ptDdxY, ptDdyY);
      ptTnY = ptUnpack(ptBY, material.ptA.z);
      ptFloorA = ptAY;
      ptFloorB = ptBY;
    }
    if (ptW.z > ${PLANE_SKIP}) {
      ptAZ = textureSampleGrad(uMaterialTexture${slotA}, uMaterialSampler${slotA}, ptUvZ, ptDdxZ, ptDdyZ);
      ptBZ = textureSampleGrad(uMaterialTexture${slotB}, uMaterialSampler${slotB}, ptUvZ, ptDdxZ, ptDdyZ);
      ptTnZ = ptUnpack(ptBZ, material.ptA.z);
    }
${detail}
    var ptNrmAcc = vec3<f32>(0.0);
    if (ptW.x > ${PLANE_SKIP}) {
      var ptTX = ptRnm(vec3<f32>(ptN0.zy, ptAbs.x), ptTnX);
      ptTX.z *= ptSg.x;
      ptNrmAcc += ptTX.zyx * ptW.x;
    }
    if (ptW.y > ${PLANE_SKIP}) {
      var ptTY = ptRnm(vec3<f32>(ptN0.xz, ptAbs.y), ptTnY);
      ptTY.z *= ptSg.y;
      ptNrmAcc += ptTY.xzy * ptW.y;
    }
    if (ptW.z > ${PLANE_SKIP}) {
      var ptTZ = ptRnm(vec3<f32>(ptN0.xy, ptAbs.z), ptTnZ);
      ptTZ.z *= ptSg.z;
      ptNrmAcc += ptTZ.xyz * ptW.z;
    }
    var ptNrm = normalize(ptNrmAcc);
    let ptAlbS = ptAX.rgb * ptW.x + ptAY.rgb * ptW.y + ptAZ.rgb * ptW.z;
    let ptH = ptAX.a * ptW.x + ptAY.a * ptW.y + ptAZ.a * ptW.z;
    let ptBm = ptBX * ptW.x + ptBY * ptW.y + ptBZ * ptW.z;
    // grade (display space)
    let ptLum = dot(ptAlbS, vec3<f32>(0.2126, 0.7152, 0.0722));
    let ptChroma = max(ptAlbS.r, max(ptAlbS.g, ptAlbS.b)) - min(ptAlbS.r, min(ptAlbS.g, ptAlbS.b));
    var ptG = mix(vec3<f32>(ptLum), ptAlbS, material.ptGrade.x);
    ptG = max(mix(vec3<f32>(0.45), ptG, material.ptMisc.z), vec3<f32>(0.0)) * material.ptGrade.y * material.ptTint.rgb;
    ptG = mix(ptG, ptG * material.ptGrade.w, smoothstep(0.06, 0.2, ptChroma) * material.ptGrade.z);
    var ptLin = pow(max(ptG, vec3<f32>(0.0)), vec3<f32>(2.2));
    var ptRough = ptBm.z * material.ptTint.w + material.ptMisc.x;
    var ptOcc = mix(1.0, ptBm.w, material.ptA.w);
    // vertex colour rule
    let ptVcL = dot(ptVc, vec3<f32>(0.2126, 0.7152, 0.0722));
    // (ptMisc.w = ref / the graded texture mean: a vertex at the reference keeps the toon albedo level)
    var ptCrev = 0.0;
    if (material.ptVc.x > 2.5) {
      // tone (ptMisc.w = 1 / the graded texture mean luminance)
      let ptTL = dot(ptLin, vec3<f32>(0.2126, 0.7152, 0.0722));
      let ptDet = pow(max(ptTL * material.ptMisc.w, 0.0), material.ptVc.z);
      let ptHue = ptLin / max(ptTL, 1e-4);
      ptLin = ptVc * ptDet * mix(vec3<f32>(1.0), ptHue, material.ptVc.w);
      ptLin = max(mix(vec3<f32>(dot(ptLin, vec3<f32>(0.2126, 0.7152, 0.0722))), ptLin, material.ptWear2.w), vec3<f32>(0.0));
      ptCrev = clamp(1.0 - ptVcL / max(material.ptVc.y, 1e-3), 0.0, 1.0);
    } else if (material.ptVc.x > 1.5) {
      // (pbr-8, wave 8) crown chroma: on flat tops (geometric N.y > ~0.9) the vertex colour keeps only vc.sat
      // (ptWear2.w) of its chroma around its own luma; the bevels keep the authored colour. The path stones' toon moss
      // paint (rings at 0.55 / 0.93 R) tinted the whole crown green; the moss now stays in the bevels. sat 1 = as before.
      let ptCrown = smoothstep(0.82, 0.93, ptN0.y);
      let ptVcC = mix(vec3<f32>(ptVcL), ptVc, mix(1.0, material.ptWear2.w, ptCrown));
      ptLin *= mix(vec3<f32>(1.0), ptVcC / max(material.ptVc.y, 1e-3), material.ptVc.w) * material.ptMisc.w;
    } else if (material.ptVc.x > 0.5) {
      let ptVcAo = clamp(ptVcL / max(material.ptVc.y, 1e-3), material.ptVc.z, 1.0);
      ptOcc *= ptVcAo;
      ptLin *= mix(1.0, ptVcAo, material.ptVc.w) * material.ptMisc.w;
    }
    // wear: weathering patches, worn edges, grooves
    if (material.ptWear.x > 0.001) {
      let ptWx = ptNoise3(ptP * material.ptWear.y) * 0.65 + ptNoise3(ptP * material.ptWear.y * 2.7 + vec3<f32>(3.1, 7.3, 1.9)) * 0.35;
      ptLin *= 1.0 + material.ptWear.x * (ptWx - 0.5) * 2.0;
    }
    ptLin *= 1.0 + material.ptWear.z * smoothstep(material.ptWear2.y, material.ptWear2.z, ptCurv);
    ptLin *= mix(1.0, ptBm.w, material.ptWear2.x);
    // moss (after the vertex rule: its own colour, not scaled by it): world-up faces, noise + low areas
    let ptUp = smoothstep(material.ptMoss.y, material.ptMoss.z, ptN0.y);
    if (ptUp * material.ptMoss.x > 0.001 || ptCrev * material.ptWear.w > 0.001) {
      let ptMn = ptNoise3(ptP * material.ptMisc.y);
      let ptMn2 = ptNoise3(ptP * material.ptMisc.y * 4.3 + vec3<f32>(5.2, 1.3, 7.7));
      var ptMossK = ptUp * smoothstep(0.45, 0.62, ptMn * 0.7 + ptMn2 * 0.3 + (0.5 - ptH) * material.ptMoss.w) * material.ptMoss.x${o.rune ? ' * (1.0 - 0.85 * ptRuneUv(ptUvY, ptP.y).z * ptTop)' : ''};
      let ptMossC = smoothstep(0.3, 0.65, ptCrev * (0.55 + 0.9 * ptMn)) * material.ptWear.w;
      ptMossK = max(ptMossK, ptMossC);
      ptLin = mix(ptLin, material.ptMossCol.rgb * (0.7 + 0.6 * ptMn2), ptMossK);
      ptRough = mix(ptRough, material.ptMossCol.w, ptMossK);
      ptNrm = normalize(mix(ptNrm, ptN0, ptMossK * 0.5));
    }
${rune}
    // physical albedo ceiling (hue preserving): the vertex rule's texture-mean match (x ~3 on the arch) pushed bright
    // speckles past 1, which the screen-space GI bounce turned into hot glints
    let ptAMax = max(ptLin.r, max(ptLin.g, ptLin.b));
    ptLin *= min(1.0, 0.85 / max(ptAMax, 1e-4));
    albedo = ptLin * mix(1.0, ptShadow, 0.7);
    ${o.toon ? '// (toon host, dng-7 R6: no roughness / occlusion there; the AO folds into the albedo)\n    albedo *= mix(1.0, ptOcc, 0.6);' : 'roughness = clamp(ptRough, 0.045, 1.0);\n    occlusion *= ptOcc * mix(1.0, ptShadow, 0.5);'}
    let ptEye = normalize(camera.uCameraPosition.xyz - ptP);
    normal = normalize(ptNrm + ptEye * max(0.05 - dot(ptNrm, ptEye), 0.0));
    ${o.toon ? '' : SPEC_AA}
  }
`;
}

const bitCache = new Map<string, ShaderBit>();

/** pom-12: the adaptive POM variant runs for every POM surface while `pom12=1`. */
export function pomAdaptive(pom: boolean, _rune = false): boolean {
  return POM12.on && pom;
}

const hCache = new WeakMap<Texture, Texture>();

/**
 * pom-12: a 256 px prefiltered copy of a set's height (texA alpha) in R (`r8unorm` BufferImageSource, no mipmaps,
 * maxAnisotropy 1), for the adaptive march (mip 0 through the zero-gradient getter: ~mip 2 of the 1024 px set).
 */
export function pomHeightTex(texA: Texture): Texture {
  const hit = hCache.get(texA);
  if (hit) return hit;
  const res = (texA.source as unknown as { resource?: CanvasImageSource }).resource;
  const cv = new OffscreenCanvas(PT_H_SIZE, PT_H_SIZE);
  const g = cv.getContext('2d', { willReadFrequently: true })!;
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = 'high';
  if (res) g.drawImage(res, 0, 0, PT_H_SIZE, PT_H_SIZE);
  const img = g.getImageData(0, 0, PT_H_SIZE, PT_H_SIZE).data;
  const buf = new Uint8Array(PT_H_SIZE * PT_H_SIZE);
  for (let i = 0, p = 3; i < buf.length; i++, p += 4) {
    buf[i] = img[p];
  }
  const source = new BufferImageSource({
    resource: buf,
    width: PT_H_SIZE,
    height: PT_H_SIZE,
    format: 'r8unorm',
    alphaMode: 'no-premultiply-alpha',
    autoGenerateMipmaps: false,
    addressMode: 'repeat',
    magFilter: 'linear',
    minFilter: 'linear',
    maxAnisotropy: 1,
    label: `${texA.source.label ?? 'pt'}-h${PT_H_SIZE}`,
  });
  source.style.addressMode = 'repeat';
  source.style.magFilter = 'linear';
  source.style.minFilter = 'linear';
  source.style.maxAnisotropy = 1;
  source.style.update();
  const tex = new Texture({ source });
  hCache.set(texA, tex);
  return tex;
}

/**
 * The triplanar bit, cached per variant. host 'toon' (dng-7, wave 7 r2 R6): for a ToonMaterial host (it declares no
 * roughness / occlusion / specularNormal): the AO folds into the albedo instead. Default 'pbr' = unchanged (same key).
 * adaptive (pom-12, key 'A', textures + ptH): defaults to pomAdaptive(pom, rune), so with `pom12` off every key and
 * every WGSL string is the old one. A host material of the adaptive variant must bind `ptH` (pomHeightTex(texA)).
 */
export function triplanarBit(pom: boolean, rune: boolean, detail: boolean, host: 'pbr' | 'toon' = 'pbr', adaptive = pomAdaptive(pom, rune)): ShaderBit {
  void detail;
  const ad = adaptive && pom;
  const key = `${pom ? 'P' : ''}${rune ? 'R' : ''}D${host === 'toon' ? 'T' : ''}${ad ? 'A' : ''}`;
  const cached = bitCache.get(key);
  if (cached) return cached;
  {
    const textures = ['ptA', 'ptB'];
    if (rune) textures.push('ptR');
    if (ad) textures.push('ptH');
    const material: Record<string, 'vec4<f32>'> = {
      ptA: 'vec4<f32>',
      ptGrade: 'vec4<f32>',
      ptTint: 'vec4<f32>',
      ptMoss: 'vec4<f32>',
      ptMossCol: 'vec4<f32>',
      ptDetail: 'vec4<f32>',
      ptVc: 'vec4<f32>',
      ptMisc: 'vec4<f32>',
      ptWear: 'vec4<f32>',
      ptWear2: 'vec4<f32>',
      ptAa: 'vec4<f32>',
    };
    if (pom) Object.assign(material, { ptPom: 'vec4<f32>', ptSun: 'vec4<f32>' });
    if (rune) Object.assign(material, { ptRune: 'vec4<f32>', ptRuneX: 'vec4<f32>', ptRuneZ: 'vec4<f32>', ptRuneGlow: 'vec4<f32>', ptRuneWall: 'vec4<f32>' });
    const bit: ShaderBit = {
      name: `pbrTriplanar${key}`,
      textures,
      bindings: { material },
      gpu: { header: HEADER + (rune ? RUNE_HEADER : ''), fragment: { material: bitWgsl({ pom, rune, detail: true, toon: host === 'toon', adaptive: ad }) } },
    };
    bitCache.set(key, bit);
    return bit;
  }
}

function linHex(hex: number): [number, number, number] {
  const c = new Color(hex).toArray();
  const f = (v: number): number => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  return [f(c[0]), f(c[1]), f(c[2])];
}

/** Writes the per-material data (call again after changing options live). */
export function writePbrTriplanar(m: Material3D, o: PbrTriplanarOptions): void {
  const slots = (m as unknown as { _slotByName?: Record<string, number> })._slotByName;
  if (slots) {
    const toon = 'bands' in m.data;
    const expA = toon ? 1 : 4;
    const expB = toon ? 2 : 5;
    if (slots.ptA !== expA || slots.ptB !== expB) {
      throw new Error(`[triplanar] expected ptA=${expA}, ptB=${expB} (toon=${toon}), got ptA=${slots.ptA}, ptB=${slots.ptB}`);
    }
  }
  const g = o.grade ?? {};
  const t = g.tint ?? [1, 1, 1];
  const ms = o.moss;
  const mc = linHex(ms?.color ?? 0x6b7a35);
  const d = o.detail;
  const vcMode = o.vc ? (o.vc.mode === 'tone' ? 3 : o.vc.mode === 'value' ? 2 : 1) : 0;
  const tone = o.vc?.mode === 'tone';
  m.data.ptA = [o.scale, o.sharpness ?? 4, o.normalStrength ?? 1, o.aoStrength ?? 1];
  m.data.ptGrade = [g.sat ?? 1, g.value ?? 1, g.lichen ?? 0, g.lichenDark ?? 1];
  m.data.ptTint = [t[0], t[1], t[2], o.roughMul ?? 1];
  m.data.ptMoss = [ms?.amount ?? 0, ms?.upStart ?? 0.35, ms?.upEnd ?? 0.85, ms?.heightBias ?? 0.8];
  m.data.ptMossCol = [mc[0], mc[1], mc[2], ms?.roughness ?? 0.92];
  m.data.ptDetail = d ? [d.freq, d.strength, d.fadeNear, d.fadeFar] : [1, 0, 0, 1];
  m.data.ptVc = tone
    ? [vcMode, o.vc!.ref, o.vc!.detail ?? 0.7, o.vc!.hueK ?? 0]
    : [vcMode, o.vc?.ref ?? 1, o.vc?.aoMin ?? 0.4, o.vc?.albedoK ?? 0.5];
  // vertex rule match: ref / the graded texture mean ('tone': 1 / the mean; 1 without a vertex rule or a thumbnail)
  const mean = o.vc ? texMeanLin(o.texA, g) : 0;
  const match = o.vc && mean > 0 ? (tone ? 1 / mean : o.vc.ref / mean) : 1;
  const w = o.wear ?? {};
  m.data.ptWear = [w.weather ?? 0, w.weatherFreq ?? 0.6, w.edge ?? 0, w.crevMoss ?? 0];
  m.data.ptWear2 = [w.groove ?? 0, w.edgeCurv?.[0] ?? 8, w.edgeCurv?.[1] ?? 30, o.vc?.sat ?? 1];
  m.data.ptMisc = [o.roughAdd ?? 0, ms?.noiseScale ?? 1.3, g.contrast ?? 1, match];
  const aa = o.specAA ?? {};
  m.data.ptAa = [aa.strength ?? 1, aa.variance ?? 0.15, aa.threshold ?? 0.2, o.strata ?? 1];
  if (o.pom) {
    // (ptPom.y: pom-12 cavity, read by the adaptive variant only; 0 with pom12 off or rune, as before)
    m.data.ptPom = [o.pom.depth, o.pom.cavity ?? (POM12.on && !o.rune ? POM12_LOOK.kitCav : 0), o.pom.fadeNear, o.pom.fadeFar];
    m.data.ptSun = [o.pom.sun[0], o.pom.sun[1], o.pom.sun[2], 0];
  }
  if (o.rune) {
    const r = o.rune;
    m.data.ptRune = [r.origin[0], r.origin[1], r.origin[2], r.depth];
    m.data.ptRuneX = [r.ex[0], r.ex[1], r.ex[2], r.half[0]];
    m.data.ptRuneZ = [r.ez[0], r.ez[1], r.ez[2], r.half[1]];
    m.data.ptRuneGlow = [...r.glow];
    // (pbr-7b, creative-7 21:45) V-wall colour + strength; default = the floor colour at 0.55 (the old wall term)
    m.data.ptRuneWall = r.wall ? [...r.wall] : [r.glow[0], r.glow[1], r.glow[2], r.glow[3] * 0.55];
  }
}

export function makePbrTriplanar(o: PbrTriplanarOptions): Material3D {
  const textures: Record<string, Texture> = { ptA: o.texA, ptB: o.texB, ...(o.extraTextures ?? {}) };
  if (o.rune) textures.ptR = o.rune.tex;
  if (pomAdaptive(!!o.pom, !!o.rune)) textures.ptH = pomHeightTex(o.texA);
  const m = new Material3D({
    label: o.label,
    baseColor: o.bakeColor ?? 0xffffff,
    roughness: 1,
    metallic: 0,
    vertexColors: o.vertexColors ?? false,
    extraBits: [...(o.preBits ?? []), triplanarBit(!!o.pom, !!o.rune, !!o.detail), ...(o.extraBits ?? []), pbrLightGiBit, ...(o.postBits ?? [])],
    textures,
    ...(o.outline && SLICE.ink ? { passes: { outline: true } } : {}),
  });
  const slots = (m as unknown as { _slotByName?: Record<string, number> })._slotByName;
  if (slots && (slots.ptA !== 4 || slots.ptB !== 5)) {
    throw new Error(`[triplanar] makePbrTriplanar expected ptA=4, ptB=5, got ptA=${slots.ptA}, ptB=${slots.ptB}`);
  }
  writePbrTriplanar(m, o);
  applyPbrLight(m, o.light);
  probeMaterial(m as never, 'meadow', o.family ?? 'stone');
  return m;
}
