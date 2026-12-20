import { type Container3D, FlatMaterial, Mesh3D, type ShaderBit, SphereGeometry } from '@pixi/3d';
import { registerLookTicker } from './lookClock';
import { EMISSIVE, SKY, SUN_DIR, lin, linScaled } from './palette';
import { SLICE } from './pbr/sliceFlag';
import { SLICE_SKY } from './pbr/sliceLook';

/** wave 7 slice (pbr-7): golden-hour glow band height and strength; the stock values with the flag off. */
const SKY_BAND = SLICE.on ? SLICE_SKY.band.toFixed(2) : '7.0';
const SKY_GLOW_K = SLICE.on ? SLICE_SKY.glowStrength : 0.85;

/**
 * Painterly WGSL sky dome (owner: look-dev). One draw, unlit, unfogged; 2 fbm (sea of clouds) + analytic cumulus
 * (3 layers x 3 cells x core + 13 billows, bounding-box culled, only layers overlapping the pixel's elevation run).
 *
 * - Rayleigh-like gradient (horizon haze -> cerulean zenith) with a warm glow toward the sun azimuth
 * - radiant Mie haze + crisp HDR sun disc (the only sky element above the bloom threshold)
 * - painterly cumulus in three depth layers, grouped into banks: a dome core crowned by pseudo-3D billows
 *   (nearest surface wins, so billows overlap with real creases), lit by a stylised top-biased sun
 *   (cream crowns, lavender bellies, back-lit silver rims), soft flat bases, hand-wobbled silhouettes,
 *   brush-textured value ramps, aerial haze per layer
 * - below the horizon: a sunlit sea of clouds fading into horizon haze (F2 vista)
 * The dome re-centres on the camera in the vertex stage, so it sits at infinity at no CPU cost.
 * Time comes from the deterministic look clock (captures repeat exactly).
 */
/**
 * Sky uniforms shared by every material that reads the sky (dome, cloud sea). Declare these in a bit's
 * `bindings.material` and fill them with `skyUniformData()`, so `skBackground()` matches the dome exactly.
 */
export const SKY_BINDINGS = {
  skySun: 'vec4<f32>', // xyz toward sun, w = time (s)
  skyZenith: 'vec4<f32>', // rgb, w = cloud drift speed
  skyMid: 'vec4<f32>',
  skyHorizon: 'vec4<f32>',
  skyGlow: 'vec4<f32>', // rgb, w = glow strength
  skySunColor: 'vec4<f32>', // rgb, w = disc intensity
  cloudLit: 'vec4<f32>', // rgb, w = unused
  cloudShade: 'vec4<f32>', // rgb, w = horizon-bank height scale
  cloudDeep: 'vec4<f32>', // rgb, w = sea-of-clouds brightness
} as const;

/** Values for SKY_BINDINGS (linear colours from the frozen palette). */
export function skyUniformData(): Record<keyof typeof SKY_BINDINGS, number[]> {
  return {
    skySun: [SUN_DIR[0], SUN_DIR[1], SUN_DIR[2], 0],
    skyZenith: lin(SKY.zenith, 0.012),
    skyMid: lin(SKY.mid),
    skyHorizon: lin(SKY.horizon),
    skyGlow: lin(SKY.glow, SKY_GLOW_K),
    skySunColor: lin(SKY.sun, EMISSIVE.sun),
    cloudLit: lin(SKY.cloudLit, 0.35),
    cloudShade: lin(SKY.cloudShade, 1.0),
    cloudDeep: linScaled(SKY.cloudDeep, 1.0, 0.92),
  };
}

/** Hash, value noise and 3-octave fbm used by the sky (WGSL). */
export const SKY_NOISE_WGSL = /* wgsl */ `
fn skHash(p: vec2<f32>) -> f32 {
  var p3 = fract(vec3<f32>(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
fn skNoise(p: vec2<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(skHash(i), skHash(i + vec2<f32>(1.0, 0.0)), u.x),
             mix(skHash(i + vec2<f32>(0.0, 1.0)), skHash(i + vec2<f32>(1.0, 1.0)), u.x), u.y);
}
fn skFbm3(p: vec2<f32>) -> f32 {
  let m = mat2x2<f32>(1.6, 1.2, -1.2, 1.6);
  var q = p;
  var v = 0.5 * skNoise(q);
  q = m * q + vec2<f32>(3.1, 1.7);
  v += 0.25 * skNoise(q);
  q = m * q + vec2<f32>(1.3, 7.9);
  v += 0.125 * skNoise(q);
  return v / 0.875;
}
`;

/**
 * The dome's background for a view direction, without cumulus or sun (WGSL; needs SKY_NOISE_WGSL and the
 * SKY_BINDINGS fields on \`material\`): Rayleigh-like gradient, warm horizon glow toward the sun azimuth and,
 * below the horizon, the soft sea-of-clouds floor fading into the horizon haze. Far vista surfaces fade
 * into this, so they melt into the dome with no seam.
 */
export const SKY_BACKGROUND_WGSL = /* wgsl */ `
fn skBackground(dir: vec3<f32>, sunD: vec3<f32>, t: f32) -> vec3<f32> {
  let h = dir.y;
  let azDir = normalize(dir.xz + vec2<f32>(0.00001, 0.0));
  let sunAz = normalize(sunD.xz + vec2<f32>(0.00001, 0.0));
  let azSun = dot(azDir, sunAz) * 0.5 + 0.5;
  // 1. Rayleigh-like gradient: horizon haze -> mid -> zenith
  let hp = max(h, 0.0);
  let g = 1.0 - exp(-hp * 3.6);
  var col = mix(material.skyHorizon.rgb, material.skyMid.rgb, smoothstep(0.0, 0.5, g));
  col = mix(col, material.skyZenith.rgb, smoothstep(0.45, 1.0, g));
  // Warm horizon glow, strongest toward the sun's azimuth
  let band = exp(-abs(h) * ${SKY_BAND});
  col = mix(col, material.skyGlow.rgb, band * (0.12 + 0.6 * azSun * azSun * azSun) * material.skyGlow.w);
  // 2. Below the horizon: soft sea-of-clouds floor fading into horizon haze (F2 vista)
  if (h < 0.0) {
    let wind = vec2<f32>(1.0, 0.35) * t * material.skyZenith.w;
    let hb = -h;
    let floorUV = dir.xz / (hb + 0.09) * 0.4 + wind * 0.6;
    let fd = skFbm3(floorUV * 0.6);
    let fd2 = skFbm3(floorUV * 0.6 + sunAz * 0.15);
    let puffs = smoothstep(0.4, 0.56, fd);
    let fLit = clamp(0.6 + (fd - fd2) * 4.0, 0.0, 1.0);
    var floorCol = mix(material.cloudShade.rgb, material.cloudLit.rgb, fLit);
    floorCol = mix(mix(material.cloudShade.rgb, material.cloudDeep.rgb, 0.5), floorCol, puffs) * material.cloudDeep.w;
    col = mix(floorCol, material.skyHorizon.rgb, exp(-hb * 7.0) * 0.8);
  }
  return col;
}
`;

export const skyDomeBit: ShaderBit = {
  name: 'sunlitSkyDome',
  bindings: {
    material: { ...SKY_BINDINGS },
  },
  gpu: {
    header:
      SKY_NOISE_WGSL +
      SKY_BACKGROUND_WGSL +
      /* wgsl */ `
// One layer of painterly cumulus on the sky "ring" (theta = azimuth, e = elevation, radians).
// Each cloud is a dome-shaped core (half ellipsoid on a flat base) carrying 13 pseudo-3D billows: nine
// crowd its upper rim (the cauliflower silhouette, bigger toward the crown), four bulge from its face
// (inner creases). The nearest surface wins per pixel, so billows overlap with real creases and the core
// shows as the smooth belly. A slow noise along the ring groups clouds into banks with open sky between
// them; neighbouring clouds can overlap and fuse. One noise per cloud wobbles the silhouette.
// Ls = stylised cloud light in the cloud frame (x tangent, y up, z toward the viewer).
// Returns (coverage, light 0..1, height in cloud 0..1, sun-side rim 0..1).
fn skCumulusLayer(theta: f32, e: f32, cosE: f32, n: f32, seed: f32, base: f32, hMin: f32, hMax: f32,
                  aa: f32, Ls: vec3<f32>, wMul: f32) -> vec4<f32> {
  let cw = 6.2831853 / n;
  let i0 = floor(theta / cw);
  var cov = 0.0;
  var bestZ = -1.0e9;
  var nrm = vec3<f32>(0.0, 0.0, 1.0);
  var rel = 0.0;
  var bury = 1.0;
  for (var c = -1; c <= 1; c++) {
    let ci = i0 + f32(c);
    let wi = ci - n * floor(ci / n);
    let bank = skNoise(vec2<f32>(wi * 0.42 + seed * 3.1, seed));
    let h0 = skHash(vec2<f32>(wi, seed));
    if (bank < 0.34 || h0 < 0.12) { continue; }
    let h1 = skHash(vec2<f32>(wi + 17.0, seed));
    let h2 = skHash(vec2<f32>(wi + 31.0, seed));
    let h3 = skHash(vec2<f32>(wi + 47.0, seed));
    let H = mix(hMin, hMax, h3 * (0.4 + 0.6 * h3)) * mix(0.7, 1.15, smoothstep(0.34, 0.8, bank));
    let W = min(H * mix(0.85, 1.7, h2) * wMul, cw * 0.95);
    let Hc = H * 0.74;
    let D = W * 0.6;
    let cx = (ci + 0.5 + (h1 - 0.5) * 0.36) * cw;
    let q = vec2<f32>((theta - cx) * cosE, e - (base + (h0 - 0.5) * H * 0.25));
    if (abs(q.x) > W * 1.3 || q.y < -aa * 3.0 - H * 0.08 || q.y > H * 1.3) { continue; }
    let wob = skNoise(q / H * vec2<f32>(5.0, 7.0) + vec2<f32>(wi * 3.7, seed)) - 0.5;
    // wave 3 M2: the flat base wanders a little along the cloud and fades over ~9 % of its height (a ruler-straight,
    // crisp base read as a seam under the big south bank); every base test below uses this shifted height qb
    let qb = q.y - (skNoise(vec2<f32>(q.x / H * 2.6 + wi * 5.1, seed * 2.3 + 0.7)) - 0.5) * H * 0.14;
    // core: half ellipsoid (W, Hc, D); gradient-normalised distance for a clean anti-aliased edge
    let ex = q.x / W;
    let ey = q.y / Hc;
    let el = sqrt(ex * ex + ey * ey);
    let eg = length(vec2<f32>(ex / W, ey / Hc)) / max(el, 1.0e-4);
    var cEdge = (el - 1.0) / max(eg, 1.0e-4) + wob * H * 0.04;
    if (el < 1.0 && qb >= 0.0) {
      let zh = D * sqrt(1.0 - el * el);
      if (zh > bestZ) {
        bestZ = zh;
        nrm = normalize(vec3<f32>(q.x / (W * W), q.y / (Hc * Hc), zh / (D * D)));
        rel = clamp(q.y / H, 0.0, 1.0);
        bury = 0.85;
      }
    }
    for (var k = 0; k < 13; k++) {
      let hk = skHash(vec2<f32>(wi * 13.0 + f32(k), seed + 5.0));
      let hk2 = skHash(vec2<f32>(wi * 7.0 + f32(k), seed + 11.0));
      var px = (hk2 * 2.0 - 1.0) * W * 0.5;
      var py = Hc * mix(0.25, 0.7, hk);
      var r = H * mix(0.2, 0.32, hk2);
      if (k < 9) {
        let phi = mix(0.1, 0.9, (f32(k) + 0.5 + (hk - 0.5) * 0.8) / 9.0) * 3.14159265;
        let s = mix(0.7, 0.95, hk2);
        px = cos(phi) * W * s;
        py = sin(phi) * Hc * s;
        r = H * mix(0.17, 0.36, hk) * (0.65 + 0.55 * sin(phi));
      }
      let pe = (px / W) * (px / W) + (py / Hc) * (py / Hc);
      let zc = D * sqrt(max(1.0 - pe, 0.0)) * 0.82;
      let d = q - vec2<f32>(px, py);
      let rr = r * (1.0 + wob * 0.24);
      let dl = length(d);
      cEdge = min(cEdge, dl - rr);
      let s2 = rr * rr - dl * dl;
      if (s2 > 0.0 && qb >= 0.0) {
        let zs = sqrt(s2);
        if (zc + zs > bestZ) {
          bestZ = zc + zs;
          nrm = vec3<f32>(d / rr, zs / rr);
          rel = clamp(q.y / H, 0.0, 1.0);
          bury = clamp((zc + zs) / (D + r * 0.5), 0.0, 1.0);
        }
      }
    }
    // crisp crown and flanks, slightly softer flat base
    cov = max(cov, (1.0 - smoothstep(-aa, aa, cEdge)) * smoothstep(-aa, H * 0.09 + aa, qb));
  }
  if (cov <= 0.0) { return vec4<f32>(0.0); }
  // half-Lambert billow light x occlusion (low and buried billows darker)
  let lam = dot(nrm, Ls) * 0.5 + 0.5;
  let occ = mix(0.72, 1.0, smoothstep(0.0, 0.6, rel)) * mix(0.8, 1.0, bury);
  let rim = pow(max(1.0 - nrm.z, 0.0), 2.5) * max(dot(normalize(nrm.xy + vec2<f32>(0.0, 0.0001)), normalize(Ls.xy + vec2<f32>(0.0, 0.0001))), 0.0);
  return vec4<f32>(cov, lam * occ, rel, rim * cov);
}
`,
    vertex: {
      afterTransform: /* wgsl */ `{
        worldPosition = vec4<f32>(worldPosition.xyz + camera.uCameraPosition.xyz, 1.0);
        clipPosition = camera.uViewProjectionMatrix * worldPosition;
      }`,
    },
    fragment: {
      material: /* wgsl */ `{
  let dir = normalize(input.vPosition - camera.uCameraPosition.xyz);
  let sunD = normalize(material.skySun.xyz);
  let t = material.skySun.w;
  let h = dir.y;
  let mu = dot(dir, sunD);
  let mu01 = max(mu, 0.0);
  let aa = max(fwidth(h), 0.0004) * 1.5;

  // 1-2. Gradient, warm horizon glow and the soft sea-of-clouds floor below the horizon (shared with the
  //      cloud sea, which fades into exactly this colour)
  var col = skBackground(dir, sunD, t);

  // 2b. High cirrus (wave 2 M4, reworked after the creative review): a few separate painted strands (mares' tails)
  //     on a high layer, at most one per sparse cell. Each strand has its own angle (+-40 deg around the wind),
  //     length, bend, hooked head and strength, so the strands never line up or converge on one vanishing point.
  //     Soft and low contrast (<= 30 %), faded out below ~10 deg; the cumulus composite over them. A 3x3 cell search
  //     with one hash per empty cell (~1 cell in 3 holds a strand); no derivatives in the loop. Each strand is a soft
  //     body with 3-4 broken fibres along it. Cell seed (175, 21) chosen by a CPU port (docs/handoff/look-dev.md): strands
  //     cover ~11 % of the F1 sky strip, ~6 % of the east and south skies and ~2 % of the cliff frame.
  if (h > 0.08) {
    let ciQ = dir.xz / (h + 0.35) * 2.4 + vec2<f32>(1.0, 0.35) * t * material.skyZenith.w * 0.04;
    let ciCell = floor(ciQ);
    var ciA = 0.0;
    for (var cj = -1; cj <= 1; cj++) {
      for (var cx = -1; cx <= 1; cx++) {
        let ciC = ciCell + vec2<f32>(f32(cx), f32(cj));
        let ciH = ciC + vec2<f32>(175.0, 21.0);
        let ciR0 = skHash(ciH + vec2<f32>(19.7, 4.3));
        if (ciR0 > 0.34) { continue; }
        let ciR1 = skHash(ciH + vec2<f32>(3.1, 27.9));
        let ciR2 = skHash(ciH + vec2<f32>(41.3, 8.7));
        let ciR3 = skHash(ciH + vec2<f32>(11.9, 53.1));
        let ciAng = 0.437 + (ciR1 - 0.5) * 1.4;
        let ciAx = vec2<f32>(cos(ciAng), sin(ciAng));
        let ciCtr = ciC + vec2<f32>(0.5) + (vec2<f32>(ciR2, ciR3) - 0.5) * 0.5;
        let ciLen = 0.45 + 0.35 * fract(ciR1 * 7.13);
        let ciD = ciQ - ciCtr;
        let ciS = dot(ciD, ciAx) / ciLen;
        if (abs(ciS) >= 1.0) { continue; }
        let ciBend = (fract(ciR2 * 5.71) - 0.5) * 0.5 * (ciS * ciS - 0.33) * ciLen;
        let ciHook = sign(ciR3 - 0.5) * pow(max(ciS - 0.35, 0.0) / 0.65, 2.0) * 0.22 * ciLen;
        let ciB = dot(ciD, vec2<f32>(-ciAx.y, ciAx.x)) - ciBend - ciHook;
        // wave 3 M2 (creative round 2: "jet contrails"): ~1.8x wider, ends stay broad and fade out instead of tapering
        // to a point, a feathered cross profile combed into fine fibres along the strand, and breaks along its length
        let ciW = (0.16 + 0.14 * fract(ciR3 * 9.31)) * mix(0.55, 1.0, sqrt(1.0 - ciS * ciS)) * mix(0.6, 1.0, smoothstep(-1.0, 0.4, ciS));
        let ciX = abs(ciB) / max(ciW, 0.0001);
        if (ciX >= 1.0) { continue; }
        let ciFib = skNoise(vec2<f32>(ciS * 2.4 + ciR0 * 40.0, ciB / max(ciW, 0.0001) * 5.5 + ciR2 * 20.0));
        let ciBrk = smoothstep(0.22, 0.6, skNoise(vec2<f32>(ciS * 3.2 + ciR1 * 30.0, ciR3 * 17.0 + ciB / max(ciW, 0.0001) * 0.8)));
        let ciEnds = smoothstep(-1.0, -0.15, ciS) * (1.0 - smoothstep(0.6, 1.0, ciS));
        let ciStr = 0.55 + 0.45 * fract(ciR0 * 13.7);
        let ciProf = exp(-ciX * ciX * 3.2) * (1.0 - smoothstep(0.75, 1.0, ciX));
        ciA = max(ciA, ciProf * mix(0.12, 1.0, smoothstep(0.35, 0.8, ciFib)) * mix(0.35, 1.0, ciBrk) * ciEnds * ciStr);
      }
    }
    ciA *= smoothstep(0.08, 0.3, h) * 0.24;
    if (ciA > 0.0) {
      let ciSun = max(dot(normalize(dir.xz + vec2<f32>(0.00001, 0.0)), normalize(sunD.xz + vec2<f32>(0.00001, 0.0))), 0.0);
      col = mix(col, mix(material.cloudLit.rgb, material.skyGlow.rgb, 0.25 * ciSun * ciSun), ciA);
    }
  }

  // 3. Painterly cumulus, three depth layers (far -> near), each composited over the last:
  //    far: a low hazy bank on the horizon; mid: fused heaps; near: grand towering cumulus. Clear blue above.
  //    Layers drift as a slow rigid turn of the sky ring, nearer layers faster (parallax).
  let theta = atan2(dir.z, dir.x);
  let e = asin(clamp(h, -1.0, 1.0));
  let cosE = sqrt(max(1.0 - h * h, 0.0));
  let tang = vec3<f32>(-sin(theta), 0.0, cos(theta));
  let sunL = normalize(vec3<f32>(dot(sunD, tang), sunD.y, -dot(sunD, dir)));
  // Stylised cloud light: always some top light (bright crowns, cool bellies) plus a little fill toward
  // the viewer so front faces never go muddy; the sun's azimuth still decides which flank is lit.
  let Ls = normalize(vec3<f32>(sunL.x * 0.9, max(sunL.y, 0.3) + 0.3, sunL.z * 0.8 + 0.25));
  let back = clamp(dot(sunD, dir), 0.0, 1.0);
  let caa = aa * 0.8;
  var layers = array<vec4<f32>, 3>(
    // (cells, seed, base elevation, drift rad/s)
    vec4<f32>(17.0, 11.0, -0.015, 0.0008),
    vec4<f32>(10.0, 23.0, 0.045, 0.0016),
    vec4<f32>(6.0, 37.0, 0.085, 0.0028));
  var layerH = array<vec4<f32>, 3>(
    // (min height, max height, haze toward horizon, contrast)
    vec4<f32>(0.022, 0.06, 0.45, 0.5),
    vec4<f32>(0.045, 0.12, 0.22, 0.8),
    vec4<f32>(0.1, 0.26, 0.04, 1.0));
  // width / height: wide low banks far away, taller towering heaps up close
  var layerW = array<f32, 3>(1.9, 1.25, 0.9);
  // brush texture for the tone ramps (one noise, shared by all layers)
  let stroke = skNoise(vec2<f32>(theta * 140.0 + e * 60.0, e * 220.0 - theta * 30.0)) - 0.5;
  var veilC = 0.0;
  for (var li = 0; li < 3; li++) {
    let L = layers[li];
    let LH = layerH[li];
    let hMax = LH.y * material.cloudShade.w;
    if (e < L.z - 0.04 || e > L.z + hMax * 1.6) { continue; }
    // wind (CLOUD_DRIFT, toward +x / east): clouds in the north sky travel toward increasing theta
    let cr = skCumulusLayer(theta - t * L.w * material.skyZenith.w / 0.012, e, cosE, L.x, L.y, L.z, LH.x, hMax, caa, Ls, layerW[li]);
    if (cr.x <= 0.0) { continue; }
    // painted value ramp: cool lavender belly -> blue-violet shade -> warm half-tone -> cream light
    let tone = clamp(mix(0.55, cr.y, LH.w) + stroke * 0.06, 0.0, 1.0);
    let under = mix(material.cloudDeep.rgb, material.cloudShade.rgb, smoothstep(0.0, 0.35, cr.z));
    let shade = mix(under, material.skyZenith.rgb, 0.1);
    let halfT = mix(material.cloudShade.rgb, material.cloudLit.rgb, 0.58) + vec3<f32>(0.03, 0.015, -0.02);
    var cc = mix(shade, halfT, smoothstep(0.38, 0.48, tone));
    cc = mix(cc, material.cloudLit.rgb, smoothstep(0.58, 0.68, tone));
    // silver lining on the sun side, strongest when the sun is behind the cloud
    cc += material.skySunColor.rgb * cr.w * (0.1 + 0.5 * back);
    cc = mix(cc, material.skyHorizon.rgb, LH.z);
    col = mix(col, cc, cr.x);
    veilC = max(veilC, cr.x);
  }

  // 5. Radiant haze and sun disc (occluded by clouds)
  let veil = 1.0 - veilC * 0.9;
  col += material.skySunColor.rgb * (pow(mu01, 5.0) * 0.16 + pow(mu01, 40.0) * 0.35) * material.skyGlow.w * (0.4 + 0.6 * veil);
  let disc = smoothstep(0.99935, 0.99958, mu);
  col += material.skySunColor.rgb * (disc * material.skySunColor.w + pow(mu01, 700.0) * 2.0) * veil;

  albedo = col;
}`,
    },
  },
};

export interface SkyDomeHandles {
  mesh: Mesh3D;
  material: FlatMaterial;
  /** Point the sun (unit vector toward the sun). */
  setSunDirection(dir: readonly [number, number, number]): void;
}

/** Builds the dome under `parent` (use the overworld so it hides in the dungeon). */
export function createSkyDome(parent: Container3D): SkyDomeHandles {
  const material = new FlatMaterial({ fog: false, doubleSided: true, extraBits: [skyDomeBit] });
  Object.assign(material.data, skyUniformData());

  const mesh = new Mesh3D({
    geometry: new SphereGeometry({ radius: 360, widthSegments: 32, heightSegments: 18 }),
    material,
    castShadow: false,
    receiveShadow: false,
    label: 'sky-dome',
    parent,
  });

  registerLookTicker((time) => {
    const s = material.data.skySun as Float32Array;
    s[3] = time;
    material.update();
  });

  return {
    mesh,
    material,
    setSunDirection(dir) {
      const s = material.data.skySun as Float32Array;
      s[0] = dir[0];
      s[1] = dir[1];
      s[2] = dir[2];
      material.update();
    },
  };
}
