import { airPortalGlowWgsl, airPortalSpillWgsl } from '../pbr/meadowAir';
import { REFL_BAND_WGSL, REFL_Z_WGSL } from '../refl/reflOutput';

export interface UberCompositeWgslOptions {
  hasContactAo: boolean;
  hasAir: boolean;
  hasShafts: boolean;
  hasRefl: boolean;
  hasHaze: boolean;
  hasNormal: boolean;
  giSpill: boolean;
  hazeMaxFlames: number;
  reflInkM: readonly number[];
  reflInkD: readonly number[];
}

export interface UberHalfLitWgslOptions {
  hasContactAo: boolean;
  hasShafts: boolean;
  giSpill: boolean;
}

const UBER_COMMON = /* wgsl */ `
const UB_LUM = vec3<f32>(0.2126, 0.7152, 0.0722);
const UB_LUM_H = v3h(0.2126, 0.7152, 0.0722);

fn ubHash(p: vec2<f32>) -> f32 {
  var p3 = fract(vec3<f32>(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

fn ubNoise(p: vec2<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(ubHash(i), ubHash(i + vec2<f32>(1.0, 0.0)), u.x),
             mix(ubHash(i + vec2<f32>(0.0, 1.0)), ubHash(i + vec2<f32>(1.0, 1.0)), u.x), u.y);
}

fn ubViewToWorld(p: vec3<f32>) -> vec3<f32> {
  let v = camera.uViewMatrix;
  let r = mat3x3<f32>(v[0].xyz, v[1].xyz, v[2].xyz);
  return transpose(r) * (p - v[3].xyz);
}

fn ubViewDirToWorld(d: vec3<f32>) -> vec3<f32> {
  let v = camera.uViewMatrix;
  let r = mat3x3<f32>(v[0].xyz, v[1].xyz, v[2].xyz);
  return transpose(r) * d;
}

fn ubCamPos() -> vec3<f32> {
  let v = camera.uViewMatrix;
  let r = mat3x3<f32>(v[0].xyz, v[1].xyz, v[2].xyz);
  return -(transpose(r) * v[3].xyz);
}

fn ubInkMask(uv: vec2<f32>, im: vec4<f32>, io: vec4<f32>) -> f32 {
  if (im.x >= 1.0) { return 1.0; }
  if (im.y >= 1.2) { return clamp(im.x, 0.0, 1.0); }
  let aspect = abs(fxh.uFxClip.w) / max(fxh.uFxClip.z, 0.0001);
  var front = uv.x;
  if (im.z > 0.5) {
    let d = (uv - io.xy) * vec2<f32>(aspect, 1.0);
    let rl = length(d) / aspect;
    let ringDir = d / max(length(d), 0.00001);
    front = rl * 1.18
      + (ubNoise(ringDir * 2.6 + vec2<f32>(4.0, 1.0)) - 0.5) * 0.09
      + (ubNoise(ringDir * 9.0 + vec2<f32>(1.0, 7.0)) - 0.5) * 0.025;
  } else {
    front = uv.x
      + (ubNoise(vec2<f32>(uv.y * 2.2, 3.3)) - 0.5) * 0.08
      + (ubNoise(vec2<f32>(uv.y * 8.0, 8.1)) - 0.5) * 0.022;
  }
  let colorMask = smoothstep(-0.004, 0.004, im.y - front);
  return clamp(max(im.x, 1.0 - colorMask), 0.0, 1.0);
}
`;

function giSpillBlock(giSpill: boolean): string {
  if (!giSpill) return '';
  return /* wgsl */ `
    if (zone > 0.001) {
      let boxS = smoothstep(3.1, 3.4, wp.x) * (1.0 - smoothstep(14.8, 15.1, wp.x))
               * smoothstep(uGi.uSp2.z - 0.2, uGi.uSp2.z, wp.z) * (1.0 - smoothstep(-305.3, -305.0, wp.z));
      let fS = clamp(1.0 - distance(wp, uGi.uSp.xyz) / max(uGi.uSp.w, 0.1), 0.0, 1.0);
      let mS = max(Cop.r, max(Cop.g, Cop.b));
      let wSp = f16_t(fS * fS * boxS * zone) * (f16_t(1.0) - smoothstep(f16_t(0.75), f16_t(1.0), mS)) * (f16_t(1.0) - inkMH);
      let aS = v3h(vec3<f32>(1.0, 0.453, 0.0656) / dot(vec3<f32>(1.0, 0.453, 0.0656), UB_LUM));
      mul *= mix(v3h(1.0), aS, f16_t(uGi.uSp2.x) * wSp);
      mul += aS * (f16_t(uGi.uSp2.y) * wSp * gate);
    }
`;
}

/**
 * Half-res GI + ContactAO + Shafts pre-lighting pass for Refl10 in the dungeon.
 * Runs only when dungeon + Refl10 active, feeding `refl10:prep` so mirrors reflect GI+shaft-lit surfaces.
 */
export function buildHalfLitWgsl(opts: UberHalfLitWgslOptions): string {
  const caoWgsl = opts.hasContactAo
    ? /* wgsl */ `
    if (fx.uUber2.y > 0.5 && uGi.uCaoA.z > 0.0) {
      let cao = f16_t(pt_gCao(uv).r);
      cRgb *= cao;
      Cop *= cao;
    }
`
    : '';

  const shaftWgsl = opts.hasShafts
    ? /* wgsl */ `
  if (fx.uUber.z > 0.5 && uSh.uShP.x >= 0.5 && uSh.uShP.z > 0.001) {
    let S = v3h(pt_gShaft(uv).rgb);
    let room = max(f16_t(uSh.uShE.w) - max(cRgb.r, max(cRgb.g, cRgb.b)), f16_t(0.0));
    let sm = max(S.r, max(S.g, S.b));
    let kn = room * f16_t(0.7);
    var sc = f16_t(1.0);
    if (sm > kn && sm > f16_t(1e-4)) {
      sc = (kn + (room - kn) * (f16_t(1.0) - exp(-(sm - kn) / max(room - kn, f16_t(1e-4))))) / sm;
    }
    cRgb += S * sc;
  }
`
    : '';

  return /* wgsl */ `${UBER_COMMON}
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let C = tap_gScene(uv);
  let raw = giDepthRaw(uv);
  if (raw >= 1.0) { return C; }
  let lz = giLinearDepth(raw);
  let Pv = giViewFromZ(uv, lz);
  let wp = ubViewToWorld(Pv);
  let zone = smoothstep(-30.0, -50.0, wp.y);
  let inkM = ubInkMask(uv, uGi.uInk, uGi.uInkO);
  var cRgb = v3h(C.rgb);
  if (fx.uUber.x > 0.5) {
    let gi = v4h(pt_gBlur(uv));
    var Cop = cRgb;
${caoWgsl}    let lc = dot(cRgb, UB_LUM_H);
    let l = dot(Cop, UB_LUM_H);
    let dl = pow(max(l, f16_t(0.0)), f16_t(1.0 / 2.2));
    let zoneH = f16_t(zone);
    let inkMH = f16_t(inkM);
    let scale = f16_t(uGi.uInkO.z) * mix(f16_t(1.0), f16_t(0.25) * (f16_t(1.0) - zoneH), inkMH);
    let T = mix(v3h(uGi.uTintM.rgb), v3h(uGi.uTintD.rgb), zoneH);
    let lAmb = max(f32(l), 0.0001);
    let amb = f16_t(mix(1.0, clamp(0.02 / lAmb, 0.2, 1.0), zone));
    let ambB = f16_t(mix(1.0, clamp(0.06 / lAmb, 0.4, 1.0), zone));
    let vis = clamp(f16_t(1.0) - (f16_t(1.0) - gi.a) * scale * amb, f16_t(0.0), f16_t(1.0));
    var mul = mix(T, v3h(1.0), vis);
    let gate = mix(smoothstep(f16_t(0.02), f16_t(0.12), dl), smoothstep(f16_t(0.09), f16_t(0.18), dl), inkMH * (f16_t(1.0) - zoneH));
    mul += gi.rgb * (gate * f16_t(1.0 - uGi.uInk.w) * scale * ambB);
${giSpillBlock(opts.giSpill)}    let prot = max(smoothstep(f16_t(1.1), f16_t(1.6), l), smoothstep(f16_t(0.4), f16_t(0.8), l) * (f16_t(1.0) - zoneH));
    mul = mix(v3h(1.0), mul, f16_t(1.0) - prot);
    let through = f16_t(clamp(f32(lc) / lAmb, 0.0, 1.0));
    var o = max(cRgb + Cop * (mul - v3h(1.0)) * through, v3h(0.0));
    let lo = f32(dot(o, UB_LUM_H));
    let cap = max(f32(lc), 1.05);
    if (lo > cap) { o *= f16_t(cap / lo); }
    cRgb = o;
  }
${shaftWgsl}  return vec4<f32>(vec3<f32>(cRgb), C.a);
}
`;
}

export function buildUberCompositeWgsl(opts: UberCompositeWgslOptions): string {
  const airHelpers = opts.hasAir
    ? /* wgsl */ `
fn maCamPos() -> vec3<f32> { return ubCamPos(); }
fn maDirToWorld(d: vec3<f32>) -> vec3<f32> { return ubViewDirToWorld(d); }
fn maNoise2(p: vec2<f32>) -> f16_t { return f16_t(ubNoise(p)); }
fn maDepthTexel(hp: vec2<i32>, cs: vec2<f32>) -> vec2<i32> {
  let D = giDepthContent();
  return clamp(vec2<i32>(floor(vec2<f32>(hp) * (D / cs))), vec2<i32>(0), vec2<i32>(D) - 1);
}
fn maZHalf(hp: vec2<i32>, cs: vec2<f32>) -> f32 {
  return giLinearDepth(textureLoad(gDepth, maDepthTexel(hp, cs), 0));
}
fn maBand(m: f32) -> vec3<f32> {
  if (m < 0.5) { return vec3<f32>(0.02, 0.02, 0.12); }
  if (m < 0.8) { return vec3<f32>(0.05, 0.12, 0.45); }
  if (m < 1.0) { return vec3<f32>(0.05, 0.4, 0.08); }
  if (m < 1.3) { return vec3<f32>(0.5, 0.45, 0.02); }
  if (m < 1.55) { return vec3<f32>(0.6, 0.2, 0.0); }
  if (m < 2.0) { return vec3<f32>(0.6, 0.0, 0.0); }
  return vec3<f32>(0.5, 0.0, 0.5);
}
`
    : '';

  const spillNormalWgsl = opts.hasNormal
    ? /* wgsl */ `  let sn = pt_gNormal(uv);
  if (sn.w > 0.01) {
    N = normalize(maDirToWorld(normalize(sn.xyz / sn.w * 2.0 - 1.0)));
  } else {
    let ts = texel_gScene();
    let Pxp = maSpillP(uv + vec2<f32>(ts.x, 0.0), ro) - P;
    let Pxm = P - maSpillP(uv - vec2<f32>(ts.x, 0.0), ro);
    let Pyp = maSpillP(uv + vec2<f32>(0.0, ts.y), ro) - P;
    let Pym = P - maSpillP(uv - vec2<f32>(0.0, ts.y), ro);
    let ex = select(Pxm, Pxp, dot(Pxp, Pxp) < dot(Pxm, Pxm));
    let ey = select(Pym, Pyp, dot(Pyp, Pyp) < dot(Pym, Pym));
    N = normalize(cross(ex, ey));
  }`
    : /* wgsl */ `  let ts = texel_gScene();
  let Pxp = maSpillP(uv + vec2<f32>(ts.x, 0.0), ro) - P;
  let Pxm = P - maSpillP(uv - vec2<f32>(ts.x, 0.0), ro);
  let Pyp = maSpillP(uv + vec2<f32>(0.0, ts.y), ro) - P;
  let Pym = P - maSpillP(uv - vec2<f32>(0.0, ts.y), ro);
  let ex = select(Pxm, Pxp, dot(Pxp, Pxp) < dot(Pxm, Pxm));
  let ey = select(Pym, Pyp, dot(Pyp, Pyp) < dot(Pym, Pym));
  N = normalize(cross(ex, ey));`;

  const airGlowFn = opts.hasAir ? airPortalGlowWgsl('uAir') : '';
  const airSpillFn = opts.hasAir ? airPortalSpillWgsl('uAir').replace('MA_SPILL_NORMAL', spillNormalWgsl) : '';

  const v3 = (c: readonly number[]) => `v3h(${c[0].toFixed(5)}, ${c[1].toFixed(5)}, ${c[2].toFixed(5)})`;
  const reflHelpers = opts.hasRefl
    ? /* wgsl */ `${REFL_Z_WGSL}${REFL_BAND_WGSL}
const UB_RF_INK_M = ${v3(opts.reflInkM)};
const UB_RF_INK_D = ${v3(opts.reflInkD)};
fn ubRfNormalAt(uv: vec2<f32>) -> vec3<f32> {
  let n = pt_gNormal(uv);
  return normalize(n.rgb / max(n.a, 1e-3) * 2.0 - 1.0);
}
`
    : '';

  let flameBlocks = '';
  if (opts.hasHaze && opts.hazeMaxFlames > 0) {
    const names = Array.from({ length: opts.hazeMaxFlames }, (_, i) => `uHz.uHzP${i}`).join(', ');
    flameBlocks = /* wgsl */ `
      let flames = array<vec4<f32>, ${opts.hazeMaxFlames}>(${names});
      for (var fi = 0; fi < ${opts.hazeMaxFlames}; fi++) {
        let fl = flames[fi];
        if (fl.w > 0.0) {
          let q = (uv - fl.xy) / fl.w * vec2<f32>(uHz.uHzA.x, uHz.uHzA.y);
          let h = -q.y;
          let wd = 0.3 + 0.2 * max(h, 0.0);
          let colm = exp(-(q.x * q.x) / (wd * wd)) * smoothstep(0.2, 0.95, h) * (1.0 - smoothstep(1.7, 3.4, h));
          let m = colm * smoothstep(fl.z - 0.35, fl.z + 0.05, lz);
          if (m > 0.002) {
            let w1 = sin(q.y * 11.0 + tHz * 9.0 + sin(q.x * 9.0 + tHz * 2.3) * 1.4);
            let w2 = sin(q.x * 13.0 - tHz * 6.1 + q.y * 7.0);
            offHz += vec2<f32>(w1 * 0.75 + w2 * 0.35, (w2 * 0.4 + w1 * 0.15) * uHz.uHzA.y) * m * fl.w;
            mSum += m;
          }
        }
      }`;
  }

  const sceneReadBlock = opts.hasHaze
    ? /* wgsl */ `
  var mSum = 0.0;
  var C = vec4<f32>(0.0);
  if (fx.uUber2.x > 0.5 && uHz.uHz.y >= 0.5) {
    let tHz = uHz.uHz.x;
    var offHz = vec2<f32>(0.0);
${flameBlocks}
    if (mSum > 0.002) {
      C = tap_gScene(uv + offHz * uHz.uHz.z);
    } else {
      C = pt_gScene(uv);
    }
  } else {
    C = pt_gScene(uv);
  }
`
    : /* wgsl */ `  let C = pt_gScene(uv);`;

  const caoBlock = opts.hasContactAo
    ? /* wgsl */ `
    if (fx.uUber2.y > 0.5 && uGi.uCaoA.z > 0.0) {
      let cq = gr_gCao((i0 + 1.0) / hs);
      let cao = mix(f16_t(1.0), f16_t((cq.w * w00 + cq.z * w10 + cq.x * w01 + cq.y * w11) / wSum), conf);
      cRgb *= cao;
      Cop *= cao;
    }
`
    : '';

  const airBlock = opts.hasAir
    ? /* wgsl */ `
  // 2. Meadow air (f16 color composite, f32 bilateral depth lock)
  if (fx.uUber.y > 0.5) {
    let dbgA = uAir.uAP.w;
    if (dbgA > 1.5 && dbgA < 2.5) { return vec4<f32>(maBand(f32(max(cRgb.r, max(cRgb.g, cRgb.b)))), C.a); }
    if (uAir.uAP.z > 0.0001 || dbgA >= 0.5) {
      let skyK = f16_t(select(smoothstep(uAir.uAS.y * uAir.uNr.z, uAir.uAS.y * uAir.uNr.w, lz), 1.0, isSky));
      let tsA = texel_gAir();
      let csFA = cs_gAir();
      let csA = vec2<i32>(csFA);
      let fpA = uv / tsA - 0.5;
      let baseA = floor(fpA);
      let fA = fpA - baseA;
      let tolA = uAir.uBl.y * lz + 0.05;
      var accA = v4h(0.0);
      var wsumA = 0.0;
      var bestA = 1e9;
      var bestSA = v4h(0.0, 0.0, 0.0, 1.0);
      var bestZA = lz;
      var lkMaxA = 0.0;
      for (var j = 0; j < 2; j++) {
        for (var i = 0; i < 2; i++) {
          let o = vec2<f32>(f32(i), f32(j));
          let hp = clamp(vec2<i32>(baseA + o), vec2<i32>(0), csA - 1);
          let s = v4h(pt_gAir((vec2<f32>(hp) + 0.5) * tsA));
          let zs = maZHalf(hp, csFA);
          let dz = abs(zs - lz);
          let lk = max(0.0, 1.0 - dz / tolA);
          let bw = mix(1.0 - fA.x, fA.x, o.x) * mix(1.0 - fA.y, fA.y, o.y);
          let w = bw * lk + 1e-6;
          accA += s * f16_t(w);
          wsumA += w;
          lkMaxA = max(lkMaxA, lk);
          if (dz < bestA) { bestA = dz; bestSA = s; bestZA = zs; }
        }
      }
      var A = accA / f16_t(wsumA);
      if (lkMaxA < 0.15) {
        let r = f16_t(clamp(lz / max(bestZA, 0.1), 0.0, 1.0));
        A = v4h(bestSA.rgb * r, mix(f16_t(1.0), bestSA.a, r));
      }
      if (dbgA > 0.5 && dbgA < 1.5) { return vec4<f32>(vec3<f32>(A.rgb) * 0.6, C.a); }
      if (uAir.uBl.z > 0.0001) {
        let wb = v3h(tap_gWide(uv).rgb);
        A = v4h(max(A.rgb - f16_t(uAir.uBl.z) * wb, A.rgb * f16_t(uAir.uBl.w)), A.a);
      }
      let kA = f16_t(1.0 - inkM);
      if (dbgA > 2.5 && dbgA < 3.5) { return vec4<f32>(vec3<f32>(A.rgb * kA) * 4.0, C.a); }
      if (dbgA > 3.5) { return vec4<f32>(vec3<f32>(f32(A.a) * 0.8), C.a); }
      let mc = f32(max(cRgb.r, max(cRgb.g, cRgb.b)));
      let em = f16_t(1.0 - smoothstep(uAir.uEm.x, uAir.uEm.y, mc));
      let TA = mix(f16_t(1.0), A.a, kA * mix(f16_t(uAir.uCap.y), f16_t(uAir.uCap.z), skyK) * em);
      let BA = cRgb * TA;
      var SA = A.rgb * (kA * mix(f16_t(1.0), f16_t(uAir.uCap.w), skyK));
      ${airGlowFn ? 'SA += v3h(maPortalGlow(uv, lz, f32(kA)));' : ''}
      ${airSpillFn ? 'SA += v3h(maPortalSpill(uv, lz, vec3<f32>(cRgb), f32(kA))) * em;' : ''}
      let roomA = max(f16_t(uAir.uCap.x) - max(BA.r, max(BA.g, BA.b)), f16_t(0.0));
      let smA = max(SA.r, max(SA.g, SA.b));
      let knA = roomA * f16_t(0.7);
      var scA = f16_t(1.0);
      if (smA > knA && smA > f16_t(1e-4)) {
        scA = (knA + (roomA - knA) * (f16_t(1.0) - exp(-(smA - knA) / max(roomA - knA, f16_t(1e-4))))) / smA;
      }
      cRgb = max(BA + SA * scA, BA * f16_t(1.0 - uAir.uEm.w));
    }
  }
`
    : '';

  const shaftBlock = opts.hasShafts
    ? /* wgsl */ `
  // 3. Dungeon volumetric shafts (f16 color composite, f32 bilateral weights)
  if (fx.uUber.z > 0.5 && uSh.uShP.x >= 0.5 && uSh.uShP.z > 0.001) {
    let tsS = texel_gShaft();
    let fpS = uv / tsS - 0.5;
    let baseS = floor(fpS);
    let fS = fpS - baseS;
    var accS = v3h(0.0);
    var wsumS = 0.0;
    for (var j = 0; j < 2; j++) {
      for (var i = 0; i < 2; i++) {
        let o = vec2<f32>(f32(i), f32(j));
        let s = pt_gShaft((baseS + o + 0.5) * tsS);
        let bw = mix(1.0 - fS.x, fS.x, o.x) * mix(1.0 - fS.y, fS.y, o.y);
        let dw = 1.0 / (0.02 + abs(s.a - lz) / max(lz, 0.1));
        let w = bw * dw + 1e-5;
        accS += v3h(s.rgb) * f16_t(w);
        wsumS += w;
      }
    }
    let S = accS / f16_t(wsumS);
    let roomS = max(f16_t(uSh.uShE.w) - max(cRgb.r, max(cRgb.g, cRgb.b)), f16_t(0.0));
    let smS = max(S.r, max(S.g, S.b));
    let knS = roomS * f16_t(0.7);
    var scS = f16_t(1.0);
    if (smS > knS && smS > f16_t(1e-4)) {
      scS = (knS + (roomS - knS) * (f16_t(1.0) - exp(-(smS - knS) / max(roomS - knS, f16_t(1e-4))))) / smS;
    }
    cRgb += S * scS;
  }
`
    : '';

  const reflBlock = opts.hasRefl
    ? /* wgsl */ `
  // 4. Refl10 reflections (shares lz, Pv, inkM; f16 Fresnel & blend)
  if (!isSky && fx.uUber.w > 0.5 && inkM < 0.995) {
    let R = pt_gRefl(uv);
    let band = rfBand(R.g);
    if (R.a >= 0.5 && band.x > 0.0) {
      let tz = rfDecodeZ(R.b);
      let hullK = 1.0 - smoothstep(uRf.uK.z, uRf.uK.w, (tz - lz) / lz);
      let inkK = max(
        f16_t(1.0) - smoothstep(f16_t(0.006), f16_t(0.016), length(cRgb - UB_RF_INK_D)),
        f16_t(1.0) - smoothstep(f16_t(0.006), f16_t(0.016), length(cRgb - UB_RF_INK_M)),
      );
      let fade = (1.0 - inkM) * (1.0 - uRf.uInk.w) * uRf.uInkO.z;
      let kR = f16_t(band.x * hullK * fade * uRf.uK.x * (1.0 - smoothstep(0.5, 0.62, R.r))) * (f16_t(1.0) - inkK);
      if (kR > f16_t(0.0005)) {
        let hsR = cs_gRes();
        let tcR = uv * hsR - 0.5;
        let i0R = floor(tcR);
        let fR = tcR - i0R;
        let t00 = pt_gRes((i0R + vec2<f32>(0.5, 0.5)) / hsR);
        let t10 = pt_gRes((i0R + vec2<f32>(1.5, 0.5)) / hsR);
        let t01 = pt_gRes((i0R + vec2<f32>(0.5, 1.5)) / hsR);
        let t11 = pt_gRes((i0R + vec2<f32>(1.5, 1.5)) / hsR);
        let tolR = 0.04 * lz + 0.02;
        let w00 = (1.0 - fR.x) * (1.0 - fR.y) * max(0.0, 1.0 - abs(t00.a - lz) / tolR);
        let w10 = fR.x * (1.0 - fR.y) * max(0.0, 1.0 - abs(t10.a - lz) / tolR);
        let w01 = (1.0 - fR.x) * fR.y * max(0.0, 1.0 - abs(t01.a - lz) / tolR);
        let w11 = fR.x * fR.y * max(0.0, 1.0 - abs(t11.a - lz) / tolR);
        let wsR = w00 + w10 + w01 + w11;
        if (wsR > 1e-4) {
          let refl = (v3h(t00.rgb) * f16_t(w00) + v3h(t10.rgb) * f16_t(w10)
                    + v3h(t01.rgb) * f16_t(w01) + v3h(t11.rgb) * f16_t(w11)) / f16_t(wsR);
          let rough = f16_t(R.r);
          let V = -normalize(Pv);
          let N = ubRfNormalAt(uv);
          let NdV = f16_t(clamp(dot(N, V), 0.0, 1.0));
          let isStone = band.y > 0.5 && band.y < 1.5;
          var F0 = v3h(0.04);
          if (band.y > 3.5) {
            F0 = v3h(select(f16_t(0.06), f16_t(0.16), ubViewDirToWorld(N).y > 0.85));
          } else if (band.y > 2.5) {
            F0 = v3h(1.0, 0.71, 0.29);
          } else if (band.y > 1.5) {
            F0 = v3h(0.42, 0.43, 0.46);
          }
          var F = F0 + (max(v3h(f16_t(1.0) - rough), F0) - F0) * pow(f16_t(1.0) - NdV, f16_t(5.0));
          if (isStone) { F += v3h(f16_t(uRf.uG.x) * (f16_t(1.0) - rough) * (f16_t(1.0) - rough)); }
          let add = refl * F * kR;
          let Fl = clamp(dot(F, UB_LUM_H) * kR, f16_t(0.0), f16_t(1.0));
          let darkK = select(f16_t(0.0), f16_t(uRf.uK.y * (1.0 - smoothstep(0.18, 0.44, R.r))), isStone);
          var colR = cRgb * (f16_t(1.0) - darkK * Fl) + add;
          let pk0 = max(cRgb.r, max(cRgb.g, cRgb.b));
          let pk = max(colR.r, max(colR.g, colR.b));
          let knR = f16_t(uRf.uO.x);
          let spanR = f16_t(max(uRf.uO.y - uRf.uO.x, 1e-3));
          if (pk > knR) {
            let xR = (pk - knR) / spanR;
            let mR = max(knR + spanR * xR / (f16_t(1.0) + xR), min(pk0, pk));
            colR *= mR / pk;
          }
          let addL = f32(dot(add, UB_LUM_H));
          colR.r = max(colR.r, max(colR.g * f16_t(0.06), f16_t(0.025 * smoothstep(0.0, 0.01, addL))));
          cRgb = colR;
        }
      }
    }
  }
`
    : '';

  const hazeDbgBlock = opts.hasHaze
    ? /* wgsl */ `  if (fx.uUber2.x > 0.5 && uHz.uHz.w > 0.5) { outRgb += vec3<f32>(min(mSum, 1.0), 0.0, 0.0); }
`
    : '';

  return /* wgsl */ `${UBER_COMMON}${airHelpers}${airGlowFn}${airSpillFn}${reflHelpers}
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let raw = giDepthRaw(uv);
  let isSky = raw >= 1.0;
  let lz = select(giLinearDepth(raw), fxh.uFxClip.y, isSky);
${sceneReadBlock}
  let Pv = giViewFromZ(uv, lz);
  let wp = ubViewToWorld(Pv);
  let zone = smoothstep(-30.0, -50.0, wp.y);
  let inkM = ubInkMask(uv, uGi.uInk, uGi.uInkO);
  var cRgb = v3h(C.rgb);

  // 1. ContactAO + SunlitGi (+ tunnel spill)
  if (!isSky && fx.uUber.x > 0.5) {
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
    var gi = (v4h(pt_gBlur((i0 + vec2<f32>(0.5, 0.5)) / hs)) * f16_t(w00)
            + v4h(pt_gBlur((i0 + vec2<f32>(1.5, 0.5)) / hs)) * f16_t(w10)
            + v4h(pt_gBlur((i0 + vec2<f32>(0.5, 1.5)) / hs)) * f16_t(w01)
            + v4h(pt_gBlur((i0 + vec2<f32>(1.5, 1.5)) / hs)) * f16_t(w11))
            / f16_t(wSum);
    let conf = f16_t(clamp(max(max(m00, m10), max(m01, m11)) * 2.0, 0.0, 1.0));
    gi = mix(v4h(0.0, 0.0, 0.0, 1.0), gi, conf);
    var Cop = cRgb;
${caoBlock}    let lc = dot(cRgb, UB_LUM_H);
    let l = dot(Cop, UB_LUM_H);
    let dl = pow(max(l, f16_t(0.0)), f16_t(1.0 / 2.2));
    let zoneH = f16_t(zone);
    let inkMH = f16_t(inkM);
    let scale = f16_t(uGi.uInkO.z) * mix(f16_t(1.0), f16_t(0.25) * (f16_t(1.0) - zoneH), inkMH);
    let T = mix(v3h(uGi.uTintM.rgb), v3h(uGi.uTintD.rgb), zoneH);
    let lAmb = max(f32(l), 0.0001);
    let amb = f16_t(mix(1.0, clamp(0.02 / lAmb, 0.2, 1.0), zone));
    let ambB = f16_t(mix(1.0, clamp(0.06 / lAmb, 0.4, 1.0), zone));
    let vis = clamp(f16_t(1.0) - (f16_t(1.0) - gi.a) * scale * amb, f16_t(0.0), f16_t(1.0));
    var mul = mix(T, v3h(1.0), vis);
    let gate = mix(smoothstep(f16_t(0.02), f16_t(0.12), dl), smoothstep(f16_t(0.09), f16_t(0.18), dl), inkMH * (f16_t(1.0) - zoneH));
    mul += gi.rgb * (gate * f16_t(1.0 - uGi.uInk.w) * scale * ambB);
${giSpillBlock(opts.giSpill)}    let prot = max(smoothstep(f16_t(1.1), f16_t(1.6), l), smoothstep(f16_t(0.4), f16_t(0.8), l) * (f16_t(1.0) - zoneH));
    mul = mix(v3h(1.0), mul, f16_t(1.0) - prot);
    let through = f16_t(clamp(f32(lc) / lAmb, 0.0, 1.0));
    var o = max(cRgb + Cop * (mul - v3h(1.0)) * through, v3h(0.0));
    let lo = f32(dot(o, UB_LUM_H));
    let cap = max(f32(lc), 1.05);
    if (lo > cap) { o *= f16_t(cap / lo); }
    let dbg = uGi.uK.w;
    if (dbg > 0.5) {
      if (dbg < 2.5) { return vec4<f32>(vec3<f32>(cRgb * gi.rgb * (gate * scale)) * 4.0, C.a); }
      return vec4<f32>(vec3<f32>(f32(gi.a)), C.a);
    }
    cRgb = o;
  }
${airBlock}${shaftBlock}${reflBlock}
  var outRgb = vec3<f32>(cRgb);
${hazeDbgBlock}  return vec4<f32>(outRgb, C.a);
}
`;
}
