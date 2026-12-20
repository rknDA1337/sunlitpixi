import { screenSpaceFuncsBit, type ShaderBit } from '@pixi/3d';
import { MF_GUST_WGSL } from '../../../fx/gpuSim/meadowFieldWgsl';
import { SUN_DIR } from '../../../look/palette';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { MS_COMMON } from './mist10Bit';

/**
 * sim-10 (gust-driven airborne mist, DEFAULT ON; `?gpuSimMistGust=0` or `?slice=0` = off):
 * lets airborne mist ride the meadow's travelling gust (`mfGust` in `meadowGust.ts`) at each particle's world xz over a light cliff-gust floor; step air, render stretch, and render shade respond accordingly. Births keep `msCliffGust` on the sheet. With `?gpuSimMistGust=0`, compute WGSL and render bit match pre-gust shaders.
 */
export const MIST_GUST = SLICE.on && typeof location !== 'undefined' && new URLSearchParams(location.search).get('gpuSimMistGust') !== '0';
const SM_GUST_AT_WGSL = MIST_GUST
  ? /* wgsl */ `
const SM_MF_GUST_GAIN: f32 = 1.75;
// (Neon r4 BOLDER, r4b) the airborne gust at world xz and time ts: the meadow's travelling front, cells and puffs shaped
// for a crisp lull-to-squall contrast, over a 0.35x cliff-gust floor (lulls relax without stalling the lip wisps)
fn smGustAt(wxz: vec2<f32>, ts: f32) -> f32 {
  let mf = mfGust(wxz, ts);
  return max(msCliffGust(ts, P.misc.x) * 0.35, smoothstep(0.06, 0.88, mf) * SM_MF_GUST_GAIN);
}
`
  : '';
const NL = String.fromCharCode(10);
const SM_STEP_GUST = MIST_GUST ? 'smGustAt(P.hit.xz + pa.xz, ts)' : 'smGust(ts)';
/**
 * (Neon r4 BOLDER, r4b, r4c; gust flag only) the smStep air: strong gusts partly break through the cliff lee pocket
 * (leeH) once the mist is exposed, the curls bend over just below the lip rock (capHigh 8.6..11.4 m), a slow cross-wind
 * veer, and aloft particles snap into an arriving front a little faster (rate). Replaces the default block in
 * MIST_SIM_WGSL text for text.
 */
const SM_STEP_AIR_GUST = /* wgsl */ `    let aloft = smoothstep(4.2, 9.2, p.y);
    let nearCliff = (1.0 - smoothstep(1.4, 6.2, length(p.xz))) * (1.0 - aloft * 0.88);
    let gSurge = smoothstep(0.45, 1.55, g);
    // (r4c) keep the cauldron core sheltered while letting gusts fan mid/outer plumes into broad sunlit streamers
    let expose = max(smoothstep(2.8, 6.8, p.y), smoothstep(2.0, 4.8, length(p.xz)));
    let leeH = nearCliff * (1.0 - 0.42 * gSurge * expose);
    let horizBase = 1.05 + 4.75 * g;
    let capHigh = 1.0 - smoothstep(8.6, 11.4, p.y);
    if (c == 3u) {
      // droplets: gravity and drag toward the air
      let air = wind3 * (horizBase * mix(1.0, 0.36, leeH)) + vec3<f32>(0.0, 0.8 * msUpdraftAt(ts, seedF, P.misc.x) * nearCliff, 0.0);
      v += (vec3<f32>(0.0, -9.8, 0.0) + (air - v) * 0.7) * SM_DT;
    } else {
      let u = msUpdraftAt(ts, seedF, P.misc.x);
      var horizScale = select(mix(1.0, 0.36, leeH), mix(1.0, 0.06, leeH), c == 2u);
      var lift = (0.55 * (1.65 + 3.55 * u) + 0.85 * gSurge) * mix(0.35, 1.15, nearCliff);
      if (c == 2u) {
        // updraft curls: gentle gust lift (+0.85 g, ~+1.49 m/s peak vs +1.15 default) capped just below the lip rock (r4c)
        lift = (1.75 + 1.65 * u + 0.85 * g) * mix(0.30, 1.0, nearCliff);
      } else if (c == 0u) {
        // crest over-roll: no lift, outward wind capped (peels down and forward off the lip into class 1)
        lift = 0.0;
        horizScale = min(horizScale, 0.18);
      }
      let ang = ts * 1.25 + p.y * 0.32 + seedF * 6.28318;
      let eddy = vec3<f32>(cos(ang), 0.45 * sin(ang * 1.35), sin(ang)) * (0.42 + select(0.90, 0.50, c == 0u) * g) * mix(0.65, 1.0, aloft);
      let curl = select(smCurl(p, ts) * 0.35, smCurl(p * 1.4, ts) * 1.65, c == 2u) * (1.0 + 0.30 * gSurge);
      let veer = select(1.0, 0.0, c == 0u) * sin((P.hit.x + p.x) * 0.045 - ts * 0.55 + (P.hit.z + p.z) * 0.03) * 1.6 * gSurge * (0.4 + 0.6 * aloft);
      let goal = wind3 * (horizBase * horizScale)
        + side3 * (sin(ts * 1.15 + seedF * 6.28318) * 0.7 * nearCliff + veer)
        + vec3<f32>(0.0, -0.25 * (1.0 - nearCliff * 0.75) + lift * capHigh, 0.0)
        + eddy + curl;
      // keep lee-climb tracking unboosted so birth-velocity spread feathers each ribbon softly instead of collapsing to a rod
      let rate = select(select(1.55, 1.35, c == 1u), 2.2, c == 0u) * (1.0 + 0.20 * gSurge * aloft);
      v = mix(v, goal, clamp(SM_DT * rate, 0.0, 1.0));
    }`;
/** (Neon r4 BOLDER, r4b, r4c; gust flag only) render stretch: saturates at 9.0 m/s (was 6), long class 1-2 streamers, full cauldron quads. */
const SM_STRETCH_GUST = /* wgsl */ `        var stA = vec2<f32>(1.8, 3.6);
        if (c > 2.5) {
          stA = vec2<f32>(1.0, 1.8);
        } else if (c > 1.5) {
          stA = vec2<f32>(2.0, 5.0);
        } else if (c > 0.5) {
          stA = vec2<f32>(2.1, 5.2);
        }
        let str = mix(stA.x, stA.y, smoothstep(1.0, 9.0, max(length(sp), length(d1.xyz) * 0.72)));`;
/**
 * (Neon r4 BOLDER, r4c; gust flag only) render shade: fast (gust) mist keeps a little more optical depth (+20 %) and
 * catches the sun (tone lift + rim); aloft and gust-sheared mist gets a lit tone floor (no dark tube underside);
 * msSoftCap and the crown-key floor below still apply.
 */
const SM_SHADE_GUST = /* wgsl */ `      // aloft and gust-sheared mist is translucent sunlit spray, not a dark-bellied cloud tube
      let airLit = max(gustF, smoothstep(4.5, 9.0, wp.y - material.smHit.y));
      a = disc * env * aMax * keep * (1.0 + 0.20 * gustF);
      let e = normalize(input.vNormal.xy + vec2<f32>(1e-5, 0.0));
      let msRight = normalize(cross(vec3<f32>(0.0, 1.0, 0.0), V) + vec3<f32>(1e-4, 0.0, 0.0));
      let msUp = cross(V, msRight);
      let qc = e * q.x + vec2<f32>(-e.y, e.x) * q.y;
      let nLoc = normalize(vec3<f32>(qc.x, qc.y, sqrt(max(1.0 - dot(q, q), 0.08))));
      let nW = normalize(msRight * nLoc.x + msUp * nLoc.y + V * nLoc.z);
      let Ls = normalize(vec3<f32>(sun.x * 0.9, max(sun.y, 0.3) + 0.16, sun.z * 0.9) + V * 0.14);
      let lam = dot(nW, Ls) * 0.5 + 0.5;
      var tone = smoothstep(0.22, 0.78, lam);
      if (c < 1.5) {
        tone = max(tone, 0.55);
      }
      tone = max(tone, mix(0.0, 0.62, airLit));
      tone = mix(tone, max(tone, 0.78), 0.45 * gustF);
      col = mix(material.smShade.rgb, material.smLit.rgb, tone);
      col += material.smRim.rgb * material.smRim.w * (0.28 + 0.72 * pow(back, 2.0) + 0.55 * gustF) * smoothstep(0.25, 0.85, lam + 0.15 * airLit);`;

/**
 * water-10 step 4b (Neon r6 section 2.1, WP-2D.2): the compute fine mist of the fall foot, 6,144 particles in four
 * classes on top of step 4's volume quads (mist10.ts). Two parts:
 * - `MIST_SIM_WGSL`: the compute module (my own pipeline, mistSim10.ts). State ping-pongs through rgba32float textures;
 *   every tick also writes two rgba16float display textures that the render bit reads.
 * - `mistSim10Bit`: the render side, one Material3D draw in BLENDED_REFRACTION (soft depth fade against the cliff and
 *   the cloud sea) that reads the display textures in its vertex stage.
 *
 * Path independence (the captures seek AND step): the sim runs on a fixed 1/60 s tick grid of the look clock. Every
 * particle's life cycle is a closed-form function of (id, tick): it is born only on its birth tick (birth state from
 * hashes of (id, cycle) and the gust at that tick) and integrated tick by tick after that. A reset leaves every particle
 * dead; after more ticks than the longest cycle (MIST_SIM.warmTicks) the state equals the state of an uninterrupted run,
 * so a seek and a step to the same tick give the same frame.
 */

/** Grid, classes (id ranges), and the warm-up length in ticks (longer than the longest cycle). */
export const MIST_SIM = {
  w: 128,
  h: 48,
  n: 128 * 48,
  /** Class id ranges: 0 crest over-roll, 1 sheet shear filaments, 2 plunge updraft curls, 3 sunlit droplets (Neon r8). */
  k0: [0, 1024, 2816, 5504, 6144],
  /** Life (s) per class. */
  life: [
    [0.7, 1.3],
    [1.0, 1.9],
    [2.2, 3.8],
    [0.45, 0.9],
  ],
  /** Longest cycle: round(3.8 * 60 * 1.15) + 1 = 263 ticks; + margin. */
  warmTicks: 280,
} as const;

const f = (v: number): string => v.toFixed(4);
const SUN = `vec3<f32>(${f(SUN_DIR[0])}, ${f(SUN_DIR[1])}, ${f(SUN_DIR[2])})`;
const L = MIST_SIM.life;

/** Shared by the compute module and the render bit: integer hash, class of an id, the sea top. */
const SM_SHARED = /* wgsl */ `
fn smPcg(v: u32) -> u32 {
  let s = v * 747796405u + 2891336453u;
  let w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
  return (w >> 22u) ^ w;
}
// uniform [0, 1) from (id, cycle, stream)
fn smU(id: u32, cyc: u32, k: u32) -> f32 {
  return f32(smPcg(smPcg(id * 16u + k) ^ (cyc * 2654435761u + 0x9E3779B9u)) >> 8u) / 16777216.0;
}
fn smClass(id: u32) -> u32 {
  if (id < ${MIST_SIM.k0[1]}u) { return 0u; }
  if (id < ${MIST_SIM.k0[2]}u) { return 1u; }
  if (id < ${MIST_SIM.k0[3]}u) { return 2u; }
  return 3u;
}
`;

/**
 * Compute module. Bindings: 0 params (static), 1 step (dynamic offset, one 256-byte slot per tick), 2/3 state in
 * (posAge, velCycle; rgba32float, textureLoad), 4/5 state out (storage), 6/7 display out (rgba16float storage):
 * disp0 = (position relative to the hit, age / life or -1 dead), disp1 = (velocity, class + seed * 0.98).
 * Positions are relative to the hit point (params.hit.xyz), so the half-float display keeps ~1 cm precision.
 */
export const MIST_SIM_WGSL = /* wgsl */ `
${MS_COMMON}
${MIST_GUST ? MF_GUST_WGSL + NL : ''}${SM_SHARED}
struct SimParams {
  hit: vec4<f32>,   // hit xyz (world), dHit (m)
  dir: vec4<f32>,   // jet dir x, z; wind dir x, z
  fall: vec4<f32>,  // lip centre xyz (world), sheet half width (m)
  sea: vec4<f32>,   // sea top along the wind from the hit: y0, a, b, floor (world y)
  misc: vec4<f32>,  // lip centre along the wind (gust coordinate), jet speed, debug, -
}
struct SimStep {
  tick: i32,
  ts: f32,
  droplets: f32,
  pad: f32,
}
@group(0) @binding(0) var<uniform> P: SimParams;
@group(0) @binding(1) var<uniform> S: SimStep;
@group(0) @binding(2) var posIn: texture_2d<f32>;
@group(0) @binding(3) var velIn: texture_2d<f32>;
@group(0) @binding(4) var posOut: texture_storage_2d<rgba32float, write>;
@group(0) @binding(5) var velOut: texture_storage_2d<rgba32float, write>;
@group(0) @binding(6) var disp0: texture_storage_2d<rgba16float, write>;
@group(0) @binding(7) var disp1: texture_storage_2d<rgba16float, write>;

const SM_DT: f32 = 1.0 / 60.0;

fn smLifeRange(c: u32) -> vec2<f32> {
  if (c == 0u) { return vec2<f32>(${f(L[0][0])}, ${f(L[0][1])}); }
  if (c == 1u) { return vec2<f32>(${f(L[1][0])}, ${f(L[1][1])}); }
  if (c == 2u) { return vec2<f32>(${f(L[2][0])}, ${f(L[2][1])}); }
  return vec2<f32>(${f(L[3][0])}, ${f(L[3][1])});
}
// the gust at time ts: one helper, so sim-10's meadow field (max with field.z) is a one-line change
fn smGust(ts: f32) -> f32 {
  return msCliffGust(ts, P.misc.x);
}
${SM_GUST_AT_WGSL}// curl stream nozzle of a class-2 id (8 ribbons): 5 on the downwind flank, 3 on the shaded cliff flank
fn smStream(id: u32) -> u32 {
  return id % 8u;
}
// sea top (local y, relative to the hit) along the wind from the hit
fn smSeaLocal(lp: vec3<f32>) -> f32 {
  let s = max(dot(lp.xz, P.dir.zw), 0.0);
  return max(P.sea.w, P.sea.x - P.sea.y * s - P.sea.z * s * s) - P.hit.y;
}
// divergence-free curl of a slowly drifting sine potential (|curl| <= ~2)
fn smCurl(p: vec3<f32>, t: f32) -> vec3<f32> {
  let q = p * 0.35 + vec3<f32>(t * 0.21, t * 0.17, -t * 0.19);
  let dAzdy = sin(q.x + 0.7) * (-sin(q.y * 1.2) * 1.2);
  let dAydz = cos(q.z + 2.1) * cos(q.x * 0.9);
  let dAxdz = sin(q.y + 1.3) * (-sin(q.z * 1.1) * 1.1);
  let dAzdx = cos(q.x + 0.7) * cos(q.y * 1.2);
  let dAydx = sin(q.z + 2.1) * (-sin(q.x * 0.9) * 0.9);
  let dAxdy = cos(q.y + 1.3) * cos(q.z * 1.1);
  return vec3<f32>(dAzdy - dAydz, dAxdz - dAzdx, dAydx - dAxdy);
}

struct SmBirth {
  p: vec3<f32>,
  v: vec3<f32>,
}
// the birth state of (id, cycle) at time ts, local to the hit
fn smBirthOf(id: u32, c: u32, cyc: u32, ts: f32) -> SmBirth {
  let dir3 = vec3<f32>(P.dir.x, 0.0, P.dir.y);
  let side3 = vec3<f32>(-P.dir.y, 0.0, P.dir.x);
  let wind3 = vec3<f32>(P.dir.z, 0.0, P.dir.w);
  let g = smGust(ts);
  let r1 = smU(id, cyc, 1u);
  let r2 = smU(id, cyc, 2u);
  let r3 = smU(id, cyc, 3u);
  let r4 = smU(id, cyc, 4u);
  let r5 = smU(id, cyc, 5u);
  let lipL = P.fall.xyz - P.hit.xyz;
  let bowFoot = wind3 * (0.18 + 0.52 * g);
  var b: SmBirth;
  if (c < 2u) {
    // on the live bowed sheet at drop d0 (= the sheet-peel veils of step 4)
    let d0 = select(mix(1.5, 8.8, r1), mix(0.25, 1.4, r1), c == 0u);
    let fDrop = d0 / max(P.hit.w, 1.0);
    let out0 = P.misc.y * sqrt(2.0 * d0 / 9.81);
    let hw = P.fall.w * (1.0 + 0.035 * d0);
    let vDown = sqrt(2.0 * 9.81 * d0);
    var sOff = (r2 * 2.0 - 1.0) * hw * select(1.02, 0.90, c == 0u);
    var sgn = select(-1.0, 1.0, r2 >= 0.5);
    if (c == 1u && r3 >= 0.10) {
      // 90 % peel off the outer flanks (the sheet face stays clean water, Neon r9)
      sOff = sgn * hw * mix(0.85, 1.08, r5);
    }
    b.p = lipL + dir3 * (out0 + 0.1) + vec3<f32>(0.0, -d0, 0.0) + wind3 * fDrop * fDrop * (0.18 + 0.52 * g) + side3 * sOff;
    if (c == 0u) {
      // crest over-roll: launched down and out along the curved roll (never rises onto the rock)
      b.v = dir3 * (P.misc.y * 0.65) + vec3<f32>(0.0, -0.45 * vDown, 0.0) + wind3 * (0.18 + 0.50 * g) * r4;
    } else {
      // shear filaments: 35 % of the jet's fall plus an outward burst
      b.v = dir3 * P.misc.y * mix(0.6, 1.0, r4) + vec3<f32>(0.0, -0.35 * vDown, 0.0) + side3 * sgn * mix(0.4, 1.6, r5);
    }
  } else if (c == 2u) {
    // 8 stream nozzles beside the live bowed cauldron (5 downwind flank, 3 shaded cliff flank), jitter +-0.14 m: the
    // particles of one nozzle share its streamline, so they draw a coherent rising ribbon
    let st = smStream(id);
    let sgnW = select(-1.0, 1.0, dot(side3, wind3) >= 0.0);
    var sideOff = mix(0.8, 3.0, f32(st) / 4.0);
    if (st >= 5u) {
      sideOff = -mix(1.0, 2.6, f32(st - 5u) / 2.0);
    }
    let alongOff = mix(-0.2, 0.8, smU(st, 0u, 9u));
    var p = bowFoot + dir3 * (alongOff + (r1 * 2.0 - 1.0) * 0.14) + side3 * (sideOff * sgnW + (r2 * 2.0 - 1.0) * 0.14);
    p.y = smSeaLocal(p) + mix(0.2, 0.9, r3);
    b.p = p;
    b.v = side3 * (sideOff * sgnW * 0.12) + vec3<f32>(0.0, mix(1.8, 3.5, r4), 0.0);
  } else {
    // ballistic droplets flung from the plunge
    var p = bowFoot + dir3 * mix(-0.3, 1.2, r1) + side3 * mix(-1.8, 1.8, r2);
    p.y = smSeaLocal(p) + 0.3;
    let outD = normalize((p - bowFoot).xz + P.dir.xy * 0.4 + vec2<f32>(1e-4, 0.0));
    b.p = p;
    b.v = vec3<f32>(outD.x, 0.0, outD.y) * mix(0.4, 1.3, r3) + vec3<f32>(0.0, mix(1.8, 3.4, r4), 0.0);
  }
  return b;
}

@compute @workgroup_size(64)
fn smReset(@builtin(global_invocation_id) gid: vec3<u32>) {
  let id = gid.x;
  if (id >= ${MIST_SIM.n}u) { return; }
  let xy = vec2<i32>(i32(id % ${MIST_SIM.w}u), i32(id / ${MIST_SIM.w}u));
  textureStore(posOut, xy, vec4<f32>(0.0, 0.0, 0.0, -1.0));
  textureStore(velOut, xy, vec4<f32>(0.0, 0.0, 0.0, -1.0));
  textureStore(disp0, xy, vec4<f32>(0.0, 0.0, 0.0, -1.0));
  textureStore(disp1, xy, vec4<f32>(0.0));
}

@compute @workgroup_size(64)
fn smStep(@builtin(global_invocation_id) gid: vec3<u32>) {
  let id = gid.x;
  if (id >= ${MIST_SIM.n}u) { return; }
  let xy = vec2<i32>(i32(id % ${MIST_SIM.w}u), i32(id / ${MIST_SIM.w}u));
  let c = smClass(id);

  // debug (water10MistSimDbg=1): a fixed 32 x 12 m grid by id, coloured by class (proves the display read path)
  if (P.misc.z > 0.5) {
    let side3 = vec3<f32>(-P.dir.y, 0.0, P.dir.x);
    let gp = side3 * ((f32(id % ${MIST_SIM.w}u) - 64.0) * 0.25) + vec3<f32>(0.0, 2.0 + f32(id / ${MIST_SIM.w}u) * 0.25, 0.0);
    textureStore(posOut, xy, vec4<f32>(gp, 0.5));
    textureStore(velOut, xy, vec4<f32>(0.0));
    textureStore(disp0, xy, vec4<f32>(gp, 0.5));
    textureStore(disp1, xy, vec4<f32>(0.0, 0.0, 0.0, f32(c) + 0.5));
    return;
  }

  // the closed-form life cycle in whole ticks
  let lr = smLifeRange(c);
  let lifeT = max(i32(round(mix(lr.x, lr.y, smU(id, 0u, 0u)) * 60.0)), 2);
  let periodT = i32(round(f32(lifeT) * 1.15)) + 1;
  let offT = i32(floor(smU(id, 0u, 6u) * f32(periodT)));
  let k = S.tick + offT + 600000;
  let cyc = k / periodT;
  let ageT = k - cyc * periodT;

  var pa = textureLoad(posIn, xy, 0);
  var vc = textureLoad(velIn, xy, 0);
  var alive = false;
  if (ageT == 0) {
    let b = smBirthOf(id, c, u32(cyc), S.ts);
    pa = vec4<f32>(b.p, 0.0);
    vc = vec4<f32>(b.v, f32(cyc));
    alive = true;
  } else if (pa.w >= 0.0 && i32(round(vc.w)) == cyc && ageT < lifeT) {
    alive = true;
    let ts = S.ts;
    let g = ${SM_STEP_GUST};
    // class 2 shares one seed per stream nozzle (Neon r8 fix 1)
    let seedF = select(f32(id % 997u) * 0.731, f32(smStream(id)) * 0.55, c == 2u);
    let wind3 = vec3<f32>(P.dir.z, 0.0, P.dir.w);
    let side3 = vec3<f32>(-P.dir.y, 0.0, P.dir.x);
    var p = pa.xyz;
    var v = vc.xyz;
    // the step-4 lee pocket: beside the cliff the outward wind stalls and the thermal lifts; above the rim the free
    // stream hooks everything downwind
${/* sim-10: gust flag -> SM_STEP_AIR_GUST (Neon r4); default text unchanged */ MIST_GUST ? SM_STEP_AIR_GUST : `    let aloft = smoothstep(4.2, 9.2, p.y);
    let nearCliff = (1.0 - smoothstep(1.4, 6.2, length(p.xz))) * (1.0 - aloft * 0.88);
    let horizBase = 1.35 + 4.4 * g;
    let capHigh = 1.0 - smoothstep(9.2, 12.2, p.y);
    if (c == 3u) {
      // droplets: gravity and drag toward the air
      let air = wind3 * (horizBase * mix(1.0, 0.36, nearCliff)) + vec3<f32>(0.0, 0.8 * msUpdraftAt(ts, seedF, P.misc.x) * nearCliff, 0.0);
      v += (vec3<f32>(0.0, -9.8, 0.0) + (air - v) * 0.7) * SM_DT;
    } else {
      let u = msUpdraftAt(ts, seedF, P.misc.x);
      var horizScale = select(mix(1.0, 0.36, nearCliff), mix(1.0, 0.06, nearCliff), c == 2u);
      var lift = 0.55 * (1.65 + 3.55 * u) * mix(0.35, 1.15, nearCliff);
      if (c == 2u) {
        // updraft curls: 1.8..3.5 m/s, up to ~4.5 on the gust crests
        lift = (1.8 + 1.7 * u + 1.0 * g) * mix(0.3, 1.0, nearCliff);
      } else if (c == 0u) {
        // crest over-roll: no lift, outward wind capped (peels down and forward off the lip into class 1)
        lift = 0.0;
        horizScale = min(horizScale, 0.16);
      }
      let ang = ts * 1.25 + p.y * 0.32 + seedF * 6.28318;
      let eddy = vec3<f32>(cos(ang), 0.45 * sin(ang * 1.35), sin(ang)) * (0.45 + 0.75 * g) * mix(0.65, 1.0, aloft);
      let curl = select(smCurl(p, ts) * 0.35, smCurl(p * 1.4, ts) * 1.65, c == 2u);
      let goal = wind3 * (horizBase * horizScale)
        + side3 * (sin(ts * 1.15 + seedF * 6.28318) * 0.7 * nearCliff)
        + vec3<f32>(0.0, -0.25 * (1.0 - nearCliff * 0.75) + lift * capHigh, 0.0)
        + eddy + curl;
      let rate = select(select(1.55, 1.35, c == 1u), 2.2, c == 0u);
      v = mix(v, goal, clamp(SM_DT * rate, 0.0, 1.0));
    }`}
    p += v * SM_DT;
    if (p.y < smSeaLocal(p) - 0.6) {
      alive = false;
    }
    pa = vec4<f32>(p, f32(ageT) * SM_DT);
    vc = vec4<f32>(v, vc.w);
  }
  if (!alive) {
    pa.w = -1.0;
  }
  textureStore(posOut, xy, pa);
  textureStore(velOut, xy, vc);
  let gate = select(1.0, S.droplets, c == 3u);
  let aN = select(-1.0, f32(ageT) / f32(lifeT), alive && gate > 0.5);
  textureStore(disp0, xy, vec4<f32>(pa.xyz, aN));
  // class + 0.01 + seed * 0.98: a never-written (zero) texel reads as dead
  textureStore(disp1, xy, vec4<f32>(vc.xyz, f32(c) + 0.01 + smU(id, u32(max(cyc, 0)), 7u) * 0.98));
}
`;

/**
 * The render side: 6,144 camera-facing quads (uv.x = id + corner x * 0.5, uv.y = corner y); the vertex stage places
 * each from the display textures (texel centre, nearest; `sampleXDirect` is legal there) and extrapolates by the
 * fraction of a tick (smTime.y). Uniforms: smTime (look time, seconds past the last tick, class filter or -1, summer01), smHit (hit xyz,
 * debug), smDir (jet dir x, z, wind dir x, z), smSea (y0, a, b, floor), smLit / smShade (rgb, -), smRim (rgb, amount),
 * smUnder (rgb, amount).
 */
export const mistSim10Bit: ShaderBit = {
  name: 'mistSim10',
  requires: [screenSpaceFuncsBit],
  interStage: { vMist0: 'vec4<f32>', vMist1: 'vec4<f32>' },
  textures: ['msPos', 'msVel'],
  bindings: {
    material: {
      smTime: 'vec4<f32>',
      smHit: 'vec4<f32>',
      smDir: 'vec4<f32>',
      smSea: 'vec4<f32>',
      smLit: 'vec4<f32>',
      smShade: 'vec4<f32>',
      smRim: 'vec4<f32>',
      smUnder: 'vec4<f32>',
    },
  },
  gpu: {
    header:
      MS_COMMON +
      SM_SHARED +
      /* wgsl */ `
fn smLinDepth(rawD: f32) -> f32 {
  let p = camera.uProjectionMatrix;
  return p[3].z / min(rawD + p[2].z, -1e-6);
}
fn smTexel(id: f32) -> vec2<f32> {
  let iu = u32(max(id, 0.0));
  return vec2<f32>((f32(iu % ${MIST_SIM.w}u) + 0.5) / ${f(MIST_SIM.w)}, (f32(iu / ${MIST_SIM.w}u) + 0.5) / ${f(MIST_SIM.h)});
}
// radius (m) of a particle of class c, seed s, age aN at distance dist; .y = the radius before the pixel floor
fn smRadius(c: f32, s: f32, aN: f32, dist: f32) -> vec2<f32> {
  // mist classes: ~2.4-2.8 px floors at 720p (silky veils, no grain); droplets keep their crisp ~1 px floor
  var r = mix(0.12, 0.22, s) * (0.75 + 0.55 * aN);
  var fl = 0.0024;
  if (c > 2.5) {
    r = 0.022 + pow(s, 2.4) * 0.038;
    fl = 0.00085;
  } else if (c > 1.5) {
    r = mix(0.17, 0.35, s) * (0.65 + 0.75 * aN);
    fl = 0.0028;
  } else if (c > 0.5) {
    r = mix(0.18, 0.38, s) * (0.7 + 0.6 * aN);
    fl = 0.0026;
  }
  return vec2<f32>(max(r, dist * fl), r);
}
`,
    vertex: {
      beforeTransform: /* wgsl */ `{
        let smId = floor(uv.x);
        let smT = smTexel(smId);
        let d0 = sampleMsPosDirect(smT);
        let d1 = sampleMsVelDirect(smT);
        let alive = step(0.0, d0.w) * step(0.005, d1.w);
        let c = floor(d1.w);
        let s = fract(d1.w);
        let p = material.smHit.xyz + d0.xyz + d1.xyz * material.smTime.y;
        let toCam = camera.uCameraPosition - p;
        let dist = length(toCam);
        let V = toCam / max(dist, 1e-3);
        let right = normalize(cross(vec3<f32>(0.0, 1.0, 0.0), V) + vec3<f32>(1e-4, 0.0, 0.0));
        let up = cross(V, right);
        let rr = smRadius(c, s, clamp(d0.w, 0.0, 1.0), dist);
        let rad = rr.x * select(1.0, 2.2, material.smHit.w > 0.5);
        let keep = clamp((rr.y * rr.y) / max(rr.x * rr.x, 1e-8), 0.22, 1.0);
        let gustF = ${MIST_GUST ? 'smoothstep(5.0, 9.0, length(vec3<f32>(d1.x, max(d1.y, 0.0), d1.z)))' : '0.0'};
        // stretch along the screen-projected velocity
        let sp = vec2<f32>(dot(d1.xyz, right), dot(d1.xyz, up));
        let ex = (sp + vec2<f32>(1e-3, 0.0)) / max(length(sp + vec2<f32>(1e-3, 0.0)), 1e-4);
        let ey = vec2<f32>(-ex.y, ex.x);
${/* sim-10: gust flag -> SM_STRETCH_GUST (Neon r4); default text unchanged */ MIST_GUST ? SM_STRETCH_GUST : `        var stA = vec2<f32>(1.8, 3.4);
        if (c > 2.5) {
          stA = vec2<f32>(1.0, 1.6);
        } else if (c > 1.5) {
          stA = vec2<f32>(2.0, 4.0);
        } else if (c > 0.5) {
          stA = vec2<f32>(2.2, 4.2);
        }
        let str = mix(stA.x, stA.y, clamp(length(sp) / 6.0, 0.0, 1.0));`}
        let qx = fract(uv.x) * 4.0 - 1.0;
        let qy = uv.y * 2.0 - 1.0;
        let A = qx * rad * str * alive;
        let B = qy * rad * alive;
        position = vec4<f32>(p + right * (ex.x * A + ey.x * B) + up * (ex.y * A + ey.y * B), position.w);
        normal = vec3<f32>(ex.x, ex.y, 1.0);
        output.vMist0 = vec4<f32>(c, s, d0.w, keep);
        output.vMist1 = vec4<f32>(gustF, dist, 0.0, 0.0);
      }`,
    },
    fragment: {
      material: /* wgsl */ `
  var smCol = vec3<f32>(1.0);
  {
    let rawAge = input.vMist0.z;
    let q = vec2<f32>(fract(input.vUV.x) * 4.0 - 1.0, input.vUV.y * 2.0 - 1.0);
    let r2 = dot(q, q);
    if (rawAge < 0.0 || r2 > 1.0) {
      discard;
    }
    let wp = input.vPosition;
    let c = input.vMist0.x;
    let s = input.vMist0.y;
    let keep = input.vMist0.w;
    let gustF = input.vMist1.x;
    let dist = input.vMist1.y;
    let aN = clamp(rawAge, 0.0, 1.0);
    let V = normalize(camera.uCameraPosition - wp);
    let sun = ${SUN};
    let r = sqrt(r2);
    var a: f32;
    var col: vec3<f32>;
    let back = clamp(dot(-V, sun), 0.0, 1.0);
    if (c > 2.5) {
      // sunlit droplet: a crisp glint, brightest against the sun
      a = (1.0 - smoothstep(0.35, 1.0, r)) * (1.0 - smoothstep(0.75, 1.0, aN)) * mix(0.30, 0.58, pow(s, 2.0));
      col = mix(material.smLit.rgb, material.smRim.rgb, 0.5) * (1.05 + 0.25 * pow(back, 4.0));
    } else {
      // fine mist: a soft disc, its light from the cloud-sea recipe, forward scatter toward the sun
      let env = smoothstep(0.0, 0.08, aN) * (1.0 - smoothstep(0.55, 1.0, aN));
      let disc = exp(-r * r * 3.0) * (1.0 - smoothstep(0.85, 1.0, r));
      var aMax = mix(0.05, 0.10, s);
      if (c > 1.5) {
        aMax = mix(0.14, 0.26, s);
      } else if (c > 0.5) {
        aMax = mix(0.07, 0.13, s);
      }
      // below the pixel floor the quad grows; keep its energy
${/* sim-10: gust flag -> SM_SHADE_GUST (Neon r4); default text unchanged */ MIST_GUST ? SM_SHADE_GUST : `      a = disc * env * aMax * keep;
      let e = normalize(input.vNormal.xy + vec2<f32>(1e-5, 0.0));
      let msRight = normalize(cross(vec3<f32>(0.0, 1.0, 0.0), V) + vec3<f32>(1e-4, 0.0, 0.0));
      let msUp = cross(V, msRight);
      let qc = e * q.x + vec2<f32>(-e.y, e.x) * q.y;
      let nLoc = normalize(vec3<f32>(qc.x, qc.y, sqrt(max(1.0 - dot(q, q), 0.08))));
      let nW = normalize(msRight * nLoc.x + msUp * nLoc.y + V * nLoc.z);
      let Ls = normalize(vec3<f32>(sun.x * 0.9, max(sun.y, 0.3) + 0.16, sun.z * 0.9) + V * 0.14);
      let lam = dot(nW, Ls) * 0.5 + 0.5;
      var tone = smoothstep(0.22, 0.78, lam);
      if (c < 1.5) {
        tone = max(tone, 0.55);
      }
      col = mix(material.smShade.rgb, material.smLit.rgb, tone);
      col += material.smRim.rgb * material.smRim.w * (0.28 + 0.72 * pow(back, 2.0)) * smoothstep(0.30, 0.85, lam);`}
    }
    // aqua bounce from the cauldron on the low mist
    col = mix(col, material.smUnder.rgb, material.smUnder.w * (1.0 - smoothstep(material.smHit.y, material.smHit.y + 2.5, wp.y)));
    col = msSoftCap(col, 1.0, 1.35);
    col.r = max(col.r, max(0.03, col.g * 0.06)); // crown-key floor (lead guard: red >= 0.03)
    // the analytic cloud-sea feather and the lens guard (nothing within 0.85 m, full from 1.2 m)
    let sAlong = max(dot(wp.xz - material.smHit.xz, material.smDir.zw), 0.0);
    let seaY = max(material.smSea.w, material.smSea.x - material.smSea.y * sAlong - material.smSea.z * sAlong * sAlong);
    a *= smoothstep(-0.3, 0.6, wp.y - seaY) * smoothstep(0.85, 1.2, dist);
    // the soft depth fade against the opaque picture (cliff rock, cloud-sea billows): 0.6 m
    let suv = screenUVFromWorld(wp);
    let dims = vec2<f32>(textureDimensions(uOpaqueDepthTexture));
    let dc = clamp(vec2<i32>(suv * dims), vec2<i32>(0), vec2<i32>(dims) - vec2<i32>(1));
    let sceneZ = smLinDepth(textureLoad(uOpaqueDepthTexture, dc, 0));
    let fragZ = -(camera.uViewMatrix * vec4<f32>(wp, 1.0)).z;
    a *= smoothstep(0.0, 0.6, max(sceneZ - fragZ, 0.0));
    if (material.inkMask.x > 0.0 || material.inkMask.y < 1.19) {
      a *= 1.0 - inkMaskAt(wp);
    }
    if (material.smTime.z > -0.5 && abs(c - material.smTime.z) > 0.5) {
      a = 0.0;
    }
    if (material.smHit.w > 0.5) {
      // debug: the classes in flat colours (0 red, 1 green, 2 blue, 3 yellow)
      col = select(select(select(vec3<f32>(1.0, 1.0, 0.1), vec3<f32>(0.2, 0.35, 1.0), c < 2.5), vec3<f32>(0.1, 1.0, 0.2), c < 1.5), vec3<f32>(1.0, 0.15, 0.1), c < 0.5);
      a = (1.0 - step(0.9, r)) * 0.95;
    }
    if (a < 0.003) {
      discard;
    }
    smCol = col;
    albedo = vec3<f32>(1.0);
    alpha = clamp(a, 0.0, 1.0);
  }
`,
      lobePostLighting: /* wgsl */ `
  finalColor = smCol;
`,
    },
  },
};
