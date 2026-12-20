import type { ShaderBit } from '@pixi/3d';
import { SLICE } from './sliceFlag';
import { sliceTex } from './texLoad';
import { SLICE_SUN_DIR } from './sliceLook';
import { REFL10 } from '../refl/refl10Flag';
import { reflTag } from '../refl/reflOutput';

/**
 * Slice crystal bit (owner: pbr-7, wave 7 M3; cut-glass tune pbr-7b after creative-7 round 1): runs after magic-6's
 * geodeBit (its interior-mapping parallax body + heart stays the core) and adds the cut-gem facet response
 * (amber / amethyst crystal hues):
 * - facet values: each flat facet (6 side sectors + the tip facets) of each shard takes its own value (+-scFacet.x),
 *   so neighbouring facets read as clearly different planes, as in the reference;
 * - depth colour: the body darkens and saturates toward the shard base (scFacet.y), with a dark contact band at the
 *   root (scFacet.z), so the cluster sits in the ground and the core reads bright by contrast;
 * - inner fractures: two thin dark planes per shard seen at a fixed depth behind the surface along the view ray (they
 *   slide against the facets as the eye moves), scFrac = (darkness, width m, depth / apothem, -);
 * - thin bright ridges: the vertical facet edges and the tip shoulder light up as a 1-2 px cream line (scEdge);
 * - facet glint: a tight Blinn lobe on the facet normal toward the key light (meadow: the slice sun; vestibule: a fixed
 *   warm lantern key, sun-immune);
 * - Fresnel rim: a cream sky reflection on grazing facets (meadow cream #FFF0D4, vestibule lilac #E6D4FF);
 * - transmission: when the eye looks toward the key light through the crystal, the body glows in its own hue.
 * The value / depth / fracture terms multiply the geode colour; the bright terms are added and scaled so the peak stays
 * <= max(geode peak, SC_CAP) (bloom accents <= ~1.55; core <= ~1.25, ridge <= ~1.45).
 * Data: scKey (key dir xyz, glint strength), scRim (rgb low, strength), scRimHi (rgb high, fresnel power),
 * scTrans (strength, power, -, -), scFacet (value jitter, base dark, root band, base sat), scFrac, scEdge (rgb, strength).
 */
const SC_CAP = 1.45;

export const sliceCrystalBit: ShaderBit = {
  name: 'sliceCrystal',
  textures: ['scInc'],
  bindings: {
    material: {
      scKey: 'vec4<f32>',
      scRim: 'vec4<f32>',
      scRimHi: 'vec4<f32>',
      scTrans: 'vec4<f32>',
      scFacet: 'vec4<f32>',
      scFrac: 'vec4<f32>',
      scEdge: 'vec4<f32>',
      scDeep: 'vec4<f32>',
      scBodyC: 'vec4<f32>',
      scCore: 'vec4<f32>',
      scFlash: 'vec4<f32>',
      scInc: 'vec4<f32>',
      scIncP: 'vec4<f32>',
      scGlowC: 'vec4<f32>',
      scHi: 'vec4<f32>',
    },
  },
  gpu: {
    header: /* wgsl */ `
fn scHash(p: vec3<f32>) -> f32 {
  var q = fract(p * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
`,
    fragment: {
      lobePostLighting: /* wgsl */ `{
        let scLuma = vec3<f32>(0.2126, 0.7152, 0.0722);
        let scN = normalize(normal);
        let scV = normalize(viewDir);
        let scL = normalize(material.scKey.xyz);
        let scNdV = clamp(dot(scN, scV), 0.0, 1.0);
        // --- shard frame (as geodeBit): axis, facet x, local position (m), tip height, apothem ---
        let scA = normalize(input.mgdAxis.xyz);
        let scX0 = input.mgdX.xyz - scA * dot(input.mgdX.xyz, scA);
        let scXw = scX0 / max(length(scX0), 1e-6);
        let scYw = cross(scA, scXw);
        let scApo = max(input.mgdAxis.w, 0.02);
        let scP = vec3<f32>(input.mgdLoc.x - 0.5, input.mgdLoc.y - 0.5, input.mgdLoc.z * 3.0 - 0.2);
        let scTop = max(input.mgdLoc.w * 3.0 - 0.2, 0.1);
        let scH = clamp(scP.z / scTop, 0.0, 1.0);
        let scTipLen = 2.1 * scApo;
        let scSec = 3.14159265 / 3.0;
        let scAng = atan2(scP.y, scP.x) / scSec;
        let scSecId = round(scAng);
        let scIsTip = select(0.0, 1.0, scP.z > scTop - scTipLen);
        // shard identity: its axis (constant per shard) + apothem
        let scId = input.mgdAxis.xyz * 97.0 + vec3<f32>(scApo * 311.0);
        // --- value ramp (pbr-7b): the geode under the slice sun read pale cream; remap its colour by value onto the
        // zone's ramp (deep -> body -> core, linear rgb), keeping the luminance, by scDeep.w (amount); scCore.w = the
        // luminance that maps to the core ---
        let scL0 = dot(finalColor, scLuma);
        let scT = clamp(scL0 / max(material.scCore.w, 1e-3), 0.0, 1.0);
        var scRampC = select(mix(material.scBodyC.rgb, material.scCore.rgb, scT * 2.0 - 1.0), mix(material.scDeep.rgb, material.scBodyC.rgb, scT * 2.0), scT < 0.5);
        scRampC *= scL0 / max(dot(scRampC, scLuma), 1e-4);
        finalColor = mix(finalColor, scRampC, material.scDeep.w);
        // --- facet values (multiply) ---
        let scFh = scHash(scId + vec3<f32>(scSecId * 7.31, scIsTip * 13.7, 1.9));
        var scCol = finalColor * (1.0 + material.scFacet.x * (scFh * 2.0 - 1.0));
        // --- depth colour: darker, more saturated toward the base; dark contact band at the root ---
        let scBase = 1.0 - smoothstep(0.0, 0.7, scH);
        let scPk = max(scCol.r, max(scCol.g, scCol.b));
        let scSat = scCol * scCol / max(scPk, 1e-4);
        scCol = mix(scCol, scSat, scBase * material.scFacet.w) * (1.0 - material.scFacet.y * scBase);
        scCol *= mix(1.0 - material.scFacet.z, 1.0, smoothstep(0.0, 0.1, scP.z));
        // --- nave only (R4 fix, lead 23:2x; scHi.w = body peak cap, 0 = off): facet light from the key (dark facets
        // down to 1 - scTrans.z of the lit ones), lit values roll off toward the pale highlight tint scHi.rgb (not pure
        // blue), the body peak is held at scHi.w (B < ~240), and r, g keep a floor out of the ink line key ---
        if (material.scHi.w > 0.0) {
          scCol *= mix(1.0 - material.scTrans.z, 1.0, smoothstep(-0.25, 0.75, dot(scN, scL)));
          let scHiT = smoothstep(0.3, 1.1, max(scCol.r, max(scCol.g, scCol.b)));
          let scHiC = material.scHi.rgb * (dot(scCol, scLuma) / max(dot(material.scHi.rgb, scLuma), 1e-4));
          scCol = mix(scCol, scHiC, scHiT);
          scCol *= min(1.0, material.scHi.w / max(max(scCol.r, max(scCol.g, scCol.b)), 1e-4));
        }
        // line-key guard (all zones, b5): blue-dominant darks keep r, g >= 0.016 linear (sRGB ~34 > the key's 28)
        scCol = max(scCol, vec3<f32>(0.016, 0.016, 0.0) * step(max(scCol.r, scCol.g), scCol.b));
        // --- inner fractures: two planes per shard, read at a fixed depth along the view ray ---
        let scIw = normalize(input.vPosition - camera.uCameraPosition.xyz);
        let scI = vec3<f32>(dot(scIw, scXw), dot(scIw, scYw), dot(scIw, scA));
        let scQ = scP + scI * (material.scFrac.z * scApo);
        let scInside = 1.0 - smoothstep(0.8, 1.0, length(scQ.xy) / scApo);
        let scR1 = scHash(scId + vec3<f32>(3.1, 0.0, 0.0));
        let scR2 = scHash(scId + vec3<f32>(0.0, 5.7, 0.0));
        let scF1n = normalize(vec3<f32>(cos(scR1 * 6.283), sin(scR1 * 6.283), 0.55 + scR2));
        let scF2n = normalize(vec3<f32>(cos(scR2 * 6.283 + 1.7), sin(scR2 * 6.283 + 1.7), -0.35 - scR1 * 0.5));
        let scD1 = dot(scQ, scF1n) - (scR2 - 0.5) * scApo * 0.8 - scTop * 0.4 * scF1n.z;
        let scD2 = dot(scQ, scF2n) - (scR1 - 0.5) * scApo * 0.8 - scTop * 0.55 * scF2n.z;
        let scFwR = length(fwidth(scQ)) * 0.75;
        let scFw = max(material.scFrac.y, scFwR);
        let scFr = max(1.0 - smoothstep(scFw * 0.5, scFw * 1.5, abs(scD1)), 0.7 * (1.0 - smoothstep(scFw * 0.5, scFw * 1.5, abs(scD2))));
        // sub-pixel lines dim by coverage instead of widening into dark smears far away
        scCol *= 1.0 - material.scFrac.x * scFr * scInside * (1.0 - scIsTip * 0.6) * min(1.0, material.scFrac.y * 2.0 / max(scFwR, 1e-6));
        // --- crystal inclusion map (pbr-7b): two taps along the view ray in the shard
        // frame, per-shard rotation + offset; shallow tap darkens (inclusions block light) and glints lit-side, deep
        // tap rotated 55 deg at 1.45x glows faintly; fades out over scIncP.w x 0.55 .. scIncP.w m ---
        let scDist = distance(camera.uCameraPosition.xyz, input.vPosition);
        let scIncK = 1.0 - smoothstep(material.scIncP.w * 0.55, material.scIncP.w, scDist);
        let scRa = scR1 * 6.283;
        let scRm = mat2x2<f32>(cos(scRa), sin(scRa), -sin(scRa), cos(scRa));
        let scQ1 = scP + scI * material.scIncP.y;
        let scQ2 = scP + scI * material.scIncP.z;
        let scUv1 = scRm * vec2<f32>(scQ1.x + scQ1.y * 0.7, scQ1.z) / material.scIncP.x + vec2<f32>(scR2, scR1 * 0.7);
        let scR55 = mat2x2<f32>(0.5736, 0.8192, -0.8192, 0.5736);
        let scUv2 = scR55 * (scRm * vec2<f32>(scQ2.y - scQ2.x * 0.6, scQ2.z)) * (1.45 / material.scIncP.x) + vec2<f32>(scR1, scR2);
        // (pbr-7b, gen-ai-01 A: inclusions v2 is half as dense as v356: floor 0.08 -> 0.05, top 0.35 -> 0.3)
        let scInc1 = smoothstep(0.05, 0.3, sampleScInc(scUv1).g) * scIncK;
        let scInc2 = smoothstep(0.05, 0.3, sampleScInc(scUv2).g) * scIncK;
        scCol *= 1.0 - 0.35 * pow(scInc1, 1.35);
        // --- soft core glow along the view ray (replaces the flat heart bar): the ray's closest approach to the axis ---
        let scIxy = max(length(scI.xy), 1e-3);
        let scDc = abs(scP.x * scI.y - scP.y * scI.x) / scIxy;
        let scCoreG = exp(-pow(scDc / max(material.scGlowC.y * scApo, 1e-3), 2.0)) * smoothstep(0.0, 0.25, scH) * (1.0 - 0.5 * scIsTip);
        // --- thin bright ridges: vertical facet edges (sector boundaries) and the tip shoulder ---
        let scEdgeM = abs(fract(scAng) - 0.5) * scSec * length(scP.xy);
        let scShoulder = abs(scP.z - (scTop - scTipLen));
        let scEw = max(fwidth(scEdgeM), 1e-4) * 1.2;
        let scRidge = max(1.0 - smoothstep(scEw * 0.5, scEw * 1.6, scEdgeM), 0.8 * (1.0 - smoothstep(scEw * 0.5, scEw * 1.6, scShoulder)));
        // --- facet glint, Fresnel rim, transmission (added) ---
        let scHv = normalize(scL + scV);
        let scGlint = pow(max(dot(scN, scHv), 0.0), 220.0) * material.scKey.w * step(0.0, dot(scN, scL));
        let scRr = reflect(-scV, scN);
        let scSky = mix(material.scRim.rgb, material.scRimHi.rgb, smoothstep(-0.2, 0.6, scRr.y));
        let scToward = pow(max(dot(normalize(vec3<f32>(scRr.x, 0.0, scRr.z) + vec3<f32>(1e-4)), normalize(vec3<f32>(scL.x, 0.0, scL.z) + vec3<f32>(1e-4))), 0.0), 3.0);
        // light-gated Fresnel (creative-7 r2): the shadow-side silhouette stays dark (the paper-cutout read was a
        // uniform pale edge all round)
        let scNdL = dot(scN, scL);
        let scFres = pow(max(1.0 - scNdV, 0.0), material.scRimHi.w) * material.scRim.w * (0.2 + 0.8 * smoothstep(-0.1, 0.7, scNdL));
        // broad sky flash on sun-facing facets (rough ~0.08 glass): peach -> lavender by the reflected ray height
        let scFlash = pow(max(dot(scN, scHv), 0.0), 48.0) * material.scFlash.w * step(0.0, scNdL);
        let scBack = pow(max(dot(-scV, scL), 0.0), material.scTrans.y) * material.scTrans.x;
        let scBody = scCol / max(max(scCol.r, max(scCol.g, scCol.b)), 1e-3);
        let scAdd = vec3<f32>(scGlint) * vec3<f32>(1.0, 0.92, 0.8)
                  + scSky * (1.0 + 0.6 * scToward) * scFres
                  + mix(material.scFlash.rgb, scSky, 0.5) * scFlash
                  + material.scInc.rgb * material.scInc.w * (0.45 * scInc1 * (0.2 + 0.8 * smoothstep(-0.1, 0.7, scNdL)) + 0.3 * scInc2)
                  + material.scCore.rgb * material.scGlowC.x * scCoreG
                  + material.scInc.rgb * material.scGlowC.z * scCoreG
                  + scBody * scBack * (0.35 + 0.65 * (1.0 - scNdV))
                  + material.scEdge.rgb * material.scEdge.w * scRidge * (1.0 - 0.7 * scBase);
        // add without dimming the geode: scale the add so the new peak stays <= max(old peak, SC_CAP)
        let scOld = max(scCol.r, max(scCol.g, scCol.b));
        let scAddPk = max(scAdd.r, max(scAdd.g, scAdd.b));
        let scCap = select(${SC_CAP.toFixed(2)}, material.scHi.w * 1.3, material.scHi.w > 0.0);
        let scK = clamp((max(scOld, scCap) - scOld) / max(scAddPk, 1e-5), 0.0, 1.0);
        finalColor = scCol + scAdd * scK;
      }`,
    },
  },
};

type Zone = 'meadow' | 'vestibule' | 'dungeon' | 'vault';

function linHex(hex: number): [number, number, number] {
  const f = (v: number): number => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  return [f(((hex >> 16) & 255) / 255), f(((hex >> 8) & 255) / 255), f((hex & 255) / 255)];
}

/** Writes the per-zone data (meadow: slice sun; vestibule / dungeon: lantern key, no sun). */
export function writeSliceCrystal(m: { data: Record<string, unknown>; textures: Record<string, unknown> }, zone: Zone): void {
  m.textures.scInc = sliceTex('crystalInc');
  // (R4 fix: scHi = nave highlight tint + body peak cap; 0 = off in the other zones)
  m.data.scHi = [0, 0, 0, 0];
  // runs after setupGeode (geode.ts): the zone's geode rim is softened here (creative-7 r2: the uniform cream edge
  // stripe = the paper look; rimGlow 1.3 / 1.15 -> 0.5, rim colour weight 0.85 / 0.7 -> 0.25)
  const glow = m.data.mgdGlow as number[] | undefined;
  // (r3: the flat yellow heart bar gives way to the soft core glow along the view ray: heart x0.4)
  if (glow) m.data.mgdGlow = [glow[0], 0.5, glow[2] * 0.4, glow[3]];
  const rim = m.data.mgdRimCol as number[] | undefined;
  // (r2, creative-7 r4: vestibule 0.25 -> 0.10; the nave 0.1, it had none)
  if (rim) m.data.mgdRimCol = [rim[0], rim[1], rim[2], zone === 'meadow' ? 0.08 : 0.1];
  if (zone === 'meadow') {
    m.data.scKey = [SLICE_SUN_DIR[0], SLICE_SUN_DIR[1], SLICE_SUN_DIR[2], 1.1];
    m.data.scRim = [0.62, 0.42, 0.3, 0.65];
    m.data.scRimHi = [...linHex(0xfff3d8), 5.0];
    m.data.scTrans = [0.55, 5.0, 0, 0];
    // (r2: per-facet jitter +-18 %, darker base, contact band x0.42 over the bottom 10 cm)
    // (b5, Neon w8 j1: facet 0.18 -> 0.28, deep 0.85 -> 0.92, flash #FFF0D4 0.55)
    m.data.scFacet = [0.28, 0.55, 0.58, 0.6];
    m.data.scFrac = [0.45, 0.004, 0.45, 0];
    m.data.scEdge = [...linHex(0xfff0d4), 0.22];
    // (r2 deep absorption: base #4A1806, body #C45610, core #FFC84E)
    m.data.scDeep = [...linHex(0x3d1204), 0.92];
    m.data.scBodyC = [...linHex(0xc45610), 0];
    m.data.scCore = [...linHex(0xffc84e), 0.75];
    m.data.scFlash = [...linHex(0xfff0d4), 0.55];
    m.data.scInc = [...linHex(0xffd06b), 1.0];
    m.data.scIncP = [0.36, 0.06, 0.18, 11];
    m.data.scGlowC = [0.55, 0.4, 0, 0];
  } else if (zone === 'vault') {
    // Vault of the Solar Wyrm: blazing Solar-Amber / Imperial-Ruby-Gold crystals (zero cyan)
    m.data.scKey = [0.0, 0.85, 0.52, 1.15];
    m.data.scRim = [0.72, 0.42, 0.14, 0.7];
    m.data.scRimHi = [...linHex(0xfff1cf), 4.5];
    m.data.scTrans = [0.45, 4.5, 0, 0];
    m.data.scFacet = [0.3, 0.52, 0.55, 0.62];
    m.data.scFrac = [0.45, 0.004, 0.45, 0];
    m.data.scEdge = [...linHex(0xffe8a8), 0.28];
    m.data.scDeep = [...linHex(0x4a1204), 0.9];
    m.data.scBodyC = [...linHex(0xd45812), 0];
    m.data.scCore = [...linHex(0xffd45a), 0.78];
    m.data.scFlash = [...linHex(0xfff0c4), 0.62];
    m.data.scInc = [...linHex(0xffd870), 1.15];
    m.data.scIncP = [0.36, 0.06, 0.18, 12];
    m.data.scGlowC = [0.58, 0.42, 0, 0];
  } else if (zone === 'vestibule') {
    // (r2, creative-7 r4 note 3: facet contrast 0.18 -> 0.26, lantern glint 0.7 -> 1.0, flash 0.35 -> 0.5, inclusions
    // +20 %, the pale ridge on each shard 0.35 -> 0.20)
    m.data.scKey = [0.35, 0.8, 0.48, 1.0];
    m.data.scRim = [0.55, 0.36, 0.16, 0.6];
    m.data.scRimHi = [...linHex(0xece0ff), 5.0];
    m.data.scTrans = [0.25, 4.0, 0, 0];
    // (b5, Neon w8 j1: facet 0.32, deep #1B0946 0.82, warm lantern flash #FFE4B8 0.5, core glow 0.4)
    m.data.scFacet = [0.32, 0.5, 0.58, 0.6];
    m.data.scFrac = [0.45, 0.005, 0.45, 0];
    m.data.scEdge = [...linHex(0xe6d4ff), 0.2];
    m.data.scDeep = [...linHex(0x1b0946), 0.82];
    m.data.scBodyC = [...linHex(0x6c30c4), 0];
    m.data.scCore = [...linHex(0xd48cff), 0.75];
    m.data.scFlash = [...linHex(0xffe4b8), 0.5];
    m.data.scInc = [...linHex(0xe0b0ff), 1.2];
    m.data.scIncP = [0.36, 0.06, 0.18, 11];
    m.data.scGlowC = [0.4, 0.4, 0, 0];
  } else {
    // nave bays (r2 R4, creative-7 r4 note 1): blue-violet tanzanite, not the vestibule pink. Deep #201F57 (creative-7
    // #14154F lifted: r, g > 28 keeps it out of the ink line key), body #4A3CC8, core #8A7AFF; cyan inclusions, a cyan
    // Fresnel on the lower prism, a warm torch flash (#FFB464) on the upper facets, contact band x0.4
    m.data.scKey = [0.35, 0.8, 0.48, 0.9];
    m.data.scRim = [...linHex(0x78eaff), 0.55];
    m.data.scRimHi = [...linHex(0xd8d0ff), 5.0];
    m.data.scTrans = [0.25, 4.0, 0, 0];
    m.data.scFacet = [0.3, 0.5, 0.6, 0.6];
    m.data.scFrac = [0.45, 0.005, 0.45, 0];
    m.data.scEdge = [...linHex(0xd8d4ff), 0.2];
    m.data.scDeep = [...linHex(0x201f57), 0.7];
    m.data.scBodyC = [...linHex(0x4a3cc8), 0];
    m.data.scCore = [...linHex(0x8a7aff), 0.7];
    m.data.scFlash = [...linHex(0xffb464), 0.58];
    m.data.scInc = [...linHex(0x52e8ff), 0.43];
    m.data.scIncP = [0.36, 0.06, 0.18, 11];
    // (R4 fix, lead 23:2x: lit faces clipped at B 255 and read flat blue. Facet light 0.65 (dark facets ~0.35 of the
    // lit ones), highlights roll off to pale lavender #C9C2FF with the body peak held at 0.84 linear; a thin cyan core
    // along the axis (scInc hue, scGlowC.z) keeps a hint of the shipped magic and ties to the cyan floor runes)
    // (b5, Neon w8 j1: still a little frosty: body cap 0.84 -> 0.68, facet 0.30, facet light 0.72, a narrower,
    // stronger cyan filament, torch flash 0.58)
    m.data.scTrans = [0.25, 4.0, 0.72, 0];
    m.data.scHi = [...linHex(0xc9c2ff), 0.68];
    m.data.scGlowC = [0.22, 0.11, 0.62, 0];
  }
  if (REFL10.on) {
    // refl-10 step 3: the real reflection takes over part of the painted sky rim and flash in the dungeon (Neon r2:
    // rim x 0.8, flash x 0.85; r1's 0.5 / 0.65 dulled the crystals); the meadow crystals keep theirs, untagged
    const dng = zone !== 'meadow';
    m.data.rfC = [dng ? 0.9 : 0, 0, 0, 0];
    if (dng) {
      const r = m.data.scRim as number[];
      const f = m.data.scFlash as number[];
      m.data.scRim = [r[0], r[1], r[2], r[3] * 0.8];
      m.data.scFlash = [f[0], f[1], f[2], f[3] * 0.85];
    }
  }
}

/**
 * refl-10 step 3 (`refl10=1` only): the crystal bit also tags the glass for the reflection post effect (look/refl), Neon
 * r2: the glass band (pure Fresnel, F0 0.06), roughness 0.05 (polished) .. 0.24 (frosted), weight rfC.x (0.9 in the
 * dungeon zones, 0 in the meadow), damped on the hot core (luma 0.65..1.0) so the glow never gets light added on top.
 */
const SC_END = 'finalColor = scCol + scAdd * scK;';
const sliceCrystalReflBit: ShaderBit = (() => {
  const frag = sliceCrystalBit.gpu!.fragment as Record<string, string>;
  const code = frag.lobePostLighting;
  if (!code.includes(SC_END)) throw new Error('[sliceCrystal] refl-10 patch no longer matches');
  const tag = `${SC_END}
        {
          let rfL = dot(finalColor, vec3<f32>(0.2126, 0.7152, 0.0722));
          let rfW = material.rfC.x * (1.0 - smoothstep(0.65, 1.0, rfL));
          ${reflTag('glass', '0.05', 'rfW')}
        }`;
  return {
    ...sliceCrystalBit,
    name: 'sliceCrystalR10',
    outputs: { refl: 'vec4<f32>' },
    bindings: { material: { ...(sliceCrystalBit.bindings as { material: Record<string, string> }).material, rfC: 'vec4<f32>' } },
    gpu: { ...sliceCrystalBit.gpu, fragment: { ...frag, lobePostLighting: code.replace(SC_END, tag) } },
  } as ShaderBit;
})();

/** Post bits for the geode material: the stock list, plus the slice bit when the flag is on (all zones since wave 7
 *  r2 R4: "the nave and sanctum crystals get the same glass"). */
export function sliceGeodePostBits(stock: ShaderBit[], _zone: Zone): ShaderBit[] {
  return SLICE.on ? [...stock, REFL10.on ? sliceCrystalReflBit : sliceCrystalBit] : stock;
}
