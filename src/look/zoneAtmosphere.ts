import type { DemoEngine } from '../engine/DemoEngine';
import { lerp, lerpHexColor } from '../engine/mathUtils';
import type { InkFilterEffect } from '../shaders/inkFilterEffect';
import { setCloudSeaDawn } from '../world/meadow/vista/cloudSea';
import { setVistaHazeScale } from '../world/meadow/vista/vistaHazeBit';
import { DAWN_AIR, DUNGEON_FOG, LIGHTS, MEADOW_FOG, MEADOW_FOG_LIFT, PALETTE } from './palette';
import { SLICE } from './pbr/sliceFlag';
import { applySliceEnv } from './pbr/sliceEnv';

/** Last call's arguments (no per-frame allocation): the dawnAir switch re-applies at once (frozen captures render
 * without an update). The switch costs nothing unless it is called. */
let lastEngine: DemoEngine | null = null;
let lastInkFilter: InkFilterEffect | null = null;
let lastZoneBlend = 0;

{
  const g = globalThis as unknown as { __sunlitLook?: Record<string, unknown> };
  const fogLift = (on?: boolean | number): boolean => {
    if (on !== undefined) MEADOW_FOG_LIFT.on = !!on;
    return MEADOW_FOG_LIFT.on;
  };
  const dawnAir = (v?: Partial<typeof DAWN_AIR>): typeof DAWN_AIR => {
    if (v) {
      Object.assign(DAWN_AIR, v);
      if (lastEngine && lastInkFilter) applyZoneAtmosphere(lastEngine, lastInkFilter, lastZoneBlend);
    }
    return { ...DAWN_AIR };
  };
  g.__sunlitLook = { ...(g.__sunlitLook ?? {}), fogLift, dawnAir };
}

/**
 * Zone atmosphere (owner: look-dev): fog, hemisphere environment (PBR fill) and ink-paper palette,
 * blended by `zoneBlend` (0 = meadow, 1 = dungeon; PortalSystem smooths the value).
 * Values live in look/palette.ts. The meadow fog colour equals the sky-dome horizon.
 */
export function applyZoneAtmosphere(engine: DemoEngine, inkFilter: InkFilterEffect, zoneBlend: number): void {
  lastEngine = engine;
  lastInkFilter = inkFilter;
  lastZoneBlend = zoneBlend;
  const k = Math.min(1, Math.max(0, zoneBlend));
  // Dawn air (DAWN_AIR): follows the trailer opening's dawn grade; 0 everywhere else (then nothing below changes)
  const dawn = DAWN_AIR.on ? Math.min(1, Math.max(0, inkFilter.openingGradeAmount / DAWN_AIR.peak)) * (1 - k) : 0;
  const meadowFogColor = dawn > 0 ? lerpHexColor(MEADOW_FOG.color, DAWN_AIR.fogColor, dawn) : MEADOW_FOG.color;
  setVistaHazeScale(dawn > 0 ? 1 - (1 - DAWN_AIR.hazeScale) * dawn : 1);
  // dawn cloud tops (G6): the near sea follows the grade itself (the grade's own amount, not the dawn-air ramp)
  setCloudSeaDawn(inkFilter.openingGradeAmount * (1 - k));
  // Mutate fog & hemisphere in-place (never replace fog.type!)
  engine.fog.color = lerpHexColor(meadowFogColor, DUNGEON_FOG.color, k);
  // Meadow fog lift for high cameras (MEADOW_FOG_LIFT): off, or a camera at or below fromY = the frozen fog, bit for bit
  let meadowNear: number = MEADOW_FOG.near;
  let meadowFar: number = MEADOW_FOG.far;
  const lift = MEADOW_FOG_LIFT;
  if (lift.on || dawn > 0) {
    const t = lift.on ? Math.min(1, Math.max(0, (engine.view3d.camera.position.y - lift.fromY) / (lift.toY - lift.fromY))) : 0;
    const sh = t * t * (3 - 2 * t);
    const s = dawn > 0 ? Math.max(sh, Math.min(1, dawn * DAWN_AIR.lift)) : sh;
    if (s > 0) {
      meadowNear = lerp(meadowNear, lift.near, s);
      meadowFar = lerp(meadowFar, lift.far, s);
    }
  }
  engine.fog.near = lerp(meadowNear, DUNGEON_FOG.near, k);
  engine.fog.far = lerp(meadowFar, DUNGEON_FOG.far, k);
  engine.view3d.background = engine.fog.color;

  engine.environment.skyColor = lerpHexColor(LIGHTS.meadow.hemiSky, LIGHTS.dungeon.hemiSky, k);
  engine.environment.groundColor = lerpHexColor(LIGHTS.meadow.hemiGround, LIGHTS.dungeon.hemiGround, k);
  engine.environment.intensity = lerp(LIGHTS.meadow.hemiIntensity, LIGHTS.dungeon.hemiIntensity, k);
  // wave 7 slice (pbr-7): HDR cube in the meadow, flat cube past the crossing (cube <-> cube: no recompile)
  if (SLICE.on) applySliceEnv(engine.view3d, k);

  const paper = lerpHexColor(PALETTE.paperMeadow, PALETTE.paperDungeon, k);
  const ink = lerpHexColor(PALETTE.inkEspresso, PALETTE.inkDungeon, k);
  inkFilter.setPalette(paper, ink, k);
}
