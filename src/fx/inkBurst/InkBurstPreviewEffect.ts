import { FullscreenPass, PostEffect, type EffectFragment, type EffectIO, type RenderGraph } from '@pixi/3d';
import { UniformGroup } from 'pixi.js';
import { hexToRgba01 } from '../../engine/mathUtils';
import { END_CARD } from '../../look/palette';
import type { InkBurstHook } from './inkBurstConfig';

/**
 * DEV AID ONLY (owner: ink-burst). A stand-in composite that runs AFTER the ink filter, so the burst's mask pass can be
 * checked in captures before look-dev's InkFilterEffect hook exists (and the skeleton of Neon's fallback, plan risk 5).
 * It is never in the shipped pass list: `__sunlit.inkBurst.preview(true)` appends it to the live list at runtime (a GI
 * toggle drops it again). The look is a rough luminance sepia, not Neon's composite; debug mode shows the raw mask.
 */
export class InkBurstPreviewEffect extends PostEffect {
  protected override readonly uniforms = new UniformGroup({
    // (envelope, debug mask, 0, 0)
    uPrev: { value: new Float32Array([0, 0, 0, 0]), type: 'vec4<f32>' },
    uPaper: { value: new Float32Array(hexToRgba01(END_CARD.paper)), type: 'vec4<f32>' },
    uInk: { value: new Float32Array(hexToRgba01(END_CARD.ink)), type: 'vec4<f32>' },
  });

  protected override readonly fragment: EffectFragment = {
    gpu: /* wgsl */ `
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let c = sampleColor(uv);
  if (fx.uPrev.x < 0.001) { return vec4<f32>(c.rgb, 1.0); }
  let m = sampleColor2(uv);
  if (fx.uPrev.y > 0.5) {
    return vec4<f32>(mix(c.rgb * 0.35, vec3<f32>(m.r, m.g, 0.0), clamp(m.r * 2.0, 0.0, 1.0)), 1.0);
  }
  let l = dot(c.rgb, vec3<f32>(0.2126, 0.7152, 0.0722));
  let sep = mix(fx.uPaper.rgb, fx.uInk.rgb, smoothstep(0.15, 0.85, l));
  let k = smoothstep(0.24, 0.58, m.r) * fx.uPrev.x;
  return vec4<f32>(mix(c.rgb, sep, k), 1.0);
}
`,
    gl: /* glsl */ `
vec4 effect(vec2 uv) { return vec4(sampleColor(uv).rgb, 1.0); }
`,
  };

  constructor(private readonly hook: InkBurstHook) {
    super({ stage: 'afterToneMapping' });
  }

  /** envelope 0..1, debug = show the raw mask (R coverage, G warmth). */
  set(envelope: number, debug: boolean): void {
    const p = this.uniforms.uniforms.uPrev as Float32Array;
    p[0] = envelope;
    p[1] = debug ? 1 : 0;
    this.uniforms.update();
  }

  override build(graph: RenderGraph, io: EffectIO): void {
    const mask = this.hook.buildMaskPass(graph, io.renderer);
    graph.addPass(
      new FullscreenPass({
        renderer: io.renderer,
        label: 'InkBurstPreviewEffect',
        fragment: this.fragment,
        uniforms: this.uniforms,
        reads: { color: io.input, color2: mask },
        writes: io.output,
      }),
    );
  }
}
