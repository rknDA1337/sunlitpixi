import type { Container3D, Pass3D } from '@pixi/3d';
import { BloomEffect } from '@pixi/3d/extras';
import type { WebGPURenderer } from 'pixi.js';
import { SunlitGiEffect, type GiInkSource, type GiMode } from './SunlitGiEffect';
import { bakeProbes, flushProbeBake, probeBakeStats, rebakeProbes } from './probes/SunlitProbeBakery';
import { PROBE_FX, PROBE_LOOK, getProbeStrength, refreshProbeLook, setProbeStrength, writeProbeCtrl } from './probes/probeLook';
import { registerLookTicker } from '../lookClock';
import { PERF14 } from '../perf14Flag';
import { SLICE } from '../pbr/sliceFlag';
import { SHAFT_LOOK, SliceShaftEffect, shaftCount, type ShaftInkSource } from '../pbr/sliceShafts';
import { LIGHT10 } from '../pbr/light10Flag';
import { AIR_LOOK, MeadowAirEffect, type AirInkSource } from '../pbr/meadowAir';
import { UberLightingEffect } from '../post/UberLightingEffect';
import { Refl10Effect } from '../refl/Refl10Effect';

/**
 * SunlitGi switch (owner: lighting). main.ts wraps its persistent pass list once:
 *   engine.setPersistentPasses(withSunlitGi(engine, [portal.portalPass, outlinePass, bloomEffect, inkFilter]));
 * The effect goes right before bloom. While the mode is 'off' it is NOT in the list (costs nothing).
 * Console / captures: `__sunlitLook.gi('full' | 'ao' | 'bounce' | 'off')` (parts: 'aoOnly', 'sunOnly'; debug views:
 * 'dbgVis', 'dbgBounce'); `__sunlitLook.gi()` returns the mode. Only 'off' <-> on rebuilds the pass list.
 */
export type { GiMode };
export { flushProbeBake };

/** ON by default (M1 GI, docs/wave4-reviews.md). `__sunlitLook.gi('off')` turns it off. */
const DEFAULT_MODE: GiMode = 'full';

interface GiEngine {
  view3d: { passes: readonly Pass3D[] };
  worldRoot: Container3D;
  /** The meadow root (DemoEngine): hidden = the dungeon shows (the slice shafts enable then). */
  overworldRoot?: Container3D;
  telemetry?: { zone: string };
  isFrozen?: boolean;
  setPersistentPasses(passes: Pass3D[]): void;
  app?: { renderer: unknown };
}

let engineRef: GiEngine | null = null;
let base: Pass3D[] = [];
let effect: SunlitGiEffect | null = null;
let mode: GiMode = DEFAULT_MODE;
/** M1 normals: 1 = the scene's normal output (wave 5 default), 0 = rebuilt from depth (`__sunlitLook.giNormals`). */
let realNormals = 1;
/** M1 trace noise: 1 = 3x3 tile (wave 5 default), 0 = interleaved gradient noise (`__sunlitLook.giAoTile`). */
let aoTile = 1;
let probeBakeDeferred = false;
let bakeScheduled = false;

/** Defers the one-shot probe bake during Stage-1 overlapped shader capture until full scene geometry is attached. */
export function setProbeBakeDeferred(defer: boolean): void {
  probeBakeDeferred = defer;
}

/** Prepends additional base passes (e.g. portal passes) once Stage-2 world wiring completes. */
export function prependSunlitBasePasses(extra: Pass3D[]): void {
  base = [...extra, ...base];
}

/** The probe bake runs once, at the first frame's prerender (every world is built by then). */
function scheduleBake(engine: GiEngine): void {
  if (bakeScheduled) return;
  const r = engine.app?.renderer as (WebGPURenderer & { runners?: Record<string, { add(o: object): void; remove(o: object): void }> }) | undefined;
  if (!r || r.name !== 'webgpu' || !r.runners?.prerender) return;
  bakeScheduled = true;
  let baked = false;
  const hook = {
    prerender: (): void => {
      if (baked || probeBakeDeferred) return;
      baked = true;
      // Defer removal past SystemRunner.emit's cached-length loop so trailing prerender listeners don't read undefined.
      queueMicrotask(() => r.runners?.prerender.remove(hook));
      void bakeProbes(r, engine.worldRoot, { paced: !engine.isFrozen });
    },
  };
  r.runners.prerender.add(hook);
}

/**
 * Where the light passes go (GI, dungeon shafts, meadow air, in that order): right before the first pass that is the
 * BloomEffect or carries a `postAnchor` property (any value; wave 10: refl-10's reflections 'refl10', dof-10's depth of
 * field 'dof'). So the order is [..., outline, SSAO, GI, dungeon shafts, meadow air, refl10, DoF, bloom, ink]: light
 * first, then what mirrors it, then the lens.
 */
function postAnchorIndex(list: Pass3D[]): number {
  return list.findIndex((p) => p instanceof BloomEffect || 'postAnchor' in (p as object));
}

let giTickerRegistered = false;
let uberFx: UberLightingEffect | null = null;
let uberTickerRegistered = false;

function syncGiEnabled(ink: GiInkSource | null): void {
  if (!PERF14.on || !effect) return;
  const on = (ink?.activePresetId ?? 1) !== 3 || mode.startsWith('dbg');
  if (effect.enabled !== on) effect.enabled = on;
}

function syncUberEnabled(ink: GiInkSource | null): void {
  if (!uberFx) return;
  const on = (ink?.activePresetId ?? 1) !== 3 || mode.startsWith('dbg');
  if (uberFx.enabled !== on) uberFx.enabled = on;
}

function ensureSharedEffects(ink: GiInkSource | null): void {
  if (!engineRef) return;
  if (!effect) {
    effect = new SunlitGiEffect(engineRef.worldRoot, ink);
    effect.setRealNormals(realNormals);
    effect.setAoTile(aoTile);
  }
  if (SLICE.on && SLICE.shafts && !shaftFx) {
    shaftFx = new SliceShaftEffect(ink as ShaftInkSource | null);
    const g = globalThis as unknown as { __sunlitSlice?: Record<string, unknown> };
    g.__sunlitSlice = { ...(g.__sunlitSlice ?? {}), shafts: SHAFT_LOOK, shaftFx };
  }
  if (LIGHT10.shafts && !airFx) {
    airFx = new MeadowAirEffect(engineRef.worldRoot, ink as AirInkSource | null);
    const eng = engineRef;
    airFx.setZoneGate(() => (eng.telemetry?.zone ?? 'meadow') === 'meadow' && eng.overworldRoot?.visible !== false);
    const g = globalThis as unknown as { __sunlitSlice?: Record<string, unknown> };
    g.__sunlitSlice = { ...(g.__sunlitSlice ?? {}), air: AIR_LOOK, airFx };
  }
}

function listFor(m: GiMode): Pass3D[] {
  const list = [...base];
  if (!engineRef) return list;
  const ink = (list.find((p) => 'activePresetId' in p) as unknown as GiInkSource | undefined) ?? null;

  if (PERF14.uberPost && !m.startsWith('dbgProbe')) {
    ensureSharedEffects(ink);
    let reflFx: Refl10Effect | null = null;
    const reflIdx = list.findIndex((p) => p instanceof Refl10Effect && p.mode === 'full');
    if (reflIdx >= 0) {
      reflFx = list[reflIdx] as Refl10Effect;
      list.splice(reflIdx, 1);
    }
    if (!uberFx) {
      uberFx = new UberLightingEffect({
        engine: engineRef,
        ink,
        gi: effect!,
        air: airFx,
        shaft: shaftFx,
        refl: reflFx,
      });
      if (!uberTickerRegistered) {
        uberTickerRegistered = true;
        registerLookTicker(() => syncUberEnabled(ink));
      }
    }
    uberFx.setGiMode(m);
    syncUberEnabled(ink);
    const at = postAnchorIndex(list);
    list.splice(at < 0 ? Math.max(0, list.length - 1) : at, 0, uberFx);
    return list;
  }

  if (m === 'off') return withMeadowAir(withSliceShafts(list));
  ensureSharedEffects(ink);
  if (!giTickerRegistered) {
    giTickerRegistered = true;
    registerLookTicker(() => syncGiEnabled(ink));
  }
  effect!.setMode(m);
  syncGiEnabled(ink);
  const at = postAnchorIndex(list);
  list.splice(at < 0 ? Math.max(0, list.length - 1) : at, 0, effect!);
  return withMeadowAir(withSliceShafts(list));
}

/**
 * Wave 8 item 5 (light-8): the slice's volumetric dungeon shafts (`../pbr/sliceShafts.ts`) after the GI, before the
 * bloom, GI on or off. Enabled only while the dungeon shows and shafts are registered (a look-clock check that flips
 * `enabled` on a change: one graph rebuild at the zone swap). Flag off or `sliceShafts=0`: the list is unchanged.
 */
let shaftFx: SliceShaftEffect | null = null;
function withSliceShafts(list: Pass3D[]): Pass3D[] {
  if (!SLICE.on || !SLICE.shafts || !engineRef) return list;
  if (!shaftFx) {
    const ink = (list.find((p) => 'activePresetId' in p) as unknown as ShaftInkSource | undefined) ?? null;
    const fx = new SliceShaftEffect(ink);
    fx.enabled = false;
    shaftFx = fx;
    const eng = engineRef;
    registerLookTicker(() => {
      // off in preset 3 (Ink Sketchbook: no shafts, no cost)
      const on = shaftCount() > 0 && eng.overworldRoot?.visible === false && (ink?.activePresetId ?? 1) !== 3;
      if (fx.enabled !== on) fx.enabled = on;
    });
    const g = globalThis as unknown as { __sunlitSlice?: Record<string, unknown> };
    g.__sunlitSlice = { ...(g.__sunlitSlice ?? {}), shafts: SHAFT_LOOK, shaftFx: fx };
  }
  const at = postAnchorIndex(list);
  list.splice(at < 0 ? Math.max(0, list.length - 1) : at, 0, shaftFx);
  return list;
}

/**
 * Wave 10 (light-10): the meadow's volumetric sun air (`../pbr/meadowAir.ts`) after the dungeon shafts, before the
 * bloom, GI on or off. Enabled only while the meadow shows (overworld root visible) and not in preset 3 (a look-clock
 * check that flips `enabled` on a change). Slice off or `light10Shafts=0`: the list is unchanged (costs nothing).
 */
let airFx: MeadowAirEffect | null = null;
function withMeadowAir(list: Pass3D[]): Pass3D[] {
  if (!LIGHT10.shafts || !engineRef) return list;
  if (!airFx) {
    const ink = (list.find((p) => 'activePresetId' in p) as unknown as AirInkSource | undefined) ?? null;
    const fx = new MeadowAirEffect(engineRef.worldRoot, ink);
    fx.enabled = false;
    airFx = fx;
    const eng = engineRef;
    fx.setZoneGate(() =>
      PERF14.on
        ? (eng.telemetry?.zone ?? 'meadow') === 'meadow' && eng.overworldRoot?.visible !== false
        : eng.overworldRoot?.visible !== false,
    );
    registerLookTicker(() => {
      // k = 0 takes the passes out (a true off, for in-page GPU A/B timing)
      const inMeadow = PERF14.on
        ? (eng.telemetry?.zone ?? 'meadow') === 'meadow' && eng.overworldRoot?.visible !== false
        : eng.overworldRoot?.visible !== false;
      const on = inMeadow && (ink?.activePresetId ?? 1) !== 3 && AIR_LOOK.k > 0;
      if (fx.enabled !== on) fx.enabled = on;
    });
    const g = globalThis as unknown as { __sunlitSlice?: Record<string, unknown> };
    g.__sunlitSlice = { ...(g.__sunlitSlice ?? {}), air: AIR_LOOK, airFx: fx };
  }
  const at = postAnchorIndex(list);
  list.splice(at < 0 ? Math.max(0, list.length - 1) : at, 0, airFx);
  return list;
}

function register(): void {
  const g = globalThis as unknown as { __sunlitLook?: Record<string, unknown> };
  const gi = (m?: GiMode): GiMode => (m ? setGiMode(m) : mode);
  // M2 probe grid: strength 0 | 1 on every toon material; tuning per zone (bounce, floor, contrast); bake stats
  const probes = (k?: number): number => (k !== undefined ? setProbeStrength(k) : getProbeStrength());
  const probeTune = (zone: keyof typeof PROBE_LOOK, v: Partial<(typeof PROBE_LOOK)['meadow']>) => {
    Object.assign(PROBE_LOOK[zone], v);
    refreshProbeLook();
    return PROBE_LOOK;
  };
  const giNormals = (k?: number): number => {
    if (k !== undefined) {
      realNormals = k ? 1 : 0;
      effect?.setRealNormals(realNormals);
    }
    return realNormals;
  };
  const giAoTile = (k?: number): number => {
    if (k !== undefined) {
      aoTile = k ? 1 : 0;
      effect?.setAoTile(aoTile);
    }
    return aoTile;
  };
  // (light-9, wave 9 item 1) AO tap parity lock 1 | 0; only acts with the slice + sliceGiTap
  const giTap = (k?: number): number | null => {
    if (!effect) return null;
    if (k !== undefined) effect.setTapLock(k);
    return (effect.uniforms_.uniforms.uR2 as Float32Array)[3];
  };
  // (light-9, wave 9 item 3) emissive ring uE / 2nd bounce uE2 (slice only; partial arrays keep the rest)
  const giEmis = (v?: number[]) => effect?.setGi9(v) ?? null;
  const giB2 = (v?: number[]) => effect?.setGi9(undefined, v) ?? null;
  // (light-9, item 4.3) stair-tunnel spill uSp (lantern xyz, radius) / uSp2 (hue, lift, wall z)
  const giSpill = (sp?: number[], sp2?: number[]) => effect?.setGiSpill(sp, sp2) ?? null;
  const probeFx = (v?: Partial<typeof PROBE_FX>) => {
    if (v) {
      Object.assign(PROBE_FX, v);
      writeProbeCtrl();
    }
    return PROBE_FX;
  };
  g.__sunlitLook = { ...(g.__sunlitLook ?? {}), gi, giNormals, giAoTile, giTap, giEmis, giB2, giSpill, probeFx, probes, probeTune, probeStats: probeBakeStats, probeRebake: rebakeProbes };
}

/** main.ts: wraps the persistent pass list (returns it unchanged while GI is off). */
export function withSunlitGi(engine: GiEngine, passes: Pass3D[]): Pass3D[] {
  engineRef = engine;
  base = [...passes];
  register();
  scheduleBake(engine);
  return listFor(mode);
}

/** Sets the GI mode; 'off' <-> on swaps the persistent pass list, other changes are uniforms only. */
export function setGiMode(m: GiMode): GiMode {
  if (!engineRef) {
    // not wired by main.ts yet (captures import this module directly): wrap the live list
    const eng = (globalThis as unknown as { __sunlit?: { engine?: GiEngine } }).__sunlit?.engine;
    if (!eng) return mode;
    engineRef = eng;
    base = [...eng.view3d.passes];
    register();
  }
  const wasOn = mode !== 'off';
  const wasProbe = mode.startsWith('dbgProbe');
  mode = m;
  const isProbe = m.startsWith('dbgProbe');
  const ink = (base.find((p) => 'activePresetId' in p) as unknown as GiInkSource | undefined) ?? null;

  if (PERF14.uberPost && uberFx && !isProbe && !wasProbe) {
    uberFx.setGiMode(m);
    syncUberEnabled(ink);
    return mode;
  }

  if (effect && m !== 'off') {
    effect.setMode(m);
    syncGiEnabled(ink);
  }
  if (wasOn !== (m !== 'off') || wasProbe !== isProbe) engineRef.setPersistentPasses(listFor(m));
  return mode;
}

export function getGiMode(): GiMode {
  return mode;
}
