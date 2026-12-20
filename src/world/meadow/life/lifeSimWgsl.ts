import { MF_GUST_WGSL } from '../../../fx/gpuSim/meadowFieldWgsl';
import { LIFE_BUTTERFLIES, LIFE_DRAGONFLIES, LIFE_HERO_BUTTERFLIES, LIFE_REED_SLOT0 } from './lifeHabitats';
import { SIM2B } from './sim2bFlag';

/**
 * sim-10 (camera-wake insects, Neon r5 plan step 1): the compute module of the insect pass. No backtick may appear in
 * the WGSL text.
 *
 * - State: one read_write storage buffer, 64 B per agent (p: pos + mode, v: vel + excited, a: target + timer,
 *   b: flap phase, perch index, perch blend, heading yaw). Each invocation reads and writes only its own agent, so ticks
 *   chain in one buffer (no ping-pong).
 * - Display (render side, lifeRenderBit.ts): 3 write-only rgba16float 16 x 16 textures, written every tick:
 *   lfPos (pos - display origin, flap phase 0..1), lfVel (vel, species * 8 + style + 0.5; -1 dead),
 *   lfAux (perch blend, excited, size, heading yaw).
 * - Step slot (dynamic offset, 96 B): tick, ts, seed, flags; cam (pos, wake scale); vel (vel, speed);
 *   fwd (forward, hero weight); origin (display origin, -); focus (focus distance m, lane on 0 | 1, tan(fovY / 2),
 *   camera yaw rate rad/s (r6f)).
 * - Butterflies (Neon r5): truncated Levy segments, flower perches, wind drift 0.45 + 2.2 g, the camera bow wave (flush)
 *   and twin counter-rotating wake vortices (out and up along both edges), the 0.85 m lens shell and the 12 deg hero cone.
 * - r6 (Neon insects round 2): ambient butterflies cruise at ground + 1.05..2.95 m (floor 0.55 m; lower only for a
 *   landing) and perch less. Heroes (ids below LF_HERO_N) with the focus lane on (a known camera tick, low over the
 *   meadow): a hero off screen waits about 2 s, then enters from just outside the left or right frame edge at the
 *   depth-of-field focus distance (pair siblings often share the side) and flies across, held in the focus band; in the
 *   hero windows it settles in a framing lane on its side, outside the hero cone. Heights stay ground + 1.25..4.5 m.
 *   Every random draw hashes (agent, tick, seed): seed 0 in trailers and captures.
 */
export const LIFE_DISP = { w: 16, h: 16 } as const;
export const LIFE_STEP_BYTES = 96;
export const LIFE_AGENT_BYTES = 64;

/**
 * sim2-b step 2 (`?sim2b=1`): the dragonflies (species 1, ids LIFE_BUTTERFLIES ..). The text joins the shader only
 * with the flag (the default shader text stays byte for byte the shipped one). Each patrols its stretch of the stream:
 * a hover (a stiff spring on a point 0.2 .. 1.05 m over the water, a small wobble, a sway in the gusts), then a dart
 * (6 .. 8.5 m/s, a hard stop) to the next point; now and then a chase at a neighbour or a landing on its own cattail
 * tip (perch slot LF_REED0 + n, w = 1). A live camera nearer than 2.6 m scatters them. State: p.w mode (0 hover,
 * 1 dart, 2 perched), v.w excited, a target + timer, b.x wing phase, b.z bank roll (1 .. 2 = the perch blend),
 * b.w heading yaw. Every random draw hashes (agent, tick, seed).
 */
const DF_FNS = /* wgsl */ `
const LF_DF0: u32 = ${LIFE_BUTTERFLIES}u;
const LF_DFN: u32 = ${Math.max(LIFE_DRAGONFLIES, 1)}u;
const LF_REED0: u32 = ${LIFE_REED_SLOT0}u;
// a hover point on the stretch: along the stream heading (info.w) within the patrol radius, across within 0.9 m
fn lfDfPick(id: u32, tk: i32, home: vec4<f32>, info: vec4<f32>, salt: u32) -> vec3<f32> {
  let fw = vec2<f32>(sin(info.w), cos(info.w));
  let sd = vec2<f32>(fw.y, -fw.x);
  let xz = home.xz + fw * ((lfH(id, tk, salt) * 2.0 - 1.0) * home.w) + sd * ((lfH(id, tk, salt + 1u) * 2.0 - 1.0) * 0.9);
  let y = lfGround(xz) + 0.05 + mix(0.2, 1.05, pow(lfH(id, tk, salt + 2u), 1.4));
  return vec3<f32>(xz.x, y, xz.y);
}
fn lfDragonfly(id: u32, agIn: Agent, home: vec4<f32>, info: vec4<f32>) -> Agent {
  var ag = agIn;
  let tk = S.tick;
  let ts = S.ts;
  var p = ag.p.xyz;
  var v = ag.v.xyz;
  var mode = ag.p.w;
  var ex = ag.v.w;
  var tgt = ag.a.xyz;
  var timer = ag.a.w - LF_DT;
  var flap = ag.b.x;
  var roll = ag.b.z;
  var yaw = ag.b.w;
  let yawIn = yaw;
  let fq = fract(f32(id) * 0.61803);
  let reed = perches[LF_REED0 + min(id - LF_DF0, LF_DFN - 1u)];
  let hasReed = reed.w > 0.5;
  // a live camera nearer than 2.6 m scatters it: a dart away (level) and up
  let rel = p - S.cam.xyz;
  let rl = length(rel);
  if (S.cam.w > 0.0 && rl < 2.6 && ex < 0.4) {
    let awl = length(rel.xz);
    let aw = select(vec2<f32>(sin(info.w), cos(info.w)), rel.xz / max(awl, 1e-3), awl > 0.05);
    let txz = p.xz + aw * (2.4 + 1.8 * lfH(id, tk, 61u));
    tgt = vec3<f32>(txz.x, max(p.y, lfGround(txz) + 0.6) + 0.4 + 0.5 * lfH(id, tk, 62u), txz.y);
    mode = 1.0;
    ex = 1.0;
    timer = 1.4;
  }
  if (mode < 1.5 && roll > 0.95) {
    roll = 0.0;
  }
  let toT = tgt - p;
  let dT = length(toT);
  if (mode > 1.5) {
    // perched on its cattail tip: still, wings flat; off again when the timer runs out
    p = tgt;
    v = vec3<f32>(0.0);
    roll = min(2.0, max(roll, 1.0) + LF_DT * 4.0);
    if (timer <= 0.0) {
      mode = 1.0;
      tgt = lfDfPick(id, tk, home, info, 64u);
      timer = length(tgt - p) / 6.0 + 0.8;
      v = vec3<f32>(0.0, 0.6, 0.0);
      roll = 0.0;
    }
  } else if (mode > 0.5) {
    // dart: straight and fast, a hard stop at the end (the speed falls off inside about 1.3 m)
    let sp = mix(6.0, 8.5, fq) * (1.0 + 0.4 * ex);
    let want = toT / max(dT, 1e-3) * min(sp, dT * 6.0 + 0.2);
    v = mix(v, want, 1.0 - exp(-LF_DT * 10.0));
    let onReed = hasReed && length(tgt - reed.xyz) < 0.02;
    if (dT < select(0.09, 0.03, onReed) || timer <= 0.0) {
      if (onReed && dT < 0.25) {
        mode = 2.0;
        p = tgt;
        v = vec3<f32>(0.0);
        timer = 2.0 + 5.0 * lfH(id, tk, 65u);
        roll = 1.0;
      } else {
        mode = 0.0;
        timer = 0.5 + 2.4 * pow(lfH(id, tk, 66u), 1.5);
        if (dT > 0.3) {
          tgt = p;
        }
      }
    }
  } else {
    // hover: a stiff spring on the point, a small wobble, a sway in the gusts
    let g = mfGust(p.xz, ts);
    let wob = vec3<f32>(sin(ts * 3.1 + fq * 17.0), 0.6 * sin(ts * 4.7 + fq * 9.0), cos(ts * 2.6 + fq * 13.0)) * 0.06;
    let want = (toT + wob) * 5.0 + vec3<f32>(P.wind.x, 0.0, P.wind.y) * 0.3 * g;
    v = mix(v, want, 1.0 - exp(-LF_DT * 9.0));
    if (timer <= 0.0) {
      let u = lfH(id, tk, 69u);
      mode = 1.0;
      tgt = lfDfPick(id, tk, home, info, 64u);
      if (hasReed && ex < 0.2 && u < 0.24) {
        tgt = reed.xyz;
      } else if (u > 0.86 && LF_DFN > 1u) {
        // a short chase: a dart 0.35 m past a neighbour along the stream, when it is within 5 m
        let nb = LF_DF0 + (id - LF_DF0 + select(1u, LF_DFN - 1u, lfH(id, tk, 70u) < 0.5)) % LF_DFN;
        let q = agents[nb].p.xyz;
        let dq = q - p;
        let lq = length(dq);
        if (lq > 0.4 && lq < 5.0) {
          tgt = q + dq / lq * 0.35 + vec3<f32>(0.0, 0.15, 0.0);
          tgt.y = max(tgt.y, lfGround(tgt.xz) + 0.25);
          ex = max(ex, 0.45);
        }
      }
      timer = length(tgt - p) / 6.0 + 0.8;
    }
  }
  if (mode < 1.5) {
    // the lens shell (soft from 1.45 m), a speed cap and the flight floor (0.12 m over the ground / water)
    if (rl < 1.45) {
      v += rel / max(rl, 1e-3) * 28.0 * (1.0 - rl / 1.45) * LF_DT;
    }
    let sp2 = length(v);
    if (sp2 > 11.0) {
      v *= 11.0 / sp2;
    }
    p += v * LF_DT;
    let gy = lfGround(p.xz) + 0.12;
    if (p.y < gy) {
      p.y = gy;
      v.y = max(v.y, 0.0);
    }
    // the heading snaps round with the flight (kept in a hover), and the body banks into the turn
    let hv = vec2<f32>(v.x, v.z);
    if (dot(hv, hv) > 0.36) {
      let dy = atan2(hv.x, hv.y) - yaw;
      yaw += atan2(sin(dy), cos(dy)) * (1.0 - exp(-LF_DT * 16.0));
    }
    let dYaw = atan2(sin(yaw - yawIn), cos(yaw - yawIn)) / LF_DT;
    roll = mix(roll, clamp(-dYaw * 0.09, -0.8, 0.8), 1.0 - exp(-LF_DT * 8.0));
    flap += LF_DT * LF_TAU * mix(11.0, 14.0, ex);
  }
  // the hard 0.85 m shell
  let rel2 = p - S.cam.xyz;
  let r2 = length(rel2);
  if (r2 < 0.85) {
    let n = select(vec3<f32>(0.0, 1.0, 0.0), rel2 / max(r2, 1e-4), r2 > 1e-4);
    p = S.cam.xyz + n * 0.85;
    v -= n * min(dot(v, n), 0.0);
    if (mode > 1.5) {
      mode = 1.0;
      timer = 0.0;
      roll = 0.0;
    }
  }
  ex *= exp(-LF_DT / 1.2);
  ag.p = vec4<f32>(p, mode);
  ag.v = vec4<f32>(v, ex);
  ag.a = vec4<f32>(tgt, timer);
  ag.b = vec4<f32>(fract(flap / LF_TAU) * LF_TAU, -1.0, roll, fract(yaw / LF_TAU) * LF_TAU);
  return ag;
}

`;
// lfReset: a dragonfly starts hovering at a point of its stretch (replaces the butterfly start, perch pick included)
const DF_RESET = /* wgsl */ `// sim2-b: a dragonfly starts hovering over its stretch of the stream
  if (info.x > 0.5 && info.x < 1.5) {
    let q = lfDfPick(id, S.tick, home, info, 71u);
    ag.p = vec4<f32>(q, 0.0);
    ag.v = vec4<f32>(0.0);
    ag.a = vec4<f32>(q, 0.3 + 2.2 * lfH(id, S.tick, 74u));
    ag.b = vec4<f32>(lfH(id, S.tick, 75u) * LF_TAU, -1.0, 0.0, info.w + (lfH(id, S.tick, 76u) - 0.5) * 2.4);
  }
  `;
const DF_STEP = /* wgsl */ ` else if (info.x > 0.5 && info.x < 1.5) {
    ag = lfDragonfly(id, ag, homes[id * 2u], info);
  }`;

export const LIFE_SIM_WGSL = /* wgsl */ `
${MF_GUST_WGSL}
struct Params {
  wind: vec4<f32>,
};
struct Step {
  tick: i32,
  ts: f32,
  seed: u32,
  flags: u32,
  cam: vec4<f32>,
  vel: vec4<f32>,
  fwd: vec4<f32>,
  origin: vec4<f32>,
  focus: vec4<f32>,
};
struct Agent {
  p: vec4<f32>,
  v: vec4<f32>,
  a: vec4<f32>,
  b: vec4<f32>,
};
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<uniform> S: Step;
@group(0) @binding(2) var<storage, read> homes: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read> perches: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read_write> agents: array<Agent>;
@group(0) @binding(5) var lfPos: texture_storage_2d<rgba16float, write>;
@group(0) @binding(6) var lfVel: texture_storage_2d<rgba16float, write>;
@group(0) @binding(7) var lfAux: texture_storage_2d<rgba16float, write>;

const LF_DT: f32 = 1.0 / 60.0;
const LF_N: u32 = ${LIFE_DISP.w * LIFE_DISP.h}u;
const LF_W: u32 = ${LIFE_DISP.w}u;
const LF_TAU: f32 = 6.2831853;
const LF_HERO_N: u32 = ${LIFE_HERO_BUTTERFLIES}u;
const LF_ASPECT: f32 = 1.7778;
// r6b (Neon): the sword ruin keep-out centre (site 9.5, 4; ground about 1.9 m, blade about 2.4 .. 3.9 m)
const LF_SWORD: vec3<f32> = vec3<f32>(9.5, 3.1, 4.0);

// 0..1 hash of (agent, tick, salt) with the frame seed
fn lfH(id: u32, tick: i32, salt: u32) -> f32 {
  let h = mfPcg((id * 1664525u) ^ mfPcg(bitcast<u32>(tick) ^ (salt * 2246822519u) ^ (S.seed * 3266489917u)));
  return f32(h >> 8u) / 16777216.0;
}
// smoothstep that also takes falling edges (e0 > e1), as Heightfield's helper does
fn lfSs(e0: f32, e1: f32, x: f32) -> f32 {
  let t = clamp((x - e0) / (e1 - e0), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}
// the meadow ground: Heightfield.sampleMeadowHeight (rolling hills, plateau lift, path flatten, cliff drop)
fn lfPathX(z: f32) -> f32 {
  let t = clamp((34.0 - z) / 58.0, 0.0, 1.0);
  return sin(t * 3.14159265 * 2.1) * 4.2 * (1.0 - t * 0.45);
}
// r6b (Neon): 0 inside the meadow, > 0 toward the western / northern cliff edge (no hero lane over the cloud sea)
fn lfCliff(xz: vec2<f32>) -> f32 {
  return max(lfSs(-22.0, -32.0, xz.x), lfSs(-32.0, -42.0, xz.y));
}
fn lfGround(xz: vec2<f32>) -> f32 {
  let x = xz.x;
  let z = xz.y;
  let roll = sin(x * 0.065) * cos(z * 0.055) * 2.2 + sin(x * 0.14 + z * 0.11) * 0.65;
  let dP = length(vec2<f32>(x, z + 24.0));
  let plateau = (1.0 - lfSs(6.0, 26.0, dP)) * 4.2;
  var pathM = 0.0;
  if (z >= -26.0 && z <= 38.0) {
    pathM = 1.0 - lfSs(1.3, 3.1, abs(x - lfPathX(z)));
  }
  let plaza = 1.0 - lfSs(3.5, 9.0, dP);
  let base = roll * (1.0 - pathM * 0.45) * (1.0 - plaza * 0.8) + plateau;
  let cliff = max(lfSs(-24.0, -36.0, x), lfSs(-34.0, -46.0, z));
  return base - cliff * 18.0;
}
// the camera's right vector (horizontal) for a forward direction
fn lfCamRight(fwd: vec3<f32>) -> vec3<f32> {
  let r = cross(fwd, vec3<f32>(0.0, 1.0, 0.0));
  let l = length(r);
  return select(vec3<f32>(1.0, 0.0, 0.0), r / max(l, 1e-4), l > 1e-3);
}

fn lfWrite(id: u32, ag: Agent, info: vec4<f32>) {
  let xy = vec2<i32>(i32(id % LF_W), i32(id / LF_W));
  textureStore(lfPos, xy, vec4<f32>(ag.p.xyz - S.origin.xyz, fract(ag.b.x / LF_TAU)));
  // .w: species * 8 + style + 0.5, or -1 for an unused slot (the render collapses it)
  textureStore(lfVel, xy, vec4<f32>(ag.v.xyz, select(info.x * 8.0 + info.y + 0.5, -1.0, info.x < -0.5)));
  textureStore(lfAux, xy, vec4<f32>(ag.b.z, ag.v.w, info.z, ag.b.w));
}

@compute @workgroup_size(64)
fn lfReset(@builtin(global_invocation_id) gid: vec3<u32>) {
  let id = gid.x;
  if (id >= LF_N) {
    return;
  }
  let home = homes[id * 2u];
  let info = homes[id * 2u + 1u];
  var ag: Agent;
  let px = home.x + (lfH(id, S.tick, 11u) - 0.5) * home.w;
  let pz = home.z + (lfH(id, S.tick, 12u) - 0.5) * home.w;
  var p = vec3<f32>(px, lfGround(vec2<f32>(px, pz)) + 1.15 + 1.65 * lfH(id, S.tick, 13u), pz);
  var v0 = vec3<f32>(0.0);
  var tgt0 = p;
  var tmr0 = 0.0;
  let yaw0 = lfH(id, S.tick, 18u) * LF_TAU;
  // r6: heroes start spread across the focus band when the lane is on (a live camera tick over the meadow)
  // r6b (Neon): not over the cliff edge; the band reaches 13.5 m; the first target sits past the far edge (true exit)
  if (id < LF_HERO_N && S.focus.y > 0.5) {
    let cf = normalize(S.fwd.xyz + vec3<f32>(0.0, 0.0, 1e-5));
    let dF = clamp(S.focus.x, 3.4, 14.5);
    if (lfCliff((S.cam.xyz + cf * dF).xz) < 0.12) {
      let cr = lfCamRight(cf);
      let cu = cross(cr, cf);
      let hY = dF * max(S.focus.z, 0.45);
      let hX = hY * LF_ASPECT;
      let z0 = dF * mix(0.86, 1.14, lfH(id, S.tick, 21u));
      let x0 = mix(-1.15, 1.15, lfH(id, S.tick, 22u)) * hX;
      let y0 = mix(-0.18, 0.56, lfH(id, S.tick, 23u)) * hY;
      p = S.cam.xyz + cf * z0 + cr * x0 + cu * y0;
      let g0 = lfGround(p.xz);
      p.y = clamp(p.y, g0 + 1.3 + 0.6 * lfH(id, S.tick, 24u), g0 + 4.8);
      tgt0 = p + cr * select(hX * 1.45, -hX * 1.45, x0 > 0.0);
      v0 = normalize(tgt0 - p) * 2.8;
      tmr0 = 0.8 + 1.4 * lfH(id, S.tick, 25u);
    }
  }
  ag.p = vec4<f32>(p, 0.0);
  ag.v = vec4<f32>(v0, 0.0);
  ag.a = vec4<f32>(tgt0, tmr0);
  ag.b = vec4<f32>(info.w, -1.0, 0.0, yaw0);
  // (life2, r6) about 1 in 6 ambient butterflies start on the flower head nearest their start point (dwell 0.4..3.2 s),
  // so a seek or a fresh page shows a few basking ones while most fly above the grass
  if (id >= LF_HERO_N && info.x > -0.5 && lfH(id, S.tick, 14u) < 0.16) {
    var best = 6.25;
    var pick = -1.0;
    let nP = u32(P.wind.z);
    for (var i = 0u; i < nP; i++) {
      let dd = perches[i].xz - p.xz;
      let d2 = dot(dd, dd);
      if (d2 < best) {
        best = d2;
        pick = f32(i);
      }
    }
    if (pick >= 0.0) {
      let jit = (vec2<f32>(lfH(id, S.tick, 15u), lfH(id, S.tick, 16u)) - 0.5) * 0.08;
      let pp = perches[u32(pick)].xyz + vec3<f32>(jit.x, 0.04, jit.y);
      ag.p = vec4<f32>(pp, 1.0);
      ag.a = vec4<f32>(pp, 0.4 + 2.8 * lfH(id, S.tick, 17u));
      ag.b = vec4<f32>(info.w, pick, 1.0, yaw0);
    }
  }
  ${SIM2B.on ? DF_RESET : ''}if (info.x < -0.5) {
    ag.p = vec4<f32>(0.0, -500.0, 0.0, 0.0);
  }
  agents[id] = ag;
  lfWrite(id, ag, info);
}

fn lfButterfly(id: u32, agIn: Agent, home: vec4<f32>, info: vec4<f32>) -> Agent {
  var ag = agIn;
  let ts = S.ts;
  let tk = S.tick;
  var p = ag.p.xyz;
  var v = ag.v.xyz;
  var mode = ag.p.w;
  var ex = ag.v.w;
  var tgt = ag.a.xyz;
  var timer = ag.a.w - LF_DT;
  var flap = ag.b.x;
  var perch = ag.b.y;
  var bask = ag.b.z;
  var yaw = ag.b.w;
  let ph = info.w;
  let wind = vec3<f32>(P.wind.x, 0.0, P.wind.y);
  let g = mfGust(p.xz, ts);

  let heroW = S.fwd.w;
  let spd = S.vel.w;
  let ws = S.cam.w;
  var rel = p - S.cam.xyz;
  let cf = normalize(S.fwd.xyz + vec3<f32>(0.0, 0.0, 1e-5));
  let cr = lfCamRight(cf);
  let cu = cross(cr, cf);
  let tanH = max(S.focus.z, 0.45);
  // r6b (Neon): the band reaches 13.5 m (r6c 14.5, the hilltop reveal); no lane where the focus point is over the
  // cliff edge; wide shots fly faster
  let dF = clamp(S.focus.x, 3.4, 14.5);
  let hY = dF * tanH;
  let hX = hY * LF_ASPECT;
  let focOn = id < LF_HERO_N && S.focus.y > 0.5 && lfCliff((S.cam.xyz + cf * dF).xz) < 0.12;
  let laneScale = clamp(dF / 5.2, 1.0, 1.85);
  let cruise = select(1.45 + 0.95 * fract(ph * 0.61803), (2.75 + 1.15 * fract(ph * 0.61803)) * laneScale, focOn);
  // r6h (lead): lane waypoints live in screen space between ticks: stored as (ndc x, ndc y - 10000, depth) and unprojected
  // with this tick's camera, so a pan, an orbit or a dolly carries them along (world-fixed ones drifted off the frame
  // edge at ff 12.4 and ff 22.5). In the tick they are world points again; encoded back at the end while the lane is on
  if (tgt.y < -5000.0) {
    let sdT = max(tgt.z, 0.5);
    tgt = S.cam.xyz + cf * sdT + cr * (tgt.x * sdT * tanH * LF_ASPECT) + cu * ((tgt.y + 10000.0) * sdT * tanH);
  }

  // r6 hero lane: a hero off screen (tested at its own depth) enters from just outside a frame edge at the focus
  // distance; pair siblings (id >> 1) often share the side, so duos chase across. r6b (Neon): a true exit past
  // 1.32 x half-frame + 0.85 m, a pop-safe spawn past 1.06 .. 1.14 x + 0.55 m, a crossing target past the far exit, a
  // sword-safe target, an entry that already carries the camera's pace, and no spawn over the cliff edge
  if (focOn) {
    let sFc = dot(rel, cf);
    let hYa = max(sFc, 1.0) * tanH;
    let hXa = hYa * LF_ASPECT;
    let off = sFc < -0.5 || sFc > dF * 1.65 + 3.0 || abs(dot(rel, cr)) > hXa * 1.32 + 0.85 || abs(dot(rel, cu)) > hYa * 1.32 + 0.85;
    if (off && lfH(id, tk, 39u) < 0.022) {
      let pairId = id >> 1u;
      let lfPair = lfH(pairId, tk / 30, 30u) < 0.55;
      let sPick = select(lfH(id, tk, 31u), lfH(pairId, tk / 30, 31u), lfPair);
      // r6c (Neon): in the hero windows the side alternates by id (pairs split left / right), so the group frames the
      // shot on both sides and does not pile up on one edge
      let sSign = select(select(-1.0, 1.0, sPick >= 0.5), select(-1.0, 1.0, (id & 1u) == 1u), heroW > 0.15);
      let camAlongSp = clamp(dot(S.vel.xyz, cf), -4.0, 20.0);
      let camSideSp = clamp(dot(S.vel.xyz, cr), -8.0, 8.0);
      let zSp = dF * mix(0.86, 1.14, lfH(id, tk, 32u)) + max(camAlongSp, 0.0) * 0.15;
      let hYsp = zSp * tanH;
      let hXsp = hYsp * LF_ASPECT;
      let xSp = sSign * (hXsp * mix(1.06, 1.14, lfH(id, tk, 33u)) + 0.55);
      let ySp = mix(-0.18, 0.58, lfH(id, tk, 34u)) * hYsp;
      var pN = S.cam.xyz + cf * zSp + cr * xSp + cu * ySp;
      // r6c (Neon): wide shots (focus 6 .. 12 m) fly up to 1.15 m higher, clear of the flower texture (ff 20.5)
      let hiLift = lfSs(6.0, 12.0, dF) * 1.15;
      let gN = lfGround(pN.xz);
      pN.y = clamp(pN.y, gN + 1.25 + hiLift + 0.65 * lfH(id, tk, 35u), gN + 4.8 + hiLift);
      // crossing: past the far exit (1.38 .. 1.54 x + 0.95 m), so it glides off the far edge; hero windows: the thirds
      // (r6c: 0.46 .. 0.74 x, off the border) and a little higher
      let xT = select(-sSign * (hXsp * mix(1.38, 1.54, lfH(id, tk, 36u)) + 0.95), sSign * max(hXsp * mix(0.46, 0.74, lfH(id, tk, 36u)), zSp * 0.34), heroW > 0.15);
      let yT = select(mix(-0.12, 0.60, lfH(id, tk, 37u)), mix(0.02, 0.64, lfH(id, tk, 37u)), heroW > 0.15) * hYsp;
      var tN = S.cam.xyz + cf * zSp + cr * xT + cu * yT;
      let gT = lfGround(tN.xz);
      tN.y = clamp(tN.y, gT + 1.35 + hiLift + 0.75 * lfH(id, tk, 38u), gT + 4.8 + hiLift);
      let tsSw = tN - LF_SWORD;
      let dsSw = length(tsSw);
      if (dsSw < 2.4) {
        tN = LF_SWORD + select(vec3<f32>(1.0, 0.3, 0.0), tsSw / max(dsSw, 1e-4), dsSw > 1e-4) * 2.4;
      }
      if (lfCliff(pN.xz) < 0.08 && lfCliff(tN.xz) < 0.15) {
        p = pN;
        rel = p - S.cam.xyz;
        mode = 0.0;
        perch = -1.0;
        bask = 0.0;
        ex = 0.12;
        tgt = tN;
        let td = tgt - p;
        // r6c (Neon): the camera's pace without its dive (a diving camera slammed them onto the flight floor)
        var vSp = cf * (camAlongSp * 0.85) + cr * (camSideSp * 0.6);
        vSp.y = max(vSp.y, -0.4);
        v = td / max(length(td), 1e-3) * cruise + vSp;
        yaw = atan2(v.x, v.z);
        timer = length(td) / cruise + 0.5;
      }
    }
  }
  // r6b: the focus-rack chase weight (0 in steady shots; set in the pace pull, read by the steer rate and the cap)
  var rackK = 0.0;

  // camera wake: a bow wave ahead flushes them; twin counter-rotating vortices sweep them out and up along both edges
  var acc = vec3<f32>(0.0);
  var flush = false;
  var rOut = vec3<f32>(0.0, 1.0, 0.0);
  let kSpd = clamp(spd / 7.5, 0.0, 1.5);
  if (ws > 0.0 && spd > 0.3) {
    let dir = S.vel.xyz / spd;
    let s = dot(rel, dir);
    let radV = rel - dir * s;
    let r = length(radV);
    let rHat = select(vec3<f32>(0.0, 1.0, 0.0), radV / max(r, 1e-4), r > 1e-4);
    rOut = rHat;
    let k1 = min(kSpd, 1.0);
    if (s > 0.5 && s < 3.0 + 6.0 * k1 && r < 2.8 + 1.8 * k1) {
      flush = true;
    }
    let R = 3.2 + 1.0 * min(kSpd, 1.2);
    let wAx = lfSs(-3.2, -1.6, s) * (1.0 - lfSs(3.0, 4.8, s));
    let wRad = 1.0 - lfSs(R * 0.55, R, r);
    // r6: heroes ride a lighter wake (0.45x), so they glide instead of being blown out of the focus band
    // (life15) lane heroes 0.15x: they ride with the camera, the wake only pushed them out of the frame sides
    let w = wAx * wRad * kSpd * ws * select(1.0, 0.15, focOn);
    let right = lfCamRight(dir);
    let side = select(-1.0, 1.0, dot(radV, right) >= 0.0);
    let tang = cross(rHat, dir) * side;
    acc += (tang * 14.0 + rHat * 9.5 + dir * 4.5 + vec3<f32>(0.0, 3.2, 0.0)) * w;
  }
  if (flush && ex < 0.5 && !focOn) {
    v += vec3<f32>(0.0, 1.2 + 1.0 * kSpd, 0.0) + rOut * (1.5 + 1.2 * kSpd);
    ex = 1.0;
    if (mode > 0.5) {
      mode = 0.0;
      timer = 0.0;
      perch = -1.0;
    }
  }
  // (life3) a strong gust now and then lifts a basking butterfly off its flower (they cling through the meadow gust and
  // let go on the crests, about 30 % a second at g = 1)
  if (mode > 0.5 && lfH(id, tk, 8u) < 0.006 * lfSs(0.75, 1.0, g)) {
    mode = 0.0;
    timer = 0.0;
    perch = -1.0;
    v = vec3<f32>(0.0, 0.9, 0.0) + wind * 0.8;
    ex = max(ex, 0.6);
  }

  if (mode > 0.5 && !focOn) {
    // perched: basking wing beat, then off again
    v = vec3<f32>(0.0);
    bask = min(1.0, bask + LF_DT * 2.0);
    flap += LF_DT * LF_TAU * 0.45;
    if (timer <= 0.0) {
      mode = 0.0;
      timer = 0.0;
      perch = -1.0;
      v = vec3<f32>(0.0, 0.8, 0.0);
    }
  } else {
    mode = 0.0;
    bask = max(0.0, bask - LF_DT * 4.0);
    let dT = length(tgt - p);
    // (life14) a lane waypoint the camera left behind (behind it, or out past the side of the frame at its depth) is
    // stale: pick the next one from the current frame (a fresh pick is always inside 1.36 x, so this cannot loop)
    // r6b (Neon): also stale when a focus rack left it out of the band (nearer than 0.65 dF or past 1.55 dF + 1 m);
    // crossing picks (up to 1.54 x + 0.95 m) stay inside the 1.75 x + 1.4 m side line, so this cannot loop
    var stale = false;
    if (focOn) {
      let tr = tgt - S.cam.xyz;
      let tz = dot(tr, cf);
      // r6e: in the hero windows already stale past 0.95 x + 0.3 m (an orbit / pan carried world-fixed waypoints out of
      // the frame at ff 22.5); a fresh hero pick sits inside 0.74 x, so this cannot loop either
      stale = tz < max(1.0, dF * 0.65) || tz > dF * 1.55 + 1.0 || abs(dot(tr, cr)) > max(tz, 1.0) * tanH * LF_ASPECT * select(1.75, 0.95, heroW > 0.15) + select(1.4, 0.3, heroW > 0.15);
    }
    if (!focOn && perch >= 0.0 && dT < 0.12) {
      mode = 1.0;
      p = tgt;
      v = vec3<f32>(0.0);
      timer = 1.4 + 1.8 * lfH(id, tk, 3u);
    } else if (timer <= 0.0 || (perch < 0.0 && dT < 0.45) || stale) {
      if (focOn) {
        // the next focus-band waypoint: framing lane on its side (outer thirds) in the hero windows, otherwise across
        // and out past the far exit (r6b: true exits, so the lane does not pile up on screen); never at the sword
        let curSide = select(-1.0, 1.0, dot(rel, cr) >= 0.0);
        let zT = dF * mix(0.88, 1.12, lfH(id, tk, 4u));
        let hYt = zT * tanH;
        let hXt = hYt * LF_ASPECT;
        // r6c (Neon): hero-window thirds 0.46 .. 0.74 x (off the border) and a little higher; wide shots fly higher
        let hiLiftW = lfSs(6.0, 12.0, dF) * 1.15;
        let xT = select(-curSide * (hXt * mix(1.38, 1.54, lfH(id, tk, 5u)) + 0.95), curSide * max(hXt * mix(0.46, 0.74, lfH(id, tk, 5u)), zT * 0.34), heroW > 0.15);
        let yT = select(mix(-0.12, 0.60, lfH(id, tk, 6u)), mix(0.02, 0.64, lfH(id, tk, 6u)), heroW > 0.15) * hYt;
        var tN = S.cam.xyz + cf * zT + cr * xT + cu * yT;
        let gT = lfGround(tN.xz);
        tN.y = clamp(tN.y, gT + 1.3 + hiLiftW + 0.85 * lfH(id, tk, 7u), gT + 4.8 + hiLiftW);
        let tsSw = tN - LF_SWORD;
        let dsSw = length(tsSw);
        if (dsSw < 2.4) {
          tN = LF_SWORD + select(vec3<f32>(1.0, 0.3, 0.0), tsSw / max(dsSw, 1e-4), dsSw > 1e-4) * 2.4;
        }
        tgt = tN;
        perch = -1.0;
        timer = length(tgt - p) / cruise + 0.5;
      } else {
        // a truncated Levy segment above the grass (ground + 1.05..2.95 m), pulled home outside half the home radius
        let u = lfH(id, tk, 4u);
        let L = clamp(0.65 * pow(max(u, 0.002), -1.0 / 1.5), 0.65, 5.8);
        let ang = lfH(id, tk, 5u) * LF_TAU;
        var d = vec2<f32>(cos(ang), sin(ang));
        let toH = home.xz - p.xz;
        let dH = length(toH);
        let m = mix(d, toH / max(dH, 1e-3), lfSs(0.45, 1.0, dH / home.w) * 0.85);
        d = select(d, m / max(length(m), 1e-4), length(m) > 1e-4);
        let txz = p.xz + d * L;
        tgt = vec3<f32>(txz.x, lfGround(txz) + mix(1.05, 2.95, pow(lfH(id, tk, 6u), 0.85)), txz.y);
        perch = -1.0;
        if (ex < 0.15 && g < 0.75 && lfH(id, tk, 7u) < 0.18) {
          // the nearest flower head within 2.2 m of the segment end
          var best = 4.84;
          let nP = u32(P.wind.z);
          for (var i = 0u; i < nP; i++) {
            let dd = perches[i].xz - txz;
            let d2 = dot(dd, dd);
            if (d2 < best) {
              best = d2;
              perch = f32(i);
            }
          }
          if (perch >= 0.0) {
            tgt = perches[u32(perch)].xyz + vec3<f32>(0.0, 0.04, 0.0);
          }
        }
        // (life2) a flight to a flower gets time for its real length plus the landing glide
        timer = select(L / cruise + 0.8, length(tgt - p) / cruise + 2.2, perch >= 0.0);
      }
    }
    if (mode < 0.5) {
      // steer toward the target (calm) or coast with light drag while excited, then steer again as it fades
      let toT = tgt - p;
      let dT2 = length(toT);
      let want = toT / max(dT2, 1e-3) * cruise * min(1.0, dT2 / 0.7 + 0.35);
      let wob = vec3<f32>(sin(ts * 4.2 + ph * 7.1), 0.7 * sin(ts * 5.8 + ph * 3.3), cos(ts * 3.5 + ph * 5.3)) * select(0.55, 0.72, focOn);
      let bob = vec3<f32>(0.0, 0.28 * sin(flap), 0.0);
      let drift = wind * (0.45 + 2.2 * g) * select(1.0, 0.35, focOn) + vec3<f32>(0.0, 0.45 * lfSs(0.45, 0.9, g), 0.0);
      // (life2) the last 0.9 m to a flower head: a damped glide straight in (no wobble or drift), so it lands
      let land = select(0.0, 1.0 - lfSs(0.3, 0.9, dT2), !focOn && perch >= 0.0 && ex < 0.2);
      var goal = mix(want + wob + bob + drift, toT * 3.2, land);
      // r6: heroes keep pace with the camera and are pulled back to the focus distance (they stay sharp while crossing)
      if (focOn) {
        let sFc = dot(rel, cf);
        // (life13) the whole band up to the off line, and the full camera pace (they held only 0.55 of it and fell behind)
        // (life14) the camera's sideways speed (a trucking shot keeps them). r6b (Neon): a non-linear focus-rack chase
        // (rackK 0 within 2.2 m of the wanted depth, 1 past 5.5 m), side pace 0.65
        if (sFc > 1.2 && sFc < dF * 1.65 + 3.0) {
          let dWant = dF * mix(0.90, 1.10, fract(ph * 1.73));
          let dErr = dWant - sFc;
          rackK = lfSs(2.2, 5.5, abs(dErr));
          let camAlong = clamp(dot(S.vel.xyz, cf), -4.0, 20.0);
          let camSide = clamp(dot(S.vel.xyz, cr), -8.0, 8.0);
          let pull = clamp(dErr * 3.2, -7.0, 7.0) + clamp(dErr, -12.0, 12.0) * 1.8 * rackK;
          // r6c (Neon): no dive in the pace (a diving camera pinned them on the flight floor at ff 20.5). r6e: only the
          // camera's own motion is clamped, not the depth pull (on a down-looking shot deeper = lower); an inward pull
          // does not loft them over the top; the orbit's side push is damped in the hero windows
          // r6h: the full strafe (0.9, like the along pace): with the pan term a camera-fixed point needs both
          var pace = cf * (camAlong * 0.90) + cr * (camSide * 0.90);
          pace.y = max(pace.y, -0.4);
          var pullV = cf * pull;
          if (pull < 0.0) {
            pullV.y = min(pullV.y, 0.4);
          }
          // r6f: follow the camera's pan too (omega x rel, omega = yaw rate about world up, focus.w), capped at 9 m/s;
          // the velocity pace alone let a 50 deg/s pan sweep the hero group off the right edge (ff 22.5)
          let wY = S.focus.w;
          var vRot = vec3<f32>(wY * rel.z, 0.0, -wY * rel.x);
          let vRl = length(vRot);
          if (vRl > 9.0) {
            vRot *= 9.0 / vRl;
          }
          // r6g: keep the screen position through a focus pull or a dolly: the offset from the centre ray scales with the
          // relative depth (pull, minus the 10 % of the camera's along speed the pace does not match); without it a dolly
          // in with a near rack (ff 12.4: 9 m -> 5 m) spread the group 1.8x outward off the frame edge
          let latP = rel - cf * sFc;
          let relRate = pull - camAlong * 0.10;
          goal += pace + pullV + vRot * 0.95 + latP * clamp(relRate / max(sFc, 1.0), -2.0, 2.0);
        }
        // (life15, r6b) hero windows: steer out of the centre cone (1.55x its radius, 14 m/s); an orbiting camera swept
        // world-placed heroes through it, where the render fades them
        if (heroW > 0.05 && sFc > 0.5) {
          let latC = rel - cf * sFc;
          let lrC = length(latC);
          let rcC = max(1.15, sFc * 0.25) * 1.55;
          if (lrC < rcC) {
            goal += select(cr, latC / max(lrC, 1e-4), lrC > 1e-3) * 14.0 * heroW * (1.0 - lrC / rcC);
          }
        }
      }
      if (ex > 0.2) {
        v = v * exp(-1.4 * LF_DT);
        v = mix(v, goal, 1.0 - exp(-LF_DT * 3.2 * (1.0 - ex)));
      } else {
        v = mix(v, goal, 1.0 - exp(-LF_DT * select(3.0, 4.2 + 5.5 * rackK, focOn)));
      }
      // (life3) 3.6 Hz calm (heroes 4.2), 6.8 Hz startled, with glide pauses: a readable beat at 60 fps
      flap += LF_DT * LF_TAU * mix(select(3.6, 4.2, focOn), 6.8, ex) * (0.5 + 0.5 * lfSs(-0.2, 0.6, sin(ts * 1.3 + ph * 7.0)));
      // the heading follows the horizontal flight (kept while perched)
      let hv = vec2<f32>(v.x, v.z);
      if (dot(hv, hv) > 0.04) {
        let dy = atan2(hv.x, hv.y) - yaw;
        yaw += atan2(sin(dy), cos(dy)) * (1.0 - exp(-LF_DT * 7.5));
      }
    }
  }

  // the lens shell (soft from 1.45 m) and the hero cone (12 deg; r6: from 0.95 m, tan 0.225, force 30 since r6b); both on every
  // tick, blind ones included
  let rl = length(rel);
  if (rl < 1.45) {
    acc += rel / max(rl, 1e-3) * 28.0 * (1.0 - rl / 1.45);
  }
  // r6b: a soft 2.6 m keep-out round the sword (a morpho sat on the blade in the hero shot)
  let toSw = p - LF_SWORD;
  let dSw = length(toSw);
  if (dSw < 2.6) {
    let nSw = select(vec3<f32>(1.0, 0.3, 0.0), toSw / max(dSw, 1e-4), dSw > 1e-4);
    acc += nSw * 24.0 * (1.0 - dSw / 2.6);
  }
  if (heroW > 0.0) {
    let sF = dot(rel, cf);
    if (sF > 0.5 && sF < 22.0) {
      let lat = rel - cf * sF;
      let lr = length(lat);
      let rc = max(0.95, sF * 0.225);
      if (lr < rc) {
        acc += select(cr, lat / max(lr, 1e-4), lr > 1e-3) * 30.0 * heroW * (1.0 - lr / rc);
      }
    }
  }
  if (mode < 0.5) {
    v += acc * LF_DT;
    // (life15) lane heroes may match a fast flyover (camera speed + 4 m/s); at 10.5 they slid out of the frame sides.
    // r6b: + 18 m/s while a focus rack chases (rackK)
    let spMax = select(6.5, max(10.5, spd + 4.0) + 18.0 * rackK, focOn);
    let sp = length(v);
    if (sp > spMax) {
      v *= spMax / sp;
    }
    p += v * LF_DT;
    // r6 flight floor: ambient ground + 0.55 m (0.16 on the way to a flower head), heroes in the lane 1.05 m
    let gy = lfGround(p.xz);
    // r6c (Neon): the lane floor rises to 2.0 m on wide shots (focus 6 .. 12 m)
    let minH = select(select(0.55, 0.16, perch >= 0.0), 1.05 + lfSs(6.0, 12.0, dF) * 0.95, focOn);
    if (p.y < gy + minH) {
      p.y = gy + minH;
      v.y = max(v.y, 0.35);
    }
  }
  // the hard 0.85 m shell
  let rel2 = p - S.cam.xyz;
  let r2 = length(rel2);
  if (r2 < 0.85) {
    let n = select(vec3<f32>(0.0, 1.0, 0.0), rel2 / max(r2, 1e-4), r2 > 1e-4);
    p = S.cam.xyz + n * 0.85;
    v -= n * min(dot(v, n), 0.0);
    if (mode > 0.5) {
      mode = 0.0;
      perch = -1.0;
      timer = 0.0;
    }
  }
  // r6b: the hard 1.85 m keep-out round the sword
  let toSw2 = p - LF_SWORD;
  let dSw2 = length(toSw2);
  if (dSw2 < 1.85) {
    let nSw2 = select(vec3<f32>(1.0, 0.3, 0.0), toSw2 / max(dSw2, 1e-4), dSw2 > 1e-4);
    p = LF_SWORD + nSw2 * 1.85;
    v -= nSw2 * min(dot(v, nSw2), 0.0);
    if (mode > 0.5) {
      mode = 0.0;
      perch = -1.0;
      timer = 0.0;
    }
  }
  ex *= exp(-LF_DT / 1.6);
  // r6h: a lane waypoint goes back to screen space (see the decode above); not one behind the camera
  if (focOn) {
    let rT = tgt - S.cam.xyz;
    let sdE = dot(rT, cf);
    if (sdE > 0.5) {
      tgt = vec3<f32>(dot(rT, cr) / (sdE * tanH * LF_ASPECT), dot(rT, cu) / (sdE * tanH) - 10000.0, sdE);
    }
  }
  ag.p = vec4<f32>(p, mode);
  ag.v = vec4<f32>(v, ex);
  ag.a = vec4<f32>(tgt, timer);
  ag.b = vec4<f32>(fract(flap / LF_TAU) * LF_TAU, perch, bask, fract(yaw / LF_TAU) * LF_TAU);
  return ag;
}

${SIM2B.on ? DF_FNS : ''}@compute @workgroup_size(64)
fn lfStep(@builtin(global_invocation_id) gid: vec3<u32>) {
  let id = gid.x;
  if (id >= LF_N) {
    return;
  }
  let info = homes[id * 2u + 1u];
  var ag = agents[id];
  if (info.x > -0.5 && info.x < 0.5) {
    ag = lfButterfly(id, ag, homes[id * 2u], info);
  }${SIM2B.on ? DF_STEP : ''}
  agents[id] = ag;
  lfWrite(id, ag, info);
}
`;
