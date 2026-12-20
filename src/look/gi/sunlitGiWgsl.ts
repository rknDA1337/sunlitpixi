/**
 * WGSL for SunlitGiEffect (owner: lighting, M1). Every pass is a GiPass (giPass.ts): `effect(uv)` returns the
 * pass colour, `fx.<name>` are the shared GI uniforms (SunlitGiEffect.ts), `fxh` and the depth helpers come from
 * giPass.ts. Passes, in order:
 *  1. PREP   (half-res): r = view depth in m of one checkerboard texel of the 2x2 block (giRepUv), NEGATIVE on
 *            foliage (green AND thin or green AND upright: grass, wheat, leaf cards; the lawn stays positive);
 *            gba = the 2x2 box of the HDR scene (the light the bounce gathers).
 *  2. TRACE  (half-res): GTAO (1 slice per pixel x 2 sides x 4 steps, foliage rejected as occluder) and one-bounce
 *            colour light (6 disk taps of PREP's mips). Out: rgb = bounce gain (bounce over the light already at the
 *            pixel, so composite = colour x gain keeps the full-res texture), a = AO (unclamped, see below).
 *  3. BLUR   (half-res): 3x3 depth-aware box (the per-pixel noise directions average out here), AO contrast, then
 *            the screen-space sun shadow UNBLURRED (fine march toward the sun on the FULL-RES depth: grass blades,
 *            flowers, pebbles shadow the lawn and each other). Out: rgb = bounce gain, a = AO x sun.
 *  4. COMP   (full-res -> effect output): depth-aware upsample, tinted darkening, gated bounce.
 * No temporal history: every frame stands alone (frozen captures are bit-identical).
 */

import { SLICE } from '../pbr/sliceFlag';

/**
 * (wave 7 slice, pbr-7) Dry gold grass foliage key, active under `?slice=1`: the green key
 * misses the slice's straw / ochre / amber blades, which then occluded (halos) and took lawn-style AO. A saturated
 * warm hue (20..75 deg, saturation > 0.4, blue lowest) counts as foliage when THIN only (not when merely upright: tan
 * trunks, the arch and the path stay solid occluders). Flag off: the string is empty and the PREP pass is unchanged.
 */
const GOLD_KEY = SLICE.on && SLICE.giGold
  ? /* wgsl */ `  let folG = smoothstep(0.08, 0.2, (L.g - max(L.r, L.b)) / max(L.g, 0.001));
  let folMx = max(L.r, max(L.g, L.b));
  let folSat = (folMx - min(L.r, min(L.g, L.b))) / max(folMx, 0.0001);
  let folHue = select(60.0 * (2.0 - (L.r - L.b) / max(L.g - L.b, 0.0001)), 60.0 * (L.g - L.b) / max(L.r - L.b, 0.0001), L.r >= L.g);
  let folY = smoothstep(0.38, 0.5, folSat) * smoothstep(18.0, 28.0, folHue) * (1.0 - smoothstep(70.0, 85.0, folHue)) * step(L.b, min(L.r, L.g));
  // (pbr-7b, late-summer olive canopy, sliceFoliage.ts) olive = foliage like green (thin OR upright):
  // hue 55..105 deg, saturation > 0.3, blue lowest; tan trunks (~30-40 deg) and the grey arch stay solid occluders
  let folO = smoothstep(0.24, 0.32, folSat) * smoothstep(50.0, 58.0, folHue) * (1.0 - smoothstep(100.0, 112.0, folHue)) * step(L.b, min(L.r, L.g));
`
  : '';

/**
 * (light-9, wave 9 item 1) AO tap parity lock, slice only (`sliceGiTap=0` / flag off: not compiled). A half-res texel
 * stands for one full-res texel of its 2x2 block (giRepUv: top-left on even, bottom-right on odd texels), so a GTAO tap
 * one texel to the right lies (+3, +1) full-res px from an even centre but (+1, -1) px from an odd one. On far grazing
 * surfaces (the cloud carpet and billows below the rim, where the AO radius spans a few texels) that row of difference
 * changes the horizon, AO then depends on direction x parity, and the 3x3 blur cannot average it out: a faint 12-px
 * grid (lcm of the 2-texel checkerboard and the 3x3 tile). Locked: a tap on the other parity steps one texel (toward
 * the offset, x or y, whichever lands nearer) to a texel of the centre's parity, so every tap sits exactly 2x its
 * texel offset in full-res px from the centre on both parities. fx.uR2.w = 0 = off (`__sunlitLook.giTap(0)`).
 */
const TAP_LOCK = SLICE.on && SLICE.giTap;

/**
 * (light-9, wave 9 item 3: campfire, amber crystal, chest burst, stair tunnel spill) Compiled only
 * with the slice. EMIS (`sliceGiEmis`): after the one-bounce gather, an 8-tap ring over fx.uE.x m (screen radius capped
 * at 30 % of the width) takes only the glow of PREP's mips (HDR luma over a zone threshold, meadow fx.uE.y / dungeon
 * fx.uE2.w, full weight from 1.6x it, luma capped at fx.uE.w), with the bounce's form factor, gain fx.uE.z, its own
 * +80 % cap; added to the bounce gain, so the composite's gates and its 1.05 cap still apply. BOUNCE2
 * (`sliceGiBounce2`): the neighbours' light re-lit by the same surroundings: G x (1 + fx.uE2.x x rho x (fx.uE2.y x
 * dungeon + 2 x (1 - AO))), rho = the pixel's own albedo estimate (its light over Eeff); gain cap fx.uE2.z (0.55 -> 0.7).
 */
const EMIS = SLICE.on && SLICE.giEmis;
/**
 * (light-9, wave 9 item 4.3; lead 16:36) SPILL (`sliceGiSpill`), composite only: dng-9's stair-tunnel lantern (NaveHall.ts
 * TUNNEL_LANTERN, 0xffb24a) lights its stone a desaturated mauve-grey (the light bit half-desaturates lit albedo). Around
 * the lantern (fx.uSp.xyz world, radius fx.uSp.w, (1 - d/R)^2) and inside the tunnel box only (x 3.4..14.8, z from the
 * south wall's tunnel face fx.uSp2.z to the north wall; the nave face of that wall and the nave stay out), the pixel's
 * light gets a luma-preserving amber hue shift (fx.uSp2.x) plus a small amber lift (fx.uSp2.y, bounce gate). Pixels whose
 * max channel is over 0.75 fade out of it (the lantern glass, hot spots: the wall stays < 1.3, no bloom); ink stays.
 */
// off with dng-9's lantern switch too (`dngLantern=0`: no lantern, so no spill)
const SPILL = SLICE.on && SLICE.giSpill
  && !(typeof location !== 'undefined' && new URLSearchParams(location.search).get('dngLantern') === '0');
const SPILL_WGSL = /* wgsl */ `
  // (light-9) stair-tunnel warm spill: amber hue shift around the tunnel lantern, fading to the tunnel's cool blue
  if (zone > 0.001) {
    let boxS = smoothstep(3.1, 3.4, wp.x) * (1.0 - smoothstep(14.8, 15.1, wp.x))
             * smoothstep(fx.uSp2.z - 0.2, fx.uSp2.z, wp.z) * (1.0 - smoothstep(-305.3, -305.0, wp.z));
    let fS = clamp(1.0 - distance(wp, fx.uSp.xyz) / max(fx.uSp.w, 0.1), 0.0, 1.0);
    let mS = max(Cop.r, max(Cop.g, Cop.b));
    let wSp = fS * fS * boxS * zone * (1.0 - smoothstep(0.75, 1.0, mS)) * (1.0 - inkM);
    let aS = vec3<f32>(1.0, 0.453, 0.0656) / dot(vec3<f32>(1.0, 0.453, 0.0656), GI_LUM);
    mul *= mix(vec3<f32>(1.0), aS, fx.uSp2.x * wSp);
    mul += aS * (fx.uSp2.y * wSp * gate);
  }
`;
const BOUNCE2 = SLICE.on && SLICE.giBounce2;
const EMIS_WGSL = /* wgsl */ `
  // ---- (light-9) emissive injection: glowing pixels light the surfaces around them over a wider radius
  if (fx.uE.z * fx.uK.z > 0.0 && lz < 60.0) {
    let Re = fx.uE.x;
    let rE0 = 0.5 * Re * vec2<f32>(fxh.uFxClip.z, fxh.uFxClip.w) / lz;
    let sE = min(1.0, 0.3 / abs(rE0.x));
    let rE = rE0 * sE;
    let rPxE = abs(rE.x) * hs.x;
    if (rPxE > 2.0) {
      let Ae = GI_PI * Re * Re * sE * sE / 8.0;
      let lodE = clamp(log2(rPxE * 0.35), 0.0, 4.5);
      let thr = mix(fx.uE.y, fx.uE2.w, zone);
      var accE = vec3<f32>(0.0);
      for (var i = 0; i < 8; i++) {
        let a = (f32(i) + noise2) * 2.39996323 + 0.9;
        let r = sqrt((f32(i) + 0.5 + (noise - 0.5) * 0.9) / 8.0);
        let su = clamp(uv + vec2<f32>(cos(a), sin(a)) * rE * r, vec2<f32>(0.0), vec2<f32>(1.0));
        let zs = abs(pt_gPrep(su).x);
        if (giIsSky(zs)) { continue; }
        let w = giViewFromZ(giRepUv(su, hs), zs) - P;
        let d2 = max(dot(w, w), 0.0001);
        let cR = max(dot(N, w * inverseSqrt(d2)), 0.0);
        let Ls = tapl_gPrep(min(su, vec2<f32>(1.0) - (1.5 * exp2(lodE)) / hs), lodE).yzw;
        let lL = dot(Ls, GI_LUM);
        let Lg = Ls * smoothstep(thr, thr * 1.6, lL) * min(1.0, fx.uE.w / max(lL, 0.0001));
        accE += Lg * (cR * Ae / (GI_PI * d2 + Ae));
      }
      let Ee = fx.uSunCol.rgb * (sunVis * cloud) + giFill(nW.y, zone);
      let EeEff = max(Ee, vec3<f32>(dot(pr.yzw, GI_LUM) / 0.75));
      var Ge = accE * (fx.uE.z * fx.uK.z) / max(EeEff, vec3<f32>(0.02)) * smoothstep(2.0, 4.0, rPxE)
        * (1.0 - smoothstep(40.0, 60.0, lz));
      Ge *= min(1.0, 0.8 / max(max(Ge.r, max(Ge.g, Ge.b)), 0.0001)) * select(1.0, 0.4, fol);
      G += Ge;
    }
  }
`;
const BOUNCE2_WGSL = /* wgsl */ `
      // (light-9) 2nd bounce: rho = this pixel's albedo estimate; closed rooms (dungeon base) and corners (1 - AO) gain
      let gRho = clamp(dot(pr.yzw, GI_LUM) / max(dot(Eeff, GI_LUM), 0.02), 0.0, 0.85);
      G *= 1.0 + fx.uE2.x * gRho * (fx.uE2.y * zone + 2.0 * (1.0 - clamp(ao, 0.0, 1.0)));`;
const TAP_LOCK_FN = TAP_LOCK ? /* wgsl */ `
fn giTapLock(uv: vec2<f32>, o: vec2<f32>, hs: vec2<f32>) -> vec2<f32> {
  // the texel the point tap hits, relative to the centre's texel (as pt_gPrep picks it); same parity = unchanged
  let c = floor(uv * hs);
  let d = (uv + o) * hs;
  let r = floor(d) - c;
  if (fx.uR2.w < 0.5 || (i32(abs(r.x + r.y)) & 1) == 0) { return uv + o; }
  let dc = d - c - 0.5;
  let sg = select(vec2<f32>(-1.0), vec2<f32>(1.0), dc >= r);
  let a = r + vec2<f32>(sg.x, 0.0);
  let b = r + vec2<f32>(0.0, sg.y);
  var rl = select(b, a, dot(a - dc, a - dc) < dot(b - dc, b - dc));
  // never the centre itself (a zero-length horizon reads as full occlusion)
  if (all(rl == vec2<f32>(0.0))) { rl = select(a, b, all(a == vec2<f32>(0.0))); }
  return (c + rl + 0.5) / hs;
}
` : '';

/** (light-8, wave 8 item 4) giSunVis: the slice sun's camera cascades (`sliceShadow=0` / flag off = the shipped single slot). */
const SUN_CASCADES = SLICE.on && SLICE.shadow;
const SINGLE_VIS = /* wgsl */ `  let idx = i32(fx.uSunW.w);
  if (idx < 0) { return 1.0; }
  let slot = idx * 6;
  let m = mat4x4<f32>(global.uShadowData[slot], global.uShadowData[slot + 1], global.uShadowData[slot + 2], global.uShadowData[slot + 3]);
  let sp = global.uShadowData[slot + 4];
  let lsp = m * vec4<f32>(world + nWorld * sp.y, 1.0);
  let proj = lsp.xyz / lsp.w;
  let suv = proj.xy * vec2<f32>(0.5, -0.5) + vec2<f32>(0.5);
  if (any(suv < vec2<f32>(0.0)) || any(suv > vec2<f32>(1.0)) || proj.z < 0.0 || proj.z > 1.0) { return 1.0; }
  return textureSampleCompareLevel(uShadowMap, uShadowSampler, suv, idx, proj.z - sp.x);`;
const CASCADE_VIS = /* wgsl */ `  let idx = i32(fx.uSunW.w);
  if (idx < 0) { return 1.0; }
  // (light-8, wave 8 item 4) the slice sun has camera cascades (uSunCol.w = their count): the first cascade whose map
  // holds the point, near to far (layer idx + c, data slot (idx + c) x 6, as the library's cascade layout)
  let n = max(i32(fx.uSunCol.w + 0.5), 1);
  for (var c = 0; c < n; c++) {
    let slot = (idx + c) * 6;
    let m = mat4x4<f32>(global.uShadowData[slot], global.uShadowData[slot + 1], global.uShadowData[slot + 2], global.uShadowData[slot + 3]);
    let sp = global.uShadowData[slot + 4];
    let lsp = m * vec4<f32>(world + nWorld * sp.y, 1.0);
    let proj = lsp.xyz / lsp.w;
    let suv = proj.xy * vec2<f32>(0.5, -0.5) + vec2<f32>(0.5);
    if (all(suv >= vec2<f32>(0.0)) && all(suv <= vec2<f32>(1.0)) && proj.z >= 0.0 && proj.z <= 1.0) {
      return textureSampleCompareLevel(uShadowMap, uShadowSampler, suv, idx + c, proj.z - sp.x);
    }
  }
  return 1.0;`;

export const GI_COMMON = /* wgsl */ `
const GI_PI = 3.14159265;
const GI_LUM = vec3<f32>(0.2126, 0.7152, 0.0722);
fn giIgn(p: vec2<f32>) -> f32 {
  return fract(52.9829189 * fract(dot(p, vec2<f32>(0.06711056, 0.00583715))));
}
// (wave 5) 3x3 tile noise for the trace (fx.uR2.z = 1): any 3x3 window (the blur) holds each of the 9 values once, so
// the blur's average is the same 9-direction AO integral (and 9 bounce spiral turns) on every pixel. Interleaved
// gradient noise left diagonal bands on grazing ground (far_se_low, the SE hollow), where one slice varies strongly
// with its angle. Neighbours differ by 60-80 degrees (k x 4 mod 9); the second value is a second permutation.
fn giTile9(px: vec2<f32>) -> vec2<f32> {
  let t = vec2<i32>(px) % vec2<i32>(3);
  let k = t.x + 3 * t.y;
  return (vec2<f32>(f32((k * 4) % 9), f32((k * 7 + 4) % 9)) + 0.5) / 9.0;
}
// same hash / value noise as celToonBit and inkMask (cloud shadows and the ink wipe line up exactly)
fn giHash(p: vec2<f32>) -> f32 {
  var p3 = fract(vec3<f32>(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
fn giNoise(p: vec2<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(giHash(i), giHash(i + vec2<f32>(1.0, 0.0)), u.x),
             mix(giHash(i + vec2<f32>(0.0, 1.0)), giHash(i + vec2<f32>(1.0, 1.0)), u.x), u.y);
}
// ztCloudShadow: 1 = sun, (1 - strength) under a cloud
fn giCloud(wp: vec3<f32>) -> f32 {
  let cp = fx.uCloud;
  if (cp.w <= 0.001) { return 1.0; }
  let q = (wp.xz + cp.xy) * cp.z;
  let n = giNoise(q) * 0.62 + giNoise(q * 2.13 + vec2<f32>(5.2, 1.3)) * 0.38;
  return 1.0 - cp.w * smoothstep(0.5, 0.68, n);
}
fn giViewToWorld(p: vec3<f32>) -> vec3<f32> {
  let v = camera.uViewMatrix;
  let r = mat3x3<f32>(v[0].xyz, v[1].xyz, v[2].xyz);
  return transpose(r) * (p - v[3].xyz);
}
fn giViewDirToWorld(d: vec3<f32>) -> vec3<f32> {
  let v = camera.uViewMatrix;
  let r = mat3x3<f32>(v[0].xyz, v[1].xyz, v[2].xyz);
  return transpose(r) * d;
}
fn giWorldDirToView(d: vec3<f32>) -> vec3<f32> {
  return (camera.uViewMatrix * vec4<f32>(d, 0.0)).xyz;
}
fn giProjUv(q: vec3<f32>) -> vec2<f32> {
  let iz = 1.0 / max(-q.z, 0.0001);
  return vec2<f32>(q.x * fxh.uFxClip.z * iz, q.y * fxh.uFxClip.w * iz) * 0.5 + 0.5;
}
// shadow-map sun visibility (the same map and slot the toon shading reads)
fn giSunVis(world: vec3<f32>, nWorld: vec3<f32>) -> f32 {
${SUN_CASCADES ? CASCADE_VIS : SINGLE_VIS}
}
// 0 = meadow, 1 = dungeon (as the outline pass and the zone atmosphere)
fn giZone(world: vec3<f32>) -> f32 {
  return smoothstep(-30.0, -50.0, world.y);
}
// the toon fill (shadow side) for a world normal: mix(ground, sky, up) x strength, meadow -> dungeon
fn giFill(nWorldY: f32, zone: f32) -> vec3<f32> {
  let up = clamp(nWorldY * 0.5 + 0.5, 0.0, 1.0);
  let m = mix(fx.uGndM.rgb, fx.uSkyM.rgb, up) * fx.uSkyM.w;
  let d = mix(fx.uGndD.rgb, fx.uSkyD.rgb, up) * fx.uSkyD.w;
  return mix(m, d, zone);
}
fn giIsSky(z: f32) -> bool {
  return z >= fxh.uFxClip.y * 0.999;
}
// width in full-res pixels of a grass blade (~2.5 cm) at view depth lz
fn giBladePx(lz: f32) -> f32 {
  return 0.0125 * giDepthContent().y * abs(fxh.uFxClip.w) / max(lz, 0.01);
}
// The full-res texel a half-res texel stands for (checkerboard: top-left on even, bottom-right on odd texels).
// Positions are always rebuilt at THIS uv: the half-res centre is up to half a texel off, which lifts grazing
// ground above itself (false AO and false sun shadow).
fn giRepUv(uv: vec2<f32>, hs: vec2<f32>) -> vec2<f32> {
  let D = giDepthContent();
  let hp = floor(uv * hs);
  let scale = D / hs;
  let odd = ((i32(hp.x) + i32(hp.y)) & 1) == 1;
  let block = clamp(vec2<i32>(floor(hp * scale)), vec2<i32>(0), vec2<i32>(D) - 1);
  let off = select(vec2<i32>(0), min(vec2<i32>(1), vec2<i32>(D) - 1 - block), odd);
  return (vec2<f32>(block + off) + 0.5) / D;
}

// view normal at a half-res texel from its full-res 2x2 block (per axis the pair with the smaller depth step);
// foliage faces up (its own geometry normals are stylized)
fn giNormalAt(uv: vec2<f32>, P: vec3<f32>, fol: bool) -> vec3<f32> {
  if (fol) { return normalize(giWorldDirToView(vec3<f32>(0.0, 1.0, 0.0))); }
  let D = giDepthContent();
  let invD = 1.0 / D;
  let base = vec2<i32>(floor(uv * D * 0.5)) * 2;
  let mx = vec2<i32>(D) - 1;
  let c00 = min(base, mx);
  let c10 = min(base + vec2<i32>(1, 0), mx);
  let c01 = min(base + vec2<i32>(0, 1), mx);
  let c11 = min(base + vec2<i32>(1, 1), mx);
  let z00 = giLinearDepth(textureLoad(gDepth, c00, 0));
  let z10 = giLinearDepth(textureLoad(gDepth, c10, 0));
  let z01 = giLinearDepth(textureLoad(gDepth, c01, 0));
  let z11 = giLinearDepth(textureLoad(gDepth, c11, 0));
  let P00 = giViewFromZ((vec2<f32>(c00) + 0.5) * invD, z00);
  let P10 = giViewFromZ((vec2<f32>(c10) + 0.5) * invD, z10);
  let P01 = giViewFromZ((vec2<f32>(c01) + 0.5) * invD, z01);
  let P11 = giViewFromZ((vec2<f32>(c11) + 0.5) * invD, z11);
  let ddx = select(P11 - P01, P10 - P00, abs(z10 - z00) < abs(z11 - z01));
  let ddy = select(P11 - P10, P01 - P00, abs(z01 - z00) < abs(z11 - z10));
  var n = normalize(cross(ddx, ddy));
  if (dot(n, -P) < 0.0) { n = -n; }
  return n;
}
`;

/**
 * M1 real normals (wave 5, creative round 4): trace and blur read the scene's normal output (`gNormal`, view space,
 * normal x coverage) at the very texel the depth came from (giRepUv), point-sampled: depth-rebuilt normals band into
 * stripes on grazing ground (far_se_low, the SE hollow). Pixels without a normal (coverage < 0.01: particles, sky,
 * transparents) and foliage (world up) keep giNormalAt. fx.uR2.y = 0 -> depth normals (`__sunlitLook.giNormals(0)`).
 */
export const GI_NORMAL_REAL = /* wgsl */ `
fn giNormalGi(uv: vec2<f32>, P: vec3<f32>, fol: bool, hs: vec2<f32>) -> vec3<f32> {
  if (!fol && fx.uR2.y > 0.5) {
    let s = pt_gNormal(giRepUv(uv, hs));
    if (s.w > 0.01) {
      var n = normalize(s.xyz / s.w * 2.0 - 1.0);
      let V = normalize(-P);
      let d = dot(n, V);
      // a double-sided face seen from behind flips; a silhouette normal that leans a little away is laid flat
      if (d < -0.3) { n = -n; } else if (d < 0.0) { n = normalize(n - V * (d - 0.05)); }
      return n;
    }
  }
  return giNormalAt(uv, P, fol);
}
`;

/** 1. PREP (half-res). Reads: gScene (HDR input), depth. */
export const GI_PREP = /* wgsl */ `
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let D = giDepthContent();
  let hs = round(1.0 / texel());
  let hp = floor(uv * hs);
  let scale = D / hs;
  let base = vec2<i32>(floor(hp * scale));
  let mx = vec2<i32>(D) - 1;
  let c00 = min(base, mx);
  let c10 = min(base + vec2<i32>(1, 0), mx);
  let c01 = min(base + vec2<i32>(0, 1), mx);
  let c11 = min(base + vec2<i32>(1, 1), mx);
  let z00 = giLinearDepth(textureLoad(gDepth, c00, 0));
  let z10 = giLinearDepth(textureLoad(gDepth, c10, 0));
  let z01 = giLinearDepth(textureLoad(gDepth, c01, 0));
  let z11 = giLinearDepth(textureLoad(gDepth, c11, 0));
  // the box of the 2x2 block (one bilinear tap at its centre): the bounce light, prefiltered
  let invD = 1.0 / D;
  let L = tap_gScene((vec2<f32>(base) + scale * 0.5) * invD).rgb;
  // checkerboard texel (giRepUv): neighbouring half-res pixels sample both diagonals of their blocks, so a thin
  // blade and the ground behind it both survive the downsample
  let odd = ((i32(hp.x) + i32(hp.y)) & 1) == 1;
  let z = select(z00, z11, odd);
  if (giIsSky(z)) { return vec4<f32>(fxh.uFxClip.y, L); }
  // foliage = green AND (thin OR upright): grass blades and clumps, wheat, leaf cards. The lawn (green, wide,
  // facing up) stays a solid surface and occludes. Keys as the ink filter's folK / wideThin.
${GOLD_KEY}  let folK = ${GOLD_KEY ? 'max(max(folG, folO), folY)' : 'smoothstep(0.08, 0.2, (L.g - max(L.r, L.b)) / max(L.g, 0.001))'};
  var fol = 0.0;
  if (folK > 0.0 && z < 45.0) {
    let ch = select(c00, c11, odd);
    let uvc = (vec2<f32>(ch) + 0.5) * invD;
    let ow = 3.5 * invD;
    let iz = 1.0 / z;
    let wL = (giLinZ(uvc - vec2<f32>(ow.x, 0.0)) - z) * iz;
    let wR = (giLinZ(uvc + vec2<f32>(ow.x, 0.0)) - z) * iz;
    let wD = (giLinZ(uvc - vec2<f32>(0.0, ow.y)) - z) * iz;
    let wU = (giLinZ(uvc + vec2<f32>(0.0, ow.y)) - z) * iz;
    let thin = smoothstep(0.015, 0.06, max(min(wL, wR), min(wD, wU)));
    let P00 = giViewFromZ((vec2<f32>(c00) + 0.5) * invD, z00);
    let ddx = select(giViewFromZ((vec2<f32>(c11) + 0.5) * invD, z11) - giViewFromZ((vec2<f32>(c01) + 0.5) * invD, z01),
                     giViewFromZ((vec2<f32>(c10) + 0.5) * invD, z10) - P00, abs(z10 - z00) < abs(z11 - z01));
    let ddy = select(giViewFromZ((vec2<f32>(c11) + 0.5) * invD, z11) - giViewFromZ((vec2<f32>(c10) + 0.5) * invD, z10),
                     giViewFromZ((vec2<f32>(c01) + 0.5) * invD, z01) - P00, abs(z01 - z00) < abs(z11 - z10));
    let upright = 1.0 - smoothstep(0.55, 0.8, abs(giViewDirToWorld(normalize(cross(ddx, ddy))).y));
    fol = ${GOLD_KEY ? 'max(max(folG, folO) * max(thin, upright), folY * thin)' : 'folK * max(thin, upright)'} * (1.0 - smoothstep(30.0, 45.0, z));
  }
  return vec4<f32>(select(z, -z, fol > 0.5), L);
}
`;

/** 2. TRACE (half-res). Reads: gPrep (with mips: the bounce light at the sample footprint), depth. */
export const GI_TRACE = /* wgsl */ `${TAP_LOCK_FN}
fn giSunVisAt(world: vec3<f32>, nW: vec3<f32>, zone: f32) -> f32 {
  if (fx.uSunW.w < 0.0 || fx.uSunCol.w < 0.5) { return 0.0; }
  let ndl = dot(nW, fx.uSunW.xyz);
  if (ndl <= 0.03) { return 0.0; }
  return giSunVis(world, nW) * smoothstep(0.03, 0.15, ndl) * (1.0 - zone);
}
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let pr = pt_gPrep(uv);
  let lz = abs(pr.x);
  if (giIsSky(lz)) { return vec4<f32>(0.0, 0.0, 0.0, 1.0); }
  let fol = pr.x < 0.0;
  let hs = cs_gPrep();
  let px = floor(uv * hs);
  let tile = giTile9(px);
  let noise = select(giIgn(px), tile.x, fx.uR2.z > 0.5);
  let noise2 = select(giIgn(px + vec2<f32>(5.0, 3.0)), tile.y, fx.uR2.z > 0.5);
  let P = giViewFromZ(giRepUv(uv, hs), lz);
  let V = normalize(-P);
  let N = giNormalGi(uv, P, fol, hs);
  let world = giViewToWorld(P);
  let nW = giViewDirToWorld(N);
  let zone = giZone(world);
  var sunVis = 0.0;
  var cloud = 1.0;
  if (zone < 0.999) {
    sunVis = giSunVisAt(world, nW, zone);
    if (sunVis > 0.001) { cloud = giCloud(world); }
  }

  // ---- GTAO (XeGTAO integration, one slice per pixel; the blur averages 9 directions). Foliage never occludes
  // (no halos around blades and leaf cards); foliage receivers take half.
  var ao = 1.0;
  if (fx.uK.x > 0.0) {
    let R = fx.uR.x;
    let rUv0 = 0.5 * R * vec2<f32>(fxh.uFxClip.z, fxh.uFxClip.w) / lz;
    let rS = min(1.0, 0.1 / abs(rUv0.x));
    let rUv = rUv0 * rS;
    let Rw = R * rS;
    let rPx = abs(rUv.x) * hs.x;
    if (rPx > 1.0) {
      let fRange = 0.615 * Rw;
      let fMul = -1.0 / fRange;
      let fAdd = (Rw - fRange) / fRange + 1.0;
      let minT = 1.0 / rPx;
      let phi = noise * GI_PI;
      let cs = vec2<f32>(cos(phi), sin(phi));
      let axis = normalize(cross(vec3<f32>(cs, 0.0), V));
      let ortho = cross(V, axis);
      let projN = N - axis * dot(N, axis);
      let pl = length(projN);
      let cosN = clamp(dot(projN, V) / max(pl, 0.0001), 0.0, 1.0);
      let n = sign(dot(ortho, projN)) * acos(cosN);
      let low0 = cos(n + GI_PI * 0.5);
      let low1 = cos(n - GI_PI * 0.5);
      var hc0 = low0;
      var hc1 = low1;
      var nf = 0.0;
      for (var k = 0; k < 4; k++) {
        let t = (f32(k) + noise2) * 0.25;
        let o = cs * rUv * max(t * t, minT);
        let s0 = ${TAP_LOCK ? 'giTapLock(uv, o, hs)' : 'uv + o'};
        let s1 = ${TAP_LOCK ? 'giTapLock(uv, -o, hs)' : 'uv - o'};
        let p0 = pt_gPrep(s0).x;
        let p1 = pt_gPrep(s1).x;
        let H0 = giViewFromZ(giRepUv(s0, hs), abs(p0)) - P;
        let H1 = giViewFromZ(giRepUv(s1, hs), abs(p1)) - P;
        let d0 = length(H0);
        let d1 = length(H1);
        let w0 = clamp(d0 * fMul + fAdd, 0.0, 1.0) * select(1.0, 0.0, p0 < 0.0 || giIsSky(p0));
        let w1 = clamp(d1 * fMul + fAdd, 0.0, 1.0) * select(1.0, 0.0, p1 < 0.0 || giIsSky(p1));
        nf += select(0.0, 1.0, p0 < 0.0) + select(0.0, 1.0, p1 < 0.0);
        hc0 = max(hc0, mix(low0, dot(H0, V) / max(d0, 0.0001), w0));
        hc1 = max(hc1, mix(low1, dot(H1, V) / max(d1, 0.0001), w1));
      }
      let h0 = n + clamp(-acos(clamp(hc1, -1.0, 1.0)) - n, -GI_PI * 0.5, GI_PI * 0.5);
      let h1 = n + clamp(acos(clamp(hc0, -1.0, 1.0)) - n, -GI_PI * 0.5, GI_PI * 0.5);
      let sn = sin(n);
      // NOT clamped to 1 here: one slice alone can exceed 1 on tilted ground (it averages to 1 over directions);
      // a per-pixel clamp would darken every grazing surface. The blur averages, then clamps.
      let vis = clamp(pl * ((cosN + 2.0 * h0 * sn - cos(2.0 * h0 - n)) + (cosN + 2.0 * h1 * sn - cos(2.0 * h1 - n))) * 0.25, 0.0, 2.0);
      // weaker in full sun (contact darkening reads on the fill side), gone far away and below ~2 px
      // in grass (the receiver or its taps are blades) AO fades where a blade is under ~4 full-res px wide: the
      // half-res normals and horizons of sub-pixel blades shimmer with the wind (no temporal filter to hide it)
      let grass = clamp(max(nf * 0.25, select(0.0, 1.0, fol)), 0.0, 1.0);
      let k = fx.uK.x * mix(1.0, 0.55, sunVis * cloud) * select(1.0, 0.5, fol) * smoothstep(1.0, 2.5, rPx)
        * (1.0 - smoothstep(45.0, 60.0, lz)) * mix(1.0, smoothstep(1.5, 4.0, giBladePx(lz)), grass);
      // lawn ground (green, flat): weak AO there is noise from the blades in its normal block; only contacts pass
      let lawnT = select(smoothstep(0.08, 0.2, (pr.z - max(pr.y, pr.w)) / max(pr.z, 0.001)), 0.0, fol);
      var visA = mix(vis, 1.0 - max(0.0, 1.0 - min(vis, 1.0) - 0.2) * 1.25, lawnT);
      // grounding: up-facing ground takes the contact darkening of what stands on it 1.5x deeper; side-facing surfaces
      // (bodies, walls, trunks) take 0.65x, so a small character is not muddied by occlusion wider than itself
      visA = 1.0 - (1.0 - visA) * mix(0.65, 1.5, smoothstep(0.6, 0.9, nW.y));
      ao = mix(1.0, clamp(visA, 0.0, 2.0), k);
    }
  }

  // ---- one bounce: the lit scene around the pixel, as relative gain (colour x gain = albedo x bounce).
  // The light comes from a mip of PREP at the sample's footprint, so a small bright flame counts by its area.
  var G = vec3<f32>(0.0);
  if (fx.uK.z > 0.0) {
    let Rb = fx.uR.y;
    let rB0 = 0.5 * Rb * vec2<f32>(fxh.uFxClip.z, fxh.uFxClip.w) / lz;
    let sB = min(1.0, 0.15 / abs(rB0.x));
    let rB = rB0 * sB;
    let rPxB = abs(rB.x) * hs.x;
    if (rPxB > 1.5) {
      let A = GI_PI * Rb * Rb * sB * sB / 6.0;
      let lod = clamp(log2(rPxB * 0.4), 0.0, 4.0);
      var acc = vec3<f32>(0.0);
      for (var i = 0; i < 6; i++) {
        let a = (f32(i) + noise) * 2.39996323;
        let r = sqrt((f32(i) + 0.5 + (noise2 - 0.5) * 0.9) / 6.0);
        let su = uv + vec2<f32>(cos(a), sin(a)) * rB * r;
        let zs = abs(pt_gPrep(su).x);
        if (giIsSky(zs)) { continue; }
        let w = giViewFromZ(giRepUv(su, hs), zs) - P;
        let d2 = max(dot(w, w), 0.0001);
        let cR = max(dot(N, w * inverseSqrt(d2)), 0.0);
        // the pool texture is larger than its content: keep the mip footprint off the stale right / bottom margin
        var Ls = tapl_gPrep(min(su, vec2<f32>(1.0) - (1.5 * exp2(lod)) / hs), lod).yzw;
        Ls *= min(1.0, 3.0 / max(dot(Ls, GI_LUM), 0.0001));
        acc += Ls * (cR * A / (GI_PI * d2 + A));
      }
      // light already reaching the pixel (toon model), raised to the pixel's own brightness where point
      // lights or emission light it more than the model knows (keeps the albedo estimate <= ~0.75)
      let E = fx.uSunCol.rgb * (sunVis * cloud) + giFill(nW.y, zone);
      let Eeff = max(E, vec3<f32>(dot(pr.yzw, GI_LUM) / 0.75));
      G = acc * fx.uK.z / max(Eeff, vec3<f32>(0.02)) * smoothstep(1.5, 3.0, rPxB) * (1.0 - smoothstep(50.0, 90.0, lz));${BOUNCE2 ? BOUNCE2_WGSL : ''}
      // never more than +55 % on any channel (storybook fill, not a second light); foliage takes 40 % so the
      // toon shadow band in the canopies keeps its shape
      G *= min(1.0, ${BOUNCE2 ? 'fx.uE2.z' : '0.55'} / max(max(G.r, max(G.g, G.b)), 0.0001)) * select(1.0, 0.4, fol);
    }
  }
${EMIS ? EMIS_WGSL : ''}  return vec4<f32>(G, ao);
}
`;

/** 3. BLUR (half-res). Reads: gTrace, gPrep, depth. Then the screen-space sun shadow, unblurred. */
export const GI_BLUR = /* wgsl */ `
// Screen-space sun shadow (plan A): blades, flowers, pebbles and shells shadow the lawn and each other. Thin
// occluders only (big ones are in the shadow map): a fine march in FULL-RES pixels toward the sun (~2 px stride,
// growing), a depth slab as thick as one step sweeps. It runs after the blur, so strokes stay crisp.
fn giSunMarch(P: vec3<f32>, N: vec3<f32>, lz: f32, noise: f32) -> f32 {
  let sunV = normalize(giWorldDirToView(fx.uSunW.xyz));
  let D = giDepthContent();
  let pxPerM = length((giProjUv(P + sunV * 0.05) - giProjUv(P)) * D) * 20.0;
  if (pxPerM < 2.0) { return 0.0; }
  let P0 = P + N * (0.006 + 0.0008 * lz);
  let bias = 0.004 + 0.0012 * lz;
  var occ = 0.0;
  // no per-pixel jitter: unblurred, a jittered start reads as stipple; a fixed start gives solid strokes
  var s = 1.2 + noise * 0.0;
  for (var i = 0; i < 12; i++) {
    let t = s / pxPerM;
    if (t > fx.uR.z) { break; }
    let Q = P0 + sunV * t;
    if (Q.z > -fxh.uFxClip.x) { break; }
    let qu = giProjUv(Q);
    if (any(qu < vec2<f32>(0.0)) || any(qu > vec2<f32>(1.0))) { break; }
    let delta = -Q.z - giLinZ(qu);
    let thick = fx.uR.w + abs(sunV.z) * (0.45 * s / pxPerM) * 2.0 + 0.003 * lz;
    occ = max(occ, smoothstep(bias, bias * 1.8, delta) * (1.0 - smoothstep(thick * 0.7, thick, delta)));
    s = s * 1.28 + 0.6;
  }
  return occ;
}
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let hs = cs_gTrace();
  let tx = 1.0 / hs;
  let pr = pt_gPrep(uv);
  let z0 = abs(pr.x);
  if (giIsSky(z0)) { return vec4<f32>(0.0, 0.0, 0.0, 1.0); }
  let tol = 0.03 * z0 + 0.03;
  // (wave 5) a neighbour also counts when its depth sits on the plane through this pixel (its real normal): on
  // grazing ground the depth steps fast from row to row, the centre-depth test weighted the rows unevenly and the
  // 9 trace directions (giTile9) no longer averaged out (a 3-px checker). fx.uR2.z = 0: the M1 test alone.
  let Pc = giViewFromZ(giRepUv(uv, hs), z0);
  let Nc = giNormalGi(uv, Pc, pr.x < 0.0, hs);
  let nP = dot(Nc, Pc);
  let usePlane = fx.uR2.z > 0.5 && pr.x >= 0.0;
  var acc = vec4<f32>(0.0);
  var ws = 0.0;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let su = uv + vec2<f32>(f32(x), f32(y)) * tx;
      let zs = abs(pt_gPrep(su).x);
      var w = max(0.0, 1.0 - abs(zs - z0) / tol);
      if (usePlane) {
        let r = giViewFromZ(giRepUv(su, hs), 1.0);
        let nr = dot(Nc, r);
        if (abs(nr) > 1e-4) {
          let zp = nP / nr;
          if (zp > 0.0) { w = max(w, max(0.0, 1.0 - abs(zs - zp) / tol)); }
        }
      }
      acc += pt_gTrace(su) * w;
      ws += w;
    }
  }
  let g = acc / max(ws, 0.0001);
  // contrast on the averaged AO: contacts deepen, open ground stays at 1
  let ao = pow(clamp(g.a, 0.0, 1.0), fx.uR2.x);
  var sunOcc = 0.0;
  if (fx.uK.y > 0.0 && z0 < 28.0) {
    // blade strokes fade where a blade is under ~3 full-res px wide (sub-pixel blades shimmer); resolution-aware
    // not on the lawn itself (green, flat: positive PREP depth): between near blades the half-res march lays dirt-like
    // mottling, not blade shadows. Strokes stay on blades, the path, stones and other ground.
    let gL = pr.yzw;
    let lawn = select(smoothstep(0.08, 0.2, (gL.g - max(gL.r, gL.b)) / max(gL.g, 0.001)), 0.0, pr.x < 0.0);
    let fine = smoothstep(1.2, 3.0, giBladePx(z0)) * (1.0 - smoothstep(18.0, 28.0, z0)) * (1.0 - lawn);
    if (fine > 0.001) {
      let world = giViewToWorld(Pc);
      let zone = giZone(world);
      if (zone < 0.999) {
        // receivers near the ground only (below eye height): blades and the lawn, not the leaf cards of a canopy
        // (the shadow map shades canopies; card-on-card strokes there read as dark halos)
        let low = 1.0 - smoothstep(-1.2, -0.4, world.y - giViewToWorld(vec3<f32>(0.0)).y);
        if (low * fine > 0.001) {
          let nW = giViewDirToWorld(Nc);
          var sunVis = 0.0;
          if (fx.uSunW.w >= 0.0 && fx.uSunCol.w > 0.5) {
            let ndl = dot(nW, fx.uSunW.xyz);
            if (ndl > 0.03) { sunVis = giSunVis(world, nW) * smoothstep(0.03, 0.15, ndl) * (1.0 - zone); }
          }
          if (sunVis * low * fine > 0.001) {
            sunOcc = giSunMarch(Pc, Nc, z0, giIgn(floor(uv * hs))) * sunVis * low * giCloud(world) * fx.uK.y * fine;
          }
        }
      }
    }
  }
  return vec4<f32>(g.rgb, ao * (1.0 - sunOcc));
}
`;

/** 4. COMPOSITE (full-res, writes the effect output). Reads: gScene (HDR input), gPrep, gBlur, depth. */
export const GI_COMPOSITE = /* wgsl */ `
// inkMaskAt (src/look/inkMask.ts) on the screen uv: 0 = colour picture, 1 = ink picture. The noise only runs
// while a wipe crosses the screen.
fn giInkMask(uv: vec2<f32>) -> f32 {
  let im = fx.uInk;
  if (im.x >= 1.0) { return 1.0; }
  if (im.y >= 1.2) { return clamp(im.x, 0.0, 1.0); }
  let aspect = abs(fxh.uFxClip.w) / max(fxh.uFxClip.z, 0.0001);
  var front = uv.x;
  if (im.z > 0.5) {
    let d = (uv - fx.uInkO.xy) * vec2<f32>(aspect, 1.0);
    let rl = length(d) / aspect;
    let ringDir = d / max(length(d), 0.00001);
    front = rl * 1.18
      + (giNoise(ringDir * 2.6 + vec2<f32>(4.0, 1.0)) - 0.5) * 0.09
      + (giNoise(ringDir * 9.0 + vec2<f32>(1.0, 7.0)) - 0.5) * 0.025;
  } else {
    front = uv.x
      + (giNoise(vec2<f32>(uv.y * 2.2, 3.3)) - 0.5) * 0.08
      + (giNoise(vec2<f32>(uv.y * 8.0, 8.1)) - 0.5) * 0.022;
  }
  let colorMask = smoothstep(-0.004, 0.004, im.y - front);
  return clamp(max(im.x, 1.0 - colorMask), 0.0, 1.0);
}

fn effect(uv: vec2<f32>) -> vec4<f32> {
  var C = pt_gScene(uv);
  let raw = giDepthRaw(uv);
  if (raw >= 1.0) { return C; }
  let lz = giLinearDepth(raw);
  let Pv = giViewFromZ(uv, lz);
  let wp = giViewToWorld(Pv);
GI_PROBE_DBG
  // depth-aware upsample of the half-res result; texels at another depth (a blade the half-res grid missed)
  // fall back to "no GI" instead of borrowing the ground's shadow (no dark halos)
  let hs = cs_gBlur();
  let tc = uv * hs - 0.5;
  let i0 = floor(tc);
  let f = tc - i0;
  let zq = abs(gr_gPrep((i0 + 1.0) / hs));
  let tol = 0.04 * lz + 0.02;
  let m00 = max(0.0, 1.0 - abs(zq.w - lz) / tol);
  let m10 = max(0.0, 1.0 - abs(zq.z - lz) / tol);
  let m01 = max(0.0, 1.0 - abs(zq.x - lz) / tol);
  let m11 = max(0.0, 1.0 - abs(zq.y - lz) / tol);
  let w00 = (1.0 - f.x) * (1.0 - f.y) * (m00 + 0.001);
  let w10 = f.x * (1.0 - f.y) * (m10 + 0.001);
  let w01 = (1.0 - f.x) * f.y * (m01 + 0.001);
  let w11 = f.x * f.y * (m11 + 0.001);
  let wSum = w00 + w10 + w01 + w11;
  var gi = (pt_gBlur((i0 + vec2<f32>(0.5, 0.5)) / hs) * w00 + pt_gBlur((i0 + vec2<f32>(1.5, 0.5)) / hs) * w10
          + pt_gBlur((i0 + vec2<f32>(0.5, 1.5)) / hs) * w01 + pt_gBlur((i0 + vec2<f32>(1.5, 1.5)) / hs) * w11)
          / wSum;
  let conf = clamp(max(max(m00, m10), max(m01, m11)) * 2.0, 0.0, 1.0);
  gi = mix(vec4<f32>(0.0, 0.0, 0.0, 1.0), gi, conf);

  let zone = giZone(wp);
  // GI shades the opaque picture (the copy taken before transparents, when the effect reads it): the light shaft,
  // smoke, motes and ribbons are added after and pass through unchanged
  var Cop = GI_OPQ;
GI_CONTACT_AO_APPLY  let lc = dot(C.rgb, GI_LUM);
  let l = dot(Cop, GI_LUM);
  let dl = pow(max(l, 0.0), 1.0 / 2.2);
  let inkM = giInkMask(uv);
  // the ink picture keeps a trace of GI in the meadow (paper), none in the dungeon negative (its light strokes
  // follow the scene's brightness: darkening thins them)
  let scale = fx.uInkO.z * mix(1.0, 0.25 * (1.0 - zone), inkM);
  // tinted darkening: AO and the blade shadows fall toward the toon shadow colour (lavender / indigo), never grey
  let T = mix(fx.uTintM.rgb, fx.uTintD.rgb, zone);
  // dungeon: AO dims the ambient (the indigo fill, luma ~0.02 on lit-side stone) only, so it scales with the
  // ambient share of the pixel. Torch-lit stone, the light shaft over the arch and glows keep their light (no
  // arch printed through the shaft, no stains on lit stone); 20 % stays so the chest still sits on the dais.
  // The bounce on such pixels drops to 40 % (the additive shaft is in the scene colour it multiplies).
  let lAmb = max(l, 0.0001);
  let amb = mix(1.0, clamp(0.02 / lAmb, 0.2, 1.0), zone);
  let ambB = mix(1.0, clamp(0.06 / lAmb, 0.4, 1.0), zone);
  let vis = clamp(1.0 - (1.0 - gi.a) * scale * amb, 0.0, 1.0);
  var mul = mix(T, vec3<f32>(1.0), vis);
  // bounce: ink-black pixels stay black (display-luma gate), selective-colour keys stay clean
  let gate = mix(smoothstep(0.02, 0.12, dl), smoothstep(0.09, 0.18, dl), inkM * (1.0 - zone));
  mul += gi.rgb * (gate * (1.0 - fx.uInk.w) * scale * ambB);
${SPILL ? SPILL_WGSL : ''}  // emissive, sky and additive transparents (HDR luma > 1.1) are left alone
  // meadow: bright additive light over the lawn (firefly glow, motes) would carry the GI pattern; a pixel this bright
  // is in full sun or glowing, where contact darkening and bounce read least anyway
  let prot = max(smoothstep(1.1, 1.6, l), smoothstep(0.4, 0.8, l) * (1.0 - zone));
  mul = mix(vec3<f32>(1.0), mul, 1.0 - prot);
  // a transparent that darkens (C below the opaque picture) hides part of it: shade only what shows through
  let through = clamp(lc / max(l, 0.0001), 0.0, 1.0);
  var o = max(C.rgb + Cop * (mul - vec3<f32>(1.0)) * through, vec3<f32>(0.0));
  // lit surfaces never pass 1.05 through the bounce (bloom knee 1.0, threshold 2.0)
  let lo = dot(o, GI_LUM);
  let cap = max(lc, 1.05);
  if (lo > cap) { o *= cap / lo; }
  let dbg = fx.uK.w;
  if (dbg > 0.5) {
    if (dbg < 2.5) { return vec4<f32>(C.rgb * gi.rgb * (gate * scale) * 4.0, C.a); }
    return vec4<f32>(vec3<f32>(gi.a), C.a);
  }
  return vec4<f32>(o, C.a);
}
`;

/** M2 probe debug views (composite, modes 4-6); empty when the opaque split option takes the read slots. */
export const GI_PROBE_DBG = /* wgsl */ `
  if (fx.uK.w > 3.5) {
    let nW = giViewDirToWorld(giNormalAt(uv, Pv, false));
    let loc = giProbeLocate(wp + nW * 0.5);
    let b1 = GI_PROBE_BAND;
    let b2 = GI_PROBE_BAND * 2.0;
    let l0 = mix(tap_gProbe(loc.uv0), tap_gProbe(loc.uv1), loc.t);
    let l1 = mix(tap_gProbe(loc.uv0 + b1), tap_gProbe(loc.uv1 + b1), loc.t);
    let l2 = mix(tap_gProbe(loc.uv0 + b2), tap_gProbe(loc.uv1 + b2), loc.t);
    if (fx.uK.w < 4.5) { return vec4<f32>(vec3<f32>(mix(1.0, giProbeVis(l0, l2, nW), loc.w)), C.a); }
    if (fx.uK.w < 5.5) { return vec4<f32>(giProbeEval(l0, l1, nW).rgb * 2.0 * loc.w, C.a); }
    return vec4<f32>(l1.w, l1.w * l2.w, l1.w * l2.w, C.a);
  }
`;

/** Contact-scale AO (folded SsaoEffect, half-res r8unorm): hemisphere horizon march matching SsaoEffect. */
export const GI_CONTACT_AO = /* wgsl */ `
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let d = giDepthRaw(uv);
  if (d >= 1.0) { return vec4<f32>(1.0, 0.0, 0.0, 1.0); }
  let lz = giLinearDepth(d);
  let fade = select(1.0, 1.0 - smoothstep(fx.uCaoB.z, fx.uCaoB.w, lz), fx.uCaoB.w > 0.0);
  if (fade <= 0.0) { return vec4<f32>(1.0, 0.0, 0.0, 1.0); }
  let P = giViewFromZ(uv, lz);
  let sn = pt_gNormal(uv);
  var N = vec3<f32>(0.0, 1.0, 0.0);
  if (sn.w > 0.01) {
    N = normalize(sn.xyz / sn.w * 2.0 - 1.0);
  } else {
    let dt = max(texel(), giDepthTexel());
    let pl = giViewPos(uv - vec2<f32>(dt.x, 0.0));
    let pr = giViewPos(uv + vec2<f32>(dt.x, 0.0));
    let pd = giViewPos(uv - vec2<f32>(0.0, dt.y));
    let pu = giViewPos(uv + vec2<f32>(0.0, dt.y));
    let ddx = select(pr - P, P - pl, abs(pl.z - P.z) < abs(pr.z - P.z));
    let ddy = select(pu - P, P - pd, abs(pd.z - P.z) < abs(pu.z - P.z));
    N = normalize(cross(ddx, ddy));
  }
  if (dot(N, -P) < 0.0) { N = -N; }
  let fc = uv / texel();
  let ign = giIgn(fc);
  let rc = cos(ign * 6.2831853);
  let rs = sin(ign * 6.2831853);
  var up = vec3<f32>(0.0, 1.0, 0.0);
  if (abs(N.y) > 0.95) { up = vec3<f32>(1.0, 0.0, 0.0); }
  let tangent = normalize(cross(up, N));
  let bitangent = cross(N, tangent);
  let radius = fx.uCaoA.x;
  let bias = fx.uCaoA.y;
  let fCount = max(fx.uCaoB.y, 1.0);
  let count = i32(fCount);
  var occ = 0.0;
  for (var i = 0; i < count; i = i + 1) {
    let fi = f32(i);
    let ang = fi * 2.3999632;
    let r = sqrt((fi + 0.5) / fCount);
    let cx = cos(ang) * r;
    let cy = sin(ang) * r;
    let dir = tangent * (cx * rc - cy * rs) + bitangent * (cx * rs + cy * rc) + N * sqrt(max(1.0 - r * r, 0.0));
    let samplePos = P + dir * (radius * (0.2 + 0.8 * fi / fCount));
    let sUv = giProjUv(samplePos);
    let sceneZ = -giLinZ(sUv);
    let rangeCheck = 1.0 - smoothstep(0.0, fx.uCaoB.x, abs(P.z - sceneZ));
    occ += select(0.0, rangeCheck, sceneZ >= samplePos.z + bias);
  }
  occ = occ / fCount;
  let ao = clamp(1.0 - occ * fx.uCaoA.z * fade, 0.0, 1.0);
  return vec4<f32>(pow(ao, fx.uCaoA.w), 0.0, 0.0, 1.0);
}
`;

/** 3x3 depth-aware blur on the half-res r8unorm contact AO buffer. */
export const GI_CONTACT_BLUR = /* wgsl */ `
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let raw = giDepthRaw(uv);
  if (raw >= 1.0) { return vec4<f32>(1.0, 0.0, 0.0, 1.0); }
  let z0 = giLinearDepth(raw);
  let tx = texel_gCao() * fx.uCaoC.x;
  var sum = pt_gCao(uv).r;
  var weight = 1.0;
  for (var y = -1; y <= 1; y = y + 1) {
    for (var x = -1; x <= 1; x = x + 1) {
      if (x == 0 && y == 0) { continue; }
      let su = uv + vec2<f32>(f32(x), f32(y)) * tx;
      let zs = giLinZ(su);
      let w = max(1.0 - abs(log(max(zs, 1e-4) / max(z0, 1e-4))) * 10.0, 0.0);
      sum += pt_gCao(su).r * w;
      weight += w;
    }
  }
  return vec4<f32>(sum / weight, 0.0, 0.0, 1.0);
}
`;
