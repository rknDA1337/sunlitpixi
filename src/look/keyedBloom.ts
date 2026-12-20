import { FullscreenPass, type ColorHandle, type EffectFragment, type EffectIO, type RenderGraph } from '@pixi/3d';
import { BloomEffect } from '@pixi/3d/extras';
import type { UniformGroup } from 'pixi.js';
import { INK_LINE_KEY } from './inkLineKey';

/**
 * Bloom that leaves the ink-picture line key alone (owner: look-dev, wave 6; see src/look/inkLineKey.ts). The stock
 * BloomEffect adds the glow to every pixel; next to a strong glow (a lantern, the pulse crest) the glow puts red and
 * green into the key pixels (red and green exactly 0) and the ink filter loses the key in a wide disc. This subclass
 * swaps only the last pass (bloom:combine): on key pixels it adds no glow. Key pixels show only paper or ink in the ink
 * picture, so nothing visible changes there; all other pixels get the stock glow. Same gate as the ink filter.
 * Built from the stock passes through the public graph calls (createColor, addPass).
 */
const k = INK_LINE_KEY;
const f = (v: number) => v.toFixed(4);
const KEYED_COMBINE: EffectFragment = {
  gpu: /* wgsl */ `
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let base = sampleColor(uv);
  let kB = max(base.b, 0.0001);
  let key = (1.0 - smoothstep(${f(k.gateLo)}, ${f(k.gateHi)}, max(base.r, base.g) / kB)) * smoothstep(${f(k.floorLo)}, ${f(k.floorHi)}, base.b);
  return vec4<f32>(base.rgb + sampleColor2(uv).rgb * fx.uBloomCombine.x * (1.0 - key * fx.uBloomCombine.y), base.a);
}
`,
  gl: /* glsl */ `
vec4 effect(vec2 uv) {
  vec4 base = sampleColor(uv);
  float kB = max(base.b, 0.0001);
  float key = (1.0 - smoothstep(${f(k.gateLo)}, ${f(k.gateHi)}, max(base.r, base.g) / kB)) * smoothstep(${f(k.floorLo)}, ${f(k.floorHi)}, base.b);
  return vec4(base.rgb + sampleColor2(uv).rgb * uBloomCombine.x * (1.0 - key * uBloomCombine.y), base.a);
}
`,
};

export interface FusedBloomData {
  sceneInput: ColorHandle;
  replacedOutput: ColorHandle;
  up0: ColorHandle;
}

export class KeyedBloomEffect extends BloomEffect {
  private _fusedWithInk = false;
  private _inkEnabled: (() => boolean) | null = null;
  private _fused: FusedBloomData | null = null;

  constructor(...args: ConstructorParameters<typeof BloomEffect>) {
    super(...args);
    this.keyed = true;
    // dev A/B: __sunlitLook.keyedBloom(false) = the stock combine (glow on key pixels too)
    const g = globalThis as unknown as { __sunlitLook?: Record<string, unknown> };
    g.__sunlitLook = {
      ...(g.__sunlitLook ?? {}),
      keyedBloom: (on?: boolean) => {
        if (on !== undefined) this.keyed = on;
        return this.keyed;
      },
    };
  }

  /** Links bloom combine to InkFilterEffect so bloom:combine is skipped and folded into InkFilterEffect. */
  setFusedWithInk(on: boolean, inkEnabled?: () => boolean): void {
    this._fusedWithInk = on;
    this._inkEnabled = inkEnabled ?? null;
  }

  getCombineUniforms(): UniformGroup {
    return (this as unknown as { _combineUniforms: UniformGroup })._combineUniforms;
  }

  getFusedFor(expectedInput: ColorHandle): FusedBloomData | null {
    return this._fused && this._fused.replacedOutput === expectedInput ? this._fused : null;
  }

  /** true: no glow on line-key pixels (default); false: the stock combine. */
  get keyed(): boolean {
    return ((this as unknown as { _combineUniforms: UniformGroup })._combineUniforms.uniforms.uBloomCombine as Float32Array)[1] > 0.5;
  }

  set keyed(on: boolean) {
    this.writeLane((this as unknown as { _combineUniforms: UniformGroup })._combineUniforms, 'uBloomCombine', 1, on ? 1 : 0);
  }

  /** Builds bloom:bright, down1..4, up3..0 without bloom:combine and returns up0. */
  buildPyramid(graph: RenderGraph, input: ColorHandle, renderer: EffectIO['renderer']): ColorHandle {
    const prevFused = this._fusedWithInk;
    const prevInk = this._inkEnabled;
    this._fusedWithInk = true;
    this._inkEnabled = null;
    try {
      this.build(graph, { renderer, input, output: input } as EffectIO);
      if (!this._fused) throw new Error('KeyedBloomEffect.buildPyramid: bloomLevel0 was not created');
      return this._fused.up0;
    } finally {
      this._fusedWithInk = prevFused;
      this._inkEnabled = prevInk;
      this._fused = null;
    }
  }

  override build(graph: RenderGraph, io: EffectIO): void {
    this._fused = null;
    const fuse = this._fusedWithInk && (this._inkEnabled?.() ?? true);
    const setFused = (data: FusedBloomData) => {
      this._fused = data;
    };
    const g = graph as unknown as {
      createColor: RenderGraph['createColor'];
      addPass: RenderGraph['addPass'];
    };
    const createColor = g.createColor;
    const addPass = g.addPass;
    const combineUniforms = (this as unknown as { _combineUniforms: UniformGroup })._combineUniforms;
    let level0: ColorHandle | null = null;
    g.createColor = function (this: RenderGraph, options) {
      const handle = createColor.call(this, options);
      if (options?.label === 'bloomLevel0') level0 = handle;
      return handle;
    } as RenderGraph['createColor'];
    g.addPass = function (this: RenderGraph, pass) {
      if ((pass as unknown as { name?: string }).name === 'bloom:combine' && level0) {
        if (fuse && io.output) {
          setFused({ sceneInput: io.input, replacedOutput: io.output, up0: level0 });
          return pass;
        }
        const keyed = new FullscreenPass({
          renderer: io.renderer,
          label: 'bloom:combine',
          fragment: KEYED_COMBINE,
          uniforms: combineUniforms,
          reads: { color: io.input, color2: level0 },
          writes: io.output,
        });
        return addPass.call(this, keyed) as typeof pass;
      }
      return addPass.call(this, pass);
    } as RenderGraph['addPass'];
    try {
      super.build(graph, io);
    } finally {
      // drop the instance overrides (the graph's own methods live on its prototype)
      delete (g as Partial<typeof g>).createColor;
      delete (g as Partial<typeof g>).addPass;
      if (g.createColor !== createColor) g.createColor = createColor;
      if (g.addPass !== addPass) g.addPass = addPass;
    }
  }
}
