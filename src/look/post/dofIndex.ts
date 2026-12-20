import { BloomEffect } from '@pixi/3d/extras';
import type { Pass3D } from '@pixi/3d';
import { registerLookTicker } from '../lookClock';
import { SLICE } from '../pbr/sliceFlag';
import { DofEffect, type DofInkSource } from './dofEffect';
import { DOF10 } from './dofFlag';
import { DOF_STATE, DofFocusController, type DofCameraLike, type DofFocusSample, type DofFocusSource } from './dofFocus';
import { DOF_LOOK, DOF_SHOTS } from './dofLook';

/**
 * dof-10 wiring (main.ts calls `withDof` on the persistent pass list and `setDofFocusSource` once the trailer
 * director exists). Off (`dof10=0`, or `slice=0`): the list is returned unchanged and nothing registers.
 * The effect sits right before the bloom; gi/index.ts splices GI and the shafts before it (`postAnchor = 'dof'`).
 * Dev: `__sunlitLook.dof` = { look, shots, state, effect, flag } (flag.dbg can be switched live: 0-3).
 */
let source: DofFocusSource = () => null;
let effect: DofEffect | null = null;

export function setDofFocusSource(fn: DofFocusSource): void {
  source = fn;
}

export function withDof(passes: Pass3D[], camera: () => DofCameraLike): Pass3D[] {
  if (!DOF10.on || !SLICE.on) return passes;
  if (!effect) {
    const ink = (passes.find((p) => 'activePresetId' in p) as unknown as DofInkSource | undefined) ?? null;
    effect = new DofEffect(ink);
    const ctl = new DofFocusController((out: DofFocusSample) => source(out), camera);
    const fx = effect;
    // Keep enabled in the compiled RenderGraph to avoid mid-playback graph rebuilds and TAA history format flips.
    fx.enabled = true;
    registerLookTicker((_t, dt) => {
      ctl.update(dt);
      fx.tickGate(dt);
    });
    const g = globalThis as unknown as { __sunlitLook?: Record<string, unknown> };
    g.__sunlitLook = { ...(g.__sunlitLook ?? {}), dof: { look: DOF_LOOK, shots: DOF_SHOTS, state: DOF_STATE, effect, flag: DOF10 } };
  }
  const list = [...passes];
  const at = list.findIndex((p) => p instanceof BloomEffect);
  list.splice(at < 0 ? Math.max(0, list.length - 1) : at, 0, effect);
  return list;
}
