import type { ShaderBit } from '@pixi/3d';
import { SKY_BACKGROUND_WGSL, SKY_BINDINGS, SKY_NOISE_WGSL } from '../../../look/skyDome';
import { SLICE } from '../../../look/pbr/sliceFlag';

/**
 * (light-9, wave 9 item 1) Slice only (`sliceCloudN=0` / flag off: not compiled). The sea is unlit, so its `normal` only feeds the scene normal output, which the slice SSAO and
 * the GI AO read. The vertex normal there is the smooth sphere / dome normal, but the depth they test against is the
 * flat triangle: SSAO's hemisphere dipped under each facet and drew the mesh (diamonds) plus its noise grid on every
 * near billow (classic t 8.0-9.5, firefly t 13.6-17). The face normal of the drawn triangle matches the depth exactly.
 */
/**
 * (light-9, wave 9 item 1: breaks up spherical near cloud billows into painterly cumulus puffs). Slice + summer only (`sliceCloudSoft=0` / autumn / flag off: not compiled; autumn keeps b15).
 * of the heap terminator (2-octave value noise on the billow surface, near heaps only), wider tone ramps, and the heap
 * shade lifted toward airy periwinkle #C4D6F4. Dev tuning by URL (no save): cloudSoftAmp, cloudSoftW, cloudSoftLift,
 * cloudSoftF (noise frequency per m).
 */
const CS_Q: URLSearchParams | null = typeof location === 'undefined' ? null : new URLSearchParams(location.search);
const csNum = (k: string, d: number): string => {
  const v = Number(CS_Q?.get(k) ?? NaN);
  return (Number.isFinite(v) ? v : d).toFixed(4);
};
const CS_SOFT = SLICE.on && SLICE.cloudSoft && SLICE.season === 'summer';
const CS_SOFT_W = Number(csNum('cloudSoftW', 1.6));
const CS_RAMP = CS_SOFT
  ? [0.43 - 0.05 * CS_SOFT_W, 0.43 + 0.05 * CS_SOFT_W, 0.63 - 0.05 * CS_SOFT_W, 0.63 + 0.05 * CS_SOFT_W].map((v) => v.toFixed(4))
  : ['0.38', '0.48', '0.58', '0.68'];
const CS_SOFT_TONE = CS_SOFT
  ? /* wgsl */ `
  // (light-9) painted cumulus: a cauliflower breakup of the heap terminator (near heaps only)
  if (!csIsFloor && csNear > 0.001) {
    let csCq = csP * ${csNum('cloudSoftF', 1.4)};
    let csCn = skNoise(csCq.xz + vec2<f32>(csCq.y * 0.71, -csCq.y * 0.53)) * 0.62
      + skNoise(csCq.zx * 2.17 + vec2<f32>(csCq.y * 1.3, 4.1)) * 0.38;
    csTone = clamp(csTone + (csCn - 0.5) * ${csNum('cloudSoftAmp', 0.16)} * csNear, 0.0, 1.0);
  }
`
  : '';
const CS_SOFT_SHADE = CS_SOFT
  ? /* wgsl */ `  if (!csIsFloor) { csShade = mix(csShade, vec3<f32>(0.552, 0.672, 0.904), ${csNum('cloudSoftLift', 0.22)}); }
`
  : '';

const CS_FACE_N = SLICE.on && SLICE.cloudN
  ? /* wgsl */ `
  // (light-9) normal output = the drawn triangle's face normal, facing the camera (derivatives: uniform control flow)
  let csFN = normalize(cross(dpdx(csP), dpdy(csP)));
  normal = select(-csFN, csFN, dot(csFN, csV) >= 0.0);
`
  : '';

/**
 * Billowing sea of clouds (owner: look-dev). Unlit (FlatMaterial, fog off), one merged mesh, one draw:
 *  - heaps: sphere billows (cumulus heaps and a few towering cumulus) shaded with the sky dome's cloud
 *    recipe, so the sea and the sky cumulus speak one language: analytic sphere normals, a stylised
 *    top-biased sun with a little viewer fill, the painted cloudDeep -> cloudShade -> half -> cloudLit ramp
 *    at the dome's thresholds, a sun-side silver lining (strongest looking toward the sun), baked crease
 *    occlusion and lavender feet that sink into the floor;
 *  - floor: a rolling carpet of flattened bubble domes (two scales, drifting with the cloud wind) with
 *    the heaps' cast shadows and contact pools baked per vertex;
 *  - aerial perspective: everything fades with distance (and at the sea's rim) into `skBackground()`, the
 *    dome's own colour for that view ray, so the far sea melts into the horizon haze with no seam.
 *
 * Vertex data:  aColor  = (height in heap 0..1, crease occlusion 0..1, tone jitter, kind: heap < 0.5 | 1 floor;
 *                          a heap carries its billow's vertical squash as (1 - sy) * 0.45)
 *               aColor1 = heap: billow (cx, cy, cz, r) / floor: (cast shadow 0..1, contact 0..1, 0, 0)
 * Uniforms: the sky set (SKY_BINDINGS, skySun.w = look-clock time) and
 *   seaParams (floor y, haze distance scale m, haze max 0..1, billow breathing amount)
 *   seaEdge   (rim centre x, rim centre z, rim fade start m, rim fade end m)
 *   seaWind   (carpet drift x m/s, drift z m/s, 0, 0)
 *   seaDawn   (dawn tops amount 0..1, fade start m, fade end m, 0); seaDawnLit / seaDawnShade (r, g, b, key tone):
 *             the shade factor up to tone seaDawnLit.w, the lit factor from tone seaDawnShade.w
 */
export const cloudSeaBit: ShaderBit = {
  name: 'sunlitCloudSea',
  attributes: { aColor: 'float32x4', aColor1: 'float32x4' },
  interStage: { vCloud: 'vec4<f32>', vBillow: 'vec4<f32>' },
  bindings: {
    material: {
      ...SKY_BINDINGS,
      seaParams: 'vec4<f32>',
      seaEdge: 'vec4<f32>',
      seaWind: 'vec4<f32>',
      seaInk: 'vec4<f32>',
      seaDawn: 'vec4<f32>',
      seaDawnLit: 'vec4<f32>',
      seaDawnShade: 'vec4<f32>',
    },
  },
  gpu: {
    header:
      SKY_NOISE_WGSL +
      SKY_BACKGROUND_WGSL +
      /* wgsl */ `
// Carpet of flattened bubble domes on a jittered grid (p in cell units). Neighbouring domes blend by a soft
// maximum (narrow band), so they meet in soft folds: a hard "highest wins" crease reads as a long straight
// polygon edge when the carpet is seen from close above. Uncovered gaps are the troughs.
// Returns (normal, height 0..1).
fn csBubbles(p: vec2<f32>, seed: f32, t: f32) -> vec4<f32> {
  let i0 = floor(p);
  var best = -1.0;
  var nSum = vec3<f32>(0.0);
  var wSum = 0.0;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let c = i0 + vec2<f32>(f32(dx), f32(dy));
      let h1 = skHash(c + vec2<f32>(seed, seed * 0.37));
      let h2 = skHash(c.yx + vec2<f32>(seed * 1.7, 5.3));
      let ctr = c + vec2<f32>(0.5) + (vec2<f32>(h1, h2) - 0.5) * 0.66;
      let r = mix(0.6, 0.98, fract(h1 * 7.13 + h2 * 3.71)) * (1.0 + 0.05 * sin(t * (0.2 + 0.25 * h2) + h1 * 6.2831853));
      let d = p - ctr;
      let s2 = r * r - dot(d, d);
      if (s2 > 0.0) {
        let s = sqrt(s2);
        let z = s * 1.05 + r * 0.4;
        best = max(best, z);
        // soft max weight; a dome's own rim fades out so its edge leaves no step either
        let w = exp(z * 9.0) * smoothstep(0.0, 0.18, s);
        nSum += normalize(vec3<f32>(d.x, s / 1.05, d.y)) * w;
        wSum += w;
      }
    }
  }
  var n = vec3<f32>(0.0, 1.0, 0.0);
  if (wSum > 0.000001) {
    n = normalize(mix(n, nSum / wSum, clamp(wSum * 4.0, 0.0, 1.0)));
  }
  return vec4<f32>(n, clamp(best / 1.45, 0.0, 1.0));
}
`,
    vertex: {
      beforeTransform: /* wgsl */ `{
  // Billows breathe slowly about their own centre (look clock), each with its own phase.
  let csB0 = input.aColor1;
  if (input.aColor.w < 0.5) {
    let csPh = fract(sin(dot(csB0.xyz, vec3<f32>(0.1298, 0.7823, 0.3771))) * 43758.5453);
    let csS = 1.0 + material.seaParams.w * sin(material.skySun.w * (0.1 + 0.12 * csPh) + csPh * 6.2831853);
    position = vec4<f32>(csB0.xyz + (position.xyz - csB0.xyz) * csS, position.w);
  }
}`,
      end: /* wgsl */ `
  output.vCloud = input.aColor;
  output.vBillow = input.aColor1;
`,
    },
    fragment: {
      material: /* wgsl */ `{
  let csK = input.vCloud;
  let csB = input.vBillow;
  let csP = input.vPosition;
  let csToEye = camera.uCameraPosition.xyz - csP;
  let csDist = length(csToEye);
  let csV = csToEye / max(csDist, 0.0001);
  let csDir = -csV;
  let csSun = normalize(material.skySun.xyz);
  let csT = material.skySun.w;
  let csFloorY = material.seaParams.x;
  // pixel footprint in metres (derivatives stay in uniform control flow)
  let csFw = max(length(fwidth(csP.xz)), 0.0001);
${CS_FACE_N}  let csIsFloor = csK.w > 0.5;
  // steep downward view (wave 3): from high above, every per-billow term (lumps, crease, silver lining, foot pool)
  // outlined each rim billow, so the terrace rims read as scales; the heap mass takes over as the view steepens.
  // The F2 cliff and trailer views look at the near sea from low angles (csV.y < ~0.3) and keep their look.
  let csTop = smoothstep(0.22, 0.62, csV.y);

  // Stylised cloud light (the dome's recipe): top-biased sun plus a little fill toward the viewer, so
  // faces turned from the sun never go muddy; the sun's azimuth still decides which flank is lit.
  // (heaps are real 3D shapes, so they take a little less top bias and viewer fill than the sky cards)
  let csLs = normalize(vec3<f32>(csSun.x * 0.9, max(csSun.y, 0.3) + 0.16, csSun.z * 0.9) + csV * 0.14);
  let csBack = clamp(dot(csSun, csDir), 0.0, 1.0);

  var csN = vec3<f32>(0.0, 1.0, 0.0);
  var csNB = vec3<f32>(0.0, 1.0, 0.0);
  var csL = csLs;
  var csRel = 0.0;
  var csOcc = 1.0;
  var csJit = 0.0;
  var csRimK = 1.0;
  if (csIsFloor) {
    let csFadeB = 1.0 - smoothstep(0.05, 0.25, csFw / 12.0);
    let csFadeS = 1.0 - smoothstep(0.05, 0.25, csFw / 4.2);
    let csDrift = material.seaWind.xy * csT;
    var csBig = vec4<f32>(0.0, 1.0, 0.0, 0.6);
    if (csFadeB > 0.001) {
      csBig = csBubbles((csP.xz + csDrift) / 12.0, 3.0, csT);
    }
    var csSmall = vec4<f32>(0.0, 1.0, 0.0, 0.0);
    if (csFadeS > 0.001) {
      csSmall = csBubbles((csP.xz + csDrift * 1.3) / 4.2, 17.0, csT);
    }
    csN = normalize(mix(vec3<f32>(0.0, 1.0, 0.0), csBig.xyz, csFadeB) + vec3<f32>(csSmall.x, 0.0, csSmall.z) * 0.55 * csFadeS);
    csRel = mix(0.6, csBig.w * 0.75 + csSmall.w * 0.25 * csFadeS + 0.25 * (1.0 - csFadeS), csFadeB);
    csOcc = mix(0.45, 1.0, smoothstep(0.0, 0.6, csRel));
    csRimK = 0.0;
    // the carpet takes a raking sun (low elevation) so each bubble has a lit and a shaded flank even where
    // the camera looks toward the sun (top-down light left the near carpet a flat lit sheet)
    csL = normalize(vec3<f32>(csSun.x, csSun.y * 0.4 + 0.05, csSun.z) + csV * 0.06);
  } else {
    // lighting follows the heap mass (vertex normal = dome shell normal); the billow adds its lumps
    // billow normal; flattened billows (terraces) are ellipsoids squashed by sy
    let csSq = max(1.0 - csK.w / 0.45, 0.05);
    csNB = normalize((csP - csB.xyz) * vec3<f32>(1.0, 1.0 / (csSq * csSq), 1.0));
    csN = normalize(mix(normalize(input.vNormal), csNB, mix(0.42, 0.16, csTop)));
    csRel = csK.x;
    csOcc = mix(0.6, 1.0, smoothstep(0.0, 0.55, csRel)) * (1.0 - 0.32 * csK.y * (1.0 - 0.65 * csTop));
    csJit = csK.z;
    csRimK = 1.0 - 0.75 * csTop;
  }

  // Painted value ramp (dome thresholds): cool lavender belly -> blue-violet shade -> warm half -> cream light.
  let csNear = 1.0 - smoothstep(35.0, 150.0, csDist);
  var csStroke = 0.0;
  if (csNear > 0.001) {
    csStroke = (skNoise(vec2<f32>(csP.x * 0.32 + csP.y * 0.21, csP.z * 0.32 - csP.y * 0.55)) - 0.5) * csNear;
  }
  let csLam = dot(csN, csL) * 0.5 + 0.5;
  var csTone = clamp(mix(0.55, csLam * csOcc, mix(0.78, 1.12, csNear)) + csStroke * 0.08 + csJit, 0.0, 1.0);
${CS_SOFT_TONE}  if (csIsFloor) {
    // cast shadow of the heaps: the carpet drops out of the sun bands. The baked value is piecewise linear on
    // the floor grid, so the crisp ramp would draw its edge along straight triangle edges: inside the
    // penumbra the edge is bent by the bubble relief (crowns stay lit longer) and a little noise.
    let csS0 = csB.x;
    let csShN = skNoise(csP.xz * 0.21 + vec2<f32>(7.1, 3.3)) - 0.5;
    let csSh = smoothstep(0.15, 0.85, csS0 + 4.0 * csS0 * (1.0 - csS0) * ((0.5 - csRel) * 0.5 + csShN * 0.35));
    csTone *= 1.0 - 0.6 * csSh;
  }
  let csUnder = mix(material.cloudDeep.rgb, material.cloudShade.rgb, smoothstep(0.0, 0.35, csRel));
  // depth: shadows cool toward the horizon, the lit side warms up close to the cliff
  ${CS_SOFT ? 'var' : 'let'} csShade = mix(csUnder, material.skyZenith.rgb, 0.1 + 0.12 * (1.0 - csNear));
${CS_SOFT_SHADE}  let csHalf = mix(material.cloudShade.rgb, material.cloudLit.rgb, 0.58) + vec3<f32>(0.03, 0.015, -0.02);
  var csCol = mix(csShade, csHalf, smoothstep(${CS_RAMP[0]}, ${CS_RAMP[1]}, csTone));
  csCol = mix(csCol, material.cloudLit.rgb, smoothstep(${CS_RAMP[2]}, ${CS_RAMP[3]}, csTone));
  csCol = mix(csCol, csCol * vec3<f32>(1.05, 1.0, 0.9), csNear * smoothstep(0.45, 0.7, csTone));

  // Silver lining on the sun-side contour of each billow, strongest when looking toward the sun.
  let csNdV = max(dot(csNB, csV), 0.0);
  let csNp = csNB - csV * dot(csNB, csV);
  let csNM = normalize(input.vNormal);
  if (csRimK > 0.001) {
    let csSp = csSun - csV * dot(csSun, csV);
    let csSpN = normalize(csSp + vec3<f32>(0.0, 0.0001, 0.0));
    let csRimDir = max(dot(normalize(csNp + vec3<f32>(0.0, 0.0001, 0.0)), csSpN), 0.0);
    csCol += material.skySunColor.rgb * pow(max(1.0 - csNdV, 0.0), 2.5) * csRimDir * csRimK * (0.1 + 0.5 * csBack);
    // and a broader rim on the sun-side contour of each whole heap (mass normal), on its upper part
    let csRimRel = smoothstep(0.3, 0.8, csRel);
    if (csRimRel > 0.001) {
      let csNpm = csNM - csV * dot(csNM, csV);
      let csRimM = max(dot(normalize(csNpm + vec3<f32>(0.0, 0.0001, 0.0)), csSpN), 0.0);
      csCol += material.skySunColor.rgb * pow(max(1.0 - dot(csNM, csV), 0.0), 3.0) * csRimM * csRimK * (0.12 + 0.55 * csBack) * csRimRel;
    }
  }

  // Lavender pools where heaps meet the carpet (floor: baked contact; heaps: their feet), so the
  // intersection reads as one soft crease instead of a cut.
  let csFoot = mix(mix(material.cloudDeep.rgb, material.cloudShade.rgb, 0.45), material.skyZenith.rgb, 0.08);
  if (csIsFloor) {
    // the carpet relief rises out of the pool (wave 2 M4): bubble crowns keep part of their lit ramp, the troughs
    // take the lavender, so the floor between the near terraces reads as rolling relief, not a flat lilac sheet
    csCol = mix(csCol, csFoot, csB.y * 0.82 * (1.0 - 0.55 * smoothstep(0.45, 0.85, csRel)));
  } else {
    // only the steep flanks sink into the pool: the low, upward-facing cap of a mostly buried billow keeps its
    // ramp colour (otherwise, seen from above, it reads as a flat lavender plate with a hard rim)
    let csFootK = (1.0 - smoothstep(csFloorY - 0.3, csFloorY + 3.0, csP.y)) * (1.0 - 0.8 * smoothstep(0.35, 0.85, csNB.y));
    csCol = mix(csCol, csFoot, csFootK * 0.82 * (1.0 - 0.55 * csTop));
  }

  // Dawn cloud tops (wave 5 G6): in the trailer opening the dawn grade warms bright near pixels (filter nearT), and
  // the near heaps went flat apricot. The near sea answers in its own colour: lit tops lean rose-peach, shaded sides
  // keep the lavender, so the heaps keep their form. Only the sea changes (the waterfall, rainbow and island do not).
  // seaDawn.x = the opening grade amount (0 in every other shot: identity), faded out over the filter's near/far split.
  if (material.seaDawn.x > 0.0) {
    let csDwK = material.seaDawn.x * (1.0 - smoothstep(material.seaDawn.y, material.seaDawn.z, csDist));
    let csDwT = mix(material.seaDawnShade.rgb, material.seaDawnLit.rgb, smoothstep(material.seaDawnLit.w, material.seaDawnShade.w, csTone));
    csCol *= mix(vec3<f32>(1.0), csDwT, csDwK);
  }

  // Aerial perspective into the dome's own colour for this ray (exactly what the dome draws behind),
  // thinner on tall crowns, complete at the sea's rim.
  // (the dome switches from sky to cloud floor exactly at the horizon; blend over ~3 deg so far towers
  //  crossing the horizon get no seam)
  var csHaze = (1.0 - exp(-max(csDist - 30.0, 0.0) / max(material.seaParams.y, 1.0))) * material.seaParams.z;
  csHaze *= mix(1.0, 0.7, smoothstep(csFloorY + 4.0, csFloorY + 40.0, csP.y));
  let csRim = smoothstep(material.seaEdge.z, material.seaEdge.w, distance(csP.xz, material.seaEdge.xy));
  csHaze = clamp(max(csHaze, csRim), 0.0, 1.0);
  if (csHaze > 0.001) {
    let csBgSky = skBackground(normalize(vec3<f32>(csDir.x, abs(csDir.y), csDir.z)), csSun, csT);
    let csBelow = smoothstep(0.0, -0.05, csDir.y);
    var csBg = csBgSky;
    if (csBelow > 0.001) {
      csBg = mix(csBgSky, skBackground(csDir, csSun, csT), csBelow);
    }
    albedo = mix(csCol, csBg, csHaze);
  } else {
    albedo = csCol;
  }

  // Ink picture (wave 3): the near heaps draw a few pen strokes on their upper contours, only where a billow's limb
  // is also the heap's outer edge (heap-mass limb), so the strokes follow the cloud's outline instead of ringing every
  // billow (that drew scales from above). About 2 px (derivative width, capped at billow seams), a share of the
  // billows, broken by noise, near field only. The filter keeps only near-black pixels as ink (spotted blacks:
  // display luma < 0.09 after its pow(1/2.2) encode, i.e. linear < ~0.005), so the stroke is pure black and its mask
  // is sharpened to all-or-nothing (a soft product of the gates stayed grey and vanished). The colour picture is
  // untouched (inkMaskAt = 0 there; the guard skips the work).
  // (fwidth stays in uniform control flow; the rest only runs where an ink picture can show)
  let csLimbW = min(fwidth(csNdV), 0.12) + 0.01;
  if (material.inkMask.x > 0.0 || material.inkMask.y < 1.19) {
    let csUpS = normalize(vec3<f32>(0.0, 1.0, 0.0) - csV * csV.y + vec3<f32>(0.0, 0.0001, 0.0));
    let csUpK = smoothstep(-0.3, 0.15, dot(normalize(csNp + vec3<f32>(0.0, 0.0001, 0.0)), csUpS));
    let csMassLimb = 1.0 - smoothstep(0.3, 0.6, dot(csNM, csV));
    let csPick = step(fract(sin(dot(floor(csB.xyz * 4.0), vec3<f32>(12.9898, 78.233, 37.719))) * 43758.5453), material.seaInk.w);
    let csBreak = smoothstep(0.3, 0.5, skNoise(csP.xz * 0.35 + vec2<f32>(csP.y * 0.2, 1.7)));
    let csInkRaw = (1.0 - smoothstep(csLimbW * 2.0, csLimbW * 2.8, csNdV)) * csUpK * csMassLimb * csPick * csBreak
      * (1.0 - smoothstep(material.seaInk.y, material.seaInk.z, csDist)) * (1.0 - clamp(csHaze, 0.0, 1.0))
      * select(1.0, 0.0, csIsFloor) * material.seaInk.x;
    let csInkStroke = smoothstep(0.25, 0.5, csInkRaw);
    albedo = mix(albedo, vec3<f32>(0.0), csInkStroke * inkMaskAt(csP));
  }
}`,
    },
  },
};
