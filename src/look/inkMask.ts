import type { ShaderBit } from '@pixi/3d';

/**
 * Ink mask for materials (owner: look-dev, wave 2 M3). The ink filter (src/shaders/inkFilterEffect.ts) turns the
 * colour picture into pen and ink by preset (inkMix) and by the Ink <-> Colour wipe, whose frontier crosses the
 * screen. Materials that must change in the ink picture (grass flattening to paper, leaf cards to paper fill)
 * cannot use one scalar: during a wipe one side of the screen is ink and the other colour. Use this instead:
 *
 * 1. add `inkMaskBit` to the material's `extraBits`;
 * 2. call `registerInkMaskMaterial(material)` once (the filter publishes its state into every registered material);
 * 3. in WGSL (vertex or fragment slots) call `inkMaskAt(worldPos)`: 0 = colour picture, 1 = ink picture at that
 *    pixel. It follows the filter's broad wipe frontier (not its bristles or drops, which the filter paints over).
 *
 * `INK_STATE` mirrors the same values on the CPU (for example, skip work when `mix` is 0 and no wipe runs).
 *
 * `INK_STATE.selective` (wave 4, CPU only, 0..1): the strongest selective-colour key this frame, max(finale selective
 * amount, end-card amount). The finale luminance key and the finale warm-hue key share the finale amount
 * (`setSelectiveColor`); the end-card warm key uses the eased end-card amount (`setEndCard`). Where a key passes, the
 * ink picture shows the colour picture, keyed on the pre-tone HDR light. Effects that ADD light before the filter
 * (lighting's GI bounce) must scale it by (1 - INK_STATE.selective), or lit stone next to the gold passes the keys too.
 * Instant calls publish it at once; eased values follow the filter's update (at most one frame late).
 */
export const INK_STATE = { mix: 0, wipe: 1.25, mode: 0, originU: 0.5, originV: 0.5, selective: 0 };

export interface InkMaskTarget {
  data: { [key: string]: unknown };
  update(): void;
}

const targets = new Set<InkMaskTarget>();

function write(m: InkMaskTarget): void {
  m.data.inkMask = [INK_STATE.mix, INK_STATE.wipe, INK_STATE.mode, 0];
  m.data.inkWipeOrigin = [INK_STATE.originU, INK_STATE.originV, 0, 0];
  m.update();
}

/** Keeps `material.data.inkMask` / `inkWipeOrigin` current. Returns an unregister function. */
export function registerInkMaskMaterial(m: InkMaskTarget): () => void {
  targets.add(m);
  write(m);
  return () => targets.delete(m);
}

/** Called by the ink filter every frame (only writes materials when a mask value changed). */
export function publishInkState(mix: number, wipe: number, mode: number, originU: number, originV: number, selective = 0): void {
  const s = INK_STATE;
  s.selective = selective; // CPU only: materials do not read it
  if (
    Math.abs(s.mix - mix) < 1e-5 &&
    Math.abs(s.wipe - wipe) < 1e-5 &&
    s.mode === mode &&
    Math.abs(s.originU - originU) < 1e-5 &&
    Math.abs(s.originV - originV) < 1e-5
  ) {
    return;
  }
  s.mix = mix;
  s.wipe = wipe;
  s.mode = mode;
  s.originU = originU;
  s.originV = originV;
  for (const m of targets) write(m);
}

/** Unique bit name (shaders are cached by name). The noise copies the filter's hash21 / vnoise exactly. */
export const inkMaskBit: ShaderBit = {
  name: 'sunlitInkMask',
  bindings: {
    material: {
      inkMask: 'vec4<f32>', // (inkMix, wipeProgress, wipeMode 0 horizontal | 1 radial, unused)
      inkWipeOrigin: 'vec4<f32>', // (originU, originV, unused, unused)
    },
  },
  gpu: {
    header: /* wgsl */ `
fn inkmHash(p: vec2<f32>) -> f32 {
  var p3 = fract(vec3<f32>(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

fn inkmNoise(p: vec2<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(inkmHash(i), inkmHash(i + vec2<f32>(1.0, 0.0)), u.x),
             mix(inkmHash(i + vec2<f32>(0.0, 1.0)), inkmHash(i + vec2<f32>(1.0, 1.0)), u.x), u.y);
}

// 0 = colour picture, 1 = ink picture at the screen position of a world point (see src/look/inkMask.ts).
fn inkMaskAt(world: vec3<f32>) -> f32 {
  let im = material.inkMask;
  let clip = camera.uViewProjectionMatrix * vec4<f32>(world, 1.0);
  let ndc = clip.xy / max(clip.w, 0.0001);
  let uv = vec2<f32>(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
  let aspect = camera.uProjectionMatrix[1][1] / max(camera.uProjectionMatrix[0][0], 0.0001);
  var front = uv.x;
  if (im.z > 0.5) {
    let d = (uv - material.inkWipeOrigin.xy) * vec2<f32>(aspect, 1.0);
    let rl = length(d) / aspect;
    let ringDir = d / max(length(d), 0.00001);
    front = rl * 1.18
      + (inkmNoise(ringDir * 2.6 + vec2<f32>(4.0, 1.0)) - 0.5) * 0.09
      + (inkmNoise(ringDir * 9.0 + vec2<f32>(1.0, 7.0)) - 0.5) * 0.025;
  } else {
    front = uv.x
      + (inkmNoise(vec2<f32>(uv.y * 2.2, 3.3)) - 0.5) * 0.08
      + (inkmNoise(vec2<f32>(uv.y * 8.0, 8.1)) - 0.5) * 0.022;
  }
  let colorMask = smoothstep(-0.004, 0.004, im.y - front);
  return clamp(max(im.x, 1.0 - colorMask), 0.0, 1.0);
}
`,
  },
};

