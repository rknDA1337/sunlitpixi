import {
  BackgroundPass,
  BlendedRefractionPass,
  CopyDepthPass,
  CopyOpaquePass,
  DepthClearPass,
  OpaqueRenderPass,
  OutputPass,
  PostEffect,
  RenderGraph,
  TransmissionRenderPass,
  TransparentRenderPass,
  assertFloatRenderable,
  collectSceneOutputs,
  isResolvableFormat,
  type ColorHandle,
  type DefaultGraph3DOptions,
  type DepthHandle,
  type EffectIO,
  type GraphRenderPass,
  type Pass3D,
  type PassContext,
  type RenderSession,
} from '@pixi/3d';
import { RendererType, type Renderer, type Texture } from 'pixi.js';
import { BloomEffect } from '@pixi/3d/extras';
import { HiZPass } from '../look/hiz/HiZPass';
import { PERF14 } from '../look/perf14Flag';
import { PERF15 } from '../look/perf15Flag';
import { TaaEffect } from '../look/post/TaaEffect';
import { InkFilterEffect } from '../shaders/inkFilterEffect';
import { WaterSsrPass } from '../world/meadow/stream/waterSsrPass';
import { AA } from './aaFlag';
import { CanopyDepthPrePass, DepthPrePass } from './depthPrepass';

export interface SunlitGraphHooks {
  shouldRunRefraction?: (session: RenderSession) => boolean;
  shouldRunWaterSsr?: (session: RenderSession) => boolean;
  shouldRunSceneHiZ?: (session: RenderSession) => boolean;
}

const sceneHiZHandles = new WeakMap<RenderGraph, ColorHandle>();

export function getSceneHiZHandle(graph: RenderGraph): ColorHandle | null {
  return sceneHiZHandles.get(graph) ?? null;
}

function assertPostEffects(
  renderer: Renderer,
  beforeToneMapping: readonly Pass3D[],
  afterToneMapping: readonly Pass3D[],
): void {
  for (const pass of [...beforeToneMapping, ...afterToneMapping]) {
    if (!(pass instanceof PostEffect)) {
      throw new Error(
        `${pass.constructor.name}: the '${pass.stage}' stage is reserved for PostEffect subclasses (extend PostEffect, or use a scene stage).`,
      );
    }
  }
  if (beforeToneMapping.length > 0) {
    assertFloatRenderable(renderer as never, `View3D, for the float scene that ${beforeToneMapping[0].constructor.name} reads`);
  }
}

function addShadowPass(graph: RenderGraph, renderer: Renderer): DepthHandle {
  let shadowPass: GraphRenderPass & { renderTarget: { depthStencilTexture: Texture } };
  const shadowMapHandle = graph.importDepth(() => shadowPass.renderTarget.depthStencilTexture);
  const view3dPipe = (renderer.renderPipes as unknown as {
    view3d: { createShadowPass(opts: { shadowMapHandle: DepthHandle }): typeof shadowPass };
  }).view3d;
  shadowPass = view3dPipe.createShadowPass({ shadowMapHandle });
  graph.addPass(shadowPass);
  return shadowMapHandle;
}

/**
 * Custom View3D RenderGraph builder matching `@pixi/3d`'s `createDefaultGraph3D` with Wave 14 Hi-Z pyramids,
 * half-res water SSR (`opaqueHiZ` + `WaterSsrPass`), and `sceneHiZ` before `beforeToneMapping` post passes.
 */
export function createSunlitGraph3D(
  renderer: Renderer,
  options: DefaultGraph3DOptions,
  hooks?: SunlitGraphHooks,
): RenderGraph {
  const enabled = options.passes?.filter((p) => p.enabled) ?? [];
  const beforeOpaque = enabled.filter((p) => p.stage === 'beforeOpaque');
  const afterOpaque = enabled.filter((p) => p.stage === 'afterOpaque');
  const afterTransparent = enabled.filter((p) => p.stage === 'afterTransparent');
  const beforeToneMapping = enabled.filter((p) => p.stage === 'beforeToneMapping');
  const afterToneMapping = enabled.filter((p) => p.stage === 'afterToneMapping');
  assertPostEffects(renderer, beforeToneMapping, afterToneMapping);

  const sceneIsLinear = beforeToneMapping.length > 0;
  const toneMapping = options.toneMapping;
  const outputToneMapping = sceneIsLinear && toneMapping !== 'custom' ? toneMapping : undefined;
  const sceneOutputs = collectSceneOutputs(options.passes ?? [], options.sceneOutputs);
  const effectCount = beforeToneMapping.length + afterToneMapping.length;
  const composite = (options.composite ?? false) || effectCount > 0 || sceneOutputs.length > 0;
  const outputStep = outputToneMapping || (composite && effectCount === 0) ? (['outputPass'] as const) : [];
  const chain: ReadonlyArray<Pass3D | 'outputPass'> = [
    ...beforeToneMapping,
    ...outputStep,
    ...afterToneMapping,
  ];
  const firstStep = chain[0];
  const sceneColorNeedsMips = firstStep instanceof PostEffect && firstStep.inputMips;
  const antialias =
    renderer.view.antialias && sceneOutputs.every((output) => isResolvableFormat(renderer as never, output.format));

  const graph = new RenderGraph({
    globalTextureBindings: options.globalTextureBindings,
    defaultColor: (s) => s.defaultTarget.colorTexture,
    defaultDepth: (s) => s.defaultTarget.depthStencilTexture!,
    sceneColor: composite
      ? {
          antialias,
          autoGenerateMipmaps: sceneColorNeedsMips,
          format: sceneIsLinear ? 'rgba16float' : undefined,
          label: 'sceneColor',
        }
      : undefined,
    sceneDepth: composite
      ? {
          antialias,
          label: 'sceneDepth',
        }
      : undefined,
    sceneOutputs,
  });

  const opaqueColorHandle = graph.createColor({
    autoGenerateMipmaps: true,
    label: 'opaqueColorCopy',
  });
  const opaqueDepthHandle = graph.createDepth({ label: 'opaqueDepthCopy' });
  const ctx: PassContext = {
    renderer: renderer as never,
    opaqueColor: opaqueColorHandle,
    opaqueDepth: opaqueDepthHandle,
  };

  addShadowPass(graph, renderer);
  for (const pass of beforeOpaque) pass.build(graph, ctx);

  if (PERF15.zPrepass && renderer.type === RendererType.WEBGPU && AA.mode !== 'msaa') {
    graph.addPass(new DepthPrePass(renderer as EffectIO['renderer']));
    graph.addPass(new CanopyDepthPrePass(renderer as EffectIO['renderer']));
  }

  graph.addPass(new DepthClearPass({
    renderer: renderer as never,
    attachedOutputs: sceneOutputs,
  }));
  graph.addPass(new BackgroundPass({
    renderer: renderer as never,
    attachedOutputs: sceneOutputs,
  }));
  graph.addPass(new OpaqueRenderPass({
    renderer: renderer as never,
    attachedOutputs: sceneOutputs,
  }));

  for (const pass of afterOpaque) pass.build(graph, ctx);

  graph.addPass(new CopyDepthPass({
    renderer: renderer as never,
    opaqueDepthHandle,
  }));
  graph.addPass(new CopyOpaquePass({
    renderer: renderer as never,
    opaqueColorHandle,
  }));

  if (PERF14.hiz) {
    const opaqueHiZ = new HiZPass({
      renderer,
      graph,
      depthHandle: opaqueDepthHandle,
      label: 'opaqueHiZ',
      condition: (session) => PERF14.hiz && (hooks?.shouldRunWaterSsr?.(session) ?? true),
    });
    graph.addPass(opaqueHiZ);
    graph.addPass(new WaterSsrPass({
      renderer,
      graph,
      opaqueColorHandle,
      opaqueDepthHandle,
      opaqueHiZHandle: opaqueHiZ.handle,
      condition: (session) => PERF14.hiz && (hooks?.shouldRunWaterSsr?.(session) ?? true),
    }));
  }

  graph.addPass(new TransmissionRenderPass({
    renderer: renderer as never,
    opaqueColorHandle,
    attachedOutputs: sceneOutputs,
  }));

  const blendedRefraction = new BlendedRefractionPass({
    renderer: renderer as never,
    opaqueColorHandle,
    opaqueDepthHandle,
  });
  if (hooks?.shouldRunRefraction) {
    const origCond = blendedRefraction.condition.bind(blendedRefraction);
    const shouldRunRefr = hooks.shouldRunRefraction;
    blendedRefraction.condition = (session) => origCond(session) && shouldRunRefr(session);
  }
  graph.addPass(blendedRefraction);

  graph.addPass(new TransparentRenderPass({
    renderer: renderer as never,
    attachedOutputs: sceneOutputs,
  }));

  for (const pass of afterTransparent) pass.build(graph, ctx);

  if (PERF14.hiz) {
    const sceneHiZ = new HiZPass({
      renderer,
      graph,
      depthHandle: graph.sceneDepth,
      label: 'sceneHiZ',
      condition: (session) => PERF14.hiz && (hooks?.shouldRunSceneHiZ?.(session) ?? true),
    });
    graph.addPass(sceneHiZ);
    sceneHiZHandles.set(graph, sceneHiZ.handle);
  }

  let input = graph.sceneColor;
  for (let i = 0; i < chain.length; i++) {
    const step = chain[i];
    const next = chain[i + 1];
    const canDirectTaa =
      PERF15.taaOpt &&
      renderer.type === RendererType.WEBGPU &&
      step instanceof TaaEffect &&
      next !== undefined &&
      next !== 'outputPass' &&
      !(next instanceof BloomEffect) &&
      !(next instanceof InkFilterEffect);
    if (canDirectTaa) {
      input = step.buildDirect(graph, { renderer: renderer as EffectIO['renderer'], input });
      continue;
    }
    const output =
      next === undefined
        ? null
        : graph.createColor({
            autoGenerateMipmaps: next !== 'outputPass' && (next as PostEffect).inputMips,
            format: outputToneMapping && i >= beforeToneMapping.length ? 'rgba8unorm' : undefined,
            label: 'effectChain',
          });
    if (step === 'outputPass') {
      graph.addPass(new OutputPass({
        renderer: renderer as never,
        source: input,
        toneMapping: outputToneMapping,
        writes: output,
      }));
    } else {
      (step as PostEffect).build(graph, {
        ...ctx,
        input,
        output,
      } as EffectIO);
    }
    if (output) input = output;
  }

  graph.compile();
  return graph;
}
