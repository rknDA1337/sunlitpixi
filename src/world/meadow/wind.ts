/**
 * Shared meadow wind state (lead-owned). One rolling gust front crosses the meadow every ~11 s.
 * main.ts calls updateWind() once per frame BEFORE any foliage/tree update; grass, flowers, trees,
 * banners and pennants read WIND so every swaying thing moves with the same gust.
 * (sim-10) windGustAt(x, z, t) is the gusting field (front + drifting cells + detail, 0..1); the GPU twin mfGust in
 * src/fx/gpuSim/meadowFieldWgsl.ts matches it. onWindTick(fn) runs at the end of every updateWind (GPU sim inputs).
 */
import { CAMERA_BUS } from '../../director/cameraBus';
import { windDirAt as dirLeaf, windGustAt as gustLeaf } from '../../fx/gpuSim/meadowGust';
export { MEADOW_WIND_CONSTS } from '../../fx/gpuSim/meadowGust';

/** (sim-10) Called at the end of updateWind with the scene time and its 1/60 s tick. */
export type WindTickFn = (time: number, tick: number) => void;
const tickFns: WindTickFn[] = [];
export function onWindTick(fn: WindTickFn): () => void {
  tickFns.push(fn);
  return () => {
    const i = tickFns.indexOf(fn);
    if (i >= 0) tickFns.splice(i, 1);
  };
}
export const WIND = {
  time: 0,
  /** World-space coordinate of the gust front along the wind direction (meters, -65..65). */
  gustCoord: -55,
  /** Meters per second the gust front travels. */
  gustSpeed: 11.5,
  /** Normalized wind direction on XZ (the gust front moves along it). */
  dirX: 0.82,
  dirZ: 0.57,
  /** Player position (for grass parting). */
  playerX: 0,
  playerY: 0,
  playerZ: 0,
  /** (wave 5, nature) The last F swipe: scene time (s, -1e9 = none), player position and yaw at the swipe. */
  swipe: { t: -1e9, x: 0, y: 0, z: 0, yaw: 0 },
  /** (wave 5, nature) Live meadow snail positions (main.ts sets it once; readers never write). */
  snails: [] as ReadonlyArray<{ readonly x: number; readonly y: number; readonly z: number }>,
  /** (sim-10) windGustAt at the camera (x, z) of the last published frame, 0..1 (set in updateWind). */
  gustLevel: 0,
};

/** (sim-10) The gust field at (x, z), 0..1 (front + drifting cells + detail); t defaults to the scene time. */
export function windGustAt(x: number, z: number, t: number = WIND.time): number {
  return gustLeaf(x, z, t);
}

/** (sim-10) The local wind direction (WIND.dir turned by a slow eddy, at most about 16 degrees); t defaults to now. */
export function windDirAt(x: number, z: number, t: number = WIND.time, out: [number, number] = [0, 0]): [number, number] {
  return dirLeaf(x, z, t, out);
}

/** (wave 5, nature) PlayerController.performSwipe calls it: the meadow answers the swipe (grass wind ring, petal swirl). */
export function noteSwipe(x: number, y: number, z: number, yaw: number): void {
  WIND.swipe.t = WIND.time;
  WIND.swipe.x = x;
  WIND.swipe.y = y;
  WIND.swipe.z = z;
  WIND.swipe.yaw = yaw;
}

export function updateWind(time: number, dt: number, player: { x: number; y: number; z: number }): void {
  void dt;
  WIND.time = time;
  // A pure function of time (not integrated per frame), so a reset scene clock gives the same gust in every capture.
  // Starts at -55 and wraps from +65 back to -65, as before.
  const span = 130;
  WIND.gustCoord = ((((time * WIND.gustSpeed + 10) % span) + span) % span) - 65;
  WIND.playerX = player.x;
  WIND.playerY = player.y;
  WIND.playerZ = player.z;
  WIND.gustLevel = gustLeaf(CAMERA_BUS.pos[0], CAMERA_BUS.pos[2], time);
  if (tickFns.length > 0) {
    const tick = Math.floor(time * 60 + 1e-6);
    for (const fn of tickFns) fn(time, tick);
  }
}
