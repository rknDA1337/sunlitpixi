import {
  ForwardRenderPass,
  type ColorHandle,
  type DepthHandle,
  type Mesh3D,
  type PassBuilder,
  type RenderGraph,
  type RenderSession,
  type ShaderBit,
} from '@pixi/3d';
import {
  BindGroup,
  CLEAR,
  Rectangle,
  RenderTexture,
  RendererType,
  State,
  Texture,
  TextureStyle,
  UniformGroup,
  type Renderer,
  type WebGLRenderer,
  type WebGPURenderer,
} from 'pixi.js';
import { GPU_CAPS } from '../../../engine/gpuCaps';
import { PERF14 } from '../../../look/perf14Flag';
import { WATER10_ALIVE, WATER10_SSR, water10AliveOn } from './water10Flag';

export interface WaterSsrPassOptions {
  renderer: Renderer;
  graph: RenderGraph;
  opaqueColorHandle: ColorHandle;
  opaqueDepthHandle: DepthHandle;
  opaqueHiZHandle: ColorHandle;
  condition?: (session: RenderSession) => boolean;
}

const waterSsrMeshes: Mesh3D[] = [];
let waterSsrTexture: RenderTexture | null = null;

/** Registers a stream ribbon mesh so `WaterSsrPass` renders it into the half-res `wfSsr` texture. */
export function registerWaterSsrMesh(mesh: Mesh3D): void {
  mesh.enablePass('waterSsr');
  if (!waterSsrMeshes.includes(mesh)) {
    waterSsrMeshes.push(mesh);
  }
}

/**
 * Returns the persistent half-res `rgba16float` water SSR render texture.
 * Starts as a 1x1 zero-initialized placeholder until `WaterSsrPass` runs.
 */
export function getWaterSsrTexture(): Texture {
  if (!waterSsrTexture) {
    waterSsrTexture = RenderTexture.create({
      width: 1,
      height: 1,
      resolution: 1,
      format: 'rgba16float',
      scaleMode: 'linear',
      addressMode: 'clamp-to-edge',
      autoGenerateMipmaps: false,
      autoGarbageCollect: false,
      antialias: false,
      dynamic: true,
      label: 'waterSsr',
    });
  }
  return waterSsrTexture;
}

const A_SKY = WATER10_ALIVE && water10AliveOn('sky');

function buildWaterSsrWgsl(hiZIsU32: boolean): string {
  const hiZLoadBody = hiZIsU32
    ? `  return unpack2x16float(textureLoad(gHiZ, coord, mip).r);`
    : `  return textureLoad(gHiZ, coord, mip).rg;`;

  return /* wgsl */ `
fn wfHash(p: vec2<f32>) -> f32 {
  var p3 = fract(vec3<f32>(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

fn wfNoise2(p: vec2<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(wfHash(i), wfHash(i + vec2<f32>(1.0, 0.0)), u.x),
             mix(wfHash(i + vec2<f32>(0.0, 1.0)), wfHash(i + vec2<f32>(1.0, 1.0)), u.x), u.y);
}

fn wfRnm(n1In: vec3<f32>, n2In: vec3<f32>) -> vec3<f32> {
  let n1 = n1In + vec3<f32>(0.0, 0.0, 1.0);
  let n2 = n2In * vec3<f32>(-1.0, -1.0, 1.0);
  return normalize(n1 * dot(n1, n2) / max(n1.z, 1e-4) - n2);
}

fn wfUnpack(rg: vec2<f32>, str: f32) -> vec3<f32> {
  let xy = (rg * 2.0 - 1.0) * str;
  let z = sqrt(max(1.0 - dot(xy, xy), 0.04));
  return normalize(vec3<f32>(xy, z));
}

fn wfLinDepth(rawD: f32) -> f32 {
  let p = camera.uProjectionMatrix;
  return p[3].z / min(rawD + p[2].z, -1e-6);
}

fn wsrDecode(c: vec3<f32>) -> vec3<f32> {
  return select(c, pow(max(c, vec3<f32>(0.0)), vec3<f32>(2.2)), wsr.wfCfg.x > 0.5);
}

fn wsrLoadHiZ(viewUv: vec2<f32>, mip: i32) -> vec2<f32> {
  let dims = vec2<i32>(textureDimensions(gHiZ, mip));
  let coord = clamp(vec2<i32>(viewUv * vec2<f32>(dims)), vec2<i32>(0), dims - vec2<i32>(1));
${hiZLoadBody}
}

fn wsrTrace(wp: vec3<f32>, inNormal: vec3<f32>, vColor: vec4<f32>) -> vec4<f32> {
  let t = wsr.wfTime.x;
  let flowSpeed = wsr.wfTime.y;
  let flowDir = vColor.rg * 2.0 - 1.0;
  let flow = flowDir * flowSpeed;
  let rapids = clamp(vColor.a, 0.0, 1.0);
  let dist = distance(camera.uCameraPosition.xyz, wp);

  // Macro + soft mid wave normals (precompute derivatives before any early return)
  let cycle = t * 0.24;
  let jit = wfNoise2(wp.xz * 0.22) * 0.35;
  let p0 = fract(cycle + jit);
  let p1 = fract(cycle + 0.5 + jit);
  let blendW = abs(2.0 * p0 - 1.0);
  let macroUv = wp.xz * 0.24;
  let wA0 = textureSample(wfWavesA, wfWavesSampler, macroUv - flow * p0 * 0.65);
  let wA1 = textureSample(wfWavesA, wfWavesSampler, macroUv - flow * p1 * 0.65 + vec2<f32>(0.37, 0.61));
  let wA = mix(wA0, wA1, blendW);

  let midFade = 1.0 - smoothstep(18.0, 50.0, dist);
  let midBase = mat2x2<f32>(0.7986, 0.6018, -0.6018, 0.7986) * wp.xz * 0.71;
  let midUv0 = midBase - flow * p0 * 1.17;
  let midUv1 = midBase - flow * p1 * 1.17 + vec2<f32>(0.23, 0.71);
  let dMid0x = dpdx(midUv0);
  let dMid0y = dpdy(midUv0);
  let dMid1x = dpdx(midUv1);
  let dMid1y = dpdy(midUv1);

  let nMac = wfUnpack(wA.rg, 0.15 + 0.24 * rapids);
  var nMidRefl = vec3<f32>(0.0, 0.0, 1.0);
  if (midFade > 0.001) {
    let wM = mix(
      textureSampleGrad(wfWavesB, wfWavesSampler, midUv0, dMid0x, dMid0y),
      textureSampleGrad(wfWavesB, wfWavesSampler, midUv1, dMid1x, dMid1y),
      blendW,
    );
    nMidRefl = wfUnpack(wM.rg, (0.055 + 0.08 * rapids) * midFade);
  }

  let gN = normalize(inNormal);
  let farFade = 1.0 - smoothstep(26.0, 72.0, dist);
  let nReflTan = wfRnm(nMac, nMidRefl);
  var wfReflN = normalize(vec3<f32>(gN.x + nReflTan.x * 0.72, max(gN.y, 0.2), gN.z - nReflTan.y * 0.72));
  wfReflN = normalize(mix(gN, wfReflN, mix(0.25, 1.0, farFade)));

  let dnx = dpdx(wfReflN);
  let dny = dpdy(wfReflN);
  let nVar = dot(dnx, dnx) + dot(dny, dny);
  let wfReflRough = clamp(0.022 + sqrt(nVar) * 0.85 + smoothstep(25.0, 85.0, dist) * 0.06, 0.022, 0.24);

  if (wsr.wfRefl.x <= 0.0) { return vec4<f32>(0.0); }

  let V = normalize(camera.uCameraPosition.xyz - wp);
  let vm = camera.uViewMatrix;
  let camFwd = -vec3<f32>(vm[0].z, vm[1].z, vm[2].z);
  let Nr = normalize(mix(vec3<f32>(0.0, 1.0, 0.0), wfReflN, wsr.wfRefl.w));
  var Rs = reflect(-V, Nr);
  Rs.y = max(Rs.y, 0.02);
  Rs = normalize(Rs);
  let fwdFade = smoothstep(-0.08, 0.32, dot(Rs, camFwd));
  if (fwdFade <= 0.005) { return vec4<f32>(0.0); }

  let dDims = vec2<f32>(textureDimensions(uOpaqueDepthTexture));
  let cDims = vec2<f32>(textureDimensions(uOpaqueColorTexture));
  let hiZDims0 = vec2<f32>(textureDimensions(gHiZ, 0));
  let maxLod = f32(textureNumLevels(uOpaqueColorTexture) - 1u);
  let uvMax = camera.uViewportUVScale;
  let wZ = -(vm * vec4<f32>(wp, 1.0)).z;

  let isMid = dist > 22.0;
  let isFar = dist > 44.0;
  var stepLen = select(select(0.22, 0.30, isMid), 0.42, isFar);
  let growth = 1.68;
  let ro = wp + vec3<f32>(0.0, 0.035, 0.0) + Rs * 0.07;
  let clipO = camera.uViewProjectionMatrix * vec4<f32>(ro, 1.0);
  let clipD = camera.uViewProjectionMatrix * vec4<f32>(Rs, 0.0);

  let oNdc = clipO.xy / max(clipO.w, 1e-4);
  var prevViewUv = vec2<f32>(oNdc.x * 0.5 + 0.5, 0.5 - oNdc.y * 0.5);
  var prevRayZ = clipO.w;

  var tCur = 0.0;
  var tPrev = 0.0;
  var hit = false;
  var hitUv = vec2<f32>(0.0);
  var hitNdc = vec2<f32>(0.0);
  var hitDist = 0.0;
  var prevDiff = -1.0;

  // 10-step Hi-Z accelerated ray march against opaqueHiZ + opaqueDepth refinement
  for (var i = 0; i < 10; i = i + 1) {
    tPrev = tCur;
    tCur += stepLen;
    if (tCur > 63.0) { break; }
    let clip = clipO + clipD * tCur;
    if (clip.w <= 0.15) { break; }
    let ndc = clip.xy / clip.w;
    if (abs(ndc.x) > 1.02 || abs(ndc.y) > 1.02) { break; }
    let viewUv = vec2<f32>(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
    let uv = viewUv * uvMax;

    let pxSpan = length((viewUv - prevViewUv) * hiZDims0 * 2.0);
    let mip = clamp(i32(floor(log2(max(pxSpan, 1.0)))), 0, 5);
    let hz = wsrLoadHiZ(clamp(viewUv, vec2<f32>(0.0), vec2<f32>(1.0)), mip);
    let thick = max(0.32, stepLen * 1.85 + clip.w * 0.022);
    let minHitZ = select(wZ - 0.08, wZ + 0.06, i == 0);

    if (clip.w < hz.x && prevRayZ < hz.x) {
      prevDiff = clip.w - hz.x;
    } else {
      if (mip > 0) {
        let tMid = 0.5 * (tPrev + tCur);
        let mClip = clipO + clipD * tMid;
        if (mClip.w > 0.15) {
          let mNdc = mClip.xy / mClip.w;
          if (abs(mNdc.x) <= 1.02 && abs(mNdc.y) <= 1.02) {
            let mUv = vec2<f32>(mNdc.x * 0.5 + 0.5, 0.5 - mNdc.y * 0.5) * uvMax;
            let mSz = wfLinDepth(textureLoad(uOpaqueDepthTexture, clamp(vec2<i32>(mUv * dDims), vec2<i32>(0), vec2<i32>(dDims) - vec2<i32>(1)), 0));
            let mDiff = mClip.w - mSz;
            let mThick = max(0.32, stepLen * 0.925 + mClip.w * 0.022);
            if (mDiff > 0.0 && mDiff < mThick && mSz > max(minHitZ, 0.2) && prevDiff <= 0.08) {
              var lo = tPrev;
              var hi = tMid;
              hitUv = mUv;
              hitNdc = mNdc;
              for (var b = 0; b < 3; b = b + 1) {
                let mid = 0.5 * (lo + hi);
                let mc = clipO + clipD * mid;
                let mndc = mc.xy / max(mc.w, 1e-4);
                let muv = vec2<f32>(mndc.x * 0.5 + 0.5, 0.5 - mndc.y * 0.5) * uvMax;
                let msz = wfLinDepth(textureLoad(uOpaqueDepthTexture, clamp(vec2<i32>(muv * dDims), vec2<i32>(0), vec2<i32>(dDims) - vec2<i32>(1)), 0));
                if (mc.w > msz) { hi = mid; hitUv = muv; hitNdc = mndc; } else { lo = mid; }
              }
              hitDist = hi;
              hit = true;
              break;
            }
          }
        }
      }

      let sz = wfLinDepth(textureLoad(uOpaqueDepthTexture, clamp(vec2<i32>(uv * dDims), vec2<i32>(0), vec2<i32>(dDims) - vec2<i32>(1)), 0));
      let diff = clip.w - sz;
      if (diff > 0.0 && diff < thick && sz > max(minHitZ, 0.2) && prevDiff <= 0.08) {
        var lo = tPrev;
        var hi = tCur;
        hitUv = uv;
        hitNdc = ndc;
        for (var b = 0; b < 3; b = b + 1) {
          let mid = 0.5 * (lo + hi);
          let mc = clipO + clipD * mid;
          let mndc = mc.xy / max(mc.w, 1e-4);
          let muv = vec2<f32>(mndc.x * 0.5 + 0.5, 0.5 - mndc.y * 0.5) * uvMax;
          let msz = wfLinDepth(textureLoad(uOpaqueDepthTexture, clamp(vec2<i32>(muv * dDims), vec2<i32>(0), vec2<i32>(dDims) - vec2<i32>(1)), 0));
          if (mc.w > msz) { hi = mid; hitUv = muv; hitNdc = mndc; } else { lo = mid; }
        }
        hitDist = hi;
        hit = true;
        break;
      }
      prevDiff = diff;
    }

    prevViewUv = viewUv;
    prevRayZ = clip.w;
    stepLen *= growth;
  }

  if (hit) {
    let edge = min(min(hitNdc.x + 1.0, 1.0 - hitNdc.x), min(hitNdc.y + 1.0, 1.0 - hitNdc.y));
    let farSsrCap = mix(1.0, 0.36, smoothstep(28.0, 62.0, dist));
    let conf = smoothstep(0.0, 0.14, edge) * fwdFade * (1.0 - smoothstep(42.0, 62.0, hitDist)) * farSsrCap;
    let lod = min(clamp(0.85 + wfReflRough * 6.5 + hitDist * 0.06, 0.85, 3.2), maxLod);
    let inset = min(exp2(lod) * 0.5 / cDims, uvMax * 0.5);
    let vOff = vec2<f32>(0.0, (2.2 / cDims.y) * (1.0 + hitDist * 0.12));
    let ssrRaw = wsrDecode(
      textureSampleLevel(uOpaqueColorTexture, uBrdfLutSampler, clamp(hitUv, inset, uvMax - inset), lod).rgb * 0.5
    + textureSampleLevel(uOpaqueColorTexture, uBrdfLutSampler, clamp(hitUv - vOff, inset, uvMax - inset), lod).rgb * 0.25
    + textureSampleLevel(uOpaqueColorTexture, uBrdfLutSampler, clamp(hitUv + vOff, inset, uvMax - inset), lod).rgb * 0.25);
    var ssrCol = min(ssrRaw, vec3<f32>(1.45));
    let sL = dot(ssrCol, vec3<f32>(0.2126, 0.7152, 0.0722));
    ssrCol = max(mix(vec3<f32>(sL), ssrCol, 1.08), vec3<f32>(0.0)) * wsr.wfRefl.x;
    return vec4<f32>(ssrCol * conf, conf);
  }

  // On-screen sky dome / far scenery fallback where the ray leaves the near scene
  let sc = camera.uViewProjectionMatrix * vec4<f32>(wp + Rs * 300.0, 1.0);
  if (sc.w > 1.0) {
    let sndc = sc.xy / sc.w;
    let sEdge = smoothstep(0.0, ${A_SKY ? '0.08' : '0.18'}, min(min(sndc.x + 1.0, 1.0 - sndc.x), min(sndc.y + 1.0, 1.0 - sndc.y)));
    if (sEdge > 0.001) {
      let suv = vec2<f32>(sndc.x * 0.5 + 0.5, 0.5 - sndc.y * 0.5) * uvMax;
      let ssz = wfLinDepth(textureLoad(uOpaqueDepthTexture, clamp(vec2<i32>(suv * dDims), vec2<i32>(0), vec2<i32>(dDims) - vec2<i32>(1)), 0));
      if (ssz > 180.0) {
        let lod = min(clamp(wfReflRough * 5.0 + 0.5, 0.0, 3.0), maxLod);
        let inset = min(exp2(lod) * 0.5 / cDims, uvMax * 0.5);
        var skyTap = min(wsrDecode(textureSampleLevel(uOpaqueColorTexture, uBrdfLutSampler, clamp(suv, inset, uvMax - inset), lod).rgb), vec3<f32>(1.45));
        let skyL = dot(skyTap, vec3<f32>(0.2126, 0.7152, 0.0722));
        skyTap = max(mix(vec3<f32>(skyL), skyTap, 1.08), vec3<f32>(0.0));
        let conf = sEdge * fwdFade;
        let outCol = skyTap * (wsr.wfRefl.x * 0.92);
        return vec4<f32>(outCol * conf, conf);
      }
    }
  }

  return vec4<f32>(0.0);
}
`;
}

const waterSsrTemplate = {
  bindGroups: [{ name: 'global', ubo: true }, 'camera', 'wsr'],
  gpu: /* wgsl */ `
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

  let inst = uRenderableInstanceStorage[ii];
  let renderable = uRenderableStorage[inst.id];
  let batchWorldMatrix = uRenderableStorage[0].transform;
  var modelMatrix = batchWorldMatrix * renderable.transform;

  {{vertexInput}}

  let wPos = (modelMatrix * position).xyz;
  let wT = wsr.wfTime.x;
  let wAmp = wsr.wfTime.z * smoothstep(0.04, 0.24, input.aColor.b);
  let w1 = sin(wPos.x * 2.7 + wPos.z * 1.9 - wT * 2.6);
  let w2 = sin(wPos.x * -1.8 + wPos.z * 3.1 - wT * 3.2);
  position.y += (w1 * 0.6 + w2 * 0.4) * wAmp;

  let worldPosition = modelMatrix * position;
  let modelMatrix3 = mat3x3<f32>(modelMatrix[0].xyz, modelMatrix[1].xyz, modelMatrix[2].xyz);
  let normalScale = 1.0 / vec3<f32>(
    dot(modelMatrix3[0], modelMatrix3[0]),
    dot(modelMatrix3[1], modelMatrix3[1]),
    dot(modelMatrix3[2], modelMatrix3[2])
  );
  let worldNormal = modelMatrix3 * (input.aNormal * normalScale);

  output.position = camera.uViewProjectionMatrix * worldPosition;
  output.vPosition = worldPosition.xyz;
  output.vNormal = worldNormal;
  output.vColor = input.aColor;

  {{vertexEnd}}
  return output;
}

@fragment
fn mainFragment(input: FragmentInput) -> @location(0) vec4<f32> {
  return wsrTrace(input.vPosition, input.vNormal, input.vColor);
}
`,
};

function createWaterSsrBit(hiZIsU32: boolean): ShaderBit {
  return {
    name: hiZIsU32 ? 'waterSsrHiZU32' : 'waterSsrHiZF32',
    attributes: {
      aNormal: 'float32x3',
      aUV: 'float32x2',
      aColor: 'float32x4',
    },
    interStage: {
      vPosition: 'vec3<f32>',
      vNormal: 'vec3<f32>',
      vColor: 'vec4<f32>',
    },
    bindings: {
      wsr: {
        wfTime: 'vec4<f32>',
        wfRefl: 'vec4<f32>',
        wfCfg: 'vec4<f32>',
        gHiZ: hiZIsU32 ? 'texture_2d<u32>' : 'texture_2d<f32>',
        wfWavesA: 'texture_2d<f32>',
        wfWavesB: 'texture_2d<f32>',
        wfWavesSampler: 'sampler',
      },
    },
    gpu: {
      header: buildWaterSsrWgsl(hiZIsU32),
    },
  };
}

/**
 * Half-res water SSR pass that renders only registered stream ribbon mesh(es) into `waterSsrTexture`.
 * Runs between `CopyOpaquePass` (after `opaqueHiZ`) and `BlendedRefractionPass`.
 */
export class WaterSsrPass extends ForwardRenderPass {
  private readonly _graph: RenderGraph;
  private readonly _opaqueColorHandle: ColorHandle;
  private readonly _opaqueDepthHandle: DepthHandle;
  private readonly _opaqueHiZHandle: ColorHandle;
  private readonly _waterSsrHandle: ColorHandle;
  private readonly _cond?: (session: RenderSession) => boolean;
  private readonly _rect = new Rectangle();
  private readonly _wsrUniforms: UniformGroup;
  private readonly _wsrGroup: BindGroup;
  private _lastHiZGpu: unknown = null;
  private _lastWavesAUid = -1;
  private _lastWavesBUid = -1;

  constructor(options: WaterSsrPassOptions) {
    const hiZIsU32 = !GPU_CAPS.tier1;
    const state = new State();
    state.depthTest = false;
    state.depthMask = false;
    state.culling = true;
    state.blend = false;

    super({
      renderer: options.renderer as WebGLRenderer | WebGPURenderer,
      name: 'waterSsr',
      description: 'Half-res Hi-Z SSR pass for stream water ribbons.',
      sort: 'key',
      descriptor: {
        shaderDescriptor: {
          bitsGpu: [createWaterSsrBit(hiZIsU32)],
          template: waterSsrTemplate as never,
        },
        state,
      },
    });

    this._graph = options.graph;
    this._opaqueColorHandle = options.opaqueColorHandle;
    this._opaqueDepthHandle = options.opaqueDepthHandle;
    this._opaqueHiZHandle = options.opaqueHiZHandle;
    this._cond = options.condition;
    this._waterSsrHandle = options.graph.importColor(() => getWaterSsrTexture());

    const waveStyle = new TextureStyle({ addressMode: 'repeat', scaleMode: 'linear', mipmapFilter: 'linear' });
    this._wsrUniforms = new UniformGroup({
      wfTime: { value: new Float32Array(4), type: 'vec4<f32>' },
      wfRefl: { value: new Float32Array(4), type: 'vec4<f32>' },
      wfCfg: { value: new Float32Array(4), type: 'vec4<f32>' },
    });
    this._wsrGroup = new BindGroup({
      wsr: this._wsrUniforms,
      gHiZ: Texture.WHITE.source,
      wfWavesA: Texture.WHITE.source,
      wfWavesB: Texture.WHITE.source,
      wfWavesSampler: waveStyle,
    });
  }

  override setup(b: PassBuilder): void {
    b.sample(this._opaqueColorHandle, b.globalTextureBindings.opaqueColor);
    b.sample(this._opaqueDepthHandle, b.globalTextureBindings.opaqueDepth);
    b.sample(this._opaqueHiZHandle, { group: this._wsrGroup, slot: 'gHiZ' });
    b.produce(this._waterSsrHandle);
  }

  override condition(session: RenderSession): boolean {
    if (!PERF14.hiz || !WATER10_SSR) return false;
    let anyVisible = false;
    for (let i = 0; i < waterSsrMeshes.length; i++) {
      const m = waterSsrMeshes[i];
      if (!m.destroyed && m.worldVisible !== 0) {
        anyVisible = true;
        break;
      }
    }
    if (!anyVisible) return false;
    if (this._cond && !this._cond(session)) return false;
    return super.condition(session);
  }

  override prepare(session: RenderSession): void {
    this._graph.sceneViewport(session, this._rect);
    const halfW = Math.max(1, Math.ceil(this._rect.width / 2));
    const halfH = Math.max(1, Math.ceil(this._rect.height / 2));
    const rt = getWaterSsrTexture() as RenderTexture;
    if (rt.source.pixelWidth !== halfW || rt.source.pixelHeight !== halfH) {
      rt.resize(halfW, halfH, 1);
    }
    super.prepare(session);
  }

  override render(session: RenderSession): void {
    if (session.renderer.type !== RendererType.WEBGPU) return;
    const renderer = session.renderer as WebGPURenderer;

    let activeMesh: Mesh3D | null = null;
    for (let i = 0; i < waterSsrMeshes.length; i++) {
      const m = waterSsrMeshes[i];
      if (!m.destroyed && m.worldVisible !== 0) {
        activeMesh = m;
        break;
      }
    }
    if (!activeMesh) return;

    const mat = activeMesh.material as unknown as {
      data: { wfTime?: Float32Array; wfRefl?: Float32Array };
      textures: { wfWavesA?: Texture; wfWavesB?: Texture };
    };
    const u = this._wsrUniforms.uniforms as Record<string, Float32Array>;
    if (mat.data.wfTime) u.wfTime.set(mat.data.wfTime);
    if (mat.data.wfRefl) u.wfRefl.set(mat.data.wfRefl);
    const toneBit = (session.view3d as unknown as { _toneMappingBit?: unknown })._toneMappingBit;
    u.wfCfg[0] = toneBit !== null && toneBit !== undefined ? 1 : 0;
    this._wsrUniforms.update();

    const texA = mat.textures.wfWavesA ?? Texture.WHITE;
    const texB = mat.textures.wfWavesB ?? Texture.WHITE;
    const wavesAUid = texA.source.uid;
    const wavesBUid = texB.source.uid;
    if (wavesAUid !== this._lastWavesAUid) {
      this._wsrGroup.setResource(texA.source, 'wfWavesA');
    }
    if (wavesBUid !== this._lastWavesBUid) {
      this._wsrGroup.setResource(texB.source, 'wfWavesB');
    }

    const hiZTex = this._graph.getTexture(this._opaqueHiZHandle, session);
    const hiZGpu = renderer.texture.getGpuSource(hiZTex.source);
    if (hiZGpu !== this._lastHiZGpu || wavesAUid !== this._lastWavesAUid || wavesBUid !== this._lastWavesBUid) {
      this._lastHiZGpu = hiZGpu;
      this._lastWavesAUid = wavesAUid;
      this._lastWavesBUid = wavesBUid;
      const batches = (session.view3d as unknown as {
        _meshBatches: Array<{ drawLists: Record<number, { gpuData?: { bundleDirtyId: number } }> }>;
      })._meshBatches;
      for (let b = 0; b < batches.length; b++) {
        const list = batches[b].drawLists[this.bit];
        if (list?.gpuData) list.gpuData.bundleDirtyId++;
      }
    }

    for (let i = 0; i < waterSsrMeshes.length; i++) {
      const m = waterSsrMeshes[i] as unknown as {
        destroyed?: boolean;
        _passCache?: Record<number, { shader?: { groups: unknown[] } }>;
      };
      if (m.destroyed) continue;
      const shader = m._passCache?.[this.bit]?.shader;
      if (shader) shader.groups[2] = this._wsrGroup;
    }

    const rt = getWaterSsrTexture();
    (renderer.renderTarget as unknown as { finishRenderPass(): void }).finishRenderPass();
    renderer.renderTarget.bind({
      target: rt,
      clear: CLEAR.COLOR,
      clearColor: [0, 0, 0, 0],
      flipY: false,
    });
    super.render(session);
    (renderer.renderTarget as unknown as { finishRenderPass(): void }).finishRenderPass();
    session.activeTarget = null;
  }

  override destroy(): void {
    this._wsrGroup.destroy();
    super.destroy();
  }
}
