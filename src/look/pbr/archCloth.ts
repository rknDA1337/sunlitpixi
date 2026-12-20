import { Geometry3D, getAttributeData } from '@pixi/3d';
import type { Material3D, ShaderBit } from '@pixi/3d';
import { archTex } from './archTex';
import { linK, makeArchUv } from './archUv';
import { SLICE_LOOK, SLICE_SUN_DIR } from './sliceLook';

/**
 * Flutter cloth (owner: arch-8, wave 8 r5): mill pennants and wind sock cloth use PBR linen matched to the sails
 * with vertex flutter and archTransBit back-lighting, keeping the wind sock's red/white bands readable.
 * The sails' hessian linen (archMill.ts cloth: same texture set, scale, grade, 'tone' rule, linen tint, wear and
 * back-light), with pennantFlutterBit (windmill.ts, unchanged) in the vertex stage. Their TEXCOORD_0 drives the flutter
 * (u along 0..1, v = phase), so the weave reads rest-pose metres from aColor1 (restUvGeometry): the weave moves with
 * the cloth instead of swimming. The 'tone' rule keeps COLOR_0 (the pennants' red / ochre, the sock's red / white bands)
 * and only adds the weave, so the bands stay as they are, a shade warmer from the linen tint.
 */

/**
 * The geometry with rest-pose texture coordinates in metres in aColor1.xy. 'strip': a flat pennant along +X (u = x,
 * v = y). 'tube': the wind sock along +X (u = x, v = the angle around X x the tube's mean radius).
 */
export function restUvGeometry(geo: Geometry3D, mode: 'strip' | 'tube'): Geometry3D {
  const pos = getAttributeData(geo, 'aPosition', 3);
  const nrm = getAttributeData(geo, 'aNormal', 3);
  const uv = getAttributeData(geo, 'aUV', 2);
  const col = geo.attributes.aColor ? getAttributeData(geo, 'aColor', 4) : undefined;
  const n = pos.length / 3;
  const c1 = new Float32Array(n * 4);
  let rm = 0;
  if (mode === 'tube') {
    for (let i = 0; i < n; i++) rm += Math.hypot(pos[i * 3 + 1], pos[i * 3 + 2]);
    rm /= Math.max(n, 1);
  }
  for (let i = 0; i < n; i++) {
    c1[i * 4] = pos[i * 3];
    // tube: the angle from the uv's v (0..1 around, seam-safe), not atan2 (the seam column has both 0 and 1)
    c1[i * 4 + 1] = mode === 'strip' ? pos[i * 3 + 1] : uv[i * 2 + 1] * Math.PI * 2 * rm;
  }
  const idx = geo.indices as ArrayLike<number> | undefined;
  return new Geometry3D({
    positions: Float32Array.from(pos),
    normals: Float32Array.from(nrm),
    uvs: Float32Array.from(uv),
    colors: col ? Float32Array.from(col) : undefined,
    colors1: c1,
    indices: idx ? (idx instanceof Uint32Array || n > 65535 ? Uint32Array.from(idx) : Uint16Array.from(idx)) : undefined,
  });
}

/** The sails' linen with a flutter bit (pennantFlutterBit); pnWind is written by the caller, as for the toon cloth. */
export function makeArchFlutterCloth(label: string, flutter: ShaderBit, doubleSided = false): Material3D {
  const sun = SLICE_LOOK.lightsMeadow;
  return makeArchUv({
    label,
    texA: archTex('clothA'),
    texB: archTex('clothB'),
    scale: 1.5,
    normalStrength: 0.9,
    aoStrength: 0.6,
    roughAdd: 0.31,
    grade: { sat: 0.4, contrast: 1.0 },
    tone: { detail: 0.55, hueK: 0.06, sat: 1.0 },
    tint: [0.9, 0.85, 0.76],
    wear: { weather: 0.14, weatherFreq: 0.9, groove: 0.25 },
    trans: { color: linK(sun.sunColor, sun.sunIntensity), strength: 0.25, sun: SLICE_SUN_DIR },
    family: 'stone',
    outline: false,
    restUv: true,
    doubleSided,
    extraBits: [flutter],
  });
}
