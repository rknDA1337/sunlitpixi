import { Container3D, Geometry3D, Material3D, Mesh3D, type ShaderBit } from '@pixi/3d';
import { createSimplexNoise3D, hexToLinear } from '../../../geometry/kit/index.ts';
import { probeMaterial } from '../../../look/gi/probes/probeLook';
import { inkMaskBit, registerInkMaskMaterial } from '../../../look/inkMask';
import { PALETTE } from '../../../look/palette';
import { applyPbrLight, pbrLightGiBit } from '../../../look/pbr/pbrLight';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { FORD_STONES } from '../foliage/pathStones';
import { rimRadius } from '../foliage/islandRim';
import { type Course, groundY, insideRim } from './course';
import { bindWaterTex } from './waterTextures';

const sstep = (e0: number, e1: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

const quintic = (t: number): number => {
  const c = Math.min(1, Math.max(0, t));
  return c * c * c * (c * (c * 6 - 15) + 10);
};

export interface StreamProfile {
  /** Level water surface Y at each course section. */
  waterY: Float64Array;
  /** Arc length of the rim lip. */
  lipS: number;
}

/**
 * Computes a physically level-across-width, smoothly graded water surface elevation profile along `course`.
 * At s = 0, waterY[0] === basinY with zero slope so the spring basin and river join seamlessly.
 */
export function computeStreamProfile(course: Course, basinY: number): StreamProfile {
  const secs = course.sections;
  const K = secs.length;
  const raw = new Float64Array(K);
  const lipS = course.length;

  for (let k = 0; k < K; k++) {
    const s = secs[k];
    const hw = s.w * 0.5;
    const yc = groundY(s.x, s.z);
    const yl = groundY(s.x + s.nx * hw, s.z + s.nz * hw);
    const yr = groundY(s.x - s.nx * hw, s.z - s.nz * hw);
    // water-9: level with the LOW bank (+3.5 cm), so neither bank needs a raised curb to hold the water; on the higher
    // side the ribbon rides as a film over the ground (ribbon.ts, groundY + 0.04). Was max(yc + 0.058, max(yl, yr) + 0.018)
    let y = Math.min(yl, yr) + 0.035;

    // Near ford stones: match the stepping stone reference level (groundY + 0.068) so stones sit 10-13 cm proud
    let minFord = Infinity;
    for (const f of FORD_STONES) {
      minFord = Math.min(minFord, Math.hypot(s.x - f.x, s.z - f.z));
    }
    if (minFord < 3.0) {
      const fk = 1 - sstep(0.6, 3.0, minFord);
      y = y * (1 - fk) + (yc + 0.068) * fk;
    }

    raw[k] = y;
  }

  // Smooth along-stream to eliminate terrain grid triangle jitter while keeping floor clearance
  let cur = Float64Array.from(raw);
  const tmp = new Float64Array(K);
  for (let pass = 0; pass < 2; pass++) {
    for (let k = 0; k < K; k++) {
      let sum = 0;
      let wsum = 0;
      for (let dk = -3; dk <= 3; dk++) {
        const j = Math.min(K - 1, Math.max(0, k + dk));
        const w = 4 - Math.abs(dk);
        sum += cur[j] * w;
        wsum += w;
      }
      tmp[k] = Math.max(cur[k] - 0.015, sum / wsum);
    }
    cur.set(tmp);
  }

  // C1 quintic spillway transition from basinY at s=0 into channel over [0, 2.8] m
  for (let k = 0; k < K; k++) {
    const q = quintic(secs[k].s / 2.8);
    cur[k] = basinY + (cur[k] - basinY) * q;
  }

  return { waterY: cur, lipS };
}

const SUMMER = SLICE.season === 'summer';

/**
 * PBR Riverbed & Embankment ShaderBit (runs before pbrLightGiBit).
 * Blends submerged river pebbles (riverbedA/B) with wet mossy rock/earth embankments (bankA/B),
 * adds height-relative capillary wetness, animated Voronoi caustics on submerged stones, and
 * season-matched mossy turf blending on the outer shoulder.
 */
export const streamBedBit: ShaderBit = {
  name: 'streamBedPbr',
  textures: ['sbBedA', 'sbBedB', 'sbBankA', 'sbBankB'],
  bindings: {
    material: {
      sbTime: 'vec4<f32>', // (time, causticsStrength, seasonSummer01, unused)
      sbMoss: 'vec4<f32>', // linear moss/turf blend rgb, strength
      sbEarth: 'vec4<f32>', // water-9: damp earth at the waterline (linear rgb), unused
      sbBedLo: 'vec4<f32>', // water-9: calm wet pebble range, dark end (linear rgb), hue keep
      sbBedHi: 'vec4<f32>', // water-9: calm wet pebble range, light end (linear rgb), unused
      sbInk: 'vec4<f32>',  // paper rgb, amount
    },
  },
  gpu: {
    header: /* wgsl */ `
fn sbUnpackN(b: vec4<f32>, str: f32) -> vec3<f32> {
  let xy = (b.xy * 2.0 - 1.0) * str;
  let z = sqrt(max(1.0 - dot(xy, xy), 0.04));
  return normalize(vec3<f32>(xy, z));
}
`,
    fragment: {
      material: /* wgsl */ `
  var sbInkOut: f32 = 0.0;
  {
    let sbPebW = clamp(input.vColor.r, 0.0, 1.0);
    let sbWaterRel = input.vColor.b; // 0.5 = waterline, <0.5 submerged, >0.5 above water
    let sbP = input.vPosition.xz;
    let sbRot = mat2x2<f32>(0.6, -0.8, 0.8, 0.6);

    // Dual-tap world-space UVs to break tiling
    let uvBed1 = vec2<f32>(sbP.x, -sbP.y) * 0.62; // water-10 r2: 0.53 -> 0.62 (water-9: 0.85 -> 0.53)
    let uvBed2 = sbRot * uvBed1 * 1.73 + vec2<f32>(0.37, 0.19);
    let bedA1 = sampleSbBedA(uvBed1);
    let bedA2 = sampleSbBedA(uvBed2);
    let bedB1 = sampleSbBedB(uvBed1);
    let bedB2 = sampleSbBedB(uvBed2);

    let uvBnk1 = vec2<f32>(sbP.x, -sbP.y) * 0.58;
    let uvBnk2 = sbRot * uvBnk1 * 1.67 + vec2<f32>(0.53, 0.29);
    let bnkA1 = sampleSbBankA(uvBnk1);
    let bnkA2 = sampleSbBankA(uvBnk2);
    let bnkB1 = sampleSbBankB(uvBnk1);
    let bnkB2 = sampleSbBankB(uvBnk2);

    let bedAlbS = mix(bedA1.rgb, bedA2.rgb, 0.14); // water-10 r2: 0.35 -> 0.14 (the second tap smeared the stones)
    let bnkAlbS = mix(bnkA1.rgb, bnkA2.rgb, 0.35);
    let bedH = mix(bedA1.a, bedA2.a, 0.14);
    let bnkH = mix(bnkA1.a, bnkA2.a, 0.35);

    // Height-modulated blend between river pebbles and mossy embankment rock
    let hBlend = clamp(sbPebW + (bedH - bnkH) * 0.35, 0.0, 1.0);
    let pebK = smoothstep(0.25, 0.75, hBlend);

    // water-9: calm pebbles: the texture's luminance remapped into a muted wet slate / ochre range (the black-and-white
    // speckle competed with the refraction and the caustics), a quarter of its own hue kept
    let lumW = vec3<f32>(0.2126, 0.7152, 0.0722);
    let bedLin = pow(bedAlbS, vec3<f32>(2.2));
    let bedLum = dot(bedLin, lumW);
    let bedHue = mix(vec3<f32>(1.0), bedLin / max(bedLum, 1e-3), material.sbBedLo.w);
    // water-10 r2 (Neon fix B1): the value spans the texture's measured linear luminance (p5..p95 = 0.066..0.439), and the
    // height darkens the crevices (height p5..p95 = 0.14..0.75), so single wet pebbles read through the water
    let bedVal = smoothstep(0.06, 0.45, bedLum);
    let bedCrev = mix(0.42, 1.12, smoothstep(0.14, 0.75, bedH));
    let bedCalm = mix(material.sbBedLo.rgb, material.sbBedHi.rgb, bedVal) * bedHue * bedCrev;
    // the bank: damp earth at the waterline into season moss on the shoulder, the bank texture as value detail only
    let bnkLin = pow(bnkAlbS, vec3<f32>(2.2));
    let bnkLum = dot(bnkLin, lumW);
    // water-9 r2: damp earth only as a thin line at the waterline (~0.06-0.15 m), broken by the bank texture; moss beyond
    let sbRelN = sbWaterRel + (bnkH - 0.5) * 0.3;
    let mossK = smoothstep(0.55, 0.61, sbRelN);
    let bankCol = mix(material.sbEarth.rgb, material.sbMoss.rgb, mossK) * (0.72 + 0.56 * smoothstep(0.015, 0.3, bnkLum));
    var alb = mix(bankCol, bedCalm, pebK);
    let lum = dot(alb, lumW);

    let nBed = normalize(mix(sbUnpackN(bedB1, 0.85), sbUnpackN(bedB2, 0.6), 0.3));
    let nBnk = normalize(mix(sbUnpackN(bnkB1, 0.85), sbUnpackN(bnkB2, 0.6), 0.3));
    let nLocal = normalize(mix(nBnk, nBed, pebK));
    // Blend tangent-like XY perturbation onto geometric world normal (mostly +Y)
    let gN = normalize(normal);
    normal = normalize(vec3<f32>(gN.x + nLocal.x * 0.55, max(gN.y, 0.25), gN.z - nLocal.y * 0.55));

    let rawRough = mix(mix(bnkB1.b, bnkB2.b, 0.35), mix(bedB1.b, bedB2.b, 0.35), pebK);
    let rawAo = mix(mix(bnkB1.a, bnkB2.a, 0.35), mix(bedB1.a, bedB2.a, 0.35), pebK);

    // Physical height-relative wetness gated by channel mask (input.vColor.g = 1 inside/beside water, 0 on outer skirt):
    // sbWaterRel < 0.50 = submerged; 0.50..0.70 = capillary wet shoreline; > 0.70 = mossy earthen bank
    let sbInCh = clamp(input.vColor.g, 0.0, 1.0);
    let subK = (1.0 - smoothstep(0.46, 0.53, sbWaterRel)) * sbInCh;
    let wetBand = (1.0 - smoothstep(0.53, 0.6, sbRelN)) * sbInCh; // water-9 r2: the same thin broken line (was 0.52..0.72)
    let wetAmt = max(subK, wetBand);
    // water-10 r2 (Neon fix B1): submerged stones stay 72 % bright with a darker channel centre (vColor.b = trough,
    // 0.12 centre .. 0.38 edge); the damp shoreline line stays 58 %
    let troughAo = mix(0.76, 1.0, smoothstep(0.12, 0.38, sbWaterRel));
    alb *= mix(1.0, 0.72 * troughAo, subK) * mix(1.0, 0.58, wetBand * (1.0 - subK));
    roughness = mix(clamp(rawRough * 0.95, 0.5, 0.96), 0.24, wetAmt);
    occlusion = mix(0.6, 1.0, rawAo);

    // water-9: the outer columns feather into the meadow with a noisy, organic edge (no straight bank line)
    let sbFade = clamp(input.vColor.a, 0.0, 1.0);
    // a slow world noise (~14 m) makes the strip wide in some places and narrow in others (not a ruler line)
    let sbWide = sampleSbBankA(sbP * 0.07 + vec2<f32>(0.31, 0.77)).a;
    if (sbFade < 0.999 && sbFade + (bnkH - 0.5) * 0.7 + (bedA1.a - 0.5) * 0.35 + (sbWide - 0.5) * 0.8 < 0.5) {
      discard;
    }

    albedo = alb;
    alpha = 1.0;

    let pxW = max(fwidth(sbWaterRel), 1e-4);
    if (material.inkMask.x > 0.0 || material.inkMask.y < 1.19) {
      let ik = inkMaskAt(input.vPosition);
      albedo = mix(albedo, material.sbInk.rgb, ik * material.sbInk.w);
      let wl = abs(sbWaterRel - 0.5);
      // broken, hand-drawn waterline strokes (no ruler-straight rails along the stream)
      // water-9 (go 1): in ink preset 3 (inkMix ~1) the waterline is a firmer, mostly unbroken stroke
      let sbP3 = smoothstep(0.6, 0.95, material.inkMask.x);
      let dashN = bnkH * 0.6 + bedA2.a * 0.4;
      let dash = mix(smoothstep(0.42, 0.58, dashN), smoothstep(0.18, 0.3, dashN), sbP3);
      sbInkOut = (1.0 - smoothstep(pxW * mix(1.1, 1.7, sbP3), pxW * mix(2.2, 3.4, sbP3), wl)) * ik * dash;
    }
  }
`,
      end: /* wgsl */ `
  finalColor = mix(finalColor, vec3<f32>(0.0), sbInkOut);
`,
    },
  },
};

export function createStreamBedMaterial(label = 'meadow-stream-bed'): Material3D {
  const m = new Material3D({
    baseColor: 0xffffff,
    metallic: 0,
    roughness: 0.75,
    vertexColors: true,
    extraBits: [streamBedBit, pbrLightGiBit, inkMaskBit],
    label,
  });
  applyPbrLight(m, { zone: 'meadow' });
  probeMaterial(m as never, 'meadow', 'stone');
  // water-9: Neon r2 / j4 bank colours: damp earth #4B3E2E into moss #5A7430 (summer) / #7D6E3A (autumn); calm bed
  const moss = hexToLinear(SUMMER ? 0x5a7430 : 0x7d6e3a);
  const earth = hexToLinear(0x4b3e2e);
  // water-10 (Neon r1 step 1): warmer, lighter calm pebbles seen through the clear water (was #3F494B..#5E6863 / #4A4942..#67645A)
  // water-10 r2: wider calm range (summer #3B352D..#968970, autumn #42382B..#9E8A68), hue keep 0.55
  const bedLo = hexToLinear(SUMMER ? 0x3b352d : 0x42382b);
  const bedHi = hexToLinear(SUMMER ? 0x968970 : 0x9e8a68);
  const paper = hexToLinear(PALETTE.paperMeadow);
  // water-10: bed caustics off (0.65 -> 0): the water shader now draws sun- and shadow-gated caustics itself
  m.data.sbTime = new Float32Array([0, 0, SUMMER ? 1 : 0, 0]);
  m.data.sbMoss = new Float32Array([moss[0], moss[1], moss[2], 0.9]);
  m.data.sbEarth = new Float32Array([earth[0], earth[1], earth[2], 0]);
  m.data.sbBedLo = new Float32Array([bedLo[0], bedLo[1], bedLo[2], 0.55]); // water-10: hue keep 0.25 -> 0.35 -> 0.55 (r2)
  m.data.sbBedHi = new Float32Array([bedHi[0], bedHi[1], bedHi[2], 0]);
  m.data.sbInk = new Float32Array([paper[0], paper[1], paper[2], 0.85]);
  bindWaterTex(m, 'sbBedA', 'riverbedA');
  bindWaterTex(m, 'sbBedB', 'riverbedB');
  bindWaterTex(m, 'sbBankA', 'bankA');
  bindWaterTex(m, 'sbBankB', 'bankB');
  registerInkMaskMaterial(m as never);
  return m;
}

export interface RiverbedResult {
  mesh: Mesh3D;
  material: Material3D;
}

/**
 * Builds the sculpted PBR riverbed & undulating mossy embankments for `?slice=1`.
 * Seats the water sheet inside an organic earthen/pebbly channel with wet shoreline margins,
 * tapering smoothly to 0 at the ford crossing, basin outflow notch, and waterfall lip.
 */
export function buildRiverbed(
  parent: Container3D,
  course: Course,
  profile: StreamProfile,
): RiverbedResult {
  const secs = course.sections;
  const K = secs.length;
  const nBerm = createSimplexNoise3D(7719);

  // Advance until both banks have exited the curved rim so the north/south corner wedges are covered
  let kEnd = K - 1;
  for (let k = 1; k < K; k++) {
    const s = secs[k];
    const hw = s.w * 0.5;
    if (!insideRim(s.x + s.nx * hw, s.z + s.nz * hw) && !insideRim(s.x - s.nx * hw, s.z - s.nz * hw)) {
      kEnd = k;
      break;
    }
  }

  // Lateral offsets: 7 channel stations + 5 bank shoulder/skirt stations per side = 17 columns
  // Negative = right bank (-nx), Positive = left bank (+nx)
  const SUB_FRAC = [-1.0, -0.68, -0.34, 0.0, 0.34, 0.68, 1.0];
  const BANK_OUT = [0.06, 0.24, 0.48, 0.76, 1.05]; // gentle mossy riverbank (strictly < 1.16 m overlook wall N-3)
  // water-9: flush banks. Lift over the terrain (it covers the terrain's stair-stepped bank tint) fading outward; the
  // outer two columns feather out by a noisy discard (vColor.a). Lateral wetness code in vColor.b (see streamBedBit).
  const BANK_LIFT = [0.03, 0.026, 0.022, 0.016, 0.01];
  const BANK_REL = [0.56, 0.66, 0.78, 0.9, 1.0];
  const BANK_FADE = [1, 0.95, 0.55, 0.15, 0.0]; // water-9 r2: the visible strip ends near col 2 (was [1, 1, 0.92, 0.5, 0])
  const nCols = SUB_FRAC.length + BANK_OUT.length * 2; // 17

  const vertCount = (kEnd + 1) * nCols;
  const positions = new Float32Array(vertCount * 3);
  const normals = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);
  const colors = new Float32Array(vertCount * 4);
  const indices: number[] = [];

  for (let k = 0; k <= kEnd; k++) {
    const sec = secs[k];
    const wy = profile.waterY[k];
    const hw = sec.w * 0.5;

    // Bend strength for cut-bank (outer) vs point-bar (inner) asymmetry
    const a0 = secs[Math.max(0, k - 4)];
    const a1 = secs[Math.min(K - 1, k + 4)];
    const turn = (a1.tx - a0.tx) * sec.nx + (a1.tz - a0.tz) * sec.nz;
    const bend = Math.max(-1, Math.min(1, turn * 4.5));

    // Clearance tapers: basin outflow [0..1.4 m], waterfall lip [lipS-3.5 .. lipS-0.6]
    const basinClear = sstep(0.0, 1.5, sec.s);
    const lipClear = 1 - sstep(profile.lipS - 3.6, profile.lipS - 0.6, sec.s);

    // water-9 r2: each bank's width swells and thins along the stream (+-30 %, ~9 m waves, own noise per side), so the
    // two bank edges never run parallel
    const wR = Math.min(1.35, Math.max(0.65, 1 + 0.42 * nBerm(sec.s * 0.11, 3.1, 0.5)));
    const wL = Math.min(1.35, Math.max(0.65, 1 + 0.42 * nBerm(sec.s * 0.11, 8.7, 0.5)));
    const colSpecs: { lat: number; isChannel: boolean; bankIdx: number; side: number }[] = [];
    for (let i = BANK_OUT.length - 1; i >= 0; i--) {
      colSpecs.push({ lat: -(hw + BANK_OUT[i] * wR), isChannel: false, bankIdx: i, side: -1 });
    }
    for (let i = 0; i < SUB_FRAC.length; i++) {
      colSpecs.push({ lat: SUB_FRAC[i] * hw, isChannel: true, bankIdx: -1, side: 0 });
    }
    for (let i = 0; i < BANK_OUT.length; i++) {
      colSpecs.push({ lat: hw + BANK_OUT[i] * wL, isChannel: false, bankIdx: i, side: 1 });
    }

    for (let c = 0; c < nCols; c++) {
      const spec = colSpecs[c];
      const x = sec.x + sec.nx * spec.lat;
      const z = sec.z + sec.nz * spec.lat;
      const gy = groundY(x, z);

      let minFord = Infinity;
      for (const f of FORD_STONES) minFord = Math.min(minFord, Math.hypot(x - f.x, z - f.z));
      const fordClear = sstep(1.3, 3.1, minFord);
      const clear = basinClear * lipClear * fordClear;

      let y: number;
      let pebW: number;
      let inChannelMask: number;
      if (spec.isChannel) {
        // Channel bed: gently recessed below waterY, always >= gy + 0.012 so terrain never pokes through
        const edgeDist = Math.abs(spec.lat) / Math.max(hw, 0.1);
        const centerK = 1 - edgeDist * edgeDist;
        const targetDrop = 0.032 + 0.065 * centerK;
        // water-10 r2 (Neon fix C): the edge sits flush on the ground (no dark wall up to the bank where the water is
        // raised, e.g. at the ford); the middle sinks halfway toward the old recess; never under the terrain
        const bankJoinY = gy + 0.012;
        y = bankJoinY + Math.max(0, wy - targetDrop - bankJoinY) * centerK * 0.5;
        y = Math.max(gy + 0.012, Math.min(y, wy - 0.018));
        pebW = 0.85 + 0.15 * (1 - edgeDist);
        inChannelMask = 1.0;
      } else {
        const bi = spec.bankIdx;
        const nVal = nBerm(x * 0.35, 1.7, z * 0.35) * 0.65 + nBerm(x * 0.9, 4.2, z * 0.9) * 0.35;
        const isOuter = spec.side * bend < 0;
        // flush with the terrain (no curb): a few cm over it, gently undulating; tucked under it at the ford, the basin
        // notch and the lip (clear < 1) and outside the rim
        y = gy + Math.max(0.004, BANK_LIFT[bi] + nVal * 0.006) * (0.35 + 0.65 * clear);
        if (!insideRim(x, z)) y = Math.min(y, gy - 0.02);
        const barGravel = isOuter ? 0.0 : Math.abs(bend) * 0.35;
        pebW = Math.max(0, (1 - bi / 1.8) * (0.55 + barGravel));
        inChannelMask = bi === 0 ? 0.65 : 0.0;
      }

      const v = k * nCols + c;
      const edgeClear = Math.hypot(x, z) - rimRadius(Math.atan2(z, x));
      if (edgeClear > -0.15) {
        const tuck = sstep(-0.15, 0.05, edgeClear);
        y = y * (1 - tuck) + (gy - 0.08) * tuck;
      }
      positions[v * 3] = x;
      positions[v * 3 + 1] = y;
      positions[v * 3 + 2] = z;
      uvs[v * 2] = x;
      uvs[v * 2 + 1] = z;
      colors[v * 4] = pebW;
      colors[v * 4 + 1] = inChannelMask;
      // water-9: wetness by lateral position (the flush bank can sit below the level water on the low side)
      // water-10 r2 (Neon fix B1): in the channel, b carries the across-channel trough (0.12 centre .. 0.38 edge, the
      // shader's trough AO; it stays under the 0.46 submerged threshold and the moss / wet-line ramps)
      const chE = spec.isChannel ? Math.abs(spec.lat) / Math.max(hw, 0.1) : 0;
      colors[v * 4 + 2] = spec.isChannel ? 0.12 + 0.26 * chE * chE : BANK_REL[spec.bankIdx];
      const rimFade = 1 - sstep(-0.2, 0.0, edgeClear);
      colors[v * 4 + 3] = (spec.isChannel ? 1 : BANK_FADE[spec.bankIdx]) * rimFade;
    }
  }

  // Triangulate with +Y upward winding & accumulate smooth vertex normals
  const vPos = (i: number, c: number) => positions[i * 3 + c];
  for (let k = 0; k < kEnd; k++) {
    for (let c = 0; c < nCols - 1; c++) {
      const a = k * nCols + c;
      const b = a + 1;
      const cc = (k + 1) * nCols + c + 1;
      const d = (k + 1) * nCols + c;
      const e1x = vPos(b, 0) - vPos(a, 0);
      const e1z = vPos(b, 2) - vPos(a, 2);
      const e2x = vPos(cc, 0) - vPos(a, 0);
      const e2z = vPos(cc, 2) - vPos(a, 2);
      const ny = e1z * e2x - e1x * e2z;
      if (ny >= 0) {
        indices.push(a, b, cc, a, cc, d);
      } else {
        indices.push(a, cc, b, a, d, cc);
      }
    }
  }

  for (let i = 0; i < indices.length; i += 3) {
    const i0 = indices[i], i1 = indices[i + 1], i2 = indices[i + 2];
    const ax = vPos(i1, 0) - vPos(i0, 0), ay = vPos(i1, 1) - vPos(i0, 1), az = vPos(i1, 2) - vPos(i0, 2);
    const bx = vPos(i2, 0) - vPos(i0, 0), by = vPos(i2, 1) - vPos(i0, 1), bz = vPos(i2, 2) - vPos(i0, 2);
    const nx = ay * bz - az * by;
    const ny = az * bx - ax * bz;
    const nz = ax * by - ay * bx;
    for (const idx of [i0, i1, i2]) {
      normals[idx * 3] += nx;
      normals[idx * 3 + 1] += ny;
      normals[idx * 3 + 2] += nz;
    }
  }
  for (let v = 0; v < vertCount; v++) {
    const nx = normals[v * 3], ny = normals[v * 3 + 1], nz = normals[v * 3 + 2];
    const l = Math.hypot(nx, ny, nz) || 1;
    normals[v * 3] = nx / l;
    normals[v * 3 + 1] = ny / l;
    normals[v * 3 + 2] = nz / l;
  }

  const geometry = new Geometry3D({
    positions,
    normals,
    uvs,
    colors,
    indices: new Uint32Array(indices),
  });
  const material = createStreamBedMaterial('meadow-stream-bed');
  const mesh = new Mesh3D({
    geometry,
    material,
    castShadow: false,
    receiveShadow: true,
    label: 'meadow-stream-bed',
    parent,
  });
  return { mesh, material };
}
