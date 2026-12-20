import type { ShaderBit } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { inkLineKeyBit } from '../inkLineKey';
import { inkMaskBit, registerInkMaskMaterial } from '../inkMask';
import { linScaled } from '../palette';
import { magicCoreBit } from './core';
import { MAGIC_HEX } from './magicPalette';
import { registerMagicKind } from './registry';

/**
 * 7A, the sun-orrery apse back (owner: magic-6; geometry + rings: architecture-6, `src/world/dungeon/sanctum/orreryApse.ts`).
 *
 * One flat opaque disc on the niche back panel. Behind it the bit draws a shallow coffered dome (all virtual, analytic):
 *  - a spherical cap, rim radius = the disc radius, depth ~0.8 m; the view ray refracts in a little (eta), so it stays
 *    calm at the side views;
 *  - 16 bronze meridian ribs + 3 ring ribs; 2 rows of sunken lapis coffers with 2 stepped frames (lit lower lip, dark
 *    upper lip under a fixed light from above-front); a small bronze boss in each outer coffer;
 *  - a CALM DARK CENTRE (oculus, r < ~0.9 m) behind the relic: deep lapis, no pattern, no emissive;
 *  - soft virtual shadows of the real rings (analytic annuli at their offsets in front of the disc) on the dome, so the
 *    turning rings sit in front of a real hollow;
 *  - the gold finale pulse (runeOrigin.w = 1) warms the lower dome a little (if the material is in pulseMaterials);
 *  - the ink picture (inkMaskAt > 0.5): look-dev's line key (src/look/inkLineKey.ts). Paper over the whole disc, the
 *    oculus pure paper; thin pale centre lines on the 3 ring ribs (oculus edge, row split, rim rib) and on the 16
 *    meridians (lighter, fading out by fwidth when the cells get small). The lines follow the virtual dome (parallax), so
 *    the hollow reads in ink too. One scale (`inkLines`, 0 = paper only) keeps them under the orrery and the relic,
 *    whose real depth lines the filter draws itself. `inkKey: false` falls back to the old plain navy.
 *    ON (wave 6): the additive `sanctum-oculus-shaft` (+ its pool) steps out of the ink picture
 *    (architecture's `inkOut`), else it drops the key over the whole dome (raw key blue in the finale ink beat:
 *    shots/magic/probe_apse_key4/_beat_crop.png). Architecture's niche light fades by max(INK_STATE.selective, mix), so
 *    the gold rings stay grey in the beat and on the end card (shots/magic/probe_apse_optb/_a_vs_b.png). Any new additive
 *    mesh in front of the dome needs the same inkOut.
 * Everything stays low luma (the rings and the relic must read in front of it).
 *
 * Frame: general (uniforms): origin = the disc centre (world), x / y axes in the disc plane, n = the disc normal (into
 * the room). Metres.
 */

const APSE_HEADER = /* wgsl */ `
// Far hit of the ray (q + s t, depth t) with a spherical cap (rim radius a, depth h) behind the plane depth 0.
fn mgpDome(q: vec2<f32>, s: vec2<f32>, a: f32, h: f32) -> f32 {
  let R = (a * a + h * h) / (2.0 * h);
  let zc = h - R;
  let A = dot(s, s) + 1.0;
  let B = dot(q, s) - zc;
  let C = dot(q, q) + zc * zc - R * R;
  return max((-B + sqrt(max(B * B - A * C, 0.0))) / A, 0.0);
}
// Annulus shadow: the point (p, depth t) seen from the light (l = per-metre xy travel toward the light while the depth
// shrinks) crosses the plane at depth -z (z in front of the disc). Returns the signed distance to the ring band.
fn mgpRingShadow(p: vec2<f32>, t: f32, l: vec2<f32>, ring: vec4<f32>) -> f32 {
  let x = p + l * (t + ring.z);
  let r = length(x);
  return abs(r - (ring.x + ring.y) * 0.5) - (ring.y - ring.x) * 0.5;
}
`;

const COLOUR_FIELDS = ['mgpLapis', 'mgpLapisDeep', 'mgpOculus', 'mgpBronze', 'mgpBronzeHi', 'mgpWarm', 'mgpInkCol'] as const;

const bindings: Record<string, 'vec4<f32>'> = {
  mgpO: 'vec4<f32>', // (origin xyz world, rim radius)
  mgpX: 'vec4<f32>', // (x axis, dome depth)
  mgpY: 'vec4<f32>', // (y axis, eta)
  mgpN: 'vec4<f32>', // (n axis into the room, rib phase rad)
  mgpRows: 'vec4<f32>', // ring ribs: (oculus edge, row split, rim rib, rib half width)
  mgpCof: 'vec4<f32>', // (frame step width, boss radius, shadow strength, light gain)
  mgpLight: 'vec4<f32>', // (light dir xyz in the local frame (x, y, n), shadow softness)
  mgpRing0: 'vec4<f32>', // real rings: (r in, r out, z in front of the disc, -)
  mgpRing1: 'vec4<f32>',
  mgpRing2: 'vec4<f32>',
  mgpInk: 'vec4<f32>', // ink picture: (line half width px, line coverage scale, meridian weight, key on 0 | 1)
};
for (const c of COLOUR_FIELDS) bindings[c] = 'vec4<f32>';

export const apseBit: ShaderBit = {
  name: 'sunlitMagicApse',
  requires: [magicCoreBit, inkLineKeyBit],
  bindings: { material: bindings },
  gpu: {
    header: APSE_HEADER,
    fragment: {
      material: /* wgsl */ `
  let mgpA = material.mgpO.w;
  let mgpRel = input.vPosition - material.mgpO.xyz;
  let mgpQ = vec2<f32>(dot(mgpRel, material.mgpX.xyz), dot(mgpRel, material.mgpY.xyz));
  let mgpIw = normalize(input.vPosition - camera.uCameraPosition.xyz);
  // local view dir with the disc normal as +Y for mgIntoVolume: (x, n, y)
  let mgpIl = vec3<f32>(dot(mgpIw, material.mgpX.xyz), dot(mgpIw, material.mgpN.xyz), dot(mgpIw, material.mgpY.xyz));
  let mgpDv = mgIntoVolume(mgpIl, material.mgpY.w);
  let mgpS = vec2<f32>(mgpDv.x, mgpDv.z) / -mgpDv.y;
  let mgpT = mgpDome(mgpQ, mgpS, mgpA, material.mgpX.w);
  let mgpHit = mgpQ + mgpS * mgpT;
  let mgpRho = length(mgpHit);
  let mgpFwR = fwidth(mgpRho);

  // dome normal (toward the room) and a 2-band light from above-front
  let mgpRs = (mgpA * mgpA + material.mgpX.w * material.mgpX.w) / (2.0 * material.mgpX.w);
  let mgpNd = normalize(vec3<f32>(-mgpHit.x, -mgpHit.y, mgpRs - material.mgpX.w + mgpT) );
  let mgpLv = normalize(material.mgpLight.xyz);
  let mgpLam = dot(mgpNd, mgpLv);
  let mgpFwL = fwidth(mgpLam);
  let mgpBand = mix(0.55, 1.0, smoothstep(0.55 - mgpFwL, 0.55 + mgpFwL, mgpLam));

  // ribs: 16 meridians + ring ribs; coffer frames step down into the cell
  let mgpRows = material.mgpRows;
  let mgpF = mgFold(mgpHit, 16.0, material.mgpN.w);
  let mgpDm = abs(mgpF.y);
  let mgpRn = select(select(mgpRows.x, mgpRows.y, abs(mgpRho - mgpRows.y) < abs(mgpRho - mgpRows.x)), mgpRows.z,
    abs(mgpRho - mgpRows.z) < min(abs(mgpRho - mgpRows.x), abs(mgpRho - mgpRows.y)));
  let mgpDr = abs(mgpRho - mgpRn);
  let mgpInDome = mgpRho > mgpRows.x;
  let mgpDcell = select(mgpDr, min(mgpDm, mgpDr), mgpInDome);
  let mgpFwC = fwidth(mgpDcell);
  let mgpHw = mgpRows.w;
  let mgpStep = material.mgpCof.x;
  let mgpRibK = mgAA(mgpDcell - mgpHw, mgpFwC);
  let mgpStep1 = mgAA(mgpDcell - (mgpHw + mgpStep), mgpFwC) * (1.0 - mgpRibK);
  let mgpStep2 = mgAA(mgpDcell - (mgpHw + 2.0 * mgpStep), mgpFwC) * (1.0 - mgpRibK) * (1.0 - mgpStep1);
  // bevel facing: the direction from the nearest rib line into the cell (dome xy), lit if it faces the light
  let mgpRadial = mgpHit / max(mgpRho, 0.0001);
  let mgpTang = vec2<f32>(-mgpRadial.y, mgpRadial.x);
  let mgpGr = mgpRadial * sign(mgpRho - mgpRn);
  let mgpGt = mgpTang * sign(mgpF.y);
  let mgpG = select(mgpGr, mgpGt, mgpInDome && mgpDm < mgpDr);
  let mgpFace = dot(mgpG, normalize(mgpLv.xy + vec2<f32>(0.00001, 0.0)));
  let mgpFwF = fwidth(mgpFace);
  let mgpBevelLit = smoothstep(-0.2 - mgpFwF, 0.2 + mgpFwF, mgpFace);
  // bosses in the outer row (cell centre on the meridian half-way between ribs)
  let mgpMid = mgFold(mgpHit, 16.0, material.mgpN.w + 0.19634954);
  let mgpBossD = length(mgpMid - vec2<f32>((mgpRows.y + mgpRows.z) * 0.5, 0.0)) - material.mgpCof.y;
  let mgpBossK = mgAA(mgpBossD, fwidth(mgpBossD));

  // ring shadows (soft): light travel per metre of depth toward the light
  let mgpLxy = mgpLv.xy / max(mgpLv.z, 0.2);
  let mgpSw = material.mgpLight.w;
  let mgpShR = min(min(mgpRingShadow(mgpHit, mgpT, mgpLxy, material.mgpRing0), mgpRingShadow(mgpHit, mgpT, mgpLxy, material.mgpRing1)),
    mgpRingShadow(mgpHit, mgpT, mgpLxy, material.mgpRing2));
  let mgpShK = 1.0 - material.mgpCof.z * mgSoft(mgpShR, mgpSw);

  // compose (low luma): oculus, lapis coffer panel, 2 frame steps, bronze ribs + bosses
  let mgpGain = material.mgpCof.w;
  let mgpOcK = mgAA(mgpRows.x - mgpHw - mgpRho, mgpFwR); // 0 in the oculus, 1 on the dome
  var mgpCol = material.mgpLapisDeep.rgb;
  mgpCol = mix(mgpCol, material.mgpLapis.rgb * mix(0.4, 1.15, mgpBevelLit), mgpStep2);
  mgpCol = mix(mgpCol, material.mgpLapis.rgb * mix(0.45, 1.7, mgpBevelLit), mgpStep1);
  mgpCol = mix(mgpCol, mix(material.mgpBronze.rgb, material.mgpBronzeHi.rgb, mgpBevelLit * 0.5), mgpRibK);
  mgpCol = mix(mgpCol, material.mgpBronzeHi.rgb * 0.8, mgpBossK * (1.0 - mgpRibK) * step(mgpRows.y, mgpRho));
  // the calm dark centre: deep lapis, darkest in the middle
  let mgpOcC = material.mgpOculus.rgb * mix(0.6, 1.0, smoothstep(0.0, mgpRows.x, mgpRho));
  mgpCol = mix(mgpOcC, mgpCol, mgpOcK);
  mgpCol = mgpCol * mgpBand * mgpShK * mgpGain;
  // depth fog toward the rim seam (the dome meets the panel in shadow)
  mgpCol = mgpCol * mix(1.0, 0.7, smoothstep(mgpRows.z - 0.1, mgpA, mgpRho));

  // ink picture (line key): centre lines on the ring ribs and the meridians of the virtual dome; the oculus stays paper
  let mgpHp = material.mgpInk.x;
  let mgpFwDr = fwidth(mgpDr);
  let mgpFwDm = fwidth(mgpDm);
  let mgpInkRing = mgInkLine(mgpDr, mgpFwDr, mgpHp);
  let mgpInkMer = mgInkLine(mgpDm, mgpFwDm, mgpHp) * step(mgpRows.x + mgpHw, mgpRho) * material.mgpInk.z
    * (1.0 - smoothstep(0.012, 0.03, mgpFwDm));
  let mgpInkCov = clamp(max(mgpInkRing, mgpInkMer) * material.mgpInk.y, 0.0, 1.0);
`,
      lobePostLighting: /* wgsl */ `
  {
    var mgpOut = mgpCol;
    // gold finale pulse (runeOrigin.w = 1): a warm bounce on the lower dome
    if (material.runePulse.w > 0.5 && material.runeOrigin.w > 0.5) {
      let mgpLow = 1.0 - smoothstep(-mgpA, mgpA * 0.6, mgpHit.y);
      mgpOut += material.mgpWarm.rgb * material.runePulse.z * mgpLow;
    }
    // fallback when the key is off: the old plain navy in the ink picture (the key below overwrites it when on)
    finalColor = mix(mgpOut, material.mgpInkCol.rgb, inkMaskAt(input.vPosition) * (1.0 - material.mgpInk.w));
  }
`,
      end: /* wgsl */ `
  finalColor = select(finalColor, inkLineKey(mgpInkCov), material.mgpInk.w > 0.5 && inkMaskAt(input.vPosition) > 0.5);
`,
    },
  },
};

/** The post bits for an apse material, in order: the ink mask (declares its fields), then the apse bit (LAST). */
export const APSE_POST_BITS: ShaderBit[] = [inkMaskBit, apseBit];

export interface ApseRing {
  rIn: number;
  rOut: number;
  /** Metres in front of the disc (toward the room). */
  front: number;
}

export interface ApseOptions {
  /** World position of the disc centre. */
  centre: readonly [number, number, number];
  /** Disc axes (world, unit): x and y in the disc plane, n = the disc normal into the room. Default world X, Y, Z. */
  axisX?: readonly [number, number, number];
  axisY?: readonly [number, number, number];
  axisN?: readonly [number, number, number];
  /** Disc (rim) radius. */
  radius?: number;
  /** The real rings in front of the disc (their shadows on the dome). */
  rings?: ReadonlyArray<ApseRing>;
}

export interface ApseTuning {
  depth: number;
  eta: number;
  ribPhase: number;
  /** Ring ribs: oculus edge, row split, rim rib (m from the centre). */
  rows: [number, number, number];
  ribHalfWidth: number;
  frameStep: number;
  bossR: number;
  shadow: number;
  shadowSoft: number;
  lightGain: number;
  /** Ink picture: line half width (px). */
  inkLine: number;
  /** Ink picture: coverage scale of every dome line (0 = paper only). Stays under the orrery (~0.5) and the relic. */
  inkLines: number;
  /** Ink picture: meridian weight relative to the ring ribs. */
  inkMeridians: number;
  /** Ink picture: write the line key (false = the old plain navy). */
  inkKey: boolean;
  /** Local frame (x, y, n): from above and in front. */
  light: [number, number, number];
  colours: Record<(typeof COLOUR_FIELDS)[number], [number, number]>;
}

export const APSE_TUNING: ApseTuning = {
  depth: 0.8,
  eta: 0.85,
  ribPhase: 0,
  rows: [0.92, 1.62, 2.36],
  ribHalfWidth: 0.04,
  frameStep: 0.06,
  bossR: 0.07,
  shadow: 0.5,
  shadowSoft: 0.06,
  lightGain: 1.0,
  inkLine: 0.6,
  inkLines: 0.3,
  inkMeridians: 0.7,
  inkKey: true,
  light: [0.15, 0.8, 0.6],
  colours: {
    mgpLapis: [MAGIC_HEX.sanctumLapis, 1.0],
    mgpLapisDeep: [0x0c1030, 1.0],
    mgpOculus: [0x0c1028, 1.0],
    mgpBronze: [0x6b4a28, 0.8],
    mgpBronzeHi: [0xb07a3a, 0.8],
    mgpWarm: [MAGIC_HEX.emberGold, 0.35],
    mgpInkCol: [0x141a3a, 1.0],
  },
};

const live = new Map<ToonMaterial, ApseOptions>();

function write(m: ToonMaterial, o: ApseOptions): void {
  const t = APSE_TUNING;
  const x = o.axisX ?? [1, 0, 0];
  const y = o.axisY ?? [0, 1, 0];
  const n = o.axisN ?? [0, 0, 1];
  const rings = o.rings ?? [];
  m.data.mgpO = [o.centre[0], o.centre[1], o.centre[2], o.radius ?? 2.45];
  m.data.mgpX = [x[0], x[1], x[2], t.depth];
  m.data.mgpY = [y[0], y[1], y[2], t.eta];
  m.data.mgpN = [n[0], n[1], n[2], t.ribPhase];
  m.data.mgpRows = [t.rows[0], t.rows[1], t.rows[2], t.ribHalfWidth];
  m.data.mgpCof = [t.frameStep, t.bossR, t.shadow, t.lightGain];
  m.data.mgpLight = [t.light[0], t.light[1], t.light[2], t.shadowSoft];
  m.data.mgpInk = [t.inkLine, t.inkLines, t.inkMeridians, t.inkKey ? 1 : 0];
  for (let i = 0; i < 3; i++) {
    const r = rings[i];
    // no ring: a band far outside the dome (never shades)
    m.data[`mgpRing${i}`] = r ? [r.rIn, r.rOut, r.front, 0] : [90, 91, 0, 0];
  }
  for (const c of COLOUR_FIELDS) {
    const [hex, scale] = t.colours[c];
    m.data[c] = linScaled(hex, scale);
  }
}

registerMagicKind('apse', {
  count: () => live.size,
  tune: (p) => {
    if (p) {
      const { colours, ...rest } = p as Partial<ApseTuning>;
      Object.assign(APSE_TUNING, rest);
      if (colours) Object.assign(APSE_TUNING.colours, colours);
      for (const [m, o] of live) {
        if (m.data) write(m, o);
        else live.delete(m);
      }
    }
    return JSON.parse(JSON.stringify(APSE_TUNING));
  },
});

/**
 * Writes the apse uniforms and registers the material with the ink mask and the dev hook. Static (no ticker): the
 * dome does not move; the real rings turn in front of it. Call once after building the material with
 * `postBits: APSE_POST_BITS`. Returns the material.
 */
export function setupApse(m: ToonMaterial, opts: ApseOptions): ToonMaterial {
  live.set(m, { ...opts });
  write(m, opts);
  registerInkMaskMaterial(m);
  return m;
}
