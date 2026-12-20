/**
 * dlight-13 (wave 13): the heat-haze sources, a dependency-free registry. World code (the dungeon fire rig) writes the
 * flame base points (world space) here; the heat-haze post pass (heatHaze.ts) projects them each frame.
 * No imports, so any module can use it without an import cycle.
 */
export const HAZE_SOURCES: {
  /** flame base points, world space (live objects: the fire rig updates them in place) */
  pts: { x: number; y: number; z: number }[];
  /** flame height in metres (the haze column is about 3 of these tall) */
  height: number;
  /** look time (s) for the shimmer */
  time: number;
} = { pts: [], height: 1.1, time: 0 };
