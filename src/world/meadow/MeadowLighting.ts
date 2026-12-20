import { AmbientLight, Box, Container3D, DirectionalLight } from '@pixi/3d';
import { registerLookTicker } from '../../look/lookClock';
import { LIGHTS, SUN_DIR } from '../../look/palette';
import { SLICE } from '../../look/pbr/sliceFlag';

export interface MeadowLighting {
  sun: DirectionalLight;
  ambient: AmbientLight;
}

const shadowRateParam = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('shadowRate');
export const SHADOW_RATE: [number, number] | number = (() => {
  if (!shadowRateParam) return [1, 2];
  const parts = shadowRateParam.split(',').map((s) => Math.max(1, Math.floor(Number(s))));
  if (parts.length >= 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1])) return [parts[0], parts[1]];
  if (parts.length === 1 && Number.isFinite(parts[0])) return parts[0];
  return [1, 2];
})();

interface SunFreshState {
  x: number;
  y: number;
  z: number;
  shot: number;
  wasVisible: boolean;
  hasLast: boolean;
}
const sunStates = new WeakMap<DirectionalLight, SunFreshState>();

/**
 * Forces a sun shadow redraw on camera jumps (> 1.5 m), shot cuts, meadow re-entry, or frozen captures,
 * keeping throttled cascade updates (SHADOW_RATE) crisp and deterministic.
 */
export function ensureFreshSunShadows(
  sun: DirectionalLight,
  camPos: { x: number; y: number; z: number } | readonly number[],
  frozen: boolean,
  shot: number,
): void {
  let st = sunStates.get(sun);
  if (!st) {
    st = { x: 0, y: 0, z: 0, shot: -1, wasVisible: false, hasLast: false };
    sunStates.set(sun, st);
  }
  if (!sun.visible || !sun.castShadow) {
    st.wasVisible = false;
    return;
  }
  const cx = Array.isArray(camPos) ? (camPos[0] as number) : (camPos as { x: number }).x;
  const cy = Array.isArray(camPos) ? (camPos[1] as number) : (camPos as { y: number }).y;
  const cz = Array.isArray(camPos) ? (camPos[2] as number) : (camPos as { z: number }).z;
  const dx = cx - st.x;
  const dy = cy - st.y;
  const dz = cz - st.z;
  if (frozen || !st.hasLast || !st.wasVisible || shot !== st.shot || dx * dx + dy * dy + dz * dz > 2.25) {
    sun.refreshShadows();
  }
  st.x = cx;
  st.y = cy;
  st.z = cz;
  st.shot = shot;
  st.wasVisible = true;
  st.hasLast = true;
}

/**
 * Sun DirectionalLight (shadow caster) + AmbientLight (owner: look-dev; values in look/palette.ts).
 * The sun direction is shared with the sky dome so the disc matches the shadows.
 */
export function buildMeadowLighting(root: Container3D): MeadowLighting {
  const target = { x: 0, y: 0, z: -4 };
  const dist = 60;
  const sun = new DirectionalLight({
    color: LIGHTS.meadow.sunColor,
    intensity: LIGHTS.meadow.sunIntensity,
    castShadow: true,
    position: { x: target.x + SUN_DIR[0] * dist, y: target.y + SUN_DIR[1] * dist, z: target.z + SUN_DIR[2] * dist },
    // (light-8, wave 8 item 4) with the slice on: two camera-following cascades, the near split at ~28 m (camera near
    // 0.1, lambda 0.52), both redrawn every frame (deterministic in frozen captures and trailer cuts); `sliceShadow=0`
    // keeps the fixed 96 m box
    shadow: SLICE.on && SLICE.shadow
      ? { cascades: 2, maxDistance: 110, lambda: 0.52, update: SHADOW_RATE, bias: 0.0015, normalBias: 0.02 }
      : {
          bounds: Box.fromCenterSize({ x: 0, y: 4, z: 0 }, 96),
          update: typeof SHADOW_RATE === 'number' ? SHADOW_RATE : SHADOW_RATE[0],
          bias: 0.0015,
          normalBias: 0.02,
        },
  });
  sun.lookAt(target);
  root.addChild(sun);
  // Workaround (@pixi/3d): a HIDDEN shadow-casting light leaves its stale shadow map bound to the
  // remaining lights, which printed random dark shapes over the dungeon point-light pools. PortalSystem
  // hides the sun past the bend, so the shadow follows its visibility.
  registerLookTicker(() => {
    if (sun.castShadow !== sun.visible) sun.castShadow = sun.visible;
  });

  const ambient = new AmbientLight({ color: LIGHTS.meadow.ambientColor, intensity: LIGHTS.meadow.ambientIntensity });
  root.addChild(ambient);

  return { sun, ambient };
}
