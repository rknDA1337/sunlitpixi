import type { ShaderBit } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import type { Texture } from 'pixi.js';
import { SLICE } from './sliceFlag';
import { SLICE_SUN_DIR } from './sliceLook';
import { sliceTex } from './texLoad';
import { triplanarBit, writePbrTriplanar } from './triplanar';
import { POM12, POM12_LOOK } from './pom12Flag';

/**
 * Vista mountain relief (owner: light-8, wave 8 item 2; Neon round 1 §4.1). `?slice=1` only, `sliceVista=0` turns it
 * off (the toon ridges as shipped). The ridges stay ToonMaterial ('cliff', vertex colours, vistaHazeBit, no outline,
 * no shadow); three additions, each with its own amount in material data (run-time sweeps: the ridges are plain
 * labelled Mesh3D, `vista-ridge-{far,near,foot}`):
 *  1. relief: pbr-7b's triplanar kit bit, host 'toon', no POM, no micro detail (one variant: 6 samples), the granite
 *     set stoneA/B at 0.035 repeats / m (~29 m macro strata; Neon round 2), normal strength 1.1, no texture AO, 'tone' albedo (the ridge's
 *     vertex colour x the texture luminance ^ 0.4, no texture hue, kept subtle to avoid harsh crag banding).
 *     Relief light (sweep 3, 01:40: the relief normal itself flipped the toon bands of faces near the band edge, the
 *     sun is 3/4 behind the ridges, so the near ridge went grey and flat at any normal strength): the toon light keeps
 *     the geometry normal plus a small share of the relief normal (vrSnow2.w); the relief shades the albedo instead,
 *     as the sun + sky lambert ratio of the relief normal to the face, clamped (vrRelief), so a crag darkens or lifts
 *     its face but never flips its band.
 *  2. snow: the ridges' own vertex snow stays clean (the kit's 'tone' would speckle it with the rock texture: restore
 *     the vertex colour there), plus a noisy slope snow on ledges (n.y > ~0.6; the geometry normal, 35 % relief
 *     normal, so it stays calm) above each layer's altitude.
 *  3. Mie: a sun-aligned forward glow inside the haze lives in vistaHazeBit.ts (same flags; it imports only the light
 *     slice modules, so the kit's import chain cannot loop back into it).
 * Order in the ridge material: [vistaReliefSaveBit, kit bit, vistaSnowBit] (material slot) ... celToonBit ...
 * vistaHazeBit (end slot).
 * Data: vrSnow (slope amount, n.y start, altitude m, fbm gain), vrSnow2 (vertex snow luma lo, hi, protect, relief
 * normal share in the light), vrSnow3 (n.y end, fbm frequency /m, -, -), vrSnowCol (linear rgb, -), vrRelief (sun gain,
 * sky gain, min, max of the relief albedo ratio), vrFoot (valley shadow linear rgb, amount), vrFoot2 (full y, gone y).
 */
export const VISTA_RELIEF_ON = SLICE.on && SLICE.vista;
/**
 * (light-9, wave 9 item 2: targets the far-left spur in firefly hero and the dark cone behind the windsock in classic)
 * f_0091) `sliceVistaStrata=0` = the wave 8 ridges. Three additions: (a) the kit's strata stretch on the side planes, so
 * the granite reads as bedded strata, plus procedural strata bands (a lit lip over a darker undercut, dipping, fbm
 * warped) on the steep rock, sized to read at 200+ m (the texture's own relief is mip-filtered flat there); (b) gully
 * relief: the normal bent by the gradient of a vertically stretched fbm (couloirs, 10-20 m), and a fill relief term for
 * the shadow side (the sun is 3/4 behind the ridges, so the sun term is 0 there and those faces read flat): the bent
 * normal against a fill from the camera side, faded out where the sun lights the face, with its own clamp; (c) an
 * end-slot bit before vistaHazeBit: a cool valley mist (#7B96B8 summer / #9E8FA4 autumn) below each layer's mist height
 * with a ragged fbm top, then the vista haze once more so the total haze is x 1.18. Data: vrFill (gain, sun-side fade
 * width, shadow-side clamp min, max), vrStrata (band period m, amount, dip, warp m), vrStrata2 (gully bend, gully
 * frequency /m, vertical stretch, cavity shade), vrMist (linear rgb, amount), vrMist2 (full y, gone y, extra haze share, fbm
 * frequency /m).
 */
export const VISTA_STRATA_ON = VISTA_RELIEF_ON && SLICE.vistaStrata;

export type VistaLayer = 'far' | 'near' | 'foot';

function lin(hex: number): [number, number, number] {
  const f = (v: number): number => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  return [f(((hex >> 16) & 255) / 255), f(((hex >> 8) & 255) / 255), f((hex & 255) / 255)];
}

/** Season slope-snow colour (Neon round 1: #F4F7FC summer / #F5E2D4 autumn) and the cool valley shadow at a ridge's foot
 * (Neon round 2: #52647C summer / #6E6378 autumn). */
const SEASON = {
  summer: { snow: 0xf4f7fc, foot: 0x52647c, mist: 0x7b96b8 },
  autumn: { snow: 0xf5e2d4, foot: 0x6e6378, mist: 0x9e8fa4 },
} as const;
const S = SEASON[SLICE.season];

/** The slice sun (toward the sun), for the relief light ratio. */
const SUN = SLICE_SUN_DIR.map((v) => v.toFixed(4)).join(', ');

/** (light-9) The shadow-side fill: horizontally away from the sun (toward the cameras), 37 deg up. */
const FILL = ((): string => {
  const [x, , z] = SLICE_SUN_DIR;
  const h = Math.hypot(x, z) || 1;
  return [(-x / h) * 0.8, 0.6, (-z / h) * 0.8].map((v) => v.toFixed(4)).join(', ');
})();

/**
 * Per layer: slope snow amount and altitude (the vertex snow lines are far 56, near 40, foot none); the valley shadow
 * amount and its altitudes (full at y0, gone at y1; the haze takes the very foot below ~6 m).
 */
const LAYER: Record<VistaLayer, { snow: number; alt: number; foot: number; footY: [number, number] }> = {
  far: { snow: 0.85, alt: 44, foot: 0, footY: [0, 1] },
  near: { snow: 0.8, alt: 32, foot: 0.5, footY: [6, 30] },
  foot: { snow: 0, alt: 999, foot: 0, footY: [0, 1] },
};

/**
 * (light-9, `sliceVistaStrata`) Per layer: strata stretch, fill relief gain, strata beds (period m, amount), gully bend,
 * cavity shade, valley mist amount and its altitudes. Sweep v5 (14:5x-15:2x, shots/light9/v5): the 'big' set read best on
 * the spur and the cone (beds + crag facets; the cone no longer dark and smooth); near beds 0.36 -> 0.32.
 */
const LAYER9: Record<VistaLayer, {
  strata: number; fill: number; band: [number, number]; gully: number; cav: number; mist: number; mistY: [number, number];
}> = {
  far: { strata: 1.6, fill: 1.4, band: [9, 0.22], gully: 1.0, cav: 0.3, mist: 0.25, mistY: [6, 34] },
  near: { strata: 1.6, fill: 1.6, band: [7, 0.32], gully: 1.2, cav: 0.3, mist: 0.22, mistY: [0, 26] },
  foot: { strata: 1.6, fill: 1.6, band: [5, 0.28], gully: 1.2, cav: 0.3, mist: 0.3, mistY: [-4, 16] },
};

const vistaReliefSaveBit: ShaderBit = {
  name: 'vistaReliefSave',
  gpu: { fragment: { material: /* wgsl */ `let vrVc = albedo;
  let vrN0 = normalize(normal);` } },
};

/** (light-9, `sliceVistaStrata`) The relief normal the light terms use: the kit's relief normal or the gully-bent one. */
const NR = VISTA_STRATA_ON ? 'vrNg' : 'vrNr';

/**
 * (light-9, `sliceVistaStrata`) Gully-bent normal vrNg, shadow-side weight vrSh, strata band factor vrBand (in the
 * vistaSnow block, after the snow and the valley shadow; vrP, vrF, vrNr, vrN0, vrSnowV, vrSnowS from there).
 */
const STRATA_WGSL = /* wgsl */ `
    let vrFillD = vec3<f32>(${FILL});
    // the shadow side: where the sun term is 0 (the fill relief and the wider clamp live here)
    let vrSh = 1.0 - smoothstep(0.0, material.vrFill.y, dot(vrN0, vrSun));
    // rock: not the bright vertex snow (stricter than vrSnowV: pale rock passes its 0.35-0.6 luma ramp), not the slope
    // snow; faces up to ~35 deg carry the strata, flat ledges lose them
    let vrRock = (1.0 - smoothstep(0.55, 0.75, vrVcL) * (1.0 - smoothstep(0.12, 0.3, vrVcC)))
               * (1.0 - clamp(vrSnowS, 0.0, 1.0));
    let vrSteep = 1.0 - smoothstep(0.82, 0.97, vrN0.y);
    // gullies: the normal bent along the gradient of a vertically stretched ridged noise (sharp aretes between
    // rounded couloirs; central differences, 1.5 m)
    let vrGs = vec3<f32>(1.0, material.vrStrata2.z, 1.0) * material.vrStrata2.y;
    let vrGp = vrP * vrGs;
    let vrGe = 1.5 * vrGs;
    let vrGg = vec3<f32>(
      vrRidged(vrGp + vec3<f32>(vrGe.x, 0.0, 0.0)) - vrRidged(vrGp - vec3<f32>(vrGe.x, 0.0, 0.0)),
      vrRidged(vrGp + vec3<f32>(0.0, vrGe.y, 0.0)) - vrRidged(vrGp - vec3<f32>(0.0, vrGe.y, 0.0)),
      vrRidged(vrGp + vec3<f32>(0.0, 0.0, vrGe.z)) - vrRidged(vrGp - vec3<f32>(0.0, 0.0, vrGe.z))) / 3.0;
    // (central difference over 2 x 1.5 m in world units: vrGg is the world gradient per m; ~0.07 / m across a gully)
    let vrNg = normalize(vrNr - (vrGg - vrN0 * dot(vrGg, vrN0)) * material.vrStrata2.x * 12.0 * vrRock);
    // strata bands: y + dip + fbm warp; each band = a lit lip, then a darker undercut below the next lip
    // (the dip turns slowly along the range; some beds strong, some faint: a 1-D noise over the bed index)
    let vrDip = material.vrStrata.z * (0.5 + ptNoise3(vrP * 0.006 + vec3<f32>(2.7, 0.0, 9.1)));
    let vrSy = vrP.y + (vrP.x * 0.6 + vrP.z * 0.35) * vrDip + (vrF - 0.5) * material.vrStrata.w;
    let vrSq = vrSy / max(material.vrStrata.x, 0.1);
    let vrSs = fract(vrSq);
    let vrBedK = smoothstep(0.25, 0.75, ptNoise3(vec3<f32>(floor(vrSq) * 0.71, vrP.x * 0.01, vrP.z * 0.01)));
    let vrLip = smoothstep(0.0, 0.1, vrSs) * (1.0 - smoothstep(0.1, 0.4, vrSs));
    let vrUnder = smoothstep(0.55, 1.0, vrSs);
    // gully floors darker (cavity), crests lighter: the fbm at the pixel, vrStrata2.w
    let vrCav = 1.0 + material.vrStrata2.w * (vrRidged(vrGp) - 0.5) * 2.0 * vrRock;
    let vrBand = (1.0 + material.vrStrata.y * (vrLip - 0.8 * vrUnder) * (0.25 + 0.75 * vrBedK) * vrRock * vrSteep) * vrCav;`;

/** (light-9, `sliceVistaStrata`) Ridged noise for the gullies (ptNoise3: the kit header). */
const RIDGED_WGSL = /* wgsl */ `
fn vrRidged(q: vec3<f32>) -> f32 {
  return 1.0 - abs(2.0 * ptNoise3(q) - 1.0);
}
`;

const vistaSnowBit: ShaderBit = {
  name: 'vistaSnow',
  bindings: {
    material: {
      vrSnow: 'vec4<f32>',
      vrSnow2: 'vec4<f32>',
      vrSnow3: 'vec4<f32>',
      vrSnowCol: 'vec4<f32>',
      vrRelief: 'vec4<f32>',
      vrFoot: 'vec4<f32>',
      vrFoot2: 'vec4<f32>',
      ...(VISTA_STRATA_ON ? { vrFill: 'vec4<f32>' as const, vrStrata: 'vec4<f32>' as const, vrStrata2: 'vec4<f32>' as const } : {}),
    },
  },
  gpu: {
    ...(VISTA_STRATA_ON ? { header: RIDGED_WGSL } : {}),
    fragment: {
      material: /* wgsl */ `
  {
    let vrL = vec3<f32>(0.2126, 0.7152, 0.0722);
    // the ridges' own vertex snow (bright, near neutral): back to the vertex colour (the relief normal still shades it)
    let vrVcL = dot(vrVc, vrL);
    let vrVcC = (max(vrVc.r, max(vrVc.g, vrVc.b)) - min(vrVc.r, min(vrVc.g, vrVc.b))) / max(vrVcL, 1e-3);
    let vrSnowV = smoothstep(material.vrSnow2.x, material.vrSnow2.y, vrVcL) * (1.0 - smoothstep(0.12, 0.3, vrVcC));
    albedo = mix(albedo, vrVc, vrSnowV * material.vrSnow2.z);
    // slope snow (Neon round 2): a low-frequency FBM (world x 0.025) gated by the upward slope, smoothstep(0.55, 0.78,
    // n.y + fbm x 0.22), so snow forms coherent crests and couloirs, not speckle; n.y = the geometry normal with a 35 %
    // relief share (ptNoise3: the kit header)
    let vrP = input.vPosition;
    let vrQ = vrP * material.vrSnow3.y;
    let vrF = ptNoise3(vrQ) * 0.65 + ptNoise3(vrQ * 2.4 + vec3<f32>(3.1, 7.7, 1.3)) * 0.35;
    let vrNr = normalize(normal);
    let vrUp = mix(vrN0.y, vrNr.y, 0.35) + vrF * material.vrSnow.w;
    let vrAlt = smoothstep(material.vrSnow.z - 10.0, material.vrSnow.z + 6.0, vrP.y + (vrF - 0.5) * 16.0);
    let vrSnowS = smoothstep(material.vrSnow.y, material.vrSnow3.x, vrUp) * vrAlt * material.vrSnow.x;
    albedo = mix(albedo, material.vrSnowCol.rgb * (0.93 + 0.07 * vrF), clamp(vrSnowS, 0.0, 1.0));
    // valley shadow (Neon round 2): a cool gradient toward the ridge's foot (full at vrFoot2.x, gone at vrFoot2.y m)
    let vrFt = (1.0 - smoothstep(material.vrFoot2.x, material.vrFoot2.y, vrP.y + (vrF - 0.5) * 8.0)) * material.vrFoot.w;
    albedo = mix(albedo, material.vrFoot.rgb, vrFt);
    // relief light: the relief normal shades the albedo (sun + sky lambert ratio to the face, clamped); the toon
    // light keeps the geometry normal plus a small relief share, so no face flips its band
    let vrSun = vec3<f32>(${SUN});${VISTA_STRATA_ON ? STRATA_WGSL : ''}
    let vrK = 1.0 + (max(dot(${NR}, vrSun), 0.0) - max(dot(vrN0, vrSun), 0.0)) * material.vrRelief.x
                  + (${NR}.y - vrN0.y) * material.vrRelief.y${VISTA_STRATA_ON ? `
                  + (max(dot(vrNg, vrFillD), 0.0) - max(dot(vrN0, vrFillD), 0.0)) * material.vrFill.x * vrSh` : ''};
    albedo *= ${VISTA_STRATA_ON
      ? 'clamp(vrK, mix(material.vrRelief.z, material.vrFill.z, vrSh), mix(material.vrRelief.w, material.vrFill.w, vrSh)) * vrBand'
      : 'clamp(vrK, material.vrRelief.z, material.vrRelief.w)'};
    normal = normalize(mix(vrN0, vrNr, material.vrSnow2.w));
  }
`,
    },
  },
};

/** (light-9, `sliceVistaStrata`) End slot, before vistaHazeBit's: valley mist, then the haze once more (x 1.18). */
const vistaMistBit: ShaderBit = {
  name: 'vistaMist',
  bindings: {
    material: {
      vrMist: 'vec4<f32>',
      vrMist2: 'vec4<f32>',
    },
  },
  gpu: {
    fragment: {
      end: /* wgsl */ `{
  let vmP = input.vPosition;
  let vmQ = vmP * material.vrMist2.w;
  let vmF = ptNoise3(vmQ) * 0.65 + ptNoise3(vmQ * 2.3 + vec3<f32>(5.3, 1.7, 8.1)) * 0.35;
  let vmH = 1.0 - smoothstep(material.vrMist2.x, material.vrMist2.y, vmP.y + (vmF - 0.5) * 12.0);
  finalColor = mix(finalColor, material.vrMist.rgb, clamp(vmH * material.vrMist.w, 0.0, 1.0));
  // the vista haze (vistaHazeBit's distance and altitude terms) once more: e with (1 - e)(1 - hz) = 1 - hz (1 + k)
  let vmV = material.vistaHaze;
  var vmHz = (1.0 - exp(-distance(vmP, camera.uCameraPosition.xyz) / max(vmV.x, 1.0))) * vmV.y;
  vmHz *= mix(1.0, 0.62, smoothstep(0.0, vmV.z, vmP.y));
  let vmE = clamp(vmHz * material.vrMist2.z / max(1.0 - vmHz, 0.05), 0.0, 1.0);
  finalColor = mix(finalColor, global.uFogColor, vmE);
}`,
    },
  },
};

/** extraBits for the ridge material (before vistaHazeBit); empty with the relief off. */
export function vistaReliefBits(): ShaderBit[] {
  if (!VISTA_RELIEF_ON) return [];
  // (pom-12, `pom12=1`: the kit's detail normal as a second relief octave on the ridges, WP-1C item 4)
  const bits = [vistaReliefSaveBit, triplanarBit(false, false, POM12.on, 'toon'), vistaSnowBit];
  return VISTA_STRATA_ON ? [...bits, vistaMistBit] : bits;
}

/** Call right after the ridge material is built (no-op with the relief off): binds the granite set, writes the data. */
export function bindVistaRelief(m: ToonMaterial, layer: VistaLayer): void {
  if (!VISTA_RELIEF_ON) return;
  const a = sliceTex('stoneA');
  const b = sliceTex('stoneB');
  Object.assign(m.textures as Record<string, Texture>, { ptA: a, ptB: b });
  writePbrTriplanar(m as never, {
    label: m.label ?? 'vista-ridge',
    texA: a,
    texB: b,
    scale: 0.035,
    sharpness: 4,
    normalStrength: 1.1,
    aoStrength: 0,
    grade: { sat: 0.4, contrast: 1 },
    vc: { mode: 'tone', ref: 0.3, detail: 0.4, hueK: 0 },
    ...(VISTA_STRATA_ON ? { strata: LAYER9[layer].strata } : {}),
    // pom-12: ~9 m crags over the ~29 m strata; the fade sits past any ridge distance (always on)
    ...(POM12.on ? { detail: { freq: POM12_LOOK.vistaFreq, strength: POM12_LOOK.vistaStr, fadeNear: 5000, fadeFar: 9000 } } : {}),
  });
  const L = LAYER[layer];
  m.data.vrSnow = [L.snow, 0.55, L.alt, 0.22];
  m.data.vrSnow2 = [0.35, 0.6, 1, 0.15];
  m.data.vrSnow3 = [0.78, 0.025, 0, 0];
  m.data.vrFoot = [...lin(S.foot), L.foot];
  m.data.vrFoot2 = [L.footY[0], L.footY[1], 0, 0];
  m.data.vrRelief = [1.2, 0.3, 0.8, 1.15];
  m.data.vrSnowCol = [...lin(S.snow), 0];
  if (VISTA_STRATA_ON) {
    const L9 = LAYER9[layer];
    m.data.vrFill = [L9.fill, 0.3, 0.7, 1.35];
    m.data.vrStrata = [L9.band[0], L9.band[1], 0.16, 12];
    m.data.vrStrata2 = [L9.gully, 1 / 14, 0.35, L9.cav];
    m.data.vrMist = [...lin(S.mist), L9.mist];
    m.data.vrMist2 = [L9.mistY[0], L9.mistY[1], 0.18, 0.03];
  }
  m.update();
}
