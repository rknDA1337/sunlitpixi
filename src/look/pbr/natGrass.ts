import type { ShaderBit } from '@pixi/3d';
import { SLICE } from './sliceFlag';

/**
 * natGrass (owner: nature-8, wave 8): gives meadow ground-cover blades and petals living thin-surface light response
 * read as thin living things in the summer light, not flat cut-outs. Look only: no geometry, no density, no draw change.
 * Two bits on the ground-cover material, added by sliceGrassBits() (sliceGrass.ts) only when the flag is on, so the
 * flag-off shader is the shipped one:
 *
 * - natGrassFrameBit (extraBits, after the slice grass colour bit): the blade frame from screen derivatives (face
 *   normal, the across-blade direction = the uv.x gradient, the blade's pixel width) at the top level of the material
 *   stage (uniform control flow), the ink mask once, and a per-clump warm / cool hue shift (clump hash, never world xz:
 *   the blades sway). Function-scope `ngr*` names: the post bit reads them.
 * - natGrassLightBit (postBits, after sliceGrassGlowBit: reuses its sun shadow / sun colour):
 *   (1) form: a rounded blade cross-section (normal tilted across uv.x) shades one side of the midrib lighter, the
 *       other darker, in sun (vs the sun) and in shade (vs the sky above); fades where a blade is under ~4 px wide;
 *   (2) sheen: a narrow sun highlight on that rounded normal (the waxy cuticle), mostly the blade's own hue, sun shadow
 *       gated, distance faded;
 *   (3) petals (flower heads: kind 3, uv.y 1, saturated non-green vertex colour; toadstool caps are uv.y 0.6, lace is
 *       cream): back-lit translucency in the petal's own colour (albedo, so dark centres stay dark) + a satin sheen.
 *   All adds keep the peak <= max(old peak, cap) (the toon soft cap ran before them). Never on the ink picture.
 *
 * Default ON in summer slice (`?natGrass=0` = off). Autumn leaves baseline shaders intact unless `?natGrass=1` is passed.
 * Dev handle `__natGrass({...})` (live retune).
 */
const NAT_GRASS_Q = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('natGrass') : null;
export const NAT_GRASS_ON = SLICE.on && NAT_GRASS_Q !== '0' && (SLICE.season === 'summer' || NAT_GRASS_Q === '1');

type Season = 'summer' | 'autumn';

export interface NatGrassLook {
  /** form: blade roundness (normal tilt across uv.x, sun side vs shade side), edge darkening (half in sun), fade near / far (m) */
  fold: number;
  foldShade: number;
  fadeNear: number;
  fadeFar: number;
  /** sheen: strength, power (lobe width), blade-hue tint (0 white .. 1 own hue), peak cap */
  sheen: number;
  sheenPow: number;
  sheenHue: number;
  cap: number;
  /** petals: back-lit glow strength, wrap power, satin sheen strength, sheen power */
  petal: number;
  petalPow: number;
  petalSheen: number;
  petalSheenPow: number;
  /** per-clump warm / cool hue shift amount (grass, tufts, far tufts) */
  warm: number;
}

// Autumn defaults off unless `?natGrass=1` is requested for A/B comparison.
export const NAT_GRASS: Record<Season, NatGrassLook> = {
  // r2 (06:4x, sweep q2): fold 1.4 + edge 0.25 (r1 0.9 / sky term: no form in shade), sheen 0.7 pow 12 (1.5 washed the
  // dry blades pale), petals 1.2
  summer: { fold: 1.4, foldShade: 0.25, fadeNear: 8, fadeFar: 30, sheen: 0.7, sheenPow: 12, sheenHue: 0.55, cap: 1.15, petal: 1.2, petalPow: 1.6, petalSheen: 0.3, petalSheenPow: 10, warm: 0.6 },
  autumn: { fold: 0.9, foldShade: 0.15, fadeNear: 8, fadeFar: 30, sheen: 0.35, sheenPow: 12, sheenHue: 0.6, cap: 1.15, petal: 0.7, petalPow: 1.6, petalSheen: 0.15, petalSheenPow: 10, warm: 0 },
};

export const natGrassFrameBit: ShaderBit = {
  name: 'natGrassFrame',
  bindings: { material: { ngrJit: 'vec4<f32>' } },
  gpu: {
    fragment: {
      material: /* wgsl */ `
  // natGrass (nature-8): the blade frame (derivatives at the top level: uniform flow), read again by natGrassLight
  let ngrDp1 = dpdx(input.vPosition);
  let ngrDp2 = dpdy(input.vPosition);
  let ngrDu1 = dpdx(input.vUV.x);
  let ngrDu2 = dpdy(input.vUV.x);
  let ngrNr = cross(ngrDp1, ngrDp2);
  let ngrNf0 = ngrNr * inverseSqrt(max(dot(ngrNr, ngrNr), 1e-24));
  let ngrTr = cross(ngrDp2, ngrNf0) * ngrDu1 + cross(ngrNf0, ngrDp1) * ngrDu2;
  let ngrT = ngrTr * inverseSqrt(max(dot(ngrTr, ngrTr), 1e-24));
  let ngrFw = abs(ngrDu1) + abs(ngrDu2);
  var ngrInk = 0.0;
  if (material.inkMask.x > 0.0 || material.inkMask.y < 1.19) {
    ngrInk = inkMaskAt(input.vPosition);
  }
  {
    // per-clump warm / cool shift (the clump hash; luminance kept): "greener pastures (mixed)"
    let ngrLuma = vec3<f32>(0.2126, 0.7152, 0.0722);
    let ngrKind = instance.mgParam.w;
    let ngrGrass = select(0.0, 1.0, ngrKind < 1.5 || ngrKind > 3.5);
    let ngrH1 = fract(instance.mgParam.x * 41.37 + instance.mgParam.y * 11.91 + 0.21);
    let ngrWarm = (ngrH1 - 0.5) * 2.0 * material.ngrJit.x;
    let ngrL0 = dot(albedo, ngrLuma);
    var ngrA = albedo * vec3<f32>(1.0 + 0.1 * ngrWarm, 1.0, 1.0 - 0.2 * ngrWarm);
    ngrA *= ngrL0 / max(dot(ngrA, ngrLuma), 1e-5);
    albedo = mix(albedo, ngrA, ngrGrass * (1.0 - ngrInk));
  }
`,
    },
  },
};

export const natGrassLightBit: ShaderBit = {
  name: 'natGrassLight',
  bindings: { material: { ngrForm: 'vec4<f32>', ngrSheen: 'vec4<f32>', ngrPetal: 'vec4<f32>' } },
  gpu: {
    fragment: {
      lobePostLighting: /* wgsl */ `
  {
    let ngrKind = instance.mgParam.w;
    let ngrGrass = select(0.0, 1.0, ngrKind < 1.5 || ngrKind > 3.5);
    let ngrVc = input.vColor.rgb;
    let ngrVcPk = max(ngrVc.r, max(ngrVc.g, ngrVc.b));
    let ngrGreen = smoothstep(0.0, 0.03, ngrVc.g - max(ngrVc.r, ngrVc.b));
    let ngrD = distance(camera.uCameraPosition.xyz, input.vPosition);
    let ngrFadeD = 1.0 - smoothstep(material.ngrForm.z, material.ngrForm.w, ngrD);
    let ngrFadeW = 1.0 - smoothstep(0.12, 0.3, ngrFw);
    let ngrBlade = ngrGrass * ngrGreen * ngrFadeW * ngrFadeD * (1.0 - ngrInk);
    let ngrV = normalize(viewDir);
    let ngrNf = select(ngrNf0, -ngrNf0, dot(ngrNf0, ngrV) < 0.0);
    let ngrS = clamp((input.vUV.x - 0.5) * 2.0, -1.0, 1.0);
    let ngrNb = normalize(ngrNf + ngrT * (ngrS * material.ngrForm.x));
    let ngrL = normalize(material.sgSun.xyz);
    let ngrLit = clamp(ztSunW, 0.0, 1.0);
    // (1) form: in sun, the sun side vs the shade side of the midrib; everywhere, the blade edges (turned away from the
    // open sky and the eye, into the clump) a little darker than the midrib: a rounded blade, not a flat strip
    let ngrDs = dot(ngrNb, ngrL) - dot(ngrNf, ngrL);
    let ngrEdge = ngrS * ngrS * material.ngrForm.y * mix(1.0, 0.5, ngrLit);
    finalColor *= max(1.0 + (ngrDs * ngrLit - ngrEdge) * ngrBlade, 0.0);
    // (2) sheen on the rounded blade, mostly the blade's own hue
    let ngrH = normalize(ngrL + ngrV);
    let ngrPk = max(albedo.r, max(albedo.g, albedo.b));
    let ngrHue = albedo / max(ngrPk, 1e-4);
    let ngrSp = pow(max(dot(ngrNb, ngrH), 0.0), material.ngrSheen.y);
    var ngrAdd = mix(vec3<f32>(1.0), ngrHue, material.ngrSheen.z) * sgSunCol * (sgShadow * ngrSp * material.ngrSheen.x * ngrBlade);
    // (3) petals: back-lit glow in the petal's own colour + a satin sheen
    let ngrSat = (ngrVcPk - min(ngrVc.r, min(ngrVc.g, ngrVc.b))) / max(ngrVcPk, 1e-4);
    let ngrPetal = select(0.0, 1.0, abs(ngrKind - 3.0) < 0.5) * step(0.97, input.vUV.y) * smoothstep(0.3, 0.5, ngrSat)
      * (1.0 - ngrGreen) * (1.0 - ngrInk);
    let ngrInto = pow(clamp(dot(-ngrV, ngrL) * 0.5 + 0.5, 0.0, 1.0), material.ngrPetal.y);
    ngrAdd += albedo * sgSunCol * (sgShadow * ngrInto * material.ngrPetal.x * ngrPetal);
    let ngrPh = pow(max(dot(normal, ngrH), 0.0), material.ngrPetal.w);
    ngrAdd += mix(vec3<f32>(1.0), ngrHue, 0.5) * sgSunCol * (sgShadow * ngrPh * material.ngrPetal.z * ngrPetal);
    let ngrOld = max(finalColor.r, max(finalColor.g, finalColor.b));
    let ngrAddPk = max(ngrAdd.r, max(ngrAdd.g, ngrAdd.b));
    finalColor += ngrAdd * clamp((max(ngrOld, material.ngrSheen.w) - ngrOld) / max(ngrAddPk, 1e-5), 0.0, 1.0);
  }
`,
    },
  },
};

/** The natGrass bits (empty when the flag is off). */
export function natGrassBits(): { extra: ShaderBit[]; post: ShaderBit[] } {
  if (!NAT_GRASS_ON) return { extra: [], post: [] };
  return { extra: [natGrassFrameBit], post: [natGrassLightBit] };
}

type Mat = { data: Record<string, unknown>; update?: () => void };

const look: NatGrassLook = { ...(NAT_GRASS[SLICE.season as Season] ?? NAT_GRASS.summer) };

function write(m: Mat, L: NatGrassLook): void {
  m.data.ngrJit = [L.warm, 0, 0, 0];
  m.data.ngrForm = [L.fold, L.foldShade, L.fadeNear, L.fadeFar];
  m.data.ngrSheen = [L.sheen, L.sheenPow, L.sheenHue, L.cap];
  m.data.ngrPetal = [L.petal, L.petalPow, L.petalSheen, L.petalSheenPow];
}

/** Writes the natGrass data (no-op when the flag is off) and sets the dev handle `__natGrass({...})`. */
export function writeNatGrass(m: Mat): void {
  if (!NAT_GRASS_ON) return;
  write(m, look);
  (globalThis as unknown as Record<string, unknown>).__natGrass = (p: Partial<NatGrassLook> = {}) => {
    Object.assign(look, p);
    write(m, look);
    m.update?.();
    return { ...look };
  };
}
