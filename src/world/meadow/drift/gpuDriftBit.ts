import type { ShaderBit } from '@pixi/3d';
import { DRIFT_W, driftBounds } from '../../../fx/gpuSim/particlesDriftWgsl';
import { LIGHTS, SUN_DIR, lin } from '../../../look/palette';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { DRIFT_FLAG } from './driftFlag';
import { SIM2B } from '../life/sim2bFlag';

/**
 * sim2-b step 2 (`?sim2b=1`): a gust crest rider petal (seed band 0.8 .. 0.95 past its variant, particlesDriftWgsl.ts
 * dSeedOutR; normal petals stay inside 0.3 .. 0.7) draws up to 1.8x larger and fades later, so the wave reads at 8-18 m.
 * The boost tapers to 1x within 4 m of the lens (riders fly downwind at 5-9 m/s and can reach it) and, with the lens
 * on, in front of the focus plane (no soft blobs). Joins the text only with the flag.
 */
const DR_CREST_RIDER = /* wgsl */ `
          if (fract(s * 6.0) > 0.76) {
            let rdZf = max(material.drDof.x, 0.5);
            let rdLens = clamp(material.drDof.y, 0.0, 1.0) * (1.0 - smoothstep(rdZf * 0.5, rdZf * 0.9, dist));
            r0 = r0 * (1.0 + 0.8 * smoothstep(4.0, 8.0, dist) * (1.0 - 0.8 * rdLens));
            farF = vec2<f32>(34.0, 52.0);
          }`;

/** light-10's AIR_LOOK.baseY (the cloud columns' base height); the cloud strength is read live (gpuDrift.ts). */
const AIR_BASE_Y = 1.5;

/**
 * drift-10 (WP-2D.1, Neon r1 B-D): the render side of the GPU drift particles. ONE FlatMaterial draw of camera-facing
 * (pollen, fluff) and tumbling (leaves, petals) quads, alpha-blended (a convex blend: stacked motes never pass the
 * 1.44 cap), no shadow, no outline. The vertex stage places each quad from the display textures (texel centre,
 * nearest), tests the sun's shadow cascades at the particle (the same taps as light-10's meadow air, so pollen glows
 * in the shafts and dims in the shade) and the drifting cloud shadow. The fragment stage draws procedural shapes.
 * Colours are baked per season at load (SLICE.season is fixed per page). No backtick may appear in the WGSL strings.
 *
 * uv.x = id + 0.25 + qx x 0.5 (qx 0 | 1), uv.y = qy (0 | 1). Uniforms: drTime (scene time, frac of a tick, debug,
 * class filter or -1), drAnchor (display anchor xyz), drCam (camera forward xyz, hero weight), drSun (shadow slot,
 * cascades, -, -), drCl (cloud offset x, z, scale, strength); step 2: drDp (canopy dapple gain, frequency, sway,
 * cliff-oak weight), drGw (gust front, breeze, wind dir x, z); always bound (Neon r3): drP0c / drP0r / drP3c / drP3r
 * (light-10's air pockets 0 and 3: centre, radii), drDof (DoF focus distance m, amount 0-1, shaft floor, far CoC
 * gain: the far CoC radius per diopter as a fraction of the screen height, x amount; 0 = no far-blur fade).
 */

const f = (v: number): string => {
  const s = v.toFixed(5);
  return s.includes('.') ? s : `${s}.0`;
};
const v3 = (a: readonly number[]): string => `vec3<f32>(${f(a[0])}, ${f(a[1])}, ${f(a[2])})`;
const AUT = SLICE.season === 'autumn';
const H = Math.ceil(DRIFT_FLAG.count / DRIFT_W);
/** The first wide-shot flurry leaf id (Neon r2 class 1b); the same bounds the compute gets. */
const NF = driftBounds(H * DRIFT_W)[1];
const sc = lin(LIGHTS.meadow.sunColor);
const si = LIGHTS.meadow.sunIntensity * 0.92;

/** Neon r1 B: linear colours per season. */
const COL = AUT
  ? {
      polLit: [1.05, 0.72, 0.3],
      polShade: [0.64, 0.5, 0.34],
      leaf: [
        [0.52, 0.38, 0.09],
        [0.24, 0.31, 0.05],
        [0.6, 0.24, 0.05],
        [0.48, 0.09, 0.03],
      ],
      leafCum: [0.35, 0.6, 0.85],
      petal: [
        [0.86, 0.72, 0.5],
        [0.56, 0.32, 0.46],
        [0.8, 0.39, 0.11],
        [0.58, 0.06, 0.04],
        [0.56, 0.32, 0.46],
      ],
      pappus: [0.96, 0.84, 0.66],
      achene: [0.26, 0.17, 0.08],
      fill: [0.33, 0.29, 0.26],
    }
  : {
      polLit: [1.0, 0.86, 0.4],
      polShade: [0.62, 0.58, 0.42],
      leaf: [
        [0.21, 0.45, 0.06],
        [0.46, 0.62, 0.08],
        [0.06, 0.23, 0.04],
        [0.58, 0.69, 0.1],
      ],
      leafCum: [0.4, 0.7, 0.9],
      petal: [
        [0.88, 0.8, 0.62],
        [0.9, 0.6, 0.6],
        [0.88, 0.52, 0.06],
        [0.7, 0.08, 0.05],
        [0.22, 0.36, 0.82],
      ],
      pappus: [0.94, 0.9, 0.78],
      achene: [0.26, 0.17, 0.08],
      fill: [0.3, 0.34, 0.38],
    };

const HEADER = /* wgsl */ `
const DR_SUN = ${v3(SUN_DIR)};
const DR_SUNC = ${v3([sc[0] * si, sc[1] * si, sc[2] * si])};
const DR_FILL = ${v3(COL.fill)};
const DR_POL_LIT = ${v3(COL.polLit)};
const DR_POL_SHADE = ${v3(COL.polShade)};
const DR_PAPPUS = ${v3(COL.pappus)};
const DR_ACHENE = ${v3(COL.achene)};
const DR_BASE_Y: f32 = ${f(AIR_BASE_Y)};
const DR_NF: f32 = ${f(NF)};
fn drTexel(id: f32) -> vec2<f32> {
  let iu = u32(max(id, 0.0));
  return vec2<f32>((f32(iu % ${DRIFT_W}u) + 0.5) / ${f(DRIFT_W)}, (f32(iu / ${DRIFT_W}u) + 0.5) / ${f(H)});
}
fn drHash(n: f32) -> f32 {
  return fract(sin(n * 127.1 + 311.7) * 43758.5453);
}
fn drHash2(p: vec2<f32>) -> f32 {
  var p3 = fract(vec3<f32>(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
fn drNoise2(p: vec2<f32>) -> f32 {
  let i = floor(p);
  let fr = fract(p);
  let u = fr * fr * (3.0 - 2.0 * fr);
  return mix(mix(drHash2(i), drHash2(i + vec2<f32>(1.0, 0.0)), u.x), mix(drHash2(i + vec2<f32>(0.0, 1.0)), drHash2(i + vec2<f32>(1.0, 1.0)), u.x), u.y);
}
// light-10's cloud shadow (maCloud): the ground pattern carried up the sun ray
fn drCloud(p: vec3<f32>) -> f32 {
  let cp = material.drCl;
  if (cp.w <= 0.001) {
    return 1.0;
  }
  let g = p.xz - DR_SUN.xz * ((p.y - DR_BASE_Y) / max(DR_SUN.y, 0.05));
  let q = (g + cp.xy) * cp.z;
  let n = drNoise2(q) * 0.62 + drNoise2(q * 2.13 + vec2<f32>(5.2, 1.3)) * 0.38;
  return 1.0 - cp.w * smoothstep(0.5, 0.68, n);
}
// step 2: light-10's sun-aligned canopy dapple (meadowAir.ts maPocket + the leaf-gap lines of its march), so a mote
// twinkles across the same leaf-gap shafts the air draws: the pattern lies in the plane across the sun (constant
// along the sun ray), swayed by the WIND breeze and the gust front. Gain 0 (no light10Live) = 1.0
fn drPocketW(p: vec3<f32>, c: vec4<f32>, r: vec4<f32>) -> f32 {
  let q = (p - c.xyz) / max(r.xyz, vec3<f32>(0.01));
  let w = 1.0 - smoothstep(0.35, 1.0, length(q));
  return w * w;
}
fn drDapple(p: vec3<f32>) -> f32 {
  let dp = material.drDp;
  if (dp.x <= 0.001) {
    return 1.0;
  }
  let wdap = clamp(drPocketW(p, material.drP0c, material.drP0r) + dp.w * drPocketW(p, material.drP3c, material.drP3r), 0.0, 1.0);
  if (wdap <= 0.01) {
    return 1.0;
  }
  let de1 = normalize(cross(DR_SUN, vec3<f32>(0.0, 1.0, 0.0)) + vec3<f32>(1e-4, 0.0, 0.0));
  let de2 = cross(de1, DR_SUN);
  let gw = material.drGw;
  let wd3 = vec3<f32>(gw.z, 0.0, gw.w);
  let dsw = vec2<f32>(dot(wd3, de1), dot(wd3, de2)) * (dp.z * dp.y);
  let gx = (dot(p.xz, gw.zw) - gw.x) / 10.0;
  let q = vec2<f32>(dot(p, de1), dot(p, de2)) * dp.y + dsw * (gw.y + exp(-gx * gx));
  let n = drNoise2(q) * 0.7 + drNoise2(q * 1.95 + vec2<f32>(3.1, 7.7)) * 0.3;
  let gap = smoothstep(0.38, 0.64, n);
  return mix(1.0, (1.0 - dp.x) + 2.0 * dp.x * gap, wdap);
}
fn drInside(q: vec3<f32>) -> bool {
  let s = q.xy * vec2<f32>(0.5, -0.5) + vec2<f32>(0.5);
  return all(s >= vec2<f32>(0.0)) && all(s <= vec2<f32>(1.0)) && q.z >= 0.0 && q.z <= 1.0;
}
// the sun's camera cascades at p (light-10's meadow air taps): cascade 0, then 1; outside both = lit; no sun shadow
// slot (sun hidden or off) = shade, so a sunless view never flashes lit pollen (Neon r2 5.3)
fn drSunVis(p: vec3<f32>) -> f32 {
  let idx = i32(material.drSun.x);
  let nC = i32(material.drSun.y + 0.5);
  if (idx < 0 || nC < 1) {
    return 0.0;
  }
  for (var cc = 0; cc < 2; cc++) {
    if (cc >= nC) {
      break;
    }
    let sl = (idx + cc) * 6;
    let m = mat4x4<f32>(global.uShadowData[sl], global.uShadowData[sl + 1], global.uShadowData[sl + 2], global.uShadowData[sl + 3]);
    let q = (m * vec4<f32>(p, 1.0)).xyz;
    if (drInside(q)) {
      let bias = global.uShadowData[sl + 4].x;
      return textureSampleCompareLevel(uShadowMap, uShadowSampler, q.xy * vec2<f32>(0.5, -0.5) + vec2<f32>(0.5), idx + cc, q.z - bias);
    }
  }
  return 1.0;
}
fn drRodrigues(v: vec3<f32>, k: vec3<f32>, a: f32) -> vec3<f32> {
  let c = cos(a);
  let s = sin(a);
  return v * c + cross(k, v) * s + k * dot(k, v) * (1.0 - c);
}
fn drRotY(v: vec3<f32>, a: f32) -> vec3<f32> {
  let c = cos(a);
  let s = sin(a);
  return vec3<f32>(v.x * c + v.z * s, v.y, -v.x * s + v.z * c);
}
fn drSoftCap(c: vec3<f32>, k: f32, cap: f32) -> vec3<f32> {
  let m = max(c.r, max(c.g, c.b));
  if (m <= k) {
    return c;
  }
  let t = (m - k) / (cap - k);
  let mm = k + (cap - k) * (t / (1.0 + t));
  return c * (mm / m);
}
fn drLeafCol(s: f32) -> vec3<f32> {
  if (s < ${f(COL.leafCum[0])}) { return ${v3(COL.leaf[0])}; }
  if (s < ${f(COL.leafCum[1])}) { return ${v3(COL.leaf[1])}; }
  if (s < ${f(COL.leafCum[2])}) { return ${v3(COL.leaf[2])}; }
  return ${v3(COL.leaf[3])};
}
fn drPetalCol(s: f32) -> vec3<f32> {
  let k = floor(s * 6.0);
  if (k < 0.5) { return ${v3(COL.petal[0])}; }
  if (k < 1.5) { return ${v3(COL.petal[1])}; }
  if (k < 2.5) { return ${v3(COL.petal[2])}; }
  if (k < 3.5) { return ${v3(COL.petal[3])}; }
  return ${v3(COL.petal[4])};
}
`;

export const gpuDriftBit: ShaderBit = {
  name: 'drift10GpuDrift',
  textures: ['drPos', 'drVel'],
  bindings: {
    material: {
      drTime: 'vec4<f32>',
      drAnchor: 'vec4<f32>',
      drCam: 'vec4<f32>',
      drSun: 'vec4<f32>',
      drCl: 'vec4<f32>',
      drDp: 'vec4<f32>',
      drGw: 'vec4<f32>',
      drP0c: 'vec4<f32>',
      drP0r: 'vec4<f32>',
      drP3c: 'vec4<f32>',
      drP3r: 'vec4<f32>',
      drDof: 'vec4<f32>',
    },
  },
  interStage: { vDrA: 'vec4<f32>', vDrB: 'vec4<f32>', vDrC: 'vec4<f32>', vDrW: 'vec4<f32>' },
  gpu: {
    header: HEADER,
    vertex: {
      beforeTransform: /* wgsl */ `{
        let drId = floor(uv.x);
        let drQx = select(-1.0, 1.0, fract(uv.x) > 0.5);
        let drQy = uv.y * 2.0 - 1.0;
        let drT = drTexel(drId);
        let d0 = sampleDrPosDirect(drT);
        let d1 = sampleDrVelDirect(drT);
        let st = d0.w;
        var alive = step(0.0, st) * step(0.005, d1.w);
        let c = floor(d1.w);
        let s = clamp((fract(d1.w) - 0.01) / 0.98, 0.0, 1.0);
        // pollen never settles: its state is age + 2 k, k 0..8 = its under-crown shaft weight x 8 (Neon r4)
        let isPol = c < 0.5;
        let settled = !isPol && st > 1.5;
        let kq = select(0.0, floor(max(st, 0.0) * 0.5), isPol);
        let crownW = kq * 0.125;
        let aN = select(clamp(st - 2.0 * kq, 0.0, 1.0), clamp(st - 2.0, 0.0, 1.0), settled);
        let p = material.drAnchor.xyz + d0.xyz + select(d1.xyz * material.drTime.y, vec3<f32>(0.0), settled);
        let toCam = camera.uCameraPosition - p;
        let dist = length(toCam);
        let V = toCam / max(dist, 1e-3);
        let hs = drHash(drId * 0.7311 + 0.17);
        // Neon r3: the canopy shafts (light-10's pockets 0 and 3) keep pollen and fluff; open sun and open sky thin them.
        // Neon r4: pollen under an oak crown counts too (crownW, from the compute)
        let pocketW = clamp(drPocketW(p, material.drP0c, material.drP0r) + 0.65 * drPocketW(p, material.drP3c, material.drP3r), 0.0, 1.0);
        let inShaft = max(max(pocketW, crownW), material.drDof.z);
        // the sun at the particle (shadow cascades, cloud shadow, canopy dapple; the dapple only takes light away, so a
        // lit mote never passes its own cap)
        let vis = min(drSunVis(p) * drCloud(p) * drDapple(p), 1.0);
        // Neon r2 table (r3 sizes, r4: sunlit shaft pollen up to 1.32x): world radius, pixel floor, linear energy keep,
        // far fade, max alpha per class
        let flurry = c > 0.5 && c < 1.5 && drId >= DR_NF;
        var r0 = mix(0.010, 0.021, hs) * mix(1.0, 1.32, inShaft * smoothstep(0.3, 0.85, vis));
        var fl = 0.0013;
        var keepMin = 0.28;
        var aspect = 1.0;
        var farF = vec2<f32>(20.0, 34.0);
        var aCls = 1.0;
        if (flurry) {
          r0 = mix(0.14, 0.22, hs);
          fl = 0.0016;
          keepMin = 0.45;
          aspect = 0.60;
          farF = vec2<f32>(65.0, 105.0);
          aCls = 0.88 / 0.95;
        } else if (c > 0.5 && c < 1.5) {
          r0 = mix(0.062, 0.098, hs);
          fl = 0.0015;
          keepMin = 0.35;
          aspect = 0.60;
          farF = vec2<f32>(28.0, 44.0);
        } else if (c > 1.5 && c < 2.5) {
          r0 = mix(0.032, 0.052, hs);
          fl = 0.00135;
          keepMin = 0.32;
          aspect = 0.74;
          farF = vec2<f32>(26.0, 42.0);${SIM2B.on ? DR_CREST_RIDER : ''}
        } else if (c > 2.5) {
          r0 = mix(0.030, 0.048, hs);
          fl = 0.00105;
          keepMin = 0.20;
          farF = vec2<f32>(16.0, 26.0);
        }
        // pollen shrinks over 2.4 -> 0.85 m to 55 % (out of the near blur; Neon r4), the rest over 1.4 -> 0.85 m
        let r1 = r0 * select(mix(0.75, 1.0, smoothstep(0.85, 1.4, dist)), mix(0.55, 1.0, smoothstep(0.85, 2.4, dist)), c < 0.5);
        let rad = max(r1, dist * fl);
        let keep = clamp(r1 / rad, keepMin, 1.0) * aCls;
        var env = select(smoothstep(0.0, 0.09, aN) * (1.0 - smoothstep(0.80, 1.0, aN)), 1.0 - smoothstep(0.75, 1.0, aN), settled);
        env *= smoothstep(0.85, 1.25, dist) * (1.0 - smoothstep(farF.x, farF.y, dist));
        if (flurry) {
          // the flurry reads only in wide shots: fade in over 18-28 m
          env *= smoothstep(18.0, 28.0, dist);
        }
        // Neon r3 / r4: no pale discs against open sky (looking up past ~6 deg for pollen, ~2 deg for fluff; the shafts
        // keep most), open-sun pollen thinned to a 38 % shimmer at 55 %, and near pollen and fluff fade inside the
        // DoF's near blur (focus zf: from 0.55 zf in to 0.22 zf)
        let upV = -V.y;
        if (c < 0.5) {
          // the sky gate gives way only to light-10's shaft pockets (not the under-crown weight: probe10 showed the
          // crowns' 9.5 m reach let pale motes back into the open sky over the hillside oaks at ff 22.9)
          env *= 1.0 - smoothstep(-0.02, 0.10, upV) * (1.0 - 0.72 * max(pocketW, material.drDof.z));
          // open sun: the r3 throttle (38 % at 55 %). probe11: r4's 55 % at 72 % left ff 6.42 at 0.61 % (its target was
          // 1.1-1.5 %) and only added faint far pollen at ff 12.4 / 22.9 (over the 4 % bar)
          if (hs > mix(0.38, 1.0, inShaft)) {
            alive = 0.0;
          }
          env *= mix(0.55, 1.0, inShaft);
        } else if (c > 2.5) {
          env *= 1.0 - smoothstep(0.04, 0.20, upV) * (1.0 - 0.7 * inShaft);
        }
        if (c < 0.5 || c > 2.5) {
          let zf = max(material.drDof.x, 0.5);
          let nearDof = (1.0 - smoothstep(zf * 0.22, zf * 0.55, dist)) * clamp(material.drDof.y, 0.0, 1.0);
          env *= 1.0 - 0.55 * nearDof;
        }
        // Fade out wide far-behind-focus motes so they never read as blurry lens spots under DoF (5-14 px @ 720p):
        // the height): leaves 70 %, fluff 60 %, petals 55 %, pollen 60 % (30 % in a lit shaft: shaft bokeh stays)
        let cocF = clamp(material.drDof.w * (1.0 / max(material.drDof.x, 0.5) - 1.0 / max(dist, 0.05)), 0.0, 0.024);
        let blurF = smoothstep(0.007, 0.020, cocF);
        let kBlur = select(select(select(0.55, 0.60, c > 2.5), 0.70, c > 0.5 && c < 1.5), 0.60 * (1.0 - 0.5 * inShaft * smoothstep(0.3, 0.85, vis)), c < 0.5);
        env *= 1.0 - kBlur * blurF;
        // the soft 12 deg hero cone (18 deg feather): pollen keeps a trace, the rest clears
        let cone = 1.0 - smoothstep(0.9511, 0.9781, dot(-V, material.drCam.xyz));
        env *= select(mix(1.0, cone, material.drCam.w), mix(1.0, mix(0.08, 1.0, cone), material.drCam.w), c < 0.5);
        alive *= step(0.85, dist) * step(0.002, env);
        if (material.drTime.w > -0.5 && abs(c - material.drTime.w) > 0.5) {
          alive = 0.0;
        }
        if (material.drTime.z > 0.5) {
          alive = step(0.0, st);
          env = 1.0;
        }
        var ax = vec3<f32>(0.0);
        var ay = vec3<f32>(0.0);
        var nrm = V;
        if (c < 0.5 || c > 2.5 || material.drTime.z > 0.5) {
          let right = normalize(cross(vec3<f32>(0.0, 1.0, 0.0), V) + vec3<f32>(1e-4, 0.0, 0.0));
          let up = cross(V, right);
          let rb = select(rad, 0.05, material.drTime.z > 0.5);
          // fluff (step 2): the pappus leans with its motion across the view, up to 0.35 rad (Neon r1 B)
          var ca = 1.0;
          var sa = 0.0;
          if (c > 2.5) {
            let tl = clamp(dot(d1.xyz, right) * 0.35, -0.35, 0.35);
            ca = cos(tl);
            sa = sin(tl);
          }
          ax = (right * ca + up * sa) * rb;
          ay = (up * ca - right * sa) * rb;
        } else if (settled) {
          let yaw = hs * 6.2831853 + drHash(drId + 3.1) * 2.0;
          ax = vec3<f32>(cos(yaw), 0.0, sin(yaw)) * rad;
          ay = vec3<f32>(-sin(yaw), 0.0, cos(yaw)) * (rad * aspect);
          nrm = vec3<f32>(0.0, 1.0, 0.0);
        } else {
          // 3D tumble: pitch/roll about a tilted axis, plus a slower yaw (Neon r1 C5)
          let h2 = drHash(drId * 1.37 + 0.41);
          let h3 = drHash(drId * 2.11 + 0.73);
          let isPetal = c > 1.5;
          let rate = select(mix(1.8, 3.4, h2), mix(2.4, 4.2, h2), isPetal);
          let yawRate = select(mix(1.1, 1.9, h3), mix(1.4, 2.4, h3), isPetal) * select(-1.0, 1.0, h3 > 0.5);
          let tt = material.drTime.x;
          let axis = normalize(vec3<f32>(drHash(drId + 5.3) - 0.5, 0.6 * (drHash(drId + 7.7) - 0.5), drHash(drId + 9.1) - 0.5) + vec3<f32>(1e-3, 0.0, 0.0));
          let th = tt * rate + hs * 6.2831853;
          let yaw = tt * yawRate + h2 * 6.2831853;
          var e1 = drRotY(drRodrigues(vec3<f32>(1.0, 0.0, 0.0), axis, th), yaw);
          var e2 = drRotY(drRodrigues(vec3<f32>(0.0, 0.0, 1.0), axis, th), yaw);
          // edge-on guard (Neon r2 3.3): near edge-on, lean the leaf up to 35 % toward the camera plane, so a tumbling
          // leaf never collapses to a 1 px hairline (smooth, no pop)
          let nd = abs(dot(normalize(cross(e2, e1)), V));
          let lean = 0.35 * (1.0 - smoothstep(0.20, 0.34, nd));
          if (lean > 0.0) {
            let cr = normalize(cross(vec3<f32>(0.0, 1.0, 0.0), V) + vec3<f32>(1e-4, 0.0, 0.0));
            let cu = cross(V, cr);
            let s1 = select(-1.0, 1.0, dot(e1, cr) >= 0.0);
            let s2 = select(-1.0, 1.0, dot(e2, cu) >= 0.0);
            e1 = normalize(mix(e1, cr * s1, lean));
            e2 = normalize(mix(e2, cu * s2, lean));
          }
          ax = e1 * rad;
          ay = e2 * (rad * aspect);
          nrm = normalize(cross(e2, e1));
        }
        let pc = p + ax * drQx + ay * drQy;
        position = vec4<f32>(select(p, pc, alive > 0.5), position.w);
        let cosT = dot(-V, DR_SUN);
        let fwdS = pow(clamp(cosT * 0.5 + 0.5, 0.0, 1.0), 3.0) * 0.45 + pow(clamp(cosT, 0.0, 1.0), 8.0) * 0.55;
        // fluff: its true size in pixel-floor units (~1.25 px each); between ~4 px and ~2.5 px the star melts into a
        // soft puff
        let lod = smoothstep(2.0, 3.2, r1 / max(dist * fl, 1e-5));
        output.vDrA = vec4<f32>(vis, env * keep, c, s);
        output.vDrB = vec4<f32>(nrm, fwdS);
        output.vDrC = vec4<f32>(drQx, drQy, select(aN, lod, c > 2.5), drId);
        output.vDrW = vec4<f32>(pc, select(0.0, 1.0, settled));
      }`,
    },
    fragment: {
      material: /* wgsl */ `
  {
    let q = input.vDrC.xy;
    let vis = input.vDrA.x;
    let aBase = input.vDrA.y;
    let c = input.vDrA.z;
    let s = input.vDrA.w;
    let wp = input.vDrW.xyz;
    let V = normalize(camera.uCameraPosition - wp);
    // leaf / petal outline and its screen-space AA width, in uniform control flow (fwidth may not sit in a branch
    // on a varying): a cupped teardrop petal (wider toward the tip) or a pointed oak / birch leaf
    let isPetal = c > 1.5;
    let u = q.x;
    let u2 = max(1.0 - u * u, 0.0);
    let wPetal = sqrt(u2) * (0.55 + 0.45 * (u * 0.5 + 0.5));
    let wLeaf = pow(u2 + 1e-6, 0.7) * (1.0 - 0.18 * u);
    let edge = abs(q.y) - select(wLeaf, wPetal, isPetal);
    let aaw = fwidth(edge) + 1e-3;
    var col = vec3<f32>(1.0);
    var a = 0.0;
    if (c < 0.5) {
      // sunlit pollen: a soft Gaussian dot, ~6x the opacity and ~14x the light in a shaft than in the shade (Neon r1 D)
      // Neon r2: a wider core, a glitter twinkle and a lit peak of 1.28-1.44 (soft-capped) in the shafts
      let r2 = dot(q, q);
      let disc = exp(-r2 * 2.1) * (1.0 - smoothstep(0.75, 1.0, sqrt(r2)));
      let fwdS = input.vDrB.w;
      let tw0 = 0.5 + 0.5 * sin(material.drTime.x * (2.8 + s * 4.2) + input.vDrC.w * 1.73);
      let tw = 0.72 + 0.48 * tw0 * tw0;
      // Neon r4: brighter, crisper sunlit pinpricks (still <= 1.44 linear, alpha <= 0.35)
      let lit = drSoftCap(DR_POL_LIT * (1.45 + 0.75 * fwdS) * tw, 1.20, 1.44);
      col = mix(DR_POL_SHADE, lit, vis);
      a = min(0.35, mix(0.035, 0.35, pow(vis, 0.55)) * (1.0 + 0.15 * fwdS)) * disc * aBase;
    } else if (c < 2.5) {
      var shape = 1.0 - smoothstep(-aaw, aaw, edge);
      if (isPetal) {
        // a small notch at the petal tip
        shape *= 1.0 - smoothstep(0.80, 0.95, u) * (1.0 - smoothstep(0.0, 0.18, abs(q.y)));
      }
      let n = normalize(input.vDrB.xyz);
      let nv = select(-n, n, dot(n, V) >= 0.0);
      let ndl = dot(nv, DR_SUN);
      var alb: vec3<f32>;
      var trans: f32;
      var cap: f32;
      var aMax: f32;
      if (isPetal) {
        alb = drPetalCol(s) * (0.85 + 0.15 * (1.0 - abs(q.y)));
        trans = 0.60;
        // Neon r5: the caps make room for the sun flash below (was 1.25 petals, 1.20 leaves)
        cap = 1.36;
        aMax = 0.92;
      } else {
        alb = drLeafCol(s) * (1.0 - 0.25 * (1.0 - smoothstep(0.0, 0.08, abs(q.y))));
        trans = 0.45;
        cap = 1.34;
        aMax = 0.95;
      }
      let sunT = max(ndl, 0.0) + max(-ndl, 0.0) * trans;
      // Neon r2 3.2: a brighter fill and the sunlit glow of a leaf seen against the sun (backlit canopy)
      let bkLit = pow(clamp(dot(-V, DR_SUN), 0.0, 1.0), 2.2);
      col = alb * (DR_FILL * 1.45 + DR_SUNC * (vis * sunT)) + alb * DR_SUNC * (vis * 0.85 * bkLit);
      if (!isPetal) {
        col += vec3<f32>(0.20, 0.22, 0.04) * (vis * 0.40);
      }
      // Neon r5: a brief golden sun flash as a tumbling leaf or petal flips past the sun-view half vector
      let hSun = normalize(DR_SUN + V);
      let glint = pow(max(dot(nv, hSun), 0.0), 18.0) * vis * select(0.75, 0.55, isPetal);
      col += DR_SUNC * glint;
      col = drSoftCap(col, cap * 0.8, cap);
      a = aMax * shape * aBase;
    } else {
      // dandelion fluff (step 2, Neon r3 parachute): an upward umbrella of irregular wispy filaments (upper fan only,
      // never a 360 deg wheel) over a bright knot, a visible stalk and a dark umber achene hanging under it; the whole
      // seed rocks gently (no spin; the quad also leans with the motion), a silver rim when the sun is behind it;
      // small on screen it melts into a soft cream puff
      let lod = input.vDrC.z;
      let sway = sin(material.drTime.x * mix(1.1, 1.9, s) + input.vDrC.w * 2.7) * 0.22;
      let swc = cos(sway);
      let sws = sin(sway);
      let qr = vec2<f32>(q.x * swc - q.y * sws, q.x * sws + q.y * swc);
      let qp = qr - vec2<f32>(0.0, 0.20);
      let rp = length(qp);
      let fanMask = smoothstep(-0.08, 0.28, qp.y / max(rp, 1e-4));
      let ang = atan2(qp.y, qp.x);
      let wisp = pow(abs(cos(ang * 5.0 + s * 6.28)), 6.0) * 0.6 + pow(abs(cos(ang * 7.0 - s * 4.1)), 7.0) * 0.4;
      let rg = (rp - 0.46) / 0.22;
      let ring = exp(-rg * rg);
      let hairs = (wisp * (1.0 - smoothstep(0.55, 0.85, rp)) + ring * 0.45) * fanMask * smoothstep(0.05, 0.16, rp);
      let knot = exp(-rp * rp * 32.0) * 0.85;
      let starA = clamp(hairs * 0.78 + knot, 0.0, 1.0);
      let puffA = exp(-rp * rp * 4.5) * 0.42;
      let pA = mix(puffA, starA, lod);
      let qa = (qr - vec2<f32>(0.0, -0.72)) / vec2<f32>(0.070, 0.145);
      let ach = 1.0 - smoothstep(0.7, 1.0, length(qa));
      let stalk = (1.0 - smoothstep(0.020, 0.048, abs(qr.x))) * step(-0.66, qr.y) * step(qr.y, 0.18) * 0.72;
      let achA = clamp(ach + stalk, 0.0, 1.0) * smoothstep(0.25, 0.65, lod);
      let bk = pow(clamp(dot(-V, DR_SUN), 0.0, 1.0), 2.2);
      var pap = DR_PAPPUS * (DR_FILL + DR_SUNC * (0.55 + 0.45 * vis));
      pap += vec3<f32>(0.92, 0.94, 0.97) * DR_SUNC * (vis * 0.45 * bk * clamp(hairs, 0.0, 1.0));
      pap = drSoftCap(pap, 1.0, 1.28);
      let achC = DR_ACHENE * (DR_FILL * 1.2 + DR_SUNC * (0.6 * vis));
      col = mix(pap, achC, achA);
      a = 0.52 * max(pA, achA * 0.9) * aBase;
    }
    col = drSoftCap(col, 1.05, 1.44);
    // ink keys: red >= 0.03 (lead guard)
    col.r = max(col.r, max(0.03, col.g * 0.06));
    if (material.inkMask.x > 0.0 || material.inkMask.y < 1.19) {
      a *= 1.0 - inkMaskAt(wp);
    }
    if (material.drTime.z > 0.5) {
      // debug: classes in flat colours (0 yellow, 1 green, 2 red, 3 white)
      col = select(select(select(vec3<f32>(1.0), vec3<f32>(1.0, 0.15, 0.1), c < 2.5), vec3<f32>(0.1, 1.0, 0.2), c < 1.5), vec3<f32>(1.0, 1.0, 0.1), c < 0.5);
      a = (1.0 - step(0.9, length(q))) * 0.95;
    }
    if (a < 0.003) {
      discard;
    }
    albedo = col;
    alpha = clamp(a, 0.0, 1.0);
  }
`,
    },
  },
};
