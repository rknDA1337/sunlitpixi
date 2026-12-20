import { Container3D, Material3D, Mesh3D, RenderPassBit, passBitRegistry, screenSpaceFuncsBit, type ShaderBit } from '@pixi/3d';
import { MeshBuilder, hexToLinear } from '../../../geometry/kit/index.ts';
import { PROBE_TOON_WGSL, probeMaterial } from '../../../look/gi/probes/probeLook';
import { inkMaskBit, registerInkMaskMaterial } from '../../../look/inkMask';
import { PALETTE } from '../../../look/palette';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { WIND } from '../wind';
import { FALL_LEN, FALL_V0, fallOut, type FallResult } from './fall';
import type { LipColumn } from './ribbon';
import { bindWaterTex } from './waterTextures';
import { registerRefractiveMesh } from './refractiveRegistry';
import { WATER10_MIST } from './water10Flag';

/**
 * water-10 step 3 (Neon r3 section 3, r4 "build as written"): the waterfall, slice only. Same geometry and `FallResult`
 * contract as `fall.ts` (which stays the `slice=0` / `water10=0` / `water10Fall=0` fall), so `mist.ts` and the look
 * ticker work unchanged. What is new:
 * - the sheet and its opaque body bow downwind in the meadow's gust (closed form of the scene time, the same front as
 *   WIND.gustCoord in wind.ts) plus a travelling billow; 0 at the lip, so the sheet stays welded to the ribbon's lip row;
 * - the shader is normalised by the visible drop dHit (9.5 m: the sheet centre meets the cloud-sea top there), not by the
 *   mesh length (12.5 m), so the foot dissolves AT the cloud sea, not under it;
 * - gravity-accelerated, domain-warped plumes on the water-10 wave maps (no barcode stripes), a glassy over-roll lip with
 *   a GGX glint (<= 1.48 linear), backlit two-tone froth (<= 1.22 linear).
 */

/** Drop (m) at which the sheet centre meets the cloud-sea top (probe 2026-12-06: hit (68.75, -10.13, 24.84)). */
const FALL10_DHIT = 9.5;
const G = 9.81;
/** Rows (m below the lip): the jet's own parabola, dense at the over-roll (= fall.ts DROPS_SLICE). */
const DROPS = [0, 0.012, 0.035, 0.07, 0.12, 0.19, 0.28, 0.4, 0.55, 0.75, 1.0, 1.35, 1.8, 2.4, 3.2, 4.2, 5.4, 6.8, 8.4, 10.2, FALL_LEN];

/** Shared WGSL: the cliff gust (wind.ts gust front, wrapped every 130 m, plus two local oscillators). */
const GUST_WGSL = /* wgsl */ `
fn ffCliffGust(t: f32, alongW: f32) -> f32 {
  let gc = fract((t * 11.5 + 10.0) / 130.0) * 130.0 - 65.0;
  let gd = fract((alongW - gc) / 130.0 + 0.5) * 130.0 - 65.0;
  let gGlob = exp(-(gd * gd) / (18.0 * 18.0));
  let gLoc = smoothstep(0.22, 0.92, (0.5 + 0.5 * sin(t * 1.45 - 0.55)) * 0.65 + (0.5 + 0.5 * sin(t * 2.35 + 1.05)) * 0.35);
  return clamp(max(gLoc, gGlob * 1.15), 0.0, 1.25);
}
`;

/** Vertex wind bow + billow; k = 1 for the sheet, 0.85 for the body (it stays tucked behind the sheet). */
const bowWgsl = (k: string): string => /* wgsl */ `
  {
    let fbD = max(uv.y, 0.0);
    let fbDrop = clamp(fbD / max(material.ffTime.y, 1.0), 0.0, 1.25);
    let fbG = ffCliffGust(material.ffTime.x, material.ffWind.z);
    let fbBow = fbDrop * fbDrop * (0.18 + 0.52 * fbG);
    let fbBillow = sin(fbD * 0.46 - material.ffTime.x * 3.1 + uv.x * 0.85) * 0.11 * smoothstep(0.08, 0.85, fbDrop);
    let fbWind = vec3<f32>(material.ffWind.x, 0.0, material.ffWind.y);
    position = vec4<f32>(position.xyz + (fbWind * fbBow + normal * fbBillow) * ${k}, position.w);
  }
`;

const pbrFall10Bit: ShaderBit = {
  name: 'pbrStreamFall10',
  requires: [screenSpaceFuncsBit],
  textures: ['ffWavesA', 'ffWavesB', 'giProbe'],
  bindings: {
    material: {
      ffTime: 'vec4<f32>', // (time, dHit, summer01, r7 foot taper 0/1: on with water10Mist=1)
      ffDeep: 'vec4<f32>', // (core water linear, reflection strength)
      ffInk: 'vec4<f32>', // (paper linear, amount)
      ffFoamLit: 'vec4<f32>', // (sunlit froth linear, foam ceiling 1.22)
      ffFoamShade: 'vec4<f32>', // (shaded froth linear, lip glint ceiling 1.48)
      ffWind: 'vec4<f32>', // (wind dir x, z, lip centre along the wind m, 0)
      zGi: 'vec4<f32>',
    },
  },
  gpu: {
    header: /* wgsl */ `
${PROBE_TOON_WGSL}
${GUST_WGSL}
fn ffUnpack(rg: vec2<f32>, str: f32) -> vec3<f32> {
  let xy = (rg * 2.0 - 1.0) * str;
  return normalize(vec3<f32>(xy, sqrt(max(1.0 - dot(xy, xy), 0.04))));
}
// hue-preserving soft knee: peaks above knee approach ceil, never pass it
fn ffSoftCap(c: vec3<f32>, knee: f32, ceilV: f32) -> vec3<f32> {
  let peak = max(c.r, max(c.g, c.b));
  let x = max(peak - knee, 0.0) / max(ceilV - knee, 1e-3);
  let mapped = select(peak, knee + (ceilV - knee) * x / (1.0 + x), peak > knee);
  return max(c * (mapped / max(peak, 1e-5)), vec3<f32>(0.0));
}
`,
    vertex: { beforeTransform: bowWgsl('1.0') },
    fragment: {
      material: /* wgsl */ `
  var ffAeration: f32 = 0.0;
  var ffNWorld = vec3<f32>(0.0, 1.0, 0.0);
  var ffRefract = vec3<f32>(0.1, 0.5, 0.6);
  var ffInkOut: f32 = 0.0;
  var ffInkK: f32 = 0.0;
  var ffStreak: f32 = 0.5;
  var ffCalm: f32 = 1.0;
  var ffPlumeB: f32 = 0.5;
  var ffSurge: f32 = 0.5;
  {
    let fU = input.vUV.x;
    let fD = max(input.vUV.y, 0.0);
    let fE = clamp(input.vColor.a, 0.0, 1.0);
    let fT = material.ffTime.x;
    let fDropF = fD / max(material.ffTime.y, 1.0);
    let fDrop = clamp(fDropF, 0.0, 1.0);

    // gravity: the pattern stretches and speeds up as the water falls; a turbulence warp breaks the columns
    let fAcc = pow(fD + 0.35, 0.78);
    let wWarp = sampleFfWavesB(vec2<f32>(fU * 0.32 + 0.17, fAcc * 0.11 - fT * 0.55));
    let uW = fU + (wWarp.b - 0.5) * (0.48 + 0.52 * fDrop);
    // three non-uniform scales: tumbling surge plumes, mid frothy ribbons, fine crest lace
    let wPlume = sampleFfWavesA(vec2<f32>(uW * 0.25, fAcc * 0.15 - fT * 0.92));
    let wMid = sampleFfWavesA(vec2<f32>(uW * 0.58 + 0.37, fAcc * 0.31 - fT * 1.85));
    let wFine = sampleFfWavesB(vec2<f32>(uW * 1.15 + 0.71, fAcc * 0.52 - fT * 2.55));
    // gravity surge pulses travelling down the curtain
    let surge = 0.5 + 0.5 * sin(fAcc * 1.25 - fT * 3.2 + wWarp.b * 3.5);

    // the glassy over-roll keeps a calm normal over its first ~40 cm (its curve is the geometry)
    let calm = smoothstep(0.06, 0.42, fD);
    let gN = normalize(normal);
    let tA = ffUnpack(wPlume.rg, 0.85).xy * 0.65 + ffUnpack(wMid.rg, 0.85).xy * 0.35 + ffUnpack(wFine.rg, 0.4).xy * 0.3;
    let right = normalize(cross(vec3<f32>(0.0, 1.0, 0.0), gN) + vec3<f32>(1e-4, 0.0, 0.0));
    let down = cross(gN, right);
    ffNWorld = normalize(gN + (right * tA.x * 0.5 + down * tA.y * 0.3) * mix(0.18, 1.0, calm));
    normal = ffNWorld;

    // ragged organic side edges (feathers softly at the lip banks to match the stream ribbon's shore feather)
    let rag = smoothstep(0.06, 0.85, fD);
    let edgeN = ((wPlume.b - 0.5) * 0.44 + (wMid.b - 0.5) * 0.22) * rag;
    let sideEdge = 1.0 - smoothstep(0.76 - fDrop * 0.14, 0.99 - fDrop * 0.12, fE + edgeN);
    let pxS = max(fwidth(sideEdge), 1e-4);
    ffStreak = wPlume.b * 0.45 + wMid.b * 0.35 + wFine.b * 0.2;
    let plume = smoothstep(0.38, 0.62, wPlume.b);
    // gaps open only low on the sheet and between the plumes (the top third reads as one body of water)
    let gapOpen = smoothstep(0.3, 0.95, fDrop) * (1.0 - plume * 0.7);
    let streakBreak = smoothstep(mix(-0.35, 0.14, gapOpen), 0.62, ffStreak); // r5: fewer holes to the body near the foot
    // aerated foot: the lower curtain feathers into spray at the cloud sea (dHit), not under it
    // Neon r7 (step 4, opt-in with water10Mist=1, ffTime.w): the noise sign flips (thin troughs dissolve first, the
    // aerated plumes reach lowest) and the outer edges taper earlier, so no strip hangs below the foot mist
    let footSoft = select(1.0 - smoothstep(0.84, 1.04, fDropF + (wPlume.b - 0.5) * 0.22),
      1.0 - smoothstep(0.80, 1.00, fDropF + (0.5 - wPlume.b) * 0.16 + 0.14 * smoothstep(0.45, 0.95, fE)),
      material.ffTime.w > 0.5);
    let sheetAlpha = clamp(sideEdge * footSoft * max(streakBreak, 1.0 - smoothstep(0.0, 3.0, fD)), 0.0, 1.0);
    if (sheetAlpha < 0.02) {
      discard;
    }

    // refraction: the opaque body behind (pbrStreamFallBody10) = deep water; past its ragged sides / foot the cliff
    let refrPos = input.vPosition + ffNWorld * 0.1;
    ffRefract = decodeToLinear(sampleScreenCopy(uOpaqueColorTexture, uBrdfLutSampler, refrPos, 1.5).rgb);
    // over the top ~14 cm no body lies behind the sheet (only the rim): refract a lit water tone there
    let ffNoBody = 1.0 - smoothstep(0.02, 0.14, fD);
    ffRefract = mix(ffRefract, material.ffDeep.rgb * 1.15, ffNoBody);

    // crest whitewater: continuous from the ribbon's lip rapids into a lacy band down to ~0.85 m
    let crestEnd = 0.85 + (wFine.b - 0.5) * 0.28 + (wPlume.b - 0.5) * 0.18;
    let crestBand = smoothstep(0.18, 0.32, fD) * (1.0 - smoothstep(crestEnd - 0.2, crestEnd + 0.15, fD));
    let lace = smoothstep(0.18, 0.52, wFine.b * 0.6 + wMid.a * 0.4 + 0.06);
    let crest = crestBand * mix(0.65, 1.0, lace) * smoothstep(1.02, 0.8, fE);
    // frothy surge plumes + aerated streaks between them + the white veil the sheet gains as it drops
    let streakFoam = smoothstep(0.42, 0.72, ffStreak * 0.7 + wMid.a * 0.3 + fDrop * 0.2 + (surge - 0.5) * 0.12);
    let plumeFoam = mix(0.7, 0.92, surge) * plume;
    let froth = max(plumeFoam, streakFoam * 0.8) * smoothstep(0.3, 0.7, fD);
    let dropVeil = 0.6 * smoothstep(0.1, 0.65, fDrop) * (0.7 + 0.3 * wMid.a);
    let aer = clamp(max(max(crest, froth), dropVeil), 0.0, 1.0);
    // match the stream ribbon's frothy lip streaks at d=0 and grow seamlessly into the lacy crest band
    let lipFoamStart = mix(0.22, 0.48, lace) * smoothstep(1.0, 0.72, fE);
    ffAeration = mix(lipFoamStart, aer, smoothstep(0.12, 0.32, fD));
    ffCalm = calm;
    ffPlumeB = wPlume.b;
    ffSurge = surge;

    alpha = clamp(sheetAlpha * mix(0.93, 1.0, max(ffAeration, 1.0 - calm)), 0.0, 1.0);
    albedo = vec3<f32>(1.0);

    if (material.inkMask.x > 0.0 || material.inkMask.y < 1.19) {
      ffInkK = inkMaskAt(input.vPosition);
      ffInkOut = (1.0 - smoothstep(pxS, pxS * 2.2, sideEdge)) * ffInkK;
    }
  }
`,
      lobePreLighting: /* wgsl */ `
  var ffSunCol = vec3<f32>(0.0);
  var ffSunDir = vec3<f32>(0.0, 1.0, 0.0);
  var ffSunVis: f32 = 1.0;
`,
      lobePerLight: /* wgsl */ `
  if (light.kind == LIGHT_DIRECTIONAL) {
    ffSunCol += light.color * attenuation;
    ffSunDir = lightDir;
    ffSunVis = min(ffSunVis, shadow);
  }
`,
      lobePostLighting: /* wgsl */ `
  {
    let V = normalize(viewDir);
    let N = ffNWorld;
    let NdV = clamp(dot(N, V), 1e-3, 1.0);
    let NdL = max(dot(N, ffSunDir), 0.0);

    // luminous teal core: the refracted body tinted once more + backlit translucency (Henyey-Greenstein-like lobe)
    let bodyTint = material.ffDeep.rgb;
    let hg = pow(clamp(dot(-V, ffSunDir), 0.0, 1.0), 3.0) * 0.55 + 0.22;
    let transCol = mix(ffRefract * mix(vec3<f32>(1.0), bodyTint * 2.2, 0.35), bodyTint * 1.2, 0.4);
    let waterCore = transCol * (0.85 + 0.3 * ffStreak) + bodyTint * ffSunCol * hg * 0.65;

    // glassy over-roll: smooth sky reflection + a GGX sun glint (roughness 0.05 -> 0.22 as the sheet aerates)
    let rough = mix(0.05, 0.22, ffCalm);
    let fresnel = 0.02 + 0.98 * pow(1.0 - NdV, 5.0);
    var R = reflect(-V, N);
    R.y = max(R.y, 0.04);
    // r5: the east-facing lip sees the bright sky more than the sun: a soft sky sheen on the smooth top ~35 cm
    let lipSkyBoost = mix(1.06, 1.0, ffCalm);
    let skyRefl = sampleEnvironment(R, rough) * material.ffDeep.w * lipSkyBoost;
    let sr = max(rough, 0.1); // the sun lobe keeps >= 0.1 so the glint is a ribbon, not a 1-px sparkle
    let a2 = sr * sr * sr * sr;
    let H = normalize(V + ffSunDir);
    let NdH = max(dot(N, H), 0.0);
    let dd = NdH * NdH * (a2 - 1.0) + 1.0;
    let ggxD = a2 / (3.14159265 * dd * dd);
    let kV = sr * sr * 0.5;
    let ggxV = 0.25 / ((NdL * (1.0 - kV) + kV) * (NdV * (1.0 - kV) + kV));
    let fH = 0.02 + 0.98 * pow(1.0 - clamp(dot(V, H), 0.0, 1.0), 5.0);
    let glint = ffSunCol * (ggxD * ggxV * fH * NdL * ffSunVis * (1.0 - ffAeration));
    let water = ffSoftCap(mix(waterCore, skyRefl, fresnel * mix(0.9, 0.72, ffCalm)) + glint, 1.1, material.ffFoamShade.w);

    // r5: aerated froth scatters sky and transmitted sun from all sides (cloud-sea light language), not Lambert: the
    // east face is on the shade side, so a sun-only term kept 97 % of it on the shade tone
    let skyUp = clamp(N.y * 0.5 + 0.5, 0.0, 1.0);
    let sideWrap = clamp(dot(N, ffSunDir) * 0.35 + 0.65, 0.0, 1.0);
    let plumeLit = smoothstep(0.2, 0.8, ffPlumeB * 0.52 + ffSurge * 0.24 + skyUp * 0.14 + sideWrap * 0.22);
    var foamCol = mix(material.ffFoamShade.rgb, material.ffFoamLit.rgb, plumeLit) * (0.92 + 0.22 * ffSunVis + hg * 0.18);
    // the foam is never darker than the water it aerates (no murky grey froth)
    foamCol = max(foamCol, water * 1.15);
    let foam = ffSoftCap(foamCol, 1.0, material.ffFoamLit.w);
    // final ceiling follows the foam share: glassy water <= 1.48, foam <= 1.22
    var col = ffSoftCap(mix(water, foam, ffAeration * 0.95), mix(1.1, 1.0, ffAeration), mix(material.ffFoamShade.w, material.ffFoamLit.w, ffAeration));
    // crown-key floor (the ink filter keys red ~0 with green / blue ~0.5)
    col.r = max(col.r, col.g * 0.06);

    if (ffInkK > 0.0) {
      col = mix(col, material.ffInk.rgb, ffInkK * material.ffInk.w);
      col = mix(col, vec3<f32>(0.0), ffInkOut);
    }
    finalColor = col;
  }
`,
    },
  },
};

/**
 * The opaque water body 3-6 cm behind the blended sheet (as in wave 9: it writes depth, so the ink filter sees one smooth
 * curtain, and it is what the sheet refracts). It bows with the sheet (1.0x, locked parallel), keeps its ragged sides
 * (same warped uv) and dissolves over 0.68..0.92 dHit, ahead of the sheet's own foot (0.84..1.04). With `water10Mist=1`
 * (Neon r7) both feet flip the noise sign and taper the edges: body 0.66..0.90, sheet 0.80..1.00.
 */
const fallBody10Bit: ShaderBit = {
  name: 'pbrStreamFallBody10',
  textures: ['ffWavesA', 'ffWavesB', 'giProbe'],
  bindings: {
    material: {
      ffTime: 'vec4<f32>', // (time, dHit, summer01, r7 foot taper 0/1), shared with the sheet
      ffDeep: 'vec4<f32>', // (core water linear, 0)
      ffInk: 'vec4<f32>', // (paper linear, amount)
      ffWind: 'vec4<f32>', // (wind dir x, z, lip centre along the wind m, 0)
      zGi: 'vec4<f32>',
    },
  },
  gpu: {
    header: /* wgsl */ `
${PROBE_TOON_WGSL}
${GUST_WGSL}
`,
    vertex: { beforeTransform: bowWgsl('1.0') }, // r5: locked parallel 3-6 cm behind the sheet (0.85x slid out sideways)
    fragment: {
      material: /* wgsl */ `
  var fbInkK: f32 = 0.0;
  var fbStreak: f32 = 0.5;
  var fbDrop: f32 = 0.0;
  {
    let fU = input.vUV.x;
    let fD = max(input.vUV.y, 0.0);
    let fE = clamp(input.vColor.a, 0.0, 1.0);
    let fT = material.ffTime.x;
    let fDropF = fD / max(material.ffTime.y, 1.0);
    let fDrop = clamp(fDropF, 0.0, 1.0);
    let fAcc = pow(fD + 0.35, 0.78);
    let wWarp = sampleFfWavesB(vec2<f32>(fU * 0.32 + 0.17, fAcc * 0.11 - fT * 0.55));
    let uW = fU + (wWarp.b - 0.5) * (0.48 + 0.52 * fDrop);
    let wPlume = sampleFfWavesA(vec2<f32>(uW * 0.25, fAcc * 0.15 - fT * 0.92));
    let wMid = sampleFfWavesA(vec2<f32>(uW * 0.58 + 0.37, fAcc * 0.31 - fT * 1.85));
    // the sheet's own side edge (pbrStreamFall10), so the body never shows past the water
    let rag = smoothstep(0.06, 0.85, fD);
    let edgeN = ((wPlume.b - 0.5) * 0.44 + (wMid.b - 0.5) * 0.22) * rag;
    // the body's edges stay strictly inside the sheet so it never peeks out at the crest or sides
    let sideEdge = 1.0 - smoothstep(0.64 - fDrop * 0.14, 0.90 - fDrop * 0.14, fE + edgeN);
    // Neon r7 (water10Mist=1): the same flipped sign and edge taper, still ahead of the sheet's foot
    let foot = select(1.0 - smoothstep(0.68, 0.92, fDropF + (wPlume.b - 0.5) * 0.24),
      1.0 - smoothstep(0.66, 0.90, fDropF + (0.5 - wPlume.b) * 0.16 + 0.14 * smoothstep(0.45, 0.95, fE)),
      material.ffTime.w > 0.5);
    if (sideEdge * foot < 0.3) {
      discard;
    }
    fbStreak = wPlume.b * 0.6 + wMid.b * 0.4;
    fbDrop = fDrop;
    albedo = vec3<f32>(1.0);
    alpha = 1.0;
    if (material.inkMask.x > 0.0 || material.inkMask.y < 1.19) {
      fbInkK = inkMaskAt(input.vPosition);
    }
  }
`,
      lobePreLighting: /* wgsl */ `
  var fbSunCol = vec3<f32>(0.0);
  var fbSunDir = vec3<f32>(0.0, 1.0, 0.0);
  var fbSunVis: f32 = 1.0;
`,
      lobePerLight: /* wgsl */ `
  if (light.kind == LIGHT_DIRECTIONAL) {
    fbSunCol += light.color * attenuation;
    fbSunDir = lightDir;
    fbSunVis = min(fbSunVis, shadow);
  }
`,
      lobePostLighting: /* wgsl */ `
  {
    let N = normalize(normal);
    let NdL = max(dot(N, fbSunDir), 0.0);
    let gi = giProbeToon(input.vPosition, N, material.zGi);
    // deep teal water lit through itself (wrapped sun + sky fill), lighter where the plumes run thick and at the crest
    let crestGlow = 1.0 + 0.35 * (1.0 - smoothstep(0.02, 0.10, fbDrop));
    let light = (fbSunCol * (0.42 + 0.38 * NdL) * mix(0.68, 1.0, fbSunVis) * 0.52 + gi.rgb * 0.65 + vec3<f32>(0.34, 0.44, 0.5) * gi.w) * crestGlow;
    let airTone = mix(vec3<f32>(0.76, 0.78, 0.8), vec3<f32>(0.62, 0.84, 0.92), material.ffTime.z);
    let coreTone = mix(material.ffDeep.rgb, airTone, 0.35 * fbDrop);
    var col = coreTone * light * (0.85 + 0.45 * fbStreak);
    col = min(col, vec3<f32>(1.2));
    col.r = max(col.r, col.g * 0.06);
    if (fbInkK > 0.0) {
      col = mix(col, material.ffInk.rgb, fbInkK * material.ffInk.w);
    }
    finalColor = col;
  }
`,
    },
  },
};

/** Quads of a row grid, front face = the outward-and-up side (= fall.ts). */
function stitch(b: MeshBuilder, rows: number[], nC: number, dx: number, dz: number): void {
  for (let r = 0; r < rows.length - 1; r++) {
    for (let c = 0; c < nC - 1; c++) {
      const a = rows[r] + c;
      const bb = rows[r] + c + 1;
      const cc = rows[r + 1] + c + 1;
      const d2 = rows[r + 1] + c;
      const pa = b.getPosition(a);
      const pb = b.getPosition(bb);
      const pc = b.getPosition(cc);
      const e1 = [pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]];
      const e2 = [pc[0] - pa[0], pc[1] - pa[1], pc[2] - pa[2]];
      const nx = e1[1] * e2[2] - e1[2] * e2[1];
      const ny = e1[2] * e2[0] - e1[0] * e2[2];
      const nz = e1[0] * e2[1] - e1[1] * e2[0];
      if (nx * dx + ny * 0.3 + nz * dz >= 0) b.quad(a, bb, cc, d2);
      else b.quad(a, d2, cc, bb);
    }
  }
}

export function buildFall10(parent: Container3D, lip: LipColumn[], flow: [number, number], lipWidth: number): FallResult {
  let cx = 0;
  let cy = 0;
  let cz = 0;
  for (const p of lip) {
    cx += p.x;
    cy += p.y;
    cz += p.z;
  }
  cx /= lip.length;
  cy /= lip.length;
  cz /= lip.length;
  // jet direction: between the flow direction and the rim normal (= fall.ts)
  const rl = Math.hypot(cx, cz) || 1;
  let dx = flow[0] * 0.45 + (cx / rl) * 0.55;
  let dz = flow[1] * 0.45 + (cz / rl) * 0.55;
  const dl = Math.hypot(dx, dz) || 1;
  dx /= dl;
  dz /= dl;
  const nC = lip.length;

  // the sheet: rows on the jet's parabola, welded onto the ribbon's curved rim lip row at d = 0
  const b = new MeshBuilder();
  const rowStart: number[] = [];
  for (const d of DROPS) {
    const out = fallOut(d);
    const widen = 1 + 0.035 * d;
    const slope = Math.min(60, FALL_V0 / Math.sqrt(2 * G * Math.max(d, 1e-4)));
    const nl = Math.hypot(1, slope);
    rowStart.push(b.vertexCount);
    for (let c = 0; c < nC; c++) {
      const p = lip[c];
      const e = Math.abs(2 * p.u - 1);
      const vx = cx + (p.x - cx) * widen + dx * out;
      const vz = cz + (p.z - cz) * widen + dz * out;
      b.addVertex(
        vx,
        p.y - d,
        vz,
        dx / nl,
        slope / nl,
        dz / nl,
        (p.u - 0.5) * lipWidth * widen,
        d,
        [1, 1, 1, e],
      );
    }
  }
  stitch(b, rowStart, nC, dx, dz);

  passBitRegistry.getOrAllocate('blendedRefraction', RenderPassBit.BLENDED_REFRACTION);
  const summer = SLICE.season === 'summer';
  const material = new Material3D({
    baseColor: 0xffffff,
    metallic: 0,
    roughness: 0.12,
    alphaMode: 'blend',
    doubleSided: true,
    vertexColors: true,
    extraBits: [pbrFall10Bit, inkMaskBit],
    label: 'meadow-stream-fall',
  });
  material.disablePass('transparent');
  material.enablePass('blendedRefraction');
  material.state.depthMask = false;
  probeMaterial(material as never, 'meadow', 'stone');
  // Neon r3 section 3.4
  const deep = hexToLinear(summer ? 0x1e9bb4 : 0x2d8992);
  // r5: shade froth lifted from steel grey to airy sky-aqua / soft lavender; autumn lit froth #FCE9D4
  const foamLit = hexToLinear(summer ? 0xf5fafc : 0xfce9d4);
  const foamShade = hexToLinear(summer ? 0xaed8ec : 0xc8bcc8);
  const paper = hexToLinear(PALETTE.paperMeadow);
  // the gust front's coordinate along the wind at the lip centre (wind.ts: gustCoord runs along WIND.dir)
  const alongW = cx * WIND.dirX + cz * WIND.dirZ;
  const ffTime = new Float32Array([0, FALL10_DHIT, summer ? 1 : 0, WATER10_MIST ? 1 : 0]);
  const ffWind = new Float32Array([WIND.dirX, WIND.dirZ, alongW, 0]);
  material.data.ffTime = ffTime;
  material.data.ffDeep = new Float32Array([deep[0], deep[1], deep[2], summer ? 0.78 : 0.8]);
  material.data.ffInk = new Float32Array([paper[0], paper[1], paper[2], 0.85]);
  material.data.ffFoamLit = new Float32Array([foamLit[0], foamLit[1], foamLit[2], 1.22]);
  material.data.ffFoamShade = new Float32Array([foamShade[0], foamShade[1], foamShade[2], 1.48]);
  material.data.ffWind = ffWind;
  bindWaterTex(material, 'ffWavesA', 'water10WavesA');
  bindWaterTex(material, 'ffWavesB', 'water10WavesB');
  registerInkMaskMaterial(material as never);
  const mesh = new Mesh3D({
    geometry: b.toGeometry(),
    material,
    castShadow: false,
    receiveShadow: false,
    label: 'meadow-stream-fall',
    parent,
  });
  registerRefractiveMesh(mesh);

  // the opaque body: the sheet's rows from d >= 0.035 down, tucked cleanly behind the sheet
  const body = new MeshBuilder();
  const bodyRows: number[] = [];
  for (const d of DROPS) {
    if (d < 0.03) continue;
    const inset = 0.045 + 0.025 * Math.min(1, d / 0.35);
    const out = fallOut(d);
    const widen = 1 + 0.035 * d;
    const slope = Math.min(60, FALL_V0 / Math.sqrt(2 * G * Math.max(d, 1e-4)));
    const nl = Math.hypot(1, slope);
    const nx = dx / nl;
    const ny = slope / nl;
    const nz = dz / nl;
    bodyRows.push(body.vertexCount);
    for (let c = 0; c < nC; c++) {
      const p = lip[c];
      const e = Math.abs(2 * p.u - 1);
      const bx = cx + (p.x - cx) * widen + dx * out - nx * inset;
      const bz = cz + (p.z - cz) * widen + dz * out - nz * inset;
      body.addVertex(bx, p.y - d - ny * inset, bz, nx, ny, nz, (p.u - 0.5) * lipWidth * widen, d, [1, 1, 1, e]);
    }
  }
  stitch(body, bodyRows, nC, dx, dz);
  const backing = new Material3D({
    baseColor: 0xffffff,
    metallic: 0,
    roughness: 0.4,
    doubleSided: true,
    vertexColors: true,
    extraBits: [fallBody10Bit, inkMaskBit],
    label: 'meadow-stream-fall-body',
  });
  probeMaterial(backing as never, 'meadow', 'stone');
  backing.data.ffTime = new Float32Array(ffTime); // Material3D copies it: index.ts writes both clocks
  backing.data.ffDeep = new Float32Array([deep[0], deep[1], deep[2], 0]);
  backing.data.ffInk = new Float32Array([paper[0], paper[1], paper[2], 0.85]);
  backing.data.ffWind = ffWind;
  bindWaterTex(backing, 'ffWavesA', 'water10WavesA');
  bindWaterTex(backing, 'ffWavesB', 'water10WavesB');
  registerInkMaskMaterial(backing as never);
  new Mesh3D({
    geometry: body.toGeometry(),
    material: backing,
    castShadow: false,
    receiveShadow: false,
    label: 'meadow-stream-fall-body',
    parent,
  });

  // the un-bowed centre line (the mist and the spray keep using it; step 4 moves the mist into the wind)
  const at = (d: number): { x: number; y: number; z: number } => ({ x: cx + dx * fallOut(d), y: cy - d, z: cz + dz * fallOut(d) });
  return { mesh, material, foot: at(FALL_LEN), dir: [dx, dz], at, halfWidth: lipWidth / 2, backing };
}
