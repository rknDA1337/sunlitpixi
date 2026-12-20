import { ForwardRenderPass, type MeshPassOptions, type PassContext, type RenderGraph } from '@pixi/3d';
import { OutlinePass, solidMeshDescriptor } from '@pixi/3d/extras';
import { RendererType } from 'pixi.js';
import { INK_AIR, lin, POST } from './palette';

/**
 * Ink outline for opted-in meshes (owner: look-dev; art bible section 6). Same pass name ('outline'), same opt-in
 * (`passes: { outline: true }` / the factory's `outline` option) and same inverted-hull idea as @pixi/3d's
 * OutlinePass, with two fixes for a crisp ligne-claire line:
 *
 * - Colour: the pass writes into the LINEAR HDR buffer (the ink filter is the only tone curve), so the ink is
 *   written as its linear value. Before, the sRGB bytes of `#2A2118` were written as linear values and came out
 *   as a muddy tan (111, 99, 87) on screen.
 * - Width: the hull grows in SCREEN space (clip space, along the projected normal), not in object space, so the
 *   line is `POST.outlinePx` px at 1080 p (scaled with the resolution: a constant NDC offset), the same on a
 *   tiny snail and a big rider, and never a 40 px band near the camera. It thins to `POST.outlineFar` of that
 *   width from 12 to 60 m, so far props do not get heavy rims.
 * - Distance (wave 5 G5, `INK_AIR` in palette.ts): far meadow lines mix toward the fog colour (at least as much as
 *   the scene fog, so a line never stays black around a hazed object) and thin a little more. Near lines and the
 *   dungeon are unchanged.
 */
const inkOutlineTemplate = {
  bindGroups: [{ name: 'global', ubo: true }, 'camera'],
  gpu: `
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
  var normal = input.aNormal;
  var tangent = vec3<f32>(0.0);

  let renderable = uRenderableStorage[uRenderableInstanceStorage[ii].id];
  let batchWorldMatrix = uRenderableStorage[0].transform;
  var modelMatrix = batchWorldMatrix * renderable.transform;

  {{vertexInput}}

  let worldPosition = modelMatrix * vec4<f32>(position.xyz, 1.0);
  var clip = camera.uViewProjectionMatrix * worldPosition;
  // screen direction of the normal at this vertex: d(clip.xy / clip.w) along the projected normal
  let cn = camera.uViewProjectionMatrix * vec4<f32>((modelMatrix * vec4<f32>(normal, 0.0)).xyz, 0.0);
  let aspect = camera.uProjectionMatrix[1][1] / max(camera.uProjectionMatrix[0][0], 0.0001);
  var dir = (cn.xy * clip.w - clip.xy * cn.w) * vec2<f32>(aspect, 1.0);
  let len = length(dir);
  dir = select(vec2<f32>(0.0), dir / len, len > 0.000001);
  // wave 3 M2: the ink follows the zone the mesh stands in (dungeon below y -30..-50; DUNGEON_ORIGIN.y is -80)
  let inkZone = smoothstep(-30.0, -50.0, worldPosition.y);
  // wave 5 G5: far meadow lines thin a little more (INK_AIR ramp; 1 nearer than INK_AIR_NEAR and in the dungeon)
  let airThin = mix(1.0, INK_AIR_THIN, smoothstep(INK_AIR_NEAR, INK_AIR_FAR, clip.w) * (1.0 - inkZone));
  let taper = mix(1.0, SOLID_FAR, smoothstep(12.0, 60.0, clip.w)) * airThin;
  output.vInkDepth = clip.w;
  clip = vec4<f32>(clip.xy + dir / vec2<f32>(aspect, 1.0) * (SOLID_EXTRUDE * taper * clip.w), clip.zw);
  output.position = clip;
  output.vInkZone = inkZone;

  {{vertexEnd}}

  return output;
}

@fragment
fn mainFragment(input: FragmentInput) -> @location(0) vec4<f32> {
  let zoneK = clamp(input.vInkZone, 0.0, 1.0);
  let ink0 = mix(vec3<f32>(SOLID_R, SOLID_G, SOLID_B), vec3<f32>(INK_DUNGEON_R, INK_DUNGEON_G, INK_DUNGEON_B), zoneK);
  // wave 5 G5 (ink lines by distance): a far meadow line takes the air like the object it bounds (the same linear
  // fog as the materials), and at least INK_AIR_MAX of the fog colour at the far end of its own ramp (so it also
  // softens when the fog is lifted: high cameras, the dawn air). 0 nearer than both starts and in the dungeon.
  let airFog = smoothstep(global.uFogParams.x, global.uFogParams.y, input.vInkDepth);
  let air = max(airFog, INK_AIR_MAX * smoothstep(INK_AIR_NEAR, INK_AIR_FAR, input.vInkDepth)) * (1.0 - zoneK);
  let ink = mix(ink0, global.uFogColor, air);
  return vec4<f32>(ink, 1.0);
}
`,
  gl: {
    vertex: `#version 300 es

{{header}}

void main() {
  mat4 modelMatrix;
  vec4 position;
  vec3 normal = aNormal;
  vec3 tangent = vec3(0.0);

  {{input}}

  position.xyz += normalize(normal) * 0.02;

  vec4 worldPosition = modelMatrix * position;
  gl_Position = uViewProjectionMatrix * worldPosition;

  {{end}}
}`,
    fragment: `#version 300 es
out vec4 fragColor;

{{header}}

void main() {
  fragColor = vec4(SOLID_R, SOLID_G, SOLID_B, 1.0);
}`,
  },
};

/**
 * Extra overrides: the far taper, and (wave 3 M2) the dungeon ink. The solid-mesh bit declares EXTRUDE and the meadow
 * colour. The hull's zone comes from its world height (a varying), so a skeleton is always drawn in the dungeon ink and a
 * snail in the meadow ink, also during the portal crossing. (The portal feed is drawn without the outline pass.)
 */
const inkOutlineFarBit = {
  name: 'inkOutlineFar',
  interStage: { vInkZone: 'f32', vInkDepth: 'f32' },
  overrideDefs: {
    SOLID_FAR: { type: 'f32', default: 0.55 },
    INK_DUNGEON_R: { type: 'f32', default: 0 },
    INK_DUNGEON_G: { type: 'f32', default: 0 },
    INK_DUNGEON_B: { type: 'f32', default: 0 },
    INK_AIR_NEAR: { type: 'f32', default: 80 },
    INK_AIR_FAR: { type: 'f32', default: 280 },
    INK_AIR_MAX: { type: 'f32', default: 0 },
    INK_AIR_THIN: { type: 'f32', default: 1 },
  },
};

/** Drop-in OutlinePass (same type for main.ts) with the screen-space ink hull. */
export class InkOutlinePass extends OutlinePass {
  constructor() {
    super({ width: 0, color: POST.outlineColor });
    const ink = lin(POST.outlineColor);
    const inkD = lin(POST.outlineColorDungeon);
    const base = solidMeshDescriptor({ color: [ink[0], ink[1], ink[2]], extrude: (POST.outlinePx * 2) / 1080 });
    const descriptor = {
      ...base,
      bitsGpu: [...(base.bitsGpu ?? []), inkOutlineFarBit],
      template: inkOutlineTemplate,
      overrides: {
        ...base.overrides,
        SOLID_FAR: POST.outlineFar,
        INK_DUNGEON_R: inkD[0],
        INK_DUNGEON_G: inkD[1],
        INK_DUNGEON_B: inkD[2],
        INK_AIR_NEAR: INK_AIR.near,
        INK_AIR_FAR: INK_AIR.far,
        INK_AIR_MAX: INK_AIR.max,
        INK_AIR_THIN: INK_AIR.thin,
      },
    };
    // MeshPass builds its ForwardRenderPass from `_options.descriptor` in build(), after construction.
    (this as unknown as { _options: { descriptor: { shaderDescriptor: unknown } } })._options.descriptor.shaderDescriptor =
      descriptor;
  }

  override build(graph: RenderGraph, ctx: PassContext): void {
    const options = (this as unknown as { _options: MeshPassOptions })._options;
    graph.addPass(
      new ForwardRenderPass({
        renderer: ctx.renderer,
        name: options.name,
        description: options.description,
        descriptor: options.descriptor,
        sort: options.sort ?? 'key',
        camera: options.camera,
        attachedOutputs: !options.camera && ctx.renderer.type === RendererType.WEBGPU ? graph.sceneOutputs : undefined,
      }),
    );
  }
}
