import { PostEffect, type EffectIO, type Pass3D, type RenderGraph, type RenderSession } from '@pixi/3d';
import { BloomEffect } from '@pixi/3d/extras';
import { UniformGroup } from 'pixi.js';
import { GiPass } from '../gi/giPass';
import { INK_STATE } from '../inkMask';
import { registerLookTicker } from '../lookClock';
import { DLIGHT13 } from '../../world/dungeon/dlight/dlightFlag';
import { DLIGHT_RT, onDlightToggle } from '../../world/dungeon/dlight/dlightDebug';
import { PERF14 } from '../perf14Flag';
import { HAZE_SOURCES } from './heatHazeSources';

/**
 * dlight-13 (wave 13, `dlight13=1`, `haze13=0` off): heat haze over the dungeon flames. One full-res fullscreen pass on
 * the lit linear HDR frame, before the depth of field and the bloom (the ink filter stays last).
 *
 * The flame points (HAZE_SOURCES, written by the fire rig) are projected on the CPU each frame: per flame the base in
 * uv, its linear depth and its height in uv. The shader offsets the lookup inside a soft column above each flame
 * (about 3 flame heights tall, widening upward) with fast rising ripples, only for pixels BEHIND the flame (scene depth
 * >= flame depth). Pixels outside every column return the exact scene texel. Gated to 0 by the ink wipe, the ink
 * picture, the selective keys and preset 3 (paper look stays clean). Off (no pass) outside the dungeon.
 */
export const HAZE_MAX_FLAMES = 8;
const MAX_FLAMES = HAZE_MAX_FLAMES;
const PRESET_SCALE: Record<number, number> = { 1: 1, 2: 1, 3: 0, 4: 1 };

const flameNames = Array.from({ length: MAX_FLAMES }, (_, i) => `fx.uHzP${i}`).join(', ');
const flameBlocks = /* wgsl */ `
  let flames = array<vec4<f32>, ${MAX_FLAMES}>(${flameNames});
  for (var fi = 0; fi < ${MAX_FLAMES}; fi++) {
    let f = flames[fi];
    if (f.w > 0.0) {
      let q = (uv - f.xy) / f.w * vec2<f32>(fx.uHzA.x, fx.uHzA.y);
      let h = -q.y;
      let wd = 0.3 + 0.2 * max(h, 0.0);
      let colm = exp(-(q.x * q.x) / (wd * wd)) * smoothstep(0.2, 0.95, h) * (1.0 - smoothstep(1.7, 3.4, h));
      let m = colm * smoothstep(f.z - 0.35, f.z + 0.05, z);
      if (m > 0.002) {
        let w1 = sin(q.y * 11.0 + t * 9.0 + sin(q.x * 9.0 + t * 2.3) * 1.4);
        let w2 = sin(q.x * 13.0 - t * 6.1 + q.y * 7.0);
        off += vec2<f32>(w1 * 0.75 + w2 * 0.35, (w2 * 0.4 + w1 * 0.15) * fx.uHzA.y) * m * f.w;
        mSum += m;
      }
    }
  }`;

const HAZE_WGSL = /* wgsl */ `
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let base = pt_gScene(uv);
  if (fx.uHz.y < 0.5) {
    return base;
  }
  let z = giLinZ(uv);
  let t = fx.uHz.x;
  var off = vec2<f32>(0.0);
  var mSum = 0.0;
${flameBlocks}
  if (mSum <= 0.002) {
    return base;
  }
  let c = tap_gScene(uv + off * fx.uHz.z);
  // debug view (haze13Dbg=1): the haze mask in red
  return select(c, vec4<f32>(c.rgb + vec3<f32>(min(mSum, 1.0), 0.0, 0.0), c.a), fx.uHz.w > 0.5);
}
`;

export class HeatHazeEffect extends PostEffect {
  readonly uniforms_ = new UniformGroup({
    // (look time, flame count on screen, amplitude, debug)
    uHz: { value: new Float32Array(4), type: 'vec4<f32>' },
    // (aspect w/h, uv y sign: +1 = uv y grows down, unused, unused)
    uHzA: { value: new Float32Array([1.78, 1, 0, 0]), type: 'vec4<f32>' },
    ...Object.fromEntries(Array.from({ length: MAX_FLAMES }, (_, i) => [`uHzP${i}`, { value: new Float32Array(4), type: 'vec4<f32>' }])),
  });

  /** ink / wipe / preset gate (snaps to 0, eases back) */
  private gate = 0;
  private readonly clip = new Float32Array(4);

  constructor(private readonly ink: { activePresetId?: number } | null) {
    super();
  }

  tickGate(dt: number): void {
    const preset = PRESET_SCALE[this.ink?.activePresetId ?? 1] ?? 1;
    const open = INK_STATE.wipe >= 1.19 && INK_STATE.mix <= 0.02 && INK_STATE.selective <= 0.01 && preset > 0;
    if (!open) this.gate = 0;
    else if (dt <= 0) this.gate = 1;
    else this.gate += (1 - this.gate) * (1 - Math.exp(-dt / 0.35));
  }

  private _sync(session: RenderSession): void {
    const u = this.uniforms_.uniforms as Record<string, Float32Array>;
    if (this.gate <= 1e-4) {
      const uHz = u.uHz;
      if (uHz[1] !== 0 || uHz[2] !== 0) {
        uHz[1] = 0;
        uHz[2] = 0;
        this.uniforms_.update();
      }
      return;
    }
    const cam = session.view3d.camera;
    const vp = cam.viewProjection.elements;
    const W = Math.max(1, session.view3d.width ?? 16);
    const H = Math.max(1, session.view3d.height ?? 9);
    const project = (x: number, y: number, z: number): Float32Array => {
      const c = this.clip;
      c[0] = vp[0] * x + vp[4] * y + vp[8] * z + vp[12];
      c[1] = vp[1] * x + vp[5] * y + vp[9] * z + vp[13];
      c[2] = vp[2] * x + vp[6] * y + vp[10] * z + vp[14];
      c[3] = vp[3] * x + vp[7] * y + vp[11] * z + vp[15];
      return c;
    };
    let n = 0;
    const hgt = HAZE_SOURCES.height;
    for (const p of HAZE_SOURCES.pts) {
      if (n >= MAX_FLAMES) break;
      const a = project(p.x, p.y, p.z);
      if (a[3] < 0.3) continue;
      const ax = a[0] / a[3];
      const ay = a[1] / a[3];
      const w = a[3];
      const b = project(p.x, p.y + hgt, p.z);
      if (b[3] < 0.3) continue;
      const by = b[1] / b[3];
      const sizeUv = Math.abs(by - ay) * 0.5;
      // on screen with margin (the column reaches ~3.4 flame heights up)
      const u0 = ax * 0.5 + 0.5;
      const v0 = 0.5 - ay * 0.5;
      if (u0 < -0.3 || u0 > 1.3 || v0 < -0.2 || v0 - 3.6 * sizeUv > 1.2 || sizeUv < 0.002) continue;
      const slot = u[`uHzP${n}`];
      slot[0] = u0; slot[1] = v0; slot[2] = w; slot[3] = sizeUv;
      n++;
    }
    for (let i = n; i < MAX_FLAMES; i++) {
      const slot = u[`uHzP${i}`];
      slot[0] = 0; slot[1] = 0; slot[2] = 0; slot[3] = 0;
    }
    const amp = 0.022 * DLIGHT13.hazeAmp * this.gate;
    const uHz = u.uHz;
    uHz[0] = HAZE_SOURCES.time; uHz[1] = amp > 0 ? n : 0; uHz[2] = amp; uHz[3] = DBG;
    const uHzA = u.uHzA;
    uHzA[0] = W / H; uHzA[1] = 1; uHzA[2] = 0; uHzA[3] = 0;
    this.uniforms_.update();
  }

  /** Syncs haze uniforms when folded into UberLightingEffect; returns true when at least one flame or debug is active. */
  syncForUber(session: RenderSession, isDungeon: boolean): boolean {
    const active = DLIGHT_RT.haze && isDungeon && HAZE_SOURCES.pts.length > 0 && (this.ink?.activePresetId ?? 1) !== 3;
    if (!active) {
      const uHz = this.uniforms_.uniforms.uHz as Float32Array;
      if (uHz[1] !== 0 || uHz[2] !== 0) {
        uHz[1] = 0;
        uHz[2] = 0;
        this.uniforms_.update();
      }
      return false;
    }
    this._sync(session);
    const uHz = this.uniforms_.uniforms.uHz as Float32Array;
    return uHz[1] > 0.5 || uHz[3] > 0.5;
  }

  override build(graph: RenderGraph, io: EffectIO): void {
    graph.addPass(new GiPass({
      renderer: io.renderer,
      graph,
      label: 'haze13',
      wgsl: HAZE_WGSL,
      reads: [{ name: 'gScene', handle: io.input }],
      depth: graph.sceneDepth,
      uniforms: this.uniforms_,
      writes: io.output,
      onPrepare: (session) => this._sync(session),
    }));
  }
}

const q: URLSearchParams | null = typeof location === 'undefined' ? null : new URLSearchParams(location.search);
const DBG = q?.get('haze13Dbg') === '1' ? 1 : 0;
let effect: HeatHazeEffect | null = null;

const hazeWanted = (ink: { activePresetId?: number } | null): boolean => {
  const cam = (globalThis as { __sunlitCam?: { zone?: string } }).__sunlitCam;
  return DLIGHT_RT.haze && cam?.zone === 'dungeon' && HAZE_SOURCES.pts.length > 0 && (ink?.activePresetId ?? 1) !== 3;
};

/**
 * main.ts wiring: splices the haze before the depth of field (postAnchor 'dof') or else before the bloom.
 * Off (`haze13=0`, no dlight13, slice=0): the list comes back unchanged.
 */
export function withHeatHaze(passes: Pass3D[]): Pass3D[] {
  if (!DLIGHT13.haze) return passes;
  const uber = PERF14.uberPost
    ? (passes.find((p) => 'attachHeatHaze' in (p as object)) as unknown as { attachHeatHaze: (fx: HeatHazeEffect) => void } | undefined)
    : undefined;
  if (!effect) {
    const ink = (passes.find((p) => 'activePresetId' in p) as unknown as { activePresetId?: number } | undefined) ?? null;
    const fx = new HeatHazeEffect(ink);
    effect = fx;
    fx.enabled = false;
    if (uber) {
      registerLookTicker((time, dt) => {
        HAZE_SOURCES.time = time;
        fx.tickGate(dt);
      });
    } else {
      // the gate, the shimmer clock and the zone switch (no pass outside the dungeon: one graph rebuild per portal)
      registerLookTicker((time, dt) => {
        HAZE_SOURCES.time = time;
        fx.tickGate(dt);
        const on = hazeWanted(ink);
        if (fx.enabled !== on) fx.enabled = on;
      });
      // runtime A/B (`__dlight13.haze(false)`): applies at once (no pass, no cost)
      onDlightToggle('haze', () => {
        const on = hazeWanted(ink);
        if (fx.enabled !== on) fx.enabled = on;
      });
    }
  }
  if (uber) {
    uber.attachHeatHaze(effect);
    return passes;
  }
  const list = [...passes];
  let at = list.findIndex((p) => (p as unknown as { postAnchor?: string }).postAnchor === 'dof');
  if (at < 0) at = list.findIndex((p) => p instanceof BloomEffect);
  list.splice(at < 0 ? Math.max(0, list.length - 1) : at, 0, effect);
  return list;
}
