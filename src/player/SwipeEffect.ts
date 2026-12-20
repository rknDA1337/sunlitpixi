import { Container3D, FlatMaterial, Geometry3D, Mesh3D, Quaternion, Vector3 } from '@pixi/3d';
import { Texture } from 'pixi.js';
import { registerBootPrecompileHook } from '../engine/bootCompile';
import { clamp } from '../engine/mathUtils';
import { FINALE, PALETTE, POST, SKY } from '../look/palette';
import { SLICE } from '../look/pbr/sliceFlag';
import { runeSwipeReward } from '../world/dungeon/sanctum/runeSparks';

/**
 * First-person swipe: one painted brush stroke (no rigged arms needed).
 *
 * A crescent slash across the view, from upper left to lower right, drawn like a loaded ink brush: it draws on in
 * 0.1 s (pointed head, heaviest just behind it), then the tail catches up and the stroke thins to a hairline at the
 * head and is gone by 0.32 s. The stroke carries a canvas brush
 * texture: dry bristle streaks that split apart toward the tail, amber on the inner edge through gold to a cream
 * cutting edge. Two thin echo streaks run inside the arc (comic speed lines). An ink contour (art bible ink colour)
 * sits behind it. Vertex colours above 1 lift the head of the stroke, so it burns cream-white while the dry tail
 * stays amber (no visible bloom halo at 2.1). Both meshes rebuild their positions each frame on dynamic geometry and draw only while the
 * stroke is alive (2 transparent draws, none at rest).
 */
const SEG = 33;
/** Stroke path in the swipe frame (camera-aligned at trigger: +X right, +Y up, -Z forward), metres. */
const PATH = { dist: 1.05, drop: -0.08, radius: 0.62, squash: 0.62, from: 0.1 * Math.PI, to: 1.08 * Math.PI, roll: -0.5, bow: 0.16 } as const;
/** Brush width (m), ink contour (m per side) and timing (s). */
const BRUSH = { width: 0.15, rim: 0.012, drawOn: 0.1, tailStart: 0.05, tailEnd: 0.27, life: 0.32 } as const;
/** Brightness along the stroke (vertex colour): matte amber at the dry tail, cream-white at the head. */
const GLOW = { tail: 0.95, head: 2.1, tailTint: [1, 0.82, 0.62] } as const;
/**
 * Along the stroke (wave 3, lead note): the body thins from the loaded head toward the dry tail (width x `thinTail` at
 * the tail, power `thinPow`) and fades there (alpha x `fadeTail` at the tail, full from `fadeFull` of the length), so
 * the drawn-on stroke reads as a brush flick, not a solid crescent.
 */
const ALONG = { thinTail: 0.16, thinPow: 1.3, fadeTail: 0.22, fadeFull: 0.62 } as const;

/**
 * One band of the stroke. `lag`/`len` are fractions of the whole path (the echo streaks trail the head and are
 * shorter); `offset` is the radial offset in brush widths (- = inside the arc); `scale` is the width; `v0..v1` is
 * the texture band across (0 = inner amber edge, 1 = outer cream edge).
 */
interface Strip {
  lag: number;
  len: number;
  offset: number;
  scale: number;
  v0: number;
  v1: number;
  alpha: number;
}
const STRIPS: readonly Strip[] = [
  { lag: 0, len: 1, offset: 0, scale: 1, v0: 0, v1: 1, alpha: 1 },
  { lag: 0.07, len: 0.55, offset: -0.95, scale: 0.15, v0: 0.45, v1: 0.75, alpha: 0.9 },
  { lag: 0.15, len: 0.36, offset: -1.35, scale: 0.1, v0: 0.45, v1: 0.75, alpha: 0.75 },
];
const VERTS_PER_STRIP = (SEG + 1) * 2;

interface Ribbon {
  geo: Geometry3D;
  /** extra half-width per side (m), for the ink contour */
  rimAdd: number;
}

const Q_YAW = new Quaternion();
const Q_PITCH = new Quaternion();
const AXIS_X = { x: 1, y: 0, z: 0 };
const AXIS_Y = { x: 0, y: 1, z: 0 };

const css = (hex: number) => `#${hex.toString(16).padStart(6, '0')}`;

/**
 * The brush textures: U runs along the stroke (0 = dry tail, 1 = head), V across it. Each bristle is a streak from a
 * random start to the head; they overlap into a solid body near the head and split into dry streaks toward the tail.
 * The ink texture is the same bristles drawn wider (a dilated mask), so every streak keeps a thin contour.
 */
function createBrushTextures(): { body: Texture; ink: Texture } {
  const W = 256;
  const H = 64;
  let seed = 9173;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const bristles: { y: number; start: number; width: number }[] = [];
  const count = 15;
  for (let b = 0; b < count; b++) {
    const v = (b + 0.5) / count;
    const edge = Math.abs(v - 0.5) * 2; // edge bristles run dry first
    bristles.push({
      y: 4 + v * (H - 8) + (rnd() - 0.5) * 1.5,
      start: (0.04 + rnd() * 0.32 + edge * 0.22) * W,
      width: 3.6 + rnd() * 2.6,
    });
  }
  const draw = (ctx: CanvasRenderingContext2D, grow: number) => {
    ctx.lineCap = 'round';
    for (const br of bristles) {
      const grad = ctx.createLinearGradient(br.start, 0, W, 0);
      grad.addColorStop(0, 'rgba(255,255,255,0)');
      grad.addColorStop(0.1, 'rgba(255,255,255,0.8)');
      grad.addColorStop(0.35, 'rgba(255,255,255,1)');
      grad.addColorStop(1, 'rgba(255,255,255,1)');
      ctx.strokeStyle = grad;
      ctx.lineWidth = br.width + grow;
      ctx.beginPath();
      ctx.moveTo(br.start, br.y);
      ctx.lineTo(W + 8, br.y);
      ctx.stroke();
    }
  };
  const make = () => {
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    return { canvas, ctx: canvas.getContext('2d')! };
  };

  const body = make();
  draw(body.ctx, 0);
  body.ctx.globalCompositeOperation = 'source-in';
  // canvas row y samples at v = y / H
  const across = body.ctx.createLinearGradient(0, 0, 0, H);
  across.addColorStop(0, css(0xec7f2e)); // v = 0: inner edge, deep amber
  across.addColorStop(0.25, css(FINALE.amber));
  across.addColorStop(0.52, css(PALETTE.emberGold));
  across.addColorStop(0.84, css(SKY.sun)); // cream
  across.addColorStop(1, '#ffffff'); // v = 1: outer cutting edge, white-hot
  body.ctx.fillStyle = across;
  body.ctx.fillRect(0, 0, W, H);

  const ink = make();
  draw(ink.ctx, 4);
  return { body: Texture.from(body.canvas), ink: Texture.from(ink.canvas) };
}

export class SwipeEffect {
  private readonly root: Container3D;
  private readonly ribbons: Ribbon[] = [];
  private readonly mats: { mat: FlatMaterial; alpha: number }[] = [];
  private timer = 0;
  private active = false;

  constructor(parent: Container3D) {
    this.root = new Container3D({ label: 'player-swipe', visible: false, parent });
    const tex = createBrushTextures();
    const ink = new FlatMaterial({
      baseColor: POST.outlineColor,
      baseColorTexture: tex.ink,
      vertexColors: true,
      alphaMode: 'blend',
      alpha: 0.9,
      doubleSided: true,
      fog: false,
    });
    const body = new FlatMaterial({
      baseColorTexture: tex.body,
      vertexColors: true,
      alphaMode: 'blend',
      alpha: 1,
      doubleSided: true,
      fog: false,
    });
    // back to front: ink contour (wider, further), painted body (nearer); the depth offset sits on the node so the
    // transparent sort keeps that order
    this.addRibbon(ink, BRUSH.rim, -0.01, false, 'swipe-ink');
    this.addRibbon(body, 0, 0, true, 'swipe-body');
    this.mats.push({ mat: ink, alpha: 0.9 }, { mat: body, alpha: 1 });
    registerBootPrecompileHook((active) => {
      this.root.visible = active ? true : this.active;
    });
  }

  private addRibbon(material: FlatMaterial, rimAdd: number, depth: number, glow: boolean, label: string): void {
    const n = VERTS_PER_STRIP * STRIPS.length;
    const indices = new Uint16Array(SEG * 6 * STRIPS.length);
    const normals = new Float32Array(n * 3);
    const uvs = new Float32Array(n * 2);
    const colors = new Float32Array(n * 4);
    STRIPS.forEach((strip, j) => {
      const base = j * VERTS_PER_STRIP;
      for (let i = 0; i < SEG; i++) {
        const a = base + i * 2;
        indices.set([a, a + 1, a + 2, a + 1, a + 3, a + 2], (j * SEG + i) * 6);
      }
      for (let i = 0; i <= SEG; i++) {
        const u = i / SEG;
        const lift = glow ? GLOW.tail + (GLOW.head - GLOW.tail) * u * u : 1;
        for (let k = 0; k < 2; k++) {
          const vi = base + i * 2 + k;
          normals[vi * 3 + 2] = 1;
          uvs[vi * 2] = u;
          uvs[vi * 2 + 1] = k === 0 ? strip.v1 : strip.v0; // k = 0 is the outer side
          for (let c = 0; c < 3; c++) {
            const tint = glow ? GLOW.tailTint[c] + (1 - GLOW.tailTint[c]) * u : 1;
            colors[vi * 4 + c] = lift * tint;
          }
          const f = clamp(u / ALONG.fadeFull, 0, 1);
          colors[vi * 4 + 3] = strip.alpha * (ALONG.fadeTail + (1 - ALONG.fadeTail) * f * f * (3 - 2 * f));
        }
      }
    });
    const geo = new Geometry3D({ positions: new Float32Array(n * 3), normals, uvs, colors, indices, dynamic: true });
    new Mesh3D({ geometry: geo, material, label, position: { x: 0, y: 0, z: depth }, parent: this.root });
    this.ribbons.push({ geo, rimAdd });
  }

  trigger(origin: Vector3, yaw: number, pitch: number): void {
    this.active = true;
    this.timer = 0;
    this.root.visible = true;
    this.root.position.set(origin.x, origin.y, origin.z);
    // the player camera's turn: yaw about world Y, then pitch about its own X
    Q_YAW.setFromAxisAngle(AXIS_Y, yaw);
    Q_PITCH.setFromAxisAngle(AXIS_X, pitch);
    this.root.quaternion.copyFrom(Q_YAW).multiply(Q_PITCH);
    for (const m of this.mats) m.mat.alpha = m.alpha;
    this.build(0);
    // dng-8 (wave 8 rune wall reward, `?slice=1`): gold glyph sparks after a free-play open (null otherwise)
    if (SLICE.on) runeSwipeReward.fire?.(this.root);
  }

  followPosition(origin: Vector3): void {
    if (this.active) {
      this.root.position.set(origin.x, origin.y, origin.z);
    }
  }

  update(dt: number): void {
    if (!this.active) return;
    this.timer += dt;
    if (this.timer >= BRUSH.life) {
      this.active = false;
      this.root.visible = false;
      return;
    }
    this.build(this.timer);
    const fade = 1 - clamp((this.timer - BRUSH.tailEnd + 0.04) / (BRUSH.life - BRUSH.tailEnd + 0.04), 0, 1);
    for (const m of this.mats) m.mat.alpha = m.alpha * fade;
  }

  /** Rebuild the visible stretch [tail, head] of every strip at time t. */
  private build(t: number): void {
    const head = 1 - (1 - clamp(t / BRUSH.drawOn, 0, 1)) ** 3; // ease out: a fast flick
    const tail = clamp((t - BRUSH.tailStart) / (BRUSH.tailEnd - BRUSH.tailStart), 0, 1) ** 2; // ease in
    const cr = Math.cos(PATH.roll);
    const sr = Math.sin(PATH.roll);
    for (const r of this.ribbons) {
      const p = r.geo.positions as Float32Array;
      STRIPS.forEach((strip, j) => {
        const sHead = clamp(head - strip.lag, 0, 1);
        const sTail = Math.max(tail, sHead - strip.len);
        const span = sHead - sTail;
        const alive = span > 1e-3;
        const base = j * VERTS_PER_STRIP;
        for (let i = 0; i <= SEG; i++) {
          const u = i / SEG; // along the visible stretch
          const s = sTail + Math.max(span, 0) * u; // along the whole path
          const th = PATH.from + (PATH.to - PATH.from) * (1 - s); // tail at the upper left, head at the lower right
          // brush profile: pointed tip at the head, heaviest just behind it, a dry flick at the tail
          const tip = clamp((1 - u) / 0.12, 0, 1);
          const body = Math.sin(Math.PI * Math.min(1, 0.15 + 0.85 * u)) ** 0.6;
          const thin = ALONG.thinTail + (1 - ALONG.thinTail) * u ** ALONG.thinPow;
          // a short stretch is a thin one: the touchdown and the lift-off are hairlines, not blobs
          const short = clamp(span / 0.3, 0, 1) ** 0.6;
          const w = alive ? BRUSH.width * strip.scale * Math.sqrt(tip) * body * thin * (1 - 0.5 * tail) * short : 0;
          const half = w / 2 + (w > 0.002 ? r.rimAdd : 0);
          const cx = Math.cos(th);
          const cy = Math.sin(th) * PATH.squash;
          const len = Math.hypot(cx, cy) || 1;
          const nx = cx / len; // outward (radial) direction in the stroke plane
          const ny = cy / len;
          const off = strip.offset * BRUSH.width;
          const bx = cx * PATH.radius + nx * off;
          const by = cy * PATH.radius + ny * off;
          const bz = -PATH.dist - Math.sin(Math.PI * s) * PATH.bow;
          for (let k = 0; k < 2; k++) {
            const side = k === 0 ? half : -half;
            const lx = bx + nx * side;
            const ly = by + ny * side;
            const o = (base + i * 2 + k) * 3;
            p[o] = lx * cr - ly * sr;
            p[o + 1] = lx * sr + ly * cr + PATH.drop;
            p[o + 2] = bz;
          }
        }
      });
      r.geo.attributes.aPosition.buffer.update();
    }
  }
}
