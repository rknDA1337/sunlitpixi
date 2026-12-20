import {
  BoneMatrixStruct,
  ForwardRenderPass,
  GeometryDataStruct,
  RenderableInstanceStruct,
  RenderableStruct,
  passBitRegistry,
  type BaseMaterial3D,
  type PassBuilder,
  type RenderSession,
  type ShaderBit,
} from '@pixi/3d';
import { BindGroup, State, Texture, UniformGroup, type WebGLRenderer, type WebGPURenderer } from 'pixi.js';
import { MEADOW_FIELD_TEXTURE } from '../fx/gpuSim/MeadowFieldSim';
import { MF_GUST_WGSL } from '../fx/gpuSim/meadowFieldWgsl';
import { PERF15 } from '../look/perf15Flag';
import { AA } from './aaFlag';

const zPrepassGlobalBitGpu: ShaderBit = {
  name: 'zprepassGlobal',
  structs: {
    Renderable: RenderableStruct,
    RenderableInstance: RenderableInstanceStruct,
    BoneMatrix: BoneMatrixStruct,
    GeometryData: GeometryDataStruct,
  },
  bindings: {
    global: {
      uRenderableStorage: { type: 'storage<Renderable>', visibility: 'vertex' },
      uRenderableInstanceStorage: { type: 'storage<RenderableInstance>', visibility: 'vertex' },
      uBonePitStorage: { type: 'storage<BoneMatrix>', visibility: 'vertex' },
      uMorphStorage: { type: 'storage<f32>', visibility: 'vertex' },
      uGeometryStorage: { type: 'storage<GeometryData>', visibility: 'vertex' },
    },
  },
} as unknown as ShaderBit;

const rigidZPrepassTemplate = {
  bindGroups: [{ name: 'global', ubo: true }, 'camera'],
  gpu: /* wgsl */ `
/* zprepass:rigid */
{{header}}
{{vertexHeader}}

@vertex
fn mainVertex(
  input: VertexInput,
  @builtin(instance_index) ii: u32,
  @builtin(vertex_index) vid: u32
) -> VertexOutput {
  var output: VertexOutput;

  var position: vec4<f32>;

  let renderable = uRenderableStorage[uRenderableInstanceStorage[ii].id];
  let batchWorldMatrix = uRenderableStorage[0].transform;

  var normal = vec3<f32>(0.0);
  var tangent = vec3<f32>(0.0);

  {{vertexInput}}

  var modelMatrix = batchWorldMatrix * renderable.transform;
  let worldPosition = modelMatrix * vec4<f32>(position.xyz, 1.0);
  output.position = camera.uViewProjectionMatrix * worldPosition;

  {{vertexEnd}}

  return output;
}

@fragment
fn mainFragment(input: FragmentInput) {
}
`,
};

const canopyPrepassBit: ShaderBit = {
  name: 'canopyZPrepass',
  attributes: {
    aColor1: 'float32x4',
    aNormal: 'float32x3',
    aUV: 'float32x2',
  },
  interStage: {
    vUV: 'vec2<f32>',
  },
  bindings: {
    cp: {
      tlWind: 'vec4<f32>',
      tlSway: 'vec4<f32>',
      tlAlpha: 'vec4<f32>',
      tlLod: 'vec4<f32>',
      mfBounds: 'vec4<f32>',
      mfInfo: 'vec4<f32>',
      uLeafTex: 'texture_2d<f32>',
      uLeafSamp: 'sampler',
      uFieldTex: 'texture_2d<f32>',
      uFieldSamp: 'sampler',
    },
  },
  gpu: {
    header: MF_GUST_WGSL,
  },
} as unknown as ShaderBit;

const canopyZPrepassTemplate = {
  bindGroups: [{ name: 'global', ubo: true }, 'camera', 'cp'],
  gpu: /* wgsl */ `
/* zprepass:canopy */
{{header}}
{{vertexHeader}}

@vertex
fn mainVertex(
  input: VertexInput,
  @builtin(instance_index) ii: u32,
  @builtin(vertex_index) vid: u32
) -> VertexOutput {
  var output: VertexOutput;

  var position: vec4<f32>;

  let renderable = uRenderableStorage[uRenderableInstanceStorage[ii].id];
  let batchWorldMatrix = uRenderableStorage[0].transform;
  var normal = input.aNormal;
  var tangent = vec3<f32>(0.0);

  {{vertexInput}}

  var modelMatrix = batchWorldMatrix * renderable.transform;
  var worldPosition = modelMatrix * vec4<f32>(position.xyz, 1.0);
  let modelMatrix3 = mat3x3<f32>(modelMatrix[0].xyz, modelMatrix[1].xyz, modelMatrix[2].xyz);
  let normalScale = 1.0 / vec3<f32>(
    dot(modelMatrix3[0], modelMatrix3[0]),
    dot(modelMatrix3[1], modelMatrix3[1]),
    dot(modelMatrix3[2], modelMatrix3[2])
  );
  let worldNormal = modelMatrix3 * (normal * normalScale);
  let uv = input.aUV;

  let tlRest = worldPosition.xyz;
  let tlData = input.aColor1;
  let tlCardK = 1.0 - step(1.5, tlData.x);
  let tlDir = vec2<f32>(cp.tlWind.x, cp.tlWind.y);
  let tlT = cp.tlWind.z;
  let tlRel = tlData.y;
  let tlBend = tlRel * tlRel;
  let tlGd = dot(tlRest.xz, tlDir) - cp.tlWind.w;
  let tlGw = max(cp.tlSway.w, 1.0);
  let tlN = normalize(worldNormal);

  let tlFu = fract(uv.x * cp.tlAlpha.z);
  let tlFv = fract(uv.y * cp.tlAlpha.w);
  let tlSx = select(-1.0, 1.0, tlFu > 0.5);
  let tlSy = select(1.0, -1.0, tlFv > 0.5);
  let tlHash = fract(sin(dot(tlRest, vec3<f32>(12.9898, 78.233, 37.719))) * 43758.5453);
  let tlHash2 = fract(tlHash * 17.137 + 0.31);
  let tlHash3 = fract(tlHash * 31.71 + 0.53);
  let tlCamD = distance(camera.uCameraPosition.xyz, tlRest);
  let tlDrop = smoothstep(cp.tlLod.x, cp.tlLod.y, tlCamD) * cp.tlLod.z;
  let tlLodK = smoothstep(tlDrop - 0.06, tlDrop + 0.02, tlHash3) / sqrt(max(1.0 - tlDrop, 0.25));
  let tlHalf = tlData.w * mix(0.8, 1.2, tlHash) * 0.5 * tlLodK;

  if (tlHalf <= 0.0001 && tlCardK > 0.5) {
    output.position = vec4<f32>(2.0, 2.0, 2.0, 1.0);
    output.vUV = uv;
    {{vertexEnd}}
    return output;
  }

  let tlGauss = exp(-(tlGd * tlGd) / (tlGw * tlGw));
  let tlPh = tlData.z;
  let tlSwayK = sin(tlT * 0.85 + tlPh) * 0.6 + sin(tlT * 1.63 + tlPh * 1.3) * 0.4;
  let tlQ = tlRest * 0.9;
  let tlF = sin(tlT * 4.7 + dot(tlQ, vec3<f32>(1.7, 2.3, 1.9))) * 0.55
          + sin(tlT * 7.3 + dot(tlQ, vec3<f32>(-2.9, 1.1, 2.6))) * 0.45;

  var tlPush = 0.0;
  var tlGustK = 0.45 + tlGauss * 1.4;
  var tlFl = 0.0;
  var tlAng = tlHash2 * 6.2831853 + tlF * 0.12 * tlGustK;
  var tlWindOff = vec3<f32>(0.0);

  if (cp.mfInfo.y > 0.5) {
    let tlMfUv = (tlRest.xz - cp.mfBounds.xy) * cp.mfBounds.zw;
    let tlMfE = smoothstep(vec2<f32>(0.0), vec2<f32>(0.03), tlMfUv) * smoothstep(vec2<f32>(0.0), vec2<f32>(0.03), vec2<f32>(1.0) - tlMfUv);
    let tlMfIn = step(0.5, cp.mfInfo.x) * tlMfE.x * tlMfE.y;
    var tlMf = vec4<f32>(0.0);
    if (cp.mfInfo.x >= 0.5) {
      tlMf = textureSampleLevel(uFieldTex, uFieldSamp, clamp(tlMfUv, vec2<f32>(0.0), vec2<f32>(1.0)), 0.0) * (tlMfE.x * tlMfE.y);
    }
    let tlFieldG = smoothstep(0.16, 0.80, tlMf.z / max(tlMfIn, 0.001));
    let tlGust = mix(tlGauss, tlFieldG, tlMfIn);
    let tlTop = smoothstep(0.20, 0.50, tlRel);
    tlPush = (tlSwayK * cp.tlSway.x + tlGust * (cp.tlSway.y + 0.22 * tlMfIn * tlTop)) * tlBend;
    tlGustK = min(0.45 + tlGust * (1.4 + 0.9 * tlMfIn) + tlMf.w * 0.85 * tlMfIn, 3.2);
    let tlShiv = sin(tlT * 9.8 + dot(tlRest, vec3<f32>(2.8, 1.9, -2.3))) * 0.025 * (tlGust + tlMf.w * 0.5) * tlMfIn;
    tlFl = (tlF * cp.tlSway.z * tlGustK + tlShiv) * clamp(tlRel, 0.0, 1.0);
    tlAng = tlHash2 * 6.2831853 + clamp(tlF * (0.12 + 0.07 * tlMfIn) * tlGustK, -0.40, 0.40);
    let tlPerp = vec2<f32>(-tlDir.y, tlDir.x);
    let tlSide = sin(tlT * 1.25 + tlPh * 1.3 + dot(tlRest.xz, tlPerp) * 0.09) * (0.04 + 0.14 * tlGust) * tlBend * tlTop * tlMfIn;
    var tlWindXZ = tlDir * tlPush + tlPerp * tlSide;
    let tlWL = length(tlWindXZ);
    let tlWCap = 0.58 * tlBend;
    if (tlWL > tlWCap && tlMfIn > 0.0) { tlWindXZ = tlWindXZ * (tlWCap / tlWL); }
    tlWindOff = vec3<f32>(tlWindXZ.x, -min(tlWL, tlWCap) * (0.10 + 0.04 * tlMfIn), tlWindXZ.y);
  } else {
    tlPush = (tlSwayK * cp.tlSway.x + tlGauss * cp.tlSway.y) * tlBend;
    tlFl = tlF * cp.tlSway.z * tlGustK * clamp(tlRel, 0.0, 1.0);
    tlWindOff = vec3<f32>(tlDir.x * tlPush, -abs(tlPush) * 0.1, tlDir.y * tlPush);
  }

  let tlCs = cos(tlAng);
  let tlSn = sin(tlAng);
  let tlOx = (tlSx * tlCs - tlSy * tlSn) * tlHalf;
  let tlOy = (tlSx * tlSn + tlSy * tlCs) * tlHalf;
  let tlFwd = normalize(tlRest - camera.uCameraPosition.xyz);
  let tlRx = cross(tlFwd, vec3<f32>(0.0, 1.0, 0.0));
  let tlRight = select(vec3<f32>(1.0, 0.0, 0.0), normalize(tlRx), length(tlRx) > 0.001);
  let tlUp = cross(tlRight, tlFwd);

  let tlCardOff = (tlRight * tlOx + tlUp * tlOy + tlN * tlFl) * tlCardK;
  worldPosition = vec4<f32>(tlRest + tlCardOff + tlWindOff, worldPosition.w);
  output.position = camera.uViewProjectionMatrix * worldPosition;
  output.vUV = uv;

  {{vertexEnd}}

  return output;
}

@fragment
fn mainFragment(input: FragmentInput) {
  let texA = textureSample(uLeafTex, uLeafSamp, input.vUV).a;
  let tlUvd = max(length(dpdx(input.vUV)), length(dpdy(input.vUV))) * cp.tlAlpha.x;
  let tlLod = max(log2(max(tlUvd, 0.00001)), 0.0);
  if (texA * (1.0 + tlLod * cp.tlAlpha.y) < 0.45) {
    discard;
  }
}
`,
};

interface CanopySource {
  material: BaseMaterial3D;
  atlasTexture: Texture;
  useField: boolean;
}

let registeredCanopy: CanopySource | null = null;

/** Registers the shared canopy card source for `CanopyDepthPrePass`. */
export function registerCanopyPrepass(material: BaseMaterial3D, atlasTexture: Texture, useField: boolean): void {
  registeredCanopy = { material, atlasTexture, useField };
}

/** Opts a rigid single-sided occluder material into `DepthPrePass`. */
export function enableZPrepass(material: BaseMaterial3D | null | undefined): void {
  if (!PERF15.zPrepass || AA.mode === 'msaa' || !material || material.doubleSided) return;
  material.enablePass('zprepass');
}

/** Returns the allocated custom bit for `'zprepass'` (needed by manual `BatchedMesh3D.setPassesAt` calls). */
export function zPrepassBit(): number {
  if (!PERF15.zPrepass || AA.mode === 'msaa') return 0;
  return passBitRegistry.getOrAllocate('zprepass');
}

/**
 * Wraps WebGPU pipeline creation so color passes testing against pre-populated scene depth
 * use `'less-equal'` instead of `'less'`, keeping pre-passed surfaces exact without z-fighting.
 */
export function installLessEqualDepth(device: GPUDevice): void {
  if (!PERF15.zPrepass || AA.mode === 'msaa') return;
  const origCreateModule = device.createShaderModule.bind(device);
  const origSync = device.createRenderPipeline.bind(device);
  const origAsync = device.createRenderPipelineAsync.bind(device);
  const rigidPrepassModules = new WeakSet<GPUShaderModule>();
  const canopyPrepassModules = new WeakSet<GPUShaderModule>();
  device.createShaderModule = (desc: GPUShaderModuleDescriptor): GPUShaderModule => {
    const mod = origCreateModule(desc);
    if (desc.code.includes('/* zprepass:canopy */')) {
      canopyPrepassModules.add(mod);
    } else if (desc.code.includes('/* zprepass:rigid */')) {
      rigidPrepassModules.add(mod);
    }
    return mod;
  };
  const patch = (desc: GPURenderPipelineDescriptor): GPURenderPipelineDescriptor => {
    const ds = desc.depthStencil;
    if (ds) {
      if (canopyPrepassModules.has(desc.vertex.module)) {
        return {
          ...desc,
          depthStencil: { ...ds, depthBias: 2, depthBiasSlopeScale: 1.0 },
        };
      }
      if (rigidPrepassModules.has(desc.vertex.module)) {
        return {
          ...desc,
          depthStencil: { ...ds, depthBias: 1, depthBiasSlopeScale: 0.5 },
        };
      }
    }
    const targets = desc.fragment?.targets;
    if (!targets) return desc;
    if (Array.isArray(targets)) {
      if (targets.length === 0) return desc;
    } else if (targets[Symbol.iterator]().next().done) {
      return desc;
    }
    if (!ds || ds.depthCompare !== 'less') return desc;
    return {
      ...desc,
      depthStencil: { ...ds, depthCompare: 'less-equal' },
    };
  };
  device.createRenderPipeline = (desc: GPURenderPipelineDescriptor) => origSync(patch(desc));
  device.createRenderPipelineAsync = (desc: GPURenderPipelineDescriptor) => origAsync(patch(desc));
}

/** Depth-only prepass for rigid static occluder geometry (`pass: 'zprepass'`). */
export class DepthPrePass extends ForwardRenderPass {
  constructor(renderer: WebGLRenderer | WebGPURenderer) {
    const state = new State();
    state.depthTest = true;
    state.depthMask = true;
    state.culling = true;
    state.clockwiseFrontFace = false;
    state.blend = false;
    super({
      renderer: renderer as never,
      name: 'zprepass',
      description: 'Depth prepass for rigid static occluders.',
      sort: 'key',
      descriptor: {
        shaderDescriptor: {
          bitsGpu: [zPrepassGlobalBitGpu],
          template: rigidZPrepassTemplate as never,
          includeGlobal: false,
        },
        state,
      },
    });
  }

  override setup(b: PassBuilder): void {
    b.writeDepth(b.targetDepth);
  }
}

/** Depth-only prepass for alpha-tested forest leaf cards (`pass: 'zprepassCanopy'`). */
export class CanopyDepthPrePass extends ForwardRenderPass {
  private readonly _uniforms = new UniformGroup(
    {
      tlWind: { value: new Float32Array([1, 0, 0, 0]), type: 'vec4<f32>' },
      tlSway: { value: new Float32Array([0.07, 0.32, 0.035, 9]), type: 'vec4<f32>' },
      tlAlpha: { value: new Float32Array([1024, 0.32, 1, 1]), type: 'vec4<f32>' },
      tlLod: { value: new Float32Array([26, 64, 0.55, 0]), type: 'vec4<f32>' },
      mfBounds: { value: new Float32Array([0, 0, 1, 1]), type: 'vec4<f32>' },
      mfInfo: { value: new Float32Array([0, 0, 0, 0]), type: 'vec4<f32>' },
    },
    { isStatic: true },
  );
  private _lastAtlasSource: Texture['source'] | null = null;
  private readonly _bindGroup = new BindGroup({
    cp: this._uniforms,
    uLeafTex: Texture.WHITE.source,
    uLeafSamp: Texture.WHITE.source.style,
    uFieldTex: MEADOW_FIELD_TEXTURE.source,
    uFieldSamp: MEADOW_FIELD_TEXTURE.source.style,
  });

  constructor(renderer: WebGLRenderer | WebGPURenderer) {
    const state = new State();
    state.depthTest = true;
    state.depthMask = true;
    state.culling = false;
    state.clockwiseFrontFace = false;
    state.blend = false;
    super({
      renderer: renderer as never,
      name: 'zprepassCanopy',
      description: 'Alpha-tested depth prepass for forest canopy leaf cards.',
      sort: 'key',
      descriptor: {
        shaderDescriptor: {
          bitsGpu: [zPrepassGlobalBitGpu, canopyPrepassBit],
          template: canopyZPrepassTemplate as never,
          includeGlobal: false,
        },
        state,
      },
    });
  }

  override setup(b: PassBuilder): void {
    b.writeDepth(b.targetDepth);
  }

  override prepare(session: RenderSession): void {
    const src = registeredCanopy;
    if (src) {
      const data = (src.material as unknown as { data: Record<string, Float32Array | number[]> }).data;
      const u = this._uniforms.uniforms as Record<string, Float32Array>;
      if (data.tlWind) u.tlWind.set(data.tlWind);
      if (data.tlSway) u.tlSway.set(data.tlSway);
      if (data.tlAlpha) u.tlAlpha.set(data.tlAlpha);
      if (data.tlLod) u.tlLod.set(data.tlLod);
      if (data.mfBounds) u.mfBounds.set(data.mfBounds);
      if (data.mfInfo) {
        u.mfInfo[0] = data.mfInfo[0] ?? 0;
        u.mfInfo[1] = src.useField ? 1 : 0;
      } else {
        u.mfInfo[0] = 0;
        u.mfInfo[1] = src.useField ? 1 : 0;
      }
      this._uniforms.update();
      const gpuRenderer = session.renderer as WebGPURenderer;
      gpuRenderer.ubo?.updateUniformGroup?.(this._uniforms);
      if (this._lastAtlasSource !== src.atlasTexture.source) {
        this._lastAtlasSource = src.atlasTexture.source;
        this._bindGroup.setResource(src.atlasTexture.source, 'uLeafTex');
        this._bindGroup.setResource(src.atlasTexture.source.style, 'uLeafSamp');
      }
    }

    super.prepare(session);

    const batches = session.view3d._meshBatches;
    for (let i = 0; i < batches.length; i++) {
      const list = batches[i].drawLists[this.bit];
      if (!list) continue;
      const cmds = list.commandList.commands;
      for (let c = 0; c < list.commandList.count; c++) {
        const shader = cmds[c]?.shader as unknown as { groups?: unknown[] } | undefined;
        if (shader?.groups && shader.groups[2] !== this._bindGroup) {
          shader.groups[2] = this._bindGroup;
        }
      }
    }
  }
}
