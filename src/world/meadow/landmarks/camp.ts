import { Container3D, FlatMaterial, Mesh3D } from '@pixi/3d';
import { MeshBuilder } from '../../../geometry/kit/index.ts';
import type { Material3D, ShaderBit } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { getModel, hasModel } from '../../../engine/ModelLibrary';
import { makeToon } from '../../../look/materials';
import { PALETTE, lin } from '../../../look/palette';
import { registerLookTicker } from '../../../look/lookClock';
import { sampleMeadowHeight } from '../../Heightfield';
import { CAMP_SITE } from '../layout';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { archHas } from '../../../look/pbr/archTex';
import { makeArchCampParts } from '../../../look/pbr/archCamp';
import { fitGroundPlane } from './groundPlane';

/**
 * Warm fire light on the camp props (post bit, after celToonBit). A gaussian around the fire with a crisp cel band on
 * the faces that look at it (wave 4 M2: the inner faces of the ring stones and the seat logs turn amber). Those faces
 * first shift their hue to amber at their own luminance, then take the light (a half-desaturated albedo times the fire
 * colour), held under the lit cap (1.12): the props warm up, never bloom.
 * flFire = (world light centre xyz, radius m); flCol = (linear rgb, strength; the look clock flickers w).
 */
const fireLightBit: ShaderBit = {
  name: 'campFireLight',
  bindings: { material: { flFire: 'vec4<f32>', flCol: 'vec4<f32>' } },
  gpu: {
    fragment: {
      lobePostLighting: /* wgsl */ `{
        let flD = material.flFire.xyz - input.vPosition;
        let flL = max(length(flD), 1e-3);
        let flG = exp(-(flL * flL) / (material.flFire.w * material.flFire.w));
        let flFace = max(dot(normalize(normal), flD / flL), 0.0);
        let flBand = smoothstep(0.3, 0.38, flG) * smoothstep(0.18, 0.34, flFace);
        let flK = flBand * 0.62 + flG * (0.12 + 0.5 * flFace);
        let flAlb = mix(albedo, vec3<f32>(dot(albedo, vec3<f32>(0.3, 0.59, 0.11))), 0.5);
        let flAdd = material.flCol.rgb * material.flCol.w * flK * flAlb;
        // hue shift first: cool grey stone near its cap only turns pink under an added orange, so the lit faces take
        // an amber hue at their own luminance, then the light is added on top
        let flLum = dot(finalColor, vec3<f32>(0.3, 0.59, 0.11));
        let flAmber = vec3<f32>(flLum) * vec3<f32>(1.32, 0.8, 0.4);
        let flC = mix(finalColor, flAmber, flBand * 0.8 + flG * flFace * 0.15) + flAdd;
        finalColor = min(flC, max(finalColor, vec3<f32>(1.12)));
      }`,
    },
  },
};

/**
 * Stylized toon flame (post bit, replaces finalColor): three flat cel bands from the view angle and the tongue height
 * (vertex colour R = 0 at the base, 1 at the tip): a small hot core (~2, a soft bloom), an orange body (< 1.3, so the
 * ink filter keeps it saturated) and a red rim. The band edges lick upward on the look clock.
 * fmP = (look-clock seconds, -, -, -).
 */
const toonFlameBit: ShaderBit = {
  name: 'campToonFlame',
  bindings: { material: { fmP: 'vec4<f32>' } },
  gpu: {
    fragment: {
      lobePostLighting: /* wgsl */ `{
        let fmT = clamp(albedo.r, 0.0, 1.0);
        let fmV = clamp(dot(normalize(normal), viewDir), 0.0, 1.0);
        let fmP = input.vPosition;
        let fmTime = material.fmP.x;
        let fmW = 0.07 * sin(fmP.y * 17.0 - fmTime * 8.0 + fmP.x * 23.0)
                + 0.05 * sin(fmP.y * 29.0 - fmTime * 13.0 + fmP.z * 19.0);
        let fmCore = smoothstep(0.55, 0.6, fmV + fmW - fmT * 0.7);
        let fmBody = smoothstep(0.2, 0.25, fmV + fmW * 0.8 - fmT * 0.35);
        let fmEdge = vec3<f32>(0.9, 0.16, 0.03);
        let fmMid = vec3<f32>(1.2, 0.56, 0.07);
        let fmHot = vec3<f32>(2.0, 1.72, 0.9);
        finalColor = mix(mix(fmEdge, fmMid, fmBody), fmHot, fmCore);
      }`,
    },
  },
};

/**
 * Additive ground light pool (FlatMaterial bit): a toon-stepped warm disc around the fire, computed from the world
 * distance (the GLB disc is draped on the terrain, no UVs needed). Far below the bloom threshold.
 * cpFire = (fire world x, y, z, radius m); cpCol = (display rgb, strength; the look clock flickers w).
 */
const groundPoolBit: ShaderBit = {
  name: 'campGroundPool',
  bindings: { material: { cpFire: 'vec4<f32>', cpCol: 'vec4<f32>' } },
  gpu: {
    fragment: {
      material: /* wgsl */ `
  {
    let cpR = length(input.vPosition.xz - material.cpFire.xz) / material.cpFire.w;
    let cpK = (1.0 - smoothstep(0.3, 0.5, cpR)) * 0.4 + (1.0 - smoothstep(0.0, 1.0, cpR)) * 0.6;
    albedo = decodeColor(material.cpCol.rgb) * material.cpCol.w * cpK * cpK;
    alpha = 1.0;
  }
`,
    },
  },
};

const SLICE_FLAME_BIT: ShaderBit = {
  ...toonFlameBit,
  name: 'campToonFlameSlice',
  gpu: {
    fragment: {
      lobePostLighting: (toonFlameBit.gpu!.fragment as { lobePostLighting: string }).lobePostLighting.replace(
        'vec3<f32>(2.0, 1.72, 0.9)',
        'vec3<f32>(1.55, 1.33, 0.7)',
      ),
    },
  },
};

/**
 * natFlame (owner: nature-8, wave 8, Neon j3 landmarks #1: the toon paper flame was the one flat prop left in the PBR
 * camp). Slice only, default ON; `?natFlame=0` = the shipped slice flame (SLICE_FLAME_BIT). Replaces the cel bands with:
 *  - a temperature gradient from the tongue height (world y over the fire base: the flame GLB has no COLOR_0, so
 *    albedo.r is a constant), the distance from the fire axis, the view facing (hot inside) and a rising two-octave
 *    noise: cream-gold core #FFF0B0 (x fmN.w, <= 1.48) low in the middle, amber (the shipped mid hue, < 1.3, under the
 *    ink filter's white burn), ember red on the cool edge and the tips;
 *  - an eroded silhouette: the cool rim and the tips are cut out by the same rising noise (discard; never a fade toward
 *    black, which the ink line key would catch), so the tongues lick and break into wisps.
 * r5 (lead 09:5x): the heat follows the height (little noise: a smooth cream-gold core low in the flame, fading up),
 * the top quarter of each tongue goes ember red #C83C0E, and the discard only eats the outer tips (top of the tongue,
 * toward its silhouette): a hole in the facing middle showed the dark trunk behind.
 * fmN = (cut: erosion depth at the outer tips, noise scale per m, rise speed m/s, core gain); fmP = (look time s, fire
 * base world y, fire x, fire z); fmH = (this mesh's tallest tip over the base m, -, -, -): flame A and B each have
 * their own material so the height is relative to each.
 * Embers: natEmberBit (EMBERS small sparks on the look clock).
 */
const NAT_FLAME_ON = SLICE.on && !(typeof location !== 'undefined' && new URLSearchParams(location.search).get('natFlame') === '0');

const NAT_FLAME_BIT: ShaderBit = {
  name: 'natFlame',
  bindings: { material: { fmP: 'vec4<f32>', fmN: 'vec4<f32>', fmH: 'vec4<f32>' } },
  gpu: {
    header: /* wgsl */ `
fn nflHash3(p: vec3<f32>) -> f32 {
  var q = fract(p * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
fn nflNoise3(p: vec3<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let a = mix(mix(nflHash3(i), nflHash3(i + vec3<f32>(1.0, 0.0, 0.0)), u.x), mix(nflHash3(i + vec3<f32>(0.0, 1.0, 0.0)), nflHash3(i + vec3<f32>(1.0, 1.0, 0.0)), u.x), u.y);
  let b = mix(mix(nflHash3(i + vec3<f32>(0.0, 0.0, 1.0)), nflHash3(i + vec3<f32>(1.0, 0.0, 1.0)), u.x), mix(nflHash3(i + vec3<f32>(0.0, 1.0, 1.0)), nflHash3(i + vec3<f32>(1.0, 1.0, 1.0)), u.x), u.y);
  return mix(a, b, u.z);
}
`,
    fragment: {
      lobePostLighting: /* wgsl */ `{
        let fmP = input.vPosition;
        // tongue height 0 (fire base) .. 1 (this mesh's tallest tip: fmH.x)
        let fmT = clamp((fmP.y - material.fmP.y) / material.fmH.x, 0.0, 1.0);
        let fmR = clamp(length(fmP.xz - material.fmP.zw) / 0.32, 0.0, 1.5);
        let fmV = clamp(dot(normalize(normal), viewDir), 0.0, 1.0);
        let fmTime = material.fmP.x;
        let fmQ = vec3<f32>(fmP.x * material.fmN.y, fmP.y * material.fmN.y * 0.7 - fmTime * material.fmN.z, fmP.z * material.fmN.y);
        let fmNz = nflNoise3(fmQ) * 0.65 + nflNoise3(fmQ * 2.3 + vec3<f32>(3.1, 1.7, 5.3)) * 0.35;
        // wispy OUTER tips only (cutout by the rising noise): the top of the tongue toward its silhouette; the facing
        // middle never opens (a hole there shows the trunk behind)
        let fmEro = smoothstep(0.6, 0.92, fmT) * (1.0 - smoothstep(0.3, 0.75, fmV));
        let fmKeep = 0.6 - fmEro * material.fmN.x + (fmNz - 0.5) * 1.3 * fmEro;
        if (fmKeep < 0.0) {
          discard;
        }
        // heat from the height and the axis distance (a smooth gradient; the noise only stirs it a little)
        let fmHeat = clamp((1.0 - fmT) * 1.0 + fmV * 0.25 - fmR * 0.35 + (fmNz - 0.5) * 0.12 - 0.15, 0.0, 1.0);
        let fmEmber = vec3<f32>(0.72, 0.1, 0.012);
        let fmTipRed = vec3<f32>(0.578, 0.045, 0.0044);
        let fmAmber = vec3<f32>(1.16, 0.47, 0.055);
        let fmCore = vec3<f32>(1.0, 0.871, 0.434) * material.fmN.w;
        var fmC = mix(fmEmber, fmAmber, smoothstep(0.12, 0.42, fmHeat));
        fmC = mix(fmC, fmCore, smoothstep(0.58, 0.85, fmHeat));
        // the top quarter of the tongue: ember red #C83C0E
        fmC = mix(fmC, fmTipRed, smoothstep(0.7, 0.9, fmT));
        // the cut edge glows ember red (a thin band over the discard line), so the erosion reads as burning
        fmC = mix(fmTipRed, fmC, smoothstep(0.0, 0.1, fmKeep));
        finalColor = fmC;
      }`,
    },
  },
};

/** ember sparks: count, size (m) */
const EMBERS = 10;
const EMBER_SIZE = 0.02;

/** The age / cycle randoms of ember `emI` (shared by both stages). emP = (look time s, start y m, peak gain, -). */
const EMBER_WGSL = /* wgsl */ `
    let emTime = material.emP.x;
    let emRate = 0.42 + fract(emI * 0.618) * 0.3;
    let emA = emTime * emRate + fract(emI * 0.371 + 0.13);
    let emAge = fract(emA);
    let emSeed = emI * 7.31 + floor(emA) * 3.17;
    let emR1 = fract(sin(emSeed) * 43758.5453);
    let emR2 = fract(sin(emSeed * 1.7 + 4.1) * 24634.6345);`;

/**
 * Rising embers (natFlame): EMBERS sparks, each two tiny crossed quads (uv.x = ember index + corner x * 0.25, uv.y =
 * corner y); a cycle per 1.4-2.4 s on the look clock: born in the flames, rising 0.8-1.4 m, spiralling out and drifting,
 * shrinking, gold to ember red, fading out. Alpha blend (an additive spark over the 1.48 core would pass the 1.55 cap),
 * no depth write, no fog. One extra degenerate triangle (uv.x -1) spans the rise volume for the culling bounds.
 */
const natEmberBit: ShaderBit = {
  name: 'natEmbers',
  bindings: { material: { emP: 'vec4<f32>' } },
  gpu: {
    vertex: {
      beforeTransform: /* wgsl */ `{
        let emI = floor(uv.x);
        if (emI >= 0.0) {
          ${EMBER_WGSL}
          let emAng = emR1 * 6.2831853;
          let emRad = 0.04 + 0.1 * emR2 + 0.18 * emAge;
          let emY = material.emP.y + emAge * (0.8 + 0.6 * emR2);
          let emSw = sin(emTime * 2.7 + emI * 1.9) * 0.06 * emAge;
          let emC = vec3<f32>(cos(emAng) * emRad + emSw, emY, sin(emAng) * emRad);
          position = vec4<f32>(emC + position.xyz * (1.0 - emAge * 0.5), 1.0);
        }
      }`,
    },
    fragment: {
      material: /* wgsl */ `
  {
    let emI = floor(input.vUV.x);
    ${EMBER_WGSL}
    let emQ = vec2<f32>(fract(input.vUV.x) * 4.0 - 1.0, input.vUV.y * 2.0 - 1.0);
    let emDot = 1.0 - smoothstep(0.15, 1.0, length(emQ));
    albedo = mix(vec3<f32>(1.0, 0.62, 0.16), vec3<f32>(0.85, 0.12, 0.02), emAge) * material.emP.z;
    alpha = clamp(emDot * smoothstep(0.0, 0.08, emAge) * (1.0 - smoothstep(0.55, 1.0, emAge)) * step(0.0, emI), 0.0, 1.0);
  }
`,
    },
  },
};

function buildEmbers(parent: Container3D): FlatMaterial {
  const b = new MeshBuilder();
  const s = EMBER_SIZE;
  for (let i = 0; i < EMBERS; i++) {
    for (const ax of [0, 1]) {
      const v = (x: number, y: number) =>
        b.vertex(ax ? [x * s, y * s, 0] : [0, y * s, x * s], ax ? [0, 0, 1] : [1, 0, 0], [i + (x + 1) * 0.25, (y + 1) * 0.5]);
      b.quad(v(-1, -1), v(1, -1), v(1, 1), v(-1, 1));
    }
  }
  // culling bounds: a degenerate triangle over the rise volume (uv.x -1: never moved, zero area)
  const p = b.vertex([-0.45, 0, -0.45], [0, 1, 0], [-1, 0]);
  const q = b.vertex([0.45, 2.0, 0.45], [0, 1, 0], [-1, 0]);
  b.triangle(p, q, q);
  const material = new FlatMaterial({ alphaMode: 'blend', doubleSided: true, fog: false, extraBits: [natEmberBit], label: 'camp-embers' });
  material.state.depthMask = false;
  material.data.emP = [0, 0.3, 1.45, 0];
  new Mesh3D({ geometry: b.toGeometry(), material, castShadow: false, label: 'camp-embers', parent });
  return material;
}

export interface Camp {
  root: Container3D;
  /** World position for the ink smoke emitter (above the flame tips). */
  smokeAt: { x: number; y: number; z: number };
}

/**
 * Adventurer's camp at CAMP_SITE (Blender GLB `landmarks/camp`, tools/blender/landmarks/camp.py): stone fire ring,
 * charred teepee, seat logs, stump + axe, firewood, pot (wood toon) and bedroll + pack (cloth toon), both warmed by
 * the fire light; a two-part toon flame (no shadow, no outline) and one additive ground pool.
 * 5 opaque + 2 shadow + 2 outline draws + 1 transparent. Returns null without the model.
 */
export function buildCamp(parent: Container3D, collect: ToonMaterial[]): Camp | null {
  const key = 'landmarks/camp';
  if (!hasModel(key)) return null;
  const g = getModel(key).geometry;
  if (!g.camp_hard || !g.camp_cloth || !g.camp_flame_a || !g.camp_flame_b) {
    console.warn(`[camp] meshes missing in ${key}`);
    return null;
  }
  const site = CAMP_SITE;
  const y0 = sampleMeadowHeight(site.x, site.z);
  const root = new Container3D({ label: 'camp', position: { x: site.x, y: y0, z: site.z }, parent });

  const fireAt: [number, number, number] = [site.x, y0 + 0.35, site.z];
  const fireCol = lin(PALETTE.emberOrange, 1);
  const lightMats: Array<ToonMaterial | Material3D> = [];
  const LIGHT = 1.9;
  // wave 8 (arch-8): ?slice=1 -> PBR stone / bark / canvas parts (src/look/pbr/archCamp.ts; camp_hard split by COLOR_0);
  // `sliceArch=0` keeps the toon camp with the rest of the slice
  const slice = SLICE.on && archHas('clothA') ? makeArchCampParts(g.camp_hard, g.camp_cloth, [fireLightBit], fitGroundPlane(site.x, site.z, 1.2)) : null;
  if (slice) {
    for (const part of slice) {
      part.material.data.flFire = [...fireAt, 1.6];
      part.material.data.flCol = [fireCol[0], fireCol[1], fireCol[2], LIGHT];
      lightMats.push(part.material);
      new Mesh3D({ geometry: part.geometry, material: part.material, castShadow: true, label: part.label, parent: root });
    }
  } else {
    for (const [name, family] of [['camp_hard', 'wood'], ['camp_cloth', 'cloth']] as const) {
      const m = makeToon(family, { vertexColors: true, postBits: [fireLightBit], collect, label: name });
      m.data.flFire = [...fireAt, 1.6];
      m.data.flCol = [fireCol[0], fireCol[1], fireCol[2], LIGHT];
      lightMats.push(m);
      new Mesh3D({ geometry: g[name], material: m, castShadow: true, label: name, parent: root });
    }
  }

  // (slice: the hot core capped at 1.55, Neon w8 r1 "embers <= 1.55": a warm glow under the bloom threshold 2.0)
  const flameBits = [slice ? (NAT_FLAME_ON ? NAT_FLAME_BIT : SLICE_FLAME_BIT) : toonFlameBit];
  const makeFlameMat = (label: string) =>
    makeToon('cloth', { vertexColors: true, outline: false, brush: 0, cloudShadows: false, postBits: flameBits, collect, label });
  const flameMat = makeFlameMat('camp-flame');
  flameMat.data.fmP = [0, 0, 0, 0];
  const natFlame = !!slice && NAT_FLAME_ON;
  // (natFlame r5) flame B gets its own material (+0 draws: it is its own mesh already), so the tongue height is relative
  // to each mesh's tallest tip and both get the ember-red top quarter. Flag off: one shared material, as shipped.
  const flameMatB = natFlame ? makeFlameMat('camp-flame-b') : flameMat;
  const flameMats = natFlame ? [flameMat, flameMatB] : [flameMat];
  let emberMat: FlatMaterial | null = null;
  if (natFlame) {
    // tallest tip over the fire base (camp.glb: flame A 1.076 m, flame B 0.764 m, both from 0.02 m)
    flameMats.forEach((m, k) => {
      m.data.fmN = [0.6, 9, 1.6, 1.48];
      m.data.fmP = [0, y0 + 0.02, site.x, site.z];
      m.data.fmH = [k === 0 ? 1.05 : 0.74, 0, 0, 0];
    });
    emberMat = buildEmbers(root);
    const g2 = globalThis as unknown as Record<string, unknown>;
    g2.__natFlame = (p: { cut?: number; scale?: number; rise?: number; core?: number; emberGain?: number } = {}) => {
      const e = emberMat!.data.emP as number[];
      for (const m of flameMats) {
        const n = m.data.fmN as number[];
        if (p.cut !== undefined) n[0] = p.cut;
        if (p.scale !== undefined) n[1] = p.scale;
        if (p.rise !== undefined) n[2] = p.rise;
        if (p.core !== undefined) n[3] = Math.min(p.core, 1.48);
        m.update();
      }
      if (p.emberGain !== undefined) e[2] = Math.min(p.emberGain, 1.5);
      emberMat!.update();
      return { fmN: [...(flameMat.data.fmN as number[])], emP: [...e] };
    };
  }
  const flameA = new Mesh3D({ geometry: g.camp_flame_a, material: flameMat, castShadow: false, label: 'camp-flame-a', parent: root });
  const flameB = new Mesh3D({ geometry: g.camp_flame_b, material: flameMatB, castShadow: false, label: 'camp-flame-b', parent: root });

  let poolMat: FlatMaterial | null = null;
  if (g.camp_pool) {
    poolMat = new FlatMaterial({ alphaMode: 'blend', fog: false, extraBits: [groundPoolBit], label: 'camp-pool' });
    poolMat.state.blendMode = 'add';
    poolMat.state.depthMask = false;
    poolMat.data.cpFire = [site.x, y0, site.z, 2.2];
    poolMat.data.cpCol = [1.0, 0.62, 0.28, 0.34];
    new Mesh3D({ geometry: g.camp_pool, material: poolMat, castShadow: false, label: 'camp-pool', parent: root });
  }

  registerLookTicker((time) => {
    const f1 = Math.sin(time * 7.3) * 0.6 + Math.sin(time * 13.1 + 1.0) * 0.4;
    const f2 = Math.sin(time * 9.1 + 2.0) * 0.6 + Math.sin(time * 17.3 + 0.3) * 0.4;
    flameA.scale.set(1 - 0.03 * f1, 1 + 0.08 * f1, 1 - 0.03 * f1);
    flameA.rotation.y = 0.18 * Math.sin(time * 0.9);
    flameB.scale.set(1 - 0.05 * f2, 1 + 0.14 * f2, 1 - 0.05 * f2);
    flameB.rotation.y = -0.25 * Math.sin(time * 0.7 + 1.3);
    for (const m of flameMats) {
      (m.data.fmP as Float32Array)[0] = time;
      m.update();
    }
    if (emberMat) {
      (emberMat.data.emP as Float32Array)[0] = time;
      emberMat.update();
    }
    const flick = 0.9 + 0.07 * f1 + 0.03 * f2;
    for (const m of lightMats) {
      (m.data.flCol as Float32Array)[3] = LIGHT * flick;
      m.update();
    }
    if (poolMat) {
      (poolMat.data.cpCol as Float32Array)[3] = 0.34 * flick;
      poolMat.update();
    }
  });

  return { root, smokeAt: { x: site.x, y: y0 + 1.1, z: site.z } }; // above the flame tips (1.2x in wave 3 M2)
}
