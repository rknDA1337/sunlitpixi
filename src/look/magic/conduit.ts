import type { ShaderBit } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { inkLineKeyBit } from '../inkLineKey';
import { inkMaskBit, registerInkMaskMaterial } from '../inkMask';
import { registerLookTicker } from '../lookClock';
import { makeToon } from '../materials';
import { linScaled } from '../palette';
import { runePulseBit } from '../runePulse';
import { magicCoreBit } from './core';
import { MAGIC_HEX } from './magicPalette';
import { registerMagicKind } from './registry';

/**
 * 6A, liquid-gold conduit core (owner: magic-6; geometry: architecture-6, meshes `<area>-conduit-core`). Seam:
 * docs/board/magic.md "6A". ONE shared material for every core mesh: `makeConduitMaterial(label, { collect })`.
 *
 * Geometry inputs (per vertex): uv0 = (s, t): s = arc length in metres along the conduit from its portal-side end (the
 * flow runs along +s), t = 0..1 across (0.5 = centre). Normal +Y. No COLOR_1; COLOR_0 is ignored (vertexColors off).
 *
 * Look (opaque, look clock, no extra pass, 4 flat bands): across t a dark amber meniscus at the edges, the gold body, a
 * lighter inner body, and pale cream-gold glints on the centre line: lens-shaped (pointed ends), each with its own
 * length and width, on a highlight that breathes in width; all ride the flow along +s. All colours stay at max channel
 * <= ~1.0 (the bloom bright pass is the MAX channel, soft knee from 1.0); the item-9 rune pulse (look-dev's shared
 * ring) adds its gold crest at full weight, so the crest is brightest on the core, under a hue-preserving soft cap at
 * `cap` (1.55 max channel bloom cap, matching the 4A river). When the core is narrow
 * on screen (under ~8 px across) the detail fades to the flat body (no shimmer); dashes fade to their average at
 * grazing views. The bit OVERWRITES finalColor (no light rig), then adds the ring once.
 *
 * Ink picture (preset 3, inkMaskAt > 0.5): look-dev's line key: ONE pale centre line (~1.5 px); a core under ~3 px
 * across inks as a whole (a thin line). A flush trough may give the depth filter no line, so the conduit keeps its own.
 */

const bindings: Record<string, 'vec4<f32>'> = {
  mgfDebug: 'vec4<f32>', // (mode: 0 off | 1 uv (fract s, t) | 2 px across / detail / ink cov, -, -, -)
  mgfBody: 'vec4<f32>', // body colour (linear)
  mgfEdge: 'vec4<f32>', // edge meniscus colour (linear)
  mgfHi: 'vec4<f32>', // centre highlight colour (linear)
  mgfInner: 'vec4<f32>', // inner body colour (linear; w = its half width, fraction)
  mgfShape: 'vec4<f32>', // (edge band, fraction of the half width; highlight half width, fraction; swell amplitude 0..1; swell length m)
  mgfFlow: 'vec4<f32>', // (look time s, flow speed m/s, dash period m, dash duty 0..1)
  mgfLife: 'vec4<f32>', // (rune pulse weight, ink line half width px, detail fade px lo, hi)
  mgfCap: 'vec4<f32>', // (light cap max channel, 0 = off: hue-preserving soft cap from 0.8 x this, pulse crest included; far fade amount 0..1, -, -)
  mgfInlay: 'vec4<f32>', // wide cores: (steady value x, edge band value x, far fade start m, far fade end m); (1, 1, 0, 0) = off
};

export const conduitBit: ShaderBit = {
  name: 'sunlitMagicConduit',
  requires: [magicCoreBit, runePulseBit, inkLineKeyBit],
  bindings: { material: bindings },
  gpu: {
    fragment: {
      material: /* wgsl */ `
  // --- 6A conduit: across (t) and along (s, metres) coordinates and their AA widths (uniform control flow here) ---
  let mgfUv = input.vUV;
  let mgfX = abs(mgfUv.y - 0.5) * 2.0;
  let mgfFwT = max(fwidth(mgfUv.y), 1e-6);
  let mgfAcross = 1.0 / mgfFwT;
  let mgfFwX = mgfFwT * 2.0;
  let mgfDet = smoothstep(material.mgfLife.z, material.mgfLife.w, mgfAcross);
  let mgfS = mgfUv.x - material.mgfFlow.x * material.mgfFlow.y;
  let mgfFwS = max(fwidth(mgfUv.x), 1e-6);
  // the highlight breathes in width along s and rides the flow
  let mgfHw = material.mgfShape.y * (1.0 + material.mgfShape.z * sin(6.2831853 * mgfS / material.mgfShape.w));
  // ... and breaks into long dashes (continuous coordinate, so the AA has no jump at the fract wrap)
  let mgfU = mgfS / material.mgfFlow.z;
  let mgfFwU = mgfFwS / material.mgfFlow.z;
  // ... as lens-shaped glints (pointed ends), each with its own length and width (a hash of the glint index; constant
  // inside a glint, and its jump at the wrap falls in the gap, where no glint is drawn)
  let mgfId = floor(mgfU);
  let mgfH1 = fract(sin(mgfId * 12.9898 + 4.1) * 43758.5453);
  let mgfH2 = fract(sin(mgfId * 78.233 + 1.7) * 43758.5453);
  let mgfDuty = material.mgfFlow.w * mix(0.55, 1.25, mgfH1);
  let mgfQ = (fract(mgfU) - 0.5) / max(0.5 * mgfDuty, 0.05);
  let mgfLens = mgfHw * mix(0.7, 1.2, mgfH2) * max(1.0 - mgfQ * mgfQ, 0.0);
  let mgfLensFw = mgfFwX + mgfHw * 2.4 * abs(mgfQ) / max(0.5 * mgfDuty, 0.05) * mgfFwU;
  let mgfHi0 = mgAA(mgfX - mgfLens, mgfLensFw) * step(abs(mgfQ), 1.0);
  // grazing views (glints under ~3 px long): fade to a thin steady highlight of the average coverage
  let mgfHiFar = mgAA(mgfX - mgfHw * 0.5, mgfFwX) * 0.6;
  let mgfHiK = mix(mgfHi0, mgfHiFar, smoothstep(0.12, 0.35, mgfFwU)) * mgfDet;
  let mgfEdgeK = mgAA((1.0 - material.mgfShape.x) - mgfX, mgfFwX) * mgfDet;
  let mgfInK = mgAA(mgfX - material.mgfInner.w, mgfFwX) * mgfDet;
  // ink picture: one centre line, the whole core when it is under ~3 px across, nothing under ~1 px
  let mgfLinePx = abs(mgfUv.y - 0.5) * mgfAcross;
  let mgfLine = clamp(material.mgfLife.y + 0.5 - mgfLinePx, 0.0, 1.0);
  let mgfNarrow = 1.0 - smoothstep(2.0, 4.0, mgfAcross);
  let mgfInkCov = max(mgfLine, mgfNarrow) * smoothstep(0.6, 1.2, mgfAcross);
`,
      lobePostLighting: /* wgsl */ `
  {
    let mgfEdgeC = material.mgfEdge.rgb * material.mgfInlay.y;
    var mgfCol = mix(material.mgfBody.rgb, mgfEdgeC, mgfEdgeK);
    mgfCol = mix(mgfCol, material.mgfInner.rgb, mgfInK);
    mgfCol = mix(mgfCol, material.mgfHi.rgb, mgfHiK);
    // wide cores (the nave trunk): a recessed inlay, not a lane line: steady value down, the far core toward the edge
    mgfCol = mgfCol * material.mgfInlay.x;
    let mgfDist = length(input.vPosition.xyz - camera.uCameraPosition.xyz);
    let mgfFarOn = material.mgfInlay.w > material.mgfInlay.z;
    let mgfFar = select(0.0, smoothstep(material.mgfInlay.z, max(material.mgfInlay.w, material.mgfInlay.z + 1e-3), mgfDist), mgfFarOn) * material.mgfCap.y;
    mgfCol = mix(mgfCol, mgfEdgeC, mgfFar);
    finalColor = mgfCol;
    // item-9 rune pulse (look-dev's shared ring, src/look/runePulse.ts; celToonBit's own add is overwritten above)
    finalColor += ztRunePulseCol(input.vPosition.xyz, material.runePulse, material.runeOrigin) * material.mgfLife.x;
    // bloom cap (~1.6 max channel, matching the 4A river): hue-preserving, pulse crest included. Base colours
    // stay under the knee (max channel <= ~1.0), so only the crest compresses.
    let mgfPk = max(finalColor.r, max(finalColor.g, finalColor.b));
    let mgfCeil = material.mgfCap.x;
    let mgfKnee = 0.8 * mgfCeil;
    let mgfCx = max(mgfPk - mgfKnee, 0.0) / max(mgfCeil - mgfKnee, 1e-4);
    let mgfCm = select(mgfPk, mgfKnee + (mgfCeil - mgfKnee) * mgfCx / (1.0 + mgfCx), mgfPk > mgfKnee && mgfCeil > 0.0);
    finalColor = finalColor * (mgfCm / max(mgfPk, 1e-5));
  }
`,
      end: /* wgsl */ `
  {
    let mgfMode = material.mgfDebug.x;
    if (mgfMode > 0.5) {
      var mgfDbg = vec3<f32>(fract(input.vUV.x), input.vUV.y, 0.0);
      if (mgfMode > 1.5) {
        mgfDbg = vec3<f32>(clamp(mgfAcross / 16.0, 0.0, 1.0), mgfDet, mgfInkCov);
      }
      finalColor = mgfDbg;
    }
  }
  finalColor = select(finalColor, inkLineKey(mgfInkCov), inkMaskAt(input.vPosition) > 0.5);
`,
    },
  },
};

export const CONDUIT_POST_BITS: ShaderBit[] = [inkMaskBit, conduitBit];

export interface ConduitTuning {
  debug: number;
  body: [number, number];
  edge: [number, number];
  hi: [number, number];
  /** Inner body: colour, value, half width (fraction). */
  inner: [number, number, number];
  /** Edge band (fraction of the half width), highlight half width (fraction), swell amplitude, swell length m. */
  shape: [number, number, number, number];
  /** Flow speed m/s, dash period m, dash duty 0..1. */
  flow: [number, number, number];
  /** Rune pulse weight (0 = off). */
  pulse: number;
  /** Max channel of the core colour, pulse crest included (hue-preserving soft cap from 0.8 x this; 0 = off). */
  cap: number;
  /** Wide cores only (core width >= [0] m: the nave trunk): a recessed inlay. [min width m, steady value x, edge band
   * value x, far fade start m, far fade end m, far fade amount 0..1 toward the edge colour]. The pulse is unchanged. */
  inlay: [number, number, number, number, number, number];
  /** Narrower instances made with `inlay: true` (the nave bays): [steady value x, edge band value x, far fade start m,
   * far fade end m, far fade amount 0..1]. Keep them a little dimmer than the trunk (trunk > bays). */
  inlayNarrow: [number, number, number, number, number];
  /** Ink centre line half width px; detail fade px (lo, hi). */
  ink: number;
  detail: [number, number];
}

export const CONDUIT_TUNING: ConduitTuning = {
  debug: 0,
  body: [MAGIC_HEX.gold, 1.0],
  edge: [MAGIC_HEX.goldDeep, 0.7],
  hi: [MAGIC_HEX.cream, 0.92],
  inner: [MAGIC_HEX.emberGold, 1.0, 0.5],
  shape: [0.22, 0.2, 0.35, 1.7],
  flow: [0.3, 0.55, 0.6],
  pulse: 1.0,
  cap: 1.55,
  inlay: [0.2, 0.72, 0.6, 5, 16, 0.75],
  inlayNarrow: [0.62, 0.55, 5, 16, 0.75],
  ink: 0.75,
  detail: [4, 8],
};

/** Reference core width (m): the tuning's dash period and swell length are for a core this wide. */
export const CONDUIT_WIDTH_REF = 0.08;
/** Live materials and their core width (m). */
const live = new Map<ToonMaterial, number>();
/** Per-instance inlay choice (`ConduitMaterialOptions.inlay`); absent = by width only. */
const inlayChoice = new Map<ToonMaterial, boolean>();

/** The inlay values of one instance: [steady x, edge x, far start m, far end m, far amount], or null (off). */
function inlayOf(m: ToonMaterial, t: ConduitTuning): readonly number[] | null {
  const choice = inlayChoice.get(m);
  if (choice === false) return null;
  if ((live.get(m) ?? CONDUIT_WIDTH_REF) >= t.inlay[0]) return t.inlay.slice(1);
  return choice ? t.inlayNarrow : null;
}

function write(m: ToonMaterial): void {
  const t = CONDUIT_TUNING;
  m.data.mgfDebug = [t.debug, 0, 0, 0];
  m.data.mgfBody = linScaled(t.body[0], t.body[1]);
  m.data.mgfEdge = linScaled(t.edge[0], t.edge[1]);
  m.data.mgfHi = linScaled(t.hi[0], t.hi[1]);
  m.data.mgfInner = linScaled(t.inner[0], t.inner[1], t.inner[2]);
  const k = (live.get(m) ?? CONDUIT_WIDTH_REF) / CONDUIT_WIDTH_REF;
  m.data.mgfShape = [t.shape[0], t.shape[1], t.shape[2], t.shape[3] * k];
  m.data.mgfLife = [t.pulse, t.ink, t.detail[0], t.detail[1]];
  const inl = inlayOf(m, t);
  m.data.mgfCap = [t.cap, inl ? inl[4] : 0, 0, 0];
  m.data.mgfInlay = inl ? [inl[0], inl[1], inl[2], inl[3]] : [1, 1, 0, 0];
  life(m, lastTime);
}

let lastTime = 0;
function life(m: ToonMaterial, time: number): void {
  const t = CONDUIT_TUNING;
  const k = (live.get(m) ?? CONDUIT_WIDTH_REF) / CONDUIT_WIDTH_REF;
  m.data.mgfFlow = [time, t.flow[0], t.flow[1] * k, t.flow[2]];
}

registerLookTicker((time) => {
  lastTime = time;
  for (const m of live.keys()) {
    if (!m.data) {
      live.delete(m);
      inlayChoice.delete(m);
      continue;
    }
    life(m, time);
    // upload now: the pulse writer uploads only while a pulse runs
    m.update();
  }
});

registerMagicKind('conduit', {
  count: () => live.size,
  tune: (p) => {
    if (p) {
      Object.assign(CONDUIT_TUNING, p as Partial<ConduitTuning>);
      for (const m of live.keys()) {
        if (m.data) write(m);
        else live.delete(m);
      }
    }
    return JSON.parse(JSON.stringify(CONDUIT_TUNING));
  },
});

/** Writes the conduit uniforms and registers the material with the ink mask and the dev hook. Returns the material. */
export function setupConduit(m: ToonMaterial, width = CONDUIT_WIDTH_REF, inlay?: boolean): ToonMaterial {
  live.set(m, width);
  if (inlay === undefined) inlayChoice.delete(m);
  else inlayChoice.set(m, inlay);
  write(m);
  registerInkMaskMaterial(m);
  return m;
}

export interface ConduitMaterialOptions {
  /** Pass the pulse list (DungeonWorld naveMaterials): the core then takes the item-9 rune pulse crest. */
  collect?: ToonMaterial[];
  /**
   * Core width in metres (default 0.08: the vestibule 0.075-0.09, the rose ring 0.116 and the 0.10 m bay cores share
   * it). The 0.20 m nave core gets its own instance with `width: 0.2`: its glint spacing and swell scale with it.
   */
  width?: number;
  /**
   * Recessed inlay (steady value down, darker edge band, far core faded toward the edge colour). Absent: on for cores
   * with width >= `inlay[0]` (the nave trunk), off below. `true` on a narrower instance uses `inlayNarrow` (the nave
   * bays: 'nave-bay-conduit-core', width 0.10); `false` turns it off.
   */
  inlay?: boolean;
}

/**
 * The liquid-gold conduit core material (dungeon zone; uv0 = (s metres, t 0..1)). ONE material for every
 * `<area>-conduit-core` mesh of one width class
 * (see `width`). The flow runs on the look clock in this module: no caller ticker writes to it. Mesh:
 * `castShadow: false`.
 */
export function makeConduitMaterial(label = 'dungeon-conduit-core', opts: ConduitMaterialOptions = {}): ToonMaterial {
  const m = makeToon('ember', {
    zone: 'dungeon',
    vertexColors: false,
    outline: false,
    color: 0xffffff,
    emissive: { color: 0xffffff, strength: 0 },
    postBits: CONDUIT_POST_BITS,
    collect: opts.collect,
    label,
  });
  return setupConduit(m, opts.width, opts.inlay);
}
