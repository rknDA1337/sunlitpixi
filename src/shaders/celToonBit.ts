import type { ShaderBit } from '@pixi/3d';
import { PERF15 } from '../look/perf15Flag';
import { PROBE_TOON_WGSL } from '../look/gi/probes/probeLook';
import { runePulseBit } from '../look/runePulse';
import { SLICE_RIM_DECL, SLICE_RIM_PER_LIGHT, SLICE_RIM_POST, SLICE_RIM_PRE } from '../look/pbr/sliceToonRim';
import { SLICE_FOL_BINDING, SLICE_FOL_MAT } from '../look/pbr/sliceFoliage';

/**
 * celToonBit (owner: look-dev) - painterly cel-shading model. ToonMaterial ONLY.
 *
 * It replaces ToonMaterial's built-in lighting result (the stock model adds raw white specular and
 * a white rim on top of unnormalised light, which washes everything out) with a clean painted look:
 *  - 3-band sun key (shadow / warm half-tone / lit) on N.L x shadow map x drifting cloud shadow,
 *    band edges anti-aliased from screen-space normal variance (no shimmer on small/distant meshes);
 *  - shadow side = albedo (saturation-boosted) x cool hemisphere fill, never grey;
 *  - crisp tinted rim (warm on the sun side, sky-cool on the shadow side), back-light boosted;
 *  - attenuated, soft-capped point/spot lights and specular (dungeon braziers / crystals);
 *  - subtle world-space brush-stroke variation of albedo and band edges, faded with distance;
 *  - soft cap of the lit result (knee 0.92, ceiling 1.12) so only emissive light blooms;
 *  - optional flat emissive (`zEmissive`) and the travelling rune pulse, added after the cap.
 *
 * Uniforms (material.data). A field left at 0 is neutral, so older materials still render.
 *  shadowTint (r,g,b,fill)    sky-side fill colour (linear) and its strength (0.62 meadow, 0.42 dungeon)
 *  zGround    (r,g,b,use)     ground-bounce fill colour (linear); w = 0 -> 0.55 x shadowTint
 *  zParams    (brush, bandSoft, shadowSat, specStrength)  0,0,0,0 = no brush, crisp, no boost, 0.35
 *  zEmissive  (r,g,b,strength) linear; strength >= 2.4 blooms (see art bible)
 *  zFar       (amount, start m, end m, dab size m)  far-field paint (wave 4 M2); amount 0 = off
 *  zBrushX    (stroke size x, extra gain, warm/cool hue, extra fade m)  near brush (wave 4 M2, brush phase 2 wave 5);
 *             0 = frozen brush; hue > 0 = meadow pair (ochre / sky green), hue < 0 = dungeon pair (amber / indigo)
 *  zGi        (strength, bounce gain, fill floor, vis contrast)  M2 probe grid (owner: lighting); x = 0 -> off
 *  cloudParams(offX, offZ, scale, strength)  drifting cloud shadows (offset written by the look clock)
 *  zCloud     (edge soft, light tint r, g, b)  cloud-shadow model (wave 5 G6): tint r = 0 -> the wave-1 model (the sun
 *             term darkened before the bands); tint r > 0 -> the bands stay, and the sun light under a cloud turns
 *             into a soft-edged, dimmer, cool light (sun x mix(1, tint, cover x strength))
 *  runePulse  (radius, width, intensity, enabled) / runeOrigin (x, y, z, 0 cyan | 1 gold)
 * Toon values used: bands (1 = 2 tones, >= 2 = 3 tones), specularSize (0 = no highlight),
 * rimIntensity (0..0.6), rimPower (unused, kept for API compatibility).
 * Light units: sun intensity 1.0 lights a face-on surface at exactly its albedo (no PI division).
 * AmbientLight is ignored by this bit (fill comes from the uniforms above).
 */
export const celToonBit: ShaderBit = {
  name: 'celToonStylize',
  // the travelling rune pulse colour (ztRunePulseCol), shared with bits that overwrite finalColor (src/look/runePulse.ts)
  requires: [runePulseBit],
  // M2 probe grid atlas (owner: lighting; probeLook.ts fills it through applyToonLook)
  textures: ['giProbe'],
  bindings: {
    material: {
      shadowTint: 'vec4<f32>',
      cloudParams: 'vec4<f32>',
      runePulse: 'vec4<f32>',
      runeOrigin: 'vec4<f32>',
      zGround: 'vec4<f32>',
      zParams: 'vec4<f32>',
      zEmissive: 'vec4<f32>',
      zFar: 'vec4<f32>',
      zBrushX: 'vec4<f32>',
      zGi: 'vec4<f32>',
      zCloud: 'vec4<f32>',
      ...SLICE_FOL_BINDING,
    },
  },
  gpu: {
    header: /* wgsl */ `
${PROBE_TOON_WGSL}
fn ztHash(p: vec2<f32>) -> f32 {
  var p3 = fract(vec3<f32>(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
fn ztNoise(p: vec2<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(ztHash(i), ztHash(i + vec2<f32>(1.0, 0.0)), u.x),
             mix(ztHash(i + vec2<f32>(0.0, 1.0)), ztHash(i + vec2<f32>(1.0, 1.0)), u.x), u.y);
}
// Soft drifting cumulus shadows on the ground plane: 1 = sun, (1 - strength) = under a cloud.
fn ztCloudShadow(wp: vec3<f32>, cp: vec4<f32>) -> f32 {
  if (cp.w <= 0.001) { return 1.0; }
  let q = (wp.xz + cp.xy) * cp.z;
  let n = ztNoise(q) * 0.62 + ztNoise(q * 2.13 + vec2<f32>(5.2, 1.3)) * 0.38;
  return 1.0 - cp.w * smoothstep(0.5, 0.68, n);
}
// Cloud light (wave 5 G6): the same noise field, softer edges (zc.x widens the ramp), and under a cloud the sun light is
// tinted toward zc.yzw (a dimmer, cool lavender-blue: sunlit grass in cool shade, not a hole). The bands do not see it.
fn ztCloudLight(wp: vec3<f32>, cp: vec4<f32>, zc: vec4<f32>) -> vec3<f32> {
  if (cp.w <= 0.001) { return vec3<f32>(1.0); }
  let q = (wp.xz + cp.xy) * cp.z;
  let n = ztNoise(q) * 0.62 + ztNoise(q * 2.13 + vec2<f32>(5.2, 1.3)) * 0.38;
  let cover = smoothstep(0.5 - zc.x, 0.68 + zc.x, n) * cp.w;
  return mix(vec3<f32>(1.0), zc.yzw, cover);
}
`,
    fragment: {
      // Runs in uniform control flow before the light loop: derivatives are legal here.
      material: /* wgsl */ `
  let ztWorld = input.vPosition;
  let ztDist = length(camera.uCameraPosition.xyz - ztWorld);
  let ztNVar = length(fwidth(normal));
  let ztAA = clamp(ztNVar * 0.75 + material.zParams.y, 0.02, 0.42);
  // Detail (brush, rim) fades with distance and with screen-space normal variance (tiny/far meshes).
  let ztDetail = (1.0 - smoothstep(16.0, 52.0, ztDist)) * (1.0 - smoothstep(0.1, 0.45, ztNVar));
  let ztAN = abs(normal);
  var ztP = ztWorld.xz;
  ztP = select(ztP, ztWorld.zy, ztAN.x > ztAN.y && ztAN.x > ztAN.z);
  ztP = select(ztP, ztWorld.xy, ztAN.z > ztAN.y && ztAN.z >= ztAN.x);
  // zBrushX (near-brush A/B): bigger strokes (x), more albedo gain (y), warm / cool stroke hue (z), a later fade (w)
  let ztBX = material.zBrushX;
  let ztBDetail = select(ztDetail,
    (1.0 - smoothstep(16.0 + ztBX.w * 0.5, 52.0 + ztBX.w, ztDist)) * (1.0 - smoothstep(0.1, 0.45, ztNVar)), ztBX.w > 0.0);
  var ztBrush = 0.0;
  ${
    PERF15.shaderOpt
      ? `if (material.zParams.x > 0.001 && ztBDetail > 0.001) {
    let ztPB = ztP / select(1.0, ztBX.x, ztBX.x > 0.0);
    let ztStrokeUV = vec2<f32>(ztPB.x * 1.1 + ztPB.y * 0.45, ztPB.y * 3.4 - ztPB.x * 0.7);
    let ztStroke = ztNoise(ztStrokeUV) * 0.6 + ztNoise(ztPB * 2.7 + vec2<f32>(3.7, 9.1)) * 0.4;
    ztBrush = (ztStroke - 0.5) * material.zParams.x * ztBDetail;
    let ztBA = ztBrush * (1.0 + ztBX.y);
    albedo = max(albedo * (1.0 + ztBA * 0.32), vec3<f32>(0.0));
    if (ztBX.z != 0.0) {
      let ztBh = clamp(ztBA * abs(ztBX.z) * 2.0, -1.0, 1.0);
      let ztWarmS = select(vec3<f32>(1.12, 1.0, 0.8), vec3<f32>(1.08, 1.02, 0.88), ztBX.z > 0.0);
      let ztCoolS = select(vec3<f32>(0.9, 0.93, 1.14), vec3<f32>(0.9, 0.98, 1.1), ztBX.z > 0.0);
      albedo = albedo * mix(vec3<f32>(1.0), select(ztCoolS, ztWarmS, ztBh > 0.0), abs(ztBh));
    }
  }`
      : `let ztPB = ztP / select(1.0, ztBX.x, ztBX.x > 0.0);
  let ztStrokeUV = vec2<f32>(ztPB.x * 1.1 + ztPB.y * 0.45, ztPB.y * 3.4 - ztPB.x * 0.7);
  let ztStroke = ztNoise(ztStrokeUV) * 0.6 + ztNoise(ztPB * 2.7 + vec2<f32>(3.7, 9.1)) * 0.4;
  ztBrush = (ztStroke - 0.5) * material.zParams.x * ztBDetail;
  let ztBA = ztBrush * (1.0 + ztBX.y);
  albedo = max(albedo * (1.0 + ztBA * 0.32), vec3<f32>(0.0));
  if (ztBX.z != 0.0) {
    // lit strokes lean warm, dark strokes lean cool: a painter's two-temperature stroke. Meadow (hue > 0): sunlit ochre /
    // sky green-blue. Dungeon (hue < 0, brush phase 2): brazier amber / crystal indigo.
    let ztBh = clamp(ztBA * abs(ztBX.z) * 2.0, -1.0, 1.0);
    let ztWarmS = select(vec3<f32>(1.12, 1.0, 0.8), vec3<f32>(1.08, 1.02, 0.88), ztBX.z > 0.0);
    let ztCoolS = select(vec3<f32>(0.9, 0.93, 1.14), vec3<f32>(0.9, 0.98, 1.1), ztBX.z > 0.0);
    albedo = albedo * mix(vec3<f32>(1.0), select(ztCoolS, ztWarmS, ztBh > 0.0), abs(ztBh));
  }`
  }
  // Far-field paint (wave 4 M2): where the brush has faded (start -> end m), large world-space dabs take over: value
  // patches and warm (sunlit ochre) / cool (sky-green) tints, low frequency only (a dab is >= ~25 px wide at 1440p even
  // at 250 m, so nothing shimmers). Two value-noise taps, skipped for near pixels.
  let ztFarK = material.zFar.x * smoothstep(material.zFar.y, material.zFar.z, ztDist);
  if (ztFarK > 0.001) {
    let ztFq = ztP / max(material.zFar.w, 1.0);
    // soft-edged dabs (a painted patch, not a smooth gradient): the noise is pushed toward its ends
    let ztFv = smoothstep(0.3, 0.7, ztNoise(ztFq + vec2<f32>(17.3, 4.1))) - 0.5;
    let ztFh = smoothstep(0.28, 0.72, ztNoise(ztFq * 0.62 + vec2<f32>(-3.7, 11.9))) - 0.5;
    let ztFtint = mix(vec3<f32>(1.0), select(vec3<f32>(0.86, 0.97, 1.12), vec3<f32>(1.14, 1.05, 0.8), ztFh > 0.0), abs(ztFh) * 2.0);
    albedo = albedo * mix(vec3<f32>(1.0), ztFtint * (1.0 + ztFv * 0.5), ztFarK);
  }
${SLICE_FOL_MAT}`,
      lobePreLighting: /* wgsl */ `
  var ztSunKey = vec3<f32>(0.0);
  var ztSunW = 0.0;
  var ztSunDir = vec3<f32>(0.0);
  var ztPoint = vec3<f32>(0.0);
  var ztSpec = vec3<f32>(0.0);
  var ztTerm = 0.0;
${SLICE_RIM_PRE}`,
      lobePerLight: /* wgsl */ `
    {
      let ztH = normalize(viewDir + lightDir);
      let ztNdH = max(dot(normal, ztH), 0.0);
      let ztSpecOn = step(0.001, specularSize);
      let ztSpecK = smoothstep(1.0 - specularSize - 0.015 - ztAA * 0.1, 1.0 - specularSize + 0.015, ztNdH) * ztSpecOn;
      let ztSpecStr = select(0.35, material.zParams.w, material.zParams.w > 0.0);
      if (light.kind == LIGHT_DIRECTIONAL) {
        // Cloud shadows: zCloud.y = 0 -> the wave-1 model (darken the sun term before the bands); > 0 -> the wave-5
        // model (bands untouched, the sun light under a cloud dimmer and cool, soft edges)
        var ztCloudOld = 1.0;
        var ztCl = vec3<f32>(1.0);
        if (material.zCloud.y > 0.0) {
          ztCl = ztCloudLight(input.vPosition, material.cloudParams, material.zCloud);
        } else {
          ztCloudOld = ztCloudShadow(input.vPosition, material.cloudParams);
        }
        let ztLit = nDotL * shadow * ztCloudOld;
        let ztT1 = 0.075 + ztBrush * 0.45;
        let ztT2 = 0.4 + ztBrush * 0.8;
        let ztB1 = smoothstep(ztT1 - ztAA, ztT1 + ztAA, ztLit);
        let ztB2 = smoothstep(ztT2 - ztAA, ztT2 + ztAA, ztLit);
        let ztK = select(ztB1, 0.58 * ztB1 + 0.42 * ztB2, bands > 1.5);
        ztSunKey += light.color * ztK * ztCl;
        ztSunW += ztK;
        ztSunDir += lightDir * max(light.color.r, max(light.color.g, light.color.b));
${SLICE_RIM_PER_LIGHT}        ztTerm += ztB1 * (1.0 - ztB2);
        ztSpec += light.color * ztSpecK * ztB2 * ztSpecStr * ztCl;
      } else {
        // Smooth (non-banded) pools for point/spot lights: a toon band here draws a hard ring on floors.
        let ztL = attenuation * shadow;
        let ztWrap = sqrt(clamp(nDotL, 0.0, 1.0));
        ztPoint += light.color * ztL * ztWrap;
        ztSpec += light.color * ztL * ztSpecK * ztSpecStr * 0.5;
      }
    }
`,
      lobePostLighting: /* wgsl */ `
  {
    let ztUp = clamp(normal.y * 0.5 + 0.5, 0.0, 1.0);
    // shadowTint.w == 0 (never filled) falls back to the meadow fill so stock materials never go black.
    let ztHasFill = material.shadowTint.w > 0.0;
    let ztSkyFill = select(vec3<f32>(0.28, 0.354, 0.797), material.shadowTint.rgb, ztHasFill);
    let ztFillStr = select(0.62, material.shadowTint.w, ztHasFill);
    let ztGround = select(ztSkyFill * 0.55, material.zGround.rgb, material.zGround.w > 0.0);
    // M2 probe grid (lighting): rgb = baked bounce light for this normal, w = fill scale (sky visibility / openness)
    let ztGi = giProbeToon(input.vPosition.xyz, normal, material.zGi);
    let ztFill = mix(ztGround, ztSkyFill, ztUp) * ztFillStr * ztGi.w;
    let ztLuma = dot(albedo, vec3<f32>(0.2126, 0.7152, 0.0722));
    let ztShadowAlb = max(mix(vec3<f32>(ztLuma), albedo, 1.0 + material.zParams.z), vec3<f32>(0.0));
    let ztW = clamp(ztSunW, 0.0, 1.0);
    var ztCol = ztShadowAlb * ztFill * (1.0 - ztW) + albedo * ztSunKey;
    ztCol += ztShadowAlb * ztGi.rgb * (1.0 - 0.5 * ztW);
    // Warm, slightly saturated half-tone at the terminator (painted look, not a grey ramp).
    ztCol += (ztShadowAlb - albedo * 0.5) * ztSunKey * ztTerm * 0.18;
    // Point / spot light pools: hue-preserving soft compression so close lights never clip.
    let ztPMax = max(ztPoint.r, max(ztPoint.g, ztPoint.b));
    ztCol += albedo * ztPoint / (1.0 + ztPMax * 0.45);
    // Crisp tinted rim: warm sun colour on lit side, cool fill on the shadow side; back-light boost.
    let ztNdV = max(dot(normal, viewDir), 0.0);
    let ztRimEdge = smoothstep(0.6 - ztAA * 0.5, 0.68 + ztAA * 0.5, 1.0 - ztNdV);
    let ztSunLen = length(ztSunDir);
    let ztSunN = select(vec3<f32>(0.0, 1.0, 0.0), ztSunDir / max(ztSunLen, 0.0001), ztSunLen > 0.0001);
    let ztBack = select(0.55, 0.3 + 0.7 * clamp(dot(-viewDir, ztSunN) * 0.5 + 0.5, 0.0, 1.0), ztSunLen > 0.0001);
    let ztSunCol = ztSunKey / max(ztSunW, 0.0001);
    ${SLICE_RIM_DECL} ztRimCol = mix(ztFill * 1.6 + vec3<f32>(0.04), ztSunCol, ztW);
${SLICE_RIM_POST}    let ztRimFade = mix(0.35, 1.0, ztDetail);
    ztCol += mix(albedo, vec3<f32>(1.0), 0.45) * ztRimCol * ztRimEdge * rimIntensity * ztBack * ztRimFade;
    ztCol += ztSpec;
    // Soft cap (hue preserving): lit, non-emissive output stays under the bloom knee.
    let ztPeak = max(ztCol.r, max(ztCol.g, ztCol.b));
    let ztX = max(ztPeak - 0.92, 0.0) / 0.2;
    let ztMapped = select(ztPeak, 0.92 + 0.2 * ztX / (1.0 + ztX), ztPeak > 0.92);
    finalColor = ztCol * (ztMapped / max(ztPeak, 0.00001));
    finalColor += material.zEmissive.rgb * material.zEmissive.w;

    // Travelling rune energy wave (dungeon threshold & chest sanctum): a crisp ring that blooms on
    // the floor runes (albedo-modulated) and only grazes walls, so it never floods the room.
    // Wave 6 (item 9): the arrival wave (runeOrigin.w 0) has a gold crest, an amethyst afterglow behind it (magicAmethyst,
    // under the bloom threshold) and a thin aqua lead line just ahead of it (magicAqua: accent only). The finale disc
    // (runeOrigin.w 1) stays gold. The colour is ztRunePulseCol (src/look/runePulse.ts, one copy for every bit).
    if (material.runePulse.w > 0.5) {
      let ztFloorK = mix(0.3, 1.0, smoothstep(0.5, 0.9, normal.y));
      let ztRuneK = 0.55 + 0.45 * clamp(ztLuma * 8.0, 0.0, 1.0);
      finalColor += ztRunePulseCol(input.vPosition.xyz, material.runePulse, material.runeOrigin) * ztFloorK * ztRuneK;
    }
  }
`,
    },
  },
};

/**
 * Material-only variant for `makeVestibuleToon` materials where `vestibuleLightBit` replaces
 * all lighting and probe fetches in `lobePostLighting`, avoiding wasted sun-loop + duplicate giProbeToon ALU.
 */
export const celToonVestibuleBit: ShaderBit = {
  name: 'celToonVestibule',
  requires: celToonBit.requires,
  textures: celToonBit.textures,
  bindings: celToonBit.bindings,
  gpu: {
    header: celToonBit.gpu?.header,
    fragment: {
      material: celToonBit.gpu?.fragment?.material,
    },
  },
};
