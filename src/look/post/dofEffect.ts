import { PostEffect, type EffectIO, type RenderGraph } from '@pixi/3d';
import { UniformGroup } from 'pixi.js';
import { MultiPass } from './MultiPass';
import { getBootPrecompileTier, isBootPrecompiling } from '../../engine/bootCompile';
import { INK_STATE } from '../inkMask';
import { DOF10 } from './dofFlag';
import { DOF_STATE } from './dofFocus';
import { DOF_LOOK } from './dofLook';

/**
 * dof-10 (wave 10, Neon round 1 plan): cinematic depth of field on the lit linear HDR frame, after the GI, the shafts,
 * the meadow air and the reflections, before the bloom and the ink filter (`postAnchor = 'dof'`: gi/index.ts splices
 * the light passes before it).
 *
 * Passes (fullscreen fragment draws, GiPass):
 *  1. dof:prep      half res. 2x2 full-res taps -> CoC-weighted colour (a near texel keeps its near taps, a far texel
 *                   weights by its far CoC, so a sharp hero's dark outline never bleeds into the bokeh behind it), a
 *                   soft HDR knee above 3.0 (-> 6.0) against strobing spikes, and the signed CoC RADIUS (fraction of
 *                   the screen height; > 0 behind the focus plane, < 0 in front; the nearest tap wins in front).
 *  2. dof:tile      1/8 res. (max near CoC, max far CoC) over each 4x4 half-res block.
 *  3. dof:tileH/V   1/8 res. Separable max dilation by the near clamp in tiles, so a near blur reaches its full radius.
 *  4. dof:far       half res, premultiplied (rgb * valid, valid). In-focus texels: 0 (they never pollute the bokeh
 *                   next to them). Far texels: an exact-radius scatter-as-gather disc (min(centre, tap) CoC must cover
 *                   the tap distance: a far blur never spreads over a nearer surface). Near texels: the background
 *                   behind them, reconstructed from the non-near taps around (inverse-distance weights).
 *  5. dof:near      half res, premultiplied (rgb * alpha, alpha). Tile-culled. Taps whose own near CoC covers the tap
 *                   distance, with an area weight (reach / r_tap)^2, so a near object bleeds over sharp edges behind it
 *                   with the right coverage (alpha ~0.5 at its edge).
 *  6. dof:postFarH/V, postNearH/V  half res separable 3-fetch filters, width from the tile (Neon r3; premultiplied:
 *                   no dark fringe; the near pair tile-culled) melt the sample pattern at every resolution.
 *  7. dof:comp      full res: a NEAREST exact copy of the scene unless the pixel's own CoC passes ~1 px or a near
 *                   blur covers it (in-focus pixels and outlines stay bit-identical); the near layer goes over the
 *                   (sharp or far-blurred) base with its own alpha.
 * Taps: a Vogel spiral rotated per pixel by a STATIC interleaved noise (no time term: captures repeat), shaped by a
 * screen-fixed aperture polygon (blades, roundness, rotation) and a symmetric double-disc cat's eye toward the frame
 * edges. The amount drops to exactly 0 wherever the ink picture or a selective key can show (INK_STATE), in preset 3
 * and outside the trailer, and eases back up after (DOF_LOOK.amountTau).
 */

const DOF_COMMON = /* wgsl */ `
fn dofCoc(z: f32) -> f32 {
  // signed CoC radius as a fraction of the screen height
  var c = fx.uDofA.x * (fx.uDofA.y - 1.0 / max(z, 1e-3));
  c = select(c * fx.uDofD.w, c * fx.uDofD.z, c < 0.0);
  return clamp(c, -fx.uDofA.z, fx.uDofA.w);
}
fn dofMax3(c: vec3<f32>) -> f32 {
  return max(c.r, max(c.g, c.b));
}
fn dofIgn(p: vec2<f32>) -> f32 {
  return fract(52.9829189 * fract(dot(p, vec2<f32>(0.06711056, 0.00583715))));
}
// tap i of n (unit disc): Vogel spiral, rotated per pixel, shaped by the screen-fixed aperture polygon.
// xy = the offset, z = the polygon's edge radius along this tap's angle (for the bokeh rim)
fn dofTap(i: i32, n: i32, rot: f32) -> vec3<f32> {
  let fi = f32(i);
  let r = sqrt((fi + 0.5) / f32(n));
  let ang = fi * 2.39996323 + rot;
  var shape = 1.0;
  let blades = fx.uDofC.x;
  if (blades >= 3.0) {
    let seg = 6.2831853 / blades;
    let a = fract((ang - fx.uDofC.z) / seg) * seg - seg * 0.5;
    shape = mix(cos(seg * 0.5) / cos(a), 1.0, fx.uDofC.y);
  }
  return vec3<f32>(vec2<f32>(cos(ang), sin(ang)) * r * shape, shape);
}
// tap i of n for the NEAR gather (Neon r3): LINEAR radius r = (i + 0.5) / n, so ~3x more taps land inside a small
// near CoC when the tile reach is large; the caller weights each tap by 2r (the exact area Jacobian), which makes the
// silhouette alpha 0.5 and the +-ns ramp unbiased. xy = offset, z = polygon radius, w = r.
fn dofNearTap(i: i32, n: i32, rot: f32) -> vec4<f32> {
  let fi = f32(i);
  let r = (fi + 0.5) / f32(n);
  let ang = fi * 2.39996323 + rot;
  var shape = 1.0;
  let blades = fx.uDofC.x;
  if (blades >= 3.0) {
    let seg = 6.2831853 / blades;
    let a = fract((ang - fx.uDofC.z) / seg) * seg - seg * 0.5;
    shape = mix(cos(seg * 0.5) / cos(a), 1.0, fx.uDofC.y);
  }
  return vec4<f32>(vec2<f32>(cos(ang), sin(ang)) * r * shape, shape, r);
}
// symmetric double-disc cat's eye: the two vignetting discs' offset (in units of the kernel radius) at this pixel
fn dofCat(uv: vec2<f32>) -> vec2<f32> {
  let p = uv * 2.0 - 1.0;
  let rE = length(p);
  return (p / max(rE, 1e-4)) * smoothstep(0.25, 1.4, rE) * fx.uDofC.w * 0.5;
}
fn dofCatOut(o: vec2<f32>, c: vec2<f32>) -> bool {
  return max(length(o - c), length(o + c)) > 1.0;
}
fn dofHi(c: vec3<f32>) -> f32 {
  return 1.0 + fx.uDofB.z * smoothstep(fx.uDofD.x, fx.uDofD.y, dofMax3(c));
}
// highlight weight with a spherical-aberration rim (Neon r2 "woah"): a true HDR source's bokeh disc is brighter
// along its outer edge. radFrac = the tap's distance over the source disc's radius (1 = the polygon edge).
// Normalized gathers: it reshapes the disc, it never raises a peak.
fn dofHiRim(c: vec3<f32>, radFrac: f32) -> f32 {
  let hiK = smoothstep(fx.uDofD.x, fx.uDofD.y, dofMax3(c));
  let rim = smoothstep(0.62, 0.94, radFrac);
  return 1.0 + fx.uDofB.z * hiK * (1.0 + 0.95 * rim);
}
`;

const DOF_PREP = /* wgsl */ `
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let ts = texel_gScene();
  var cs: array<vec3<f32>, 4>;
  var ks: array<f32, 4>;
  var cNear = 0.0;
  for (var j = 0; j < 2; j++) {
    for (var i = 0; i < 2; i++) {
      let o = (vec2<f32>(f32(i), f32(j)) - 0.5) * ts;
      var c = max(pt_gScene(uv + o).rgb, vec3<f32>(0.0));
      // soft HDR knee: 0..3 untouched, spikes asymptote to 6 (no strobing bokeh discs without TAA)
      let peak = dofMax3(c);
      if (peak > 3.0) { c *= (3.0 + 3.0 * (peak - 3.0) / peak) / peak; }
      let k = dofCoc(giLinZ(uv + o));
      cs[j * 2 + i] = c;
      ks[j * 2 + i] = k;
      cNear = min(cNear, k);
    }
  }
  let nearTexel = cNear < -0.0005;
  var col = vec3<f32>(0.0);
  var wSum = 0.0;
  var cocW = 0.0;
  for (var q = 0; q < 4; q++) {
    let w = select(max(ks[q], 0.0002), select(0.05, 1.0, ks[q] < 0.0), nearTexel);
    col += cs[q] * w;
    cocW += ks[q] * w;
    wSum += w;
  }
  // a far texel's CoC is weighted like its colour (Neon r2): a border texel's colour and CoC both belong to the
  // background, so the hero's outline never shrinks the bokeh behind it
  let coc = select(cocW / max(wSum, 1e-6), cNear, cNear < 0.0);
  return vec4<f32>(col / max(wSum, 1e-6), coc);
}
`;

const DOF_TILE = /* wgsl */ `
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let th = texel_gPrep();
  var mn = 0.0;
  var mf = 0.0;
  for (var j = 0; j < 4; j++) {
    for (var i = 0; i < 4; i++) {
      let a = pt_gPrep(uv + (vec2<f32>(f32(i), f32(j)) - 1.5) * th).a;
      mn = max(mn, -a);
      mf = max(mf, a);
    }
  }
  return vec4<f32>(mn, mf, 0.0, 1.0);
}
`;

// separable max dilation (1/8 res): radius = the near clamp in tiles (a tile = 4 half-res px), at most 8
const dofTileDilate = (dir: string): string => /* wgsl */ `
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let tt = texel_gSrc();
  let hHalf = cs_gSrc().y * 4.0;
  let rt = min(i32(ceil(fx.uDofA.z * hHalf * 0.25)), 8);
  var m = pt_gSrc(uv).rg;
  for (var i = 1; i <= rt; i++) {
    let o = ${dir} * f32(i) * tt;
    let a = pt_gSrc(uv + o).rg;
    let b = pt_gSrc(uv - o).rg;
    // a neighbour's near CoC counts only if its radius (half-res px) reaches this tile (Neon r2): a 2 px dais step
    // wakes one tile, a 20 px coin the full radius; the far max dilates as before
    let distPx = max(f32(i) - 1.0, 0.0) * 4.0;
    m.g = max(m.g, max(a.g, b.g));
    m.r = max(m.r, max(select(0.0, a.r, a.r * hHalf > distPx), select(0.0, b.r, b.r * hHalf > distPx)));
  }
  return vec4<f32>(m, 0.0, 1.0);
}
`;

const DOF_FAR = /* wgsl */ `
fn effect(uv: vec2<f32>) -> vec4<f32> {
  if (fx.uDofB.x <= 0.0) { return vec4<f32>(0.0); }
  let c0 = pt_gPrep(uv);
  let H = cs_gPrep().y;
  let th = texel_gPrep();
  let cocC = c0.a * H;
  // in focus on either side of the plane (the comp keeps |CoC| < ~0.5 half px sharp): no work (Neon r2)
  // pixel deadbands normalized to 1080p (Neon r3): the same sharp zone at 720p, 1080p and 1440p
  let pxS = max(H / 540.0, 0.75);
  if (cocC > -0.45 * pxS && cocC < 0.25 * pxS) { return vec4<f32>(0.0); }
  let tl = pt_gTileN(uv);
  let nearTex = cocC <= -0.45 * pxS;
  let R = select(cocC, max(abs(cocC), max(tl.r, tl.g) * H), nearTex);
  // tap count from the 1/8 tile (coherent across each 8x8 block): 16 / 24 / full; 16 for the background fill
  let tr = max(tl.r, tl.g) * H;
  let nMax = max(i32(fx.uDofB.y + 0.5), 8);
  var n = select(select(16, 24, tr > 3.5 * pxS), nMax, tr > 7.5 * pxS);
  n = min(n, nMax);
  if (nearTex) { n = min(n, 16); }
  let rot = dofIgn(floor(uv / th)) * 6.2831853;
  let cat = dofCat(uv);
  let margin = 1.0 * pxS;
  var bgRgb = v3h(0.0);
  var bgW = 0.0;
  if (!nearTex) {
    let h0 = dofHi(c0.rgb) * 0.25;
    bgRgb = v3h(c0.rgb) * f16_t(h0);
    bgW = h0;
  }
  for (var i = 0; i < n; i++) {
    let tp = dofTap(i, n, rot);
    let o = tp.xy;
    if (dofCatOut(o, cat)) { continue; }
    let d = length(o) * R;
    let s = pt_gPrep(uv + o * R * th);
    let cs = s.a * H;
    if (cs < -0.25 * pxS) { continue; }
    var w = 0.0;
    if (nearTex) {
      // the background behind a near texel: every non-near tap, nearer taps count more
      w = 1.0 / (1.0 + d * 0.35) * dofHi(s.rgb);
    } else {
      // the smaller of the two far CoCs must cover the distance
      let bgC = max(min(cocC, cs), 0.0);
      w = clamp((bgC - d + margin) / margin, 0.0, 1.0) * dofHiRim(s.rgb, d / max(bgC * tp.z, 1.0));
    }
    bgRgb += v3h(s.rgb) * f16_t(w);
    bgW += w;
  }
  let col = select(c0.rgb, vec3<f32>(bgRgb) / max(bgW, 1e-5), bgW > 1e-5);
  return vec4<f32>(col, 1.0);
}
`;

const DOF_NEAR = /* wgsl */ `
fn effect(uv: vec2<f32>) -> vec4<f32> {
  if (fx.uDofB.x <= 0.0) { return vec4<f32>(0.0); }
  let H = cs_gPrep().y;
  let pxS = max(H / 540.0, 0.75);
  let reach = pt_gTileN(uv).r * H;
  if (reach < 0.5 * pxS) { return vec4<f32>(0.0); }
  let th = texel_gPrep();
  let nMax = max(i32(fx.uDofE.x + 0.5), 8);
  let n = min(select(select(14, 20, reach > 4.0 * pxS), nMax, reach > 9.0 * pxS), nMax);
  let rot = dofIgn(floor(uv / th) + vec2<f32>(17.0, 31.0)) * 6.2831853;
  // gather radius padded by half the 1 px edge ramp, so the largest disc in the tile keeps its full centred ramp
  let reachG = reach + 0.5 * pxS;
  var fgRgb = v3h(0.0);
  var fgW = 0.0;
  var fgA = 0.0;
  for (var i = 0; i < n; i++) {
    let tp = dofNearTap(i, n, rot);
    let o = tp.xy;
    let r = tp.w;
    // radial distance without the polygon: rPx == ns is exactly the source polygon's edge in this direction
    let rPx = r * reachG;
    let s = pt_gPrep(uv + o * reachG * th);
    let ns = -s.a * H;
    let nOn = smoothstep(0.5 * pxS, 1.5 * pxS, ns);
    if (nOn <= 0.0) { continue; }
    // centred 1 px ramp at rPx == ns: alpha 0.5 on the silhouette, a full +-ns taper
    let wf = clamp((ns - rPx) / pxS + 0.5, 0.0, 1.0) * nOn;
    // area Jacobian for linear-radius taps: integral 0..ns/reach of 2r (reach/ns)^2 dr == 1. The cap of 6 (tap
    // noise) loses coverage once reach > 3 ns: integral = 6/q - 9/q^2 for q = reach/ns, so divide it back out.
    // Without it a small near disc inside a big near tile had interior alpha 0.94 (q 4) .. 0.61 (q 8): the
    // background showed through (dof10 numpy sim, shots/dof10/v6_sim.txt)
    let nsC = max(ns, 1.0);
    let q = reachG / nsC;
    let beta = max(select(1.0, 6.0 / q - 9.0 / (q * q), q > 3.0), 0.25);
    let area = min(2.0 * r * (reachG * reachG) / (nsC * nsC), 6.0) / beta;
    let w = wf * area;
    let hw = w * dofHiRim(s.rgb, rPx / max(ns, 1.0));
    fgRgb += v3h(s.rgb) * f16_t(hw);
    fgW += hw;
    fgA += w;
  }
  let alpha = clamp(fgA / f32(n), 0.0, 1.0);
  if (fgW <= 1e-5 || alpha <= 0.0) { return vec4<f32>(0.0); }
  return vec4<f32>(vec3<f32>(fgRgb) / fgW * alpha, alpha);
}
`;

// separable 3-fetch bilinear post filter (Neon r3), its width from the 1/8 tile: melts the sample pattern (and the
// 1440p dots in small bokeh) at every resolution; premultiplied, so no dark fringe. The near one is tile-culled.
const dofPostSep = (dir: string, isNear: boolean): string => /* wgsl */ `
fn effect(uv: vec2<f32>) -> vec4<f32> {
  if (fx.uDofB.x <= 0.0) { return vec4<f32>(0.0); }
  let H = cs_gSrc().y;
  let pxS = max(H / 540.0, 0.75);
  let tl = pt_gTileN(uv);
  ${isNear ? 'let r = tl.r * H; if (r < 0.35 * pxS) { return vec4<f32>(0.0); }' : 'let r = tl.g * H;'}
  let s = ${isNear ? 'clamp(r * 0.14, 0.65 * pxS, 1.8 * pxS)' : 'clamp(r * 0.12, 0.5 * pxS, 1.5 * pxS)'};
  let o = ${dir} * texel_gSrc() * s;
  return tap_gSrc(uv) * 0.4 + (tap_gSrc(uv + o) + tap_gSrc(uv - o)) * 0.3;
}
`;

const DOF_COMP = /* wgsl */ `
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let C = pt_gScene(uv);
  let amt = fx.uDofB.x;
  let dbg = fx.uDofB.w;
  if (amt <= 0.0 && dbg < 0.5) { return C; }
  let H = cs_gScene().y;
  let coc = dofCoc(giLinZ(uv));
  let cocPx = coc * H;
  if (dbg > 0.5 && dbg < 1.5) {
    // debug: grey picture; blue = far blur, orange = near blur (by CoC / max), white = the focus plane (|CoC| < 1 px)
    let g = vec3<f32>(dot(C.rgb, vec3<f32>(0.2126, 0.7152, 0.0722)) * 0.45 + 0.02);
    let far = clamp(coc / max(fx.uDofA.w, 1e-5), 0.0, 1.0);
    let nr = clamp(-coc / max(fx.uDofA.z, 1e-5), 0.0, 1.0);
    var o = mix(g, vec3<f32>(0.12, 0.32, 1.0), far * 0.85);
    o = mix(o, vec3<f32>(1.0, 0.45, 0.08), nr * 0.85);
    o = mix(o, vec3<f32>(0.95, 0.95, 0.95), (1.0 - smoothstep(0.5, 1.0, abs(cocPx))) * 0.8);
    return vec4<f32>(o, C.a);
  }
  if (dbg > 5.5) {
    // calibration (dev): a uniform 0.7 grey, so a reader can divide out the later passes (ink grade, vignette)
    return vec4<f32>(vec3<f32>(0.7), C.a);
  }
  if (dbg > 4.5) {
    // CoC readout (dev), all values <= ~0.7 (later passes compress the top): red = near CoC / (0.04 H) (0.7 at
    // maxNear 0.028), green = near-layer alpha x 0.7, blue = the near tile reach / (0.08 H); top 8 px = grey ramp
    if (uv.y * H < 8.0) { return vec4<f32>(vec3<f32>(uv.x), C.a); }
    let nA = tap_gPostNear(uv).a;
    return vec4<f32>(clamp(-coc / 0.04, 0.0, 1.0), nA * 0.7, clamp(pt_gTileN(uv).r / 0.08, 0.0, 1.0), C.a);
  }
  let N = tap_gPostNear(uv);
  let pxS = max(H / 1080.0, 0.75);
  let farK = max(smoothstep(1.0 * pxS, 3.0 * pxS, cocPx), smoothstep(1.0 * pxS, 3.0 * pxS, -cocPx));
  if (dbg > 3.5) {
    // layer map (dev): red = near-layer alpha, green = far mix (farK), blue = a near pixel (CoC < -1 px)
    return vec4<f32>(N.a, farK * 0.6, select(0.0, 0.6, cocPx < -1.0), C.a);
  }
  var outC = C.rgb;
  if (farK > 0.0 || N.a > 0.0) {
    var base = C.rgb;
    if (farK > 0.0) {
      let F = tap_gPostFar(uv);
      let farCol = select(C.rgb, F.rgb / max(F.a, 1e-5), F.a > 1e-3);
      base = mix(C.rgb, farCol, farK);
    }
    let composed = base * (1.0 - N.a) + N.rgb;
    outC = mix(C.rgb, composed, amt);
  }
  if (dbg > 1.5) {
    // peak map (dev): does the DoF move pixels across the limit? 2 -> bloom threshold 2.0, 3 -> accents 1.55
    let thr = select(1.55, 2.0, dbg < 2.5);
    let a = dofMax3(C.rgb) > thr;
    let b = dofMax3(outC) > thr;
    let g = vec3<f32>(min(dot(C.rgb, vec3<f32>(0.2126, 0.7152, 0.0722)) * 0.25, 0.25));
    var o = g;
    if (a && b) { o = vec3<f32>(1.0); }
    if (!a && b) { o = vec3<f32>(1.0, 0.0, 0.0); }
    if (a && !b) { o = vec3<f32>(0.0, 0.0, 1.0); }
    return vec4<f32>(o, C.a);
  }
  return vec4<f32>(outC, C.a);
}
`;

export interface DofInkSource {
  activePresetId: number;
}

/** Preset scale like the shafts: 1 Sunlit Ink, 2 Crisp, 3 Ink Sketchbook (off), 4 Anime. */
const PRESET_SCALE: Record<number, number> = { 1: 1, 2: 1, 3: 0, 4: 1 };

export class DofEffect extends PostEffect {
  /** gi/index.ts splices GI and the shafts before the first pass with this anchor (or the bloom). */
  readonly postAnchor = 'dof';

  /** the ink / wipe / selective / preset gate: drops to 0 at once, eases back up (DOF_LOOK.amountTau) */
  private gate = 0;

  readonly uniforms_ = new UniformGroup({
    // (K = A / (4 tan(fovY / 2)), 1 / zf, max near radius, max far radius)
    uDofA: { value: new Float32Array(4), type: 'vec4<f32>' },
    // (amount, far samples, highlight boost, debug)
    uDofB: { value: new Float32Array(4), type: 'vec4<f32>' },
    // (blades, blade roundness, blade rotation, cat's eye)
    uDofC: { value: new Float32Array(4), type: 'vec4<f32>' },
    // (highlight lo, highlight hi, near scale, far scale)
    uDofD: { value: new Float32Array(4), type: 'vec4<f32>' },
    // (near samples, unused, unused, unused)
    uDofE: { value: new Float32Array(4), type: 'vec4<f32>' },
  });

  constructor(private readonly ink: DofInkSource | null) {
    super();
  }

  /** Look clock tick (dofIndex.ts): the ink gate. A seek (dt 0) snaps it. */
  tickGate(dt: number): void {
    const preset = PRESET_SCALE[this.ink?.activePresetId ?? 1] ?? 1;
    const open = INK_STATE.wipe >= 1.19 && INK_STATE.mix <= 0.02 && INK_STATE.selective <= 0.01 && preset > 0;
    if (!open) this.gate = 0;
    else if (dt <= 0) this.gate = 1;
    else this.gate += (1 - this.gate) * (1 - Math.exp(-dt / Math.max(DOF_LOOK.amountTau, 1e-3)));
  }

  private _isWorkActive(): boolean {
    if (isBootPrecompiling()) return getBootPrecompileTier() !== 1;
    if (DOF10.dbg === 1 || DOF10.dbg >= 6) return false;
    if (DOF10.dbg === 4 || DOF10.dbg === 5) return true;
    return DOF_STATE.playing && DOF_STATE.amount * this.gate > 1e-4;
  }

  /** Per frame: the focus state (CPU spring, dofFocus.ts) and the gate into the uniforms. */
  private _sync(fovYDeg: number): void {
    const u = this.uniforms_.uniforms as Record<string, Float32Array>;
    const st = DOF_STATE;
    const L = DOF_LOOK;
    const tanH = Math.tan((Math.max(fovYDeg, 1) * Math.PI) / 360);
    // A / (2 tan) * (1/zf - 1/z) is the CoC DIAMETER as a fraction of the height; the shader uses the radius
    const uA = u.uDofA;
    uA[0] = st.aperture / (4 * tanH); uA[1] = 1 / Math.max(st.zf, 1e-3); uA[2] = L.maxNear; uA[3] = L.maxFar;
    const amount = DOF_STATE.playing || DOF10.dbg > 0 ? st.amount * this.gate : 0;
    const uB = u.uDofB;
    uB[0] = amount > 1e-4 ? amount : 0; uB[1] = L.farSamples; uB[2] = L.hiBoost; uB[3] = DOF10.dbg;
    const uC = u.uDofC;
    uC[0] = L.blades; uC[1] = L.bladeRound; uC[2] = L.bladeRot; uC[3] = L.catEye;
    const uD = u.uDofD;
    uD[0] = L.hiLo; uD[1] = L.hiHi; uD[2] = st.nearScale; uD[3] = st.farScale;
    const uE = u.uDofE;
    uE[0] = L.nearSamples; uE[1] = 0; uE[2] = 0; uE[3] = 0;
    this.uniforms_.update();
  }

  override build(graph: RenderGraph, io: EffectIO): void {
    // dev timing (`?dof10Rep=K`): K chains, each one's comp feeding the next one's scene input; K = 1 is the shipped graph
    let src = io.input;
    for (let k = 0; k < DOF10.rep; k++) {
      const sfx = k === 0 ? '' : `#${k}`;
      if (k === DOF10.rep - 1) {
        this._chain(graph, io, src, io.output, sfx);
      } else {
        const dst = graph.createColor({ label: `dofRep${k}` });
        this._chain(graph, io, src, dst, sfx);
        src = dst;
      }
    }
  }

  private _chain(graph: RenderGraph, io: EffectIO, input: EffectIO['input'], output: EffectIO['output'], sfx: string): void {
    const res = io.renderer.resolution;
    const half = (label: string) => graph.createColor({ resolution: 0.5 * res, format: 'rgba16float', label: label + sfx });
    const eighth = (label: string) => graph.createColor({ resolution: 0.125 * res, format: 'rg16float', label: label + sfx });
    const prep = half('dofPrep');
    const tile = eighth('dofTile');
    const tileH = eighth('dofTileH');
    const tileN = eighth('dofTileN');
    const far = half('dofFar');
    const near = half('dofNear');
    const postFarH = half('dofPostFarH');
    const postNearH = half('dofPostNearH');
    const postFar = half('dofPostFar');
    const postNear = half('dofPostNear');
    const common = { renderer: io.renderer, graph, uniforms: this.uniforms_, depth: graph.sceneDepth };
    const workActive = (): boolean => this._isWorkActive();
    const pass = (label: string, wgsl: string, reads: { name: string; handle: typeof prep }[], writes: typeof io.output, gated = true, f16 = false) =>
      graph.addPass(new MultiPass({ ...common, label: label + sfx, wgsl: DOF_COMMON + wgsl, reads, writes, ...(gated ? { condition: workActive } : {}), f16 }));
    pass('dof:prep', DOF_PREP, [{ name: 'gScene', handle: input }], prep);
    pass('dof:tile', DOF_TILE, [{ name: 'gPrep', handle: prep }], tile);
    pass('dof:tileH', dofTileDilate('vec2<f32>(1.0, 0.0)'), [{ name: 'gSrc', handle: tile }], tileH);
    pass('dof:tileV', dofTileDilate('vec2<f32>(0.0, 1.0)'), [{ name: 'gSrc', handle: tileH }], tileN);
    pass('dof:far', DOF_FAR, [{ name: 'gPrep', handle: prep }, { name: 'gTileN', handle: tileN }], far, true, true);
    pass('dof:near', DOF_NEAR, [{ name: 'gPrep', handle: prep }, { name: 'gTileN', handle: tileN }], near, true, true);
    const X = 'vec2<f32>(1.0, 0.0)';
    const Y = 'vec2<f32>(0.0, 1.0)';
    pass('dof:postFarH', dofPostSep(X, false), [{ name: 'gSrc', handle: far }, { name: 'gTileN', handle: tileN }], postFarH);
    pass('dof:postFar', dofPostSep(Y, false), [{ name: 'gSrc', handle: postFarH }, { name: 'gTileN', handle: tileN }], postFar);
    pass('dof:postNearH', dofPostSep(X, true), [{ name: 'gSrc', handle: near }, { name: 'gTileN', handle: tileN }], postNearH);
    pass('dof:postNear', dofPostSep(Y, true), [{ name: 'gSrc', handle: postNearH }, { name: 'gTileN', handle: tileN }], postNear);
    graph.addPass(new MultiPass({
      ...common,
      label: 'dof:comp' + sfx,
      wgsl: DOF_COMMON + DOF_COMP,
      reads: [
        { name: 'gScene', handle: input },
        { name: 'gPostFar', handle: postFar },
        { name: 'gPostNear', handle: postNear },
        { name: 'gTileN', handle: tileN },
      ],
      writes: output,
      onPrepare: (session) => this._sync(session.view3d.camera.fov),
    }));
  }
}
