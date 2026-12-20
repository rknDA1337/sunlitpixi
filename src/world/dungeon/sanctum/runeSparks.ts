import { Container3D, FlatMaterial, Mesh3D, type ShaderBit } from '@pixi/3d';
import { MeshBuilder } from '../../../geometry/kit/index.ts';

/**
 * Rune wall reward (dng-8, wave 8 §5: "the player's swipe gains gold glyph sparks"): after the wall has opened in FREE
 * PLAY (not the F7 / `?secret=1` showcase), every F swipe throws small gold glyph marks off its brush stroke. They are
 * born along the stroke as its head passes, drift outward and up like embers, spin, and fade in 0.42-0.67 s.
 * The only hook is one SLICE-gated line in SwipeEffect.trigger (`runeSwipeReward.fire?.(this.root)`); the rune wall
 * sequence sets `fire` while the reward is armed and null otherwise (so `runeWall=0`, the showcase and a reset never
 * spark). ONE mesh, ONE transparent draw while alive, none at rest; everything moves in the vertex stage from one
 * uniform (the beamMotes pattern). The spark frame is the swipe frame (camera-aligned at the trigger), so the quads face
 * the viewer. Original marks: a stem with a branch, a chevron with a dot, a stem with two ticks, a hook. Peak 1.3
 * linear gold core with an ink edge (under the 2.0 bloom threshold, steady-glow rule 1.48).
 */
const COUNT = 48;
const LIFE = 0.95;

const sparkBit: ShaderBit = {
  name: 'runeSparks',
  bindings: { material: { spT: 'vec4<f32>' } }, // age since the swipe (s), seed offset, 0, 0
  interStage: { vSp: 'vec4<f32>' },
  gpu: {
    header: /* wgsl */ `
fn spHash(n: f32) -> f32 {
  return fract(sin(n * 91.7 + 47.3) * 43758.5453);
}
fn spSeg(p: vec2<f32>, a: vec2<f32>, b: vec2<f32>) -> f32 {
  let pa = p - a;
  let ba = b - a;
  let h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0);
  return length(pa - ba * h);
}
`,
    vertex: {
      beforeTransform: /* wgsl */ `
  {
    let spSeed = uv.y + material.spT.y;
    let h1 = spHash(spSeed);
    let h2 = spHash(spSeed + 1.3);
    let h3 = spHash(spSeed + 2.9);
    let h4 = spHash(spSeed + 4.1);
    // born where on the stroke (0 tail, upper left .. 1 head, lower right), when the head passes there (SwipeEffect
    // PATH / BRUSH: head = 1 - (1 - t / 0.1)^3)
    let s = 0.12 + 0.86 * h1;
    let born = 0.1 * (1.0 - pow(1.0 - s, 1.0 / 3.0));
    let life = 0.50 + 0.35 * h2;
    let age = material.spT.x - born;
    let live = step(0.0, age) * step(age, life);
    let a = max(age, 0.0);
    let th = 0.31415927 + 3.0787608 * (1.0 - s);
    let c = vec2<f32>(cos(th), sin(th) * 0.62);
    let n = normalize(c);
    let ease = (1.0 - exp(-3.0 * a)) / 3.0;
    let v0 = n * (0.65 + 0.95 * h3) + vec2<f32>(0.0, 0.25 + 0.4 * h4);
    let lp = c * 0.62 + n * ((h2 - 0.5) * 0.12) + v0 * ease + vec2<f32>(0.0, 0.14 * a);
    let cr = 0.87758256; // cos(PATH.roll = -0.5)
    let sr = -0.47942554;
    let wp = vec2<f32>(lp.x * cr - lp.y * sr, lp.x * sr + lp.y * cr - 0.08);
    let z = -0.93 - sin(3.14159265 * s) * 0.16;
    let rot = h4 * 6.2831853 + a * (h1 - 0.5) * 8.0;
    let sz = (0.020 + 0.017 * h3) * smoothstep(0.0, 0.05, a) * (1.0 - 0.4 * smoothstep(0.5 * life, life, a)) * live;
    let corner = normal.xy;
    let rc = vec2<f32>(corner.x * cos(rot) - corner.y * sin(rot), corner.x * sin(rot) + corner.y * cos(rot));
    position = vec4<f32>(wp.x + rc.x * sz, wp.y + rc.y * sz, z, 1.0);
    let fade = smoothstep(0.0, 0.04, a) * (1.0 - smoothstep(0.55 * life, life, a)) * live;
    output.vSp = vec4<f32>(corner, normal.z, fade);
  }
`,
    },
    fragment: {
      material: /* wgsl */ `
  {
    let m = input.vSp;
    let p = m.xy;
    var d = 9.0;
    if (m.z < 0.5) {
      d = min(spSeg(p, vec2<f32>(0.0, -0.75), vec2<f32>(0.0, 0.75)), spSeg(p, vec2<f32>(0.0, 0.05), vec2<f32>(0.5, 0.55)));
    } else if (m.z < 1.5) {
      d = min(spSeg(p, vec2<f32>(-0.55, 0.45), vec2<f32>(0.0, -0.4)), spSeg(p, vec2<f32>(0.0, -0.4), vec2<f32>(0.55, 0.45)));
      d = min(d, length(p - vec2<f32>(0.0, 0.66)) - 0.03);
    } else if (m.z < 2.5) {
      d = min(spSeg(p, vec2<f32>(0.0, -0.75), vec2<f32>(0.0, 0.75)), spSeg(p, vec2<f32>(-0.45, 0.4), vec2<f32>(0.0, 0.05)));
      d = min(d, spSeg(p, vec2<f32>(0.0, -0.25), vec2<f32>(0.45, -0.55)));
    } else {
      d = min(spSeg(p, vec2<f32>(-0.4, -0.65), vec2<f32>(0.3, -0.15)), spSeg(p, vec2<f32>(0.3, -0.15), vec2<f32>(-0.15, 0.7)));
    }
    let core = (1.0 - smoothstep(0.09, 0.14, d)) * m.w;
    let edge = (1.0 - smoothstep(0.2, 0.26, d)) * m.w * 0.8;
    let halo = exp(-d * d * 18.0) * 0.25 * m.w * (1.0 - edge);
    albedo = vec3<f32>(1.0, 0.70, 0.14) * (1.55 * core + 1.05 * halo) + vec3<f32>(0.012, 0.014, 0.045) * edge * (1.0 - core);
    alpha = max(max(core, edge), halo);
  }
`,
    },
  },
};

/** Set by the rune wall sequence while the reward is armed; SwipeEffect.trigger calls it with its stroke frame. */
export const runeSwipeReward: { fire: ((frame: Container3D) => void) | null } = { fire: null };

export interface RuneSparks {
  /** throw sparks off a swipe whose stroke frame (position + turn) is `frame` */
  fire(frame: Container3D): void;
  /** the spark clock (DungeonWorld.update via the sequence, so it is deterministic under `__sunlit.advance`) */
  tick(dt: number): void;
}

export function createRuneSparks(): RuneSparks {
  let holder: Container3D | null = null;
  let mat: FlatMaterial | null = null;
  let age = LIFE;
  let seed = 0;
  const build = (parent: Container3D): void => {
    const b = new MeshBuilder();
    for (let j = 0; j < COUNT; j++) {
      const sd = 3.7 + j * 1.618;
      const g = j % 4;
      const v = [b.vertex([0, 0, 0], [-1, -1, g], [1, sd]), b.vertex([0, 0, 0], [1, -1, g], [1, sd]), b.vertex([0, 0, 0], [1, 1, g], [1, sd]), b.vertex([0, 0, 0], [-1, 1, g], [1, sd])];
      b.quad(v[0], v[1], v[2], v[3]);
    }
    // bounds: the swipe frame's reach (the vertex stage moves everything); a degenerate triangle keeps it unculled
    const vLo = b.vertex([-1.6, -1.6, -2.2], [0, 0, 0], [0, 0]);
    const vHi = b.vertex([1.6, 1.6, 0.3], [0, 0, 0], [0, 0]);
    b.triangle(vLo, vLo, vHi);
    mat = new FlatMaterial({ alphaMode: 'blend', doubleSided: true, fog: false, extraBits: [sparkBit], label: 'rune-sparks' });
    mat.state.depthMask = false;
    mat.data.spT = [LIFE, 0, 0, 0];
    holder = new Container3D({ label: 'rune-sparks', visible: false, parent });
    new Mesh3D({ geometry: b.toGeometry({ colors: false, quantizeNormals: false }), material: mat, castShadow: false, label: 'rune-sparks', parent: holder });
  };
  return {
    fire(frame) {
      const parent = frame.parent as Container3D | null;
      if (!parent) return;
      if (!holder) build(parent);
      holder!.position.set(frame.position.x, frame.position.y, frame.position.z);
      holder!.quaternion.copyFrom(frame.quaternion);
      age = 0;
      seed = (seed + 7.31) % 1000;
      mat!.data.spT = [0, seed, 0, 0];
      holder!.visible = true;
    },
    tick(dt) {
      if (!holder?.visible) return;
      age += dt;
      if (age >= LIFE) {
        holder.visible = false;
        return;
      }
      mat!.data.spT = [age, seed, 0, 0];
    },
  };
}
