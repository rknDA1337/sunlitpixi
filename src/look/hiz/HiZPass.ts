import {
  DEPTH_VIEW_PLACEHOLDER,
  type ColorHandle,
  type DepthHandle,
  type GraphRenderPass,
  type PassBuilder,
  type RenderGraph,
  type RenderSession,
  type TextureBinding,
} from '@pixi/3d';
import { BindGroup, Rectangle, RendererType, Texture, TextureSource, type WebGPURenderer } from 'pixi.js';
import { GPU_CAPS } from '../../engine/gpuCaps';
import { PERF14 } from '../perf14Flag';
import { PERF15 } from '../perf15Flag';

interface HiZSharedPipes {
  pipe1: GPUComputePipeline;
  pipe2: GPUComputePipeline;
}

const SHARED_HIZ_PIPES = new WeakMap<GPUDevice, HiZSharedPipes>();
const SHARED_HIZ_PENDING = new WeakMap<GPUDevice, Promise<void>>();

export interface HiZPassOptions {
  renderer: unknown;
  graph: RenderGraph;
  depthHandle: DepthHandle;
  label?: string;
  condition?: (session: RenderSession) => boolean;
}

const MIN_HIZ_DIM = 32;
const HIZ_MIP_COUNT = 6;

function buildMip0to4Wgsl(useRg16f: boolean): string {
  const storageFmt = useRg16f ? 'rg16float' : 'r32uint';
  const emitStore = (tex: string, coord: string, val: string): string =>
    useRg16f
      ? `textureStore(${tex}, ${coord}, vec4<f32>((${val}).x, (${val}).y, 0.0, 1.0));`
      : `textureStore(${tex}, ${coord}, vec4<u32>(pack2x16float(${val}), 0u, 0u, 0u));`;

  return /* wgsl */ `
struct HiZParams {
  contentSize: vec2<u32>,
  near: f32,
  far: f32,
};

@group(0) @binding(0) var<uniform> uParams: HiZParams;
@group(0) @binding(1) var gDepth: texture_depth_2d;
@group(0) @binding(2) var mip0: texture_storage_2d<${storageFmt}, write>;
@group(0) @binding(3) var mip1: texture_storage_2d<${storageFmt}, write>;
@group(0) @binding(4) var mip2: texture_storage_2d<${storageFmt}, write>;
@group(0) @binding(5) var mip3: texture_storage_2d<${storageFmt}, write>;
@group(0) @binding(6) var mip4: texture_storage_2d<${storageFmt}, write>;

var<workgroup> sm: array<vec2<f32>, 256>;

fn linZ(d: f32) -> f32 {
  let n = uParams.near;
  let f = uParams.far;
  let z = d * 2.0 - 1.0;
  return 2.0 * n * f / max(f + n - z * (f - n), 1e-6);
}

fn combine(a: vec2<f32>, b: vec2<f32>) -> vec2<f32> {
  return vec2<f32>(min(a.x, b.x), max(a.y, b.y));
}

@compute @workgroup_size(16, 16, 1)
fn main(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
  @builtin(workgroup_id) wid: vec3<u32>,
) {
  let lx = lid.x;
  let ly = lid.y;
  let gx = gid.x;
  let gy = gid.y;
  let wx = wid.x;
  let wy = wid.y;

  let d0 = textureDimensions(mip0);
  let maxC = max(vec2<i32>(uParams.contentSize) - vec2<i32>(1), vec2<i32>(0));
  var v0 = vec2<f32>(1e30, 0.0);
  if (gx < d0.x && gy < d0.y) {
    let base = vec2<i32>(i32(gx) * 2, i32(gy) * 2);
    let z00 = linZ(textureLoad(gDepth, clamp(base, vec2<i32>(0), maxC), 0));
    let z10 = linZ(textureLoad(gDepth, clamp(base + vec2<i32>(1, 0), vec2<i32>(0), maxC), 0));
    let z01 = linZ(textureLoad(gDepth, clamp(base + vec2<i32>(0, 1), vec2<i32>(0), maxC), 0));
    let z11 = linZ(textureLoad(gDepth, clamp(base + vec2<i32>(1, 1), vec2<i32>(0), maxC), 0));
    v0 = vec2<f32>(min(min(z00, z10), min(z01, z11)), max(max(z00, z10), max(z01, z11)));
    ${emitStore('mip0', 'vec2<i32>(i32(gx), i32(gy))', 'v0')}
  }

  sm[ly * 16u + lx] = v0;
  workgroupBarrier();

  // Mip 1 (8x8 per workgroup)
  let d1 = textureDimensions(mip1);
  var v1 = vec2<f32>(1e30, 0.0);
  if (lx < 8u && ly < 8u) {
    let mx = wx * 8u + lx;
    let my = wy * 8u + ly;
    let bx = lx * 2u;
    let by = ly * 2u;
    v1 = combine(combine(sm[by * 16u + bx], sm[by * 16u + bx + 1u]),
                 combine(sm[(by + 1u) * 16u + bx], sm[(by + 1u) * 16u + bx + 1u]));
    let oddX = (d0.x > 1u) && ((d0.x & 1u) != 0u) && (mx == d1.x - 1u);
    let oddY = (d0.y > 1u) && ((d0.y & 1u) != 0u) && (my == d1.y - 1u);
    if (oddX) {
      if (bx + 2u < 16u) {
        v1 = combine(v1, combine(sm[by * 16u + bx + 2u], sm[(by + 1u) * 16u + bx + 2u]));
      } else {
        let ex = i32((mx * 2u + 2u) * 2u);
        let ey = i32(my * 4u);
        for (var ry = 0; ry < 4; ry = ry + 1) {
          for (var rx = 0; rx < 2; rx = rx + 1) {
            let zE = linZ(textureLoad(gDepth, clamp(vec2<i32>(ex + rx, ey + ry), vec2<i32>(0), maxC), 0));
            v1 = combine(v1, vec2<f32>(zE, zE));
          }
        }
      }
    }
    if (oddY) {
      if (by + 2u < 16u) {
        v1 = combine(v1, combine(sm[(by + 2u) * 16u + bx], sm[(by + 2u) * 16u + bx + 1u]));
      } else {
        let ex = i32(mx * 4u);
        let ey = i32((my * 2u + 2u) * 2u);
        for (var ry = 0; ry < 2; ry = ry + 1) {
          for (var rx = 0; rx < 4; rx = rx + 1) {
            let zE = linZ(textureLoad(gDepth, clamp(vec2<i32>(ex + rx, ey + ry), vec2<i32>(0), maxC), 0));
            v1 = combine(v1, vec2<f32>(zE, zE));
          }
        }
      }
    }
    if (oddX && oddY) {
      if (bx + 2u < 16u && by + 2u < 16u) {
        v1 = combine(v1, sm[(by + 2u) * 16u + bx + 2u]);
      } else {
        let ex = i32((mx * 2u + 2u) * 2u);
        let ey = i32((my * 2u + 2u) * 2u);
        for (var ry = 0; ry < 2; ry = ry + 1) {
          for (var rx = 0; rx < 2; rx = rx + 1) {
            let zE = linZ(textureLoad(gDepth, clamp(vec2<i32>(ex + rx, ey + ry), vec2<i32>(0), maxC), 0));
            v1 = combine(v1, vec2<f32>(zE, zE));
          }
        }
      }
    }
    if (mx < d1.x && my < d1.y) {
      ${emitStore('mip1', 'vec2<i32>(i32(mx), i32(my))', 'v1')}
    }
  }
  workgroupBarrier();
  if (lx < 8u && ly < 8u) {
    sm[ly * 8u + lx] = v1;
  }
  workgroupBarrier();

  // Mip 2 (4x4 per workgroup)
  let d2 = textureDimensions(mip2);
  var v2 = vec2<f32>(1e30, 0.0);
  if (lx < 4u && ly < 4u) {
    let mx = wx * 4u + lx;
    let my = wy * 4u + ly;
    let bx = lx * 2u;
    let by = ly * 2u;
    v2 = combine(combine(sm[by * 8u + bx], sm[by * 8u + bx + 1u]),
                 combine(sm[(by + 1u) * 8u + bx], sm[(by + 1u) * 8u + bx + 1u]));
    let oddX = (d1.x > 1u) && ((d1.x & 1u) != 0u) && (mx == d2.x - 1u) && (bx + 2u < 8u);
    let oddY = (d1.y > 1u) && ((d1.y & 1u) != 0u) && (my == d2.y - 1u) && (by + 2u < 8u);
    if (oddX) {
      v2 = combine(v2, combine(sm[by * 8u + bx + 2u], sm[(by + 1u) * 8u + bx + 2u]));
    }
    if (oddY) {
      v2 = combine(v2, combine(sm[(by + 2u) * 8u + bx], sm[(by + 2u) * 8u + bx + 1u]));
    }
    if (oddX && oddY) {
      v2 = combine(v2, sm[(by + 2u) * 8u + bx + 2u]);
    }
    if (mx < d2.x && my < d2.y) {
      ${emitStore('mip2', 'vec2<i32>(i32(mx), i32(my))', 'v2')}
    }
  }
  workgroupBarrier();
  if (lx < 4u && ly < 4u) {
    sm[ly * 4u + lx] = v2;
  }
  workgroupBarrier();

  // Mip 3 (2x2 per workgroup)
  let d3 = textureDimensions(mip3);
  var v3 = vec2<f32>(1e30, 0.0);
  if (lx < 2u && ly < 2u) {
    let mx = wx * 2u + lx;
    let my = wy * 2u + ly;
    let bx = lx * 2u;
    let by = ly * 2u;
    v3 = combine(combine(sm[by * 4u + bx], sm[by * 4u + bx + 1u]),
                 combine(sm[(by + 1u) * 4u + bx], sm[(by + 1u) * 4u + bx + 1u]));
    let oddX = (d2.x > 1u) && ((d2.x & 1u) != 0u) && (mx == d3.x - 1u) && (bx + 2u < 4u);
    let oddY = (d2.y > 1u) && ((d2.y & 1u) != 0u) && (my == d3.y - 1u) && (by + 2u < 4u);
    if (oddX) {
      v3 = combine(v3, combine(sm[by * 4u + bx + 2u], sm[(by + 1u) * 4u + bx + 2u]));
    }
    if (oddY) {
      v3 = combine(v3, combine(sm[(by + 2u) * 4u + bx], sm[(by + 2u) * 4u + bx + 1u]));
    }
    if (oddX && oddY) {
      v3 = combine(v3, sm[(by + 2u) * 4u + bx + 2u]);
    }
    if (mx < d3.x && my < d3.y) {
      ${emitStore('mip3', 'vec2<i32>(i32(mx), i32(my))', 'v3')}
    }
  }
  workgroupBarrier();
  if (lx < 2u && ly < 2u) {
    sm[ly * 2u + lx] = v3;
  }
  workgroupBarrier();

  // Mip 4 (1x1 per workgroup)
  let d4 = textureDimensions(mip4);
  if (lx == 0u && ly == 0u) {
    let v4 = combine(combine(sm[0], sm[1]), combine(sm[2], sm[3]));
    if (wx < d4.x && wy < d4.y) {
      ${emitStore('mip4', 'vec2<i32>(i32(wx), i32(wy))', 'v4')}
    }
  }
}
`;
}

function buildMip0to4SubgroupWgsl(useRg16f: boolean): string {
  const storageFmt = useRg16f ? 'rg16float' : 'r32uint';
  const emitStore = (tex: string, coord: string, val: string): string =>
    useRg16f
      ? `textureStore(${tex}, ${coord}, vec4<f32>((${val}).x, (${val}).y, 0.0, 1.0));`
      : `textureStore(${tex}, ${coord}, vec4<u32>(pack2x16float(${val}), 0u, 0u, 0u));`;

  return /* wgsl */ `
enable subgroups;

struct HiZParams {
  contentSize: vec2<u32>,
  near: f32,
  far: f32,
};

@group(0) @binding(0) var<uniform> uParams: HiZParams;
@group(0) @binding(1) var gDepth: texture_depth_2d;
@group(0) @binding(2) var mip0: texture_storage_2d<${storageFmt}, write>;
@group(0) @binding(3) var mip1: texture_storage_2d<${storageFmt}, write>;
@group(0) @binding(4) var mip2: texture_storage_2d<${storageFmt}, write>;
@group(0) @binding(5) var mip3: texture_storage_2d<${storageFmt}, write>;
@group(0) @binding(6) var mip4: texture_storage_2d<${storageFmt}, write>;

var<workgroup> smA: array<vec2<f32>, 64>;
var<workgroup> smB: array<vec2<f32>, 16>;
var<workgroup> smC: array<vec2<f32>, 4>;

fn linZ(d: f32) -> f32 {
  let n = uParams.near;
  let f = uParams.far;
  let z = d * 2.0 - 1.0;
  return 2.0 * n * f / max(f + n - z * (f - n), 1e-6);
}

fn combine(a: vec2<f32>, b: vec2<f32>) -> vec2<f32> {
  return vec2<f32>(min(a.x, b.x), max(a.y, b.y));
}

fn compact1by1(x_in: u32) -> u32 {
  var x = x_in & 0x55555555u;
  x = (x | (x >> 1u)) & 0x33333333u;
  x = (x | (x >> 2u)) & 0x0f0f0f0fu;
  return x;
}

fn interleave1by1(x_in: u32) -> u32 {
  var x = x_in & 0x0000ffffu;
  x = (x | (x << 4u)) & 0x0f0f0f0fu;
  x = (x | (x << 2u)) & 0x33333333u;
  x = (x | (x << 1u)) & 0x55555555u;
  return x;
}

fn morton(x: u32, y: u32) -> u32 {
  return interleave1by1(x) | (interleave1by1(y) << 1u);
}

@compute @workgroup_size(256, 1, 1)
fn main(
  @builtin(local_invocation_index) lid: u32,
  @builtin(workgroup_id) wid: vec3<u32>,
) {
  let lx = compact1by1(lid);
  let ly = compact1by1(lid >> 1u);
  let wx = wid.x;
  let wy = wid.y;
  let gx = wx * 16u + lx;
  let gy = wy * 16u + ly;

  let d0 = textureDimensions(mip0);
  let maxC = max(vec2<i32>(uParams.contentSize) - vec2<i32>(1), vec2<i32>(0));
  var v0 = vec2<f32>(1e30, 0.0);
  if (gx < d0.x && gy < d0.y) {
    let base = vec2<i32>(i32(gx) * 2, i32(gy) * 2);
    let z00 = linZ(textureLoad(gDepth, clamp(base, vec2<i32>(0), maxC), 0));
    let z10 = linZ(textureLoad(gDepth, clamp(base + vec2<i32>(1, 0), vec2<i32>(0), maxC), 0));
    let z01 = linZ(textureLoad(gDepth, clamp(base + vec2<i32>(0, 1), vec2<i32>(0), maxC), 0));
    let z11 = linZ(textureLoad(gDepth, clamp(base + vec2<i32>(1, 1), vec2<i32>(0), maxC), 0));
    v0 = vec2<f32>(min(min(z00, z10), min(z01, z11)), max(max(z00, z10), max(z01, z11)));
    ${emitStore('mip0', 'vec2<i32>(i32(gx), i32(gy))', 'v0')}
  }

  // Mip 1 (8x8 per workgroup via subgroupShuffleXor, zero barriers)
  let v0h = combine(v0, subgroupShuffleXor(v0, 1u));
  var v1 = combine(v0h, subgroupShuffleXor(v0h, 2u));
  let d1 = textureDimensions(mip1);
  if ((lid & 3u) == 0u) {
    let idx1 = lid >> 2u;
    let mx = wx * 8u + compact1by1(idx1);
    let my = wy * 8u + compact1by1(idx1 >> 1u);
    let oddX = (d0.x > 1u) && ((d0.x & 1u) != 0u) && (mx == d1.x - 1u);
    let oddY = (d0.y > 1u) && ((d0.y & 1u) != 0u) && (my == d1.y - 1u);
    if (oddX) {
      let ex = i32((mx * 2u + 2u) * 2u);
      let ey = i32(my * 4u);
      for (var ry = 0; ry < 4; ry = ry + 1) {
        for (var rx = 0; rx < 2; rx = rx + 1) {
          let zE = linZ(textureLoad(gDepth, clamp(vec2<i32>(ex + rx, ey + ry), vec2<i32>(0), maxC), 0));
          v1 = combine(v1, vec2<f32>(zE, zE));
        }
      }
    }
    if (oddY) {
      let ex = i32(mx * 4u);
      let ey = i32((my * 2u + 2u) * 2u);
      for (var ry = 0; ry < 2; ry = ry + 1) {
        for (var rx = 0; rx < 4; rx = rx + 1) {
          let zE = linZ(textureLoad(gDepth, clamp(vec2<i32>(ex + rx, ey + ry), vec2<i32>(0), maxC), 0));
          v1 = combine(v1, vec2<f32>(zE, zE));
        }
      }
    }
    if (oddX && oddY) {
      let ex = i32((mx * 2u + 2u) * 2u);
      let ey = i32((my * 2u + 2u) * 2u);
      for (var ry = 0; ry < 2; ry = ry + 1) {
        for (var rx = 0; rx < 2; rx = rx + 1) {
          let zE = linZ(textureLoad(gDepth, clamp(vec2<i32>(ex + rx, ey + ry), vec2<i32>(0), maxC), 0));
          v1 = combine(v1, vec2<f32>(zE, zE));
        }
      }
    }
    if (mx < d1.x && my < d1.y) {
      ${emitStore('mip1', 'vec2<i32>(i32(mx), i32(my))', 'v1')}
    }
    smA[idx1] = v1;
  }
  workgroupBarrier();

  // Mip 2 (4x4 per workgroup)
  let s1 = smA[min(lid, 63u)];
  let v1h = combine(s1, subgroupShuffleXor(s1, 1u));
  var v2 = combine(v1h, subgroupShuffleXor(v1h, 2u));
  let d2 = textureDimensions(mip2);
  if (lid < 64u && (lid & 3u) == 0u) {
    let idx2 = lid >> 2u;
    let lx2 = compact1by1(idx2);
    let ly2 = compact1by1(idx2 >> 1u);
    let mx = wx * 4u + lx2;
    let my = wy * 4u + ly2;
    let bx = lx2 * 2u;
    let by = ly2 * 2u;
    let oddX = (d1.x > 1u) && ((d1.x & 1u) != 0u) && (mx == d2.x - 1u) && (bx + 2u < 8u);
    let oddY = (d1.y > 1u) && ((d1.y & 1u) != 0u) && (my == d2.y - 1u) && (by + 2u < 8u);
    if (oddX) {
      v2 = combine(v2, combine(smA[morton(bx + 2u, by)], smA[morton(bx + 2u, by + 1u)]));
    }
    if (oddY) {
      v2 = combine(v2, combine(smA[morton(bx, by + 2u)], smA[morton(bx + 1u, by + 2u)]));
    }
    if (oddX && oddY) {
      v2 = combine(v2, smA[morton(bx + 2u, by + 2u)]);
    }
    if (mx < d2.x && my < d2.y) {
      ${emitStore('mip2', 'vec2<i32>(i32(mx), i32(my))', 'v2')}
    }
    smB[idx2] = v2;
  }
  workgroupBarrier();

  // Mip 3 (2x2 per workgroup)
  let s2 = smB[min(lid, 15u)];
  let v2h = combine(s2, subgroupShuffleXor(s2, 1u));
  var v3 = combine(v2h, subgroupShuffleXor(v2h, 2u));
  let d3 = textureDimensions(mip3);
  if (lid < 16u && (lid & 3u) == 0u) {
    let idx3 = lid >> 2u;
    let lx3 = compact1by1(idx3);
    let ly3 = compact1by1(idx3 >> 1u);
    let mx = wx * 2u + lx3;
    let my = wy * 2u + ly3;
    let bx = lx3 * 2u;
    let by = ly3 * 2u;
    let oddX = (d2.x > 1u) && ((d2.x & 1u) != 0u) && (mx == d3.x - 1u) && (bx + 2u < 4u);
    let oddY = (d2.y > 1u) && ((d2.y & 1u) != 0u) && (my == d3.y - 1u) && (by + 2u < 4u);
    if (oddX) {
      v3 = combine(v3, combine(smB[morton(bx + 2u, by)], smB[morton(bx + 2u, by + 1u)]));
    }
    if (oddY) {
      v3 = combine(v3, combine(smB[morton(bx, by + 2u)], smB[morton(bx + 1u, by + 2u)]));
    }
    if (oddX && oddY) {
      v3 = combine(v3, smB[morton(bx + 2u, by + 2u)]);
    }
    if (mx < d3.x && my < d3.y) {
      ${emitStore('mip3', 'vec2<i32>(i32(mx), i32(my))', 'v3')}
    }
    smC[idx3] = v3;
  }
  workgroupBarrier();

  // Mip 4 (1x1 per workgroup)
  let d4 = textureDimensions(mip4);
  if (lid == 0u) {
    let v4 = combine(combine(smC[0], smC[1]), combine(smC[2], smC[3]));
    if (wx < d4.x && wy < d4.y) {
      ${emitStore('mip4', 'vec2<i32>(i32(wx), i32(wy))', 'v4')}
    }
  }
}
`;
}

function buildMip4to5Wgsl(useRg16f: boolean): string {
  const storageFmt = useRg16f ? 'rg16float' : 'r32uint';
  const texType = useRg16f ? 'texture_2d<f32>' : 'texture_2d<u32>';
  const loadFn = useRg16f
    ? `fn loadMip4(p: vec2<i32>) -> vec2<f32> {
  return textureLoad(mip4In, p, 0).rg;
}`
    : `fn loadMip4(p: vec2<i32>) -> vec2<f32> {
  return unpack2x16float(textureLoad(mip4In, p, 0).r);
}`;
  const storeFn = useRg16f
    ? `fn storeMip5(p: vec2<i32>, v: vec2<f32>) {
  textureStore(mip5Out, p, vec4<f32>(v.x, v.y, 0.0, 1.0));
}`
    : `fn storeMip5(p: vec2<i32>, v: vec2<f32>) {
  textureStore(mip5Out, p, vec4<u32>(pack2x16float(v), 0u, 0u, 0u));
}`;

  return /* wgsl */ `
struct Mip5Params {
  srcSize: vec2<u32>,
  dstSize: vec2<u32>,
};

@group(0) @binding(0) var<uniform> uParams: Mip5Params;
@group(0) @binding(1) var mip4In: ${texType};
@group(0) @binding(2) var mip5Out: texture_storage_2d<${storageFmt}, write>;

${loadFn}
${storeFn}

fn combine(a: vec2<f32>, b: vec2<f32>) -> vec2<f32> {
  return vec2<f32>(min(a.x, b.x), max(a.y, b.y));
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= uParams.dstSize.x || gid.y >= uParams.dstSize.y) { return; }
  let maxSrc = max(vec2<i32>(uParams.srcSize) - vec2<i32>(1), vec2<i32>(0));
  let base = vec2<i32>(i32(gid.x) * 2, i32(gid.y) * 2);
  var v = combine(
    combine(loadMip4(clamp(base, vec2<i32>(0), maxSrc)),
            loadMip4(clamp(base + vec2<i32>(1, 0), vec2<i32>(0), maxSrc))),
    combine(loadMip4(clamp(base + vec2<i32>(0, 1), vec2<i32>(0), maxSrc)),
            loadMip4(clamp(base + vec2<i32>(1, 1), vec2<i32>(0), maxSrc))),
  );
  let oddX = (uParams.srcSize.x > 1u) && ((uParams.srcSize.x & 1u) != 0u) && (gid.x == uParams.dstSize.x - 1u);
  let oddY = (uParams.srcSize.y > 1u) && ((uParams.srcSize.y & 1u) != 0u) && (gid.y == uParams.dstSize.y - 1u);
  if (oddX) {
    v = combine(v, combine(
      loadMip4(clamp(base + vec2<i32>(2, 0), vec2<i32>(0), maxSrc)),
      loadMip4(clamp(base + vec2<i32>(2, 1), vec2<i32>(0), maxSrc)),
    ));
  }
  if (oddY) {
    v = combine(v, combine(
      loadMip4(clamp(base + vec2<i32>(0, 2), vec2<i32>(0), maxSrc)),
      loadMip4(clamp(base + vec2<i32>(1, 2), vec2<i32>(0), maxSrc)),
    ));
  }
  if (oddX && oddY) {
    v = combine(v, loadMip4(clamp(base + vec2<i32>(2, 2), vec2<i32>(0), maxSrc)));
  }
  storeMip5(vec2<i32>(i32(gid.x), i32(gid.y)), v);
}
`;
}

/**
 * Asynchronously precompiles the shared Hi-Z compute pipelines (`mip0to4` and `mip4to5`) in parallel
 * so both `opaqueHiZ` and `sceneHiZ` reuse them with zero synchronous stall.
 */
export function precompileHiZAsync(device: GPUDevice): Promise<void> {
  if (!PERF14.hiz || SHARED_HIZ_PIPES.has(device)) return Promise.resolve();
  const inflight = SHARED_HIZ_PENDING.get(device);
  if (inflight) return inflight;
  if (typeof device.createComputePipelineAsync !== 'function') return Promise.resolve();

  const useRg16f = GPU_CAPS.tier1;
  const mip0to4Code =
    PERF15.subgroups && GPU_CAPS.subgroups
      ? buildMip0to4SubgroupWgsl(useRg16f)
      : buildMip0to4Wgsl(useRg16f);

  const job = Promise.all([
    device.createComputePipelineAsync({
      label: 'hiZ:mip0to4',
      layout: 'auto',
      compute: { module: device.createShaderModule({ code: mip0to4Code }), entryPoint: 'main' },
    }),
    device.createComputePipelineAsync({
      label: 'hiZ:mip4to5',
      layout: 'auto',
      compute: { module: device.createShaderModule({ code: buildMip4to5Wgsl(useRg16f) }), entryPoint: 'main' },
    }),
  ])
    .then(([pipe1, pipe2]) => {
      SHARED_HIZ_PIPES.set(device, { pipe1, pipe2 });
    })
    .catch(() => {
      /* sync fallback handles errors safely */
    });
  SHARED_HIZ_PENDING.set(device, job);
  return job;
}

/**
 * Compute pass generating a 6-level conservative (minLinZ, maxLinZ) Hi-Z depth pyramid at half resolution.
 * Declares `b.sample(depthHandle, ...)` so `@pixi/3d` resolves MSAA depth before dispatch.
 */
export class HiZPass implements GraphRenderPass {
  readonly name: string;
  readonly description = 'Builds a 6-level min/max linearized Hi-Z depth pyramid.';
  readonly bit = 0;

  readonly format: 'rg16float' | 'r32uint';
  readonly texture: Texture;
  readonly handle: ColorHandle;

  private readonly _source: TextureSource;
  private readonly _graph: RenderGraph;
  private readonly _depthHandle: DepthHandle;
  private readonly _condition?: (session: RenderSession) => boolean;
  private readonly _depthGroup = new BindGroup({ gDepth: DEPTH_VIEW_PLACEHOLDER });
  private readonly _depthBinding: TextureBinding = { group: this._depthGroup, slot: 'gDepth' };
  private readonly _rect = new Rectangle();

  private _contentW = 64;
  private _contentH = 64;

  private _pipe1: GPUComputePipeline | null = null;
  private _pipe2: GPUComputePipeline | null = null;
  private _uBuf1: GPUBuffer | null = null;
  private _uBuf2: GPUBuffer | null = null;
  private readonly _uData1 = new ArrayBuffer(16);
  private readonly _uData1U32 = new Uint32Array(this._uData1);
  private readonly _uData1F32 = new Float32Array(this._uData1);
  private readonly _uData2U32 = new Uint32Array(4);

  private _bg1: GPUBindGroup | null = null;
  private _bg2: GPUBindGroup | null = null;
  private _lastDepthView: GPUTextureView | null = null;
  private _lastGpuTex: GPUTexture | null = null;
  private _mipViews: GPUTextureView[] = [];

  constructor(options: HiZPassOptions) {
    this.name = options.label ?? 'hiZ';
    this._graph = options.graph;
    this._depthHandle = options.depthHandle;
    this._condition = options.condition;

    this.format = GPU_CAPS.tier1 ? 'rg16float' : 'r32uint';
    this._source = new TextureSource({
      width: MIN_HIZ_DIM,
      height: MIN_HIZ_DIM,
      resolution: 1,
      format: this.format,
      mipLevelCount: HIZ_MIP_COUNT,
      autoGenerateMipmaps: false,
      autoGarbageCollect: false,
      storage: true,
      scaleMode: 'nearest',
      addressMode: 'clamp-to-edge',
      label: this.name,
    } as ConstructorParameters<typeof TextureSource>[0]);
    this.texture = new Texture({ source: this._source, label: this.name });
    this.handle = options.graph.importColor(() => this.texture);
  }

  setup(b: PassBuilder): void {
    b.sample(this._depthHandle, this._depthBinding);
    b.produce(this.handle);
  }

  condition(session: RenderSession): boolean {
    return this._condition ? this._condition(session) : true;
  }

  prepare(session: RenderSession): void {
    this._graph.sceneViewport(session, this._rect);
    const contentW = Math.max(1, Math.round(this._rect.width));
    const contentH = Math.max(1, Math.round(this._rect.height));
    this._contentW = contentW;
    this._contentH = contentH;
    const mip0W = Math.max(MIN_HIZ_DIM, Math.ceil(contentW / 2));
    const mip0H = Math.max(MIN_HIZ_DIM, Math.ceil(contentH / 2));
    if (this._source.pixelWidth !== mip0W || this._source.pixelHeight !== mip0H) {
      this._source.resize(mip0W, mip0H, 1);
    }
  }

  private _ensurePipelines(device: GPUDevice): void {
    if (this._pipe1 && this._pipe2) return;
    let shared = SHARED_HIZ_PIPES.get(device);
    if (!shared) {
      const useRg16f = this.format === 'rg16float';
      const mip0to4Code =
        PERF15.subgroups && GPU_CAPS.subgroups
          ? buildMip0to4SubgroupWgsl(useRg16f)
          : buildMip0to4Wgsl(useRg16f);
      shared = {
        pipe1: device.createComputePipeline({
          label: `${this.name}:mip0to4`,
          layout: 'auto',
          compute: { module: device.createShaderModule({ code: mip0to4Code }), entryPoint: 'main' },
        }),
        pipe2: device.createComputePipeline({
          label: `${this.name}:mip4to5`,
          layout: 'auto',
          compute: { module: device.createShaderModule({ code: buildMip4to5Wgsl(useRg16f) }), entryPoint: 'main' },
        }),
      };
      SHARED_HIZ_PIPES.set(device, shared);
    }
    this._pipe1 = shared.pipe1;
    this._pipe2 = shared.pipe2;
    this._uBuf1 = device.createBuffer({
      label: `${this.name}:uParams1`,
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._uBuf2 = device.createBuffer({
      label: `${this.name}:uParams2`,
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
  }

  render(session: RenderSession): void {
    if (session.renderer.type !== RendererType.WEBGPU) return;
    if (this._condition && !this._condition(session)) return;

    const renderer = session.renderer as WebGPURenderer;
    const device = renderer.gpu.device;
    this._ensurePipelines(device);

    const depthRes = this._depthGroup.getResource('gDepth') as unknown as Texture;
    const depthView = renderer.texture.getTextureView(depthRes, { aspect: 'depth-only' }) as GPUTextureView;
    const gpuTex = renderer.texture.getGpuSource(this._source) as GPUTexture;

    if (depthView !== this._lastDepthView || gpuTex !== this._lastGpuTex) {
      if (gpuTex !== this._lastGpuTex) {
        this._mipViews.length = 0;
        for (let m = 0; m < HIZ_MIP_COUNT; m++) {
          this._mipViews.push(gpuTex.createView({ dimension: '2d', baseMipLevel: m, mipLevelCount: 1 }));
        }
        this._lastGpuTex = gpuTex;
      }
      this._lastDepthView = depthView;

      this._bg1 = device.createBindGroup({
        layout: this._pipe1!.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this._uBuf1! } },
          { binding: 1, resource: depthView },
          { binding: 2, resource: this._mipViews[0] },
          { binding: 3, resource: this._mipViews[1] },
          { binding: 4, resource: this._mipViews[2] },
          { binding: 5, resource: this._mipViews[3] },
          { binding: 6, resource: this._mipViews[4] },
        ],
      });
      this._bg2 = device.createBindGroup({
        layout: this._pipe2!.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this._uBuf2! } },
          { binding: 1, resource: this._mipViews[4] },
          { binding: 2, resource: this._mipViews[5] },
        ],
      });
    }

    const camera = session.view3d.camera;
    this._uData1U32[0] = this._contentW;
    this._uData1U32[1] = this._contentH;
    this._uData1F32[2] = camera.near;
    this._uData1F32[3] = camera.far;
    device.queue.writeBuffer(this._uBuf1!, 0, this._uData1);

    const mip0W = this._source.pixelWidth;
    const mip0H = this._source.pixelHeight;
    const mip4W = Math.max(1, mip0W >> 4);
    const mip4H = Math.max(1, mip0H >> 4);
    const mip5W = Math.max(1, mip0W >> 5);
    const mip5H = Math.max(1, mip0H >> 5);
    this._uData2U32[0] = mip4W;
    this._uData2U32[1] = mip4H;
    this._uData2U32[2] = mip5W;
    this._uData2U32[3] = mip5H;
    device.queue.writeBuffer(this._uBuf2!, 0, this._uData2U32);

    (renderer.renderTarget as unknown as { finishRenderPass(): void }).finishRenderPass();
    session.activeTarget = null;

    const encoder = (renderer.encoder as unknown as { commandEncoder: GPUCommandEncoder }).commandEncoder;
    const pass1 = encoder.beginComputePass({ label: `${this.name}:mip0to4` });
    pass1.setPipeline(this._pipe1!);
    pass1.setBindGroup(0, this._bg1!);
    pass1.dispatchWorkgroups(Math.ceil(mip0W / 16), Math.ceil(mip0H / 16));
    pass1.end();

    const pass2 = encoder.beginComputePass({ label: `${this.name}:mip4to5` });
    pass2.setPipeline(this._pipe2!);
    pass2.setBindGroup(0, this._bg2!);
    pass2.dispatchWorkgroups(Math.ceil(mip5W / 8), Math.ceil(mip5H / 8));
    pass2.end();
  }

  unload(): void {
    this._bg1 = null;
    this._bg2 = null;
    this._lastDepthView = null;
    this._lastGpuTex = null;
    this._mipViews.length = 0;
  }

  destroy(): void {
    this.unload();
    this._uBuf1?.destroy();
    this._uBuf2?.destroy();
    this._uBuf1 = null;
    this._uBuf2 = null;
    this._pipe1 = null;
    this._pipe2 = null;
    this._depthGroup.destroy();
    this.texture.destroy(false);
    const src = this._source;
    queueMicrotask(() => {
      if (!src.destroyed) src.destroy();
    });
  }
}
