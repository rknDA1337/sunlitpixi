import type { Material3D, ShaderBit } from '@pixi/3d';
import type { MeshBuilder } from '../../geometry/kit/index.ts';
import { INK_STATE } from '../inkMask';
import { registerLookTicker } from '../lookClock';
import { LIGHTS, lin } from '../palette';
import { SLICE } from '../pbr/sliceFlag';
import { SLICE_SUN_DIR } from '../pbr/sliceLook';
import { REFL10 } from './refl10Flag';

/**
 * refl-10 step 5D (owner: refl-10, wave 10): wet stream-side stones.
 * Default ON with refl10; `refl10Wet=0` = off.
 *
 * A wet band just above the waterline (Neon r8 values): soaked (h <= 0.09 m), a capillary fringe to 0.18 m, a damp
 * matte halo to 0.24 m, the band edge broken by 2-octave world noise (+-0.03 m) and lapping on the look clock (+-1.9 cm, ~3 s). Before the
 * PBR light (`wetStoneBit`, extraBits): porosity darkening (x0.35 / 0.39 / 0.44) + chroma lift x1.05 (x1.24 pushed
 * the lilac-grey stone to maroon), wet moss x0.58 darker / x1.30 saturation at velvet roughness 0.34, stone roughness
 * -> 0.06..0.13, the meniscus pulls the detail normal 65 % toward the vertex normal. After the light (`wetStonePostBit`,
 * postBits): a clearcoat sky on the upward shoulders and tops (x0.22, Fresnel 0.02 + 0.98 (1 - N.V)^4.5; Neon r9), a wet sun clearcoat (N.H^36 x0.38 + N.H^160
 * x1.15, faded out where the direct light is ~0, i.e. in shadow), no turquoise bounce (it read as a cyan glow rim:
 * s6d/sh_v.png); wet pixels soft-capped at knee 1.18 / ceiling 1.48 (steady <= 1.55); red floor min(0.025, 0.5 max(g, b)).
 * No SSR tag (Neon r7: the stream writes no depth; the IBL + sheen read cleaner and cost ~nothing).
 * Under the ink picture keys the wet amount goes to 0 (today's stones).
 *
 * Waterline sources: 'ford' = the 3 FORD_STONES (uniform xyz + radius) and the stream axis at the ford (the sunken
 * FORD_SINK slabs); 'bank' = per-vertex height above the water in COLOR_0.a (banks.ts, water-10's file: only once they
 * agree): a = clamp((y - wy + 0.05) / 0.30, 0, 0.98), 1 = no data (dry).
 */

const q: URLSearchParams | null = typeof location === 'undefined' ? null : new URLSearchParams(location.search);
/** Default ON (`refl10Wet=0` = off; active only while refl10 is on). */
export const REFL10_WET = { on: REFL10.on && q?.get('refl10Wet') !== '0' };

/** live tuning (probes must write material data directly: the look ticker does not run between a probe step and its capture) */
export const WET_LOOK = { lapAmp: 0.014, sheen: 0.22, bounce: 0, glint: 1 };

const HEADER = /* wgsl */ `
fn wsHash3(p: vec3<f32>) -> f32 {
  return fract(sin(dot(p, vec3<f32>(127.1, 311.7, 74.7))) * 43758.5453);
}
fn wsNoise3(p: vec3<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let a = mix(mix(wsHash3(i), wsHash3(i + vec3<f32>(1.0, 0.0, 0.0)), u.x), mix(wsHash3(i + vec3<f32>(0.0, 1.0, 0.0)), wsHash3(i + vec3<f32>(1.0, 1.0, 0.0)), u.x), u.y);
  let b = mix(mix(wsHash3(i + vec3<f32>(0.0, 0.0, 1.0)), wsHash3(i + vec3<f32>(1.0, 0.0, 1.0)), u.x), mix(wsHash3(i + vec3<f32>(0.0, 1.0, 1.0)), wsHash3(i + vec3<f32>(1.0, 1.0, 1.0)), u.x), u.y);
  return mix(a, b, u.z);
}
// (wet, damp) at world point p for height h above the still waterline; t = look time, lap = amplitude
fn wsBand(p: vec3<f32>, h0: f32, t: f32, lap: f32) -> vec2<f32> {
  let lp = lap * sin(t * 2.1 + dot(p.xz, vec2<f32>(1.7, 1.1))) + lap * 0.36 * sin(t * 3.4 - p.x * 2.9);
  let n = ((wsNoise3(p * 3.5) * 0.65 + wsNoise3(p * 8.9 + vec3<f32>(3.1, 7.3, 1.9)) * 0.35) - 0.5) * 0.06;
  let h = h0 - lp - n;
  let wet = smoothstep(0.18, 0.09, h);
  let damp = smoothstep(0.24, 0.12, h) * (1.0 - wet);
  return vec2<f32>(wet, damp);
}
`;

/** WGSL: h0 (height above the still waterline, m) and the source mask m for each waterline source */
const FORD_H = /* wgsl */ `
    var wsH0 = 9.0;
    var wsM = 0.0;
    {
      let wsP = input.vPosition;
      let wsM0 = 1.0 - smoothstep(material.wsF0.w - 0.12, material.wsF0.w, distance(wsP.xz, material.wsF0.xz));
      if (wsM0 > wsM) { wsM = wsM0; wsH0 = wsP.y - material.wsF0.y; }
      let wsM1 = 1.0 - smoothstep(material.wsF1.w - 0.12, material.wsF1.w, distance(wsP.xz, material.wsF1.xz));
      if (wsM1 > wsM) { wsM = wsM1; wsH0 = wsP.y - material.wsF1.y; }
      let wsM2 = 1.0 - smoothstep(material.wsF2.w - 0.12, material.wsF2.w, distance(wsP.xz, material.wsF2.xz));
      if (wsM2 > wsM) { wsM = wsM2; wsH0 = wsP.y - material.wsF2.y; }
      // the stream axis at the ford (sunken approach slabs): along z = wsA.x +- wsA.y, x = wsA2.x +- wsA2.y
      let wsAn = (wsNoise3(wsP * 1.7) - 0.5) * 0.5;
      let wsMa = (1.0 - smoothstep(material.wsA.y - 0.35, material.wsA.y, abs(wsP.z - material.wsA.x) + wsAn))
               * (1.0 - smoothstep(material.wsA2.y - 0.5, material.wsA2.y, abs(wsP.x - material.wsA2.x)));
      if (wsMa > wsM) { wsM = wsMa; wsH0 = wsP.y - material.wsA.z; }
    }`;
const BANK_H = /* wgsl */ `
    let wsA8 = input.vColor.a;
    let wsM = select(1.0, 0.0, wsA8 > 0.99);
    let wsH0 = wsA8 * 0.3 - 0.05;`;

type WetKind = 'ford' | 'bank';

const KIND_BINDINGS: Record<WetKind, Record<string, 'vec4<f32>'>> = {
  ford: { wsK: 'vec4<f32>', wsF0: 'vec4<f32>', wsF1: 'vec4<f32>', wsF2: 'vec4<f32>', wsA: 'vec4<f32>', wsA2: 'vec4<f32>' },
  bank: { wsK: 'vec4<f32>' },
};

function wetBit(kind: WetKind): ShaderBit {
  return {
    name: `wetStone${kind === 'ford' ? 'Ford' : 'Bank'}Refl10`,
    bindings: { material: KIND_BINDINGS[kind] },
    gpu: {
      header: HEADER,
      fragment: {
        material: /* wgsl */ `
  {
${kind === 'ford' ? FORD_H : BANK_H}
    // wsK = (look time, lap amplitude, 1 - ink keys, sheen)
    let wsW = wsBand(input.vPosition, wsH0, material.wsK.x, material.wsK.y) * wsM * material.wsK.z;
    if (wsW.x + wsW.y > 0.001) {
      let wsMoss = smoothstep(0.0, 0.05, albedo.g - max(albedo.r, albedo.b));
      let wsDark = mix(vec3<f32>(1.0), mix(vec3<f32>(0.35, 0.39, 0.44), vec3<f32>(0.58), wsMoss), wsW.x * 0.92 + wsW.y * 0.35);
      albedo *= wsDark;
      let wsL = dot(albedo, vec3<f32>(0.2126, 0.7152, 0.0722));
      albedo = max(mix(vec3<f32>(wsL), albedo, mix(1.0, mix(1.05, 1.3, wsMoss), wsW.x)), vec3<f32>(0.0));
      roughness = mix(roughness, mix(mix(0.06, 0.13, roughness), 0.34, wsMoss), wsW.x);
      normal = normalize(mix(normal, normalize(input.vNormal), wsW.x * 0.65));
    }
  }
`,
      },
    },
  };
}

function wetPostBit(kind: WetKind): ShaderBit {
  return {
    name: `wetStonePost${kind === 'ford' ? 'Ford' : 'Bank'}Refl10`,
    // the wsK / wsF / wsA bindings and the header come from wetBit (always paired with it)
    bindings: { material: { wsSky: 'vec4<f32>', wsSun: 'vec4<f32>', wsSunC: 'vec4<f32>' } },
    gpu: {
      fragment: {
        lobePostLighting: /* wgsl */ `
  {
${kind === 'ford' ? FORD_H : BANK_H}
    let wsW = wsBand(input.vPosition, wsH0, material.wsK.x, material.wsK.y) * wsM * material.wsK.z;
    if (wsW.x > 0.001) {
      let wsN = normalize(normal);
      let wsV = normalize(viewDir);
      let wsNdV = max(dot(wsN, wsV), 0.0);
      let wsUp = max(wsN.y, 0.0);
      // wsSky = (sky colour, stream bounce gain): the clearcoat sky on the upward shoulders and tops (Neon r8)
      var wsC = finalColor + material.wsSky.rgb * (0.02 + 0.98 * pow(1.0 - wsNdV, 4.5)) * wsW.x * material.wsK.w * smoothstep(0.25, 0.75, wsUp)
              + vec3<f32>(0.0644, 0.4793, 0.5271) * (1.0 - wsUp) * wsW.x * material.wsSky.w;
      // the wet sun clearcoat after the light (pbrLight's 1.12 cap would mute it); wsSun = (dir to the sun), wsSunC =
      // (sun colour, gain); in shadow the direct light is ~0, so the glint goes too
      let wsL = normalize(material.wsSun.xyz);
      let wsH = normalize(wsL + wsV);
      let wsNdH = max(dot(wsN, wsH), 0.0);
      let wsVis = smoothstep(0.02, 0.15, dot(directLight, vec3<f32>(0.2126, 0.7152, 0.0722)));
      wsC += material.wsSunC.rgb * (pow(wsNdH, 36.0) * 0.38 + pow(wsNdH, 160.0) * 1.15) * material.wsSunC.w * wsW.x
           * smoothstep(0.15, 0.65, wsUp) * smoothstep(0.05, 0.25, dot(wsN, wsL)) * wsVis;
      // soft cap knee 1.18, ceiling 1.48 (steady <= 1.55)
      let wsPk = max(wsC.r, max(wsC.g, wsC.b));
      if (wsPk > 1.18) {
        let wsX = (wsPk - 1.18) / 0.3;
        wsC *= (1.18 + 0.3 * wsX / (1.0 + wsX)) / wsPk;
      }
      // red floor scaled to the pixel: a flat 0.025 turned the near-black wet skirts maroon (s6e/sh_ford.png); R stays
      // > 0 wherever B > 0, so no line-key pixel (R = G = 0, B > 20), and >= 0.025 once max(g, 0.5 b) >= 0.05
      // (bank pebbles, 05:1x) 0.5 * max(g, 0.5 b): R > 0 wherever B > 0 (no line key), but red stays ~0.5 g, so blue-lit
      // wet stone does not turn plum (0.5 * max(g, b) lifted red up to green there)
      wsC.r = max(wsC.r, min(0.025, 0.5 * max(wsC.g, 0.5 * wsC.b)));
      finalColor = wsC;
    }
  }
`,
      },
    },
  };
}

const BITS: Partial<Record<WetKind, [ShaderBit, ShaderBit]>> = {};
const bitsFor = (kind: WetKind): [ShaderBit, ShaderBit] => (BITS[kind] ??= [wetBit(kind), wetPostBit(kind)]);

/** extraBits (before the PBR light) for a makePbrTriplanar stone; [] when 5D is off */
export const reflWetBits = (kind: WetKind): ShaderBit[] => (REFL10_WET.on ? [bitsFor(kind)[0]] : []);
/** postBits (after the PBR light); [] when 5D is off */
export const reflWetPostBits = (kind: WetKind): ShaderBit[] => (REFL10_WET.on ? [bitsFor(kind)[1]] : []);

/** Binds the wet data + the ticker (no-op when 5D is off). 'ford': the stones come from pathStones.ts (dynamic import:
 *  pathStones imports sliceHooks, which calls this). */
export function bindWetStone(m: Material3D, kind: WetKind): void {
  if (!REFL10_WET.on) return;
  const sky = lin(SLICE.season === 'autumn' ? 0xdcb8cc : 0x9ec8ff);
  m.data.wsK = [0, WET_LOOK.lapAmp, 1, WET_LOOK.sheen];
  m.data.wsSky = [sky[0], sky[1], sky[2], WET_LOOK.bounce];
  const sun = lin(LIGHTS.meadow.sunColor);
  m.data.wsSun = [SLICE_SUN_DIR[0], SLICE_SUN_DIR[1], SLICE_SUN_DIR[2], 0];
  m.data.wsSunC = [sun[0], sun[1], sun[2], WET_LOOK.glint];
  if (kind === 'ford') {
    // zero masks until the stones load (radius 0: nothing wet)
    for (const k of ['wsF0', 'wsF1', 'wsF2']) m.data[k] = [0, -999, 0, 0];
    m.data.wsA = [0, 0, -999, 0];
    m.data.wsA2 = [0, 0, 0, 0];
    void Promise.all([import('../../world/meadow/foliage/pathStones'), import('../../world/Heightfield')]).then(([ps, hf]) => {
      const st = ps.FORD_STONES;
      // the waterline at each stone: topY = ground + 0.06 + top above the water (pathStones fordStones())
      // (+0.085, Neon r8: riverbed ground + 0.068 plus the foam meniscus)
      const wys = st.map((f) => hf.sampleMeadowHeight(f.x, f.z) + 0.085);
      st.slice(0, 3).forEach((f, i) => (m.data[`wsF${i}`] = [f.x, wys[i], f.z, f.r + 0.35]));
      const n = Math.max(1, st.length);
      const cx = st.reduce((a, f) => a + f.x, 0) / n;
      const wy = wys.reduce((a, v) => a + v, 0) / n;
      // (Neon r9: narrower bank strip, waterline -3 cm there, so the landward halves of the approach slabs stay dry)
      m.data.wsA = [20.58, 0.95, wy - 0.03, 0];
      m.data.wsA2 = [cx, 2.6, 0, 0];
      m.update();
    });
  }
  m.update();
  registerLookTicker((time) => {
    const keys = Math.min(1, Math.max(INK_STATE.mix * 10, INK_STATE.selective));
    m.data.wsK = [time, WET_LOOK.lapAmp, 1 - keys, WET_LOOK.sheen];
    m.update();
  });
  (globalThis as Record<string, unknown>).__sunlitWet = { look: WET_LOOK, mats: [...(((globalThis as Record<string, unknown>).__sunlitWet as { mats?: Material3D[] } | undefined)?.mats ?? []), m] };
}

/**
 * 5D part 2 (bank pebbles, `stream/banks.ts`, water-10's file): the whole hook banks.ts needs, once water-10 agrees:
 *   1. in pushPebble: `const v0 = b.vertexCount;` before `b.append(...)`, then `markWetline(b, v0, wyWet);` after it (wyWet = the
 *      visible water: max(wy, ribbon film = groundY + 0.04) at the nearest interior ribbon column, rows k > 3);
 *   2. in the slice makePbrTriplanar call: `extraBits: reflWetBits('bank'), postBits: reflWetPostBits('bank'),`;
 *   3. after it: `bindWetStone(material, 'bank');`.
 * All three do nothing when refl10Wet is off (the alpha stays 1, no bits). markWetline writes each vertex's height
 * above the pebble's waterline into COLOR_0.a: a = clamp((y - wy + 0.05) / 0.30, 0, 0.98) (1 = no data = dry).
 */
export function markWetline(b: MeshBuilder, v0: number, wy: number): void {
  if (!REFL10_WET.on) return;
  for (let i = v0; i < b.vertexCount; i++) {
    const y = b.getPosition(i)[1];
    const c = b.getColor(i);
    b.setColorAt(i, [c[0], c[1], c[2], Math.min(0.98, Math.max(0, (y - wy + 0.05) / 0.3))]);
  }
}
