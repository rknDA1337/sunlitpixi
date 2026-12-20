import { type Container3D, FlatMaterial, Geometry3D, Mesh3D, type ShaderBit } from '@pixi/3d';
import { toMat4, transformPoint } from '../../../geometry/kit/index.ts';
import { registerLookTicker } from '../../../look/lookClock';
import { SKY_BACKGROUND_WGSL, SKY_BINDINGS, SKY_NOISE_WGSL, skyUniformData } from '../../../look/skyDome';
import { CASTLE_SITES } from './castles';

/**
 * Living castle (owner: look-dev, wave 3; creative round 1 "Missing 4"): a slow ring of broken mist around the
 * floating island's waist (across its dark underside), a smaller ring around the islet, and a thin waterfall that
 * pours off the island's grass lip and breaks into mist. One transparent mesh (alpha blend, no depth write, so the ink
 * filter's skyline term never draws it), unlit sky-cloud colours, hazed into the dome's colour like the castle.
 *
 * Vertex data: aColor = (kind 0 ring | 1 waterfall, u (around | across) 0..1, v (across | down) 0..1, seed)
 * Uniforms: the sky set (skySun.w = look-clock time) and mistParams (haze distance m, haze max, opacity, unused).
 */
export const castleMistBit: ShaderBit = {
  name: 'castleMist',
  attributes: { aColor: 'float32x4' },
  interStage: { vMist: 'vec4<f32>' },
  bindings: { material: { ...SKY_BINDINGS, mistParams: 'vec4<f32>' } },
  gpu: {
    header: SKY_NOISE_WGSL + SKY_BACKGROUND_WGSL,
    vertex: {
      end: /* wgsl */ `
  output.vMist = input.aColor;
`,
    },
    fragment: {
      material: /* wgsl */ `{
  let mk = input.vMist;
  let mP = input.vPosition;
  let mToEye = camera.uCameraPosition.xyz - mP;
  let mDist = length(mToEye);
  let mV = mToEye / max(mDist, 0.0001);
  let mSun = normalize(material.skySun.xyz);
  let mT = material.skySun.w;
  var mN = normalize(input.vNormal);
  if (dot(mN, mV) < 0.0) {
    mN = -mN;
  }
  // the sky cumulus light recipe: top-biased sun, painted shade -> lit ramp
  let mLs = normalize(vec3<f32>(mSun.x * 0.9, max(mSun.y, 0.3) + 0.16, mSun.z * 0.9) + mV * 0.14);
  let mLam = dot(mN, mLs) * 0.5 + 0.5;
  var mCol = mix(material.cloudShade.rgb, material.cloudLit.rgb, smoothstep(0.38, 0.7, mLam));
  var mA = 0.0;
  if (mk.x < 0.5) {
    // ring: soft across the band, broken into wisps that turn slowly around the island (one turn in ~3 min)
    let mAng = mk.y * 6.2831853 - mT * 0.035;
    let mQ = vec2<f32>(cos(mAng), sin(mAng)) * 3.2 + vec2<f32>(mk.w * 7.0, mk.z * 1.6);
    let mWisp = skNoise(mQ) * 0.65 + skNoise(mQ * 2.6 + vec2<f32>(3.1, mk.z * 2.0)) * 0.35;
    let mAcross = sin(3.14159265 * clamp(mk.z, 0.0, 1.0));
    mA = smoothstep(0.28, 0.75, mWisp) * mAcross * 0.72;
  } else {
    // waterfall: bright streaks falling down the ribbon, breaking into mist toward the bottom
    let mU = mk.y;
    let mVv = mk.z;
    let mEdge = sin(3.14159265 * clamp(mU, 0.0, 1.0));
    let mStreak = skNoise(vec2<f32>(mU * 7.0 + mk.w, mVv * 3.0 - mT * 1.4)) * 0.6
      + skNoise(vec2<f32>(mU * 19.0 + 4.0, mVv * 8.0 - mT * 2.2)) * 0.4;
    let mWater = smoothstep(0.38, 0.66, mStreak) * (1.0 - smoothstep(0.3, 0.75, mVv));
    let mMist = smoothstep(0.3, 0.62, skNoise(vec2<f32>(mU * 3.0 + mk.w, mVv * 2.2 - mT * 0.45)))
      * smoothstep(0.15, 0.55, mVv) * (1.0 - smoothstep(0.7, 1.0, mVv));
    mA = max(mWater * 0.9, mMist * 0.6) * pow(mEdge, 0.7) * smoothstep(0.0, 0.04, mVv);
    mCol = mix(mCol, mix(material.cloudLit.rgb, vec3<f32>(0.78, 0.93, 1.0), 0.4), mWater);
  }
  // aerial perspective into the dome's own colour for this ray (the castle's haze strength)
  let mBg = skBackground(-mV, mSun, mT);
  let mHz = (1.0 - exp(-mDist / max(material.mistParams.x, 1.0))) * material.mistParams.y;
  mCol = mix(mCol, mBg, clamp(mHz, 0.0, 1.0));
  mA = clamp(mA * material.mistParams.z, 0.0, 1.0);
  // straight colour: @pixi/3d premultiplies the transparent output itself (outputs.color = finalColor * alpha)
  albedo = mCol;
  alpha = mA;
}`,
    },
  },
};

type V3 = [number, number, number];

function buildMistGeometry(): Geometry3D {
  const pos: number[] = [];
  const nrm: number[] = [];
  const col: number[] = [];
  const idx: number[] = [];
  const vtx = (p: V3, n: V3, c: [number, number, number, number]): number => {
    pos.push(p[0], p[1], p[2]);
    const l = Math.hypot(n[0], n[1], n[2]) || 1;
    nrm.push(n[0] / l, n[1] / l, n[2] / l);
    col.push(c[0], c[1], c[2], c[3]);
    return pos.length / 3 - 1;
  };
  const tilt = (v: V3, tx: number, tz: number): V3 => {
    // rotate about X, then about Z
    const y1 = v[1] * Math.cos(tx) - v[2] * Math.sin(tx);
    const z1 = v[1] * Math.sin(tx) + v[2] * Math.cos(tx);
    const x2 = v[0] * Math.cos(tz) - y1 * Math.sin(tz);
    const y2 = v[0] * Math.sin(tz) + y1 * Math.cos(tz);
    return [x2, y2, z1];
  };

  /** A band around a vertical axis, bulged outward like the outer half of a tube. */
  const ring = (c: V3, r: number, halfH: number, tx: number, tz: number, seed: number, segs: number): void => {
    const rows = [0, 0.25, 0.5, 0.75, 1];
    const base = pos.length / 3;
    for (let i = 0; i <= segs; i++) {
      const u = i / segs;
      const a = u * Math.PI * 2;
      for (const v of rows) {
        const s = Math.sin(Math.PI * v);
        const rr = r + s * halfH * 0.55;
        const p = tilt([Math.cos(a) * rr, (v - 0.5) * 2 * halfH, Math.sin(a) * rr], tx, tz);
        const n = tilt([Math.cos(a) * s, -Math.cos(Math.PI * v), Math.sin(a) * s], tx, tz);
        vtx([c[0] + p[0], c[1] + p[1], c[2] + p[2]], n, [0, u, v, seed]);
      }
    }
    const R = rows.length;
    for (let i = 0; i < segs; i++) {
      for (let j = 0; j < R - 1; j++) {
        const a0 = base + i * R + j;
        const b0 = base + (i + 1) * R + j;
        idx.push(a0, b0, a0 + 1, a0 + 1, b0, b0 + 1);
      }
    }
  };

  /** A waterfall ribbon from a lip point, arcing outward along `d` (xz unit) as it falls, widening into mist. */
  const fall = (lip: V3, d: [number, number], w0: number, len: number, seed: number): void => {
    const cols = 5;
    const rows = 16;
    const base = pos.length / 3;
    const side: V3 = [-d[1], 0, d[0]];
    for (let j = 0; j <= rows; j++) {
      const v = j / rows;
      const out = 0.6 + 2.6 * Math.sqrt(v);
      const w = w0 * (1 + 1.8 * v * v);
      for (let i = 0; i <= cols; i++) {
        const u = i / cols;
        const p: V3 = [
          lip[0] + d[0] * out + side[0] * (u - 0.5) * w,
          lip[1] - len * v,
          lip[2] + d[1] * out + side[2] * (u - 0.5) * w,
        ];
        vtx(p, [d[0], 0.25, d[1]], [1, u, v, seed]);
      }
    }
    const C = cols + 1;
    for (let j = 0; j < rows; j++) {
      for (let i = 0; i < cols; i++) {
        const a0 = base + j * C + i;
        idx.push(a0, a0 + C, a0 + 1, a0 + 1, a0 + C, a0 + C + 1);
      }
    }
  };

  const [a, b] = CASTLE_SITES;
  // island: the ring sits across the dark underside (local y ~ -6, the rock is ~7-9 m wide there)
  ring([a.x, a.y - 6.0 * a.scale, a.z], 10.0 * a.scale, 2.6 * a.scale, 0.12, -0.07, 0.31, 72);
  // a thinner, higher second ring, so the mist reads as a slow drift and not as one hoop
  ring([a.x, a.y - 2.6 * a.scale, a.z], 11.2 * a.scale, 1.3 * a.scale, -0.06, 0.1, 0.77, 72);
  // islet: one small ring
  ring([b.x, b.y - 3.4 * b.scale, b.z], 10.5 * b.scale, 2.1 * b.scale, 0.1, 0.05, 0.53, 48);
  // waterfall off the island lip, ~30 deg to the right of the F2 cliff camera's view of the island
  {
    const m = toMat4({ position: [a.x, a.y, a.z], rotation: [0, 0, 0], scale: [a.scale, a.scale, a.scale] });
    const d: [number, number] = [0.985, 0.17];
    const lip = transformPoint(m, d[0] * 9.4, 0.05, d[1] * 9.4) as V3;
    fall(lip, d, 1.7, 24, 0.19);
  }
  return new Geometry3D({
    positions: new Float32Array(pos),
    normals: new Float32Array(nrm),
    colors: new Float32Array(col),
    indices: new Uint32Array(idx),
  });
}

/** Builds the castle mist under `parent` (the meadow root, so it hides in the dungeon). One transparent draw. */
export function buildCastleMist(parent: Container3D): Mesh3D {
  const material = new FlatMaterial({ alphaMode: 'blend', doubleSided: true, fog: false, extraBits: [castleMistBit], label: 'vista-castle-mist' });
  Object.assign(material.data, skyUniformData());
  material.data.mistParams = [180, 0.38, 1, 0];
  const mesh = new Mesh3D({ geometry: buildMistGeometry(), material, castShadow: false, receiveShadow: false, label: 'vista-castle-mist', parent });
  registerLookTicker((time) => {
    (material.data.skySun as Float32Array)[3] = time;
    material.update();
  });
  return mesh;
}
