import { PostEffect, floatRgbFormat, type Container3D, type EffectIO, type RenderGraph, type RenderSession } from '@pixi/3d';
import { normalOutput } from '@pixi/3d/extras';
import { UniformGroup } from 'pixi.js';
import { getBootPrecompileTier, isBootPrecompiling } from '../../engine/bootCompile';
import { INK_STATE } from '../inkMask';
import { lin, POST } from '../palette';
import { PERF14 } from '../perf14Flag';
import { SLICE } from '../pbr/sliceFlag';
import type { MeadowAirEffect, AirProducerHandles } from '../pbr/meadowAir';
import type { SliceShaftEffect, ShaftProducerHandles } from '../pbr/sliceShafts';
import type { GiMode, SunlitGiEffect, GiProducerHandles } from '../gi/SunlitGiEffect';
import type { Refl10Effect, ReflProducerHandles } from '../refl/Refl10Effect';
import { reflOutput } from '../refl/reflOutput';
import type { HeatHazeEffect } from './heatHaze';
import { HAZE_MAX_FLAMES } from './heatHaze';
import { MultiPass } from './MultiPass';
import { buildHalfLitWgsl, buildUberCompositeWgsl } from './uberCompositeWgsl';

export interface UberEngineRef {
  overworldRoot?: Container3D;
  telemetry?: { zone: string };
}

export interface UberInkSource {
  activePresetId: number;
}

export interface UberLightingOptions {
  engine: UberEngineRef;
  ink: UberInkSource | null;
  gi: SunlitGiEffect;
  air: MeadowAirEffect | null;
  shaft: SliceShaftEffect | null;
  refl: Refl10Effect | null;
}

const GI_SPILL =
  SLICE.on &&
  SLICE.giSpill &&
  !(typeof location !== 'undefined' && new URLSearchParams(location.search).get('dngLantern') === '0');

/**
 * UberLightingEffect (Wave 14 Tier-2): combines ContactAO, SunlitGi, MeadowAir, SliceShafts,
 * Refl10, and HeatHaze into ONE full-res `rgba16float` composite pass (`uber:composite`, `f16` ALU)
 * sharing one depth decode, view/world position, and ink wipe mask in registers.
 *
 * Half-res producer passes remain gated per zone and preset (`condition` evaluated every frame so
 * frozen bookmark jumps never leak meadow air into the dungeon or dungeon shafts/refl into the meadow).
 */
export class UberLightingEffect extends PostEffect {
  readonly isUberLighting = true;
  readonly requiredOutputs;

  readonly uniforms_ = new UniformGroup({
    // (giActive, airActive, shaftActive, reflActive)
    uUber: { value: new Float32Array(4), type: 'vec4<f32>' },
    // (hazeActive, contactAoActive, 0, 0)
    uUber2: { value: new Float32Array(4), type: 'vec4<f32>' },
  });

  private readonly engine: UberEngineRef;
  private readonly ink: UberInkSource | null;
  private readonly gi: SunlitGiEffect;
  private readonly air: MeadowAirEffect | null;
  private readonly shaft: SliceShaftEffect | null;
  private readonly refl: Refl10Effect | null;
  private haze: HeatHazeEffect | null = null;
  private giMode: GiMode = 'full';

  constructor(opts: UberLightingOptions) {
    super();
    this.engine = opts.engine;
    this.ink = opts.ink;
    this.gi = opts.gi;
    this.air = opts.air;
    this.shaft = opts.shaft;
    this.refl = opts.refl;
    this.requiredOutputs = [normalOutput, ...(opts.refl ? [reflOutput] : [])];
  }

  attachHeatHaze(fx: HeatHazeEffect): void {
    this.haze = fx;
  }

  setGiMode(m: GiMode): void {
    this.giMode = m;
    if (m !== 'off') this.gi.setMode(m);
  }

  private _isMeadow(): boolean {
    return (this.engine.telemetry?.zone ?? 'meadow') === 'meadow' && this.engine.overworldRoot?.visible !== false;
  }

  private _isDungeon(): boolean {
    return !this._isMeadow();
  }

  private _isPreset3(): boolean {
    return (this.ink?.activePresetId ?? 1) === 3;
  }

  override build(graph: RenderGraph, io: EffectIO): void {
    const isMeadow = () => this._isMeadow();
    const isDungeon = () => this._isDungeon();
    const isPreset3 = () => this._isPreset3();

    const giGate = (): boolean => this.giMode !== 'off' && (!isPreset3() || this.giMode.startsWith('dbg') || isBootPrecompiling());
    const airGate = (): boolean => (isMeadow() || (isBootPrecompiling() && getBootPrecompileTier() !== 2)) && !isPreset3();
    const shaftGate = (): boolean => (isDungeon() || (isBootPrecompiling() && getBootPrecompileTier() !== 1)) && !isPreset3();
    const reflGate = (): boolean => (isDungeon() || (isBootPrecompiling() && getBootPrecompileTier() !== 1)) && !isPreset3() && this.refl !== null && this.refl.mode === 'full';

    const giHandles: GiProducerHandles = this.gi.buildProducerPasses(graph, io, giGate);
    const airHandles: AirProducerHandles | null = this.air ? this.air.buildProducerPasses(graph, io, airGate) : null;
    const shaftHandles: ShaftProducerHandles | null = this.shaft ? this.shaft.buildProducerPasses(graph, io, shaftGate) : null;

    let reflHandles: ReflProducerHandles | null = null;
    if (this.refl) {
      const halfRes = 0.5 * io.renderer.resolution;
      const halfLit = graph.createColor({
        resolution: halfRes,
        format: floatRgbFormat(io.renderer),
        label: 'uberHalfLit',
      });
      const halfLitGate = (): boolean => reflGate() && (INK_STATE.mix < 0.995 || isBootPrecompiling());
      const halfLitReads = [
        { name: 'gScene', handle: io.input },
        { name: 'gBlur', handle: giHandles.blur },
        ...(giHandles.contactBlur ? [{ name: 'gCao', handle: giHandles.contactBlur }] : []),
        ...(shaftHandles ? [{ name: 'gShaft', handle: shaftHandles.shaft }] : []),
      ];
      const halfLitGroups: Record<string, UniformGroup> = {
        uGi: giHandles.uniforms,
        ...(shaftHandles ? { uSh: shaftHandles.uniforms } : {}),
      };
      graph.addPass(new MultiPass({
        renderer: io.renderer,
        graph,
        label: 'uber:halfLit',
        wgsl: buildHalfLitWgsl({
          hasContactAo: Boolean(giHandles.contactBlur),
          hasShafts: Boolean(shaftHandles),
          giSpill: GI_SPILL,
        }),
        reads: halfLitReads,
        depth: graph.sceneDepth,
        uniforms: this.uniforms_,
        uniformGroups: halfLitGroups,
        writes: halfLit,
        condition: halfLitGate,
        f16: true,
      }));
      reflHandles = this.refl.buildProducerPasses(graph, io, halfLit, halfRes, reflGate);
    }

    const hasNormal = graph.hasSceneOutput(normalOutput);
    const hasContactAo = Boolean(giHandles.contactBlur);
    const baseReads = [
      { name: 'gScene', handle: io.input },
      { name: 'gPrep', handle: giHandles.prep },
      { name: 'gBlur', handle: giHandles.blur },
      ...(giHandles.contactBlur ? [{ name: 'gCao', handle: giHandles.contactBlur }] : []),
    ];
    const normalRead = hasNormal ? [{ name: 'gNormal', handle: graph.getSceneOutput(normalOutput) }] : [];
    const reflInkM = lin(POST.outlineColor);
    const reflInkD = lin(POST.outlineColorDungeon);

    const syncAll = (session: RenderSession): void => {
      // Always sync GI uniforms so ubInkMask reads live uGi.uInk / uGi.uInkO even when giMode === 'off'.
      giHandles.onFrame();
      airHandles?.onFrame();
      shaftHandles?.onFrame();
      reflHandles?.onFrame();
      const hazeOn = this.haze ? this.haze.syncForUber(session, isDungeon()) : false;

      const u1 = this.uniforms_.uniforms.uUber as Float32Array;
      const u2 = this.uniforms_.uniforms.uUber2 as Float32Array;
      u1[0] = giHandles.isGiActive() ? 1 : 0;
      u1[1] = airHandles && airGate() ? 1 : 0;
      u1[2] = shaftHandles && shaftHandles.isShaftActive() ? 1 : 0;
      u1[3] = reflHandles && reflGate() ? 1 : 0;
      u2[0] = hazeOn ? 1 : 0;
      u2[1] = giHandles.isCaoActive() ? 1 : 0;
      this.uniforms_.update();
    };

    // Split into two mutually exclusive zone-gated passes so Meadow (Tier 1) only compiles GI + Air (~16 KB WGSL)
    // and Dungeon shaders (Shafts + Refl + Haze) defer cleanly to Tier 2.
    const meadowGate = (): boolean => (isBootPrecompiling() ? getBootPrecompileTier() !== 2 : isMeadow());
    const dungeonGate = (): boolean => (isBootPrecompiling() ? getBootPrecompileTier() === 2 : isDungeon());

    const meadowReads = [
      ...baseReads,
      ...(airHandles
        ? [
            { name: 'gAir', handle: airHandles.air },
            { name: 'gWide', handle: airHandles.wide },
          ]
        : []),
      ...normalRead,
    ];
    const meadowGroups: Record<string, UniformGroup> = {
      uGi: giHandles.uniforms,
      ...(airHandles ? { uAir: airHandles.uniforms } : {}),
    };
    graph.addPass(new MultiPass({
      renderer: io.renderer,
      graph,
      label: 'uber:meadow',
      wgsl: buildUberCompositeWgsl({
        hasContactAo,
        hasAir: Boolean(airHandles),
        hasShafts: false,
        hasRefl: false,
        hasHaze: false,
        hasNormal,
        giSpill: false,
        hazeMaxFlames: HAZE_MAX_FLAMES,
        reflInkM,
        reflInkD,
      }),
      reads: meadowReads,
      depth: graph.sceneDepth,
      uniforms: this.uniforms_,
      uniformGroups: meadowGroups,
      writes: io.output,
      condition: meadowGate,
      onPrepare: syncAll,
      f16: PERF14.f16,
    }));

    const dungeonReads = [
      ...baseReads,
      ...(shaftHandles ? [{ name: 'gShaft', handle: shaftHandles.shaft }] : []),
      ...(reflHandles
        ? [
            { name: 'gRes', handle: reflHandles.res },
            { name: 'gRefl', handle: graph.getSceneOutput(reflOutput) },
          ]
        : []),
      ...normalRead,
    ];
    const dungeonGroups: Record<string, UniformGroup> = {
      uGi: giHandles.uniforms,
      ...(shaftHandles ? { uSh: shaftHandles.uniforms } : {}),
      ...(reflHandles ? { uRf: reflHandles.uniforms } : {}),
      ...(this.haze ? { uHz: this.haze.uniforms_ } : {}),
    };
    graph.addPass(new MultiPass({
      renderer: io.renderer,
      graph,
      label: 'uber:dungeon',
      wgsl: buildUberCompositeWgsl({
        hasContactAo,
        hasAir: false,
        hasShafts: Boolean(shaftHandles),
        hasRefl: Boolean(reflHandles),
        hasHaze: Boolean(this.haze),
        hasNormal,
        giSpill: GI_SPILL,
        hazeMaxFlames: HAZE_MAX_FLAMES,
        reflInkM,
        reflInkD,
      }),
      reads: dungeonReads,
      depth: graph.sceneDepth,
      uniforms: this.uniforms_,
      uniformGroups: dungeonGroups,
      writes: io.output,
      condition: dungeonGate,
      onPrepare: syncAll,
      f16: PERF14.f16,
    }));
  }
}
