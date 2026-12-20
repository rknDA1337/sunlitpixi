import { Geometry3D, getAttributeData } from '@pixi/3d';
import type { Material3D, ShaderBit } from '@pixi/3d';
import { SLICE_SUN_DIR } from './sliceLook';
import { sliceTex } from './texLoad';
import { makePbrTriplanar } from './triplanar';
import { vcLumaPct } from './vcRef';
import { archTex } from './archTex';
import { SLICE_BARK_REF } from './sliceHooks';
import { writeArchGround, archGroundBit, type GroundPlane } from './archMill';

/**
 * Slice camp materials (owner: arch-8, wave 8; `?slice=1` only, called from camp.ts behind SLICE.on).
 * The GLB has no UVs and camp_hard mixes the ring stones, ash and iron with the logs, stump and firewood, so the slice
 * splits camp_hard by COLOR_0 (islands: grey -> stone, warm -> wood; +1 opaque, +1 shadow, +1 outline draw) and gives
 * each part pbr-8's triplanar with the 'tone' rule (the toon colours stay, the texture adds the detail):
 * - stone: the portal arch's Rock043L (one masonry family across the meadow), a damp sooty foot;
 * - wood: the trees' willow bark (charred, pale cut ends and bark all from COLOR_0);
 * - cloth (bedroll, blanket, pack): the windmill sails' hessian canvas, split between leather and wool (lower value
 *   and saturation): keyCampCloth keys COLOR_0 alpha by island (wool 1: bedroll, blanket, pillow, blanket rolls;
 *   leather 0.5: the pack body, flap, pocket and every strap; hardware 0: the brass buckles, the iron cup) and
 *   archCampClothBit grades them (wool matt, darker, less saturated; leather without the weave, pebble grain, waxed
 *   roughness; hardware metallic). Same mesh, 0 extra draws.
 * The copper pot + lid and the iron bail + axe head move to the stone part with COLOR_0 alpha 0.5 (the split's key):
 * archCampMetalBit turns them metallic (Neon w8 r1: metal 0.92, roughness ~0.26); the pot's sooty base stays dull.
 * The fire light post bit from camp.ts rides on all three. Any failure returns null (the caller keeps the toon camp).
 */
export interface ArchCampPart {
  label: string;
  geometry: Geometry3D;
  material: Material3D;
}

const MOSS = 0x7a8c3c;

/** Linear-RGB island saturation (1 - min / max) from which an island is wood (logs ~0.82, char 0.72; stones 0.16-0.32). */
const WOOD_SAT = 0.33;
/** The pot assembly (tools/blender/landmarks/camp.py KX, KY = 0.66, -0.52 -> glTF x, z = 0.66, 0.52), camp local. */
const POT_XZ = [0.66, 0.52] as const;

/** The pack (camp.py PX, PY = -0.1, 0.92 -> glTF x, z = -0.1, -0.92; it leans back onto the log), camp local, radius. */
const PACK_XZ = [-0.05, -0.75, 0.5] as const;

/**
 * camp_cloth with the r5 material key in COLOR_0 alpha (1 wool, 0.5 leather, 0 hardware), by island (welded by
 * position, as splitCampHard). Island mean colour (display sRGB): hardware = brass (hue 36-52 deg, sat > 0.55) or iron
 * (sat < 0.2, blue >= red, luma < 0.42); leather = tan / brown (hue 15-42 deg, sat 0.25-0.52) inside the pack, or any
 * dark brown (luma < 0.3: the straps); the rest is wool.
 */
export function keyCampCloth(geo: Geometry3D): { geometry: Geometry3D; counts: [number, number, number] } | null {
  const pos = getAttributeData(geo, 'aPosition', 3);
  const nrm = getAttributeData(geo, 'aNormal', 3);
  const col = getAttributeData(geo, 'aColor', 4);
  const idx = geo.indices as ArrayLike<number> | undefined;
  if (!idx || col.length / 4 !== pos.length / 3) return null;
  const n = pos.length / 3;
  const par = new Int32Array(n);
  for (let i = 0; i < n; i++) par[i] = i;
  const find = (i: number): number => {
    while (par[i] !== i) {
      par[i] = par[par[i]];
      i = par[i];
    }
    return i;
  };
  const seen = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    const key = `${Math.round(pos[i * 3] * 1e4)},${Math.round(pos[i * 3 + 1] * 1e4)},${Math.round(pos[i * 3 + 2] * 1e4)}`;
    const j = seen.get(key);
    if (j === undefined) seen.set(key, i);
    else par[find(i)] = find(j);
  }
  for (let t = 0; t < idx.length; t += 3) {
    const a = find(idx[t]);
    par[find(idx[t + 1])] = a;
    par[find(idx[t + 2])] = a;
  }
  const acc = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    let a = acc.get(r);
    if (!a) acc.set(r, (a = [0, 0, 0, 0, 0, 0]));
    a[0] += col[i * 4];
    a[1] += col[i * 4 + 1];
    a[2] += col[i * 4 + 2];
    a[3] += pos[i * 3];
    a[4] += pos[i * 3 + 2];
    a[5]++;
  }
  const srgb = (v: number): number => (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055);
  const keyOf = new Map<number, number>();
  const counts: [number, number, number] = [0, 0, 0];
  for (const [r, a] of acc) {
    const [cr, cg, cb] = [srgb(a[0] / a[5]), srgb(a[1] / a[5]), srgb(a[2] / a[5])];
    const mx = Math.max(cr, cg, cb);
    const mn = Math.min(cr, cg, cb);
    const l = (mx + mn) / 2;
    const d = mx - mn;
    const sat = d < 1e-6 ? 0 : d / (1 - Math.abs(2 * l - 1));
    let hue = 0;
    if (d > 1e-6) {
      if (mx === cr) hue = 60 * (((cg - cb) / d + 6) % 6);
      else if (mx === cg) hue = 60 * ((cb - cr) / d + 2);
      else hue = 60 * ((cr - cg) / d + 4);
    }
    const luma = 0.2126 * cr + 0.7152 * cg + 0.0722 * cb;
    const inPack = Math.hypot(a[3] / a[5] - PACK_XZ[0], a[4] / a[5] - PACK_XZ[1]) < PACK_XZ[2];
    const brass = hue >= 36 && hue <= 52 && sat > 0.55;
    const iron = sat < 0.2 && cb >= cr && luma < 0.42;
    const brown = hue >= 15 && hue <= 42 && sat >= 0.25 && sat <= 0.52;
    const k = brass || iron ? 0 : brown && (inPack || luma < 0.3) ? 0.5 : 1;
    keyOf.set(r, k);
    counts[k === 1 ? 0 : k === 0.5 ? 1 : 2]++;
  }
  const c = Float32Array.from(col);
  for (let i = 0; i < n; i++) c[i * 4 + 3] = keyOf.get(find(i)) ?? 1;
  const geometry = new Geometry3D({
    positions: Float32Array.from(pos),
    normals: Float32Array.from(nrm),
    colors: c,
    indices: idx instanceof Uint32Array || n > 65535 ? Uint32Array.from(idx) : Uint16Array.from(idx),
  });
  return { geometry, counts };
}

/**
 * r5 cloth grade by the COLOR_0 alpha key (after the triplanar, before the light): wool (1) keeps the weave, lower value
 * and saturation, matt; leather (0.5) drops the weave (the vertex colour, the geometric normal) for a pebble grain,
 * creases and a waxed roughness, darker and less saturated; hardware (0) metallic brass / iron.
 * ccWool (value, saturation, roughness floor, -), ccLea (value, saturation, roughness lo, hi), ccLea2 (grain normal,
 * grain albedo, weave flatten, grain cells per m), ccHard (metallic, roughness, value, saturation).
 */
export const archCampClothBit: ShaderBit = {
  name: 'archCampCloth',
  bindings: { material: { ccWool: 'vec4<f32>', ccLea: 'vec4<f32>', ccLea2: 'vec4<f32>', ccHard: 'vec4<f32>' } },
  gpu: {
    header: /* wgsl */ `
fn ccHash3(p: vec3<f32>) -> f32 {
  var q = fract(p * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
fn ccNoise3(p: vec3<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let a = mix(mix(ccHash3(i), ccHash3(i + vec3<f32>(1.0, 0.0, 0.0)), u.x),
              mix(ccHash3(i + vec3<f32>(0.0, 1.0, 0.0)), ccHash3(i + vec3<f32>(1.0, 1.0, 0.0)), u.x), u.y);
  let b = mix(mix(ccHash3(i + vec3<f32>(0.0, 0.0, 1.0)), ccHash3(i + vec3<f32>(1.0, 0.0, 1.0)), u.x),
              mix(ccHash3(i + vec3<f32>(0.0, 1.0, 1.0)), ccHash3(i + vec3<f32>(1.0, 1.0, 1.0)), u.x), u.y);
  return mix(a, b, u.z);
}
`,
    fragment: {
      material: /* wgsl */ `
  {
    let ccA = input.vColor.a;
    let ccWool = smoothstep(0.75, 0.95, ccA);
    let ccHard = 1.0 - smoothstep(0.15, 0.35, ccA);
    let ccLea = (1.0 - ccWool) * (1.0 - ccHard);
    let ccW3 = vec3<f32>(0.2126, 0.7152, 0.0722);
    let ccP = input.vPosition.xyz;
    let ccD = distance(camera.uCameraPosition.xyz, ccP);
    // wool: the weave stays; lower value and saturation, matt
    let ccWl = dot(albedo, ccW3);
    let ccWoolAlb = max(mix(vec3<f32>(ccWl), albedo, material.ccWool.y), vec3<f32>(0.0)) * material.ccWool.x;
    // leather: the vertex colour (no weave), pebble grain + soft creases, darker and less saturated, waxed
    let ccVc = input.vColor.rgb;
    let ccVl = dot(ccVc, ccW3);
    let ccGf = material.ccLea2.w;
    let ccGrain = ccNoise3(ccP * ccGf) * 0.6 + ccNoise3(ccP * ccGf * 2.3 + vec3<f32>(3.1, 7.7, 1.3)) * 0.4;
    let ccCrease = ccNoise3(ccP * 9.0 + vec3<f32>(5.3, 1.1, 8.2));
    let ccNear = 1.0 - smoothstep(3.0, 9.0, ccD);
    var ccLeaAlb = max(mix(vec3<f32>(ccVl), ccVc, material.ccLea.y), vec3<f32>(0.0)) * material.ccLea.x;
    ccLeaAlb *= 1.0 + material.ccLea2.y * ((ccGrain - 0.5) * ccNear - smoothstep(0.55, 0.8, ccCrease) * 0.6);
    let ccG = vec3<f32>(ccNoise3(ccP * ccGf + vec3<f32>(17.1, 0.0, 0.0)), ccNoise3(ccP * ccGf + vec3<f32>(0.0, 33.7, 0.0)),
      ccNoise3(ccP * ccGf + vec3<f32>(0.0, 0.0, 51.3))) - vec3<f32>(0.5);
    let ccN0 = normalize(input.vNormal);
    var ccLeaN = normalize(mix(normal, ccN0, material.ccLea2.z));
    ccLeaN = normalize(ccLeaN + (ccG - ccLeaN * dot(ccG, ccLeaN)) * material.ccLea2.x * ccNear);
    let ccLeaR = mix(material.ccLea.z, material.ccLea.w, ccNoise3(ccP * 3.0 + vec3<f32>(2.2, 4.4, 6.6)));
    // hardware: the vertex colour, metallic
    let ccHl = dot(ccVc, ccW3);
    let ccHardAlb = max(mix(vec3<f32>(ccHl), ccVc, material.ccHard.w), vec3<f32>(0.0)) * material.ccHard.z;
    albedo = ccWoolAlb * ccWool + ccLeaAlb * ccLea + ccHardAlb * ccHard;
    roughness = clamp(max(roughness, material.ccWool.z) * ccWool + ccLeaR * ccLea + material.ccHard.y * ccHard, 0.045, 1.0);
    normal = normalize(normal * ccWool + ccLeaN * ccLea + mix(normal, ccN0, 0.85) * ccHard);
    specularNormal = normal;
    metallic = material.ccHard.x * ccHard;
    // the engine derives fresnelF0 before extraBits: re-derive it (as archCampMetalBit)
    fresnelF0 = mix(vec3<f32>(0.04), albedo, metallic);
    alpha = 1.0;
  }
`,
    },
  },
};

/** Metal key: copper (warm, saturated) / iron (cool) on the alpha-0.5 islands; their sooty parts stay dielectric. */
export const archCampMetalBit: ShaderBit = {
  name: 'archCampMetal',
  bindings: { material: { ckMetal: 'vec4<f32>' } },
  gpu: {
    fragment: {
      material: /* wgsl */ `
  {
    let ckC = input.vColor;
    let ckK = 1.0 - smoothstep(0.6, 0.9, ckC.a);
    let ckMx = max(ckC.r, max(ckC.g, ckC.b));
    let ckSat = 1.0 - min(ckC.r, min(ckC.g, ckC.b)) / max(ckMx, 1e-3);
    let ckCu = smoothstep(0.6, 0.8, ckSat) * smoothstep(0.08, 0.16, ckMx);
    let ckFe = step(ckC.r, ckC.b);
    let ckM = ckK * max(ckCu, ckFe);
    metallic = ckM * material.ckMetal.x;
    roughness = clamp(mix(roughness, mix(material.ckMetal.z, material.ckMetal.y, ckFe), ckM), 0.045, 1.0);
    // the engine derives fresnelF0 before extraBits: re-derive it, or the metal shades like a dielectric (pbrMetal.ts)
    fresnelF0 = mix(vec3<f32>(0.04), albedo, metallic);
    alpha = 1.0;
  }
`,
    },
  },
};

/**
 * Splits camp_hard (positions, normals, COLOR_0, indices) by object: vertices welded by position (the exporter splits
 * them at hard edges), islands by shared vertices. Warm islands (mean saturation >= WOOD_SAT) -> `warm`, the rest ->
 * `grey`; the pot assembly's copper islands and the raised iron islands go to `grey` with COLOR_0 alpha 0.5.
 */
export function splitCampHard(geo: Geometry3D): { grey: Geometry3D; warm: Geometry3D } | null {
  const pos = getAttributeData(geo, 'aPosition', 3);
  const nrm = getAttributeData(geo, 'aNormal', 3);
  const col = getAttributeData(geo, 'aColor', 4);
  const idx = geo.indices as ArrayLike<number> | undefined;
  if (!idx || col.length / 4 !== pos.length / 3) return null;
  const n = pos.length / 3;
  const par = new Int32Array(n);
  for (let i = 0; i < n; i++) par[i] = i;
  const find = (i: number): number => {
    while (par[i] !== i) {
      par[i] = par[par[i]];
      i = par[i];
    }
    return i;
  };
  const seen = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    const key = `${Math.round(pos[i * 3] * 1e4)},${Math.round(pos[i * 3 + 1] * 1e4)},${Math.round(pos[i * 3 + 2] * 1e4)}`;
    const j = seen.get(key);
    if (j === undefined) seen.set(key, i);
    else par[find(i)] = find(j);
  }
  for (let t = 0; t < idx.length; t += 3) {
    const a = find(idx[t]);
    const b = find(idx[t + 1]);
    const c = find(idx[t + 2]);
    par[b] = a;
    par[find(c)] = a;
  }
  // per island: saturation, blue - red, centre (x, y, z) sums
  const acc = new Float64Array(n * 5);
  const cnt = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const r = col[i * 4];
    const g = col[i * 4 + 1];
    const b = col[i * 4 + 2];
    const mx = Math.max(r, g, b);
    const k = find(i) * 5;
    acc[k] += mx > 1e-4 ? 1 - Math.min(r, g, b) / mx : 0;
    acc[k + 1] += b - r;
    acc[k + 2] += pos[i * 3];
    acc[k + 3] += pos[i * 3 + 1];
    acc[k + 4] += pos[i * 3 + 2];
    cnt[k / 5]++;
  }
  // 0 = stone, 1 = wood, 2 = metal (stone part, alpha key)
  const cls = new Int8Array(n).fill(-1);
  const classOf = (i: number): number => {
    const r = find(i);
    if (cls[r] >= 0) return cls[r];
    const c = cnt[r];
    const k = r * 5;
    const sat = acc[k] / c;
    const blue = acc[k + 1] / c;
    const cx = acc[k + 2] / c;
    const cy = acc[k + 3] / c;
    const cz = acc[k + 4] / c;
    const nearPot = Math.hypot(cx - POT_XZ[0], cz - POT_XZ[1]) < 0.25;
    const copper = nearPot && sat > 0.6;
    const iron = blue > 0 && cy > 0.3;
    cls[r] = copper || iron ? 2 : sat >= WOOD_SAT ? 1 : 0;
    return cls[r];
  };
  const isWarm = (i: number): boolean => classOf(i) === 1;
  const build = (want: boolean): Geometry3D | null => {
    const remap = new Int32Array(n).fill(-1);
    const p: number[] = [];
    const nn: number[] = [];
    const cc: number[] = [];
    const ii: number[] = [];
    for (let t = 0; t < idx.length; t += 3) {
      if (isWarm(idx[t]) !== want) continue;
      for (let k = 0; k < 3; k++) {
        const v = idx[t + k];
        if (remap[v] < 0) {
          remap[v] = p.length / 3;
          p.push(pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]);
          nn.push(nrm[v * 3], nrm[v * 3 + 1], nrm[v * 3 + 2]);
          cc.push(col[v * 4], col[v * 4 + 1], col[v * 4 + 2], classOf(v) === 2 ? 0.5 : col[v * 4 + 3]);
        }
        ii.push(remap[v]);
      }
    }
    if (ii.length === 0) return null;
    const vc = p.length / 3;
    return new Geometry3D({
      positions: new Float32Array(p),
      normals: new Float32Array(nn),
      colors: new Float32Array(cc),
      indices: vc > 65535 ? new Uint32Array(ii) : new Uint16Array(ii),
    });
  };
  const grey = build(false);
  const warm = build(true);
  return grey && warm ? { grey, warm } : null;
}

/** Returns null when anything fails (the caller keeps the toon camp). */
export function makeArchCampParts(hard: Geometry3D, cloth: Geometry3D, postBits: ShaderBit[], ground: GroundPlane): ArchCampPart[] | null {
  try {
    return buildParts(hard, cloth, postBits, ground);
  } catch (e) {
    console.warn('[archCamp] slice camp failed, toon camp kept:', e);
    return null;
  }
}

function buildParts(hard: Geometry3D, cloth: Geometry3D, postBits: ShaderBit[], ground: GroundPlane): ArchCampPart[] | null {
  const split = splitCampHard(hard);
  if (!split) return null;
  const stone = makePbrTriplanar({
    label: 'camp_hard',
    texA: sliceTex('stoneA'),
    texB: sliceTex('stoneB'),
    scale: 1.1,
    sharpness: 6,
    aoStrength: 1.0,
    grade: { sat: 0.45, value: 1.0, contrast: 0.85 },
    moss: { amount: 0.3, color: MOSS, upStart: 0.5, upEnd: 0.9, heightBias: 1.2, noiseScale: 2.2 },
    vc: { mode: 'tone', ref: vcLumaPct(split.grey, 0.9, 0.5), detail: 0.75, hueK: 0.1 },
    wear: { weather: 0.2, weatherFreq: 1.2, edge: 0.25, edgeCurv: [14, 60], crevMoss: 0.25, groove: 0.45 },
    pom: { depth: 0.014, fadeNear: 6, fadeFar: 12, sun: SLICE_SUN_DIR },
    vertexColors: true,
    family: 'stone',
    outline: true,
    extraBits: [archGroundBit, archCampMetalBit],
    postBits,
  });
  // metallic, iron roughness, copper roughness (Neon w8 r1: 0.92 / ~0.26)
  stone.data.ckMetal = [0.92, 0.3, 0.26, 0];
  // Neon w8 r2: a damp root band 0-35 cm (albedo x0.78). Moss 0.6, not 0.8: the ring stones (~0.25 m) sit by the fire,
  // so they read sooty and damp more than mossy. The pot and the iron (metal key) stay clean.
  writeArchGround(stone, ground, { ramp: 0.35, dark: 0.78, moss: 0.6, keepMetal: true, hold: 0.4 });
  const wood = makePbrTriplanar({
    label: 'camp_wood',
    texA: sliceTex('barkA'),
    texB: sliceTex('barkB'),
    scale: 1.2,
    sharpness: 3,
    normalStrength: 1.4,
    aoStrength: 1.0,
    grade: { sat: 0.3, value: 1.0 },
    moss: { amount: 0.25, color: MOSS, upStart: 0.4, upEnd: 0.85, heightBias: 1.5, noiseScale: 2.4 },
    vc: { mode: 'tone', ref: Math.max(SLICE_BARK_REF, vcLumaPct(split.warm, 0.9, 0.3)), detail: 0.85, hueK: 0.1, sat: 0.85 },
    wear: { weather: 0.12, weatherFreq: 1.1, edge: 0.2, edgeCurv: [20, 70], groove: 0.5 },
    vertexColors: true,
    family: 'bark',
    outline: true,
    postBits,
  });
  const keyed = keyCampCloth(cloth);
  if (!keyed) return null;
  // proof: islands per key [wool, leather, hardware] (camp.glb today: 5 / 7 / 5)
  (globalThis as unknown as Record<string, unknown>).__archCampCloth = keyed.counts;
  const canvas = makePbrTriplanar({
    label: 'camp_cloth',
    texA: archTex('clothA'),
    texB: archTex('clothB'),
    scale: 2.2,
    sharpness: 4,
    normalStrength: 0.9,
    aoStrength: 0.7,
    roughAdd: 0.3,
    grade: { sat: 0.4, value: 1.0, contrast: 1.0 },
    moss: { amount: 0 },
    vc: { mode: 'tone', ref: vcLumaPct(cloth, 0.9, 0.5), detail: 0.6, hueK: 0.05, sat: 1.0 },
    wear: { weather: 0.1, weatherFreq: 1.4, groove: 0.3 },
    vertexColors: true,
    family: 'stone',
    outline: true,
    extraBits: [archCampClothBit],
    postBits,
  });
  // r5: wool value 0.8 / saturation 0.7, matt; leather value 0.66 / saturation 0.9, roughness 0.72-0.88 (r5b: 0.7 sat and
  // 0.48-0.66 read slate grey with a sky sheen on the shaded side, shots/arch8/g2); hardware brass / iron
  canvas.data.ccWool = [0.8, 0.7, 0.92, 0];
  canvas.data.ccLea = [0.66, 0.9, 0.72, 0.88];
  canvas.data.ccLea2 = [0.22, 0.12, 0.85, 70];
  canvas.data.ccHard = [0.85, 0.36, 0.8, 0.75];
  return [
    { label: 'camp_hard', geometry: split.grey, material: stone },
    { label: 'camp_wood', geometry: split.warm, material: wood },
    { label: 'camp_cloth', geometry: keyed.geometry, material: canvas },
  ];
}
