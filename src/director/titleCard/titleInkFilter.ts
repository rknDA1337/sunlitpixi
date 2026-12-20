import { Filter, GpuProgram, UniformGroup } from 'pixi.js';

/**
 * `titleInk` (spec docs/creative/title-card.md section 7): one WGSL filter on the title's letter group.
 * - 8 fps stepped ink boil (uBoil px at 1080p, times uScale), sampled inside the input clamp.
 * - 3.5 % warm paper tooth on the bright fill only (luminance mask on un-premultiplied colour).
 * - One diagonal cream glint across the bright fill; uGlint < -0.5 = off.
 * WebGPU only (the demo has no WebGL path), so there is no glProgram.
 */
const TITLE_INK_WGSL = /* wgsl */ `
struct GlobalFilterUniforms {
  uInputSize: vec4<f32>,
  uInputPixel: vec4<f32>,
  uInputClamp: vec4<f32>,
  uOutputFrame: vec4<f32>,
  uGlobalFrame: vec4<f32>,
  uOutputTexture: vec4<f32>,
};
struct TitleInkUniforms {
  uTime: f32,
  uGlint: f32,
  uScale: f32,
  uBoil: f32,
};

@group(0) @binding(0) var<uniform> gfu: GlobalFilterUniforms;
@group(0) @binding(1) var uTexture: texture_2d<f32>;
@group(0) @binding(2) var uSampler: sampler;
@group(1) @binding(0) var<uniform> titleInkUniforms: TitleInkUniforms;

struct VSOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

fn filterVertexPosition(aPosition: vec2<f32>) -> vec4<f32> {
  var position = aPosition * gfu.uOutputFrame.zw + gfu.uOutputFrame.xy;
  position.x = position.x * (2.0 / gfu.uOutputTexture.x) - 1.0;
  position.y = position.y * (2.0 * gfu.uOutputTexture.z / gfu.uOutputTexture.y) - gfu.uOutputTexture.z;
  return vec4<f32>(position, 0.0, 1.0);
}

fn filterTextureCoord(aPosition: vec2<f32>) -> vec2<f32> {
  return aPosition * (gfu.uOutputFrame.zw * gfu.uInputSize.zw);
}

@vertex
fn mainVertex(@location(0) aPosition: vec2<f32>) -> VSOutput {
  return VSOutput(filterVertexPosition(aPosition), filterTextureCoord(aPosition));
}

fn hash21(p: vec2<f32>) -> f32 {
  return fract(sin(dot(p, vec2<f32>(127.1, 311.7))) * 43758.5453);
}

@fragment
fn mainFragment(@location(0) uv: vec2<f32>, @builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
  let u = titleInkUniforms;
  let px = uv * gfu.uInputSize.xy;                  // logical px in the input texture
  let area = px / gfu.uOutputFrame.zw;              // 0..1 across the filter area
  let stepT = floor(u.uTime * 8.0);                 // 8 fps hand-inked boil (stepped, never smooth)
  let boil = vec2<f32>(sin(area.y * 42.0 + stepT * 1.7), cos(area.x * 38.0 + stepT * 2.3)) * (u.uBoil * u.uScale);
  let suv = clamp(uv + boil * gfu.uInputSize.zw, gfu.uInputClamp.xy, gfu.uInputClamp.zw);
  let col = textureSample(uTexture, uSampler, suv);
  let lum = dot(col.rgb / max(col.a, 1e-4), vec3<f32>(0.299, 0.587, 0.114));
  let fillMask = smoothstep(0.42, 0.62, lum) * col.a;
  let tooth = (hash21(floor(px / max(1.0, u.uScale)) + vec2<f32>(stepT * 0.01)) - 0.5) * 0.07;
  let diag = area.x * 0.85 + area.y * 0.35;
  let d = (diag - u.uGlint) * 9.0;
  let sheen = exp(-d * d) * 0.32 * fillMask;
  return vec4<f32>(col.rgb * (1.0 + tooth * fillMask) + vec3<f32>(1.0, 0.945, 0.812) * sheen, col.a);
}
`;

export interface TitleInkUniforms {
  /** Seconds since the card was shown (drives the 8 fps boil step). */
  uTime: number;
  /** Glint sweep position along the word diagonal (-0.3 .. 1.3); below -0.5 = off. */
  uGlint: number;
  /** Card scale s (boil and tooth are sized in 1080p px; filter units are logical px). */
  uScale: number;
  /** Boil amplitude in 1080p px. */
  uBoil: number;
}

export interface TitleInkFilter {
  filter: Filter;
  uniforms: TitleInkUniforms;
}

export function createTitleInkFilter(): TitleInkFilter {
  const group = new UniformGroup({
    uTime: { value: 0, type: 'f32' },
    uGlint: { value: -1, type: 'f32' },
    uScale: { value: 1, type: 'f32' },
    uBoil: { value: 0.7, type: 'f32' },
  });
  const filter = new Filter({
    gpuProgram: GpuProgram.from({
      vertex: { source: TITLE_INK_WGSL, entryPoint: 'mainVertex' },
      fragment: { source: TITLE_INK_WGSL, entryPoint: 'mainFragment' },
    }),
    resources: { titleInkUniforms: group },
    padding: 4,
    // Pixi's Filter default is resolution 1: on a HiDPI screen the letters would render at 1x and be upscaled.
    resolution: 'inherit',
  });
  return { filter, uniforms: group.uniforms as unknown as TitleInkUniforms };
}
