import { GpuProgram, Mesh, MeshGeometry, Shader, UniformGroup } from 'pixi.js';

/**
 * The speech bubble's look: the WGSL fragment ported from shots/creative/title/bubble/bubble.js (spec
 * docs/creative/title-bubble.md sections 2.7 and 4). One Mesh quad over the fitted bounds + 40 px padding.
 *
 * Port changes:
 * - The quad's vertices are in card space (1080p px). The vertex stage passes the card-space position and k = framebuffer
 *   px per card unit (from Pixi's projection x world x local matrices and uResolution), instead of
 *   `@builtin(position)`. So the HUD transform, the card scale s and the renderer resolution are all handled, and the
 *   shader also works inside a render target.
 * - All uniforms are card units; every px length of the prototype (outline, shadow, gloss, tail blend) is x k here.
 *   The field and the tail are evaluated in card units; `f / |grad f|` (screen derivatives) gives framebuffer px.
 * - Derivatives come first, in uniform control flow; the tail uses `select`, not `if`.
 * - Output is premultiplied and x the group alpha (root.alpha: fade + prewarm) and the world alpha.
 * WebGPU only (the demo has no WebGL path).
 */
const BUBBLE_WGSL = /* wgsl */ `
struct GlobalUniforms {
  uProjectionMatrix: mat3x3<f32>,
  uWorldTransformMatrix: mat3x3<f32>,
  uWorldColorAlpha: vec4<f32>,
  uResolution: vec2<f32>,
};
struct LocalUniforms {
  uTransformMatrix: mat3x3<f32>,
  uColor: vec4<f32>,
  uRound: f32,
};
struct BubbleUniforms {
  uCentre: vec2<f32>,
  uRadii: vec2<f32>,
  uModesA: vec4<f32>,  // c2 s2 c3 s3 (card units)
  uModesB: vec4<f32>,  // c4 s4 c5 s5
  uModesC: vec4<f32>,  // c6 s6 time n
  uTailA: vec4<f32>,   // base.xy tip.xy
  uTailB: vec4<f32>,   // r0 r1 k on
  uLook: vec4<f32>,    // outline, outline extra at the bottom, rotation rad, unused
};

@group(0) @binding(0) var<uniform> globalUniforms: GlobalUniforms;
@group(1) @binding(0) var<uniform> localUniforms: LocalUniforms;
@group(2) @binding(0) var<uniform> bubbleUniforms: BubbleUniforms;

struct VSOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) vCard: vec2<f32>,
  @location(1) @interpolate(flat) vK: f32,
  @location(2) @interpolate(flat) vAlpha: f32,
};

@vertex
fn mainVertex(@location(0) aPosition: vec2<f32>, @location(1) aUV: vec2<f32>) -> VSOutput {
  let g = globalUniforms;
  let m = g.uProjectionMatrix * g.uWorldTransformMatrix * localUniforms.uTransformMatrix;
  let clip = m * vec3<f32>(aPosition, 1.0);
  // framebuffer px per card unit: clip units -> px is x 0.5 x uResolution (the render target size in px)
  let k = length(vec2<f32>(m[0].x, m[0].y) * 0.5 * g.uResolution);
  let alpha = localUniforms.uColor.a * g.uWorldColorAlpha.a;
  return VSOutput(vec4<f32>(clip.xy, 0.0, 1.0), aPosition, k, alpha);
}

// normalised superellipse field with wobble modes: < 0 inside, 0 on the outline, about (r / R) - 1
fn field(p: vec2<f32>) -> f32 {
  let u = bubbleUniforms;
  let n = u.uModesC.w;
  let cr = cos(u.uLook.z); let sr = sin(u.uLook.z);
  let d = p - u.uCentre;
  let q = vec2<f32>(cr * d.x + sr * d.y, -sr * d.x + cr * d.y);
  let a = max(u.uRadii.x, 1.0); let b = max(u.uRadii.y, 1.0);
  let e = pow(pow(max(abs(q.x) / a, 1e-6), n) + pow(max(abs(q.y) / b, 1e-6), n), 1.0 / n);
  let th = atan2(q.y / b, q.x / a);
  // the wall radius along this ray: k * (a cos th, b sin th) lies on the superellipse
  let k = 1.0 / pow(pow(max(abs(cos(th)), 1e-6), n) + pow(max(abs(sin(th)), 1e-6), n), 1.0 / n);
  let rad = length(vec2<f32>(a * cos(th), b * sin(th))) * k;
  let disp = u.uModesA.x * cos(2.0 * th) + u.uModesA.y * sin(2.0 * th)
           + u.uModesA.z * cos(3.0 * th) + u.uModesA.w * sin(3.0 * th)
           + u.uModesB.x * cos(4.0 * th) + u.uModesB.y * sin(4.0 * th)
           + u.uModesB.z * cos(5.0 * th) + u.uModesB.w * sin(5.0 * th)
           + u.uModesC.x * cos(6.0 * th) + u.uModesC.y * sin(6.0 * th);
  return e - 1.0 - disp / max(rad, 1.0);
}

// tapered capsule (iq round cone, 2D), distance in p units; branch-free
fn sdTail(p: vec2<f32>, pa: vec2<f32>, pb: vec2<f32>, ra: f32, rb: f32) -> f32 {
  let ba = pb - pa; let l2 = max(dot(ba, ba), 1.0); let rr = ra - rb; let a2 = l2 - rr * rr; let il2 = 1.0 / l2;
  let pv = p - pa; let y = dot(pv, ba); let z = y - l2;
  let xv = pv * l2 - ba * y; let x2 = dot(xv, xv); let y2 = y * y * l2; let z2 = z * z * l2;
  let k = sign(rr) * rr * rr * x2;
  let dTip = sqrt(x2 + z2) * il2 - rb;
  let dBase = sqrt(x2 + y2) * il2 - ra;
  let dMid = (sqrt(max(x2 * a2 * il2, 0.0)) + y * rr) * il2 - ra;
  return select(select(dMid, dBase, sign(y) * a2 * y2 < k), dTip, sign(z) * a2 * z2 > k);
}

fn smin(a: f32, b: f32, k: f32) -> f32 {
  let h = max(k - abs(a - b), 0.0) / k;
  return min(a, b) - h * h * k * 0.25;
}

fn over(dst: vec4<f32>, rgb: vec3<f32>, a: f32) -> vec4<f32> {
  return vec4<f32>(rgb * a + dst.rgb * (1.0 - a), a + dst.a * (1.0 - a));
}

@fragment
fn mainFragment(in: VSOutput) -> @location(0) vec4<f32> {
  let u = bubbleUniforms;
  let s = in.vK;                                                  // framebuffer px per card unit
  let t = u.uModesC.z;
  let stepT = floor(t * 8.0);                                     // 8 fps ink boil on the outline
  let px = in.vCard * s;                                          // framebuffer px (card origin)
  let p = in.vCard + 0.6 * vec2<f32>(sin(px.y * 0.045 + stepT * 1.7), cos(px.x * 0.05 + stepT * 2.3));
  let shOff = vec2<f32>(0.0, 10.0);
  // field -> px distance through the screen-space gradient (uniform control flow: derivatives first)
  let f = field(p);
  let fS = field(p - shOff);
  let d0 = f / max(length(vec2<f32>(dpdx(f), dpdy(f))), 1e-5);
  let dS0 = fS / max(length(vec2<f32>(dpdx(fS), dpdy(fS))), 1e-5);
  let tailOn = u.uTailB.w;
  let dT = select(1e5, sdTail(p, u.uTailA.xy, u.uTailA.zw, u.uTailB.x, u.uTailB.y) * s, tailOn > 0.5);
  let dTS = select(1e5, sdTail(p - shOff, u.uTailA.xy, u.uTailA.zw, u.uTailB.x, u.uTailB.y) * s, tailOn > 0.5);
  let d = smin(d0, dT, u.uTailB.z * s);
  let dS = smin(dS0, dTS, u.uTailB.z * s);

  // angle for the brush weight and the highlight
  let q = p - u.uCentre;
  let th = atan2(q.y / max(u.uRadii.y, 1.0), q.x / max(u.uRadii.x, 1.0));

  var col = vec4<f32>(0.0);
  // 1 soft drop shadow (espresso)
  let aSh = 0.42 * (1.0 - smoothstep(-6.0 * s, 12.0 * s, dS));
  col = over(col, vec3<f32>(0.165, 0.129, 0.094), aSh);
  // 2 fill: cream, lighter at the top, a soft inner shade near the wall (volume)
  let aFill = clamp(0.5 - d, 0.0, 1.0);
  let vy = clamp((p.y - (u.uCentre.y - u.uRadii.y)) / max(2.0 * u.uRadii.y, 1.0), 0.0, 1.0);
  var cream = mix(vec3<f32>(1.0, 0.973, 0.902), vec3<f32>(0.953, 0.886, 0.729), vy);
  cream = cream * (1.0 - 0.09 * (1.0 - smoothstep(0.0, 26.0 * s, -d)));
  // 3 highlight: a short gloss arc inside the top-left wall
  let band = smoothstep(-20.0 * s, -14.0 * s, d) * (1.0 - smoothstep(-11.0 * s, -7.0 * s, d));
  let arc = smoothstep(0.55, 0.15, abs(th + 2.25));
  cream = mix(cream, vec3<f32>(1.0), 0.55 * band * arc);
  col = over(col, cream, aFill);
  // 4 outline: espresso, centred on the wall, a little heavier at the bottom (brush ink)
  let w = (u.uLook.x + u.uLook.y * max(0.0, sin(th))) * s;
  let aLine = clamp(w * 0.5 - abs(d) + 0.5, 0.0, 1.0);
  col = over(col, vec3<f32>(0.165, 0.129, 0.094), aLine);
  return col * in.vAlpha;
}
`;

/** Uniform values (card units; written in place every update). */
export interface BubbleUniformValues {
  uCentre: Float32Array;
  uRadii: Float32Array;
  uModesA: Float32Array;
  uModesB: Float32Array;
  uModesC: Float32Array;
  uTailA: Float32Array;
  uTailB: Float32Array;
  uLook: Float32Array;
}

export interface BubbleMesh {
  mesh: Mesh<MeshGeometry, Shader>;
  uniforms: BubbleUniformValues;
  /** Set the quad to the card-space box [x0, x1] x [y0, y1]. */
  setQuad(x0: number, y0: number, x1: number, y1: number): void;
}

export function createBubbleMesh(): BubbleMesh {
  const group = new UniformGroup({
    uCentre: { value: new Float32Array(2), type: 'vec2<f32>' },
    uRadii: { value: new Float32Array(2), type: 'vec2<f32>' },
    uModesA: { value: new Float32Array(4), type: 'vec4<f32>' },
    uModesB: { value: new Float32Array(4), type: 'vec4<f32>' },
    uModesC: { value: new Float32Array(4), type: 'vec4<f32>' },
    uTailA: { value: new Float32Array(4), type: 'vec4<f32>' },
    uTailB: { value: new Float32Array(4), type: 'vec4<f32>' },
    uLook: { value: new Float32Array(4), type: 'vec4<f32>' },
  });
  const shader = new Shader({
    gpuProgram: GpuProgram.from({
      vertex: { source: BUBBLE_WGSL, entryPoint: 'mainVertex' },
      fragment: { source: BUBBLE_WGSL, entryPoint: 'mainFragment' },
    }),
    resources: { bubbleUniforms: group },
  });
  const geometry = new MeshGeometry({
    positions: new Float32Array(8),
    uvs: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
    indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
  });
  const mesh = new Mesh({ geometry, shader, label: 'title-bubble' });
  const posBuffer = geometry.attributes.aPosition.buffer;
  const setQuad = (x0: number, y0: number, x1: number, y1: number): void => {
    const p = posBuffer.data as Float32Array;
    p[0] = x0; p[1] = y0; p[2] = x1; p[3] = y0; p[4] = x1; p[5] = y1; p[6] = x0; p[7] = y1;
    posBuffer.update();
  };
  return { mesh, uniforms: group.uniforms as unknown as BubbleUniformValues, setQuad };
}
