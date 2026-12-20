import { SLICE } from './sliceFlag';
import { SLICE_SEASON } from './sliceLook';
import { PROBE_ZONE_Y } from '../gi/probes/probeGrid';

/**
 * Wave 7 slice: warm back-light rim for toon materials (owner: light-7 since round 2; built by pbr-7).
 * The stock rim takes the cool fill colour on a face the sun does not reach, so a back-lit silhouette reads lavender.
 * With the slice on, the rim colour moves toward the sun colour by the back-light factor (ztBack), meadow only
 * (world y above PROBE_ZONE_Y: the dungeon and the portal feed keep the stock rim), at the stock rim's luminance x
 * WARM_RIM_GAIN (per season, sliceLook.ts SLICE_SEASON.rimGain; b15 autumn 1.8) (the rim strength stays the family's rimIntensity; the toon soft cap still applies after it).
 * Every string is empty with the flag off, so the flag-off shader is the shipped one.
 */
const WARM_RIM_GAIN = SLICE_SEASON.rimGain;

/** lobePreLighting: the raw sun colour, summed even where the band is 0. */
export const SLICE_RIM_PRE = SLICE.on ? '  var ztSunRaw = vec3<f32>(0.0);\n' : '';

/** lobePerLight, directional branch (after ztCl is known). */
export const SLICE_RIM_PER_LIGHT = SLICE.on ? '        ztSunRaw += light.color * ztCl;\n' : '';

/** 'let' (stock) or 'var' (slice) for ztRimCol. */
export const SLICE_RIM_DECL = SLICE.on ? 'var' : 'let';

/** lobePostLighting, after ztRimCol: warm it on back-lit, unlit faces. */
export const SLICE_RIM_POST = SLICE.on
  ? /* wgsl */ `
    if (input.vPosition.y > ${PROBE_ZONE_Y.toFixed(1)} && dot(ztSunRaw, ztSunRaw) > 1e-6) {
      let ztRawL = max(dot(ztSunRaw, vec3<f32>(0.2126, 0.7152, 0.0722)), 1e-4);
      let ztOldL = dot(ztRimCol, vec3<f32>(0.2126, 0.7152, 0.0722));
      let ztWarmRim = ztSunRaw * (ztOldL * ${WARM_RIM_GAIN.toFixed(2)} / ztRawL);
      ztRimCol = mix(ztRimCol, ztWarmRim, smoothstep(0.5, 0.9, ztBack) * (1.0 - ztW));
    }
`
  : '';
