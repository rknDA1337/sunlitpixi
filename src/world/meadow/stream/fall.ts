import { Container3D, Material3D, Mesh3D, RenderPassBit, passBitRegistry, screenSpaceFuncsBit, type ShaderBit } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { MeshBuilder, hexToLinear, mixRGBA } from '../../../geometry/kit/index.ts';
import { PROBE_TOON_WGSL, probeMaterial } from '../../../look/gi/probes/probeLook';
import { inkMaskBit, registerInkMaskMaterial } from '../../../look/inkMask';
import { makeToon } from '../../../look/materials';
import { PALETTE } from '../../../look/palette';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { groundY } from './course';
import type { LipColumn } from './ribbon';
import { streamFallBit } from './streamBits';
import { registerRefractiveMesh } from './refractiveRegistry';
import { bindWaterTex } from './waterTextures';

/**
 * The fall (owner: stream, wave 5): a curved sheet that leaves the rim lip as a jet and drops into the cloud sea.
 * Water leaves the lip at `V0` m/s, so it arcs out `V0 * sqrt(2 d / g)` metres while it falls d metres: it clears the
 * hull's ledges and reads as real falling water, not a flat card on the cliff. One opaque draw: streamFallBit discards
 * the gaps (ragged sides, streaks that break up toward the bottom), so no alpha blending.
 */

export const FALL_LEN = 12.5;
const V0 = 1.8;
/** The speed (m/s) at which the water leaves the lip; the droplets in the spray mesh start from the same arc. */
export const FALL_V0 = V0;
const G = 9.81;
/** Drop below the lip of every row, m (dense near the lip where the sheet bends most). */
const DROPS = [-0.03, 0.15, 0.4, 0.8, 1.4, 2.2, 3.2, 4.4, 5.8, 7.4, 9.1, 10.8, FALL_LEN];
/**
 * water-9 (slice only): the sheet starts ON the ribbon's lip row (d 0, no overlap, no seam) and its first rows follow the
 * jet's own parabola densely, so the crest is a rounded over-roll (the parabola's radius at the top is V0^2 / g ~0.33 m)
 * instead of one hard fold. `slice=0` keeps DROPS (the shipped frame).
 */
const DROPS_SLICE = [0, 0.012, 0.035, 0.07, 0.12, 0.19, 0.28, 0.4, 0.55, 0.75, 1.0, 1.35, 1.8, 2.4, 3.2, 4.2, 5.4, 6.8, 8.4, 10.2, FALL_LEN];

export interface FallResult {
  mesh: Mesh3D;
  material: ToonMaterial | Material3D;
  /** Where the sheet ends (world), for the mist. */
  foot: { x: number; y: number; z: number };
  /** Unit outward direction (xz) of the jet. */
  dir: [number, number];
  /** The centre of the sheet after a drop of d metres (world). */
  at(d: number): { x: number; y: number; z: number };
  /** Half the sheet's width at the lip, m (it widens by 3.5 % per metre of drop). */
  halfWidth: number;
  /** water-9 (slice): the opaque water body behind the sheet (its clock is ffTime too); null with `slice=0`. */
  backing: Material3D | null;
}

const pbrFallBit: ShaderBit = {
  name: 'pbrStreamFall9',
  requires: [screenSpaceFuncsBit],
  textures: ['ffWavesA', 'ffWavesB', 'giProbe'],
  bindings: {
    material: {
      ffTime: 'vec4<f32>', // (time, fallLen, summer01, 0)
      ffDeep: 'vec4<f32>', // (deepR, G, B linear, reflStrength)
      ffInk: 'vec4<f32>',  // (paperR, G, B, amount)
      ffFoam: 'vec4<f32>', // water-9: crest / plume foam colour (linear) + foam peak ceiling (linear, 1.25)
      ffShape: 'vec4<f32>', // water-9: (crest depth m, crest coverage, plume opacity lo, plume opacity hi)
      zGi: 'vec4<f32>',
    },
  },
  gpu: {
    header: /* wgsl */ `
${PROBE_TOON_WGSL}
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
    fragment: {
      material: /* wgsl */ `
  var ffAeration: f32 = 0.0;
  var ffCrest: f32 = 0.0;
  var ffNWorld = vec3<f32>(0.0, 1.0, 0.0);
  var ffRefract = vec3<f32>(0.1, 0.5, 0.6);
  var ffInkOut: f32 = 0.0;
  var ffInkK: f32 = 0.0;
  var ffStreak: f32 = 0.5;
  {
    let fU = input.vUV.x;
    let fD = max(input.vUV.y, 0.0);
    let fE = clamp(input.vColor.a, 0.0, 1.0);
    let fT = material.ffTime.x;
    let fL = max(material.ffTime.y, 1.0);
    let fDrop = clamp(fD / fL, 0.0, 1.0);

    // Accelerating falling water UVs (stretched vertically for silky flowing streaks, not isotropic dots)
    let uv1 = vec2<f32>(fU * 0.9, fD * 0.08 - fT * 1.6);
    let uv2 = vec2<f32>(fU * 1.7 + 0.37, fD * 0.18 - fT * 2.5);
    let wA = sampleFfWavesA(uv1);
    let wB = sampleFfWavesB(uv2);
    // coarse plumes: low frequency across, slow drift down (a few thick frothy columns, not thin stripes)
    let wC = sampleFfWavesA(vec2<f32>(fU * 0.23 + 0.13, fD * 0.021 - fT * 0.45));
    // crest lace: fine, fast, only near the lip
    let wL = sampleFfWavesB(vec2<f32>(fU * 1.3 + 0.71, fD * 0.6 - fT * 1.15));

    let gN = normalize(normal);
    let tanN = normalize(ffUnpack(wA.rg, 0.85) + vec3<f32>(ffUnpack(wB.rg, 0.4).xy, 0.0));
    let right = normalize(cross(vec3<f32>(0.0, 1.0, 0.0), gN) + vec3<f32>(1e-4, 0.0, 0.0));
    let down = cross(gN, right);
    // the glassy over-roll keeps a calm normal (its curve is the geometry); the ripple tilt grows below it
    let calm = smoothstep(0.02, 0.35, fD);
    ffNWorld = normalize(gN + (right * tanN.x * 0.5 + down * tanN.y * 0.3) * mix(0.25, 1.0, calm));
    normal = ffNWorld;

    // Ragged, feathered side edges (coarse + fine noise); solid at the lip so the sheet meets the ribbon's banks
    let rag = smoothstep(0.05, 0.9, fD);
    let edgeN = (wC.b - 0.5) * 0.42 + (wA.b - 0.5) * 0.2;
    let sideEdge = 1.0 - smoothstep(0.76 - fDrop * 0.16, 1.04 - fDrop * 0.16, fE + edgeN * rag);
    let pxS = max(fwidth(sideEdge), 1e-4);
    ffStreak = wA.b * 0.72 + wB.b * 0.28;
    let plume = smoothstep(0.4, 0.6, wC.b);
    // gaps open only low on the sheet and between the plumes (the top third reads as one body of water)
    let gapOpen = smoothstep(0.3, 0.95, fDrop) * (1.0 - plume * 0.7);
    let streakBreak = smoothstep(mix(-0.3, 0.3, gapOpen), 0.62, ffStreak);
    let sheetAlpha = clamp(sideEdge * max(streakBreak, 1.0 - smoothstep(0.0, 3.0, fD)), 0.0, 1.0);
    if (sheetAlpha < 0.02) {
      discard;
    }

    // Screen-space refraction: behind the sheet is its opaque water body (fallBodyBit), so this shows deep water and,
    // only at the ragged sides and the foot, a blurred glimpse of the cliff
    let refrPos = input.vPosition + ffNWorld * 0.1;
    ffRefract = decodeToLinear(sampleScreenCopy(uOpaqueColorTexture, uBrdfLutSampler, refrPos, 1.5).rgb);
    // over the top ~10 cm no body lies behind the sheet (only the rim's dark soil): refract a lit water tone there
    let ffNoBody = 1.0 - smoothstep(0.004, 0.012, fD);
    ffRefract = mix(ffRefract, material.ffDeep.rgb * 1.6, ffNoBody);

    // Crest whitewater: a lacy band over the top ~ffShape.x metres, after a few cm of glassy over-roll
    let crestEnd = material.ffShape.x + (wL.a - 0.5) * 0.28 + (wC.b - 0.5) * 0.18;
    let crestBand = smoothstep(0.012, 0.07, fD) * (1.0 - smoothstep(crestEnd - 0.2, crestEnd + 0.12, fD));
    let lace = smoothstep(0.18, 0.52, wL.a * 0.7 + wA.a * 0.3 + 0.12);
    ffCrest = crestBand * mix(material.ffShape.y * 0.75, 1.0, lace) * smoothstep(1.02, 0.8, fE);
    // Frothy plumes: dense white centre columns (ffShape.z..w opacity) + aerated streaks between them
    let streakFoam = smoothstep(0.42, 0.72, ffStreak * 0.7 + wA.a * 0.3 + fDrop * 0.2);
    let plumeFoam = mix(material.ffShape.z, material.ffShape.w, smoothstep(0.35, 0.7, ffStreak)) * plume;
    let froth = max(plumeFoam, streakFoam * 0.8) * smoothstep(0.08, 0.5, fD);
    // whiter fall (lead 16:10): the sheet aerates as it drops, a white veil over the lower sheet between the streaks
    let dropVeil = 0.6 * smoothstep(0.1, 0.65, fDrop) * (0.7 + 0.3 * wA.a);
    ffAeration = clamp(max(max(ffCrest, froth), dropVeil), 0.0, 1.0);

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
    let NdV = clamp(dot(N, V), 0.0, 1.0);
    let NdL = max(dot(N, ffSunDir), 0.0);
    let gi = giProbeToon(input.vPosition, N, material.zGi);

    // turquoise body: the refracted water body behind (fallBodyBit) tinted once more, plus own scattered light
    let bodyTint = material.ffDeep.rgb;
    let transCol = mix(ffRefract * mix(vec3<f32>(1.0), bodyTint * 2.2, 0.35), bodyTint * 1.2, 0.4);
    let sss = pow(clamp(dot(-V, ffSunDir), 0.0, 1.0), 3.0) * 0.45 + 0.25;
    let waterCore = transCol * (0.85 + 0.3 * ffStreak) + bodyTint * ffSunCol * sss * 0.55;

    let fresnel = 0.02 + 0.98 * pow(1.0 - NdV, 5.0);
    var R = reflect(-V, N);
    R.y = max(R.y, 0.04);
    let skyRefl = sampleEnvironment(R, 0.14) * material.ffDeep.w;

    // aerated water scatters light through itself: wrapped sun (bright even on the shade side) + sky fill
    let foamLight = ffSunCol * (0.62 + 0.38 * NdL) * mix(0.55, 1.0, ffSunVis) * 0.5 + gi.rgb * 0.55 + vec3<f32>(0.3, 0.36, 0.4) * gi.w;
    let water = ffSoftCap(mix(waterCore, skyRefl, fresnel * 0.75), 1.1, 1.5);
    // whiter fall (lead 16:10): the foam is never darker than the water it aerates (at trailer distance the sky-lit sheet
    // outshone the shade-lit foam, so more foam read grey). The floor is the water itself brightened, so it keeps the
    // water's own pale aqua (a warm sun-lit boost turned the sheet peach); the foam ceiling (ffFoam.w 1.25) still caps it
    let foamCol = max(material.ffFoam.rgb * foamLight, water * 1.25);
    let foam = ffSoftCap(foamCol, 1.0, material.ffFoam.w);
    // final ceiling follows the foam share: steady water <= 1.5, foam <= ffFoam.w (1.25)
    var col = ffSoftCap(mix(water, foam, ffAeration * 0.95), mix(1.1, 1.0, ffAeration), mix(1.5, material.ffFoam.w, ffAeration));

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
 * water-9 (slice): the opaque water body 6 cm behind the blended sheet. The blended pass cannot write depth, so without
 * it the ink filter printed the cliff's strata creases and the rim edge through the falling water, and the sheet
 * refracted the strata. The body writes depth (the filter sees one smooth curtain) and is what the sheet refracts: deep
 * turquoise water, not rock. It keeps the sheet's ragged sides (same uv noise) and dissolves at the foot into the spray.
 */
const fallBodyBit: ShaderBit = {
  name: 'pbrStreamFallBody9',
  textures: ['ffWavesA', 'giProbe'],
  bindings: {
    material: {
      ffTime: 'vec4<f32>', // (time, fallLen, summer01, 0)
      ffDeep: 'vec4<f32>', // (deepR, G, B linear, 0)
      ffInk: 'vec4<f32>',  // (paperR, G, B, amount)
      zGi: 'vec4<f32>',
    },
  },
  gpu: {
    header: /* wgsl */ `
${PROBE_TOON_WGSL}
`,
    fragment: {
      material: /* wgsl */ `
  var fbInkK: f32 = 0.0;
  var fbStreak: f32 = 0.5;
  {
    let fU = input.vUV.x;
    let fD = max(input.vUV.y, 0.0);
    let fE = clamp(input.vColor.a, 0.0, 1.0);
    let fT = material.ffTime.x;
    let fDrop = clamp(fD / max(material.ffTime.y, 1.0), 0.0, 1.0);
    let wA = sampleFfWavesA(vec2<f32>(fU * 0.9, fD * 0.08 - fT * 1.6));
    let wC = sampleFfWavesA(vec2<f32>(fU * 0.23 + 0.13, fD * 0.021 - fT * 0.45));
    // the sheet's own side edge (pbrStreamFall9), so the body never shows past the water
    let rag = smoothstep(0.05, 0.9, fD);
    let edgeN = (wC.b - 0.5) * 0.42 + (wA.b - 0.5) * 0.2;
    let sideEdge = 1.0 - smoothstep(0.76 - fDrop * 0.16, 1.04 - fDrop * 0.16, fE + edgeN * rag);
    let foot = 1.0 - smoothstep(0.8, 0.97, fDrop + (wA.b - 0.5) * 0.3 + (wC.b - 0.5) * 0.2);
    if (sideEdge * foot < 0.3) {
      discard;
    }
    fbStreak = wA.b * 0.7 + wC.b * 0.3;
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
    // deep turquoise water lit through itself (wrapped sun + sky fill), lighter where the streaks run thick
    let light = fbSunCol * (0.35 + 0.45 * NdL) * mix(0.6, 1.0, fbSunVis) * 0.5 + gi.rgb * 0.6 + vec3<f32>(0.22, 0.3, 0.36) * gi.w;
    var col = material.ffDeep.rgb * light * (0.75 + 0.5 * fbStreak);
    col = min(col, vec3<f32>(1.2));
    if (fbInkK > 0.0) {
      col = mix(col, material.ffInk.rgb, fbInkK * material.ffInk.w);
    }
    finalColor = col;
  }
`,
    },
  },
};

/** Lowest height the sheet may take at (x, z) near the crest: 4 cm over the terrain (slice only). */
const sheetFloor = (x: number, z: number): number => groundY(x, z) + 0.04;

export const fallOut = (d: number): number => (d <= 0 ? d * 2.0 : V0 * Math.sqrt((2 * d) / G));

export function buildFall(parent: Container3D, lip: LipColumn[], flow: [number, number], lipWidth: number): FallResult {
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
  // jet direction: between the flow direction and the rim normal (radial), so it leaves the hull but keeps the flow
  const rl = Math.hypot(cx, cz) || 1;
  let dx = flow[0] * 0.45 + (cx / rl) * 0.55;
  let dz = flow[1] * 0.45 + (cz / rl) * 0.55;
  const dl = Math.hypot(dx, dz) || 1;
  dx /= dl;
  dz /= dl;

  const b = new MeshBuilder();
  const nC = lip.length;
  // white-cream foam at the lip, then a clear cyan body (deeper at the sides); the streaks brighten it to white
  const top = hexToLinear(0xf0fbf6);
  const body = hexToLinear(0x36b6d2);
  const side = hexToLinear(0x1fa0c0);
  const rowStart: number[] = [];
  const drops = SLICE.on ? DROPS_SLICE : DROPS;
  for (let r = 0; r < drops.length; r++) {
    const d = drops[r];
    const out = fallOut(d);
    const widen = 1 + 0.035 * d;
    // slope of the path (outward per metre of drop) -> outward-and-up surface normal (slice: the exact parabola, so
    // the over-roll's normal turns from up (the ribbon's) to outward without a crease)
    const slope = SLICE.on
      ? Math.min(60, V0 / Math.sqrt(2 * G * Math.max(d, 1e-4)))
      : Math.min(8, (V0 * Math.sqrt(2 / G) * 0.5) / Math.sqrt(Math.max(d, 0) + 0.03));
    const nl = Math.hypot(1, slope);
    rowStart.push(b.vertexCount);
    for (let c = 0; c < nC; c++) {
      const p = lip[c];
      const ox = (p.x - cx) * widen;
      const oz = (p.z - cz) * widen;
      const e = Math.abs(2 * p.u - 1);
      const lipFoam = 1 - Math.min(1, Math.max(0, (d - 0.3) / 2.2));
      const col = mixRGBA(mixRGBA(body, side, e * 0.85), top, lipFoam);
      const vx = cx + ox + dx * out;
      const vz = cz + oz + dz * out;
      const film = !SLICE.on && out < 0.56 ? sheetFloor(vx, vz) : -Infinity;
      const onFilm = film > p.y - d;
      b.addVertex(
        vx,
        onFilm ? film : p.y - d,
        vz,
        onFilm ? 0 : dx / nl,
        onFilm ? 1 : slope / nl,
        onFilm ? 0 : dz / nl,
        (p.u - 0.5) * lipWidth * widen,
        d,
        [col[0], col[1], col[2], e],
      );
    }
  }
  for (let r = 0; r < drops.length - 1; r++) {
    for (let c = 0; c < nC - 1; c++) {
      const a = rowStart[r] + c;
      const bb = rowStart[r] + c + 1;
      const cc = rowStart[r + 1] + c + 1;
      const d2 = rowStart[r + 1] + c;
      // front face = the outward-and-up side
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

  if (SLICE.on) {
    passBitRegistry.getOrAllocate('blendedRefraction', RenderPassBit.BLENDED_REFRACTION);
    const material = new Material3D({
      baseColor: 0xffffff,
      metallic: 0,
      roughness: 0.12,
      alphaMode: 'blend',
      doubleSided: true,
      vertexColors: true,
      extraBits: [pbrFallBit, inkMaskBit],
      label: 'meadow-stream-fall',
    });
    material.disablePass('transparent');
    material.enablePass('blendedRefraction');
    material.state.depthMask = false;
    probeMaterial(material as never, 'meadow', 'stone');
    const deep = hexToLinear(SLICE.season === 'summer' ? 0x1c96b2 : 0x248292);
    const paper = hexToLinear(PALETTE.paperMeadow);
    material.data.ffTime = new Float32Array([0, FALL_LEN, SLICE.season === 'summer' ? 1 : 0, 0]);
    material.data.ffDeep = new Float32Array([deep[0], deep[1], deep[2], 0.85]);
    material.data.ffInk = new Float32Array([paper[0], paper[1], paper[2], 0.85]);
    // water-9: crest + plume foam (Neon r2: #ECF7FC summer / #F6DFC8 autumn), peak <= 1.25 linear (soft cap)
    const foam = hexToLinear(SLICE.season === 'summer' ? 0xecf7fc : 0xf6dfc8);
    material.data.ffFoam = new Float32Array([foam[0], foam[1], foam[2], 1.25]);
    material.data.ffShape = new Float32Array([0.55, 0.85, 0.7, 0.85]);
    bindWaterTex(material, 'ffWavesA', 'waterWavesA');
    bindWaterTex(material, 'ffWavesB', 'waterWavesB');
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

    // the opaque water body: the sheet's rows from d 0.035 down, 6 cm in along the sheet normal (toward the cliff)
    const body = new MeshBuilder();
    const bodyRows: number[] = [];
    for (let r = 0; r < drops.length; r++) {
      const d = drops[r];
      if (d < 0.03) continue;
      const inset = 0.045 + 0.025 * Math.min(1, d / 0.35);
      const out = fallOut(d);
      const widen = 1 + 0.035 * d;
      const slope = Math.min(60, V0 / Math.sqrt(2 * G * Math.max(d, 1e-4)));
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
        body.addVertex(
          bx,
          p.y - d - ny * inset,
          bz,
          nx,
          ny,
          nz,
          (p.u - 0.5) * lipWidth * widen,
          d,
          [1, 1, 1, e],
        );
      }
    }
    for (let r = 0; r < bodyRows.length - 1; r++) {
      for (let c = 0; c < nC - 1; c++) {
        const a = bodyRows[r] + c;
        const bb = bodyRows[r] + c + 1;
        const cc = bodyRows[r + 1] + c + 1;
        const d2 = bodyRows[r + 1] + c;
        const pa = body.getPosition(a);
        const pb = body.getPosition(bb);
        const pc = body.getPosition(cc);
        const e1 = [pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]];
        const e2 = [pc[0] - pa[0], pc[1] - pa[1], pc[2] - pa[2]];
        const fx = e1[1] * e2[2] - e1[2] * e2[1];
        const fy = e1[2] * e2[0] - e1[0] * e2[2];
        const fz = e1[0] * e2[1] - e1[1] * e2[0];
        if (fx * dx + fy * 0.3 + fz * dz >= 0) body.quad(a, bb, cc, d2);
        else body.quad(a, d2, cc, bb);
      }
    }
    const backing = new Material3D({
      baseColor: 0xffffff,
      metallic: 0,
      roughness: 0.4,
      doubleSided: true,
      vertexColors: true,
      extraBits: [fallBodyBit, inkMaskBit],
      label: 'meadow-stream-fall-body',
    });
    probeMaterial(backing as never, 'meadow', 'stone');
    backing.data.ffTime = material.data.ffTime;
    backing.data.ffDeep = new Float32Array([deep[0], deep[1], deep[2], 0]);
    backing.data.ffInk = new Float32Array([paper[0], paper[1], paper[2], 0.85]);
    bindWaterTex(backing, 'ffWavesA', 'waterWavesA');
    registerInkMaskMaterial(backing as never);
    new Mesh3D({
      geometry: body.toGeometry(),
      material: backing,
      castShadow: false,
      receiveShadow: false,
      label: 'meadow-stream-fall-body',
      parent,
    });

    const at = (d: number): { x: number; y: number; z: number } => ({ x: cx + dx * fallOut(d), y: cy - d, z: cz + dz * fallOut(d) });
    return { mesh, material, foot: at(FALL_LEN), dir: [dx, dz], at, halfWidth: lipWidth / 2, backing };
  }

  const material = makeToon('stone', {
    vertexColors: true,
    outline: false,
    specularSize: 0.5,
    rimIntensity: 0,
    cloudShadows: 0.3,
    // the fall faces east (the shade side): it needs its own light to stay bright water
    emissive: { color: 0xaee8ec, strength: 0.24 },
    extraBits: [streamFallBit, inkMaskBit],
    label: 'meadow-stream-fall',
  });
  const sky = hexToLinear(0xbfe3f2);
  const paper = hexToLinear(PALETTE.paperMeadow);
  material.data.stTime = new Float32Array([0, 0, FALL_LEN, 0]);
  material.data.stSky = new Float32Array([sky[0], sky[1], sky[2], 0]);
  material.data.stInk = new Float32Array([paper[0], paper[1], paper[2], 0.85]);
  registerInkMaskMaterial(material);

  const mesh = new Mesh3D({
    geometry: b.toGeometry(),
    material,
    castShadow: false,
    receiveShadow: false,
    label: 'meadow-stream-fall',
    parent,
  });
  const at = (d: number): { x: number; y: number; z: number } => ({ x: cx + dx * fallOut(d), y: cy - d, z: cz + dz * fallOut(d) });
  return { mesh, material, foot: at(FALL_LEN), dir: [dx, dz], at, halfWidth: lipWidth / 2, backing: null };
}
