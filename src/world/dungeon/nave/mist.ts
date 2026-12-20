import { FlatMaterial, type ShaderBit } from '@pixi/3d';
import { MeshBuilder } from '../../../geometry/kit/index.ts';
import { inkMaskBit, registerInkMaskMaterial, type InkMaskTarget } from '../../../look/inkMask';

/**
 * Soft ground mist (owner: architecture): a few horizontal additive layers just above the floor. Each layer's
 * brightness is two octaves of value noise on world XZ drifting on the look clock, faded at the quad edges
 * (uv) so no hard rectangle shows. Far under the bloom threshold.
 * M5: the mist gathers at the side walls (nmP.zw = wall x in world space; 0, 0 = no wall mask) and is thin over
 * the walking floor, so the floor's own value shaping (naveFloorShade.ts) shows through.
 * nmC: (r, g, b, intensity); nmP: (time, scale, wall x0, wall x1).
 */
const mistBit: ShaderBit = {
  name: 'naveGroundMist',
  bindings: { material: { nmC: 'vec4<f32>', nmP: 'vec4<f32>' } },
  gpu: {
    header: /* wgsl */ `
fn nmHash(p: vec2<f32>) -> f32 {
  return fract(sin(dot(p, vec2<f32>(127.1, 311.7))) * 43758.5453);
}
fn nmNoise(p: vec2<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let a = nmHash(i);
  let b = nmHash(i + vec2<f32>(1.0, 0.0));
  let c = nmHash(i + vec2<f32>(0.0, 1.0));
  let d = nmHash(i + vec2<f32>(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}
`,
    fragment: {
      material: /* wgsl */ `
  {
    let nmW = input.vPosition.xz * material.nmP.y;
    let nmT = material.nmP.x;
    let nmN = nmNoise(nmW + vec2<f32>(nmT * 0.045, nmT * 0.018)) * 0.62
            + nmNoise(nmW * 2.3 - vec2<f32>(nmT * 0.03, -nmT * 0.05)) * 0.38;
    let nmUv = input.vUV;
    let nmEdge = smoothstep(0.0, 0.14, nmUv.x) * smoothstep(1.0, 0.86, nmUv.x) * smoothstep(0.0, 0.06, nmUv.y) * smoothstep(1.0, 0.94, nmUv.y);
    let nmWallD = min(input.vPosition.x - material.nmP.z, material.nmP.w - input.vPosition.x);
    let nmWall = 1.0 - smoothstep(0.8, 4.2, nmWallD);
    let nmK = smoothstep(0.3, 0.8, nmN) * nmEdge * mix(0.2, 1.0, nmWall);
    albedo = decodeColor(material.nmC.rgb) * material.nmC.w * nmK;
    alpha = 1.0;
  }
`,
    },
  },
};

/** Wave 6 (magic-6, preset 3): the mist adds no light in the ink picture, so look-dev's abyss line key (red = green = 0)
 * survives under it. The same step as beamMotes.ts (`bmInk`). */
const mistInkOutBit: ShaderBit = {
  name: 'naveGroundMistInkOut',
  gpu: { fragment: { material: /* wgsl */ `
  albedo = albedo * (1.0 - step(0.5, inkMaskAt(input.vPosition)));
` } },
};

export function makeMistMaterial(color: number, intensity: number, scale = 0.32, label = 'nave-mist', opts: { inkOut?: boolean } = {}): FlatMaterial {
  const m = new FlatMaterial({ alphaMode: 'blend', doubleSided: true, fog: false, extraBits: opts.inkOut ? [inkMaskBit, mistBit, mistInkOutBit] : [mistBit], label });
  if (opts.inkOut) registerInkMaskMaterial(m as unknown as InkMaskTarget);
  m.state.blendMode = 'add';
  m.state.depthMask = false;
  m.data.nmC = [((color >> 16) & 255) / 255, ((color >> 8) & 255) / 255, (color & 255) / 255, intensity];
  m.data.nmP = [0, scale, 0, 0];
  return m;
}

/** Horizontal layers (x0..x1, z0..z1) at the given heights; uv 0..1 per layer for the edge fade. */
export function buildMistLayers(x0: number, x1: number, z0: number, z1: number, heights: number[]): MeshBuilder {
  const b = new MeshBuilder();
  for (const y of heights) {
    const a = b.vertex([x0, y, z1], [0, 1, 0], [0, 0]);
    const c = b.vertex([x1, y, z1], [0, 1, 0], [1, 0]);
    const d = b.vertex([x1, y, z0], [0, 1, 0], [1, 1]);
    const e = b.vertex([x0, y, z0], [0, 1, 0], [0, 1]);
    b.quad(a, c, d, e);
  }
  return b;
}
