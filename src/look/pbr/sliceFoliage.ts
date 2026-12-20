import { SLICE } from './sliceFlag';
import { SLICE_SEASON } from './sliceLook';

/**
 * Slice foliage (owner: light-7 since round 2; built by pbr-7b):
 * with the slice on, celToonBit (material slot, after the brush and the far paint) remaps the meadow toon foliage
 * albedo (family 'foliage': oak canopy, leaf cards, forest cards / cores, rim curtains, arch / curb ivy) by its
 * luminance onto a 4-stop ramp (deep, mid, lit, sun tip), keeping the luminance, by zFolS.w. The ramp and the amount
 * come from the season (sliceLook.ts SLICE_SEASON):
 *  - autumn (b15): late-summer olive (deep #2E3826, mid #5C6830, lit #86983C, sun tip #B4A648), amount 0.5
 *  - summer: creative-7 r4 green ramp (#264C34 / #428238 / #7FB242 / #B4CE4E, min g/r 1.14)
 * Every ramp keeps g >= ~1.13 x r up to the lit stop, so the GI foliage key ((g - max(r,b)) / g > 0.08) holds on the
 * canopy body. The fern / wheat-base ramp (sliceGrass.ts, `sliceFolRamp`) has its own stops per season.
 * Data zFolS = (luminance that maps to the tip stop, -, -, amount). Empty strings / no binding with the flag off.
 */

function lin(hex: number): [number, number, number] {
  const f = (v: number): number => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  return [f(((hex >> 16) & 255) / 255), f(((hex >> 8) & 255) / 255), f((hex & 255) / 255)];
}

const v3 = (c: [number, number, number]): string => `vec3<f32>(${c.map((x) => x.toFixed(5)).join(', ')})`;
const [DEEP, MID, LIT, TIP] = SLICE_SEASON.canopyRamp.map(lin);
const [FDEEP, FMID, FLIT, FTIP] = SLICE_SEASON.fernRamp.map(lin);

/** The fern ramp as a WGSL function (for bits that recolour foliage outside celToonBit, e.g. the groundcover ferns). */
export const SLICE_FOL_FN = /* wgsl */ `
fn sliceFolRamp(c: vec3<f32>, tipL: f32) -> vec3<f32> {
  let l = dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
  let t = clamp(l / max(tipL, 1e-4), 0.0, 1.0) * 3.0;
  var r = mix(${v3(FDEEP)}, ${v3(FMID)}, clamp(t, 0.0, 1.0));
  r = mix(r, ${v3(FLIT)}, clamp(t - 1.0, 0.0, 1.0));
  r = mix(r, ${v3(FTIP)}, clamp(t - 2.0, 0.0, 1.0));
  return r * (l / max(dot(r, vec3<f32>(0.2126, 0.7152, 0.0722)), 1e-4));
}
`;

/** celToonBit binding (slice only). */
export const SLICE_FOL_BINDING: Record<string, 'vec4<f32>'> = SLICE.on ? { zFolS: 'vec4<f32>' } : {};

/** celToonBit material slot, at its end (slice only). */
export const SLICE_FOL_MAT = SLICE.on
  ? /* wgsl */ `
  if (material.zFolS.w > 0.0) {
    let zfL = dot(albedo, vec3<f32>(0.2126, 0.7152, 0.0722));
    let zfT = clamp(zfL / max(material.zFolS.x, 1e-4), 0.0, 1.0) * 3.0;
    var zfC = mix(${v3(DEEP)}, ${v3(MID)}, clamp(zfT, 0.0, 1.0));
    zfC = mix(zfC, ${v3(LIT)}, clamp(zfT - 1.0, 0.0, 1.0));
    zfC = mix(zfC, ${v3(TIP)}, clamp(zfT - 2.0, 0.0, 1.0));
    zfC *= zfL / max(dot(zfC, vec3<f32>(0.2126, 0.7152, 0.0722)), 1e-4);
    albedo = mix(albedo, zfC, material.zFolS.w);
  }
`
  : '';

/** Called by makeToon (materials.ts) for every toon material; writes only meadow foliage, only with the slice on. */
export function writeSliceFoliage(m: { data: Record<string, unknown> }, family: string, zone: string): void {
  if (!SLICE.on || family !== 'foliage' || zone !== 'meadow') return;
  // autumn 0.5 (b12 sweep: 0.85 went khaki, GI key share 72 % -> 22 %; 0.4 = olive, canopy g/r 1.11 on screen, key 61 %;
  // b14 with the olive GI key (sunlitGiWgsl folO): 0.4 -> 70.9 %, 0.7 -> 60 % vs 74.3 % unshifted; pick 0.5)
  m.data.zFolS = [0.3, 0, 0, SLICE_SEASON.canopy];
}
