import type { Material3D, ShaderBit } from '@pixi/3d';
import { SLICE } from './sliceFlag';
import { writePbrTriplanar, type PbrTriplanarOptions } from './triplanar';

/**
 * natOutcrop (owner: nature-8, wave 8, Neon j3 nature-8 #1): the hero outcrop granite (boulderOutcrop.ts, behind the
 * hero amber cluster) read as darker slate than the natRock granite scattered over the meadow. Two changes on the
 * outcrop material only:
 *  - grade: value up and the natRock warm tint / saturation (the ff faces are on the shade side, so the albedo moves
 *    more than the screen value);
 *  - natOutcropMossBit (after the triplanar bit, material stage): olive moss on the upper shoulders that face the ff
 *    camera (geometric normal: N.y ramp x facing the cluster -> camera direction, noise broken). The crevice AO stays:
 *    the triplanar `occlusion` still darkens the lighting there, so the autumn crystals keep their dark backing.
 * Default ON in the slice (`?natOutcrop=0` reverts to the earlier darker granite grade). Dev handle `__natOutcrop({...})`.
 */
export const NAT_OUTCROP_ON =
  SLICE.on && !(typeof location !== 'undefined' && new URLSearchParams(location.search).get('natOutcrop') === '0');

type Season = 'summer' | 'autumn';

export interface NatOutcropLook {
  /** grade: value, saturation, linear tint (natRock: [1.06, 1, 0.9], sat 0.5, value 0.97) */
  value: number;
  sat: number;
  tint: [number, number, number];
  /** the kit's up-face moss (outcrop d87833a3: 0.8 from N.y 0.1 .. 0.55, #7A8C3C): amount, N.y ramp, colour. Most of the
   *  ff-visible faces were moss in shade, so the grade alone barely moved the screen value (r1 sweep) */
  mossAmt: number;
  mossUp0: number;
  mossUp1: number;
  mossCol: number;
  /** camera-side shoulder moss: amount, noise scale (per m), N.y ramp start / end, facing ramp start / end
   *  (dot of the horizontal normal with the cluster -> camera direction), noise threshold, colour (display hex) */
  camMoss: number;
  camScale: number;
  camUp0: number;
  camUp1: number;
  camFace0: number;
  camFace1: number;
  camCut: number;
  camCol: number;
}

// r1 (08:2x): value 0.95 -> 1.12 + warm tint alone moved the ff boulder only ~1 % (its ff faces were kit moss in shade).
// r2 (09:1x, sweep c1 o1: boulder A #364130 -> ~#4A504B, = natRock's ~#4D524B): kit moss off the steep sides (0.8 from
// N.y 0.1 -> 0.6 from 0.3), and the camera-side moss down onto those steep faces (N.y -0.05 .. 0.35)
export const NAT_OUTCROP: Record<Season, NatOutcropLook> = {
  summer: { value: 1.12, sat: 0.46, tint: [1.04, 1.0, 0.93], mossAmt: 0.6, mossUp0: 0.3, mossUp1: 0.75, mossCol: 0x7a8c3c, camMoss: 0.75, camScale: 2.2, camUp0: -0.05, camUp1: 0.35, camFace0: 0.05, camFace1: 0.6, camCut: 0.38, camCol: 0x7a8c3c },
  autumn: { value: 1.06, sat: 0.44, tint: [1.04, 1.0, 0.93], mossAmt: 0.65, mossUp0: 0.25, mossUp1: 0.7, mossCol: 0x7a8c3c, camMoss: 0.55, camScale: 2.2, camUp0: -0.05, camUp1: 0.35, camFace0: 0.05, camFace1: 0.6, camCut: 0.42, camCol: 0x7a7a3a },
};

/** cluster -> ff camera (xz), as boulderOutcrop.ts / natOutcropFlora.ts */
const CAM: [number, number] = [0.52, 0.854];

const natOutcropMossBit: ShaderBit = {
  name: 'natOutcropMoss',
  bindings: { material: { noMoss: 'vec4<f32>', noFace: 'vec4<f32>', noCol: 'vec4<f32>' } },
  gpu: {
    header: /* wgsl */ `
fn noHash3(p: vec3<f32>) -> f32 {
  var q = fract(p * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
fn noNoise3(p: vec3<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let a = mix(mix(noHash3(i), noHash3(i + vec3<f32>(1.0, 0.0, 0.0)), u.x), mix(noHash3(i + vec3<f32>(0.0, 1.0, 0.0)), noHash3(i + vec3<f32>(1.0, 1.0, 0.0)), u.x), u.y);
  let b = mix(mix(noHash3(i + vec3<f32>(0.0, 0.0, 1.0)), noHash3(i + vec3<f32>(1.0, 0.0, 1.0)), u.x), mix(noHash3(i + vec3<f32>(0.0, 1.0, 1.0)), noHash3(i + vec3<f32>(1.0, 1.0, 1.0)), u.x), u.y);
  return mix(a, b, u.z);
}
`,
    fragment: {
      material: /* wgsl */ `
  {
    // natOutcrop (nature-8): olive moss on the upper shoulders facing the ff camera
    let noN = normalize(input.vNormal);
    let noP = input.vPosition;
    let noFace = smoothstep(material.noFace.x, material.noFace.y, dot(noN.xz, material.noFace.zw));
    let noSh = smoothstep(material.noMoss.z, material.noMoss.w, noN.y);
    let noN1 = noNoise3(noP * material.noMoss.y);
    let noN2 = noNoise3(noP * material.noMoss.y * 4.3 + vec3<f32>(5.2, 1.3, 7.7));
    let noK = noFace * noSh * smoothstep(material.noCol.w, material.noCol.w + 0.16, noN1 * 0.7 + noN2 * 0.3) * material.noMoss.x;
    albedo = mix(albedo, material.noCol.rgb * (0.7 + 0.6 * noN2), noK);
    roughness = mix(roughness, 0.95, noK);
  }
`,
    },
  },
};

function lin(hex: number): [number, number, number] {
  const f = (v: number): number => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  return [f(((hex >> 16) & 255) / 255), f(((hex >> 8) & 255) / 255), f((hex & 255) / 255)];
}

const look: NatOutcropLook = { ...(NAT_OUTCROP[SLICE.season as Season] ?? NAT_OUTCROP.summer) };

/** The outcrop material options: the shipped ones with the flag off, else the natOutcrop grade + the moss bit. */
export function natOutcropOptions(o: PbrTriplanarOptions): PbrTriplanarOptions {
  if (!NAT_OUTCROP_ON) return o;
  return {
    ...o,
    grade: { ...o.grade, value: look.value, sat: look.sat, tint: [...look.tint] },
    moss: { ...o.moss!, amount: look.mossAmt, upStart: look.mossUp0, upEnd: look.mossUp1, color: look.mossCol },
    extraBits: [...(o.extraBits ?? []), natOutcropMossBit],
  };
}

function writeMoss(m: Material3D): void {
  const c = lin(look.camCol);
  m.data.noMoss = [look.camMoss, look.camScale, look.camUp0, look.camUp1];
  m.data.noFace = [look.camFace0, look.camFace1, CAM[0], CAM[1]];
  m.data.noCol = [c[0], c[1], c[2], look.camCut];
}

/** Writes the moss data and sets the dev handle (no-op with the flag off). `o` = the shipped options. */
export function natOutcropRegister(m: Material3D, o: PbrTriplanarOptions): void {
  if (!NAT_OUTCROP_ON) return;
  writeMoss(m);
  const g = globalThis as unknown as Record<string, unknown>;
  g.__natOutcropMat = m;
  g.__natOutcrop = (p: Partial<NatOutcropLook> = {}) => {
    Object.assign(look, p);
    writePbrTriplanar(m, natOutcropOptions(o));
    writeMoss(m);
    m.update?.();
    return { ...look };
  };
}
