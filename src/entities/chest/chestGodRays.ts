import { FlatMaterial, type Geometry3D, type ShaderBit } from '@pixi/3d';
import { MeshBuilder, hexToLinear, makeRng, mixRGBA, type RGBA } from '../../geometry/kit/index.ts';
import { FINALE, PALETTE } from '../../look/palette';

/**
 * Soft golden god-rays for the chest burst (creatures owns all chest-burst light).
 *
 * Geometry: a fan of tapered beams rising out of the chest mouth. Each beam is three crossed cards whose
 * vertex alpha fades in at the base, out toward the tip and to zero at both long edges, so the beams read as
 * soft gradient streaks with dark gaps between them (not a flat cone). A soft radial glow disc sits in the
 * chest mouth. Material: additive FlatMaterial; the bit also fades each card at glancing view angles (no
 * card edges) and adds a slow shimmer. `rayParams.x` is the master intensity the finale animates.
 */

/** Unique bit name (shaders are cached by name). */
export const chestGodRayBit: ShaderBit = {
  name: 'creaturesChestGodRay',
  // rayParams: x beam intensity, y shimmer phase (finale clock, s; deterministic), z/w glancing fade (|N.V| from z to w)
  // rayGroups: x seam-leak blades intensity, y mouth-glow intensity (group = floor(uv.y / 2))
  bindings: { material: { rayParams: 'vec4<f32>', rayGroups: 'vec4<f32>' } },
  gpu: {
    fragment: {
      material: /* wgsl */ `{
    let grV = normalize(camera.uCameraPosition.xyz - input.vPosition);
    let grG = floor(input.vUV.y * 0.5 + 0.001);
    let grK = select(select(material.rayParams.x, material.rayGroups.x, grG > 0.5), material.rayGroups.y, grG > 1.5);
    let grLo = select(material.rayParams.z, 0.0, grG > 1.5);
    let grF = smoothstep(grLo, material.rayParams.w, abs(dot(normalize(normal), grV)));
    let grS = 0.78 + 0.22 * sin(material.rayParams.y * 2.2 + input.vPosition.y * 1.4 + (input.vPosition.x + input.vPosition.z) * 2.3);
    let grA = clamp(alpha * grF * grS * grK, 0.0, 1.0);
    albedo = albedo * grA;
    alpha = grA;
  }`,
    },
  },
  gl: {
    fragment: {
      material: /* glsl */ `{
    float grA = clamp(alpha * material.rayParams.x, 0.0, 1.0);
    albedo = albedo * grA;
    alpha = grA;
  }`,
    },
  },
};

export function makeGodRayMaterial(): FlatMaterial {
  const m = new FlatMaterial({
    baseColor: 0xffffff,
    vertexColors: true,
    alphaMode: 'blend',
    doubleSided: true,
    fog: false,
    extraBits: [chestGodRayBit],
    label: 'chest-god-rays',
  });
  m.state.blendMode = 'add';
  m.state.depthMask = false;
  m.data.rayParams = [0, 0, 0.06, 0.5];
  m.data.rayGroups = [0, 0, 0, 0];
  return m;
}

/** beams: main fan; seam: light leaking from the lid seam; mouth: glow disc in the opening. */
export function setGodRayIntensity(m: FlatMaterial, beams: number, seam = 0, mouth = beams, time = 0): void {
  m.data.rayParams = [beams, time, 0.06, 0.5];
  m.data.rayGroups = [seam, mouth, 0, 0];
}

const GOLD = hexToLinear(PALETTE.emberGold);
const CREAM = hexToLinear(FINALE.cream);
const WARM = hexToLinear(FINALE.amber);

/** Beam fan + mouth glow, in chest-root space (chest mouth at y ~ 0.9). */
export function buildGodRayGeometry(seed = 11): Geometry3D {
  const b = new MeshBuilder();
  const rng = makeRng(seed);
  const rows = [0, 0.05, 0.14, 0.3, 0.52, 0.76, 1];
  const cols = [-1, -0.55, 0, 0.55, 1];
  const colA = cols.map((s) => Math.pow(Math.max(0, 1 - s * s), 1.6));

  const BEAMS = 15;
  for (let i = 0; i < BEAMS; i++) {
    // base inside the mouth, spread over the opening
    const ang = (i / BEAMS) * Math.PI * 2 + rng.spread(0.25);
    const rad = 0.12 + rng() * 0.42;
    const bx = Math.cos(ang) * rad * 1.2;
    const bz = Math.sin(ang) * rad * 0.75;
    const by = 0.72;
    // direction: up, leaning outward
    const lean = 0.08 + rng() * 0.32;
    let dx = Math.cos(ang) * lean + rng.spread(0.06);
    let dz = Math.sin(ang) * lean * 0.8 + rng.spread(0.06);
    let dy = 1;
    const dl = Math.hypot(dx, dy, dz);
    dx /= dl;
    dy /= dl;
    dz /= dl;
    const core = i % 5 === 0; // a few narrow bright cores
    const len = core ? 4.2 + rng() * 1.6 : 3.4 + rng() * 3.0;
    const w0 = core ? 0.08 + rng() * 0.05 : 0.16 + rng() * 0.22;
    const w1 = w0 * (core ? 2.2 : 2.6 + rng() * 1.6);
    const inten = core ? 1.0 : 0.38 + rng() * 0.45;
    const tint = mixRGBA(GOLD, WARM, rng() * 0.5);

    // perpendicular frame around the beam axis
    let px = -dz;
    let pz = dx;
    const pl = Math.hypot(px, pz) || 1;
    px /= pl;
    pz /= pl;
    const py = 0;
    // second perpendicular = d x p
    const qx = dy * pz - dz * py;
    const qy = dz * px - dx * pz;
    const qz = dx * py - dy * px;
    const roll = rng() * Math.PI;

    for (let c = 0; c < 3; c++) {
      const a = roll + (c * Math.PI) / 3;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      const ux = px * ca + qx * sa;
      const uy = py * ca + qy * sa;
      const uz = pz * ca + qz * sa;
      // card normal = d x u
      const nx = dy * uz - dz * uy;
      const ny = dz * ux - dx * uz;
      const nz = dx * uy - dy * ux;
      const base = b.vertexCount;
      for (let r = 0; r < rows.length; r++) {
        const t = rows[r];
        const along = t * len;
        const half = (w0 + (w1 - w0) * t) * 0.5;
        // fade in over the first metre: the coin fountain rises through this zone and must stay gold
        // (bright cores fade in later still); the mouth glow disc carries the light at the opening
        const fadeIn = smooth(0, core ? 0.3 : 0.16, t);
        const fadeOut = Math.pow(1 - t, 1.7);
        const rowA = fadeIn * fadeOut * inten;
        const rgb = mixRGBA(tint, CREAM, Math.min(1, t * 1.3));
        for (let k = 0; k < cols.length; k++) {
          const s = cols[k] * half;
          const col: RGBA = [rgb[0], rgb[1], rgb[2], rowA * colA[k]];
          b.addVertex(
            bx + dx * along + ux * s,
            by + dy * along + uy * s,
            bz + dz * along + uz * s,
            nx,
            ny,
            nz,
            k / (cols.length - 1),
            t,
            col,
          );
        }
      }
      const nc = cols.length;
      for (let r = 0; r < rows.length - 1; r++) {
        for (let k = 0; k < nc - 1; k++) {
          const i0 = base + r * nc + k;
          b.quad(i0, i0 + 1, i0 + nc + 1, i0 + nc);
        }
      }
    }
  }

  // Soft radial glow in the chest mouth (horizontal disc).
  const ringR = [0, 0.35, 0.7, 1.15];
  const ringA = [0.75, 0.5, 0.18, 0];
  const SEG = 24;
  const center = b.vertexCount;
  for (let r = 0; r < ringR.length; r++) {
    for (let s = 0; s < (r === 0 ? 1 : SEG); s++) {
      const a = (s / SEG) * Math.PI * 2;
      const c = mixRGBA(CREAM, GOLD, r / (ringR.length - 1));
      b.addVertex(Math.cos(a) * ringR[r] * 0.95, 0.9, Math.sin(a) * ringR[r] * 0.68, 0, 1, 0, 0, 4, [c[0], c[1], c[2], ringA[r]]);
    }
  }
  for (let s = 0; s < SEG; s++) {
    const s1 = (s + 1) % SEG;
    b.triangle(center, center + 1 + s1, center + 1 + s);
  }
  for (let r = 1; r < ringR.length - 1; r++) {
    const o0 = center + 1 + (r - 1) * SEG;
    const o1 = o0 + SEG;
    for (let s = 0; s < SEG; s++) {
      const s1 = (s + 1) % SEG;
      b.quad(o0 + s, o0 + s1, o1 + s1, o1 + s);
    }
  }
  addSeamBlades(b, makeRng(seed + 5));
  return b.toGeometry();
}

/**
 * Thin light blades shooting out of the lid seam (anticipation): bases on the seam rectangle
 * (y 0.95, +-0.95 x +-0.67), pointing outward and a little up. Two crossed cards each, uv.y = 2 + t.
 */
function addSeamBlades(b: MeshBuilder, rng: ReturnType<typeof makeRng>): void {
  const SY = 0.955;
  const HX = 0.96;
  const HZ = 0.68;
  const cols = [-1, 0, 1];
  const colA = [0, 1, 0];
  const rows = [0, 0.12, 0.45, 1];
  const N = 26;
  for (let i = 0; i < N; i++) {
    // perimeter position (skip most of the back side, the camera never sees it)
    const u = rng();
    let x: number;
    let z: number;
    let ox: number;
    let oz: number;
    if (u < 0.5) {
      x = rng.spread(HX * 0.95);
      z = HZ;
      ox = x * 0.35;
      oz = 1;
    } else if (u < 0.9) {
      const side = u < 0.7 ? -1 : 1;
      x = side * HX;
      z = rng.spread(HZ * 0.9);
      ox = side;
      oz = z * 0.5;
    } else {
      x = rng.spread(HX);
      z = -HZ;
      ox = x * 0.3;
      oz = -1;
    }
    const up = 0.12 + rng() * 0.5;
    let dx = ox;
    let dy = up;
    let dz = oz;
    const dl = Math.hypot(dx, dy, dz);
    dx /= dl;
    dy /= dl;
    dz /= dl;
    const len = 0.45 + rng() * 0.9;
    const w0 = 0.02 + rng() * 0.03;
    const w1 = w0 * (4 + rng() * 4);
    const inten = 0.45 + rng() * 0.55;
    for (let c = 0; c < 2; c++) {
      // card spanned by the beam direction and (horizontal tangent | vertical-ish)
      let ux: number;
      let uy: number;
      let uz: number;
      if (c === 0) {
        ux = -dz;
        uy = 0;
        uz = dx;
      } else {
        ux = -dx * dy;
        uy = dx * dx + dz * dz;
        uz = -dz * dy;
      }
      const ul = Math.hypot(ux, uy, uz) || 1;
      ux /= ul;
      uy /= ul;
      uz /= ul;
      const nx = dy * uz - dz * uy;
      const ny = dz * ux - dx * uz;
      const nz = dx * uy - dy * ux;
      const base = b.vertexCount;
      for (const t of rows) {
        const half = (w0 + (w1 - w0) * t) * 0.5;
        const a = smooth(0, 0.1, t) * Math.pow(1 - t, 1.4) * inten;
        const rgb = mixRGBA(CREAM, GOLD, t);
        for (let k = 0; k < cols.length; k++) {
          const sOff = cols[k] * half;
          b.addVertex(x + dx * len * t + ux * sOff, SY + dy * len * t + uy * sOff, z + dz * len * t + uz * sOff, nx, ny, nz, k / 2, 2 + t, [rgb[0], rgb[1], rgb[2], a * colA[k]]);
        }
      }
      for (let r = 0; r < rows.length - 1; r++) {
        for (let k = 0; k < cols.length - 1; k++) {
          const i0 = base + r * cols.length + k;
          b.quad(i0, i0 + 1, i0 + cols.length + 1, i0 + cols.length);
        }
      }
    }
  }
}

function smooth(e0: number, e1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}
