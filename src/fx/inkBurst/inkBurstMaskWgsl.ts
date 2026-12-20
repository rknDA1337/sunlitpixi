import type { ShaderBit } from '@pixi/3d';

/**
 * Mask shader for the ink burst (Neon's plan, docs/inkburst/neon-plan.md section 4.1). Every fleck is a camera-facing
 * quad at a world position that is a pure function of the burst age: a spherical shell with exponential drag, a late
 * tangential drift, a binary firefly stutter in the last 40 % of each fleck's life. The fragment draws a ragged
 * ink-splatter shape, soft-depth-tested against the resolved scene depth, additively into an rgba8unorm mask:
 * R = coverage (saturates inside clumps), G = coverage x 3D radial warmth.
 *
 * fx uniforms: uOrigin (origin xyz, burst age s), uParams (duration s, max radius m, camera near, camera far),
 * uViewport (1 / target width, 1 / target height, target height px, drag k). gDepth: the scene depth (single-sample).
 */
export const inkBurstMaskBit = {
  name: 'sunlitInkBurstMask',
  attributes: { aDir: 'float32x3', aSeed: 'float32x4', aCorner: 'float32x2' },
  interStage: { vLocalUv: 'vec2<f32>', vMeta: 'vec4<f32>' },
  bindings: {
    fx: { uOrigin: 'vec4<f32>', uParams: 'vec4<f32>', uViewport: 'vec4<f32>', gDepth: 'texture_depth_2d' },
  },
  gpu: { header: '' },
} as unknown as ShaderBit;

const VERTEX = /* wgsl */ `
@vertex
fn mainVertex(input: VertexInput) -> VertexOutput {
  var output: VertexOutput;
  let age = fx.uOrigin.w;
  let dur = fx.uParams.x;
  let u = clamp(age / dur, 0.0, 1.0);
  let speedMul = input.aSeed.x;
  let sizeSeed = input.aSeed.y;
  let lifeEnd = input.aSeed.z;
  let shapeSeed = input.aSeed.w;
  let life = u / max(lifeEnd, 0.001);

  // Per-fleck binary stutter in the last 40 % of its life (9..16 Hz, shrinking duty cycle; Neon review 1)
  let h1 = fract(sin(shapeSeed * 127.1 + 311.7) * 43758.5453);
  let h2 = fract(sin(shapeSeed * 269.5 + 183.3) * 43758.5453);
  let fk = clamp((life - 0.60) / 0.40, 0.0, 1.0);
  let hz = mix(9.0, 16.0, h1);
  let stepIdx = floor(age * hz + h2 * 31.7);
  let blinkRnd = fract(sin((stepIdx + shapeSeed * 17.3) * 127.1) * 43758.5453);
  let blinkOn = select(1.0, step(fk * fk, blinkRnd), fk > 0.0);

  // Exponential-drag soundwave radius
  let dragK = fx.uViewport.w;
  let normExp = (1.0 - exp(-dragK * u)) / (1.0 - exp(-dragK));
  let r = 0.18 + (fx.uParams.y - 0.18) * normExp * speedMul;

  // Gentle late tangential drift as the radial speed dies down
  let tang = normalize(cross(input.aDir, select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(input.aDir.y) > 0.9)));
  let drift = tang * (0.14 * u * u * sin(age * 2.8 + shapeSeed * 19.0));
  let worldCenter = fx.uOrigin.xyz + input.aDir * r + drift;

  let viewP = (camera.uViewMatrix * vec4<f32>(worldCenter, 1.0)).xyz;
  let viewZ = -viewP.z;

  // Dead, blinked-off or behind-camera flecks collapse out of the clip volume
  if (life >= 1.0 || blinkOn < 0.5 || viewZ <= fx.uParams.z + 0.05) {
    output.position = vec4<f32>(0.0, 0.0, -2.0, 1.0);
    output.vLocalUv = vec2<f32>(0.0);
    output.vMeta = vec4<f32>(0.0);
    return output;
  }

  let dist = length(camera.uCameraPosition.xyz - worldCenter);
  let pxW = dist / max(abs(camera.uProjectionMatrix[1][1]), 0.0001) / (0.5 * fx.uViewport.z);
  let refScale = fx.uViewport.z / 1080.0;
  let pop = smoothstep(0.0, 0.04, life) * mix(1.30, 0.28, pow(life, 0.80));
  let sz0 = mix(0.022, 0.120, pow(sizeSeed, 2.0)) * pop;
  let sz = clamp(sz0, 2.0 * refScale * pxW, 20.0 * refScale * pxW);

  let camV = camera.uViewMatrix;
  let camRight = normalize(vec3<f32>(camV[0][0], camV[1][0], camV[2][0]));
  let camUp = normalize(vec3<f32>(camV[0][1], camV[1][1], camV[2][1]));
  let worldPos = worldCenter + (camRight * input.aCorner.x + camUp * input.aCorner.y) * sz;

  let nearFade = smoothstep(0.55, 1.40, dist);
  let warmth = exp(-r * r / 20.0) * (1.0 - 0.45 * life) * 0.72;
  output.position = camera.uViewProjectionMatrix * vec4<f32>(worldPos, 1.0);
  output.vLocalUv = input.aCorner;
  output.vMeta = vec4<f32>(viewZ, shapeSeed, warmth, nearFade);
  return output;
}
`;

const FRAGMENT = /* wgsl */ `
@fragment
fn mainFragment(input: FragmentInput) -> @location(0) vec4<f32> {
  let viewZ = input.vMeta.x;
  let seed = input.vMeta.y;
  let nearFade = input.vMeta.w;
  if (nearFade <= 0.001) { discard; }

  // Soft depth test against the resolved scene depth
  let dContent = round(camera.uViewportUVScale * vec2<f32>(textureDimensions(gDepth, 0)));
  let uvPx = input.position.xy * fx.uViewport.xy;
  let coord = min(vec2<i32>(clamp(uvPx, vec2<f32>(0.0), vec2<f32>(1.0)) * dContent), vec2<i32>(dContent) - 1);
  let rawD = textureLoad(gDepth, coord, 0);
  let n = fx.uParams.z;
  let f = fx.uParams.w;
  let sceneZ = 2.0 * n * f / (f + n - (rawD * 2.0 - 1.0) * (f - n));
  let softDepth = smoothstep(-0.05, 0.18, sceneZ - viewZ);
  if (softDepth <= 0.001) { discard; }

  // Irregular hand-inked splatter / torn-parchment shard
  let s1 = fract(sin(seed * 73.1) * 43758.5453);
  let s2 = fract(sin(seed * 191.7) * 43758.5453);
  let ang0 = s1 * 6.2831853 + fx.uOrigin.w * mix(-1.4, 1.4, s2);
  let ca = cos(ang0);
  let sa = sin(ang0);
  let aspect = mix(1.0, 1.85, s2 * s2);
  let p = vec2<f32>(input.vLocalUv.x * ca - input.vLocalUv.y * sa,
                    input.vLocalUv.x * sa + input.vLocalUv.y * ca) * vec2<f32>(aspect, 1.0);
  let rr = length(p);
  let th = atan2(p.y, p.x);
  let wob = 0.11 * sin(th * 2.0 + seed * 6.28) + 0.08 * cos(th * 4.0 - seed * 11.3) + 0.06 * sin(th * 7.0 + seed * 3.7);
  let edge = 0.80 + wob;
  let shape = 1.0 - smoothstep(edge - 0.22, edge + 0.04, rr);
  let cov = shape * softDepth * nearFade;
  if (cov <= 0.004) { discard; }
  // Additive into rgba8unorm: R saturates to 1 inside clumps; G carries the 3D radial warmth
  return vec4<f32>(cov, cov * input.vMeta.z, 0.0, 1.0);
}
`;

/** Pass template: global + camera + this pass's fx group. WebGPU only (the demo never runs the GL path). */
export const inkBurstMaskTemplate = {
  bindGroups: [{ name: 'global', ubo: true }, 'camera', 'fx'],
  gpu: `
{{header}}
${VERTEX}
${FRAGMENT}
`,
  gl: {
    vertex: '#version 300 es\n{{header}}\nvoid main() { gl_Position = vec4(0.0, 0.0, -2.0, 1.0); }\n',
    fragment: '#version 300 es\n{{header}}\nout vec4 fragColor;\nvoid main() { fragColor = vec4(0.0); }\n',
  },
};
