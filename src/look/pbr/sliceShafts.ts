import { PostEffect, type ColorHandle, type Container3D, type EffectIO, type RenderGraph } from '@pixi/3d';
import { UniformGroup } from 'pixi.js';
import { MultiPass } from '../post/MultiPass';
import { INK_STATE } from '../inkMask';
import { getLookTime } from '../lookClock';
import { lin } from '../palette';
import { SLICE } from './sliceFlag';

/**
 * Wave 8 item 5 (light-8, Neon round 2 §4.4): half-resolution volumetric light shafts for the dungeon's analytic
 * apertures (the nave's west lancets, the sanctum oculus). A 16-step jittered march along each half-res pixel's view
 * ray, split over the chords of the shafts it crosses (ray vs each shaft's bounding cylinder and end planes);
 * Beer-Lambert in-scatter, slow 3D dust noise on the look clock (frozen captures reproduce), soft-depth fade 1.2 m
 * before the surface behind, then a depth-aware (bilateral) upsample added to the linear light before the bloom,
 * soft-capped so a pixel never passes the steady peak (SHAFT_LOOK.peak, 1.55 linear).
 *
 * The shafts come from dng-8's beam builders: `registerShaft` takes buildBeamBuilder's arguments (the same elliptical
 * frustum: axis d bottom -> top, a = horizontal perpendicular, b = d x a, radii lerped bottom -> top) in the root's
 * local space, and returns true when this pass draws it (the caller then hides its mesh beam; pools and motes stay).
 * Flag off or `sliceShafts=0`: nothing registers, the mesh beams stay, the effect never enables.
 * The effect is enabled only while the dungeon shows (the overworld root hidden) and shafts are registered (a
 * rebuild at the zone swap, never per frame); off in preset 3 (Ink Sketchbook) and under the trailer's ink picture.
 * Dev: `__sunlitSlice.shafts` = SHAFT_LOOK (colours, strength, steps, dust; a change shows next frame).
 */
export type ShaftKind = 'nave' | 'sanctum';
type V3 = [number, number, number];

interface Shaft {
  root: Container3D;
  bottom: V3;
  top: V3;
  rB: [number, number];
  rT: [number, number];
  kind: ShaftKind;
  weight: number;
}

const MAX_SHAFTS = 8;
const shafts: Shaft[] = [];

/** Look values (Neon round 2): colour + strength per kind, the soft-depth fade, march steps, dust contrast. */
export const SHAFT_LOOK = {
  nave: { color: 0x9ec2ff, k: 0.22 },
  sanctum: { color: 0xffd078, k: 0.22 },
  softDepth: 1.2,
  steps: 16,
  /** ray length cap (m): the march never looks past this */
  maxDist: 48,
  /** dust noise contrast (0 = smooth shafts) and its world frequency (1/m) */
  dust: 0.35,
  dustFreq: 1.6,
  /** extinction per metre at full density (Beer-Lambert; thin air) */
  ext: 0.12,
  /** soft wall: full density inside wallStart (fraction of the radius), falling to 0 at the frustum wall, ^wallPow */
  wallStart: 0.35,
  wallPow: 1,
  /** steady peak (lead): the shafts never lift a pixel past this linear value (soft knee from 70 % of the room) */
  peak: 1.55,
};

/** Preset scale like the GI: 1 Sunlit Ink, 2 Crisp, 3 Ink Sketchbook (off), 4 Anime. */
const PRESET_SCALE: Record<number, number> = { 1: 1, 2: 0.85, 3: 0, 4: 1.1 };

export function registerShaft(root: Container3D, bottom: V3, top: V3, rBottom: [number, number], rTop: [number, number], kind: ShaftKind): boolean {
  if (!SLICE.on || !SLICE.shafts || shafts.length >= MAX_SHAFTS) return false;
  shafts.push({ root, bottom: [...bottom], top: [...top], rB: [...rBottom], rT: [...rTop], kind, weight: 1 });
  return true;
}

/** Registers a shaft with an initial weight and returns its slot index (`-1` if full / Slice off). */
export function registerDynamicShaft(
  root: Container3D,
  bottom: V3,
  top: V3,
  rBottom: [number, number],
  rTop: [number, number],
  kind: ShaftKind,
  initialWeight = 0,
): number {
  if (!SLICE.on || !SLICE.shafts || shafts.length >= MAX_SHAFTS) return -1;
  shafts.push({ root, bottom: [...bottom], top: [...top], rB: [...rBottom], rT: [...rTop], kind, weight: initialWeight });
  return shafts.length - 1;
}

/** Updates a registered shaft's intensity multiplier (0 = off / skipped cleanly in raymarch). */
export function setShaftWeight(index: number, weight: number): void {
  const s = shafts[index];
  if (s) s.weight = Math.max(0, weight);
}

export function shaftCount(): number {
  return shafts.length;
}

const SHAFT_COMMON = /* wgsl */ `
fn shCamPos() -> vec3<f32> {
  let v = camera.uViewMatrix;
  let r = mat3x3<f32>(v[0].xyz, v[1].xyz, v[2].xyz);
  return -(transpose(r) * v[3].xyz);
}
fn shViewDirToWorld(d: vec3<f32>) -> vec3<f32> {
  let v = camera.uViewMatrix;
  let r = mat3x3<f32>(v[0].xyz, v[1].xyz, v[2].xyz);
  return transpose(r) * d;
}
`;

const SHAFT_MARCH = /* wgsl */ `
fn shIgn(p: vec2<f32>) -> f32 {
  return fract(52.9829189 * fract(dot(p, vec2<f32>(0.06711056, 0.00583715))));
}
fn shHash3(p: vec3<f32>) -> f32 {
  let q = fract(p * 0.1031);
  let r = q + dot(q, q.yzx + 33.33);
  return fract((r.x + r.y) * r.z);
}
fn shNoise3(p: vec3<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let a = mix(mix(shHash3(i), shHash3(i + vec3<f32>(1.0, 0.0, 0.0)), u.x),
              mix(shHash3(i + vec3<f32>(0.0, 1.0, 0.0)), shHash3(i + vec3<f32>(1.0, 1.0, 0.0)), u.x), u.y);
  let b = mix(mix(shHash3(i + vec3<f32>(0.0, 0.0, 1.0)), shHash3(i + vec3<f32>(1.0, 0.0, 1.0)), u.x),
              mix(shHash3(i + vec3<f32>(0.0, 1.0, 1.0)), shHash3(i + vec3<f32>(1.0, 1.0, 1.0)), u.x), u.y);
  return mix(a, b, u.z);
}
// density of shaft i at world p (0 outside, 1 on the axis); uShB = (bottom, length), uShD = (axis, kind),
// uShA = (horizontal perpendicular, 1 / mean radius), uShR = (bottom ra, rb, top ra, rb)
fn shDensity(p: vec3<f32>, i: i32) -> f32 {
  let b = fx.uShB[i];
  let d = fx.uShD[i].xyz;
  let a = fx.uShA[i].xyz;
  let r = fx.uShR[i];
  let q = p - b.xyz;
  let t = dot(q, d) / b.w;
  if (t < 0.0 || t > 1.0) { return 0.0; }
  let ra = mix(r.x, r.z, t);
  let rb = mix(r.y, r.w, t);
  let qa = dot(q, a) / ra;
  let qb = dot(q, cross(d, a)) / rb;
  let e = sqrt(qa * qa + qb * qb);
  // soft walls (no crisp cone border), a short fade into the floor and out of the aperture, a little brighter near
  // the aperture
  let wall = pow(1.0 - smoothstep(fx.uShE.y, 1.0, e), fx.uShE.z);
  let ends = smoothstep(0.0, 0.06, t) * (1.0 - smoothstep(0.94, 1.0, t));
  return wall * ends * mix(0.8, 1.0, t);
}
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let n = i32(fx.uShP.x + 0.5);
  let lz = giLinZ(uv);
  if (n == 0 || fx.uShP.z <= 0.001) { return vec4<f32>(0.0, 0.0, 0.0, lz); }
  let vp = giViewFromZ(uv, lz);
  let dist = min(length(vp), fx.uShS.y);
  let ro = shCamPos();
  let rd = shViewDirToWorld(normalize(vp));
  // each shaft's own ray interval: inside the cylinder of its widest radius (uShO.w) around the axis, between its two
  // end planes, before the surface; the steps are split between the shafts the ray crosses, so each beam gets dense
  // steps over ~its chord (a loose bounding sphere spread 16 steps over metres of empty air: banding)
  var iv: array<vec2<f32>, 8>;
  var hits = 0.0;
  for (var i = 0; i < n; i++) {
    iv[i] = vec2<f32>(1.0, 0.0);
    if (fx.uShA[i].w <= 1e-4) { continue; }
    let b = fx.uShB[i];
    let d = fx.uShD[i].xyz;
    let oc = ro - b.xyz;
    let ocd = dot(oc, d);
    let rdd = dot(rd, d);
    let op = oc - d * ocd;
    let rp = rd - d * rdd;
    let qa = dot(rp, rp);
    let qb = dot(op, rp);
    let qc = dot(op, op) - fx.uShO[i].w * fx.uShO[i].w;
    var ta = 0.0;
    var tb = dist;
    if (qa > 1e-6) {
      let h = qb * qb - qa * qc;
      if (h <= 0.0) { continue; }
      let sq = sqrt(h);
      ta = max(ta, (-qb - sq) / qa);
      tb = min(tb, (-qb + sq) / qa);
    } else if (qc > 0.0) {
      continue;
    }
    if (abs(rdd) > 1e-6) {
      let s0 = -ocd / rdd;
      let s1 = (b.w - ocd) / rdd;
      ta = max(ta, min(s0, s1));
      tb = min(tb, max(s0, s1));
    } else if (ocd < 0.0 || ocd > b.w) {
      continue;
    }
    if (tb > ta) {
      iv[i] = vec2<f32>(ta, tb);
      hits += 1.0;
    }
  }
  if (hits < 0.5) { return vec4<f32>(0.0, 0.0, 0.0, lz); }
  let per = max(floor(max(fx.uShS.x, 1.0) / hits), 4.0);
  // static per-pixel jitter (interleaved gradient noise on the half-res pixel; no time term: captures reproduce)
  let jit = shIgn(floor(uv / texel()));
  let tm = fx.uShP.y;
  var L = vec3<f32>(0.0);
  for (var i = 0; i < n; i++) {
    let r = iv[i];
    if (r.y <= r.x) { continue; }
    let dt = (r.y - r.x) / per;
    let c = select(fx.uShC0, fx.uShC1, fx.uShD[i].w > 0.5).rgb * fx.uShA[i].w;
    let j = fract(jit + f32(i) * 0.618034);
    var T = 1.0;
    for (var s = 0.0; s < per; s += 1.0) {
      let t = r.x + (s + j) * dt;
      let p = ro + rd * t;
      let dd = shDensity(p, i);
      if (dd > 0.0) {
        let dust = shNoise3(p * fx.uShS.w + vec3<f32>(0.0, -tm * 0.06, tm * 0.035));
        let soft = clamp((dist - t) / fx.uShP.w, 0.0, 1.0);
        let w = mix(1.0 - fx.uShS.z, 1.0 + fx.uShS.z, dust) * soft;
        L += T * c * (dd * w * dt);
        T *= exp(-dd * fx.uShE.x * dt);
      }
    }
  }
  return vec4<f32>(L * fx.uShP.z, lz);
}
`;

const SHAFT_COMPOSITE = /* wgsl */ `
fn effect(uv: vec2<f32>) -> vec4<f32> {
  // nearest: an exact copy (a bilinear tap softens the frame and moves the ink picture's edges)
  let C = pt_gScene(uv);
  if (fx.uShP.x < 0.5 || fx.uShP.z <= 0.001) { return C; }
  // bilateral 2x2 upsample: bilinear weights x depth likeness (the half-res alpha holds its linear depth)
  let z = giLinZ(uv);
  let ts = texel_gShaft();
  let fp = uv / ts - 0.5;
  let base = floor(fp);
  let f = fp - base;
  var acc = vec3<f32>(0.0);
  var wsum = 0.0;
  for (var j = 0; j < 2; j++) {
    for (var i = 0; i < 2; i++) {
      let o = vec2<f32>(f32(i), f32(j));
      let s = pt_gShaft((base + o + 0.5) * ts);
      let bw = mix(1.0 - f.x, f.x, o.x) * mix(1.0 - f.y, f.y, o.y);
      let dw = 1.0 / (0.02 + abs(s.a - z) / max(z, 0.1));
      let w = bw * dw + 1e-5;
      acc += s.rgb * w;
      wsum += w;
    }
  }
  let S = acc / wsum;
  // steady peak: the shafts never lift a pixel past uShE.w (linear); a soft knee from 70 % of the room keeps the hue
  let room = max(fx.uShE.w - max(C.r, max(C.g, C.b)), 0.0);
  let sm = max(S.r, max(S.g, S.b));
  let kn = room * 0.7;
  var sc = 1.0;
  if (sm > kn && sm > 1e-5) { sc = (kn + (room - kn) * (1.0 - exp(-(sm - kn) / max(room - kn, 1e-4)))) / sm; }
  return vec4<f32>(C.rgb + S * sc, C.a);
}
`;

export interface ShaftInkSource {
  activePresetId: number;
}

export interface ShaftProducerHandles {
  shaft: ColorHandle;
  uniforms: UniformGroup;
  isShaftActive: () => boolean;
  onFrame: () => void;
}

export class SliceShaftEffect extends PostEffect {
  readonly uniforms_ = new UniformGroup({
    uShB: { value: new Float32Array(4 * MAX_SHAFTS), type: 'vec4<f32>', size: MAX_SHAFTS },
    uShD: { value: new Float32Array(4 * MAX_SHAFTS), type: 'vec4<f32>', size: MAX_SHAFTS },
    uShA: { value: new Float32Array(4 * MAX_SHAFTS), type: 'vec4<f32>', size: MAX_SHAFTS },
    uShR: { value: new Float32Array(4 * MAX_SHAFTS), type: 'vec4<f32>', size: MAX_SHAFTS },
    uShO: { value: new Float32Array(4 * MAX_SHAFTS), type: 'vec4<f32>', size: MAX_SHAFTS },
    // (count, look time, strength x preset x ink fade, soft depth m)
    uShP: { value: new Float32Array(4), type: 'vec4<f32>' },
    // (steps, max distance m, dust contrast, dust frequency)
    uShS: { value: new Float32Array(4), type: 'vec4<f32>' },
    // (extinction / m, wall start, wall power, steady peak)
    uShE: { value: new Float32Array(4), type: 'vec4<f32>' },
    uShC0: { value: new Float32Array(4), type: 'vec4<f32>' },
    uShC1: { value: new Float32Array(4), type: 'vec4<f32>' },
  });

  constructor(private readonly ink: ShaftInkSource | null) {
    super();
  }

  /** Per frame, before the march: shaft frames in world space (roots are translations today; the full matrix is used). */
  private _sync(): void {
    const u = this.uniforms_.uniforms as Record<string, Float32Array>;
    const n = Math.min(shafts.length, MAX_SHAFTS);
    const uShB = u.uShB;
    const uShD = u.uShD;
    const uShA = u.uShA;
    const uShR = u.uShR;
    const uShO = u.uShO;
    for (let i = 0; i < n; i++) {
      const s = shafts[i];
      const m = s.root.worldTransform.elements as ArrayLike<number>;
      const b0 = s.bottom;
      const t0 = s.top;
      const bx = m[0] * b0[0] + m[4] * b0[1] + m[8] * b0[2] + m[12];
      const by = m[1] * b0[0] + m[5] * b0[1] + m[9] * b0[2] + m[13];
      const bz = m[2] * b0[0] + m[6] * b0[1] + m[10] * b0[2] + m[14];
      const tx = m[0] * t0[0] + m[4] * t0[1] + m[8] * t0[2] + m[12];
      const ty = m[1] * t0[0] + m[5] * t0[1] + m[9] * t0[2] + m[13];
      const tz = m[2] * t0[0] + m[6] * t0[1] + m[10] * t0[2] + m[14];
      const axX = tx - bx;
      const axY = ty - by;
      const axZ = tz - bz;
      const len = Math.hypot(axX, axY, axZ);
      const dx = axX / len;
      const dy = axY / len;
      const dz = axZ / len;
      // a: horizontal, perpendicular to the beam (buildBeamBuilder's basis); a vertical beam falls back to +X
      const a0x = -dz;
      const a0z = dx;
      const al = Math.hypot(a0x, a0z);
      const ax = al > 1e-4 ? a0x / al : 1;
      const ay = 0;
      const az = al > 1e-4 ? a0z / al : 0;
      const rMax = Math.max(s.rB[0], s.rB[1], s.rT[0], s.rT[1]);
      // 1 / mean radius: a ray through the axis at right angles picks up ~k x (the wall integral, ~1.3)
      const meanR = (s.rB[0] + s.rB[1] + s.rT[0] + s.rT[1]) * 0.25;
      const off = i * 4;
      uShB[off] = bx; uShB[off + 1] = by; uShB[off + 2] = bz; uShB[off + 3] = len;
      uShD[off] = dx; uShD[off + 1] = dy; uShD[off + 2] = dz; uShD[off + 3] = s.kind === 'sanctum' ? 1 : 0;
      uShA[off] = ax; uShA[off + 1] = ay; uShA[off + 2] = az; uShA[off + 3] = s.weight / meanR;
      uShR[off] = s.rB[0]; uShR[off + 1] = s.rB[1]; uShR[off + 2] = s.rT[0]; uShR[off + 3] = s.rT[1];
      // the march bound: the cylinder of the widest radius around the axis (xyz = mid point, for debugging)
      uShO[off] = (bx + tx) * 0.5; uShO[off + 1] = (by + ty) * 0.5; uShO[off + 2] = (bz + tz) * 0.5; uShO[off + 3] = rMax;
    }
    const ink = 1 - smooth(0.4, 0.6, INK_STATE.mix);
    const preset = PRESET_SCALE[this.ink?.activePresetId ?? 1] ?? 1;
    const uShP = u.uShP;
    uShP[0] = n; uShP[1] = getLookTime(); uShP[2] = ink * preset; uShP[3] = SHAFT_LOOK.softDepth;
    const uShS = u.uShS;
    uShS[0] = SHAFT_LOOK.steps; uShS[1] = SHAFT_LOOK.maxDist; uShS[2] = SHAFT_LOOK.dust; uShS[3] = SHAFT_LOOK.dustFreq;
    const uShE = u.uShE;
    uShE[0] = SHAFT_LOOK.ext; uShE[1] = SHAFT_LOOK.wallStart; uShE[2] = SHAFT_LOOK.wallPow; uShE[3] = SHAFT_LOOK.peak;
    const c0 = lin(SHAFT_LOOK.nave.color);
    const c1 = lin(SHAFT_LOOK.sanctum.color);
    const uShC0 = u.uShC0;
    uShC0[0] = c0[0] * SHAFT_LOOK.nave.k; uShC0[1] = c0[1] * SHAFT_LOOK.nave.k; uShC0[2] = c0[2] * SHAFT_LOOK.nave.k; uShC0[3] = 0;
    const uShC1 = u.uShC1;
    uShC1[0] = c1[0] * SHAFT_LOOK.sanctum.k; uShC1[1] = c1[1] * SHAFT_LOOK.sanctum.k; uShC1[2] = c1[2] * SHAFT_LOOK.sanctum.k; uShC1[3] = 0;
    this.uniforms_.update();
  }

  /** Builds the half-res shaft:march producer pass for UberLightingEffect. */
  buildProducerPasses(graph: RenderGraph, io: EffectIO, zoneGate?: () => boolean): ShaftProducerHandles {
    const half = graph.createColor({ resolution: 0.5 * io.renderer.resolution, format: 'rgba16float', label: 'shaftMarch' });
    const common = { renderer: io.renderer, graph, uniforms: this.uniforms_, depth: graph.sceneDepth };
    const isShaftActive = (): boolean =>
      (zoneGate ? zoneGate() : true) && shaftCount() > 0 && (PRESET_SCALE[this.ink?.activePresetId ?? 1] ?? 1) > 0;
    graph.addPass(new MultiPass({
      ...common, label: 'shaft:march', wgsl: SHAFT_COMMON + SHAFT_MARCH,
      reads: [],
      writes: half,
      condition: isShaftActive,
    }));
    return {
      shaft: half,
      uniforms: this.uniforms_,
      isShaftActive,
      onFrame: () => this._sync(),
    };
  }

  override build(graph: RenderGraph, io: EffectIO): void {
    const half = graph.createColor({ resolution: 0.5 * io.renderer.resolution, format: 'rgba16float', label: 'shaftMarch' });
    const common = { renderer: io.renderer, graph, uniforms: this.uniforms_, depth: graph.sceneDepth };
    graph.addPass(new MultiPass({
      ...common, label: 'shaft:march', wgsl: SHAFT_COMMON + SHAFT_MARCH,
      reads: [],
      writes: half,
      onPrepare: () => this._sync(),
    }));
    graph.addPass(new MultiPass({
      ...common, label: 'shaft:composite', wgsl: SHAFT_COMPOSITE,
      reads: [{ name: 'gScene', handle: io.input }, { name: 'gShaft', handle: half }],
      writes: io.output,
    }));
  }
}

function smooth(a: number, b: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}
