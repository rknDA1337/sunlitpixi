import { FlatMaterial, Geometry3D, Material3D, PlaneGeometry, type ShaderBit } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { Texture } from 'pixi.js';
import { PROBE_TOON_WGSL, probeMaterial } from '../gi/probes/probeLook';
import { registerLookTicker } from '../lookClock';
import { lin } from '../palette';

/**
 * Painted PBR (owner: pbr-8, wave 8, gated behind `SLICE.on`): the dielectric
 * twin of dng-8's pbrMetalBit for the vertex-painted creature props (the hero chest wood, the skeletons' bone and
 * shield wood). No textures: the chest lid and the bones move, and the kit's triplanar is world-space (it would swim).
 * - Albedo: COLOR_0 x baseColor, where baseColor = lin(target) / the main authored vertex colour, so the main colour
 *   lands on the target hue and every other authored colour (the chest's crimson panels, the eye sockets, the darker
 *   joints) keeps its relation to it.
 * - Light: the same units as the toon it replaces (celToonBit in the dungeon): the replaced toon stays the
 *   reference (as makeDngMetal does) and its zone fill (shadowTint, zGround, shadow saturation) is copied every look
 *   tick; GI probes; smooth point / spot pools (sqrt N.L, hue-preserving compression); the sun as the smoothed toon
 *   2-band key. What PBR adds: a GGX highlight from the braziers (roughness-driven, capped per light), a Fresnel
 *   sheen of the painted environment along the reflection vector (replaces the toon's crisp rim), and crevice
 *   occlusion from the vertex value (the darker authored joints also lose fill and sheen). The toon soft cap
 *   (knee 0.92, ceiling 1.12) keeps lit surfaces under the bloom knee; emissive is added after it.
 * - pbrLight is not used here: its pool reads the albedo at luminance <= 0.35 (meadow fireflies), which would halve
 *   the bone under the braziers.
 * Bindings: ppK (spec cap, spec gain, sheen gain, shadow saturation), ppFill / ppGround (the reference's fill),
 * ppCav (crevice amount, reference luma, highlight cap (HDR), crevice share on the direct pools), ppCv (x = albedo
 * crevice exponent: the vertex value drop also darkens the albedo, so it survives a value floor after the lobe, e.g. the
 * skeletons' localColorBit; 0 = off; y = glaze, the highlight share past the soft cap), zGi (probeMaterial), ptA (declared so the GI probe bake takes it as
 * the toon it replaces, as pbrMetalBit does).
 */
export const paintedPbrBit: ShaderBit = {
  name: 'pbrPainted',
  textures: ['giProbe'],
  bindings: {
    material: {
      ppK: 'vec4<f32>',
      ppFill: 'vec4<f32>',
      ppGround: 'vec4<f32>',
      ppCav: 'vec4<f32>',
      ppCv: 'vec4<f32>',
      zGi: 'vec4<f32>',
      ptA: 'vec4<f32>',
    },
  },
  gpu: {
    header: PROBE_TOON_WGSL,
    fragment: {
      // after the engine's material slot: albedo = COLOR_0 x baseColor (the hue ratio); metallic stays 0 (F0 0.04)
      material: /* wgsl */ `
  var ppCrev = 1.0;
  {
    let ppVc = dot(albedo, vec3<f32>(0.2126, 0.7152, 0.0722)) / max(material.ppCav.y, 1e-3);
    ppCrev = mix(1.0, clamp(ppVc, 0.0, 1.0), material.ppCav.x);
    occlusion *= ppCrev;
    albedo *= select(1.0, pow(clamp(ppVc, 0.02, 1.0), material.ppCv.x), material.ppCv.x > 0.0);
    roughness = clamp(roughness, 0.045, 1.0);
  }
`,
      lobePreLighting: /* wgsl */ `
  var ppPt = vec3<f32>(0.0);
  var ppSun = vec3<f32>(0.0);
  var ppSunW = 0.0;
  var ppSpec = vec3<f32>(0.0);
  let ppPrev = directLight;
`,
      lobePerLight: /* wgsl */ `
    {
      // this bit owns the light: undo the lobe's add (no huge GGX term ever enters directLight)
      directLight = ppPrev;
      let ppLc = light.color * min(attenuation, 16.0) * shadow;
      let ppN = clamp(nDotL, 0.0, 1.0);
      if (light.kind == LIGHT_DIRECTIONAL) {
        let ppKey = (0.58 * smoothstep(0.0, 0.15, ppN) + 0.42 * smoothstep(0.2, 0.6, ppN)) * shadow;
        ppSun += light.color * ppKey;
        ppSunW += ppKey;
      } else {
        ppPt += ppLc * sqrt(ppN);
      }
      ppSpec += min(specular, vec3<f32>(material.ppK.x)) * ppLc * ppN;
    }
`,
      lobePostLighting: /* wgsl */ `
  {
    let ppGi = giProbeToon(input.vPosition.xyz, normal, material.zGi);
    let ppHasFill = material.ppFill.w > 0.0;
    let ppSky = select(vec3<f32>(0.28, 0.354, 0.797), material.ppFill.rgb, ppHasFill);
    let ppStr = select(0.62, material.ppFill.w, ppHasFill);
    let ppGround = select(ppSky * 0.55, material.ppGround.rgb, material.ppGround.w > 0.0);
    let ppUp = clamp(normal.y * 0.5 + 0.5, 0.0, 1.0);
    let ppFillC = mix(ppGround, ppSky, ppUp) * ppStr * ppGi.w;
    let ppLuma = dot(albedo, vec3<f32>(0.2126, 0.7152, 0.0722));
    let ppShAlb = max(mix(vec3<f32>(ppLuma), albedo, 1.0 + material.ppK.w), vec3<f32>(0.0));
    let ppW = clamp(ppSunW, 0.0, 1.0);
    var ppCol = (ppShAlb * ppFillC * (1.0 - ppW) + ppShAlb * ppGi.rgb * (1.0 - 0.5 * ppW)) * occlusion + albedo * ppSun;
    let ppPMax = max(ppPt.r, max(ppPt.g, ppPt.b));
    // crevice darkening on the direct pools too (ppCav.w): the darker authored joints read as joints under the braziers
    ppCol += albedo * ppPt / (1.0 + ppPMax * 0.45) * mix(1.0, ppCrev, material.ppCav.w);
    // the painted environment along the reflection vector (ground below the horizon, sky fill above), Fresnel-weighted
    let ppRv = reflect(-viewDir, normal);
    let ppRu = smoothstep(0.3, 0.7, clamp(ppRv.y * 0.5 + 0.5, 0.0, 1.0));
    let ppEnv = mix(ppGround, ppSky, ppRu) * ppStr * ppGi.w + ppGi.rgb;
    let ppFv = exp2((-5.55473 * nDotV - 6.98316) * nDotV);
    ppCol += ppEnv * ((0.04 + 0.96 * ppFv) * (1.0 - 0.7 * roughness)) * occlusion * material.ppK.z;
    // the highlight is capped in absolute terms (ppCav.z): in the ink-picture trailer frames (trailer29) a stronger
    // highlight passes the finale's warm selective key and paints a colour patch on the lid
    let ppHs = ppSpec * material.ppK.y;
    let ppHp = max(ppHs.r, max(ppHs.g, ppHs.b));
    let ppHc = ppHs * min(1.0, material.ppCav.z / max(ppHp, 1e-5));
    // glaze (ppCv.y, default 0): that share of the capped highlight skips the soft cap below, so a glossy highlight on a
    // bright painted colour stays pale (the cap keeps the hue: on an orange shell it would paint an orange patch)
    let ppGlz = ppHc * material.ppCv.y;
    ppCol += ppHc - ppGlz;
    let ppPeak = max(ppCol.r, max(ppCol.g, ppCol.b));
    let ppX = max(ppPeak - 0.92, 0.0) / 0.2;
    let ppMapped = select(ppPeak, 0.92 + 0.2 * ppX / (1.0 + ppX), ppPeak > 0.92);
    finalColor = min(max(ppCol * (ppMapped / max(ppPeak, 1e-5)) + ppGlz + emissive, vec3<f32>(0.0)), vec3<f32>(4.0));
  }
`,
    },
  },
};

export interface PaintedPbrOptions {
  /**
   * the main authored COLOR_0 (linear) and the target (sRGB hex): albedo = COLOR_0 x lin(to) / from. Without `to` the
   * painted colours stay as authored (albedo = COLOR_0) and the crevice reference is `ref` (else luma(from)).
   */
  from: readonly [number, number, number];
  to?: number;
  /** crevice reference luminance (linear) when `to` is absent, e.g. vcLumaPct(geometry, 0.9) for a painted gradient */
  ref?: number;
  /** GI probe zone (default 'dungeon') */
  zone?: 'meadow' | 'dungeon';
  /**
   * without `to`: a value gain on the authored colours (albedo = COLOR_0 x gain; the crevice reference scales with
   * it). The PBR Lambert falls off where the toon's lit band stays flat, so a sunlit painted twin needs ~1.1 to keep
   * the toon's value (snails, wave 8). Default 1.
   */
  gain?: number;
  roughness: number;
  /** GGX highlight gain (toon light units: x pi) and the per-light cap of the GGX term */
  spec?: number;
  specCap?: number;
  /** Fresnel sheen of the painted environment (0 = off) */
  sheen?: number;
  /** 0..1: the authored value drop (COLOR_0 luma / the main colour's) also occludes the fill and the sheen */
  crevice?: number;
  /** the highest GGX highlight (HDR, after the gain); default 0.1 (trailer29 selective key) */
  highlightMax?: number;
  /** 0..1: how much of the crevice darkening also applies to the direct point / spot pools (default 0) */
  creviceDirect?: number;
  /** exponent: the authored value drop also darkens the albedo (albedo x drop^k; survives a value floor; default 0 = off) */
  albedoCrevice?: number;
  /**
   * 0..1: the share of the capped highlight added after the soft cap (default 0 = off, the old frame bit for bit): a
   * glazed shell keeps a pale highlight. Peak <= 1.12 + glaze x highlightMax (keep it <= ~1.55, bloom threshold 2.0).
   */
  glaze?: number;
}

/** Wave 8 item 7 values (lead 02:2x, Neon j2); `from` = the most common COLOR_0 of the GLB part (linear). */
export const PAINTED = {
  chestWood: { from: [0.18, 0.07, 0.02], to: 0x6a3b1a, roughness: 0.56, crevice: 0.3 },
  // (lead 03:2x: still read cartoon white at naveA -> ~10 % lower value, warm ivory, crevices. In the dim nave the
  // skeletons' local-keep value floor sets the bone value (p90 ~ floor x luma(to)); with SkeletonEntity BONE_KEEP_PBR
  // (floor 0.5, cool shadow 0.1) #D2C8B2 reads ~9 % below r2 at naveA and warm (b/r 0.91 vs 1.03). The floor also
  // lifted the occlusion crevices back: albedoCrevice darkens the albedo itself (k 2: legs p10 -12 % vs off, sockets and
  // rib gaps read; A/B shots/pbr/w8g/skel5, skel6 sheetD)
  bone: { from: [0.86, 0.82, 0.72], to: 0xd2c8b2, roughness: 0.66, crevice: 0.8, creviceDirect: 0.6, albedoCrevice: 2 },
  shieldWood: { from: [0.44, 0.17, 0.05], to: 0x5c3b22, roughness: 0.62, crevice: 0.3 },
} as const satisfies Record<string, PaintedPbrOptions>;

/**
 * A painted PBR material in place of `ref` (a vertex-coloured dungeon toon from makeToon, kept as the reference:
 * its zone fill is copied every look tick). Outline on, as the toon families it replaces (the pass sets colour and
 * width). `postBits` follow the lobe (e.g. the skeletons' localColorBit).
 */
export function makePaintedPbr(ref: ToonMaterial, o: PaintedPbrOptions & { label: string; postBits?: ShaderBit[] }): Material3D {
  const m = new Material3D({
    label: o.label,
    baseColor: 0xffffff,
    vertexColors: true,
    metallic: 0,
    roughness: o.roughness,
    extraBits: [paintedPbrBit, ...(o.postBits ?? [])],
    passes: { outline: true },
  });
  const t = o.to === undefined ? null : lin(o.to);
  const bc = m.data.baseColor as unknown as Float32Array;
  const gain = o.gain ?? 1;
  for (let i = 0; i < 3; i++) bc[i] = t ? t[i] / Math.max(o.from[i], 1e-4) : gain;
  const f = o.from;
  const refL = t ? 0.2126 * t[0] + 0.7152 * t[1] + 0.0722 * t[2] : (o.ref ?? 0.2126 * f[0] + 0.7152 * f[1] + 0.0722 * f[2]) * gain;
  m.data.ppK = [o.specCap ?? 1, o.spec ?? Math.PI, o.sheen ?? 1, 0];
  m.data.ppCav = [o.crevice ?? 0, refL, o.highlightMax ?? 0.1, o.creviceDirect ?? 0];
  m.data.ppCv = [o.albedoCrevice ?? 0, o.glaze ?? 0, 0, 0];
  m.data.ptA = [1, 0, 0, 0];
  m.data.zGi = [0, 0, 0, 0];
  probeMaterial(m as never, o.zone ?? 'dungeon');
  const copy = (): void => {
    const rd = ref.data as unknown as Record<string, ArrayLike<number> | undefined>;
    const st = rd.shadowTint;
    const zg = rd.zGround;
    const zp = rd.zParams;
    m.data.ppFill = st ? [st[0], st[1], st[2], st[3]] : [0, 0, 0, 0];
    m.data.ppGround = zg ? [zg[0], zg[1], zg[2], zg[3]] : [0, 0, 0, 0];
    (m.data.ppK as number[])[3] = zp ? zp[2] : 0;
    m.update();
  };
  copy();
  registerLookTicker(copy);
  return m;
}

/**
 * Soft contact shadow under a prop (Neon j2: ~0.6 at the base): a blurred rounded rectangle on a floor plane.
 * `w` x `d` = the footprint (m); the plane is larger so the blur fades out inside it. Spread into a Mesh3D.
 */
export function makeContactShadow(w: number, d: number, opacity: number, y = 0.012) {
  const S = 256;
  const pad = 52;
  const c = document.createElement('canvas');
  c.width = S;
  c.height = S;
  const ctx = c.getContext('2d')!;
  ctx.filter = 'blur(20px)';
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.roundRect(pad, pad, S - 2 * pad, S - 2 * pad, 30);
  ctx.fill();
  const k = S / (S - 2 * pad);
  return {
    geometry: new PlaneGeometry({ width: w * k, height: d * k }),
    material: new FlatMaterial({
      label: 'contact-shadow',
      baseColor: 0x0a0c18,
      baseColorTexture: Texture.from(c),
      alphaMode: 'blend',
      alpha: opacity,
      doubleSided: true,
    }),
    position: { x: 0, y, z: 0 },
    rotation: { x: -Math.PI / 2, y: 0, z: 0 },
  };
}

/**
 * Soft round floor contact disc (lead 03:2x: the skeletons' hard 0.45 disc was hard to see at naveA): a horizontal quad
 * (no rotation needed, so it drops into a Mesh3D that today takes a flat cylinder) with a radial falloff texture.
 * `lift` (m) raises the quad inside its mesh: the nave floor top sits 0.065 m above the skeleton root (naveKit floorTop).
 */
export function makeSoftDisc(radius: number, opacity: number, lift = 0) {
  const S = 128;
  const c = document.createElement('canvas');
  c.width = S;
  c.height = S;
  const ctx = c.getContext('2d')!;
  const g = ctx.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.45, 'rgba(255,255,255,0.85)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, S, S);
  const r = radius;
  return {
    geometry: new Geometry3D({
      positions: new Float32Array([-r, lift, -r, r, lift, -r, r, lift, r, -r, lift, r]),
      normals: new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]),
      uvs: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
      indices: new Uint16Array([0, 2, 1, 0, 3, 2]),
    }),
    material: new FlatMaterial({
      label: 'soft-disc',
      baseColor: 0x0a0c18,
      baseColorTexture: Texture.from(c),
      alphaMode: 'blend',
      alpha: opacity,
      doubleSided: true,
    }),
  };
}
