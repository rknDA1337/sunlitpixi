import { Container3D, PostEffect, type ColorHandle, type EffectIO, type RenderGraph } from '@pixi/3d';
import { normalOutput } from '@pixi/3d/extras';
import { UniformGroup } from 'pixi.js';
import { MultiPass } from '../post/MultiPass';
import { findSun, sunShadowSlot } from './giSun';
import { GI_BLUR, GI_COMMON, GI_COMPOSITE, GI_CONTACT_AO, GI_CONTACT_BLUR, GI_NORMAL_REAL, GI_PREP, GI_PROBE_DBG, GI_TRACE } from './sunlitGiWgsl';
import { PROBE_LOOKUP_WGSL } from './probes/probeGrid';
import { giProbeAtlas } from './probes/SunlitProbeBakery';
import { INK_STATE } from '../inkMask';
import { getLookTime } from '../lookClock';
import { CLOUD_DRIFT } from '../materials';
import { LIGHTS, SUN_DIR, TOON_FILL, lin } from '../palette';
import { PERF14 } from '../perf14Flag';
import { CONTACT_AO } from '../pbr/slicePasses';
import { SLICE } from '../pbr/sliceFlag';

/**
 * SunlitGiEffect (owner: lighting, M1; docs/lighting-plan.md). A post effect placed after the outline pass and
 * before bloom, on linear HDR light: stylized GTAO, screen-space sun shadows for grass and fine detail, and one
 * bounce of coloured light. Four fullscreen passes (three at half resolution); see sunlitGiWgsl.ts.
 * Not in the pass list while the mode is 'off' (index.ts), so off costs nothing.
 */
export type GiMode =
  | 'off' | 'full' | 'ao' | 'bounce' | 'aoOnly' | 'sunOnly' | 'dbgVis' | 'dbgBounce'
  | 'dbgProbeVis' | 'dbgProbeBounce' | 'dbgProbeEscape';

/** (aoK, sunK, bounceK, debug view) per mode. */
const MODE_K: Record<Exclude<GiMode, 'off'>, [number, number, number, number]> = {
  full: [0.85, 0.65, 1.0, 0],
  ao: [0.85, 0.65, 0, 0],
  bounce: [0, 0, 1.0, 0],
  dbgVis: [0.85, 0.65, 1.0, 3],
  aoOnly: [0.85, 0, 0, 0],
  sunOnly: [0, 0.65, 0, 0],
  dbgBounce: [0, 0, 1.0, 2],
  // M2 probe atlases at the surface (world position + 0.5 m along the normal): visibility for the surface normal
  // relative to open ground, bounce for the surface normal (x2), escape fraction (red where the probe was not traced)
  dbgProbeVis: [0.85, 0.65, 1.0, 4],
  dbgProbeBounce: [0.85, 0.65, 1.0, 5],
  dbgProbeEscape: [0.85, 0.65, 1.0, 6],
};

/**
 * GI strength per colour preset: 1 Sunlit Ink 1, 2 Crisp 0.75, 3 Ink Sketchbook 0 (no GI: its line density must not
 * change, look-dev's edge-density check), 4 Anime 1.1. The trailer's ink picture is scaled by the ink mask instead.
 */
const PRESET_SCALE: Record<number, number> = { 1: 1, 2: 0.75, 3: 0, 4: 1.1 };

/** (light-9, wave 9 item 3) Defaults of uE / uE2 (see the uniforms); dev: `__sunlitLook.giEmis([...])`, `giB2([...])`. */
export const GI9_E: [number, number, number, number] = [4, 1.2, 1, 8];
export const GI9_E2: [number, number, number, number] = [1, 0.6, 0.7, 0.45];
/**
 * (light-9, wave 9 item 4.3) Stair-tunnel spill: the lantern's light centre in world space (NaveHall.ts TUNNEL_LANTERN
 * x 6.0, y 1.75 - 0.5, z -11.45 + 0.5, + DUNGEON_ORIGIN 0 / -80 / -300) and the radius; then hue shift, amber lift, the
 * south wall's tunnel face z (-11.45 local; its nave face -11.9 is outside). Dev: `__sunlitLook.giSpill([...], [...])`.
 */
export const GI9_SP: [number, number, number, number] = [6.0, -78.75, -310.95, 5.5];
export const GI9_SP2: [number, number, number, number] = [0.55, 0.08, -311.5, 0];

export interface GiInkSource {
  activePresetId: number;
}

export interface GiProducerHandles {
  prep: ColorHandle;
  blur: ColorHandle;
  contactBlur: ColorHandle | null;
  uniforms: UniformGroup;
  isGiActive: () => boolean;
  isCaoActive: () => boolean;
  onFrame: () => void;
}

/** Patch GI_TRACE bounce accumulators (6-tap disk + 8-tap emis ring) to f16 ALU while keeping horizons/depths f32. */
const GI_TRACE_F16 = GI_TRACE
  .replace(
    `      var acc = vec3<f32>(0.0);`,
    `      var acc = v3h(0.0);`,
  )
  .replace(
    `        var Ls = tapl_gPrep(min(su, vec2<f32>(1.0) - (1.5 * exp2(lod)) / hs), lod).yzw;
        Ls *= min(1.0, 3.0 / max(dot(Ls, GI_LUM), 0.0001));
        acc += Ls * (cR * A / (GI_PI * d2 + A));`,
    `        var Ls = v3h(tapl_gPrep(min(su, vec2<f32>(1.0) - (1.5 * exp2(lod)) / hs), lod).yzw);
        Ls *= f16_t(min(1.0, 3.0 / max(dot(vec3<f32>(Ls), GI_LUM), 0.0001)));
        acc += Ls * f16_t(cR * A / (GI_PI * d2 + A));`,
  )
  .replace(
    `      G = acc * fx.uK.z / max(Eeff, vec3<f32>(0.02))`,
    `      G = vec3<f32>(acc) * fx.uK.z / max(Eeff, vec3<f32>(0.02))`,
  )
  .replace(
    `      var accE = vec3<f32>(0.0);`,
    `      var accE = v3h(0.0);`,
  )
  .replace(
    `        let Ls = tapl_gPrep(min(su, vec2<f32>(1.0) - (1.5 * exp2(lodE)) / hs), lodE).yzw;
        let lL = dot(Ls, GI_LUM);
        let Lg = Ls * smoothstep(thr, thr * 1.6, lL) * min(1.0, fx.uE.w / max(lL, 0.0001));
        accE += Lg * (cR * Ae / (GI_PI * d2 + Ae));`,
    `        let Ls = tapl_gPrep(min(su, vec2<f32>(1.0) - (1.5 * exp2(lodE)) / hs), lodE).yzw;
        let lL = dot(Ls, GI_LUM);
        let Lg = v3h(Ls * smoothstep(thr, thr * 1.6, lL) * min(1.0, fx.uE.w / max(lL, 0.0001)));
        accE += Lg * f16_t(cR * Ae / (GI_PI * d2 + Ae));`,
  )
  .replace(
    `      var Ge = accE * (fx.uE.z * fx.uK.z)`,
    `      var Ge = vec3<f32>(accE) * (fx.uE.z * fx.uK.z)`,
  );

/** Patch GI_BLUR 3x3 box accumulator to f16 ALU while keeping plane-distance weights f32. */
const GI_BLUR_F16 = GI_BLUR
  .replace(
    `  var acc = vec4<f32>(0.0);`,
    `  var acc = v4h(0.0);`,
  )
  .replace(
    `      acc += pt_gTrace(su) * w;`,
    `      acc += v4h(pt_gTrace(su)) * f16_t(w);`,
  )
  .replace(
    `  let g = acc / max(ws, 0.0001);`,
    `  let g = vec4<f32>(acc) / max(ws, 0.0001);`,
  );

export class SunlitGiEffect extends PostEffect {
  readonly uniforms_ = new UniformGroup({
    uSunW: { value: new Float32Array([SUN_DIR[0], SUN_DIR[1], SUN_DIR[2], -1]), type: 'vec4<f32>' },
    uSunCol: { value: new Float32Array(4), type: 'vec4<f32>' },
    uSkyM: { value: new Float32Array(TOON_FILL.meadow.sky), type: 'vec4<f32>' },
    uGndM: { value: new Float32Array(TOON_FILL.meadow.ground), type: 'vec4<f32>' },
    uSkyD: { value: new Float32Array(TOON_FILL.dungeon.sky), type: 'vec4<f32>' },
    uGndD: { value: new Float32Array(TOON_FILL.dungeon.ground), type: 'vec4<f32>' },
    uTintM: { value: new Float32Array(4), type: 'vec4<f32>' },
    uTintD: { value: new Float32Array(4), type: 'vec4<f32>' },
    uCloud: { value: new Float32Array([0, 0, CLOUD_DRIFT.scale, 0.34]), type: 'vec4<f32>' },
    uInk: { value: new Float32Array(4), type: 'vec4<f32>' },
    uInkO: { value: new Float32Array([0.5, 0.5, 1, 0]), type: 'vec4<f32>' },
    uK: { value: new Float32Array(MODE_K.full), type: 'vec4<f32>' },
    // (AO radius m, bounce radius m, sun march max length m, sun march base thickness m)
    uR: { value: new Float32Array([0.6, 2.0, 1.0, 0.03]), type: 'vec4<f32>' },
    // (AO contrast power, real normals 1 | depth normals 0, trace noise 3x3 tile 1 | interleaved gradient 0,
    //  AO tap parity lock 1 | 0: light-9 wave 9 item 1, compiled only with the slice + sliceGiTap)
    uR2: { value: new Float32Array([1.6, 1, 1, SLICE.on && SLICE.giTap ? 1 : 0]), type: 'vec4<f32>' },
    // (light-9, wave 9 item 3; slice only) uE = (emissive ring radius m, meadow glow threshold, gain, tap luma cap),
    // uE2 = (2nd bounce gain, dungeon base, bounce gain cap, dungeon glow threshold); read by sunlitGiWgsl.ts EMIS/BOUNCE2
    ...(SLICE.on
      ? {
          uE: { value: new Float32Array(GI9_E), type: 'vec4<f32>' as const },
          uE2: { value: new Float32Array(GI9_E2), type: 'vec4<f32>' as const },
          // (light-9, item 4.3) uSp = (tunnel lantern world xyz, radius m), uSp2 = (hue shift, amber lift, south-wall z, -)
          uSp: { value: new Float32Array(GI9_SP), type: 'vec4<f32>' as const },
          uSp2: { value: new Float32Array(GI9_SP2), type: 'vec4<f32>' as const },
        }
      : {}),
    ...(PERF14.foldSsao
      ? {
          uCaoA: { value: new Float32Array([CONTACT_AO.radius, CONTACT_AO.bias, 0, CONTACT_AO.power]), type: 'vec4<f32>' as const },
          uCaoB: {
            value: new Float32Array([
              CONTACT_AO.maxDistance,
              CONTACT_AO.samples,
              CONTACT_AO.fadeDistance?.[0] ?? 0,
              CONTACT_AO.fadeDistance?.[1] ?? 0,
            ]),
            type: 'vec4<f32>' as const,
          },
          uCaoC: { value: new Float32Array([CONTACT_AO.blurStep, 0, 0, 0]), type: 'vec4<f32>' as const },
        }
      : {}),
  });
  /** Trace and blur read the scene normal attachment (wave 5: real normals instead of depth-rebuilt ones). */
  readonly requiredOutputs = [normalOutput];
  private _mode: Exclude<GiMode, 'off'> = 'full';
  /**
   * Shade the opaque picture only (reads the view's opaque colour copy, which the graph then takes each frame:
   * one full-res copy + its mips). Off: GI multiplies the final picture, transparents included. Set before build.
   * OFF by default: the copy ends the MSAA scene pass early (+0.5 ms F1, +1.1 ms F4, +0.6 ms F6 at 2560x1440,
   * bench-07). The dungeon rule in the composite stands in for it.
   */
  opaqueSplit = false;

  constructor(
    private readonly sunRoot: Container3D,
    private readonly ink: GiInkSource | null,
  ) {
    super();
    const u = this.uniforms_.uniforms as Record<string, Float32Array>;
    const sun = lin(LIGHTS.meadow.sunColor);
    const k = LIGHTS.meadow.sunIntensity;
    u.uSunCol.set([sun[0] * k, sun[1] * k, sun[2] * k, 1]);
    // meadow darkening tint = the toon shadow band over the lit band (sky fill / sun): a blade shadow or contact
    // darkening at full strength lands exactly on the colour of a shadow-map shadow, never darker or greyer
    const sky = TOON_FILL.meadow.sky;
    u.uTintM.set([(sky[0] * sky[3]) / (sun[0] * k), (sky[1] * sky[3]) / (sun[1] * k), (sky[2] * sky[3]) / (sun[2] * k), 0]);
    // dungeon: indigo with the same lightness as the meadow tint (a darker indigo reads grey at partial strength)
    const ind = lin(0x5a66c8);
    u.uTintD.set([ind[0] * 0.9, ind[1] * 0.9, ind[2] * 0.9, 0]);
  }

  get mode(): Exclude<GiMode, 'off'> {
    return this._mode;
  }

  setMode(mode: Exclude<GiMode, 'off'>): void {
    this._mode = mode;
    (this.uniforms_.uniforms.uK as Float32Array).set(MODE_K[mode]);
    this.uniforms_.update();
  }

  /** 1 = the scene's normal output (default), 0 = normals rebuilt from depth (the M1 path; A/B). */
  setRealNormals(k: number): void {
    (this.uniforms_.uniforms.uR2 as Float32Array)[1] = k ? 1 : 0;
    this.uniforms_.update();
  }

  /** 1 = 3x3 tile noise in the trace (default, no bands on grazing ground), 0 = interleaved gradient noise (M1). */
  setAoTile(k: number): void {
    (this.uniforms_.uniforms.uR2 as Float32Array)[2] = k ? 1 : 0;
    this.uniforms_.update();
  }

  /** AO tap parity lock 1 | 0 (only compiled with the slice + sliceGiTap). Dev A/B: `__sunlitLook.giTap`. */
  setTapLock(k: number): void {
    (this.uniforms_.uniforms.uR2 as Float32Array)[3] = k ? 1 : 0;
    this.uniforms_.update();
  }

  /** (light-9) Emissive ring / 2nd bounce values (slice only; null without the slice). Partial arrays keep the rest. */
  setGi9(e?: readonly number[], e2?: readonly number[]): [number[], number[]] | null {
    const u = this.uniforms_.uniforms as Record<string, Float32Array | undefined>;
    if (!u.uE || !u.uE2) return null;
    if (e) u.uE.set(e.slice(0, 4));
    if (e2) u.uE2.set(e2.slice(0, 4));
    this.uniforms_.update();
    return [Array.from(u.uE), Array.from(u.uE2)];
  }

  /** (light-9) Stair-tunnel spill values (slice only; null without the slice). Partial arrays keep the rest. */
  setGiSpill(sp?: readonly number[], sp2?: readonly number[]): [number[], number[]] | null {
    const u = this.uniforms_.uniforms as Record<string, Float32Array | undefined>;
    if (!u.uSp || !u.uSp2) return null;
    if (sp) u.uSp.set(sp.slice(0, 4));
    if (sp2) u.uSp2.set(sp2.slice(0, 4));
    this.uniforms_.update();
    return [Array.from(u.uSp), Array.from(u.uSp2)];
  }

  private _contactAoActive(): boolean {
    return PERF14.foldSsao && SLICE.on && SLICE.ssao && CONTACT_AO.enabled && CONTACT_AO.intensity > 0;
  }

  /** Per frame, before the first GI draw. */
  private _sync(sun: ReturnType<typeof findSun>): void {
    const u = this.uniforms_.uniforms as Record<string, Float32Array>;
    u.uSunW[3] = sunShadowSlot(sun);
    // w = visible (0 / 1); with the slice cascades (light-8, wave 8 item 4): the cascade count, read by giSunVis
    u.uSunCol[3] = sun && sun.visible ? (SLICE.on && SLICE.shadow ? 2 : 1) : 0;
    const t = getLookTime();
    u.uCloud[0] = t * CLOUD_DRIFT.x;
    u.uCloud[1] = t * CLOUD_DRIFT.z;
    u.uInk[0] = INK_STATE.mix;
    u.uInk[1] = INK_STATE.wipe;
    u.uInk[2] = INK_STATE.mode;
    u.uInk[3] = INK_STATE.selective;
    u.uInkO[0] = INK_STATE.originU;
    u.uInkO[1] = INK_STATE.originV;
    u.uInkO[2] = PRESET_SCALE[this.ink?.activePresetId ?? 1] ?? 1;
    if (u.uCaoA) {
      const active = this._contactAoActive();
      u.uCaoA[0] = CONTACT_AO.radius;
      u.uCaoA[1] = CONTACT_AO.bias;
      u.uCaoA[2] = active ? CONTACT_AO.intensity : 0;
      u.uCaoA[3] = CONTACT_AO.power;
      u.uCaoB[0] = CONTACT_AO.maxDistance;
      u.uCaoB[1] = CONTACT_AO.samples;
      u.uCaoB[2] = CONTACT_AO.fadeDistance?.[0] ?? 0;
      u.uCaoB[3] = CONTACT_AO.fadeDistance?.[1] ?? 0;
      u.uCaoC[0] = CONTACT_AO.blurStep;
    }
    this.uniforms_.update();
  }

  /** Builds half-res GI (+ optional ContactAO) producer passes for UberLightingEffect. */
  buildProducerPasses(graph: RenderGraph, io: EffectIO, giGate?: () => boolean): GiProducerHandles {
    const sun = findSun(this.sunRoot);
    const res = 0.5 * io.renderer.resolution;
    const half = { resolution: res, format: 'rgba16float' as const };
    const prep = graph.createColor({ ...half, autoGenerateMipmaps: true, label: 'giPrep' });
    const trace = graph.createColor({ ...half, label: 'giTrace' });
    const blur = graph.createColor({ ...half, label: 'giBlur' });
    const normal = graph.getSceneOutput(normalOutput);
    const common = { renderer: io.renderer, graph, uniforms: this.uniforms_, depth: graph.sceneDepth };
    const isGiActive = (): boolean => (giGate ? giGate() : true);
    const isCaoActive = (): boolean => isGiActive() && this._contactAoActive();
    graph.addPass(new MultiPass({
      ...common, label: 'gi:prep', wgsl: GI_COMMON + GI_PREP,
      reads: [{ name: 'gScene', handle: io.input }],
      writes: prep,
      condition: isGiActive,
    }));
    graph.addPass(new MultiPass({
      ...common, label: 'gi:trace', wgsl: GI_COMMON + GI_NORMAL_REAL + GI_TRACE_F16,
      reads: [{ name: 'gPrep', handle: prep }, { name: 'gNormal', handle: normal }],
      writes: trace,
      condition: isGiActive,
      f16: true,
    }));
    graph.addPass(new MultiPass({
      ...common, label: 'gi:blur', wgsl: GI_COMMON + GI_NORMAL_REAL + GI_BLUR_F16,
      reads: [{ name: 'gTrace', handle: trace }, { name: 'gPrep', handle: prep }, { name: 'gNormal', handle: normal }],
      writes: blur,
      condition: isGiActive,
      f16: true,
    }));
    let contactBlur: ColorHandle | null = null;
    if (PERF14.foldSsao) {
      const contactAo = graph.createColor({ resolution: res, format: 'r8unorm', label: 'giContactAo' });
      contactBlur = graph.createColor({ resolution: res, format: 'r8unorm', label: 'giContactBlur' });
      graph.addPass(new MultiPass({
        ...common, label: 'gi:contactAo', wgsl: GI_COMMON + GI_CONTACT_AO,
        reads: [{ name: 'gNormal', handle: normal }],
        writes: contactAo,
        condition: isCaoActive,
      }));
      graph.addPass(new MultiPass({
        ...common, label: 'gi:contactBlur', wgsl: GI_COMMON + GI_CONTACT_BLUR,
        reads: [{ name: 'gCao', handle: contactAo }],
        writes: contactBlur,
        condition: isCaoActive,
      }));
    }
    return {
      prep,
      blur,
      contactBlur,
      uniforms: this.uniforms_,
      isGiActive,
      isCaoActive,
      onFrame: () => this._sync(sun),
    };
  }

  override build(graph: RenderGraph, io: EffectIO): void {
    const sun = findSun(this.sunRoot);
    const res = 0.5 * io.renderer.resolution;
    const half = { resolution: res, format: 'rgba16float' as const };
    // mips: the bounce reads the light at each sample's footprint
    const prep = graph.createColor({ ...half, autoGenerateMipmaps: true, label: 'giPrep' });
    const trace = graph.createColor({ ...half, label: 'giTrace' });
    const blur = graph.createColor({ ...half, label: 'giBlur' });
    const normal = graph.getSceneOutput(normalOutput);
    const common = { renderer: io.renderer, graph, uniforms: this.uniforms_, depth: graph.sceneDepth };
    graph.addPass(new MultiPass({
      ...common, label: 'gi:prep', wgsl: GI_COMMON + GI_PREP,
      reads: [{ name: 'gScene', handle: io.input }],
      writes: prep,
      onPrepare: () => this._sync(sun),
    }));
    graph.addPass(new MultiPass({
      ...common, label: 'gi:trace', wgsl: GI_COMMON + GI_NORMAL_REAL + GI_TRACE_F16,
      reads: [{ name: 'gPrep', handle: prep }, { name: 'gNormal', handle: normal }],
      writes: trace,
      f16: true,
    }));
    graph.addPass(new MultiPass({
      ...common, label: 'gi:blur', wgsl: GI_COMMON + GI_NORMAL_REAL + GI_BLUR_F16,
      reads: [{ name: 'gTrace', handle: trace }, { name: 'gPrep', handle: prep }, { name: 'gNormal', handle: normal }],
      writes: blur,
      f16: true,
    }));
    let contactBlur: ReturnType<RenderGraph['createColor']> | null = null;
    if (PERF14.foldSsao) {
      const contactAo = graph.createColor({ resolution: res, format: 'r8unorm', label: 'giContactAo' });
      contactBlur = graph.createColor({ resolution: res, format: 'r8unorm', label: 'giContactBlur' });
      graph.addPass(new MultiPass({
        ...common, label: 'gi:contactAo', wgsl: GI_COMMON + GI_CONTACT_AO,
        reads: [{ name: 'gNormal', handle: normal }],
        writes: contactAo,
        condition: () => this._contactAoActive(),
      }));
      graph.addPass(new MultiPass({
        ...common, label: 'gi:contactBlur', wgsl: GI_COMMON + GI_CONTACT_BLUR,
        reads: [{ name: 'gCao', handle: contactAo }],
        writes: contactBlur,
        condition: () => this._contactAoActive(),
      }));
    }
    const contactApplyWgsl = PERF14.foldSsao
      ? /* wgsl */ `  if (fx.uCaoA.z > 0.0) {
    let cq = gr_gCao((i0 + 1.0) / hs);
    let cao = mix(1.0, (cq.w * w00 + cq.z * w10 + cq.x * w01 + cq.y * w11) / wSum, conf);
    C = vec4<f32>(C.rgb * cao, C.a);
    Cop *= cao;
  }
`
      : '';
    graph.addPass(new MultiPass({
      ...common, label: 'gi:composite',
      wgsl: GI_COMMON + PROBE_LOOKUP_WGSL + GI_COMPOSITE.replace('GI_OPQ', this.opaqueSplit ? 'pt_gOpaque(uv).rgb' : 'C.rgb')
        .replace('GI_PROBE_DBG', this.opaqueSplit ? '' : GI_PROBE_DBG)
        .replace('GI_CONTACT_AO_APPLY', contactApplyWgsl),
      reads: [
        { name: 'gScene', handle: io.input }, { name: 'gPrep', handle: prep }, { name: 'gBlur', handle: blur },
        ...(contactBlur ? [{ name: 'gCao', handle: contactBlur }] : []),
        // the probe debug views read the atlas (6 reads at most: the opaque split option goes without it)
        ...(this.opaqueSplit
          ? [{ name: 'gOpaque', handle: io.opaqueColor }]
          : [
              { name: 'gProbe', handle: graph.importColor(() => giProbeAtlas) },
            ]),
      ],
      writes: io.output,
    }));
  }
}
