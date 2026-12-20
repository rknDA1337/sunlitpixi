import { FlatMaterial, Mesh3D, type Container3D, type ShaderBit } from '@pixi/3d';
import { MeshBuilder } from '../../../geometry/kit/index.ts';
import { registerLookTicker } from '../../../look/lookClock';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { WIND } from '../wind';

/**
 * Camp smoke: an ink wisp that breaks into soft puffs (owner: architecture, wave 5): wider and softer toward
 * the top, breaking into puffs as it rises and fading out by ~4 m.
 *  - Low wisp: one thin curling ribbon (faint ink edges) from the flame tips up to WISP_H, fading into the puffs.
 *  - Puffs: PUFFS camera-facing quads on a look-clock conveyor. Each puff rises (fast, then slowing), leans downwind,
 *    drifts sideways, grows from 0.3 to ~1.8 m and thins out by the top. Fragment: a lumpy round body with a soft
 *    edge (softer with age), a two-tone toon shade (pale sunlit top, cool grey-violet underside) and a thin ink rim on
 *    the shaded side of young puffs, so the column reads at 30 m. Every puff cycle gets its own hash (size, drift,
 *    outline), so the stream never repeats in lockstep.
 * Everything runs on the look clock (no particles, no randomness), so captures reproduce. One draw (FlatMaterial,
 * blend, no depth write): 20 x 2 + 18 x 2 triangles.
 *
 * Vertex layout: uv.x < 9.5 = wisp (ribbon index + across 0..1, uv.y = height fraction); uv.x >= 10 = puff
 * (10 + puff index + corner x * 0.5, uv.y = corner y). Rest positions span the real volume (culling bounds).
 * Uniforms: smBase (x, y, z, top height m), smWind (dir x, dir z, lean m at the top, time s), smInk (edge ink rgb,
 * wisp alpha).
 */
/** (wave 8, nature-8, Neon j3 landmarks #1) slice: a softer smoke rim (grey-violet, not near-black), so the preset-2
 *  ink filter does not scribble lines over the puffs (join_ink2). `?natSmoke=0` = the shipped dark rim. */
const NAT_SMOKE_ON = SLICE.on && !(typeof location !== 'undefined' && new URLSearchParams(location.search).get('natSmoke') === '0');
/**
 * (wave 9, nature-9, trailer note "meadow nature" 4; Neon j4 #8) natPlume: the trailer camp (firefly 11.2-12.8 s,
 * classic 5.5-6.5 s) read the puffs as 5-6 stacked grey round blobs across the bright oak. Slice + summer only (autumn
 * keeps b15; `natPlume=1` forces it there for an A/B, `natPlume=0` = the w8 puffs): a thinner, longer, more
 * translucent plume. More, slimmer puffs (PL_PUFFS), each stretched 1.8x along its up axis, all riding ONE snaking
 * column (a shared curve of height and time, small per-puff jitter) up to PL_TOP; a soft noisy body (no lumpy disc, no
 * ink rim, no per-puff two-tone ball shade), a pale grey-blue (Neon #DCE2EA) that pales and thins with height; alpha
 * about half. Same single draw (FlatMaterial blend), PL_PUFFS x 2 + the wisp's triangles.
 */
const NAT_PLUME_ON = (() => {
  if (!SLICE.on) return false;
  const q = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('natPlume') : null;
  if (q === '0') return false;
  return q === '1' || SLICE.season !== 'autumn';
})();
const PL_PUFFS = 28;
const PL_RATE = 0.12;
const PL_WISP_H = 1.5;
const PL_TOP = 6.2;
/** Lean (m) at the plume top (the w8 puffs: 1.6 m at 4 m). */
const PL_LEAN = 2.3;
const WISPS = 1;
const SEGS = 20;
const PUFFS = 18;
/** Puff cycles per second (one puff rises for 1 / rate s). */
const PUFF_RATE = 0.17;
/** Wisp height (m); the puffs start at 55 % of it. */
const WISP_H = 1.3;
const TOP = 4.0;

const f = (x: number) => x.toFixed(4);

/** WGSL shared by both stages: a puff's age, cycle hash and the per-cycle randoms. */
const puffWgsl = (rate: number, puffs: number): string => /* wgsl */ `
    let smA = smTime * ${f(rate)} + smPI / ${f(puffs)};
    let smAge = fract(smA);
    let smSeed = smPI * 7.31 + floor(smA) * 3.17;
    let smR1 = fract(sin(smSeed) * 43758.5453);
    let smR2 = fract(sin(smSeed * 1.7 + 4.1) * 24634.6345);`;
const PUFF_WGSL = puffWgsl(PUFF_RATE, PUFFS);
const PL_PUFF_WGSL = puffWgsl(PL_RATE, PL_PUFFS);

const campSmokeBit: ShaderBit = {
  name: 'campInkSmoke',
  bindings: { material: { smBase: 'vec4<f32>', smWind: 'vec4<f32>', smInk: 'vec4<f32>' } },
  gpu: {
    vertex: {
      beforeTransform: /* wgsl */ `{
        let smTime = material.smWind.w;
        let smWd = normalize(vec3<f32>(material.smWind.x, 0.0, material.smWind.y) + vec3<f32>(1e-4, 0.0, 0.0));
        let smSide = vec3<f32>(-smWd.z, 0.0, smWd.x);
        let smTop = material.smBase.w;
        var smP = material.smBase.xyz;
        if (uv.x < 9.5) {
          // low wisp: a thin curling ribbon from the flames into the first puffs
          let smT = clamp(uv.y, 0.0, 1.0);
          let smI = floor(uv.x);
          let smU = fract(uv.x);
          let smY = smT * ${f(WISP_H)};
          let smCurl = sin(smT * 6.0 - smTime * 2.2 + smI * 2.6) * (0.03 + 0.12 * smT);
          smP += vec3<f32>(0.0, smY, 0.0) + smWd * material.smWind.z * pow(smY / smTop, 1.5)
               + smSide * (smCurl + (smI - 0.5) * 0.08 * smT);
          let smRight = normalize(cross(vec3<f32>(0.0, 1.0, 0.0), camera.uCameraPosition - smP) + vec3<f32>(1e-4, 0.0, 0.0));
          smP += smRight * (smU - 0.5) * (0.04 + 0.14 * smT);
        } else {
          let smPI = floor(uv.x) - 10.0;
          let smCx = fract(uv.x) * 2.0;
          ${PUFF_WGSL}
          // rise fast out of the wisp, then slow and spread near the top
          let smY = mix(${f(WISP_H * 0.55)}, smTop, 1.0 - pow(1.0 - smAge, 1.7));
          let smK = smY / smTop;
          let smDrift = (smR1 - 0.5) * 1.3 * smK + sin(smAge * 4.0 + smR2 * 6.28) * 0.25 * smK;
          let smC = smP + vec3<f32>(0.0, smY, 0.0) + smWd * material.smWind.z * pow(smK, 1.5) + smSide * smDrift;
          let smS = mix(0.28, 1.8, pow(smAge, 0.85)) * (0.8 + 0.4 * smR2);
          // a full billboard (round from any angle)
          let smToCam = normalize(camera.uCameraPosition - smC);
          let smRight = normalize(cross(vec3<f32>(0.0, 1.0, 0.0), smToCam) + vec3<f32>(1e-4, 0.0, 0.0));
          let smUp = cross(smToCam, smRight);
          smP = smC + smRight * (smCx - 0.5) * smS + smUp * (uv.y - 0.5) * smS;
        }
        position = vec4<f32>(smP, position.w);
      }`,
    },
    fragment: {
      material: /* wgsl */ `
  {
    let smTime = material.smWind.w;
    if (input.vUV.x < 9.5) {
      let smT = clamp(input.vUV.y, 0.0, 1.0);
      let smX = abs(fract(input.vUV.x) - 0.5) * 2.0;
      let smEdge = smoothstep(0.55, 0.85, smX);
      albedo = mix(vec3<f32>(0.9, 0.88, 0.86), material.smInk.rgb, smEdge * 0.4);
      // soft in at the flames, gone into the puffs at the top
      let smFade = smoothstep(0.0, 0.2, smT) * (1.0 - smoothstep(0.5, 1.0, smT));
      alpha = clamp(smFade * mix(material.smInk.w, 0.4, smEdge) * (1.0 - smoothstep(0.9, 1.0, smX)), 0.0, 1.0);
    } else {
      let smPI = floor(input.vUV.x) - 10.0;
      ${PUFF_WGSL}
      let smQ = vec2<f32>(fract(input.vUV.x) * 4.0 - 1.0, input.vUV.y * 2.0 - 1.0);
      let smR = length(smQ);
      let smAng = atan2(smQ.y, smQ.x);
      // a lumpy round body (3 + 5 lobes, own phase per cycle); the edge softens as the puff ages
      let smEdgeR = 0.8 + 0.09 * sin(smAng * 3.0 + smR2 * 6.28) + 0.05 * sin(smAng * 5.0 - smR1 * 9.0 + smAge * 2.0);
      let smSoft = mix(0.12, 0.55, smAge);
      let smBody = 1.0 - smoothstep(smEdgeR - smSoft, smEdgeR, smR);
      // two-tone toon shade: pale sunlit top, cool grey-violet underside
      let smLitK = smoothstep(-0.3, 0.2, smQ.y + 0.12 * smQ.x + 0.1);
      var smCol = mix(vec3<f32>(0.62, 0.63, 0.75), vec3<f32>(0.93, 0.91, 0.87), smLitK);
      // ink rim on the shaded side of young puffs (the read at 30 m), gone as they thin out
      let smRim = smoothstep(smEdgeR - 0.22, smEdgeR - 0.08, smR) * (1.0 - smLitK * 0.75)
                * (1.0 - smoothstep(0.15, 0.6, smAge));
      smCol = mix(smCol, material.smInk.rgb, smRim * 0.85);
      let smFade = smoothstep(0.0, 0.14, smAge) * (1.0 - smoothstep(0.45, 1.0, smAge));
      albedo = smCol;
      alpha = clamp(smBody * smFade * (mix(0.55, 0.28, smAge) + smRim * 0.3), 0.0, 1.0);
    }
  }
`,
    },
  },
};

/** natPlume (see NAT_PLUME_ON): same uniforms and vertex layout as campSmokeBit. */
const campPlumeBit: ShaderBit = {
  name: 'campInkPlume',
  bindings: { material: { smBase: 'vec4<f32>', smWind: 'vec4<f32>', smInk: 'vec4<f32>', plLook: 'vec4<f32>', plLook2: 'vec4<f32>' } },
  gpu: {
    header: /* wgsl */ `
fn plHash(p: vec2<f32>) -> f32 {
  var p3 = fract(vec3<f32>(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
fn plNoise(p: vec2<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(plHash(i), plHash(i + vec2<f32>(1.0, 0.0)), u.x),
             mix(plHash(i + vec2<f32>(0.0, 1.0)), plHash(i + vec2<f32>(1.0, 1.0)), u.x), u.y);
}
`,
    vertex: {
      beforeTransform: /* wgsl */ `{
        let smTime = material.smWind.w;
        let smWd = normalize(vec3<f32>(material.smWind.x, 0.0, material.smWind.y) + vec3<f32>(1e-4, 0.0, 0.0));
        let smSide = vec3<f32>(-smWd.z, 0.0, smWd.x);
        let smTop = material.smBase.w;
        var smP = material.smBase.xyz;
        if (uv.x < 9.5) {
          // low wisp: a thin curling ribbon from the flames into the column
          let smT = clamp(uv.y, 0.0, 1.0);
          let smI = floor(uv.x);
          let smU = fract(uv.x);
          let smY = smT * ${f(PL_WISP_H)};
          let smCurl = sin(smT * 6.0 - smTime * 2.2 + smI * 2.6) * (0.03 + 0.1 * smT);
          smP += vec3<f32>(0.0, smY, 0.0) + smWd * material.smWind.z * pow(smY / smTop, 1.4)
               + smSide * (smCurl + (smI - 0.5) * 0.08 * smT);
          let smRight = normalize(cross(vec3<f32>(0.0, 1.0, 0.0), camera.uCameraPosition - smP) + vec3<f32>(1e-4, 0.0, 0.0));
          smP += smRight * (smU - 0.5) * (0.035 + 0.1 * smT);
        } else {
          let smPI = floor(uv.x) - 10.0;
          let smCx = fract(uv.x) * 2.0;
          ${PL_PUFF_WGSL}
          // a steady rise (slowing a little near the top)
          let smY = mix(${f(PL_WISP_H * 0.6)}, smTop, 1.0 - pow(1.0 - smAge, 1.35));
          let smK = smY / smTop;
          // ONE snaking column: every puff rides the same curve of height and time (+ a small jitter)
          let smCurve = (sin(smY * 1.15 - smTime * 0.75) * 0.24 * smK + sin(smY * 2.6 - smTime * 1.45 + 1.3) * 0.07 * smK) * material.plLook.y;
          let smDrift = smCurve + (smR1 - 0.5) * material.plLook2.x * smK;
          let smC = smP + vec3<f32>(0.0, smY, 0.0) + smWd * material.smWind.z * pow(smK, 1.4) + smSide * smDrift;
          let smW = mix(material.plLook2.y, material.plLook.x, pow(smAge, 0.75)) * (0.85 + 0.3 * smR2);
          let smToCam = normalize(camera.uCameraPosition - smC);
          let smRight = normalize(cross(vec3<f32>(0.0, 1.0, 0.0), smToCam) + vec3<f32>(1e-4, 0.0, 0.0));
          let smUp = cross(smToCam, smRight);
          smP = smC + smRight * (smCx - 0.5) * smW + smUp * (uv.y - 0.5) * smW * 1.8;
        }
        position = vec4<f32>(smP, position.w);
      }`,
    },
    fragment: {
      material: /* wgsl */ `
  {
    let smTime = material.smWind.w;
    if (input.vUV.x < 9.5) {
      let smT = clamp(input.vUV.y, 0.0, 1.0);
      let smX = abs(fract(input.vUV.x) - 0.5) * 2.0;
      albedo = vec3<f32>(0.74, 0.76, 0.81);
      let smFade = smoothstep(0.0, 0.2, smT) * (1.0 - smoothstep(0.55, 1.0, smT));
      alpha = clamp(smFade * material.smInk.w * 0.8 * (1.0 - smoothstep(0.5, 1.0, smX)), 0.0, 1.0);
    } else {
      let smPI = floor(input.vUV.x) - 10.0;
      ${PL_PUFF_WGSL}
      let smQ = vec2<f32>(fract(input.vUV.x) * 4.0 - 1.0, input.vUV.y * 2.0 - 1.0);
      let smR = length(smQ);
      // a soft body frayed by drifting value noise (no hard disc edge, no ink rim)
      let smN = plNoise(smQ * 2.2 + vec2<f32>(smR1 * 7.0, smAge * 1.6 + smR2 * 5.0)) * 0.65
              + plNoise(smQ * 5.0 + vec2<f32>(smR2 * 3.0, smAge * 2.4)) * 0.35;
      let smBody = 1.0 - smoothstep(0.2, 1.0, smR + (smN - 0.5) * 0.6);
      let smFade = smoothstep(0.0, 0.12, smAge) * (1.0 - smoothstep(0.35, 1.0, smAge));
      // pale grey-blue, a little lighter on top of each puff, paler with height (no ball shading)
      let smShade = mix(0.55, 1.0, smoothstep(-1.0, 1.0, smQ.y)) * mix(0.75, 1.0, smAge);
      albedo = mix(vec3<f32>(0.58, 0.6, 0.67), vec3<f32>(0.74, 0.77, 0.82), smShade);
      alpha = clamp(smBody * smFade * mix(material.plLook.z, material.plLook.w, smAge), 0.0, 1.0);
    }
  }
`,
    },
  },
};

export interface CampSmoke {
  mesh: Mesh3D;
}

/** Builds the ink smoke at `at` (world position above the flame tips). */
export function buildCampSmoke(parent: Container3D, at: { x: number; y: number; z: number }): CampSmoke {
  const b = new MeshBuilder();
  // rest positions span the smoke's real volume (lean + drift + puff size), so the culling bounds are right; the
  // vertex bit places every vertex itself
  const R = NAT_PLUME_ON ? 3.4 : 2.8;
  const H = (NAT_PLUME_ON ? PL_TOP : TOP) + 1.2;
  const puffs = NAT_PLUME_ON ? PL_PUFFS : PUFFS;
  for (let r = 0; r < WISPS; r++) {
    b.beginPart();
    const base = b.vertexCount;
    for (let i = 0; i <= SEGS; i++) {
      const t = i / SEGS;
      const y = at.y + t * H;
      b.vertex([at.x - R, y, at.z - R], [0, 0, 1], [r, t]);
      b.vertex([at.x + R, y, at.z + R], [0, 0, 1], [r + 0.999, t]);
    }
    for (let i = 0; i < SEGS; i++) {
      const a = base + i * 2;
      b.triangle(a, a + 1, a + 3);
      b.triangle(a, a + 3, a + 2);
    }
    b.endPart();
  }
  for (let p = 0; p < puffs; p++) {
    b.beginPart();
    const base = b.vertexCount;
    const y = at.y + (p / (puffs - 1)) * H;
    const u = 10 + p;
    b.vertex([at.x - R, y, at.z - R], [0, 0, 1], [u, 0]);
    b.vertex([at.x + R, y, at.z - R], [0, 0, 1], [u + 0.5, 0]);
    b.vertex([at.x + R, y, at.z + R], [0, 0, 1], [u + 0.5, 1]);
    b.vertex([at.x - R, y, at.z + R], [0, 0, 1], [u, 1]);
    b.triangle(base, base + 1, base + 2);
    b.triangle(base, base + 2, base + 3);
    b.endPart();
  }
  const material = new FlatMaterial({ alphaMode: 'blend', doubleSided: true, extraBits: [NAT_PLUME_ON ? campPlumeBit : campSmokeBit], label: 'camp-smoke' });
  material.state.depthMask = false;
  material.data.smBase = [at.x, at.y, at.z, NAT_PLUME_ON ? PL_TOP : TOP];
  material.data.smWind = [WIND.dirX, WIND.dirZ, NAT_PLUME_ON ? PL_LEAN : 1.6, 0];
  material.data.smInk = NAT_SMOKE_ON ? [0.55, 0.55, 0.68, 0.3] : [0.12, 0.14, 0.26, 0.3];
  if (NAT_PLUME_ON) {
    // plLook (top width m, column snake x, alpha young, alpha old), plLook2 (puff side jitter m, base width m)
    // (sweeps t4 sw1 / sw2: 1.0 top width + alpha 0.3 read as a thin even stripe; this widens up like a plume)
    const PL = { widthTop: 2.2, snake: 2.4, alphaYoung: 0.4, alphaOld: 0.14, jitter: 0.45, widthBase: 0.22 };
    const writePl = () => {
      material.data.plLook = [PL.widthTop, PL.snake, PL.alphaYoung, PL.alphaOld];
      material.data.plLook2 = [PL.jitter, PL.widthBase, 0, 0];
      (material as unknown as { update?(): void }).update?.();
    };
    writePl();
    (globalThis as unknown as Record<string, unknown>).__natPlume = (o: Partial<typeof PL> = {}) => {
      Object.assign(PL, o);
      writePl();
      return { ...PL };
    };
  }
  registerLookTicker((time) => {
    (material.data.smWind as Float32Array)[3] = time;
    material.update();
  });
  const mesh = new Mesh3D({ geometry: b.toGeometry(), material, castShadow: false, receiveShadow: false, label: 'camp-smoke', parent });
  return { mesh };
}
