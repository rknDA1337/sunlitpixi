import type { ShaderBit } from '@pixi/3d';
import { lin, linScaled, PALETTE } from '../palette';
import { MAGIC_HEX } from './magicPalette';
import { registerMagicKind } from './registry';

/**
 * 3B, kinetic blade iris: the EDGE on the meadow entry portal quad (owner: magic-6; blades, their animation and the
 * open value: architecture-6). Seam: docs/board/magic.md "3B". Lead (2026-12-05): entry portal only; the edge goes ON
 * TOP of today's rim (`portalEnergyBit` stays and runs first); the edge stays under the 1.55 cap (the rim keeps the
 * portal's bloom); the quad stays the frozen 3.4 x 4.4.
 *
 * Wiring (architecture, src/world/PortalSystem.ts):
 *   new PortalMaterial({ texture: portalFeed, extraBits: [portalEnergyBit, irisPortalBit] })
 *   setupIrisPortal(entryMaterial, { frame: [x, y, z], shape: portalArchShape(), ... })
 *   every frame, when the blades are posed: setIrisOpen(entryMaterial, open)   (0 = rest, 1 = fully open)
 *
 * Aperture = the arch opening (rectangle + semicircular head, `shape` = portalArchShape()) inset by the blade tips:
 * inset = insetRest * (1 - open), linear in `open` (all easing lives in `open`). Layout `head` (architecture's pick,
 * board 3B REVIEW): `blades` blades radial about (0, spring), blade 0 from `seamStart` radians at the right springer
 * (+x seen from the meadow) running CCW; each tip is a straight chord at apothem (radius - inset), so the aperture head
 * is a polygon; the jambs have no blades and get NO edge, bands or darkening (the edge ends at the springline with the
 * blades). `outline`: blades evenly in arc length over the whole outline (from the left foot), offset-curve aperture.
 *
 * Look, inward from the aperture edge (all flat bands, no gradients that read as iridescence):
 *   1. pearl band (moon-opal cream), 2. gold band: the edge, broken by a small gap at every blade seam (12 leaves);
 *   3. resample band 1, 4. resample band 2: the feed re-sampled at a constant offset along the edge normal (band 1
 *   the larger offset), with hard steps between them: a cut bevel. ONE extra feed sample per pixel. The bands
 *   OVERWRITE the rim's picture there (the rim bit distorts its own feed, so a difference would ghost): inside the
 *   ~12 cm of bands today's flames give way to the refracted feed; everywhere else the rim is untouched.
 *   Behind the blade tips (between the aperture and the stone) the feed is darkened: that strip shows only at steep
 *   angles past the blades.
 * Widths AND offsets are metres with screen-space floors (px), so the bevel still reads during the approach (16 -> 7 m)
 * and there are no 1 px lines at F1 (58 m). `openK`: edge / band strength when fully open (the tips are flush with the
 * intrados then, in the rim's filament strip). The edge colours stay under `cap` (max channel).
 *
 * Uniforms (vec4, prefix mgi):
 *   mgiFrame  (opening base centre on the quad plane, world xyz; on 0/1)
 *   mgiShape  (halfWidth, spring, radius, outline length)       = portalArchShape()
 *   mgiIris   (open 0..1, insetRest m, blade count, layout 0 head | 1 outline)
 *   mgiSeam   (blade 0 start: radians CCW from the right springer (head) or arc length m from the left foot (outline);
 *              seam gap m; behind darkening 0..1; debug)
 *   mgiEdge   (pearl width m, gold width m, px floor, cap)
 *   mgiBands  (band 1 width m, band 2 width m, band 1 offset m, band 2 offset m; + = sample toward the edge)
 *   mgiBandPx (px floors of the same four)
 *   mgiOpenK  (edge strength at open 1, band strength at open 1, fade start (open), -)
 *   mgiPearl / mgiGold (linear rgb, strength)
 *   mgiPlane  (tipDz m: the blade tip plane's offset from the quad plane along +z (meadow side), -, -, -)
 */

export const IRIS_UNIFORMS = {
  mgiFrame: 'vec4<f32>',
  mgiShape: 'vec4<f32>',
  mgiIris: 'vec4<f32>',
  mgiSeam: 'vec4<f32>',
  mgiEdge: 'vec4<f32>',
  mgiBands: 'vec4<f32>',
  mgiBandPx: 'vec4<f32>',
  mgiOpenK: 'vec4<f32>',
  mgiPearl: 'vec4<f32>',
  mgiGold: 'vec4<f32>',
  mgiPlane: 'vec4<f32>',
} as const;

export const irisPortalBit: ShaderBit = {
  name: 'magicIrisPortal',
  bindings: { material: { ...IRIS_UNIFORMS } },
  gpu: {
    header: /* wgsl */ `
fn mgiAperture(p: vec2<f32>, shape: vec4<f32>, iris: vec4<f32>, seam0: f32) -> vec4<f32> {
  // (distance INSIDE the aperture edge m (negative = behind the blade tips), blade coordinate (radians or m),
  //  outward edge normal xy)
  let inset = iris.y * (1.0 - clamp(iris.x, 0.0, 1.0));
  let q = vec2<f32>(p.x, p.y - shape.y);
  if (iris.w < 0.5) {
    // abs: below the springline the angle mirrors (0 or pi) instead of wrapping to -pi (no jump in k, no fwidth spike)
    let ang = atan2(abs(q.y), q.x);
    // head: straight blade tips (chords at the apothem), radial blades of equal span from seam0, CCW
    let n = max(iris.z, 1.0);
    let span = 3.14159265 / n;
    let k = clamp(floor((ang - seam0) / span), 0.0, n - 1.0);
    let c = seam0 + (k + 0.5) * span;
    let dir = vec2<f32>(cos(c), sin(c));
    return vec4<f32>(shape.z - inset - dot(q, dir), ang, dir.x, dir.y);
  }
  if (p.y > shape.y) {
    let lq = max(length(q), 1e-4);
    let ang = atan2(q.y, q.x);
    return vec4<f32>(shape.z - inset - lq, shape.y + (3.14159265 - ang) * shape.z, q.x / lq, q.y / lq);
  }
  let right = p.x >= 0.0;
  return vec4<f32>(shape.x - inset - abs(p.x), select(p.y, shape.w - p.y, right), select(-1.0, 1.0, right), 0.0);
}
`,
    fragment: {
      material: /* wgsl */ `{
        // the blades stand at the tip plane (quad + tipDz): intersect the camera-to-pixel ray with that plane and test
        // the aperture there, so the edge sits just inside the tips from any viewpoint (also on the well behind)
        let mgiCam = camera.uCameraPosition.xyz;
        let mgiRay = input.vPosition - mgiCam;
        let mgiDen = select(mgiRay.z, 1e-4, abs(mgiRay.z) < 1e-4);
        let mgiT = (material.mgiFrame.z + material.mgiPlane.x - mgiCam.z) / mgiDen;
        let mgiUseTip = abs(material.mgiPlane.x) > 1e-5 && mgiT > 0.0;
        let mgiL = select(input.vPosition, mgiCam + mgiRay * mgiT, mgiUseTip) - material.mgiFrame.xyz;
        let mgiA = mgiAperture(mgiL.xy, material.mgiShape, material.mgiIris, material.mgiSeam.x);
        let mgiE = mgiA.x;
        let mgiN = vec2<f32>(mgiA.z, mgiA.w);
        // metres per pixel across the edge, for the band floor (computed in uniform control flow)
        let mgiPx = max(fwidth(mgiE), 1e-5);
        let mgiFloor = material.mgiEdge.z * mgiPx;
        let mgiWP = max(material.mgiEdge.x, mgiFloor);
        let mgiWG = max(material.mgiEdge.y, mgiFloor);
        let mgiW1 = max(material.mgiBands.x, material.mgiBandPx.x * mgiPx);
        let mgiW2 = max(material.mgiBands.y, material.mgiBandPx.y * mgiPx);
        let mgiO1 = sign(material.mgiBands.z) * max(abs(material.mgiBands.z), material.mgiBandPx.z * mgiPx);
        let mgiO2 = sign(material.mgiBands.w) * max(abs(material.mgiBands.w), material.mgiBandPx.w * mgiPx);
        // fully open: the tips are flush with the intrados (the rim's filament strip): edge / bands to openK
        let mgiOpenF = smoothstep(material.mgiOpenK.z, 1.0, material.mgiIris.x);
        let mgiKE = mix(1.0, material.mgiOpenK.x, mgiOpenF);
        let mgiKB = mix(1.0, material.mgiOpenK.y, mgiOpenF);
        let mgiE1 = mgiWP + mgiWG;
        let mgiE2 = mgiE1 + mgiW1;
        let mgiE3 = mgiE2 + mgiW2;
        // blade seams: distance (m) to the nearest seam along the edge
        let mgiCount = max(material.mgiIris.z, 1.0);
        let mgiHead = material.mgiIris.w < 0.5;
        let mgiSpan = select(material.mgiShape.w / mgiCount, 3.14159265 / mgiCount, mgiHead);
        let mgiRel = (mgiA.y - material.mgiSeam.x) / mgiSpan;
        // seam distance along the tip edge (m): head = the apothem radius x the angle (good enough for a small gap)
        let mgiSeamD = abs(fract(mgiRel + 0.5) - 0.5) * mgiSpan * select(1.0, material.mgiShape.z - material.mgiIris.y * (1.0 - material.mgiIris.x), mgiHead);
        let mgiHasSeam = mgiRel >= -0.001 && mgiRel <= mgiCount + 0.001;
        let mgiGap = select(1.0, smoothstep(material.mgiSeam.y * 0.5, material.mgiSeam.y * 0.5 + mgiFloor, mgiSeamD), mgiHasSeam);
        // head layout: nothing below the springline (no blades on the jambs); the bands fade out over 0.12 m there
        let mgiAbove = mgiL.y - material.mgiShape.y;
        let mgiZoneE = select(1.0, smoothstep(-mgiPx, 0.0, mgiAbove), mgiHead);
        let mgiZoneB = select(1.0, smoothstep(-0.12, 0.0, mgiAbove), mgiHead);

        // the 2-step resample: one extra feed sample, added as a difference so the rim stays on top
        let mgiIn1 = mgiE >= mgiE1 && mgiE < mgiE2;
        let mgiIn2 = mgiE >= mgiE2 && mgiE < mgiE3;
        let mgiOff = select(0.0, mgiO1, mgiIn1) + select(0.0, mgiO2, mgiIn2);
        let mgiQ = input.vPosition + vec3<f32>(mgiN * mgiOff, 0.0);
        let mgiRaw = samplePortal(portalScreenUV(mgiQ)).rgb;
        let mgiTint = inputTint(material.baseColor, material.displayBaseColor).rgb;
        let mgiRefr = decodeFrame(mgiRaw) * mgiTint;
        let mgiOn = material.mgiFrame.w > 0.5;
        // (lead) the band's inner boundary feathers over 1.5 px into the rim picture: no hard step at the flames
        let mgiFeather = 1.0 - smoothstep(mgiE3 - 1.5 * mgiPx, mgiE3, mgiE);
        let mgiBandK = select(0.0, 1.0, mgiOn && (mgiIn1 || mgiIn2)) * mgiZoneB * mgiKB * mgiFeather;
        albedo = mix(albedo, mgiRefr, mgiBandK);

        // behind the blade tips: darker feed (only seen past the blades at steep angles)
        let mgiBehind = smoothstep(0.0, -mgiFloor, mgiE) * material.mgiSeam.z * mgiZoneE;
        albedo = select(albedo, albedo * (1.0 - mgiBehind), mgiOn);

        // the edge: pearl at the tip line, gold inward; flat bands, broken at the seams; under the cap
        let mgiCap = material.mgiEdge.w;
        let mgiPearl = min(material.mgiPearl.rgb * material.mgiPearl.w, vec3<f32>(mgiCap));
        let mgiGoldC = min(material.mgiGold.rgb * material.mgiGold.w, vec3<f32>(mgiCap));
        let mgiKP = (1.0 - smoothstep(mgiWP - mgiPx, mgiWP, mgiE)) * smoothstep(-mgiPx, 0.0, mgiE);
        let mgiKG = (1.0 - smoothstep(mgiE1 - mgiPx, mgiE1, mgiE)) * smoothstep(mgiWP - mgiPx, mgiWP, mgiE);
        let mgiEdgeCol = mgiPearl * mgiKP + mgiGoldC * mgiKG;
        let mgiEdgeK = (mgiKP + mgiKG) * mgiGap * mgiZoneE * mgiKE;
        albedo = select(albedo, mix(albedo, mgiEdgeCol / max(mgiKP + mgiKG, 1e-4), clamp(mgiEdgeK, 0.0, 1.0)), mgiOn);

        // debug 1: bands in false colour (pearl white, gold yellow, band 1 red, band 2 blue, behind dark grey)
        let mgiDbg = material.mgiSeam.w;
        let mgiFalse = select(select(select(select(vec3<f32>(0.0), vec3<f32>(0.1, 0.2, 1.0), mgiIn2), vec3<f32>(1.0, 0.15, 0.1), mgiIn1),
                                     vec3<f32>(1.0, 0.8, 0.1), mgiE >= mgiWP && mgiE < mgiE1), vec3<f32>(1.0), mgiE >= 0.0 && mgiE < mgiWP);
        let mgiFalseK = select(mgiFalse * mgiGap, vec3<f32>(0.08), mgiE < 0.0);
        albedo = select(albedo, mix(albedo * 0.35, mgiFalseK, select(0.0, 1.0, mgiE < mgiE3) * mgiZoneB), mgiOn && mgiDbg > 0.5 && mgiDbg < 1.5);
        // debug 2: blade stand-in (until architecture's blades exist): the strip behind the tips in the head is flat
        // shadowed stone with dark joints at the seams, drawn over everything (the edge sits just inside it)
        let mgiJoint = select(1.0, 0.45 + 0.55 * smoothstep(mgiPx * 0.7, mgiPx * 1.6, mgiSeamD), mgiHasSeam);
        let mgiStone = vec3<f32>(0.30, 0.27, 0.22) * mgiJoint;
        let mgiStandK = smoothstep(0.0, -mgiPx, mgiE) * mgiZoneE;
        albedo = select(albedo, mix(albedo, mgiStone, mgiStandK), mgiOn && mgiDbg > 1.5 && mgiDbg < 2.5);
      }`,
    },
  },
};

export interface IrisTuning {
  /** Debug: 0 off, 1 bands in false colour, 2 blade stand-in (flat stone behind the tips). */
  debug: number;
  /** -1 = use the value from setIrisOpen (architecture); 0..1 = force (captures). */
  forceOpen: number;
  /** Tip inset at rest (open 0), m (creative limit <= 0.25). */
  insetRest: number;
  /** Pearl band width m, gold band width m, px floor for every band. */
  edge: [number, number, number];
  /** Resample band 1 width m, band 2 width m, band 1 offset m, band 2 offset m. */
  bands: [number, number, number, number];
  /** Px floors of the same four (the bevel must read during the 16 -> 7 m approach). */
  bandPx: [number, number, number, number];
  /** Edge strength at open 1, band strength at open 1, fade start (open value). */
  openK: [number, number, number];
  /** Seam gap m (the edge breaks at every blade joint); behind-the-tips darkening 0..1. */
  seam: [number, number];
  /** Edge colours: [hex, strength] (max channel stays under `cap`). */
  pearl: [number, number];
  gold: [number, number];
  /** Max channel of the edge colours (1.55 bloom cap). */
  cap: number;
}

export const IRIS_TUNING: IrisTuning = {
  debug: 0,
  forceOpen: -1,
  insetRest: 0.25,
  edge: [0.018, 0.026, 2],
  bands: [0.05, 0.07, 0.035, 0.016],
  bandPx: [5, 6, 4, 2],
  openK: [0, 0, 0.6],
  seam: [0.03, 0.45],
  pearl: [MAGIC_HEX.cream, 1.2],
  gold: [MAGIC_HEX.gold, 1.1],
  cap: 1.55,
};

export interface IrisPortalOptions {
  /** World position of the opening base centre ON the quad plane (the rim's spFrame xyz). */
  frame: [number, number, number];
  /** portalArchShape(): (halfWidth, spring, radius, outline length). */
  shape: readonly [number, number, number, number];
  /** Blade count (default 12). */
  blades?: number;
  /** 'head' (default: the blades fill the semicircular head) or 'outline' (evenly over the whole outline). */
  layout?: 'head' | 'outline';
  /** Blade 0 start: radians CCW from the right springer (head) or arc length m from the left foot (outline). Default 0. */
  seamStart?: number;
  /** Tip inset at rest, m (default IRIS_TUNING.insetRest). */
  insetRest?: number;
  /** Blade tip plane offset from the quad plane, m, toward the meadow (+z). Default 0 = the quad plane. */
  tipDz?: number;
  /** Entry rim palette, written on the rim bit's spColA / spColB (default ENTRY_RIM.pick = 'C'). */
  rim?: EntryRimPick;
}

/**
 * Entry rim palette (lead, 3B): 'C' = emberGold x2.4 filament / magicAmethyst x1.3 bands (the iris edge's gold family);
 * 'today' = the wave-5 crystalCyan x3.0 / crystalMagenta x1.0. To switch back, set `pick: 'today'` here (one line).
 * The GI bake reads spColA / spColB for the portal emitter: apply the rim before the bake, or call
 * `__sunlitLook.probeRebake()` after a runtime switch.
 */
export type EntryRimPick = 'C' | 'today';
export const ENTRY_RIM: { pick: EntryRimPick } = { pick: 'C' };

const ENTRY_RIM_COLS: Record<EntryRimPick, () => [number[], number[]]> = {
  C: () => [lin(PALETTE.emberGold, 2.4), lin(PALETTE.magicAmethyst, 1.3)],
  today: () => [lin(PALETTE.crystalCyan, 3.0), lin(PALETTE.crystalMagenta, 1.0)],
};

/** Writes the entry rim palette (spColA, spColB) on a material with portalEnergyBit. Default: ENTRY_RIM.pick. */
export function applyEntryRim(m: IrisTarget, pick: EntryRimPick = ENTRY_RIM.pick): void {
  const [a, b] = (ENTRY_RIM_COLS[pick] ?? ENTRY_RIM_COLS.C)();
  m.data.spColA = a;
  m.data.spColB = b;
  m.update();
}

interface IrisTarget {
  data: { [key: string]: unknown };
  update(): void;
}

interface IrisState {
  opts: IrisPortalOptions;
  open: number;
}

const live = new Map<IrisTarget, IrisState>();

function write(m: IrisTarget): void {
  const st = live.get(m);
  if (!st) return;
  const t = IRIS_TUNING;
  const o = st.opts;
  const open = t.forceOpen >= 0 ? t.forceOpen : st.open;
  m.data.mgiFrame = [o.frame[0], o.frame[1], o.frame[2], 1];
  m.data.mgiShape = [o.shape[0], o.shape[1], o.shape[2], o.shape[3]];
  m.data.mgiIris = [open, o.insetRest ?? t.insetRest, o.blades ?? 12, o.layout === 'outline' ? 1 : 0];
  m.data.mgiSeam = [o.seamStart ?? 0, t.seam[0], t.seam[1], t.debug];
  m.data.mgiEdge = [t.edge[0], t.edge[1], t.edge[2], t.cap];
  m.data.mgiBands = [t.bands[0], t.bands[1], t.bands[2], t.bands[3]];
  m.data.mgiBandPx = [t.bandPx[0], t.bandPx[1], t.bandPx[2], t.bandPx[3]];
  m.data.mgiOpenK = [t.openK[0], t.openK[1], t.openK[2], 0];
  m.data.mgiPlane = [o.tipDz ?? 0, 0, 0, 0];
  m.data.mgiPearl = linScaled(t.pearl[0], t.pearl[1]);
  m.data.mgiGold = linScaled(t.gold[0], t.gold[1]);
  m.update();
}

registerMagicKind('iris', {
  count: () => live.size,
  tune: (p) => {
    if (p) {
      Object.assign(IRIS_TUNING, p as Partial<IrisTuning>);
      for (const m of live.keys()) write(m);
    }
    return JSON.parse(JSON.stringify(IRIS_TUNING));
  },
});

/** Writes the iris uniforms on the entry quad's PortalMaterial (irisPortalBit in its extraBits, after the rim bit). */
export function setupIrisPortal<M extends IrisTarget>(m: M, opts: IrisPortalOptions): M {
  live.set(m, { opts: { ...opts }, open: 0 });
  applyEntryRim(m, opts.rim ?? ENTRY_RIM.pick);
  write(m);
  return m;
}

/** The blades' open value this frame (0 = rest, 1 = fully open). Call it on the frame the blades are posed. */
export function setIrisOpen(m: IrisTarget, open: number): void {
  const st = live.get(m);
  if (!st) return;
  const v = Math.min(Math.max(open, 0), 1);
  if (Math.abs(v - st.open) < 1e-4) return;
  st.open = v;
  if (IRIS_TUNING.forceOpen >= 0) return;
  const d = m.data.mgiIris as Float32Array;
  d[0] = v;
  m.update();
}
