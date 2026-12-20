import type { ShaderBit } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { inkLineKeyBit } from '../inkLineKey';
import { inkMaskBit, registerInkMaskMaterial } from '../inkMask';
import { registerLookTicker } from '../lookClock';
import { linScaled } from '../palette';
import { runePulseBit } from '../runePulse';
import { CONDUIT_TUNING } from './conduit';
import { magicCoreBit } from './core';
import { MAGIC_HEX } from './magicPalette';
import { registerMagicKind } from './registry';

/**
 * 4A, the grate + light river (owner: magic-6; arcs, grate frame and the seam: architecture-6). A short, wide section of
 * the 6A gold conduit between the portal and the medallion: ONE flush opaque plane at the floor top shows bronze BARS
 * (along the flow) over a virtual 20 cm trench with the flowing gold river at its bottom (interior mapping: no extra
 * pass, no depth). Shares the conduit's flow, glint shape and colours (CONDUIT_TUNING, read live) and the item-9 rune
 * pulse. It is part of the conduit: it goes ON with 6A (`__sunlitDungeon.sixA`).
 *
 * Geometry inputs: one quad (or strip), normal +Y; uv0 = (s, t): s = the conduit's own s in metres (continuous with the
 * cores: the river's glints line up with the conduit's), t = 0..1 across the opening (t = 0 on the -X side of the flow).
 * The opening's width, length (m) and its portal-end s go to `setupRiver`; outside the opening (the plane may run
 * under the frame) the plane shows the bronze top. Opaque, `castShadow: false`.
 *
 * Base material: the caller's scene-lit one (the bar tops keep its lit colour, so they match the bronze frame), with
 * `postBits: RIVER_POST_BITS` after its light bit; e.g. in the vestibule `makeVestibuleToon('metalGold', <the
 * vest-conduit-metal params>, { vertexColors: false, color: <bronze>, outline: false, postBits: RIVER_POST_BITS,
 * collect })` + `rig.add(m)`, then `setupRiver(m, { width, s0 })`.
 *
 * Look: across the opening `gaps` slots (odd: a slot on the centre line, bars at both walls; 7 x 28 mm bars on 0.5 m),
 * bars with a depth (their slot walls show at oblique views, lit warm from below) and optional cross ties (one in the
 * middle). Through the slots: the trench side
 * walls and floor (dark, gold bounce near the river) and the river, narrower than the trench so the light gathers on
 * the axis: the conduit's body, meniscus and inner bands across its width, and three glint lanes riding the flow (the
 * centre lane continues the conduit's own glints). The river under each slot darkens toward the bars (occlusion). The trench is
 * open along s (the river runs on under the floor at both ends). Far away the bars fade to their average (no moire),
 * the ties fade by their own (foreshortened) px width, the river detail by its px width. Colours stay at max channel
 * <= ~1.0 (x `value`); the pulse crest adds at `pulse` weight, under a hue-preserving soft cap at `cap` (1.55 max
 * channel bloom cap; debug 6 shows heat).
 *
 * Ink picture (preset 3): one line per bar (centre), per tie, and the river's centre flow line through the slots.
 */

const bindings: Record<string, 'vec4<f32>'> = {
  mgwDebug: 'vec4<f32>', // (mode: 0 off | 1 uv | 2 bar pitch px / bar near / tie near | 3 river reach / wall depth / slot wall | 6 bloom heat, -, -, -)
  mgwDim: 'vec4<f32>', // (opening width m, trench depth m, river value, opening length m (0 = no limit))
  mgwBar: 'vec4<f32>', // (gaps across, bar half width m, bar depth m, -)
  mgwTie: 'vec4<f32>', // (tie spacing m (0 = none), tie half width m, tie depth m, s of the opening's portal end)
  mgwFade: 'vec4<f32>', // (bar pitch px lo, hi, tie width px lo, hi)
  mgwBody: 'vec4<f32>', // river body (linear)
  mgwEdge: 'vec4<f32>', // river meniscus at the walls (linear)
  mgwHi: 'vec4<f32>', // glints (linear)
  mgwInner: 'vec4<f32>', // inner body (linear; w = its half width, fraction)
  mgwLane: 'vec4<f32>', // (centre lane half width m, side lane offset m, side lane half width m, side lane weight)
  mgwShape: 'vec4<f32>', // (meniscus band, fraction of the river half width; swell amplitude; swell length m; river half width, fraction of the trench's)
  mgwAo: 'vec4<f32>', // (slot-edge occlusion amount 0..1, its width as a fraction of the slot half width, bar top tone, light cap max channel)
  mgwWall: 'vec4<f32>', // trench wall colour (linear; w = gold bounce height m)
  mgwGlow: 'vec4<f32>', // gold bounce near the river (linear)
  mgwSideCol: 'vec4<f32>', // slot walls of the bars / ties, top (linear)
  mgwFlow: 'vec4<f32>', // (look time s, flow speed m/s, dash period m, dash duty) = the conduit's
  mgwLife: 'vec4<f32>', // (rune pulse weight, ink line half width px, river detail fade px lo, hi)
};

const RIVER_HEADER = /* wgsl */ `
// One glint lane (the conduit's lens glints: pointed ends, own length and width per glint from a hash of its index).
// u = flowing s / period, x = across distance from the lane centre (m), hw = lane half width (m).
fn mgwGlint(u: f32, fwU: f32, x: f32, fwX: f32, hw: f32, duty0: f32, a: f32, b: f32) -> f32 {
  let id = floor(u);
  let h1 = fract(sin(id * 12.9898 + a) * 43758.5453);
  let h2 = fract(sin(id * 78.233 + b) * 43758.5453);
  let duty = duty0 * mix(0.55, 1.25, h1);
  let hd = max(0.5 * duty, 0.05);
  let q = (fract(u) - 0.5) / hd;
  let lens = hw * mix(0.7, 1.2, h2) * max(1.0 - q * q, 0.0);
  let lfw = fwX + hw * 2.4 * abs(q) / hd * fwU;
  let k0 = mgAA(x - lens, lfw) * step(abs(q), 1.0);
  let far = mgAA(x - hw * 0.5, fwX) * 0.6;
  return mix(k0, far, smoothstep(0.12, 0.35, fwU));
}
`;

export const riverBit: ShaderBit = {
  name: 'sunlitMagicRiver',
  requires: [magicCoreBit, runePulseBit, inkLineKeyBit],
  bindings: { material: bindings },
  gpu: {
    header: RIVER_HEADER,
    fragment: {
      material: /* wgsl */ `
  // --- 4A grate + river: (along, across) metres on the opening; across 0 = the centre line (uniform control flow) ---
  let mgwUv = input.vUV;
  let mgwW = material.mgwDim.x;
  let mgwHw = 0.5 * mgwW;
  let mgwQ = vec2<f32>(mgwUv.x, (mgwUv.y - 0.5) * mgwW);
  // per-pixel cotangent frame from world position and the metre coordinates (exact on a planar quad)
  let mgwPx = dpdx(input.vPosition);
  let mgwPy = dpdy(input.vPosition);
  let mgwUx = dpdx(mgwQ);
  let mgwUy = dpdy(mgwQ);
  let mgwDet = mgwUx.x * mgwUy.y - mgwUy.x * mgwUx.y;
  let mgwDs = select(-1.0, 1.0, mgwDet >= 0.0);
  let mgwN = normalize(input.vNormal);
  let mgwT0 = (mgwPx * mgwUy.y - mgwPy * mgwUx.y) * mgwDs;
  let mgwB0 = (mgwPy * mgwUx.x - mgwPx * mgwUy.x) * mgwDs;
  let mgwT1 = mgwT0 - mgwN * dot(mgwT0, mgwN);
  let mgwT = mgwT1 / max(length(mgwT1), 1e-9);
  let mgwB1 = mgwB0 - mgwN * dot(mgwB0, mgwN) - mgwT * dot(mgwB0, mgwT);
  let mgwB = mgwB1 / max(length(mgwB1), 1e-9);
  // view ray in the opening frame; lateral travel (along, across) per metre of depth
  let mgwI = normalize(input.vPosition - camera.uCameraPosition.xyz);
  let mgwIl = vec3<f32>(dot(mgwI, mgwT), dot(mgwI, mgwB), dot(mgwI, mgwN));
  let mgwS = mgwIl.xy / max(-mgwIl.z, 0.06);
  let mgwD = material.mgwDim.y;

  // trench side walls at across = +-half width (open along s); depth of the wall hit, clamped for the straight-down column
  let mgwQy = clamp(mgwQ.y, -mgwHw, mgwHw);
  let mgwRoomY = select(mgwQy + mgwHw, mgwHw - mgwQy, mgwS.y >= 0.0);
  let mgwTw = min(mgwRoomY / max(abs(mgwS.y), 1e-5), 4.0 * mgwD);
  let mgwBotK = mgAA(mgwD - mgwTw, max(fwidth(mgwTw), 1e-6));
  let mgwZw = min(mgwTw, mgwD);
  let mgwWallK = exp(-max(mgwD - mgwZw, 0.0) / max(material.mgwWall.w, 0.005));

  // the river at the bottom: the conduit's bands across its width, glint lanes on the shared flow
  let mgwR = vec2<f32>(mgwQ.x, mgwQy) + mgwS * mgwD;
  let mgwFwRy = max(fwidth(mgwR.y), 1e-6);
  let mgwFwRx = max(fwidth(mgwR.x), 1e-6);
  let mgwRw = mgwHw * clamp(material.mgwShape.w, 0.1, 1.0);
  let mgwRx = abs(mgwR.y) / mgwRw;
  let mgwFwX = mgwFwRy / mgwRw;
  let mgwRivK = mgAA(mgwRx - 1.0, mgwFwX);
  let mgwFloorK = exp(-max(abs(mgwR.y) - mgwRw, 0.0) / max(material.mgwWall.w, 0.005));
  let mgwDetail = smoothstep(material.mgwLife.z, material.mgwLife.w, mgwW / mgwFwRy);
  let mgwSf = mgwR.x - material.mgwFlow.x * material.mgwFlow.y;
  let mgwU = mgwSf / material.mgwFlow.z;
  let mgwFwU = mgwFwRx / material.mgwFlow.z;
  let mgwSwell = 1.0 + material.mgwShape.y * sin(6.2831853 * mgwSf / material.mgwShape.z);
  let mgwL0 = mgwGlint(mgwU, mgwFwU, abs(mgwR.y), mgwFwRy, material.mgwLane.x * mgwSwell, material.mgwFlow.w, 4.1, 1.7);
  let mgwL1 = mgwGlint(mgwU + 0.37, mgwFwU, abs(mgwR.y - material.mgwLane.y), mgwFwRy, material.mgwLane.z * mgwSwell, material.mgwFlow.w, 9.3, 5.1);
  let mgwL2 = mgwGlint(mgwU + 0.71, mgwFwU, abs(mgwR.y + material.mgwLane.y), mgwFwRy, material.mgwLane.z * mgwSwell, material.mgwFlow.w, 2.9, 7.7);
  let mgwHiK = max(mgwL0, max(mgwL1, mgwL2) * material.mgwLane.w) * mgwDetail;
  let mgwEdgeK = mgAA((1.0 - material.mgwShape.x) - mgwRx, mgwFwX) * mgwDetail;
  let mgwInK = mgAA(mgwRx - material.mgwInner.w, mgwFwX) * mgwDetail;

  // bars along the flow: slots centred on across = k * pitch; far away they fade to their average cover
  let mgwPitch = mgwW / max(material.mgwBar.x, 1.0);
  let mgwG = 0.5 * mgwPitch - material.mgwBar.y;
  let mgwBd = max(material.mgwBar.z, 1e-4);
  let mgwC = mgwQ.y / mgwPitch;
  let mgwO = (mgwC - round(mgwC)) * mgwPitch;
  let mgwFwO = max(fwidth(mgwQ.y), 1e-6);
  let mgwPitchPx = mgwPitch / mgwFwO;
  let mgwBarNear = smoothstep(material.mgwFade.x, material.mgwFade.y, mgwPitchPx);
  let mgwBarTop0 = mgAA(mgwG - abs(mgwO), mgwFwO);
  // slot walls: the ray left its slot before the bars' underside (depth mgwBd) -> it met a bar's side
  let mgwOb = mgwO + mgwS.y * mgwBd;
  let mgwBarSide0 = mgAA(mgwG - abs(mgwOb), mgwFwO + mgwBd * fwidth(mgwS.y)) * (1.0 - mgwBarTop0);
  let mgwSy = select(min(mgwS.y, -1e-4), max(mgwS.y, 1e-4), mgwS.y >= 0.0);
  let mgwBarZ = clamp((sign(mgwOb) * mgwG - mgwO) / mgwSy, 0.0, mgwBd) / mgwBd;
  let mgwBarTop = mix(2.0 * material.mgwBar.y / mgwPitch, mgwBarTop0, mgwBarNear);
  let mgwAoK = 1.0 - material.mgwAo.x * (1.0 - smoothstep(0.0, material.mgwAo.y * mgwG, mgwG - abs(mgwO))) * mgwBarNear;
  let mgwBarSide = mgwBarSide0 * mgwBarNear;

  // cross ties (constant s, from the opening's portal end): fade by their own px width (foreshortened at low views)
  let mgwTieOn = step(0.011, material.mgwTie.x);
  let mgwTL = max(material.mgwTie.x, 0.01);
  let mgwTd = max(material.mgwTie.z, 1e-4);
  let mgwC2 = (mgwQ.x - material.mgwTie.w) / mgwTL - 0.5;
  let mgwO2 = (mgwC2 - round(mgwC2)) * mgwTL;
  let mgwG2 = 0.5 * mgwTL - material.mgwTie.y;
  let mgwFwO2 = max(fwidth(mgwQ.x), 1e-6);
  let mgwTieNear = smoothstep(material.mgwFade.z, material.mgwFade.w, 2.0 * material.mgwTie.y / mgwFwO2);
  let mgwTieTop0 = mgAA(mgwG2 - abs(mgwO2), mgwFwO2);
  let mgwOb2 = mgwO2 + mgwS.x * mgwTd;
  let mgwTieSide0 = mgAA(mgwG2 - abs(mgwOb2), mgwFwO2 + mgwTd * fwidth(mgwS.x)) * (1.0 - mgwTieTop0);
  let mgwSx = select(min(mgwS.x, -1e-4), max(mgwS.x, 1e-4), mgwS.x >= 0.0);
  let mgwTieZ = clamp((sign(mgwOb2) * mgwG2 - mgwO2) / mgwSx, 0.0, mgwTd) / mgwTd;
  let mgwTieTop = mgwTieOn * mix(2.0 * material.mgwTie.y / mgwTL, mgwTieTop0, mgwTieNear);
  let mgwTieSide = mgwTieOn * mgwTieSide0 * mgwTieNear;

  // outside the opening (under the frame): the bronze top
  let mgwOutY = mgAA(mgwHw - abs(mgwQ.y), mgwFwO);
  let mgwLen = material.mgwDim.w;
  let mgwOutX = mgAA(min(mgwQ.x - material.mgwTie.w, material.mgwTie.w + mgwLen - mgwQ.x), mgwFwO2) * step(0.001, mgwLen);
  let mgwTop = 1.0 - (1.0 - mgwBarTop) * (1.0 - mgwTieTop) * (1.0 - mgwOutY) * (1.0 - mgwOutX);
  let mgwSideK = (1.0 - mgwTop) * (1.0 - (1.0 - mgwBarSide) * (1.0 - mgwTieSide));
  let mgwSideZ = (mgwBarSide * mgwBarZ + mgwTieSide * mgwTieZ) / max(mgwBarSide + mgwTieSide, 1e-4);

  // ink picture: one line per bar and per tie (faded with them), the river's centre flow line through the slots
  let mgwBarInk = mgInkLine(0.5 * mgwPitch - abs(mgwO), mgwFwO, material.mgwLife.y) * smoothstep(material.mgwFade.y, material.mgwFade.y + 4.0, mgwPitchPx);
  let mgwTieInk = mgInkLine(0.5 * mgwTL - abs(mgwO2), mgwFwO2, material.mgwLife.y) * mgwTieNear * mgwTieOn;
  let mgwFlowInk = mgInkLine(mgwR.y, mgwFwRy, material.mgwLife.y) * mgwBotK * (1.0 - mgwTop) * (1.0 - mgwSideK);
  let mgwInkCov = max(mgwBarInk, max(mgwTieInk, mgwFlowInk));
`,
      lobePostLighting: /* wgsl */ `
  {
    // the bar and tie tops keep the base material's lit colour (bronze, like the frame)
    let mgwLit = finalColor * material.mgwAo.z;
    var mgwRiv = mix(material.mgwBody.rgb, material.mgwEdge.rgb, mgwEdgeK);
    mgwRiv = mix(mgwRiv, material.mgwInner.rgb, mgwInK);
    mgwRiv = mix(mgwRiv, material.mgwHi.rgb, mgwHiK) * material.mgwDim.z;
    let mgwWallC = mix(material.mgwWall.rgb, material.mgwGlow.rgb, mgwWallK * (1.0 - material.mgwShape.w * 0.5));
    let mgwFloorC = mix(material.mgwWall.rgb, material.mgwGlow.rgb, mgwFloorK);
    var mgwDeep = mix(mgwWallC, mix(mgwFloorC, mgwRiv, mgwRivK), mgwBotK) * mgwAoK;
    // item-9 rune pulse (look-dev's shared ring, src/look/runePulse.ts) on the light below the bars
    mgwDeep += ztRunePulseCol(input.vPosition.xyz, material.runePulse, material.runeOrigin) * material.mgwLife.x;
    // bloom cap (~1.6 max channel): hue-preserving soft cap on the light below the bars, pulse crest included
    let mgwPk = max(mgwDeep.r, max(mgwDeep.g, mgwDeep.b));
    let mgwCeil = material.mgwAo.w;
    let mgwKnee = 0.8 * mgwCeil;
    let mgwCx = max(mgwPk - mgwKnee, 0.0) / max(mgwCeil - mgwKnee, 1e-4);
    let mgwCm = select(mgwPk, mgwKnee + (mgwCeil - mgwKnee) * mgwCx / (1.0 + mgwCx), mgwPk > mgwKnee);
    mgwDeep = mgwDeep * (mgwCm / max(mgwPk, 1e-5));
    // slot walls: dark bronze at the top, lit warm by the river toward their underside
    let mgwSideC = mix(material.mgwSideCol.rgb, material.mgwGlow.rgb * 0.6, mgwSideZ);
    var mgwCol = mix(mgwDeep, mgwSideC, mgwSideK);
    finalColor = mix(mgwCol, mgwLit, mgwTop);
  }
`,
      end: /* wgsl */ `
  {
    let mgwMode = material.mgwDebug.x;
    if (mgwMode > 0.5) {
      var mgwDbg = vec3<f32>(fract(input.vUV.x), input.vUV.y, 0.0);
      if (mgwMode > 1.5) {
        mgwDbg = vec3<f32>(clamp(mgwPitchPx / 16.0, 0.0, 1.0), mgwBarNear, mgwTieNear * mgwTieOn);
      }
      if (mgwMode > 2.5) {
        mgwDbg = vec3<f32>(mgwBotK, mgwZw / max(mgwD, 1e-4), mgwSideK);
      }
      if (mgwMode > 5.5) {
        // bloom heat (stock bright pass: MAX channel, threshold 2.0, soft knee from 1.0) on this colour before fog:
        // grey < 1.0, orange 1.0-1.6, red 1.6-2.0, white >= 2.0
        let mgwBm = max(finalColor.r, max(finalColor.g, finalColor.b));
        let mgwBh = select(vec3<f32>(0.5 * clamp(mgwBm, 0.0, 1.0)), vec3<f32>(1.0, 0.55, 0.0), mgwBm >= 1.0);
        mgwDbg = select(select(mgwBh, vec3<f32>(1.0, 0.0, 0.0), mgwBm >= 1.6), vec3<f32>(1.0), mgwBm >= 2.0);
      }
      finalColor = mgwDbg;
    }
  }
  finalColor = select(finalColor, inkLineKey(mgwInkCov), inkMaskAt(input.vPosition) > 0.5);
`,
    },
  },
};

export const RIVER_POST_BITS: ShaderBit[] = [inkMaskBit, riverBit];

export interface RiverTuning {
  debug: number;
  /** Trench depth m; river value (x the conduit's colours). */
  depth: number;
  value: number;
  /** Gaps across (odd: a slot on the centre line, bars at both walls), bar half width m, bar depth m. */
  bars: [number, number, number];
  /** Cross ties: count inside the opening (evenly spaced over its length; 0 = none), half width m, depth m. */
  ties: [number, number, number];
  /** Fade px: bar pitch (lo, hi), tie width (lo, hi). */
  fade: [number, number, number, number];
  /** Glint lanes: centre half width m, side lane offset m, side half width m, side weight. */
  lanes: [number, number, number, number];
  /** River across: meniscus band, inner body half width (fractions of the river half width), river half width
   * (fraction of the trench half width; the floor beside it is dark stone lit by the river). */
  across: [number, number, number];
  /** Slot-edge occlusion: amount 0..1 (0 = off: a symmetric gradient reads as round rods), width (fraction of the
   * slot half width). */
  ao: [number, number];
  /** Bar / tie top tone: x the base material's lit colour (1 = the frame's bronze). */
  barTone: number;
  /** Max channel of the light below the bars (soft cap from 0.8 x this; the bloom cap, pulse crest included). */
  cap: number;
  /** Trench wall: colour, value. */
  wall: [number, number];
  /** Gold bounce on the walls near the river: colour, value, height m. */
  glow: [number, number, number];
  /** Slot walls of the bars, top: colour, value. */
  side: [number, number];
  /** Rune pulse weight (0 = off). */
  pulse: number;
  /** Ink line half width px; river detail fade px (lo, hi; the river's width on screen). */
  ink: number;
  detail: [number, number];
}

export const RIVER_TUNING: RiverTuning = {
  debug: 0,
  depth: 0.2,
  value: 0.95,
  bars: [7, 0.014, 0.03],
  ties: [1, 0.014, 0.02],
  fade: [4, 7, 1.5, 3],
  lanes: [0.014, 0.06, 0.009, 0.7],
  across: [0.25, 0.5, 0.42],
  ao: [0, 0.7],
  barTone: 0.65,
  cap: 1.55,
  wall: [MAGIC_HEX.sunstoneRoot, 0.07],
  glow: [MAGIC_HEX.emberGold, 0.55, 0.045],
  side: [MAGIC_HEX.goldDeep, 0.18],
  pulse: 0.7,
  ink: 0.75,
  detail: [6, 12],
};

export interface RiverOptions {
  /** Opening width across (m), default 0.5. */
  width?: number;
  /** The conduit's s at the opening's portal end (m): the ties count from it. Default 0. */
  s0?: number;
  /** Opening length along s (m); outside s0 .. s0 + length the plane shows the bronze top; the ties space over it.
   * Default 0 (no limit, no ties). */
  length?: number;
}

/** Live materials and their opening (width m, s0). */
const live = new Map<ToonMaterial, { width: number; s0: number; length: number }>();
let lastTime = 0;

function write(m: ToonMaterial, time: number): void {
  const t = RIVER_TUNING;
  const c = CONDUIT_TUNING;
  const o = live.get(m) ?? { width: 0.5, s0: 0, length: 0 };
  m.data.mgwDebug = [t.debug, 0, 0, 0];
  m.data.mgwDim = [o.width, t.depth, t.value, o.length];
  m.data.mgwBar = [t.bars[0], t.bars[1], t.bars[2], 0];
  const tieGap = t.ties[0] > 0 && o.length > 0 ? o.length / (Math.round(t.ties[0]) + 1) : 0;
  m.data.mgwTie = [tieGap, t.ties[1], t.ties[2], o.s0];
  m.data.mgwFade = [...t.fade];
  // the river IS the conduit: its colours, swell and flow (the vestibule width class, 0.08 m)
  m.data.mgwBody = linScaled(c.body[0], c.body[1]);
  m.data.mgwEdge = linScaled(c.edge[0], c.edge[1]);
  m.data.mgwHi = linScaled(c.hi[0], c.hi[1]);
  m.data.mgwInner = linScaled(c.inner[0], c.inner[1], t.across[1]);
  m.data.mgwLane = [...t.lanes];
  m.data.mgwShape = [t.across[0], c.shape[2], c.shape[3], t.across[2]];
  m.data.mgwAo = [t.ao[0], t.ao[1], t.barTone, t.cap];
  m.data.mgwWall = linScaled(t.wall[0], t.wall[1], t.glow[2]);
  m.data.mgwGlow = linScaled(t.glow[0], t.glow[1]);
  m.data.mgwSideCol = linScaled(t.side[0], t.side[1]);
  m.data.mgwFlow = [time, c.flow[0], c.flow[1], c.flow[2]];
  m.data.mgwLife = [t.pulse, t.ink, t.detail[0], t.detail[1]];
}

registerLookTicker((time) => {
  lastTime = time;
  for (const m of live.keys()) {
    if (!m.data) {
      live.delete(m);
      continue;
    }
    // every frame: the flow, and the conduit's colours / flow as tuned live
    write(m, time);
    m.update();
  }
});

registerMagicKind('river', {
  count: () => live.size,
  tune: (p) => {
    if (p) {
      Object.assign(RIVER_TUNING, p as Partial<RiverTuning>);
      for (const m of live.keys()) {
        if (m.data) write(m, lastTime);
        else live.delete(m);
      }
    }
    return JSON.parse(JSON.stringify(RIVER_TUNING));
  },
});

/**
 * Writes the river uniforms on a scene-lit material built with `postBits: RIVER_POST_BITS` and registers it with the
 * ink mask and the dev hook. Returns the material.
 */
export function setupRiver(m: ToonMaterial, opts: RiverOptions = {}): ToonMaterial {
  live.set(m, { width: opts.width ?? 0.5, s0: opts.s0 ?? 0, length: opts.length ?? 0 });
  write(m, lastTime);
  registerInkMaskMaterial(m);
  return m;
}
