import { type Container3D, FlatMaterial, Geometry3D, Mesh3D } from '@pixi/3d';
import { mulberry32 } from '../../../geometry/kit/index.ts';
import { makeCanvasTexture } from '../../../geometry/kit/textures.ts';
import { PALETTE, SUN_DIR, lin } from '../../../look/palette';

/**
 * Dandelion clock heads (owner: nature, wave 6): thin stem supporting a sparse spherical cloud of fine white
 * hairs/filaments with a bright rim and no solid fill. The stalk stays a toon mesh in FoliageBuilder; the head is a
 * camera-facing sprite, since a clock is a sphere and looks the same from every side.
 *
 * Texture (made once on a canvas, 1024 x 512, two cells):
 *  - left: the filaments. ~90 seeds on a sphere, back half first, then the receptacle, then the front half. Each seed
 *    is a beak from the centre, a soft parasol rim (an ellipse: face-on in the middle, edge-on at the silhouette, so
 *    the rim comes out brighter) and its fan of fine hairs, plus a few wisps that make the edge fuzzy.
 *  - right: a soft disc (a little brighter near the rim). It fades in with distance only: far off the hairs are
 *    sub-pixel and average out, and without it a clock reads as a faint ring (a bubble).
 *  Uploaded premultiplied (the flat shader un-premultiplies), so the mipmaps filter without a grey fringe; a
 *  near-zero-alpha white matte under everything keeps the colour white where the alpha runs out.
 *
 * Cost: ONE dynamic geometry (2 quads per clock, rewritten on the CPU each frame, ~57 clocks) on ONE unlit blended
 * material: +1 transparent draw, no shadow, no outline (no ink strokes in preset 3). The mesh sits at the camera
 * (vertices are camera-relative), so the transparent sort draws it after the meadow's other blended meshes.
 */

export interface PuffSite {
  /** Sprite centre (world): the stalk top plus a little. */
  x: number;
  y: number;
  z: number;
  /** Size factor (the stalk's y scale). */
  s: number;
}

export interface DandelionPuffs {
  /** Rewrites the sprites for the current camera; `hidden(i)` is true while clock i is blown (bare). */
  update(hidden: (i: number) => boolean): void;
}

/** Sprite half-size (m): the head shows ~0.85 of it (5.3 cm radius) and its fuzz reaches ~0.93. */
const HALF = 0.062;
/** Distance haze: full strength from HAZE_FAR m, none inside HAZE_NEAR m. */
const HAZE = 0.55;
const HAZE_NEAR = 1.2;
const HAZE_FAR = 4.5;
/** Smallest sprite radius (px at a 900 px tall view); a smaller clock grows to it and fades (same light). */
const MIN_PX = 1.8;

const sstep = (e0: number, e1: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

function drawClock(ctx: CanvasRenderingContext2D): void {
  const S = 512;
  const c = S / 2;
  const half = S / 2 - 2;
  const rnd = mulberry32(5113);
  // white matte (alpha 1/255): filtered texels stay white
  ctx.fillStyle = 'rgba(255,255,255,0.004)';
  ctx.fillRect(0, 0, 1024, 512);
  ctx.lineCap = 'round';

  // bold enough to survive the mip a 0.8 m clock samples (~180 px): thin hairs filter away into a milky disc
  const NT = 90, RB = 0.5, L0 = 0.4, HAIRS = 14, CONE0 = 0.95, CONE1 = 1.25, W = 2.0, WB = 1.6;
  const A_BEAK = 0.45, A_HAIR = 0.42, A_ROS = 0.05, ROS0 = 0.05, WISP = 5, A_WISP = 0.4, BACK = 0.7;
  const tufts: number[][] = [];
  for (let k = 0; k < NT; k++) {
    const yk = 1 - (2 * (k + 0.5)) / NT;
    const rk = Math.sqrt(Math.max(0, 1 - yk * yk));
    const th = k * 2.399963 + (rnd() - 0.5) * 0.5;
    const d = [rk * Math.cos(th) + (rnd() - 0.5) * 0.25, yk + (rnd() - 0.5) * 0.25, rk * Math.sin(th) + (rnd() - 0.5) * 0.25];
    const n = Math.hypot(d[0], d[1], d[2]);
    tufts.push([d[0] / n, d[1] / n, d[2] / n]);
  }
  tufts.sort((a, b) => a[2] - b[2]);
  const X = (p: number) => c + p * half;
  const Y = (p: number) => c - p * half;
  const seg = (x0: number, y0: number, x1: number, y1: number, w: number, a: number, rgb: string) => {
    ctx.strokeStyle = `rgba(${rgb},${a})`;
    ctx.lineWidth = w;
    ctx.beginPath();
    ctx.moveTo(X(x0), Y(y0));
    ctx.lineTo(X(x1), Y(y1));
    ctx.stroke();
  };
  const tuft = (d: number[], back: boolean) => {
    const k = back ? BACK : 1;
    const rb = RB * (0.92 + 0.16 * rnd());
    const tip = [d[0] * rb, d[1] * rb, d[2] * rb];
    seg(d[0] * 0.06, d[1] * 0.06, tip[0], tip[1], WB, A_BEAK * k, '237,232,214');
    const up = Math.abs(d[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
    let t1 = [up[1] * d[2] - up[2] * d[1], up[2] * d[0] - up[0] * d[2], up[0] * d[1] - up[1] * d[0]];
    const n1 = Math.hypot(t1[0], t1[1], t1[2]);
    t1 = [t1[0] / n1, t1[1] / n1, t1[2] / n1];
    const t2 = [d[1] * t1[2] - d[2] * t1[1], d[2] * t1[0] - d[0] * t1[2], d[0] * t1[1] - d[1] * t1[0]];
    const cone = CONE0 + (CONE1 - CONE0) * rnd();
    const L = L0 * (0.85 + 0.15 * rnd());
    const pc = [0, 1, 2].map((i) => tip[i] + d[i] * L * Math.cos(cone));
    const rho = L * Math.sin(cone);
    // the parasol rim: an ellipse across the projected beak, squashed along it by |d.z|
    const pl = Math.hypot(d[0], d[1]);
    const ang = pl > 1e-3 ? Math.atan2(-d[1], d[0]) + Math.PI / 2 : 0;
    ctx.save();
    ctx.translate(X(pc[0]), Y(pc[1]));
    ctx.rotate(ang);
    ctx.scale(rho * half, rho * Math.max(0.2, Math.abs(d[2])) * half);
    const g = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    const a = A_ROS * k;
    g.addColorStop(0, `rgba(255,255,255,${a * ROS0})`);
    g.addColorStop(0.55, `rgba(255,255,255,${a * 0.6})`);
    g.addColorStop(0.85, `rgba(255,255,255,${a})`);
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(0, 0, 1, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    // the fan of hairs from the beak tip to the rim
    const ph = rnd() * 6.283;
    for (let h = 0; h < HAIRS; h++) {
      const az = ph + (h * 6.283) / HAIRS + (rnd() - 0.5) * 0.4;
      const rr = rho * (0.9 + 0.15 * rnd());
      const ex = pc[0] + (t1[0] * Math.cos(az) + t2[0] * Math.sin(az)) * rr;
      const ey = pc[1] + (t1[1] * Math.cos(az) + t2[1] * Math.sin(az)) * rr;
      seg(tip[0], tip[1], ex, ey, W, A_HAIR * k, '255,255,255');
    }
    // wisps: a few hairs closer to the beak line, so the silhouette is fuzzy
    for (let h = 0; h < WISP; h++) {
      const az = rnd() * 6.283;
      const cw = 0.25 + 0.35 * rnd();
      const Lw = L * (0.75 + 0.3 * rnd());
      const hx = d[0] * Math.cos(cw) + (t1[0] * Math.cos(az) + t2[0] * Math.sin(az)) * Math.sin(cw);
      const hy = d[1] * Math.cos(cw) + (t1[1] * Math.cos(az) + t2[1] * Math.sin(az)) * Math.sin(cw);
      seg(tip[0], tip[1], tip[0] + hx * Lw, tip[1] + hy * Lw, W * 0.85, A_WISP * k, '255,255,255');
    }
  };
  for (const d of tufts) if (d[2] < 0) tuft(d, true);
  // the receptacle, seen through the front half
  ctx.fillStyle = 'rgba(168,153,107,0.95)';
  ctx.beginPath();
  ctx.arc(c, c, 0.07 * half, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = 'rgba(140,122,82,0.6)';
  ctx.beginPath();
  ctx.arc(c, c, 0.042 * half, 0, Math.PI * 2);
  ctx.fill();
  for (const d of tufts) if (d[2] >= 0) tuft(d, false);

  // right cell: the distance haze
  const hz = ctx.createRadialGradient(768, 256, 0, 768, 256, half);
  hz.addColorStop(0, 'rgba(255,255,255,0.62)');
  hz.addColorStop(0.45, 'rgba(255,255,255,0.7)');
  hz.addColorStop(0.72, 'rgba(255,255,255,0.9)');
  hz.addColorStop(0.84, 'rgba(255,255,255,0.6)');
  hz.addColorStop(0.92, 'rgba(255,255,255,0.004)');
  hz.addColorStop(1, 'rgba(255,255,255,0.004)');
  ctx.fillStyle = hz;
  ctx.fillRect(512, 0, 512, 512);
}

export function buildDandelionPuffs(root: Container3D, sites: ReadonlyArray<PuffSite>): DandelionPuffs {
  const N = sites.length;
  // per clock: quad 0 = haze (drawn first), quad 1 = filaments
  const VERTS = N * 8;
  const idx = new Uint16Array(N * 12);
  const uvs = new Float32Array(VERTS * 2);
  for (let i = 0; i < N; i++) {
    for (let q = 0; q < 2; q++) {
      const v = i * 8 + q * 4;
      idx.set([v, v + 1, v + 2, v + 2, v + 1, v + 3], (i * 2 + q) * 6);
      const u0 = q === 0 ? 0.5 : 0;
      // corners: (-1, +1), (+1, +1), (-1, -1), (+1, -1) in sprite space; v runs down the image
      uvs.set([u0, 0, u0 + 0.5, 0, u0, 1, u0 + 0.5, 1], v * 2);
    }
  }
  const geometry = new Geometry3D({
    positions: new Float32Array(VERTS * 3),
    colors: new Float32Array(VERTS * 4),
    uvs,
    indices: idx,
    dynamic: true,
  });
  const pos = geometry.attributes.aPosition.buffer.data as Float32Array;
  const col = geometry.attributes.aColor.buffer.data as Float32Array;
  // premultiplied upload: the flat shader divides rgb by alpha (a straight-alpha white would blow out to 255x)
  const texture = makeCanvasTexture(1024, 512, (ctx) => drawClock(ctx), {
    mipmaps: true,
    alphaMode: 'premultiply-alpha-on-upload',
    label: 'meadow-dandelion-clock',
  });
  const material = new FlatMaterial({
    baseColor: 0xffffff,
    baseColorTexture: texture,
    vertexColors: true,
    alphaMode: 'blend',
    doubleSided: true,
    label: 'meadow-dandelion-puffs',
  });
  const mesh = new Mesh3D({ geometry, material, castShadow: false, receiveShadow: false, label: 'meadow-dandelion-puffs', parent: root });

  // the seeds' warm white (dandelionSeeds.ts HAIR)
  const cream = lin(PALETTE.clothCream);
  const HAIR = [cream[0] * 0.4 + 0.55, cream[1] * 0.4 + 0.54, cream[2] * 0.4 + 0.5];
  // per clock: a roll (so no two clocks match), a mirror and a size jitter
  const rand = mulberry32(77101);
  const roll = sites.map(() => rand() * Math.PI * 2);
  const flip = sites.map(() => (rand() < 0.5 ? -1 : 1));
  const size = sites.map((s) => HALF * s.s * (0.92 + rand() * 0.16));
  const shown = new Uint8Array(N).fill(1);
  const hide = (i: number) => {
    if (!shown[i]) return;
    shown[i] = 0;
    for (let v = i * 8; v < i * 8 + 8; v++) {
      pos[v * 3] = pos[v * 3 + 1] = pos[v * 3 + 2] = 0;
      col[v * 4 + 3] = 0;
    }
  };

  return {
    update(hidden) {
      let cur: Container3D | null = mesh;
      while (cur) {
        if (!cur.visible) return;
        cur = cur.parent;
      }
      const cam = mesh.view3d?.camera;
      if (!cam) return;
      const cx = cam.position.x, cy = cam.position.y, cz = cam.position.z;
      mesh.position.set(cx, cy, cz);
      const q = cam.quaternion;
      const rX = 1 - 2 * (q.y * q.y + q.z * q.z), rY = 2 * (q.x * q.y + q.w * q.z), rZ = 2 * (q.x * q.z - q.w * q.y);
      const uX = 2 * (q.x * q.y - q.w * q.z), uY = 1 - 2 * (q.x * q.x + q.z * q.z), uZ = 2 * (q.y * q.z + q.w * q.x);
      const fX = -2 * (q.x * q.z + q.w * q.y), fY = -2 * (q.y * q.z - q.w * q.x), fZ = -(1 - 2 * (q.x * q.x + q.y * q.y));
      const fov = cam.fov || 62;
      const focal = 450 / Math.tan((fov * Math.PI) / 360);
      for (let i = 0; i < N; i++) {
        const s = sites[i];
        const dx = s.x - cx, dy = s.y - cy, dz = s.z - cz;
        const depth = dx * fX + dy * fY + dz * fZ;
        const dist = Math.hypot(dx, dy, dz);
        let a = sstep(0.18, 0.45, dist) * (1 - sstep(38, 60, dist));
        if (hidden(i) || depth < 0.05 || a <= 0.002) {
          hide(i);
          continue;
        }
        shown[i] = 1;
        let h = size[i];
        const px = (h * focal) / depth;
        if (px < MIN_PX) {
          a *= (px / MIN_PX) ** 2;
          h *= MIN_PX / px;
        }
        const hz = HAZE * sstep(HAZE_NEAR, HAZE_FAR, dist);
        // sprite axes: the camera's right / up, rolled, one in two mirrored
        const cr = Math.cos(roll[i]), sr = Math.sin(roll[i]);
        const ax = (rX * cr + uX * sr) * h * flip[i], ay = (rY * cr + uY * sr) * h * flip[i], az = (rZ * cr + uZ * sr) * h * flip[i];
        const bx = (uX * cr - rX * sr) * h, by = (uY * cr - rY * sr) * h, bz = (uZ * cr - rZ * sr) * h;
        // sun side a little brighter (unlit material, so this is the only shading)
        const sa = (ax * SUN_DIR[0] + ay * SUN_DIR[1] + az * SUN_DIR[2]) / h;
        const sb = (bx * SUN_DIR[0] + by * SUN_DIR[1] + bz * SUN_DIR[2]) / h;
        for (let qd = 0; qd < 2; qd++) {
          const alpha = qd === 0 ? a * hz : a;
          for (let k = 0; k < 4; k++) {
            const ka = k & 1 ? 1 : -1;
            const kb = k & 2 ? -1 : 1;
            const v = i * 8 + qd * 4 + k;
            pos[v * 3] = dx + ax * ka + bx * kb;
            pos[v * 3 + 1] = dy + ay * ka + by * kb;
            pos[v * 3 + 2] = dz + az * ka + bz * kb;
            const shade = 0.9 + 0.1 * Math.max(-1, Math.min(1, (sa * ka + sb * kb) * 0.7071));
            col[v * 4] = HAIR[0] * shade;
            col[v * 4 + 1] = HAIR[1] * shade;
            col[v * 4 + 2] = HAIR[2] * shade;
            col[v * 4 + 3] = alpha;
          }
        }
      }
      geometry.attributes.aPosition.buffer.update();
      geometry.attributes.aColor.buffer.update();
    },
  };
}
