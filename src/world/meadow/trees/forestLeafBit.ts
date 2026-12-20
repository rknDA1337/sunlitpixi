import type { ShaderBit } from '@pixi/3d';
import { NAT_DOME_BINDING, NAT_DOME_VERT } from '../../../look/pbr/natCanopy';
import { MF_BINDINGS, meadowFieldSampleBit } from '../../../fx/gpuSim/meadowFieldWgsl';

/**
 * Forest leaf bit (owner: nature). One material for EVERY tree canopy: the leaf cards of all trees (one merged
 * world-space geometry) and the opaque canopy cores (another merged geometry). Runs BEFORE celToonBit (makeToon
 * extraBits). Why merged: a BatchedMesh3D slot with its own geometry costs one draw per pass, so per-tree slots
 * cost ~60 draws; two merged meshes cost 3 (cards opaque, cores opaque + shadow).
 *
 * Geometry contract (forestCanopy.ts), world space, per-tree yaw/lean/scale/tint already baked in:
 *  - a leaf card is 4 vertices AT THE CARD CENTRE with its atlas cell's corner uvs; this bit expands them into a
 *    camera-facing quad (corner sign from the uv inside the cell, size and roll from a hash of the centre), so no
 *    card is ever edge-on and the silhouette stays a fluffy scalloped cloud from every side;
 *  - aColor1 (geometry `colors1`) = (kind, bend, phase, cardSize):
 *      kind      0 = leaf card, 1 = back-lit fleck card, 2 = opaque core (no billboard, no flutter)
 *      bend      height in the crown, 0 at the trunk base .. 1 at the crown top (wind bend = bend^2)
 *      phase     per-tree sway phase (radians)
 *      cardSize  mean card edge length of this tree (m); each card varies +-20% by hash
 *
 * material.tlWind   (dirX, dirZ, time, gustCoord)  copied from WIND every frame (deterministic, no uTime)
 * material.tlSway   (swayAmp, gustAmp, flutterAmp, gustWidth)  metres at the crown top
 * material.tlSun    (toSunX, toSunY, toSunZ, translucency)
 * material.tlAlpha  (atlasPx, mipBoost, atlasCols, atlasRows): alpha *= 1 + mipLevel * mipBoost keeps minified
 *                   clusters fat (mipmapped alpha otherwise erodes under the fixed cutoff and canopies go thin)
 * material.tlLook   (underBounce, backlitBend, backlitMix, 0)
 *                   underBounce: cool sky-bounce lift of the downward-facing shell (no flat dark underside);
 *                   backlitBend: how far back-lit flecks turn their normal toward the sun (they catch the key);
 *                   backlitMix: how far their albedo moves to tlGlow
 * material.tlGlow   (r, g, b, 0) linear warm sun-through-leaf colour (leafWarm), never acid lime
 * material.tlInk    (paper r, g, b, seamTone) ink picture (look-dev's inkMaskBit, per pixel): paper cards; the dark
 *                   seams, undersides and core shade keep a mid tone that the ink filter hatches
 * (wave 8, nature-8) `?slice=1`: NAT_DOME_BINDING / NAT_DOME_VERT (src/look/pbr/natCanopy.ts) add the card dome
 * normal tilt; flag off they are empty and this bit is the shipped one, character for character.
 * material.tlLod    (start, end, maxDrop, 0)  card LOD: from start to end metres a growing share of the cards
 *                   (by hash, up to maxDrop) shrinks to nothing and the rest grow by 1/sqrt(1 - drop), so a far
 *                   crown keeps its coverage with fewer, larger cards (less overdraw, a calmer silhouette)
 *
 * Gust: same front as the grass (projection of the world position on WIND.dir minus gustCoord, gaussian falloff),
 * so one gust rolls through the meadow and then through each crown, front side first. Cards and cores share the
 * sway and gust push, so the core never peeks out. The shadow pass does not run bits: core shadows do not sway.
 */
export const forestLeafBit: ShaderBit = {
  name: 'natureForestLeaf',
  attributes: { aColor1: 'float32x4' },
  interStage: { tlLeaf: 'vec4<f32>' },
  bindings: {
    material: {
      tlWind: 'vec4<f32>',
      tlSway: 'vec4<f32>',
      tlAlpha: 'vec4<f32>',
      tlSun: 'vec4<f32>',
      tlLook: 'vec4<f32>',
      tlGlow: 'vec4<f32>',
      tlLod: 'vec4<f32>',
      tlInk: 'vec4<f32>',
      ...NAT_DOME_BINDING,
    },
  },
  gpu: {
    vertex: {
      afterTransform: /* wgsl */ `{
        let tlRest = worldPosition.xyz;
        let tlData = input.aColor1;
        let tlCardK = 1.0 - step(1.5, tlData.x);
        let tlDir = vec2<f32>(material.tlWind.x, material.tlWind.y);
        let tlT = material.tlWind.z;
        let tlRel = tlData.y;
        let tlBend = tlRel * tlRel;
        let tlGd = dot(tlRest.xz, tlDir) - material.tlWind.w;
        let tlGw = max(material.tlSway.w, 1.0);
        let tlGust = exp(-(tlGd * tlGd) / (tlGw * tlGw));
        let tlPh = tlData.z;
        let tlSwayK = sin(tlT * 0.85 + tlPh) * 0.6 + sin(tlT * 1.63 + tlPh * 1.3) * 0.4;
        let tlPush = (tlSwayK * material.tlSway.x + tlGust * material.tlSway.y) * tlBend;
        let tlQ = tlRest * 0.9;
        let tlF = sin(tlT * 4.7 + dot(tlQ, vec3<f32>(1.7, 2.3, 1.9))) * 0.55
                + sin(tlT * 7.3 + dot(tlQ, vec3<f32>(-2.9, 1.1, 2.6))) * 0.45;
        let tlGustK = 0.45 + tlGust * 1.4;
        let tlFl = tlF * material.tlSway.z * tlGustK * clamp(tlRel, 0.0, 1.0);
        let tlN = normalize(worldNormal);

        // billboard corner from the atlas uv, size + roll from a hash of the card centre
        let tlFu = fract(uv.x * material.tlAlpha.z);
        let tlFv = fract(uv.y * material.tlAlpha.w);
        let tlSx = select(-1.0, 1.0, tlFu > 0.5);
        let tlSy = select(1.0, -1.0, tlFv > 0.5);
        let tlHash = fract(sin(dot(tlRest, vec3<f32>(12.9898, 78.233, 37.719))) * 43758.5453);
        let tlHash2 = fract(tlHash * 17.137 + 0.31);
        // card LOD by camera distance: drop a hashed share of the cards, grow the others to keep the coverage
        let tlHash3 = fract(tlHash * 31.71 + 0.53);
        let tlCamD = distance(camera.uCameraPosition.xyz, tlRest);
        let tlDrop = smoothstep(material.tlLod.x, material.tlLod.y, tlCamD) * material.tlLod.z;
        let tlLodK = smoothstep(tlDrop - 0.06, tlDrop + 0.02, tlHash3) / sqrt(max(1.0 - tlDrop, 0.25));
        let tlHalf = tlData.w * mix(0.8, 1.2, tlHash) * 0.5 * tlLodK;
        let tlAng = tlHash2 * 6.2831853 + tlF * 0.12 * tlGustK;
        let tlCs = cos(tlAng);
        let tlSn = sin(tlAng);
        let tlOx = (tlSx * tlCs - tlSy * tlSn) * tlHalf;
        let tlOy = (tlSx * tlSn + tlSy * tlCs) * tlHalf;
        let tlFwd = normalize(tlRest - camera.uCameraPosition.xyz);
        let tlRx = cross(tlFwd, vec3<f32>(0.0, 1.0, 0.0));
        let tlRight = select(vec3<f32>(1.0, 0.0, 0.0), normalize(tlRx), length(tlRx) > 0.001);
        let tlUp = cross(tlRight, tlFwd);

        let tlWindOff = vec3<f32>(tlDir.x * tlPush, -abs(tlPush) * 0.1, tlDir.y * tlPush);
        let tlCardOff = (tlRight * tlOx + tlUp * tlOy + tlN * tlFl) * tlCardK;
        worldPosition = vec4<f32>(tlRest + tlCardOff + tlWindOff, worldPosition.w);
        clipPosition = camera.uViewProjectionMatrix * worldPosition;
        if (tlHalf <= 0.0001 && tlCardK > 0.5) {
          clipPosition = vec4<f32>(2.0, 2.0, 2.0, 1.0);
        }

        // back-lit flecks on the underside turn toward the sun and catch the key light (sun through the leaves)
        let tlBack = step(0.5, tlData.x) * tlCardK * clamp(material.tlLook.y, 0.0, 1.0);
        worldNormal = normalize(mix(tlN, material.tlSun.xyz, tlBack));${NAT_DOME_VERT}
      }`,
      end: /* wgsl */ `output.tlLeaf = input.aColor1;`,
    },
    fragment: {
      material: /* wgsl */ `{
        let tlL = input.tlLeaf;
        let tlCardF = 1.0 - step(1.5, tlL.x);
        let tlFleck = step(0.5, tlL.x) * tlCardF;
        let tlUvd = max(length(dpdx(input.vUV)), length(dpdy(input.vUV))) * material.tlAlpha.x;
        let tlLod = max(log2(max(tlUvd, 0.00001)), 0.0);
        alpha = alpha * (1.0 + tlLod * material.tlAlpha.y);
        // cool sky-bounce lift of the downward-facing shell (between the masses the sky lights the underside)
        let tlDown = clamp(-normal.y * 1.5 - 0.1, 0.0, 1.0) * (1.0 - tlFleck) * tlCardF;
        albedo = albedo * mix(vec3<f32>(1.0), vec3<f32>(0.92, 1.12, 1.55) * (1.0 + material.tlLook.x), tlDown);
        // back-lit flecks: warm translucent leaf colour
        albedo = mix(albedo, material.tlGlow.rgb, tlFleck * material.tlLook.z);
        // looking into the sun: leaves facing away glow warm (toward leafWarm, never acid lime)
        let tlView = normalize(input.vPosition.xyz - camera.uCameraPosition.xyz);
        let tlInto = pow(max(dot(tlView, material.tlSun.xyz), 0.0), 5.0);
        let tlAway = clamp(0.35 - dot(normal, material.tlSun.xyz), 0.0, 1.0);
        let tlTr = clamp(tlInto * tlAway * material.tlSun.w * tlCardF, 0.0, 0.85);
        albedo = mix(albedo, material.tlGlow.rgb * 1.25, tlTr);
        // Ink picture: paper cards; the darkest painted values (seams between masses, cores) keep a mid tone
        // that the filter hatches, so the crown reads as pen masses with hatched crevices.
        if (material.inkMask.x > 0.0 || material.inkMask.y < 1.19) {
          let tlInkK = inkMaskAt(input.vPosition.xyz);
          let tlLum = dot(albedo, vec3<f32>(0.2126, 0.7152, 0.0722));
          let tlTone = mix(material.tlInk.w, 1.0, smoothstep(0.04, 0.16, tlLum));
          albedo = mix(albedo, material.tlInk.rgb * tlTone, tlInkK);
        }
      }`,
    },
  },
};

/**
 * sim-10 B3 (the field, default ON in the slice since 2026-12-07 10:49; `?gpuSimField=0` = off): forestLeafBit with the crown gust taken from the GPU
 * meadow field's gust channel (mfSample(...).z: the warped hero front plus the travelling gust cells and puffs that
 * the field steps), so one gust cell rolls through the meadow and then through each crown. Outside the field
 * footprint (a 4 m edge band blends) and whenever the field is not live, the legacy gaussian front stays. Built only
 * when forest.ts asks (FIELD_ON), which also binds the field (bindMeadowField); with the flag off forestLeafBit above
 * is the bit in use, untouched. Returns null if any anchor has moved (forest.ts keeps the legacy bit then).
 * B3b (Neon B3 review): the field gust blends with the gaussian by the edge weight (mfSample already fades by it, so
 * divide it back out: no dip in the border band); field crowns bow further at the top (+0.22 m), heave across the wind,
 * rattle and shiver on the gust crests (mf.w) and ripple the lit cel band (normal nudge). The bit name differs from
 * forestLeafBit, so makeToon does not add the ink crown tag: forest.ts adds it.
 */
const FL_ANCHOR_1 = /* wgsl */ `let tlGust = exp(-(tlGd * tlGd) / (tlGw * tlGw));
        let tlPh = tlData.z;
        let tlSwayK = sin(tlT * 0.85 + tlPh) * 0.6 + sin(tlT * 1.63 + tlPh * 1.3) * 0.4;
        let tlPush = (tlSwayK * material.tlSway.x + tlGust * material.tlSway.y) * tlBend;
        let tlQ = tlRest * 0.9;
        let tlF = sin(tlT * 4.7 + dot(tlQ, vec3<f32>(1.7, 2.3, 1.9))) * 0.55
                + sin(tlT * 7.3 + dot(tlQ, vec3<f32>(-2.9, 1.1, 2.6))) * 0.45;
        let tlGustK = 0.45 + tlGust * 1.4;
        let tlFl = tlF * material.tlSway.z * tlGustK * clamp(tlRel, 0.0, 1.0);`;
const FL_FIELD_1 = /* wgsl */ `let tlGauss = exp(-(tlGd * tlGd) / (tlGw * tlGw));
        // sim-10 B3: the field gust (z) and the leading-edge disturbance (w); never the ground trample (xy)
        let tlMfUv = (tlRest.xz - material.mfBounds.xy) * material.mfBounds.zw;
        let tlMfE = smoothstep(vec2<f32>(0.0), vec2<f32>(0.03), tlMfUv) * smoothstep(vec2<f32>(0.0), vec2<f32>(0.03), vec2<f32>(1.0) - tlMfUv);
        let tlMfIn = step(0.5, material.mfInfo.x) * tlMfE.x * tlMfE.y;
        let tlMf = mfSample(tlRest.xz);
        let tlFieldG = smoothstep(0.16, 0.80, tlMf.z / max(tlMfIn, 0.001));
        let tlGust = mix(tlGauss, tlFieldG, tlMfIn);
        let tlTop = smoothstep(0.20, 0.50, tlRel);
        let tlPh = tlData.z;
        let tlSwayK = sin(tlT * 0.85 + tlPh) * 0.6 + sin(tlT * 1.63 + tlPh * 1.3) * 0.4;
        let tlPush = (tlSwayK * material.tlSway.x + tlGust * (material.tlSway.y + 0.22 * tlMfIn * tlTop)) * tlBend;
        let tlQ = tlRest * 0.9;
        let tlF = sin(tlT * 4.7 + dot(tlQ, vec3<f32>(1.7, 2.3, 1.9))) * 0.55
                + sin(tlT * 7.3 + dot(tlQ, vec3<f32>(-2.9, 1.1, 2.6))) * 0.45;
        let tlGustK = min(0.45 + tlGust * (1.4 + 0.9 * tlMfIn) + tlMf.w * 0.85 * tlMfIn, 3.2);
        let tlShiv = sin(tlT * 9.8 + dot(tlRest, vec3<f32>(2.8, 1.9, -2.3))) * 0.025 * (tlGust + tlMf.w * 0.5) * tlMfIn;
        let tlFl = (tlF * material.tlSway.z * tlGustK + tlShiv) * clamp(tlRel, 0.0, 1.0);`;
const FL_ANCHOR_2 = 'let tlAng = tlHash2 * 6.2831853 + tlF * 0.12 * tlGustK;';
const FL_FIELD_2 = 'let tlAng = tlHash2 * 6.2831853 + clamp(tlF * (0.12 + 0.07 * tlMfIn) * tlGustK, -0.40, 0.40);';
const FL_ANCHOR_3 = 'let tlWindOff = vec3<f32>(tlDir.x * tlPush, -abs(tlPush) * 0.1, tlDir.y * tlPush);';
const FL_FIELD_3 = /* wgsl */ `let tlPerp = vec2<f32>(-tlDir.y, tlDir.x);
        let tlSide = sin(tlT * 1.25 + tlPh * 1.3 + dot(tlRest.xz, tlPerp) * 0.09) * (0.04 + 0.14 * tlGust) * tlBend * tlTop * tlMfIn;
        var tlWindXZ = tlDir * tlPush + tlPerp * tlSide;
        let tlWL = length(tlWindXZ);
        let tlWCap = 0.58 * tlBend;
        if (tlWL > tlWCap && tlMfIn > 0.0) { tlWindXZ = tlWindXZ * (tlWCap / tlWL); }
        let tlWindOff = vec3<f32>(tlWindXZ.x, -min(tlWL, tlWCap) * (0.10 + 0.04 * tlMfIn), tlWindXZ.y);`;
const FL_ANCHOR_4 = 'worldNormal = normalize(mix(tlN, material.tlSun.xyz, tlBack));';
const FL_FIELD_4 =
  'worldNormal = normalize(mix(tlN, material.tlSun.xyz, tlBack) + (tlRight * tlF + tlUp * (tlF * 0.6)) * (0.12 * (tlGust + tlMf.w * 0.4) * tlCardK * tlMfIn));';

export function makeForestLeafFieldBit(): ShaderBit | null {
  const v = forestLeafBit.gpu?.vertex;
  const at = v?.afterTransform;
  if (!v || typeof at !== 'string') return null;
  const pairs: readonly [string, string][] = [
    [FL_ANCHOR_1, FL_FIELD_1],
    [FL_ANCHOR_2, FL_FIELD_2],
    [FL_ANCHOR_3, FL_FIELD_3],
    [FL_ANCHOR_4, FL_FIELD_4],
  ];
  let next = at;
  for (const [a, b] of pairs) {
    if (next.split(a).length !== 2) return null;
    next = next.replace(a, () => b);
  }
  return {
    ...forestLeafBit,
    name: 'natureForestLeafField',
    requires: [meadowFieldSampleBit],
    textures: ['meadowField'],
    bindings: { material: { ...forestLeafBit.bindings?.material, ...MF_BINDINGS } },
    gpu: { ...forestLeafBit.gpu, vertex: { ...v, afterTransform: next } },
  };
}
