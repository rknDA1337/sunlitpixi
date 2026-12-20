import { SLICE } from '../../../look/pbr/sliceFlag';

/**
 * dlight-13 (wave 13): dungeon flames, heat haze, warm brazier glow, shadow-casting dungeon lights
 * (docs/board/dlight13.md). `?slice=1` only. DEFAULT ON (`?dlight13=0` disables).
 * Sub-flags (only read when `on`): `flame13=0` keeps the particle flames, `haze13=0` no heat haze, `glow13=0` no warm
 * wall / bowl glow and no warmer rig lights. Shadows are OPT-IN on top (`dshadow13=1`): ~0.6 ms at 1440p for a change
 * hardly seen in the trailer frames (the brazier light is weak on the floor next to the circle and the shafts).
 * Read ONCE at module load: the rig WGSL is built from it, so flag off = byte-identical shaders.
 * `__dlight13` (runtime, dlightDebug.ts) toggles flames (+ glow), shadows and haze for A/B frames and GPU pairs.
 */
const q: URLSearchParams | null = typeof location === 'undefined' ? null : new URLSearchParams(location.search);

const DLIGHT13_DEFAULT = true;
const raw = q ? q.get('dlight13') : null;
const on = SLICE.on && q !== null && (raw === null ? DLIGHT13_DEFAULT : raw !== '0');
const sub = (k: string): boolean => on && q?.get(k) !== '0';
const num = (k: string, d: number): number => {
  const v = Number(q?.get(k));
  return q?.get(k) != null && Number.isFinite(v) ? v : d;
};

export const DLIGHT13 = {
  on,
  flames: sub('flame13'),
  /** opt-in on top of `dlight13`: `dshadow13=1` */
  shadows: on && q?.get('dshadow13') === '1',
  /** shadow spots: aim point this far into the room from the brazier, on the floor (m); cone half-angle (deg) */
  shAim: num('dshadow13Aim', 1.6),
  shCone: num('dshadow13Cone', 70),
  /** "ink" share: inside a casting brazier's pool its shadow also darkens the fill / bounce / other lights (0 = physical) */
  shInk: num('dshadow13Ink', 0.6),
  /** which braziers cast (<= 4, brazierLightPositions order, west wall first): `dshadow13Heroes=0,1,4,5` */
  shHeroes: (q?.get('dshadow13Heroes') ?? '1,2,5,6')
    .split(',')
    .map(Number)
    .filter((n) => Number.isInteger(n) && n >= 0 && n < 8)
    .slice(0, 4),
  haze: sub('haze13'),
  /** warm wall light pools behind the braziers, bowl glow cards, warmer brazier rig lights (`glow13=0` off) */
  glow: sub('glow13'),
  glowGain: num('glow13Gain', 1.5),
  bowlGain: num('bowl13Gain', 1.1),
  /** dev knobs */
  flameGain: num('flame13Gain', 1),
  hazeAmp: num('haze13Amp', 1),
  /** nave brazier rig lights with the glow on: intensity x for the middle four / the rest, the middle four's range (m) */
  pool: { hero: num('pool13', 1.7), other: num('pool13Other', 1.2), heroRange: num('pool13R', 12.5) },
};
