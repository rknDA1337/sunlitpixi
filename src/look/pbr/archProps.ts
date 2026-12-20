import { Material3D } from '@pixi/3d';
import type { Geometry3D, ShaderBit } from '@pixi/3d';
import type { Texture } from 'pixi.js';
import type { MeshBuilder } from '../../geometry/kit/index.ts';
import { probeMaterial } from '../gi/probes/probeLook';
import { applyPbrLight, pbrLightGiBit } from './pbrLight';
import { SLICE_SUN_DIR } from './sliceLook';
import { sliceTex, texMeanLin } from './texLoad';
import { makePbrTriplanar } from './triplanar';
import { vcLumaPct } from './vcRef';
import { archTex } from './archTex';
import { makeArchUv } from './archUv';

/**
 * Slice signpost + wind sock materials (owner: arch-8, wave 8; `?slice=1` only, called from signpost.ts / windSock.ts
 * behind SLICE.on). The windmill's rough_wood set, so all the meadow's worked timber reads as one family.
 * - signpost timber (post, cap, arrow boards): the UV route (archUv.ts) with the grain along each piece (grainUv);
 *   the painted label faces (r2): their canvas atlas as PBR albedo with a faint horizontal rough_wood grain bump.
 * - wind sock pole: triplanar (a vertical turned pole: the side projections put the grain along it); the cloth sock
 *   keeps its toon pennantFlutterBit material, as the mill pennants do.
 * - overlook pier + dry-stone field walls: the portal arch's stone (Rock043L triplanar, 'tone' on the toon COLOR_0),
 *   mossy dry joints (no mortar), moss on the copes. Pier (r2): the toon paint washes the paving tops mint green, so
 *   the flat tops lose most of that green (archPierCrownBit) and the moss stays in the bevels and crevices.
 */

/**
 * Runs a slice material factory; on any throw (a missing set, a geometry without an attribute) warns once and returns
 * null, so the caller keeps its toon material and `?slice=1` never breaks.
 */
export function archTry<T>(label: string, f: () => T): T | null {
  try {
    return f();
  } catch (e) {
    console.warn(`[arch] slice ${label} failed, toon kept:`, e);
    return null;
  }
}

/**
 * Box-local UVs in metres with v along the piece's longest axis (the grain): the kit bevelBox box-maps u / v per face
 * with mixed axes, so half its faces would run the grain across. End faces take the two other axes. Call it on the
 * box before append (local frame). `seed` offsets the pattern so pieces do not repeat.
 */
export function grainUv(b: MeshBuilder, seed = 0): MeshBuilder {
  const { min, max } = b.bounds();
  const ext = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  const grain = ext[0] >= ext[1] && ext[0] >= ext[2] ? 0 : ext[1] >= ext[2] ? 1 : 2;
  const o1 = (grain + 1) % 3;
  const o2 = (grain + 2) % 3;
  const pos = b.positions;
  const nrm = b.normals;
  const uv = b.uvs;
  const du = ((seed * 0.618034) % 1) * 3.1;
  const dv = ((seed * 0.414214) % 1) * 5.3;
  for (let i = 0; i < b.vertexCount; i++) {
    const nx = Math.abs(nrm[i * 3]);
    const ny = Math.abs(nrm[i * 3 + 1]);
    const nz = Math.abs(nrm[i * 3 + 2]);
    const na = nx >= ny && nx >= nz ? 0 : ny >= nz ? 1 : 2;
    let u: number;
    let v: number;
    if (na === grain) {
      u = pos[i * 3 + o1];
      v = pos[i * 3 + o2];
    } else {
      u = pos[i * 3 + (3 - grain - na)];
      v = pos[i * 3 + grain];
    }
    uv[i * 2] = u + du;
    uv[i * 2 + 1] = v + dv;
  }
  return b;
}

/** Signpost timber: weathered rough_wood, the toon browns (COLOR_0) through the 'tone' rule, a dry grey cast. */
export function makeArchSignpostWood(): Material3D {
  return makeArchUv({
    label: 'signpost-wood',
    texA: archTex('woodA'),
    texB: archTex('woodB'),
    scale: 1.3,
    normalStrength: 1.3,
    aoStrength: 0.9,
    roughAdd: 0.25,
    grade: { sat: 0.5, contrast: 1.1 },
    tone: { detail: 0.85, hueK: 0.15, sat: 1.1 },
    // the mill timber's warm oak (b1: the cooler tint read grey-black in the tree shade)
    tint: [1.0, 0.97, 0.9],
    wear: { weather: 0.18, weatherFreq: 1.4, edge: 0.25, edgeCurv: [20, 80], groove: 0.5 },
    family: 'bark',
    outline: true,
  });
}

/** Wind sock pole: rough_wood triplanar (grain up the pole), the painted streaks and iron bands from COLOR_0. */
export function makeArchPoleWood(poleGeo: Geometry3D): Material3D {
  return makePbrTriplanar({
    label: 'wind-sock-pole',
    texA: archTex('woodA'),
    texB: archTex('woodB'),
    scale: 1.6,
    sharpness: 4,
    normalStrength: 1.2,
    aoStrength: 0.9,
    roughAdd: 0.22,
    grade: { sat: 0.5, value: 1.0, contrast: 1.1 },
    moss: { amount: 0.2, color: 0x7a8c3c, upStart: 0.6, upEnd: 0.95, heightBias: 1.2, noiseScale: 2.0 },
    vc: { mode: 'tone', ref: vcLumaPct(poleGeo, 0.9, 0.3), detail: 0.85, hueK: 0.12, sat: 0.95 },
    wear: { weather: 0.15, weatherFreq: 1.2, edge: 0.2, edgeCurv: [20, 80], groove: 0.45 },
    vertexColors: true,
    family: 'bark',
    outline: true,
  });
}

/**
 * Before the kit bit (pier only, Neon w8 r2): on flat tops (geometric N.y > ~0.9) the vertex colour keeps `pvK.x` of
 * its chroma and the rest turns a weathered buff (#8E8A7E hue) at the same luma, as pbr-8's path crowns (luma kept,
 * so the 'tone' reference and the crevice moss do not move). The bevels keep the toon green: moss at the edges.
 */
const archPierCrownBit: ShaderBit = {
  name: 'archPierCrown',
  bindings: { material: { pvK: 'vec4<f32>' } },
  gpu: {
    fragment: {
      material: /* wgsl */ `
  {
    let pvL = dot(albedo, vec3<f32>(0.2126, 0.7152, 0.0722));
    let pvCrown = smoothstep(0.82, 0.93, normalize(normal).y);
    let pvBuff = material.pvK.yzw * pvL;
    albedo = mix(albedo, mix(pvBuff, albedo, material.pvK.x), pvCrown);
  }
`,
    },
  },
};

/** #8E8A7E (linear) / its luma: the buff hue of the pier crowns. */
const PIER_BUFF: [number, number, number] = [1.062, 1.0, 0.822];

/** Overlook pier / field walls: the arch's stone; `dry` = dry-stone walls (deep mossy joints, more moss on the copes). */
export function makeArchFieldStone(label: string, geo: Geometry3D, dry: boolean): Material3D {
  const m = makePbrTriplanar({
    label,
    texA: sliceTex('stoneA'),
    texB: sliceTex('stoneB'),
    scale: dry ? 0.9 : 0.75,
    sharpness: 6,
    aoStrength: 1.0,
    grade: { sat: 0.45, value: 1.0, contrast: 0.85 },
    // pier (r2/r3): top moss kept to the stone's cracks (height bias 1.3 -> 2.2, amount 0.55 -> 0.4), more in the
    // block-scale crevices (0.3 -> 0.5)
    moss: { amount: dry ? 0.75 : 0.4, color: 0x7a8c3c, upStart: 0.45, upEnd: 0.85, heightBias: dry ? 1.3 : 2.2, noiseScale: 1.6 },
    detail: { freq: 4.7, strength: 0.25, fadeNear: 3, fadeFar: 9 },
    vc: { mode: 'tone', ref: vcLumaPct(geo, 0.9, 0.55), detail: 0.75, hueK: 0.1 },
    wear: { weather: 0.22, weatherFreq: 0.6, edge: 0.25, edgeCurv: [10, 40], crevMoss: dry ? 0.6 : 0.5, groove: 0.5 },
    pom: { depth: 0.018, fadeNear: 10, fadeFar: 20, sun: SLICE_SUN_DIR },
    vertexColors: true,
    family: 'stone',
    outline: true,
    ...(dry ? {} : { preBits: [archPierCrownBit] }),
  });
  // crown chroma kept (pbr-8's path crowns keep 0.15; the pier keeps a little more of its toon life)
  if (!dry) m.data.pvK = [0.25, ...PIER_BUFF];
  return m;
}

/**
 * After the base colour (signpost label faces, r2, Neon w8 r2): a faint horizontal wood-grain bump from rough_wood
 * (normal 0.45, roughness 0.78). The boards hang in the tree shade, where a bump alone does not read, so the cream
 * paint also takes the wood's grain value (its luminance / mean, r3) and a warmer cream; the ink letters stay. UVs:
 * u 0..1 along the plank (~0.85 m), v 1/3 atlas row per label (~0.17 m); the wood sets run their grain along v, so the
 * board's u goes to v.
 */
const archLabelGrainBit: ShaderBit = {
  name: 'archLabelGrain',
  textures: ['slA', 'slB'],
  bindings: { material: { slK: 'vec4<f32>', slK2: 'vec4<f32>' } },
  gpu: {
    fragment: {
      material: /* wgsl */ `
  {
    let slUv = vec2<f32>(input.vUV.y * 0.5, input.vUV.x * 0.85) * material.slK.x + vec2<f32>(0.37, 0.11);
    let slTa = sampleSlA(slUv);
    let slTb = sampleSlB(slUv);
    let slP = input.vPosition;
    let slN0 = normalize(normal);
    // cotangent frame from screen derivatives (as archUv.ts); GL green = image up = -v
    let slDp1 = dpdx(slP);
    let slDp2 = dpdy(slP);
    let slDuv1 = dpdx(slUv);
    let slDuv2 = dpdy(slUv);
    let slDp2p = cross(slDp2, slN0);
    let slDp1p = cross(slN0, slDp1);
    let slT = slDp2p * slDuv1.x + slDp1p * slDuv2.x;
    let slB = slDp2p * slDuv1.y + slDp1p * slDuv2.y;
    let slInv = inverseSqrt(max(max(dot(slT, slT), dot(slB, slB)), 1e-20));
    let slXy = (slTb.xy * 2.0 - 1.0) * material.slK.z;
    let slTn = vec3<f32>(slXy, sqrt(max(1.0 - dot(slXy, slXy), 0.05)));
    var slNm = normalize(slT * slInv * slTn.x - slB * slInv * slTn.y + slN0 * slTn.z);
    let slEye = normalize(camera.uCameraPosition.xyz - slP);
    slNm = normalize(slNm + slEye * max(0.05 - dot(slNm, slEye), 0.0));
    normal = slNm;
    specularNormal = normal;
    let slW = vec3<f32>(0.2126, 0.7152, 0.0722);
    let slPaint = smoothstep(0.12, 0.35, dot(albedo, slW));
    let slG = clamp(dot(pow(max(slTa.rgb, vec3<f32>(0.0)), vec3<f32>(2.2)), slW) * material.slK2.x, 0.35, 1.7);
    albedo *= mix(vec3<f32>(1.0), material.slK2.yzw, slPaint);
    albedo *= mix(1.0, slG, material.slK.w * slPaint);
    let slMx = max(albedo.r, max(albedo.g, albedo.b));
    albedo *= min(1.0, 0.8 / max(slMx, 1e-4));
    roughness = clamp(material.slK.y + (slTb.z - 0.5) * 0.1, 0.045, 1.0);
  }
`,
    },
  },
};

/** Signpost label faces: the painted canvas atlas on slice PBR (lit as the timber), a horizontal grain bump. */
export function makeArchSignLabels(atlas: Texture): Material3D {
  const m = new Material3D({
    label: 'signpost-labels',
    baseColor: 0xffffff,
    baseColorTexture: atlas,
    roughness: 0.78,
    metallic: 0,
    vertexColors: false,
    extraBits: [archLabelGrainBit, pbrLightGiBit],
    textures: { slA: archTex('woodA'), slB: archTex('woodB') },
  });
  // repeats per metre, roughness, normal strength, paint grain value; 1 / the wood's mean luminance, warm cream tint
  const mean = texMeanLin(archTex('woodA'));
  m.data.slK = [1.3, 0.78, 0.45, 0.3];
  m.data.slK2 = [mean > 0 ? 1 / mean : 5, 1.0, 0.93, 0.8];
  applyPbrLight(m);
  probeMaterial(m as never, 'meadow', 'bark');
  return m;
}
