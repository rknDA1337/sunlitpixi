import { type Container3D, FlatMaterial, Mesh3D, type ShaderBit } from '@pixi/3d';
import { MeshBuilder } from '../../../geometry/kit/index.ts';
import { sampleCliffDrop, sampleMeadowHeight } from '../../Heightfield';
import { WIND } from '../wind';

/**
 * F2 cliff mist wisps (owner: nature, wave 5). A few long, soft streaks of mist
 * rise on the updraft from below the west cliff lip in front of F2, drift a little downwind and fade out as they clear
 * the lip. Few and faint on purpose: they give the drop depth, not fog. A pure function of the scene clock
 * (WIND.time), so a capture repeats. One transparent draw (camera-facing quads that stay level; the size, period and
 * phase of each wisp come from a hash of its index). Not related to the stream's mist (stream/mist.ts).
 */
const WISPS = 6;
/** Life of a wisp (s): base + hash share. */
const PERIOD = [16, 8] as const;
/** Rise over a life (m) and drift downwind (m). */
const RISE = 8;
const DRIFT = 7;
/** F2's view (TrailerDirector bookmark 2): the player at (-22, -4), yaw 0.85, looking down-west over the cliff. */
const F2 = { x: -22, z: -4, yaw: 0.85 };

export const cliffMistBit: ShaderBit = {
  name: 'natureCliffMist',
  bindings: { material: { cmT: 'vec4<f32>' } }, // (scene time s, wind x, wind z, 0)
  gpu: {
    header: /* wgsl */ `
fn cmHash(p: vec2<f32>) -> f32 {
  var p3 = fract(vec3<f32>(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
fn cmNoise(p: vec2<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(cmHash(i), cmHash(i + vec2<f32>(1.0, 0.0)), u.x),
             mix(cmHash(i + vec2<f32>(0.0, 1.0)), cmHash(i + vec2<f32>(1.0, 1.0)), u.x), u.y);
}
// (index) -> (age 0..1, life count, size hash, period hash)
fn cmLife(i: f32, t: f32) -> vec4<f32> {
  let h1 = cmHash(vec2<f32>(i * 1.37 + 0.5, 2.1));
  let h2 = cmHash(vec2<f32>(i * 2.71 + 1.3, 5.7));
  let a = t / (${PERIOD[0].toFixed(1)} + ${PERIOD[1].toFixed(1)} * h1) + h2;
  return vec4<f32>(fract(a), floor(a), h1, h2);
}
`,
    vertex: {
      beforeTransform: /* wgsl */ `{
        let cmI = floor(uv.x);
        let cmCx = fract(uv.x) * 2.0;
        let cmL = cmLife(cmI, material.cmT.x);
        let cmAge = cmL.x;
        // each life starts a little along the lip from the last one
        let cmJ = (cmHash(vec2<f32>(cmI, cmL.y)) - 0.5) * 3.0;
        let cmWind = vec3<f32>(material.cmT.y, 0.0, material.cmT.z);
        let cmAlong = vec3<f32>(-material.cmT.z, 0.0, material.cmT.y);
        let cmC = position.xyz + cmAlong * cmJ + cmWind * (cmAge * ${DRIFT.toFixed(1)})
          + vec3<f32>(0.0, ${RISE.toFixed(1)} * (1.0 - (1.0 - cmAge) * (1.0 - cmAge)), 0.0);
        let cmW = (6.5 + 4.0 * cmL.z) * mix(0.7, 1.25, cmAge);
        let cmH = (1.3 + 0.7 * cmL.w) * mix(0.8, 1.4, cmAge);
        let cmToCam = normalize(camera.uCameraPosition - cmC);
        let cmRight = normalize(cross(vec3<f32>(0.0, 1.0, 0.0), cmToCam) + vec3<f32>(1e-4, 0.0, 0.0));
        let cmP = cmC + cmRight * (cmCx - 0.5) * cmW + vec3<f32>(0.0, 1.0, 0.0) * (uv.y - 0.5) * cmH;
        position = vec4<f32>(cmP, position.w);
      }`,
    },
    fragment: {
      material: /* wgsl */ `
  {
    let cmI = floor(input.vUV.x);
    let cmL = cmLife(cmI, material.cmT.x);
    let cmAge = cmL.x;
    let cmQ = vec2<f32>(fract(input.vUV.x) * 4.0 - 1.0, input.vUV.y * 2.0 - 1.0);
    // a long streak with a torn, wispy edge that drifts along it; thinner and more broken as it rises
    let cmN1 = cmNoise(cmQ * vec2<f32>(2.2, 3.5) + vec2<f32>(cmI * 5.3 + cmAge * 2.0, cmL.y * 1.7));
    let cmN2 = cmNoise(cmQ * vec2<f32>(5.0, 8.0) + vec2<f32>(cmL.y * 3.1 - cmAge * 3.0, cmI * 2.3));
    let cmR = length(cmQ * vec2<f32>(1.0, 1.15)) + (cmN1 - 0.5) * 0.55 + (cmN2 - 0.5) * 0.3;
    let cmBody = 1.0 - smoothstep(0.3, 0.95, cmR);
    let cmHole = mix(1.0, smoothstep(0.25, 0.6, cmN2), 0.5 + 0.4 * cmAge);
    let cmFade = smoothstep(0.0, 0.2, cmAge) * (1.0 - smoothstep(0.6, 0.95, cmAge));
    // never in the camera's face
    let cmNear = smoothstep(5.0, 10.0, distance(camera.uCameraPosition.xyz, input.vPosition));
    let cmLit = smoothstep(-0.8, 0.7, cmQ.y);
    // a cool shaded underside (reads on the white sea), a warm sunlit top (reads on the grass)
    albedo = mix(vec3<f32>(0.6, 0.7, 0.84), vec3<f32>(0.99, 0.97, 0.92), cmLit);
    alpha = clamp(cmBody * cmHole * cmFade * cmNear * 0.55, 0.0, 1.0);
  }
`,
    },
  },
};

let mistMat: FlatMaterial | null = null;

/** The wisps' bases: just out from the lip along the F2 view fan, well below it (no rng: a fixed march). */
function wispBases(): [number, number, number][] {
  const out: [number, number, number][] = [];
  const fx = -Math.sin(F2.yaw);
  const fz = -Math.cos(F2.yaw);
  for (let k = 0; k < WISPS; k++) {
    const a = -0.6 + (k / (WISPS - 1)) * 1.2;
    const dx = fx * Math.cos(a) - fz * Math.sin(a);
    const dz = fz * Math.cos(a) + fx * Math.sin(a);
    for (let d = 4; d < 45; d += 0.5) {
      const x = F2.x + dx * d;
      const z = F2.z + dz * d;
      if (sampleCliffDrop(x, z) < 0.5) continue;
      const out2 = 2.5 + (k % 3) * 1.2;
      const bx = x + dx * out2;
      const bz = z + dz * out2;
      const lip = sampleMeadowHeight(x, z) + 18 * sampleCliffDrop(x, z);
      // just below the lip: the wisps clear it and stream in over the grass (white on the white cloud sea is lost)
      out.push([bx, lip - 3.5 - (k % 2) * 1.5, bz]);
      break;
    }
  }
  return out;
}

export function buildCliffMist(root: Container3D): Mesh3D | null {
  const bases = wispBases();
  if (!bases.length) return null;
  const b = new MeshBuilder();
  bases.forEach(([x, y, z], i) => {
    // one quad per wisp: all corners at the base (the vertex bit spreads them), uv.x = index + corner share
    const v0 = b.vertex([x, y, z], [0, 1, 0], [i, 0]);
    b.vertex([x, y, z], [0, 1, 0], [i + 0.5, 0]);
    b.vertex([x, y, z], [0, 1, 0], [i + 0.5, 1]);
    b.vertex([x, y, z], [0, 1, 0], [i, 1]);
    b.triangle(v0, v0 + 1, v0 + 2);
    b.triangle(v0, v0 + 2, v0 + 3);
  });
  // bounds: the corners all sit at the bases, so pad the box over the rise and the drift with a zero-area triangle
  // (two of its three corners are the same vertex: it draws no pixel)
  const xs = bases.map((p) => p[0]), ys = bases.map((p) => p[1]), zs = bases.map((p) => p[2]);
  const pad = 12;
  const lo = b.vertex([Math.min(...xs) - pad, Math.min(...ys) - 2, Math.min(...zs) - pad], [0, 1, 0], [WISPS + 1, 0]);
  const hi = b.vertex([Math.max(...xs) + pad, Math.max(...ys) + RISE + 4, Math.max(...zs) + pad], [0, 1, 0], [WISPS + 1, 0]);
  b.triangle(lo, lo, hi);
  const mat = new FlatMaterial({ alphaMode: 'blend', doubleSided: true, extraBits: [cliffMistBit], label: 'meadow-cliff-mist' });
  mat.state.depthMask = false;
  mat.data.cmT = new Float32Array([WIND.time, WIND.dirX, WIND.dirZ, 0]);
  mistMat = mat;
  return new Mesh3D({ geometry: b.toGeometry(), material: mat, castShadow: false, receiveShadow: false, label: 'meadow-cliff-mist', parent: root });
}

/** Per frame (via updateIslandHull): the scene clock and the wind. */
export function updateCliffMist(): void {
  if (!mistMat) return;
  const t = mistMat.data.cmT as Float32Array;
  t[0] = WIND.time;
  t[1] = WIND.dirX;
  t[2] = WIND.dirZ;
  mistMat.update();
}
