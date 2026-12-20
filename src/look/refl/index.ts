import { Pass3D, type Pass3D as Pass3DType } from '@pixi/3d';
import { OutlinePass } from '@pixi/3d/extras';
import { registerLookTicker } from '../lookClock';
import { PERF14 } from '../perf14Flag';
import { REFL10 } from './refl10Flag';
import { reflOutput } from './reflOutput';
import { REFL10_LOOK, Refl10Effect, type Refl10InkSource } from './Refl10Effect';

/**
 * refl-10 (wave 10) wiring: inserts the reflection effect into the persistent pass list right after the slice SSAO (at
 * the OutlinePass slot; the outline is a scene-stage pass, so among the post effects this puts the reflections first:
 * before GI, depth of field, bloom and the ink filter). Off (`refl10` not 1, or `slice=0`): the list is unchanged.
 * Called from look/pbr/slicePasses.ts (withSliceSsao), so main.ts and the GI wrapper (which captures this list as its
 * base) need no change.
 * Modes (`refl10Mode=`): 'attach' = the refl scene output alone (step 0: its cost), 'dbg' = the output as colours,
 * 'full' = the effect.
 */

/** requiredOutputs = [reflOutput] and no work: the cost of the refl attachment alone (as giSpike's GiNormalOnly). */
class Refl10Attach extends Pass3D {
  readonly stage = 'afterTransparent' as const;
  readonly requiredOutputs = [reflOutput];
  build(): void {}
}

let effect: Refl10Effect | null = null;
let tickerRegistered = false;

export function withRefl10(passes: Pass3DType[]): Pass3DType[] {
  if (!REFL10.on) return passes;
  const list = [...passes];
  const ink = (list.find((p) => 'activePresetId' in p) as unknown as Refl10InkSource | undefined) ?? null;
  const pass: Pass3DType = REFL10.mode === 'attach' ? new Refl10Attach() : (effect = new Refl10Effect(REFL10.mode, ink));
  if (PERF14.on && effect && !tickerRegistered) {
    tickerRegistered = true;
    const fx = effect;
    // Keep effect.enabled = true at boot so dry frame compiles pipelines; gate off in meadow & Preset 3 on look ticks.
    registerLookTicker(() => {
      const g = globalThis as unknown as {
        __sunlit?: { engine?: { telemetry?: { zone?: string } } };
        __sunlitCam?: { zone?: string };
      };
      const zone = g.__sunlit?.engine?.telemetry?.zone ?? g.__sunlitCam?.zone ?? 'meadow';
      const on = (zone === 'dungeon' && (ink?.activePresetId ?? 1) !== 3) || REFL10.mode !== 'full';
      if (fx.enabled !== on) fx.enabled = on;
    });
  }
  const at = list.findIndex((p) => p instanceof OutlinePass);
  list.splice(at < 0 ? Math.max(0, list.length - 2) : at, 0, pass);
  const g = globalThis as unknown as { __sunlitRefl?: Record<string, unknown> };
  g.__sunlitRefl = { ...(g.__sunlitRefl ?? {}), effect, pass, look: REFL10_LOOK, mode: REFL10.mode };
  return list;
}

export { REFL10 };
