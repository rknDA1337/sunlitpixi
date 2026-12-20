import { Material3D, RenderPassBit, passBitRegistry, type ShaderBit } from '@pixi/3d';
import { screenSpaceFuncsBit } from '@pixi/3d';
import { hexToLinear } from '../../../geometry/kit/index.ts';
import { PROBE_TOON_WGSL, probeMaterial } from '../../../look/gi/probes/probeLook';
import { inkMaskBit, registerInkMaskMaterial } from '../../../look/inkMask';
import { PALETTE } from '../../../look/palette';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { PERF14 } from '../../../look/perf14Flag';
import { FORD_STONES } from '../foliage/pathStones';
import { MS_COMMON } from './mist10Bit';
import { WATER10_ALIVE, WATER10_ALIVE_DBG, WATER10_AUTUMN, WATER10_SSR, water10AliveOn } from './water10Flag';
import { getWaterSsrTexture } from './waterSsrPass';
import { bindWaterTex } from './waterTextures';

const SUMMER = SLICE.season === 'summer';
const AUT = WATER10_AUTUMN; // step 6 (Neon r13-r14): autumn calibration, default ON in autumn (`water10Autumn=0` = off)

// water-10 step 5 (Neon r10, opt-in `?water10Alive=1`): every step-5 line is spliced in by these JS template helpers, so
// with the flag off the shader is the step-4b one (same name, same WGSL code)
const ALIVE_TAG = WATER10_ALIVE || WATER10_ALIVE_DBG > 0;
const DBG = (code: string): string => (WATER10_ALIVE_DBG > 0 ? code : '');
const W = (on: boolean, code: string): string => (on ? code : '');
const A_SKY = water10AliveOn('sky');
const A_AERIAL = water10AliveOn('aerial');
const A_KELVIN = water10AliveOn('kelvin');
const A_PAWS = water10AliveOn('paws');
const A_GLINT = water10AliveOn('glint');
const A_CAUST = water10AliveOn('caust');

// Kelvin wakes behind the ford stones (Neon r10 2, r11 1): a bow pillow ridge, a broad smooth ridge on the 19.47 deg
// cusp lines (tan 0.3536; never aliases), divergent crests along it (lambda 0.42 m) and transverse arcs inside the wedge
// (0.48 m), decaying over ~2 m; returns the world height gradient (x, z), a restrained foam mask and a satin roughness
// band (the crests' slope energy turns into roughness where a wavelength gets under ~4 px).
const KELVIN_WGSL = /* wgsl */ `
fn wfKelvin(wp: vec2<f32>, st: vec4<f32>, flow: vec2<f32>, t: f32, px: f32) -> vec4<f32> {
  if (st.w < 0.5) { return vec4<f32>(0.0); }
  let d = wp - st.xy;
  let fLen = max(length(flow), 1e-4);
  let fDir = flow / fLen;
  let fLat = vec2<f32>(-fDir.y, fDir.x);
  let along = dot(d, fDir);
  let across = dot(d, fLat);
  let absAc = abs(across);
  let r = st.z;
  if (along < -r - 0.6 || along > 2.4 || absAc > r + 1.6) { return vec4<f32>(0.0); }
  let sgnAc = select(-1.0, 1.0, across >= 0.0);
  let dist = length(d);
  let rd = d / max(dist, 1e-3);
  // upstream bow pillow: a smooth ridge just off the stone face
  let xp = (dist - (r + 0.06)) / 0.10;
  let up = smoothstep(-0.2, 0.7, -along / max(r, 0.1));
  let gPill = rd * (0.32 * exp(-xp * xp) * (-2.0 * xp) * up);
  // divergent arms along the cusp lines (stationary crests, a little current flutter)
  let aPos = max(along, 0.0);
  let cuspY = max(along + r * 0.75, 0.0) * 0.3536 + r * 0.72;
  let armDist = absAc - cuspY;
  let wArm = 0.16 + 0.11 * aPos;
  let decay = exp(-aPos * 1.15) * (1.0 - smoothstep(1.5, 2.2, along)) * smoothstep(-0.08, 0.16, along);
  let envArm = exp(-(armDist * armDist) / (wArm * wArm)) * decay;
  let phiD = armDist * 15.0 + 0.45 * sin(t * 3.2 - along * 5.0);
  let nArm = normalize(vec2<f32>(-0.3536, sgnAc));
  let armW = fDir * nArm.x + fLat * nArm.y;
  let gEnv = armW * (-2.0 * (armDist / wArm) * envArm * 0.34);
  let blD = 1.0 - smoothstep(0.25, 0.5, 15.0 * px / 6.2832);
  let gDiv = armW * (-sin(phiD) * envArm * 0.42 * blD);
  // transverse arcs inside the wedge
  let inWedge = (1.0 - smoothstep(cuspY * 0.75, cuspY + 0.08, absAc)) * smoothstep(0.06, 0.26, along) * decay;
  let phiT = along * 13.0 + (across * across) / max(along + 0.35, 0.35) * 3.0 - t * 2.4;
  let blT = 1.0 - smoothstep(0.25, 0.5, 13.0 * px / 6.2832);
  let gTrans = fDir * (-sin(phiT) * inWedge * 0.18 * blT);
  // foam: the upstream collar and the first ~0.65 m of the arm edges only
  let bow = (1.0 - smoothstep(r - 0.02, r + 0.14, dist)) * smoothstep(-0.35, 0.45, -along / max(r, 0.1));
  let froth = envArm * (1.0 - smoothstep(0.35, 1.15, along)) * 0.62;
  let wakeRough = envArm * (0.09 + 0.14 * (1.0 - blD));
  return vec4<f32>(gPill + gEnv + gDiv + gTrans, clamp(max(bow * 0.95, froth), 0.0, 1.0), wakeRough);
}
`;

const ALIVE_HEADER = /* wgsl */ `
// water-10 step 5 (Neon r10 2c): analytic grazing colours for reflection rays that leave the screen (kept inside the
// GI occlusion, so the water under the oaks stays dark)
const WF_ANA_SKY = vec3<f32>(${SUMMER ? '0.34, 0.68, 1.12' : AUT ? '0.92, 0.58, 0.36' : '0.88, 0.62, 0.44'}); // r11: HDR sky level
const WF_ANA_BANK = vec3<f32>(${SUMMER ? '0.18, 0.34, 0.10' : '0.32, 0.18, 0.08'});
${A_PAWS ? MS_COMMON : ''}
${A_KELVIN ? KELVIN_WGSL : ''}
`;

// Cat's-paws (Neon r10 1, r11 2): ruffled tongues (~3.5 m along the wind x 0.85 m across, narrower than the stream,
// drifting at ~2 m/s; 30-40 % cover at the gust peak) where the shared gust
// front (msGlobalGust, the WIND front of wind.ts: dir (0.82, 0.57), 11.5 m/s) crosses the water, plus a faint breeze
const PAWS_WGSL = /* wgsl */ `
    let pawAlong = dot(wp.xz, vec2<f32>(0.82, 0.57));
    let gFront = msGlobalGust(t, pawAlong);
    let gBreeze = 0.34 * smoothstep(0.2, 0.9, 0.5 + 0.5 * sin(pawAlong * 0.22 - t * 1.9));
    let pawUv = vec2<f32>(pawAlong * 0.28 - t * 0.55, dot(wp.xz, vec2<f32>(-0.57, 0.82)) * 1.15);
    let pawN = wfNoise2(pawUv) * 0.62 + wfNoise2(pawUv * 2.1 + vec2<f32>(4.1, 1.7)) * 0.38;
    let pawFade = (1.0 - smoothstep(14.0, 32.0, dist)) * smoothstep(0.06, 0.22, wfVDepth);
    wfCatsPaw = smoothstep(0.54, 0.82, pawN) * clamp(gFront * 0.95 + gBreeze, 0.0, 1.0) * pawFade;
`;

const KELVIN_CALL = /* wgsl */ `
    // water-10 step 5 (Neon r10 2): Kelvin wakes behind the ford stones (normals here, foam in section 4)
    let wakeFade = 1.0 - smoothstep(12.0, 24.0, dist);
    let wkPx = length(fwidth(wp.xz));
    let wk0 = wfKelvin(wp.xz, material.wfS0, flow, t, wkPx);
    let wk1 = wfKelvin(wp.xz, material.wfS1, flow, t, wkPx);
    let wk2 = wfKelvin(wp.xz, material.wfS2, flow, t, wkPx);
    let wfWakeG = (wk0.xy + wk1.xy + wk2.xy) * wakeFade;
    let wfWakeFoam = max(wk0.z, max(wk1.z, wk2.z));
    let wfWakeRough = (wk0.w + wk1.w + wk2.w) * wakeFade;
    wfWakeK = clamp(length(wfWakeG) * 1.35, 0.0, 0.55);
${DBG('    wfWakeDbg = vec3<f32>(length(wfWakeG) * 4.0, wfWakeFoam, wfWakeRough * 4.0);')}
`;

const GLINT_N = /* wgsl */ `
    // water-10 step 5 (Neon r10 2a): a separate, sharper glint normal for the sparse sun glitter (lighting only)
    let nMicG = wfUnpack(wB.rg, (0.18 + 0.22 * wfCatsPaw) * gFadeN);
    let nGT = wfRnm(wfRnm(nMac, nMid), nMicG);
    wfGlintN = normalize(vec3<f32>(gN.x + nGT.x * 0.98 - wfWakeG.x * 0.45, max(gN.y, 0.2), gN.z - nGT.y * 0.98 - wfWakeG.y * 0.45));
`;

const WAKES_OLD = /* wgsl */ `    let wakes = max(wfStoneWake(wp.xz, material.wfS0, flow, t),
                max(wfStoneWake(wp.xz, material.wfS1, flow, t),
                    wfStoneWake(wp.xz, material.wfS2, flow, t))) * smoothstep(0.32, 0.68, fineFoam + 0.18);
`;

const ENV_OLD = /* wgsl */ `    let envSky = sampleEnvironment(R, wfReflRough) * mix(0.22, 1.0, smoothstep(0.42, 0.92, gi.w))
               * mix(WF_HAZE_TINT, vec3<f32>(1.0), smoothstep(0.05, 0.35, R.y));
`;

const ENV_NEW = /* wgsl */ `    let wfOccSky = mix(${A_SKY ? '0.34' : '0.22'}, 1.0, smoothstep(0.42, 0.92, gi.w));
    var envSky = sampleEnvironment(R, wfReflRough) * wfOccSky
               * mix(WF_HAZE_TINT, vec3<f32>(1.0), smoothstep(0.05, ${A_AERIAL ? 'mix(0.35, 0.62, farK)' : '0.35'}, R.y));
${W(A_SKY, `    {
      // water-10 step 5 (Neon r10 2c, r11 3): grazing misses blend 30 % toward an analytic sky, or toward the warm bank
      // bounce under the canopy, inside the same occlusion
      let bankW = (1.0 - smoothstep(0.02, 0.12, R.y)) * (1.0 - smoothstep(0.35, 0.85, gi.w));
      envSky = mix(envSky, mix(WF_ANA_SKY, WF_ANA_BANK, bankW) * wfOccSky, 0.30 * (1.0 - smoothstep(0.12, 0.24, R.y)));
    }
`)}${W(A_AERIAL && SUMMER, `    envSky *= mix(vec3<f32>(1.0), vec3<f32>(0.76, 0.92, 1.18), farK * 0.55); // step 5 2b: aerial azure
`)}${W(A_AERIAL && AUT, `    envSky *= mix(vec3<f32>(1.0), vec3<f32>(1.02, 0.84, 0.62), farK * 0.60); // step 6 (Neon r13-r14): autumn amber ribbon
`)}`;

const GLINT_ADD = /* wgsl */ `
    // water-10 step 5 (Neon r10 2a): sparse sun glitter on the sharp glint normal, added after the body cap, <= 1.75
    {
      let Hg = normalize(V + wfSunDir);
      let dg = max(dot(wfGlintN, Hg), 0.0);
      let aG2 = 0.028 * 0.028;
      let dgD = dg * dg * (aG2 - 1.0) + 1.0;
      let Dg = aG2 / (3.14159265 * max(dgD * dgD, 1e-7));
      let glint = smoothstep(18.0, 68.0, Dg) * (1.0 - smoothstep(18.0, 36.0, dist)) * wfSunVis * (1.0 - wfFoamMask * 0.85) * (1.0 - wfInkK);
      col = min(col + wfSunCol * glint * (0.90 + 0.50 * wfCatsPaw), vec3<f32>(1.75));
${DBG('      wfGlintDbg = glint;')}
      col.r = max(col.r, col.g * 0.06);
    }
`;

/**
 * WebGPU PBR Water ShaderBit (`?slice=1`).
 * Runs in `BLENDED_REFRACTION` pass (`alphaMode: 'blend'`, `depthMask: false`) so `uOpaqueColorTexture` and
 * `uOpaqueDepthTexture` are available.
 *
 * Vertex encoding (`vertexColors: true`, overwritten in `fragment.material`):
 *   uv = (across m, arc length m) [for player foot ripples]
 *   vColor.r = flowDirX * 0.5 + 0.5
 *   vColor.g = flowDirZ * 0.5 + 0.5
 *   vColor.b = virtualChannelDepth (0 shoreline .. 0.85 deep pool)
 *   vColor.a = rapidsAndFoam (0 calm .. 0.45 spillway .. 1.0 waterfall lip)
 */
export const pbrWaterBit: ShaderBit = {
  // water-10: renamed (the shader cache keys by bit name; the wave-9 copy in w9/ keeps 'pbrStreamWater')
  name: (ALIVE_TAG ? 'pbrStreamWater10a' : 'pbrStreamWater10') + (PERF14.hiz ? ':hiz' : ''),
  requires: [screenSpaceFuncsBit],
  textures: PERF14.hiz ? ['wfWavesA', 'wfWavesB', 'giProbe', 'wfSsr'] : ['wfWavesA', 'wfWavesB', 'giProbe'],
  bindings: {
    material: {
      wfTime: 'vec4<f32>',   // (time, flowSpeed, waveAmp, causticsStrength)
      wfAbsorb: 'vec4<f32>', // (sigmaR, sigmaG, sigmaB, refrStrength)
      wfDeep: 'vec4<f32>',   // (scatter albedo R, G, B linear, reflStrength)
      wfFoam: 'vec4<f32>',   // (contactFoam, rapidsFoam, sssStrength, glareStrength)
      wfS0: 'vec4<f32>',     // ford stone 0 (x, z, r, active)
      wfS1: 'vec4<f32>',     // ford stone 1 (x, z, r, active)
      wfS2: 'vec4<f32>',     // ford stone 2 (x, z, r, active)
      wfInk: 'vec4<f32>',    // (paperR, G, B, amount)
      stRt: 'vec4<f32>',     // (time, 0, 0, 0) for player foot ripples
      stR0: 'vec4<f32>',     // (across, along, startT, strength)
      stR1: 'vec4<f32>',
      stR2: 'vec4<f32>',
      stR3: 'vec4<f32>',
      zGi: 'vec4<f32>',
      wfRefl: 'vec4<f32>',   // water-10 step 2: (ssrGain, iblGain, farF0, normalDamp); ssrGain 0 = SSR off
      ...(PERF14.hiz ? { wfSsr: 'vec4<f32>' as const } : {}), // perf14: (useHalfResSsrTexture, 0, 0, 0)
    },
  },
  gpu: {
    header: /* wgsl */ `
${PROBE_TOON_WGSL}

fn wfHash(p: vec2<f32>) -> f32 {
  var p3 = fract(vec3<f32>(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

// water-10: smooth value noise (continuous phase jitter: no 2 m square seams)
fn wfNoise2(p: vec2<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(wfHash(i), wfHash(i + vec2<f32>(1.0, 0.0)), u.x),
             mix(wfHash(i + vec2<f32>(0.0, 1.0)), wfHash(i + vec2<f32>(1.0, 1.0)), u.x), u.y);
}

fn wfRnm(n1In: vec3<f32>, n2In: vec3<f32>) -> vec3<f32> {
  let n1 = n1In + vec3<f32>(0.0, 0.0, 1.0);
  let n2 = n2In * vec3<f32>(-1.0, -1.0, 1.0);
  return normalize(n1 * dot(n1, n2) / max(n1.z, 1e-4) - n2);
}

fn wfUnpack(rg: vec2<f32>, str: f32) -> vec3<f32> {
  let xy = (rg * 2.0 - 1.0) * str;
  let z = sqrt(max(1.0 - dot(xy, xy), 0.04));
  return normalize(vec3<f32>(xy, z));
}

// water-10 r2: IBL horizon-haze tint for grazing reflections (summer cool, autumn warm)
const WF_HAZE_TINT = vec3<f32>(${SUMMER ? '0.62, 0.87, 1.22' : AUT ? '1.18, 0.84, 0.64' : '1.04, 0.94, 0.88'});
${W(WATER10_ALIVE, ALIVE_HEADER)}

fn wfLinDepth(rawD: f32) -> f32 {
  let p = camera.uProjectionMatrix;
  return p[3].z / min(rawD + p[2].z, -1e-6);
}

// Player foot ripple height + gradient in course UV space
fn wfFootRipple(p: vec2<f32>, r: vec4<f32>, t: f32) -> vec3<f32> {
  let age = t - r.z;
  if (r.z < 0.0 || age < 0.0 || age > 1.8) {
    return vec3<f32>(0.0);
  }
  let c = vec2<f32>(r.x, r.y + age * 0.7);
  let dVec = p - c;
  let d = length(dVec);
  let fade = (1.0 - age / 1.8) * min(r.w, 1.0);
  var h = 0.0;
  var dh = 0.0;
  for (var j = 0; j < 2; j = j + 1) {
    let a = age - f32(j) * 0.3;
    if (a > 0.0) {
      let rad = 0.14 + 1.15 * r.w * a;
      let w = 0.08 + 0.025 * a;
      let x = (d - rad) / w;
      let env = exp(-x * x) * select(1.0, 0.6, j == 1);
      h += env;
      dh += env * (-2.0 * x / w);
    }
  }
  let dir = dVec / max(d, 1e-4);
  return vec3<f32>(dir * dh * fade, h * fade);
}

// Stone bow wake + downstream eddy foam
fn wfStoneWake(wp: vec2<f32>, st: vec4<f32>, flow: vec2<f32>, t: f32) -> f32 {
  if (st.w < 0.5) { return 0.0; }
  let d = wp - st.xy;
  let fLen = max(length(flow), 1e-4);
  let fDir = flow / fLen;
  let fLat = vec2<f32>(-fDir.y, fDir.x);
  let along = dot(d, fDir);
  let across = dot(d, fLat);
  let r = st.z;
  let dist = length(d);
  let bow = (1.0 - smoothstep(r - 0.02, r + 0.24, dist)) * smoothstep(-0.3, 0.6, -along / max(r, 0.1));
  let tailLen = 0.7 + 1.9 * r;
  let uTail = clamp(along / tailLen, 0.0, 1.0);
  let halfW = r * (0.95 - 0.55 * uTail) + 0.14 * uTail;
  let inTail = step(0.0, along) * (1.0 - smoothstep(0.6, 1.0, uTail)) * (1.0 - smoothstep(halfW * 0.55, halfW + 0.14, abs(across)));
  let pulse = 0.75 + 0.25 * sin(along * 8.0 - t * 3.5);
  return clamp(max(bow * 0.95, inTail * 0.72 * pulse), 0.0, 1.0);
}
`,
    vertex: {
      beforeTransform: /* wgsl */ `{
        let wPos = (modelMatrix * position).xyz;
        let wT = material.wfTime.x;
        let wAmp = material.wfTime.z * smoothstep(0.04, 0.24, input.aColor.b);
        let w1 = sin(wPos.x * 2.7 + wPos.z * 1.9 - wT * 2.6);
        let w2 = sin(wPos.x * -1.8 + wPos.z * 3.1 - wT * 3.2);
        position.y += (w1 * 0.6 + w2 * 0.4) * wAmp;
      }`,
    },
    fragment: {
      material: /* wgsl */ `
  var wfWaterN = vec3<f32>(0.0, 1.0, 0.0);
  var wfReflN = vec3<f32>(0.0, 1.0, 0.0); // water-10 r3: calm reflection normal (macro + soft mid, no capillary octave)
  var wfBedCol = vec3<f32>(0.04, 0.16, 0.18);
  var wfOptDepth: f32 = 0.4;
  var wfColD: f32 = 0.4;
  var wfRayDepth: f32 = 0.4;
  var wfWaveH: f32 = 0.5;
  var wfFoamMask: f32 = 0.0;
  var wfReflRough: f32 = 0.06;
  var wfInkOut: f32 = 0.0;
  var wfInkK: f32 = 0.0;
  var wfVDepth: f32 = 0.5;
  var wfLipK: f32 = 0.0;
${W(WATER10_ALIVE, '  var wfCatsPaw: f32 = 0.0;\n  var wfWakeK: f32 = 0.0;\n  var wfGlintN = vec3<f32>(0.0, 1.0, 0.0);')}
${DBG('  var wfGlintDbg: f32 = 0.0;' + String.fromCharCode(10) + '  var wfWakeDbg = vec3<f32>(0.0);')}
  {
    let t = material.wfTime.x;
    let flowSpeed = material.wfTime.y;
    let wp = input.vPosition;
    let flowDir = input.vColor.rg * 2.0 - 1.0;
    let flow = flowDir * flowSpeed;
    wfVDepth = clamp(input.vColor.b, 0.0, 1.0);
    let rapids = clamp(input.vColor.a, 0.0, 1.0);
    let dist = distance(camera.uCameraPosition.xyz, wp);

    // 1. water-10 (Neon r1): calm, anti-tiled flow normals on seamless spectral waves. Valve dual-phase macro swells
    // (continuous jitter), a rotated mid octave and a wind-scrolled capillary octave, slopes ~5-9 deg in calm runs
    let cycle = t * 0.24;
    let jit = wfNoise2(wp.xz * 0.22) * 0.35;
    let p0 = fract(cycle + jit);
    let p1 = fract(cycle + 0.5 + jit);
    let blendW = abs(2.0 * p0 - 1.0);
    let macroUv = wp.xz * 0.24;
    let wA0 = sampleWfWavesA(macroUv - flow * p0 * 0.65);
    let wA1 = sampleWfWavesA(macroUv - flow * p1 * 0.65 + vec2<f32>(0.37, 0.61));
    let wA = mix(wA0, wA1, blendW);
    wfWaveH = wA.b;
    let midFade = 1.0 - smoothstep(18.0, 50.0, dist);
    let micFade = 1.0 - smoothstep(8.0, 22.0, dist);
    // water-10 r2: the mid octave scrolls with the same dual phase (a plain flow * t offset shears without limit on the
    // bends as the time grows); 1.17 = 0.28 / 0.24 keeps its speed
    let midBase = mat2x2<f32>(0.7986, 0.6018, -0.6018, 0.7986) * wp.xz * 0.71;
    let midUv0 = midBase - flow * p0 * 1.17;
    let midUv1 = midBase - flow * p1 * 1.17 + vec2<f32>(0.23, 0.71);
    let dMid0x = dpdx(midUv0); let dMid0y = dpdy(midUv0);
    let dMid1x = dpdx(midUv1); let dMid1y = dpdy(midUv1);
    let micUv = mat2x2<f32>(0.6157, -0.7880, 0.7880, 0.6157) * wp.xz * 1.85 - vec2<f32>(0.82, 0.57) * t * 0.36;
    let dMicX = dpdx(micUv); let dMicY = dpdy(micUv);
    let nMac = wfUnpack(wA.rg, 0.15 + 0.24 * rapids);
    var wM = vec4<f32>(0.5, 0.5, 0.0, 0.0);
    var nMid = vec3<f32>(0.0, 0.0, 1.0);
    var nMidRefl = vec3<f32>(0.0, 0.0, 1.0);
    if (midFade > 0.001) {
      wM = mix(
        textureSampleGrad(uMaterialTexture4, uMaterialSampler4, midUv0, dMid0x, dMid0y),
        textureSampleGrad(uMaterialTexture4, uMaterialSampler4, midUv1, dMid1x, dMid1y),
        blendW,
      );
      nMid = wfUnpack(wM.rg, (0.14 + 0.20 * rapids) * midFade); // water-10 r2: 0.10 + 0.16 r -> 0.14 + 0.20 r
      nMidRefl = wfUnpack(wM.rg, (0.055 + 0.08 * rapids) * midFade);
    }
${W(A_PAWS, PAWS_WGSL)}
    var wB = vec4<f32>(0.5, 0.5, 0.0, 0.0);
    ${A_GLINT ? 'let gFadeN = 1.0 - smoothstep(14.0, 34.0, dist);' : ''}
    if (${A_GLINT ? 'max(micFade, gFadeN) > 0.001' : 'micFade > 0.001'}) {
      wB = textureSampleGrad(uMaterialTexture5, uMaterialSampler5, micUv, dMicX, dMicY);
    }
    let nMic = wfUnpack(wB.rg, ${A_PAWS ? '(0.075 + 0.15 * wfCatsPaw)' : '0.075'} * micFade); // water-10 r2: 0.045 -> 0.075
    var nTan = wfRnm(wfRnm(nMac, nMid), nMic);

    // 2. Player foot ripple normals in course UV space
    let rT = material.stRt.x;
    let rip = wfFootRipple(input.vUV, material.stR0, rT)
            + wfFootRipple(input.vUV, material.stR1, rT)
            + wfFootRipple(input.vUV, material.stR2, rT)
            + wfFootRipple(input.vUV, material.stR3, rT);
    nTan = normalize(vec3<f32>(nTan.x - rip.x * 0.35, nTan.y - rip.y * 0.35, nTan.z));

${W(A_KELVIN, KELVIN_CALL)}${W(WATER10_ALIVE && !A_KELVIN, '    let wfWakeG = vec2<f32>(0.0);')}
    // Tilt tangent normal around the geometric normal (+Y up on basin/stream)
    let gN = normalize(normal);
    wfWaterN = normalize(vec3<f32>(gN.x + nTan.x * 0.85, max(gN.y, 0.2), gN.z - nTan.y * 0.85));
    let farFade = 1.0 - smoothstep(26.0, 72.0, dist);
    wfWaterN = normalize(mix(gN, wfWaterN, mix(0.38, 1.0, farFade))); // water-10 r3: far sheen 0.32 -> 0.38
${W(A_KELVIN, '    wfWaterN = normalize(vec3<f32>(wfWaterN.x - wfWakeG.x * 0.30, wfWaterN.y, wfWaterN.z - wfWakeG.y * 0.30));')}
    // water-10 r3 (Neon fix A): the SSR rays follow a calm normal (no 1.85 / m capillary octave), so neighbouring rays
    // trace coherent bands instead of jumping between single grass blades
    let nReflTan = wfRnm(nMac, nMidRefl);
    wfReflN = normalize(vec3<f32>(gN.x + nReflTan.x * 0.72, max(gN.y, 0.2), gN.z - nReflTan.y * 0.72));
    wfReflN = normalize(mix(gN, wfReflN, mix(0.25, 1.0, farFade)));
${W(A_KELVIN, '    wfReflN = normalize(vec3<f32>(wfReflN.x - wfWakeG.x * 0.24, wfReflN.y, wfReflN.z - wfWakeG.y * 0.24));')}${W(A_GLINT, GLINT_N)}
    normal = wfWaterN;

    // Toksvig / derivative curvature roughness (calm water: crisp, 0.022..0.24)
    let dnx = dpdx(wfWaterN);
    let dny = dpdy(wfWaterN);
    let nVar = dot(dnx, dnx) + dot(dny, dny);
    wfReflRough = clamp(0.022 + sqrt(nVar) * 0.85 + smoothstep(25.0, 85.0, dist) * 0.06, 0.022, 0.24);
${W(A_PAWS, '    wfReflRough = min(wfReflRough + wfCatsPaw * 0.15, 0.32); // step 5: cat-paw satin')}${W(A_KELVIN, '    wfReflRough = min(wfReflRough + wfWakeRough, 0.34); // step 5: wake satin V')}

    // 3. Hardware depth read + depth-guarded screen-space refraction
    let screenUv = screenUVFromWorld(wp);
    let depthDims = vec2<f32>(textureDimensions(uOpaqueDepthTexture));
    let depthCoord0 = clamp(vec2<i32>(screenUv * depthDims), vec2<i32>(0), vec2<i32>(depthDims) - vec2<i32>(1));
    let rawD0 = textureLoad(uOpaqueDepthTexture, depthCoord0, 0);
    let sceneZ0 = wfLinDepth(rawD0);
    let waterZ = -(camera.uViewMatrix * vec4<f32>(wp, 1.0)).z;
    wfRayDepth = max(sceneZ0 - waterZ, 0.0);

    let viewV = normalize(camera.uCameraPosition.xyz - wp);
    let wfVGate0 = smoothstep(0.0, 0.012, wfRayDepth);
    wfLipK = smoothstep(0.82, 1.0, rapids);
    // optical depth estimate for the parallax (before the guarded re-read)
    let optD0 = mix(wfRayDepth * max(viewV.y, 0.25), max(wfRayDepth * max(viewV.y, 0.25), wfVDepth * 0.68), wfVGate0);

    // water-10: 1-step virtual-depth parallax: the bed is sampled where the refracted ray would meet a bed at the
    // sculpted depth (the 3-4 cm film then reads as a ~35 cm brook), plus the normal-driven refraction wobble
    let refrAmt = material.wfAbsorb.w * clamp(wfRayDepth * 3.0, 0.0, 1.0) * (1.0 - rapids * 0.45);
    let Tr = refract(-viewV, wfWaterN, 1.0 / 1.333);
    // water-10 r2 (Neon fix B2): shorter, shore-gated parallax; the guard compares the opaque depth with the refracted
    // point's own depth (the far-bank grass above the water no longer bleeds into the bed)
    let parD = min(optD0 * 0.16, 0.065) * smoothstep(0.12, 0.35, wfVDepth) * wfVGate0 * (1.0 - wfLipK * 0.8);
    let refrWorld = wp + vec3<f32>(Tr.x * parD + wfWaterN.x * refrAmt, 0.0, Tr.z * parD + wfWaterN.z * refrAmt);
    let refrUv = screenUVFromWorld(refrWorld);
    let refrCoord = clamp(vec2<i32>(refrUv * depthDims), vec2<i32>(0), vec2<i32>(depthDims) - vec2<i32>(1));
    let rawDR = textureLoad(uOpaqueDepthTexture, refrCoord, 0);
    let sceneZR = wfLinDepth(rawDR);
    let refrZ = -(camera.uViewMatrix * vec4<f32>(refrWorld, 1.0)).z;
    let useRefr = step(refrZ + 0.004, sceneZR);
    let safePos = mix(wp, refrWorld, useRefr);
    let safeRayD = max(mix(sceneZ0, sceneZR, useRefr) - waterZ, 0.0);

    // Real hardware depth combined with the sculpted virtual depth
    let physVertD = safeRayD * max(viewV.y, 0.25);
    let wfVGate = smoothstep(0.0, 0.012, safeRayD);
    wfOptDepth = mix(physVertD, max(physVertD, wfVDepth * 0.68), wfVGate);
    // water-10: over the last metres before the fall the water eases to a clean, shallow aquamarine (0.18), not a
    // thin film over pale rim soil
    wfOptDepth = mix(wfOptDepth, 0.18, wfLipK);
    // path-length colour depth: grazing views look through more water
    let NdV0 = clamp(dot(wfWaterN, viewV), 0.0, 1.0);
    wfColD = wfOptDepth * mix(1.0, 1.32, 1.0 - NdV0);

    let refrLod = clamp(wfOptDepth * 0.25, 0.0, 0.3); // crisp pebbles (water-10 r2: was * 0.85, <= 0.85)
    var bedColSrgb = sampleScreenCopy(uOpaqueColorTexture, uBrdfLutSampler, safePos, refrLod).rgb;
    let dispK = smoothstep(0.02, 0.14, wfOptDepth) * (1.0 - smoothstep(8.0, 22.0, dist)) * 0.45;
    if (dispK > 0.001 && useRefr > 0.5) {
      let dispPosR = wp + (refrWorld - wp) * 1.12;
      let dispPosB = wp + (refrWorld - wp) * 0.88;
      let bedR = sampleScreenCopy(uOpaqueColorTexture, uBrdfLutSampler, dispPosR, refrLod).r;
      let bedB = sampleScreenCopy(uOpaqueColorTexture, uBrdfLutSampler, dispPosB, refrLod).b;
      bedColSrgb = mix(bedColSrgb, vec3<f32>(bedR, bedColSrgb.g, bedB), dispK);
    }
    wfBedCol = decodeToLinear(bedColSrgb);

    // 4. Foam: no foam on calm banks (only where the water runs fast), ford wakes, rapids near the lip, foot ripples
    let lacyFoam = wA.a;
    // water-10 r2 (Neon): fine lace foam at 2.1 / m for the ford wakes and the shore (the macro foam made 1.5 m smudges)
    let fineFoam = mix(sampleWfWavesA(wp.xz * 2.1 - flow * p0 * 2.29).a, sampleWfWavesA(wp.xz * 2.1 - flow * p1 * 2.29 + vec2<f32>(0.53, 0.29)).a, blendW);
    let wfShoreD = max(wfRayDepth, wfVDepth * 0.6 * wfVGate);
    let shoreContact = (1.0 - smoothstep(0.008, 0.15, wfShoreD)) * smoothstep(0.28, 0.68, fineFoam) * smoothstep(0.15, 0.65, rapids);
${A_KELVIN ? '    let wakes = wfWakeFoam * smoothstep(0.28, 0.64, fineFoam + 0.16);\n' : WAKES_OLD}    let rapidsFoam = smoothstep(0.46, 0.82, mix(lacyFoam, fineFoam, 0.55) + rapids * 0.24) * smoothstep(0.12, 0.92, rapids) * 0.65;
    let rippleFoam = smoothstep(0.35, 0.85, rip.z) * 0.65;
    wfFoamMask = clamp(max(shoreContact * material.wfFoam.x, max(wakes, max(rapidsFoam * material.wfFoam.y, rippleFoam))), 0.0, 1.0);

    // Alpha: the shore melts in over the first few cm of sculpted depth (a noisy feather), gating foam too
    let shoreFeather = smoothstep(0.025, 0.14, wfVDepth + (wA.a - 0.5) * 0.035);
    wfFoamMask *= shoreFeather;
    alpha = clamp(max(shoreFeather * smoothstep(0.0, 0.008, wfRayDepth), wfFoamMask), 0.0, 1.0);
    albedo = vec3<f32>(1.0);

    let pxD = max(fwidth(wfShoreD), 1e-4);
    let pxV = max(fwidth(wfVDepth), 1e-4);
    if (material.inkMask.x > 0.0 || material.inkMask.y < 1.19) {
      wfInkK = inkMaskAt(wp);
      let bankLine = 1.0 - smoothstep(pxD * 1.2, pxD * 2.6, abs(wfShoreD - 0.035));
      let flowLine = (1.0 - smoothstep(0.06, 0.14, abs(wA.b - 0.55))) * (1.0 - smoothstep(25.0, 55.0, dist));
      let ripLine = smoothstep(0.45, 0.8, rip.z);
      let wfP3 = smoothstep(0.6, 0.95, material.inkMask.x);
      let shoreP3 = (1.0 - smoothstep(pxV * 1.3, pxV * 3.0, abs(wfVDepth - 0.06))) * (0.8 + 0.2 * smoothstep(0.3, 0.7, wA.b));
      wfInkOut = max(max(bankLine, shoreP3 * wfP3), max(flowLine * 0.75, ripLine)) * wfInkK;
      alpha = mix(alpha, 1.0, wfInkK);
    }
  }
`,
      lobePreLighting: /* wgsl */ `
  var wfSunCol = vec3<f32>(0.0);
  var wfSunDir = vec3<f32>(0.0, 1.0, 0.0);
  var wfSunVis: f32 = 1.0;
`,
      lobePerLight: /* wgsl */ `
  if (light.kind == LIGHT_DIRECTIONAL) {
    wfSunCol += light.color * attenuation;
    wfSunDir = lightDir;
    wfSunVis = min(wfSunVis, shadow);
  }
`,
      lobePostLighting: /* wgsl */ `
  {
    let wp = input.vPosition;
    let t = material.wfTime.x;
    let flow = (input.vColor.rg * 2.0 - 1.0) * material.wfTime.y;
    let dist = distance(camera.uCameraPosition.xyz, wp);
    let N = wfWaterN;
    let V = normalize(viewDir);
    let NdV = clamp(dot(N, V), 0.0, 1.0);
    let gi = giProbeToon(wp, vec3<f32>(0.0, 1.0, 0.0), material.zGi);

    // Schlick Fresnel: physical F0 0.02 near the camera, lifted to 0.06 over 22-60 m so the far stream still mirrors
    let F0 = mix(0.02, material.wfRefl.z, smoothstep(22.0, 60.0, dist));
    let fresnel = F0 + (1.0 - F0) * pow(1.0 - NdV, 5.0);

    // 1. Caustics on the bed: photon-splat web (wave texture B alpha), two counter-drifting taps (min), sun- and
    // shadow-gated, gone at grazing angles (1 - fresnel), slight chromatic split near the camera
    let cFade = (1.0 - smoothstep(${A_CAUST ? '18.0, 30.0' : '14.0, 24.0'}, dist)) * smoothstep(0.012, 0.1, wfOptDepth) * material.wfTime.w * wfSunVis * (1.0 - fresnel);
    let refrSun = refract(-wfSunDir, N, 1.0 / 1.333);
    let cPos = wp.xz + refrSun.xz * wfOptDepth * 0.5;
    let cBase1 = cPos * 0.45;
    let cBase2 = mat2x2<f32>(0.8, 0.6, -0.6, 0.8) * cPos * 0.61 + vec2<f32>(0.41, 0.17);
    let dC1x = dpdx(cBase1); let dC1y = dpdy(cBase1);
    let dC2x = dpdx(cBase2); let dC2y = dpdy(cBase2);
    var bedLit = wfBedCol;
    if (cFade > 0.001) {
      // water-10 r2: dual-phase drift (a slow 12.5 s cycle, jittered in space), so the web never shears on the bends
      let cyc = t * 0.08;
      let cj = wfNoise2(wp.xz * 0.22) * 0.35;
      let q0 = fract(cyc + cj);
      let q1 = fract(cyc + 0.5 + cj);
      let qW = abs(2.0 * q0 - 1.0);
      let cA1 = cBase1 - flow * q0 * 2.25;
      let cA2 = cBase2 - flow * q0 * 1.625;
      let cB1 = cBase1 - flow * q1 * 2.25 + vec2<f32>(0.31, 0.53);
      let cB2 = cBase2 - flow * q1 * 1.625 + vec2<f32>(0.67, 0.13);
      let cG = mix(
        min(textureSampleGrad(uMaterialTexture5, uMaterialSampler5, cA1, dC1x, dC1y).a,
            textureSampleGrad(uMaterialTexture5, uMaterialSampler5, cA2, dC2x, dC2y).a),
        min(textureSampleGrad(uMaterialTexture5, uMaterialSampler5, cB1, dC1x, dC1y).a,
            textureSampleGrad(uMaterialTexture5, uMaterialSampler5, cB2, dC2x, dC2y).a),
        qW,
      );
      var cR = cG;
      var cB = cG;
      let csK = 1.0 - smoothstep(6.0, 14.0, dist);
      if (csK > 0.001) {
        let cs = vec2<f32>(0.0035, 0.0) * csK;
        cR = mix(
          min(textureSampleGrad(uMaterialTexture5, uMaterialSampler5, cA1 + cs, dC1x, dC1y).a,
              textureSampleGrad(uMaterialTexture5, uMaterialSampler5, cA2 + cs, dC2x, dC2y).a),
          min(textureSampleGrad(uMaterialTexture5, uMaterialSampler5, cB1 + cs, dC1x, dC1y).a,
              textureSampleGrad(uMaterialTexture5, uMaterialSampler5, cB2 + cs, dC2x, dC2y).a),
          qW,
        );
        cB = mix(
          min(textureSampleGrad(uMaterialTexture5, uMaterialSampler5, cA1 - cs, dC1x, dC1y).a,
              textureSampleGrad(uMaterialTexture5, uMaterialSampler5, cA2 - cs, dC2x, dC2y).a),
          min(textureSampleGrad(uMaterialTexture5, uMaterialSampler5, cB1 - cs, dC1x, dC1y).a,
              textureSampleGrad(uMaterialTexture5, uMaterialSampler5, cB2 - cs, dC2x, dC2y).a),
          qW,
        );
      }
      let caust = clamp(vec3<f32>(cR, cG, cB) * 2.2, vec3<f32>(0.0), vec3<f32>(1.0));
      bedLit = wfBedCol * (vec3<f32>(1.0) + caust * cFade * 2.4) + caust * wfSunCol * cFade * 0.32; // water-10 r3
    }
${W(A_KELVIN, '    bedLit += wfBedCol * wfWakeK * wfSunVis * (1.0 - fresnel); // step 5 (Neon r11 5): wake-lens caustic')}

    // 2. water-10: LIT volume scattering (the scatter colour now takes the local sun visibility and the GI, so shaded
    // water under the oaks is cool and dark, not neon) + clear Beer-Lambert absorption by the path-length depth
    let waterIrrad = wfSunCol * (0.24 + 0.76 * wfSunVis) * 0.62 + gi.rgb * 0.72 + vec3<f32>(0.22, 0.30, 0.36) * gi.w; // water-10 r2
    // water-10 r3 (Neon fix B): seen from high up, the open water column glows a little more (aerial ribbon line)
    let farK = smoothstep(26.0, 65.0, dist);
    ${A_AERIAL ? 'var' : 'let'} litScatter = material.wfDeep.rgb * waterIrrad * mix(1.0, ${A_AERIAL ? '1.22' : '1.38'}, farK);
${W(A_AERIAL && (SUMMER || AUT), '    litScatter = max(mix(vec3<f32>(dot(litScatter, vec3<f32>(0.2126, 0.7152, 0.0722))), litScatter, mix(1.0, ' + (SUMMER ? '1.18' : '1.24') + ', farK)), vec3<f32>(0.0));')}
    // the lip run: the bed mixes toward a luminous turquoise-aqua matching the over-roll
    bedLit = mix(bedLit, litScatter * 1.45, 0.62 * wfLipK);
    let transmittance = exp(-material.wfAbsorb.rgb * wfColD);
    var waterBody = bedLit * transmittance + litScatter * (vec3<f32>(1.0) - transmittance);

    // 3. Subtle wave-crest SSS when backlit / sunlit
    let sssBack = pow(clamp(dot(-V, wfSunDir), 0.0, 1.0), 3.5);
    let sssUp = clamp(dot(N, wfSunDir) * 0.5 + 0.5, 0.0, 1.0);
    let sss = (sssBack * 0.75 + sssUp * 0.25) * (0.25 + 0.75 * wfWaveH) * wfSunVis * material.wfFoam.z;
    waterBody += material.wfDeep.rgb * wfSunCol * sss * 0.9;

    // 4. water-10 step 2 (Neon r1): screen-space reflection of the opaque scene (trees, banks, reeds, stones, windmill,
    // the sky dome): exponential world-space march against the opaque depth + 4-step binary refine, no jitter (no TAA).
    // A miss falls back to the on-screen sky (a far tap) or the canopy-aware IBL.
    var R = reflect(-V, N);
    R.y = max(R.y, 0.03);
    // water-10 r2: the IBL horizon haze is tinted (summer cool, autumn warm) so un-hit grazing rays do not milk out
${A_SKY || A_AERIAL ? ENV_NEW : ENV_OLD}    let envCanopy = gi.rgb * 0.85 * (1.0 - smoothstep(0.45, 0.95, gi.w));
    var skyRefl = (envSky + envCanopy) * material.wfRefl.y;
${DBG('    var wfDbgC = vec3<f32>(0.0, 0.0, 1.0);')}
    if (material.wfRefl.x > 0.0 && wfFoamMask < 0.96 && wfInkK < 0.99) {
${PERF14.hiz ? /* wgsl */ `      if (material.wfSsr.x > 0.5) {
        let ssrUv = clamp(screenUVFromWorld(wp) / max(camera.uViewportUVScale, vec2<f32>(1e-4)), vec2<f32>(0.0), vec2<f32>(1.0));
        let ssrTap = textureSampleLevel(uMaterialTexture7, uMaterialSampler7, ssrUv, 0.0);
        skyRefl = skyRefl * (1.0 - clamp(ssrTap.a, 0.0, 1.0)) + ssrTap.rgb;
      } else {\n` : ''}      let vm = camera.uViewMatrix;
      let camFwd = -vec3<f32>(vm[0].z, vm[1].z, vm[2].z);
      let Nr = normalize(mix(vec3<f32>(0.0, 1.0, 0.0), wfReflN, material.wfRefl.w));
      var Rs = reflect(-V, Nr);
      Rs.y = max(Rs.y, 0.02);
      Rs = normalize(Rs);
      let fwdFade = smoothstep(-0.08, 0.32, dot(Rs, camFwd));
${DBG('      wfDbgC = select(vec3<f32>(0.0, 0.0, 1.0), vec3<f32>(1.0, 0.0, 1.0), fwdFade <= 0.005);')}
      let dDims = vec2<f32>(textureDimensions(uOpaqueDepthTexture));
      let cDims = vec2<f32>(textureDimensions(uOpaqueColorTexture));
      let maxLod = f32(textureNumLevels(uOpaqueColorTexture) - 1u);
      let uvMax = camera.uViewportUVScale;
      let wZ = -(vm * vec4<f32>(wp, 1.0)).z;
      let isMid = dist > 22.0;
      let isFar = dist > 44.0;
      let maxSteps = select(select(20, 15, isMid), 11, isFar);
      var stepLen = select(select(0.09, 0.18, isMid), 0.32, isFar);
      let growth = select(select(1.31, 1.39, isMid), 1.52, isFar);
      let ro = wp + vec3<f32>(0.0, 0.035, 0.0) + Rs * 0.07;
      let clipO = camera.uViewProjectionMatrix * vec4<f32>(ro, 1.0);
      let clipD = camera.uViewProjectionMatrix * vec4<f32>(Rs, 0.0);
      var tCur = 0.0;
      var tPrev = 0.0;
      var hit = false;
      var hitUv = vec2<f32>(0.0);
      var hitNdc = vec2<f32>(0.0);
      var hitDist = 0.0;
      var prevDiff = -1.0;
      if (fwdFade > 0.005) {
        for (var i = 0; i < 20; i = i + 1) {
          if (i >= maxSteps) { break; }
          tPrev = tCur;
          tCur += stepLen;
${WATER10_ALIVE_DBG > 0 ? '' : '          if (tCur > 63.0) { break; }\n'}          let clip = clipO + clipD * tCur;
          if (clip.w <= 0.15) { break; }
          let ndc = clip.xy / clip.w;
          if (abs(ndc.x) > 1.02 || abs(ndc.y) > 1.02) { break; }
          let uv = vec2<f32>(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5) * uvMax;
          let sz = wfLinDepth(textureLoad(uOpaqueDepthTexture, clamp(vec2<i32>(uv * dDims), vec2<i32>(0), vec2<i32>(dDims) - vec2<i32>(1)), 0));
          let diff = clip.w - sz;
          let thick = max(0.32, stepLen * 1.85 + clip.w * 0.022); // water-10 r3: 0.24 / 1.65 / 0.018 -> 0.32 / 1.85 / 0.022
          // a genuine front-to-back crossing, never a surface nearer than the water point (foreground grass); the first
          // step must also be clearly behind the water (never the bed underneath)
          let minHitZ = select(wZ - 0.08, wZ + 0.06, i == 0);
          if (diff > 0.0 && diff < thick && sz > max(minHitZ, 0.2) && prevDiff <= 0.08) {
            var lo = tPrev;
            var hi = tCur;
            hitUv = uv;
            hitNdc = ndc;
            for (var b = 0; b < 3; b = b + 1) {
              let mid = 0.5 * (lo + hi);
              let mc = clipO + clipD * mid;
              let mndc = mc.xy / max(mc.w, 1e-4);
              let muv = vec2<f32>(mndc.x * 0.5 + 0.5, 0.5 - mndc.y * 0.5) * uvMax;
              let msz = wfLinDepth(textureLoad(uOpaqueDepthTexture, clamp(vec2<i32>(muv * dDims), vec2<i32>(0), vec2<i32>(dDims) - vec2<i32>(1)), 0));
              if (mc.w > msz) { hi = mid; hitUv = muv; hitNdc = mndc; } else { lo = mid; }
            }
            hitDist = hi;
            hit = true;
            break;
          }
          prevDiff = diff;
          stepLen *= growth;
        }
        if (hit) {
          let edge = min(min(hitNdc.x + 1.0, 1.0 - hitNdc.x), min(hitNdc.y + 1.0, 1.0 - hitNdc.y));
          // water-10 r3 (Neon fix B): SSR damped at aerial distance (the yellow-green hillside must not hide the stream line)
          let farSsrCap = mix(1.0, 0.36, smoothstep(28.0, 62.0, dist));
          let conf = smoothstep(0.0, 0.14, edge) * fwdFade * (1.0 - smoothstep(42.0, 62.0, hitDist)) * farSsrCap;
${DBG('          wfDbgC = select(select(vec3<f32>(1.0, 1.0, 0.0), vec3<f32>(0.0, 1.0, 0.0), conf > 0.5), vec3<f32>(1.0, 0.5, 0.0), hitDist >= 62.0);')}
          // water-10 r3 (Neon fix A): mip floor 0.85 + a 3-tap vertical stretch (water smears reflections vertically), so
          // 1 px grass blades melt into a liquid reflection instead of confetti
          let lod = min(clamp(0.85 + wfReflRough * 6.5 + hitDist * 0.06, 0.85, 3.2), maxLod);
          let inset = min(exp2(lod) * 0.5 / cDims, uvMax * 0.5);
          let vOff = vec2<f32>(0.0, (2.2 / cDims.y) * (1.0 + hitDist * 0.12));
          let ssrRaw = decodeToLinear(
            textureSampleLevel(uOpaqueColorTexture, uBrdfLutSampler, clamp(hitUv, inset, uvMax - inset), lod).rgb * 0.5
          + textureSampleLevel(uOpaqueColorTexture, uBrdfLutSampler, clamp(hitUv - vOff, inset, uvMax - inset), lod).rgb * 0.25
          + textureSampleLevel(uOpaqueColorTexture, uBrdfLutSampler, clamp(hitUv + vOff, inset, uvMax - inset), lod).rgb * 0.25);
          // a gentle 8 % chroma lift (the painted scene stays vivid in the water)
          var ssrCol = min(ssrRaw, vec3<f32>(1.45));
          let sL = dot(ssrCol, vec3<f32>(0.2126, 0.7152, 0.0722));
          ssrCol = max(mix(vec3<f32>(sL), ssrCol, 1.08), vec3<f32>(0.0));
          skyRefl = mix(skyRefl, ssrCol * material.wfRefl.x, conf);
        } else {
          // the on-screen sky dome / far scenery (painted clouds) where the ray leaves the near scene
          let sc = camera.uViewProjectionMatrix * vec4<f32>(wp + Rs * 300.0, 1.0);
          if (sc.w > 1.0) {
            let sndc = sc.xy / sc.w;
            let sEdge = smoothstep(0.0, ${A_SKY ? '0.08' : '0.18'}, min(min(sndc.x + 1.0, 1.0 - sndc.x), min(sndc.y + 1.0, 1.0 - sndc.y)));
${DBG('            wfDbgC = vec3<f32>(0.0, 1.0, 1.0);')}
            if (sEdge > 0.001) {
              let suv = vec2<f32>(sndc.x * 0.5 + 0.5, 0.5 - sndc.y * 0.5) * uvMax;
              let ssz = wfLinDepth(textureLoad(uOpaqueDepthTexture, clamp(vec2<i32>(suv * dDims), vec2<i32>(0), vec2<i32>(dDims) - vec2<i32>(1)), 0));
${DBG('              wfDbgC = select(vec3<f32>(1.0, 0.0, 0.0), mix(vec3<f32>(0.0, 1.0, 1.0), vec3<f32>(1.0), sEdge), ssz > 180.0);')}
              if (ssz > 180.0) {
                let lod = min(clamp(wfReflRough * 5.0 + 0.5, 0.0, 3.0), maxLod);
                let inset = min(exp2(lod) * 0.5 / cDims, uvMax * 0.5);
                // water-10 r3 (Neon fix C): the real on-screen sky and clouds at the SSR gain (not dimmed by the IBL gain)
                var skyTap = min(decodeToLinear(textureSampleLevel(uOpaqueColorTexture, uBrdfLutSampler, clamp(suv, inset, uvMax - inset), lod).rgb), vec3<f32>(1.45));
                let skyL = dot(skyTap, vec3<f32>(0.2126, 0.7152, 0.0722));
                skyTap = max(mix(vec3<f32>(skyL), skyTap, 1.08), vec3<f32>(0.0));
                skyRefl = mix(skyRefl, skyTap * (material.wfRefl.x * 0.92), sEdge * fwdFade);
              }
            }
          }
        }
      }
${PERF14.hiz ? '      }\n' : ''}    }

    // 5. GGX sun specular sparkle (shadow-gated)
    let H = normalize(V + wfSunDir);
    let NdH = max(dot(N, H), 0.0);
    let NdL = max(dot(N, wfSunDir), 0.0);
    let a = wfReflRough * wfReflRough;
    let a2 = a * a;
    let denom = NdH * NdH * (a2 - 1.0) + 1.0;
    let D = a2 / (3.14159265 * max(denom * denom, 1e-5));
    let sunSpec = D * fresnel * NdL * wfSunVis * material.wfFoam.w;
    let specCol = wfSunCol * min(sunSpec, 1.35);

    // water-10 r2 (Neon): near the camera pure Fresnel capped at 0.84 (the clear bed breathes through); far SSR hits
    // (the tree line in the aerial ribbon) lift the mix up to 0.88
    // water-10 r3 (Neon fix B): no far hillside boost; near cap 0.78 (pebbles shine through), far 0.86 (cap 0.84)
    ${A_AERIAL ? 'var' : 'let'} reflMix = clamp(fresnel * mix(0.78, 0.86, farK), 0.0, 0.84);
${W(A_AERIAL, '    reflMix *= mix(1.0, mix(' + (AUT ? '0.40, 0.56' : '0.72, 1.0') + ', smoothstep(0.12, 0.42, wfVDepth)), farK); // step 5 2b (step 6 autumn: Neon r14)')}
    var col = mix(waterBody, skyRefl, reflMix) + specCol;

    // 6. PBR-lit foam (ford wakes, rapids, foot ripples)
    let foamLit = vec3<f32>(0.88, 0.94, 0.93) * (wfSunCol * (0.35 + 0.65 * NdL * wfSunVis) * 0.42 + gi.rgb * 0.6 + vec3<f32>(0.24, 0.30, 0.34) * gi.w);
    col = mix(col, foamLit, wfFoamMask * 0.92);

    // 7. Crown-key floor (red never ~0 beside green) + hue-preserving soft HDR cap (knee 1.08, ceiling 1.48)
    col.r = max(col.r, col.g * 0.06);
    let peak = max(col.r, max(col.g, col.b));
    let x = max(peak - 1.08, 0.0) / 0.4;
    let mapped = select(peak, 1.08 + 0.4 * x / (1.0 + x), peak > 1.08);
    col = min(max(col * (mapped / max(peak, 1e-5)), vec3<f32>(0.0)), vec3<f32>(1.48));
${W(A_GLINT, GLINT_ADD)}
    // Ink Preset 3 paper & pen lines
    if (wfInkK > 0.0) {
      col = mix(col, material.wfInk.rgb, wfInkK * material.wfInk.w);
      col = mix(col, vec3<f32>(0.0), wfInkOut);
    }

    finalColor = col;
${DBG(
  WATER10_ALIVE_DBG < 1.5
    ? '    finalColor = wfDbgC * (0.3 + 0.7 * reflMix / 0.84);'
    : WATER10_ALIVE_DBG < 2.5
      ? '    finalColor = min(skyRefl, vec3<f32>(1.4));'
      : WATER10_ALIVE_DBG < 3.5
        ? '    finalColor = vec3<f32>(reflMix / 0.84);'
        : WATER10_ALIVE_DBG < 4.5
          ? '    { let cosRS = dot(reflect(-V, vec3<f32>(0.0, 1.0, 0.0)), wfSunDir); finalColor = vec3<f32>(wfGlintDbg, smoothstep(0.94, 1.0, cosRS), smoothstep(0.8, 1.0, cosRS)); }'
          : WATER10_ALIVE_DBG < 5.5
            ? '    finalColor = wfWakeDbg;'
            : WATER10_ALIVE_DBG < 6.5
              ? '    finalColor = mix(col * 0.35, vec3<f32>(1.0, 0.85, 0.2), wfCatsPaw);'
              : WATER10_ALIVE_DBG < 7.5 // step 6 debug: 7 water body, 8 lit scatter, 9 bed share
                ? '    finalColor = min(waterBody, vec3<f32>(1.4));'
                : WATER10_ALIVE_DBG < 8.5
                  ? '    finalColor = min(litScatter, vec3<f32>(1.4));'
                  : '    finalColor = min(bedLit * transmittance, vec3<f32>(1.4));',
)}
  }
`,
    },
  },
};

/**
 * Creates a shared-design PBR water Material3D running in `BLENDED_REFRACTION` (`?slice=1`).
 */
export function createPbrWaterMaterial(label = 'meadow-pbr-water'): Material3D {
  passBitRegistry.getOrAllocate('blendedRefraction', RenderPassBit.BLENDED_REFRACTION);

  const m = new Material3D({
    baseColor: 0xffffff,
    metallic: 0,
    roughness: 0.06,
    ior: 1.333,
    alphaMode: 'blend',
    vertexColors: true,
    extraBits: [pbrWaterBit, inkMaskBit],
    label,
  });
  m.disablePass('transparent');
  m.enablePass('blendedRefraction');
  m.state.depthMask = false;
  const slots = (m as unknown as { _slotByName?: Record<string, number> })._slotByName;
  if (slots && (slots.wfWavesA !== 4 || slots.wfWavesB !== 5 || (PERF14.hiz && slots.wfSsr !== 7))) {
    throw new Error(`[pbrWater] expected wfWavesA=4, wfWavesB=5${PERF14.hiz ? ', wfSsr=7' : ''}, got wfWavesA=${slots.wfWavesA}, wfWavesB=${slots.wfWavesB}, wfSsr=${slots.wfSsr}`);
  }

  probeMaterial(m as never, 'meadow', 'stone');
  // water-10 (Neon r1 step 1): a lit scatter albedo (the shader multiplies it by the sun visibility + GI) and clearer
  // absorption, so the bed reads through calm, clean water (wave 9: #1A7E96 / #2E7680, sigma [5, 1.25, 1.2])
  // water-10 r2: clearer, cleaner jewel aqua (r1: #1F7A8C / #2F6E68, absorb [2.6, 0.72, 0.58] / [2.2, 0.88, 0.96])
  const deep = hexToLinear(SUMMER ? 0x26b4c8 : AUT ? 0x2c9e8c : 0x329488); // water-10 r3 (r2: #1E98AE / #2C8A7E)
  const paper = hexToLinear(PALETTE.paperMeadow);

  // Summer: vibrant alpine turquoise absorption; Autumn: slightly warmer teal-olive woodland brook
  m.data.wfTime = new Float32Array([0, 1.35, 0.003, SUMMER ? 0.78 : AUT ? 0.68 : 0.58]); // step 6 autumn caustics 0.68
  m.data.wfAbsorb = new Float32Array(SUMMER ? [1.85, 0.42, 0.3, 0.036] : AUT ? [1.75, 0.48, 0.58, 0.036] : [1.55, 0.56, 0.62, 0.036]);
  m.data.wfDeep = new Float32Array([deep[0], deep[1], deep[2], SUMMER ? 0.78 : 0.82]);
  m.data.wfFoam = new Float32Array(SUMMER ? [0.35, 0.95, 0.42, 1.1] : [0.35, 0.95, 0.32, 1.1]); // water-10 r3: sss + glare up
  // water-10 step 2 (Neon r2): (SSR gain, IBL gain, far F0, reflection normal damping); `?water10Ssr=0` = SSR off
  m.data.wfRefl = new Float32Array([WATER10_SSR ? (SUMMER ? 0.94 : 0.98) : 0, SUMMER ? 0.68 : AUT ? 0.3 : 0.66, A_AERIAL ? 0.075 : 0.11, 0.72]); // water-10 r3 (r4: summer IBL 0.68)

  const s0 = FORD_STONES[0];
  const s1 = FORD_STONES[1];
  const s2 = FORD_STONES[2];
  m.data.wfS0 = s0 ? new Float32Array([s0.x, s0.z, s0.r, 1]) : new Float32Array([0, 0, 0, 0]);
  m.data.wfS1 = s1 ? new Float32Array([s1.x, s1.z, s1.r, 1]) : new Float32Array([0, 0, 0, 0]);
  m.data.wfS2 = s2 ? new Float32Array([s2.x, s2.z, s2.r, 1]) : new Float32Array([0, 0, 0, 0]);
  m.data.wfInk = new Float32Array([paper[0], paper[1], paper[2], 0.88]);

  m.data.stRt = new Float32Array([0, 0, 0, 0]);
  m.data.stR0 = new Float32Array([0, 0, -1, 0]);
  m.data.stR1 = new Float32Array([0, 0, -1, 0]);
  m.data.stR2 = new Float32Array([0, 0, -1, 0]);
  m.data.stR3 = new Float32Array([0, 0, -1, 0]);

  bindWaterTex(m, 'wfWavesA', 'water10WavesA');
  bindWaterTex(m, 'wfWavesB', 'water10WavesB');
  if (PERF14.hiz) {
    m.data.wfSsr = new Float32Array([0, 0, 0, 0]);
    m.textures.wfSsr = getWaterSsrTexture();
  }
  registerInkMaskMaterial(m as never);
  return m;
}
