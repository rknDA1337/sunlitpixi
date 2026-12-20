import { DirectionalLight, Quaternion, Vector3 } from '@pixi/3d';
import type { DemoEngine } from '../engine/DemoEngine';
import { boostTier2Compile } from '../engine/bootCompile';
import { clamp, lerp } from '../engine/mathUtils';
import type { InkFilterEffect } from '../shaders/inkFilterEffect';
import { DUNGEON_ORIGIN, type DungeonHandles } from '../world/DungeonWorld';
import { PORTAL_POS, sampleMeadowHeight } from '../world/Heightfield';
import type { PortalSystemHandles } from '../world/PortalSystem';
import type { ChestFinaleSequence } from './ChestFinaleSequence';
import type { PlayerController } from '../player/PlayerController';
import type { SkeletonEntity } from '../entities/SkeletonEntity';
import type { SnailEntity } from '../entities/SnailEntity';
import { triggerPortalWhoosh } from '../look/whoosh';
import { setLookTime } from '../look/lookClock';
import { TitleCard } from './titleCard/TitleCard';
import {
  BURST_AFTER_CHEST_S,
  CAMERA_BUS,
  buildCameraWindows,
  clearBeat,
  setBeat,
  windowWeightAt,
  type CameraBusWindow,
} from './cameraBus';
import {
  CAM10_SPLICE,
  DEFAULT_DUNGEON_GAZE_PARAMS,
  DEFAULT_MEADOW_GAZE_PARAMS,
  FIREFLY_V2B_TIMELINE,
  FIREFLY_V2_TIMELINE,
  RIG_PRESETS,
  asymmetricWindow,
  bakeCameraTrack,
  bakeSplicedTrack,
  buildFireflyTrackSpec,
  buildFireflyV2TrackSpec,
  buildFireflyV2bTrackSpec,
  createCameraPose,
  quatForward,
  rigLayersKey,
  type BakedTrack,
  type CameraPose,
  type CameraRigLayers,
  type MutableV3,
  type RigPresetName,
  type TrackDiagnostics,
  type TrackSpec,
} from './camera/index.ts';

/**
 * Nave bonk beat (lead, wave 3, creatures' hooks): skeleton 0 waits on this mark (dungeon-root space, facing the
 * oncoming camera) and is bonked from the camera at BONK_T, about 6 m ahead and 1.7 m left of the camera line.
 * The bonk must start >= 2.65 s before the chest burst (finale start 26.8 s + 2.2 s), so cheer mode does not snap it.
 */
const BONK_T = 23.4;
/** F5 bookmark mark for skeleton 0 (dungeon-root space): left third of the frame, 3/4 to the camera. */
const F5_STAGE = { x: DUNGEON_ORIGIN.x + 13.4, z: DUNGEON_ORIGIN.z - 21, yaw: 0.9 };
const BONK_STAGE = { x: DUNGEON_ORIGIN.x + 15.2, z: DUNGEON_ORIGIN.z - 23.5, yaw: 0.25 };

type V3 = [number, number, number];
export type TrailerVariant = 'classic' | 'firefly';

/**
 * cam-10 read-only focus hook for depth of field (dof-10's request, 2026-12-06). Filled by
 * `TrailerDirector.getFocus(out, t?)`; no allocation per call except a FocusTarget whose `point` is a function of t.
 */
export interface TrailerFocus {
  playing: boolean;
  variant: TrailerVariant;
  /** Director clock (s) the focus was evaluated at. */
  t: number;
  /** Baked shot index (firefly rig: changes at the portal cut); legacy keys (classic): index counting hard cuts. */
  shot: number;
  /** World point of the strongest active FocusTarget at t, or null (no target, classic, rig off, gaze layer off). */
  subject: MutableV3 | null;
  /** That target's weight 0..1: peak weight x fade envelope x sweep-rate gate (no backward guard). */
  weight: number;
  subjectId: string | null;
  /** Authored look point at t: rig waypoint `look` (linear in t between the waypoints that have one), or the legacy
   * key look spline (classic / rig off). Null when the shot's waypoints have no look points. */
  look: MutableV3 | null;
  /** Backing storage for `subject` / `look` (reused, never reallocated). */
  readonly subjectBuf: MutableV3;
  readonly lookBuf: MutableV3;
}

export function createTrailerFocus(): TrailerFocus {
  return {
    playing: false,
    variant: 'classic',
    t: 0,
    shot: 0,
    subject: null,
    weight: 0,
    subjectId: null,
    look: null,
    subjectBuf: [0, 0, 0],
    lookBuf: [0, 0, 0],
  };
}

const Q_ROLL = new Quaternion();
const Q_CAM = new Quaternion();
const AXIS_Z = { x: 0, y: 0, z: 1 };

interface Keyframe {
  t: number;
  pos: V3;
  look: V3;
  /** Optional vertical FOV override in degrees (trailer camera pass, wave 5). */
  fov?: number;
  /** Starts a new shot: a hard cut at `t` (the previous shot ends with a key at the same `t`). */
  cut?: boolean;
  /** Optional 0..1 S-curve blend on an isolated 2-key cut segment (trailer camera pass, wave 5). */
  ease?: number;
}

interface TrailerTimeline {
  readonly dawnPeak: number;
  readonly dawnHold: number;
  readonly dawnEnd: number;
  readonly portalT: number;
  readonly bonkT: number;
  readonly chestT: number;
  readonly endCardT: number;
  readonly titleT: number;
  readonly endT: number;
  readonly meadowKeys: Keyframe[];
  readonly dungeonKeys: Keyframe[];
  readonly fireflyMotion: boolean;
  /** True when this variant runs on the baked layered camera rig (src/director/camera/**). */
  readonly useRig: boolean;
}

/**
 * Opening ink/wipe/dawn constants (trailer camera pass, wave 5): Ligne Claire ink holds crisp to WIPE_START with
 * WIPE_INIT = -0.11 (no left-edge sliver), wipes cleanly to colour over WIPE_START..WIPE_END, and transitions into
 * Painted Sunlit while the scoped dawn grade fades out over DAWN_HOLD..DAWN_END.
 */
const OPEN_FOV = 52.5;
const OPEN_FADE_IN_S = 0.165;
const DAWN_PEAK = 0.85;
const DAWN_HOLD = 1.45;
const DAWN_END = 3.4;
/** cam-10 default firefly flight (`'b'` = V2b; `?cam10=0` selects legacy track, `?cam10=0|a|b` overrides). */
const CAM10_DEFAULT: '0' | 'a' | 'b' = 'b';

/** cam-10 camera bus: the window list in free play (shared, never mutated). */
const NO_WINDOWS: readonly CameraBusWindow[] = [];

const smooth01 = (x: number): number => {
  const c = clamp(x, 0, 1);
  return c * c * (3 - 2 * c);
};

const windowWeight = (t: number, start: number, end: number, ramp: number): number => {
  if (t <= start || t >= end) return 0;
  const r = Math.max(1e-3, ramp);
  return Math.min(smooth01((t - start) / r), smooth01((end - t) / r));
};

/**
 * Overshoot-safe time-aware Hermite tangent (trailer camera pass, wave 5): keeps C1 velocity across smooth curves
 * while clamping reversals and steep span changes so fast-to-slow arrivals never overshoot.
 */
function hermiteTangent(
  vPrev: number | null,
  vCurr: number,
  vNext: number | null,
): [number, number] {
  let m1 = vCurr;
  if (vPrev !== null) {
    if (vPrev * vCurr <= 0) {
      m1 = 0;
    } else {
      const avg = 0.5 * (vPrev + vCurr);
      const cap = 2.0 * Math.min(Math.abs(vPrev), Math.abs(vCurr));
      m1 = Math.sign(avg) * Math.min(Math.abs(avg), cap);
    }
  }
  let m2 = vCurr;
  if (vNext !== null) {
    if (vCurr * vNext <= 0) {
      m2 = 0;
    } else {
      const avg = 0.5 * (vCurr + vNext);
      const cap = 2.0 * Math.min(Math.abs(vCurr), Math.abs(vNext));
      m2 = Math.sign(avg) * Math.min(Math.abs(avg), cap);
    }
  }
  return [m1, m2];
}

function evalHermite1D(
  p0: number | null,
  p1: number,
  p2: number,
  p3: number | null,
  t0: number | null,
  t1: number,
  t2: number,
  t3: number | null,
  u: number,
): number {
  const span = Math.max(1e-3, t2 - t1);
  const vCurr = (p2 - p1) / span;
  const vPrev = p0 !== null && t0 !== null ? (p1 - p0) / Math.max(1e-3, t1 - t0) : null;
  const vNext = p3 !== null && t3 !== null ? (p3 - p2) / Math.max(1e-3, t3 - t2) : null;
  const [m1, m2] = hermiteTangent(vPrev, vCurr, vNext);
  const u2 = u * u;
  const u3 = u2 * u;
  const h00 = 2 * u3 - 3 * u2 + 1;
  const h10 = u3 - 2 * u2 + u;
  const h01 = -2 * u3 + 3 * u2;
  const h11 = u3 - u2;
  return h00 * p1 + h10 * span * m1 + h01 * p2 + h11 * span * m2;
}

/**
 * Deterministic 35-second wonder-first Trailer Director (P) + F1-F6 shot bookmarks.
 */
export class TrailerDirector {
  private readonly engine: DemoEngine;
  private readonly inkFilter: InkFilterEffect;
  private readonly dungeon: DungeonHandles;
  private readonly player: PlayerController;
  private readonly finale: ChestFinaleSequence;
  private readonly skeletons: SkeletonEntity[];
  private showcaseSnail: SnailEntity | null = null;
  /** Meadow snails the trailer glides past: reset at start(), wider notice while the trailer plays (creatures, wave 3). */
  private glideSnails: SnailEntity[] = [];

  /** Friendly end title (title-card, docs/creative/title-card.md); every frame is a function of t - 32.8. */
  private readonly titleCard: TitleCard;

  private playing = false;
  private clock = 0;
  private portalCrossed = false;
  private bonkDone = false;
  private chestStarted = false;
  private endCardShown = false;
  private titleShown = false;

  private defaultVariant: TrailerVariant;
  private activeVariant: TrailerVariant;
  private readonly timelines: Record<TrailerVariant, TrailerTimeline>;

  /** Baked camera rig state (used by firefly; classic stays bit-for-bit on its r3 Hermite spline). */
  private readonly rigSpecs: Partial<Record<TrailerVariant, TrackSpec>>;
  private readonly bakedCache = new Map<string, BakedTrack>();
  private rigLayers: CameraRigLayers = { ...RIG_PRESETS.full };
  /** A/B baseline (`?rig=off`): rig variants play their accepted Hermite keys (old code path, no bake). */
  private rigOff = false;
  /** cam-10 (wave 10) firefly flight switch from `?cam10=`: '0' today, 'a' V2, 'b' V2b; no param = CAM10_DEFAULT. */
  private readonly cam10: '0' | 'a' | 'b';
  /** The firefly spec spliced in after 15.0 s (null when `?cam10=0`). */
  private readonly cam10Spec: TrackSpec | null;
  /** The firefly timeline for the cam-10 flight (moved portal / BONK / chest beats; null when `?cam10=0`). */
  private readonly fireflyCam10Timeline: TrailerTimeline | null;
  private activeBakedTrack: BakedTrack | null = null;
  private readonly rigPose: CameraPose = createCameraPose();
  /** Scratch for getFocus (never the render pose). */
  private readonly focusPose: CameraPose = createCameraPose();
  private readonly focusPoseB: CameraPose = createCameraPose();
  private readonly focusScratch: TrailerFocus = createTrailerFocus();
  private readonly focusPos = new Vector3();
  private readonly focusLook = new Vector3();
  /** Scratch for publishCamera (camera bus); never the render pose. */
  private readonly busPose: CameraPose = createCameraPose();
  private readonly busPoseA: CameraPose = createCameraPose();
  private readonly busPoseB: CameraPose = createCameraPose();
  private readonly busQuat: [number, number, number, number] = [0, 0, 0, 1];
  private readonly busPrev: [number, number, number] = [0, 0, 0];
  private busHasPrev = false;
  /** legacyShot() output: the current legacy shot's time bounds. */
  private legacyLo = 0;
  private legacyHi = 0;
  private busFreeT = 0;
  private busWindows: readonly CameraBusWindow[] = [];
  private busWindowsKey = '';
  private readonly busV0 = new Vector3();
  private readonly busV1 = new Vector3();
  private readonly busV2 = new Vector3();
  private prevShotIndex = -1;

  private refreshSunShadows(): void {
    for (const l of this.engine.view3d.lights) {
      if (l instanceof DirectionalLight) l.refreshShadows();
    }
  }

  constructor(
    engine: DemoEngine,
    inkFilter: InkFilterEffect,
    dungeon: DungeonHandles,
    _portal: PortalSystemHandles,
    player: PlayerController,
    finale: ChestFinaleSequence,
    skeletons: SkeletonEntity[],
  ) {
    this.engine = engine;
    this.inkFilter = inkFilter;
    this.dungeon = dungeon;
    this.player = player;
    this.finale = finale;
    this.skeletons = skeletons;

    const h = sampleMeadowHeight;
    const yPortal = h(PORTAL_POS.x, PORTAL_POS.z) + 1.85;
    const yLand = h(0.6, 30) + 1.55;

    // F2 bookmark eye and forward (PlayerController: fx = -sin yaw, fz = -cos yaw); the sweep ends on the bookmark.
    const f2: V3 = [-22, h(-22, -4) + 2.8, -4];
    const f2Yaw = 0.85;
    const f2Pitch = -0.18;
    const f2Fwd: V3 = [-Math.sin(f2Yaw) * Math.cos(f2Pitch), Math.sin(f2Pitch), -Math.cos(f2Yaw) * Math.cos(f2Pitch)];
    const f2Look: V3 = [f2[0] + f2Fwd[0] * 30, f2[1] + f2Fwd[1] * 30, f2[2] + f2Fwd[2] * 30];

    // Meadow shots (trailer camera pass, wave 5, r3): two-phase opening establishing drift holds the waterfall
    // fully inside 65-75% frame width through t >= 1.85 s with the overlook pier bottom-left, then sweeps over the
    // south wheat rim cleanly down the spawn-tree gateway (-5, 36)/(8, 36) onto the F1 path and snails.
    const classicMeadowKeys: Keyframe[] = [
      { t: 0.0, pos: [68.0, 25.5, 95.0], look: [38.0, 0.2, 24.0], fov: OPEN_FOV },
      { t: 1.85, pos: [58.0, 23.0, 87.0], look: [35.0, 0.5, 24.0], fov: 54.0 },
      { t: 3.2, pos: [16.0, 11.5, 62.0], look: [8.0, 2.0, 18.0], fov: 57.0 },
      { t: 4.15, pos: [1.8, h(1.8, 41.5) + 2.7, 41.5], look: [1.5, h(1.5, 16) + 0.8, 16.0], fov: 60.5 },
      { t: 5.0, pos: [0.6, yLand, 30.0], look: [1.5, h(1.5, 14) + 0.6, 14.0], fov: 62.0 },
      { t: 6.2, pos: [1.2, h(1.2, 23.8) + 1.65, 23.8], look: [2.4, h(2.4, 15) + 0.55, 15.0], fov: 60.0 },
      { t: 7.4, pos: [-0.2, h(-0.2, 18.2) + 1.5, 18.2], look: [1.8, h(1.8, 12) + 0.55, 12.0], fov: 60.0 },
      // F2 cliff & tor sweep (clears the (-21, -2) tree and south-right branch along the cliff edge)
      { t: 7.4, cut: true, pos: [-24.4, h(-24.4, 4.0) + 3.4, 4.0], look: [-35.5, -0.8, -24.0], fov: 62.0 },
      { t: 8.7, pos: [-23.2, h(-23.2, -0.2) + 3.1, -0.2], look: [-38.0, -1.5, -26.0], fov: 61.0 },
      { t: 10.0, pos: f2, look: f2Look, fov: 60.0 },
      // Sword ruin south parallax arc (ruin slides right as windmill & portal open left)
      { t: 10.0, cut: true, ease: 0.45, pos: [11.8, h(11.8, 11.2) + 1.75, 11.2], look: [7.4, h(9.5, 4) + 1.9, -1.0], fov: 58.0 },
      { t: 12.6, pos: [6.8, h(6.8, 9.6) + 1.75, 9.6], look: [8.0, h(9.5, 4) + 1.9, -2.0], fov: 60.0 },
      // Windmill + live portal approach, straightening onto x = 0 for the 17.5 s crossing
      { t: 12.6, cut: true, pos: [-3.5, h(-3.5, -5.0) + 2.3, -5.0], look: [-1.5, yPortal + 1.6, -26.0], fov: 58.0 },
      { t: 15.0, pos: [-1.0, h(-1.0, -15.0) + 1.9, -15.0], look: [-0.3, yPortal + 0.4, -27.5], fov: 60.0 },
      { t: 17.5, pos: [0, yPortal, -23.4], look: [0, yPortal, -32.0], fov: 62.0 },
    ];

    const dx = DUNGEON_ORIGIN.x;
    const dy = DUNGEON_ORIGIN.y;
    const dz = DUNGEON_ORIGIN.z;
    // Dungeon shots (trailer camera pass, wave 5, r3): lifted look down the stair gallery (18.9..20.0 s) so nave
    // lancets, torches and crystals read early; clean parapet exit past x 14.8; tight BONK! at 23.4 s; high-left
    // post-BONK exit (t ~ 24.75) clearing tumbling bones/helmet before the sanctum arch and chest hero frame.
    const classicDungeonKeys: Keyframe[] = [
      { t: 17.5, pos: [dx, dy + 1.8, dz - 0.5], look: [dx, dy + 1.75, dz - 10.0], fov: 62 },
      { t: 18.6, pos: [dx + 0.3, dy + 1.7, dz - 6.2], look: [dx + 3.0, dy + 1.5, dz - 9.2], fov: 62 },
      { t: 19.35, pos: [dx + 3.2, dy + 1.55, dz - 8.5], look: [dx + 18.0, dy + 0.65, dz - 12.5], fov: 62 },
      { t: 20.0, pos: [dx + 9.2, dy - 0.15, dz - 8.5], look: [dx + 18.0, dy - 0.5, dz - 18.5], fov: 63 },
      { t: 20.65, pos: [dx + 14.8, dy - 1.3, dz - 8.5], look: [dx + 16.0, dy - 1.75, dz - 22.0], fov: 64 },
      { t: 21.35, pos: [dx + 15.8, dy - 1.45, dz - 11.4], look: [dx + 16.0, dy - 2.35, dz - 28.0], fov: 65 },
      { t: 22.25, pos: [dx + 16.0, dy - 2.1, dz - 15.6], look: [dx + 15.4, dy - 2.7, dz - 24.5], fov: 60 },
      // Tight BONK beat (BONK_T = 23.4): gentle drift across 23.15..23.85 keeps skeleton + "BONK!" in frame
      { t: 23.15, pos: [dx + 15.85, dy - 2.65, dz - 18.2], look: [dx + 14.95, dy - 2.75, dz - 23.5], fov: 55 },
      { t: 23.85, pos: [dx + 15.8, dy - 2.6, dz - 19.2], look: [dx + 15.05, dy - 2.65, dz - 25.0], fov: 56 },
      // Lift and arc slightly left past BONK so tumbling bones/helmet and skeleton 1 clear the lower-right lens edge
      { t: 24.75, pos: [dx + 15.0, dy - 1.85, dz - 28.0], look: [dx + 16.0, dy - 2.2, dz - 44.0], fov: 60 },
      { t: 25.85, pos: [dx + 16.0, dy - 1.95, dz - 40.5], look: [dx + 16.0, dy - 2.35, dz - 53.5], fov: 62 },
      { t: 26.85, pos: [dx + 16.0, dy - 1.6, dz - 48.0], look: [dx + 16.0, dy - 2.4, dz - 53.5], fov: 62 },
      { t: 35.0, pos: [dx + 16.0, dy - 1.2, dz - 47.4], look: [dx + 16.0, dy - 1.8, dz - 53.5], fov: 62 },
    ];

    // Firefly Stroll (alternative unbroken one-take flight, trailer camera pass): drifts from the overlook rim
    // along the eastern stream & spring snails, lingers at camp & castle-view cliff, soars above the grove to
    // the sword ruin, threads the portal into the crystal nave, hovers past BONK, and settles on the relic.
    const fireflyMeadowKeys: Keyframe[] = [
      { t: 0.0, pos: [65.0, 22.0, 89.0], look: [34.0, 2.5, 28.0], fov: 53.0 },
      { t: 2.8, pos: [59.0, 17.0, 76.0], look: [26.0, 4.0, 24.0], fov: 56.0 },
      { t: 4.8, pos: [60.0, 8.5, 34.0], look: [14.0, h(14, 24) + 1.8, 22.0], fov: 60.0 },
      { t: 6.4, pos: [43.0, h(43, 35.5) + 3.2, 35.5], look: [12.0, h(12, 22) + 1.2, 21.0], fov: 61.0 },
      { t: 8.0, pos: [23.0, h(23, 27.5) + 2.5, 27.5], look: [9.0, h(9, 24.0) + 1.1, 24.0], fov: 60.0 },
      { t: 9.1, pos: [14.5, h(14.5, 23.5) + 2.1, 23.5], look: [2.0, h(2, 20.5) + 0.9, 20.5], fov: 59.0 },
      { t: 10.2, pos: [5.5, h(5.5, 22.0) + 2.0, 22.0], look: [-3.8, h(-3.8, 20.0) + 0.8, 19.5], fov: 58.0 },
      { t: 11.4, pos: [0.8, h(0.8, 20.4) + 1.6, 20.4], look: [-6.5, h(-6.5, 14.5) + 1.1, 14.2], fov: 57.0 },
      { t: 13.0, pos: [-7.5, h(-7.5, 13.5) + 2.4, 13.5], look: [-18.0, h(-18, 4) + 1.8, 3.0], fov: 61.0 },
      { t: 14.3, pos: [-17.2, h(-17.2, 7.2) + 2.8, 7.2], look: [-28.0, 1.5, -14.0], fov: 62.0 },
      { t: 15.6, pos: [-25.5, h(-25.5, 2.5) + 3.8, 2.5], look: [-34.0, 0.2, -20.0], fov: 62.0 },
      { t: 16.8, pos: [-25.8, h(-25.8, -3.5) + 4.8, -3.5], look: [-18.0, 6.2, -26.0], fov: 61.0 },
      { t: 18.1, pos: [-22.5, 14.8, -8.5], look: [-3.0, 4.8, -12.0], fov: 61.0 },
      { t: 19.3, pos: [-10.5, 13.8, 0.2], look: [9.5, h(9.5, 4) + 1.6, 4.0], fov: 60.0 },
      { t: 20.4, pos: [1.8, h(1.8, 6.0) + 2.6, 6.0], look: [9.5, h(9.5, 4) + 1.7, 3.8], fov: 58.0 },
      { t: 21.3, pos: [11.4, h(11.4, 9.8) + 1.9, 9.8], look: [7.5, h(9.5, 4) + 2.1, -6.0], fov: 57.0 },
      { t: 22.1, pos: [6.6, h(6.6, 8.6) + 1.9, 8.6], look: [-0.5, yPortal + 0.9, -25.0], fov: 59.0 },
      { t: 22.9, pos: [-2.0, h(-2.0, -9.5) + 2.2, -9.5], look: [-0.2, yPortal + 0.4, -27.0], fov: 61.0 },
      { t: 23.25, pos: [-0.8, yPortal + 0.35, -17.8], look: [0, yPortal + 0.1, -28.0], fov: 63.0 },
      { t: 23.5, pos: [0, yPortal, -23.4], look: [0, yPortal, -32.0], fov: 62.0 },
    ];

    const fireflyDungeonKeys: Keyframe[] = [
      { t: 23.5, pos: [dx, dy + 1.8, dz - 0.5], look: [dx, dy + 1.75, dz - 10.0], fov: 62.0 },
      { t: 24.7, pos: [dx + 0.2, dy + 1.75, dz - 6.0], look: [dx + 3.0, dy + 1.6, dz - 9.0], fov: 62.0 },
      { t: 25.55, pos: [dx + 3.2, dy + 1.55, dz - 8.5], look: [dx + 18.0, dy + 0.8, dz - 12.0], fov: 63.0 },
      { t: 26.35, pos: [dx + 9.2, dy - 0.1, dz - 8.5], look: [dx + 18.0, dy - 0.35, dz - 19.0], fov: 64.0 },
      { t: 27.15, pos: [dx + 15.0, dy - 1.2, dz - 8.5], look: [dx + 16.0, dy - 1.5, dz - 23.0], fov: 65.0 },
      { t: 28.05, pos: [dx + 16.2, dy - 1.45, dz - 11.4], look: [dx + 15.8, dy - 2.1, dz - 28.0], fov: 65.0 },
      { t: 29.2, pos: [dx + 17.2, dy - 1.6, dz - 15.5], look: [dx + 15.0, dy - 2.6, dz - 24.0], fov: 61.0 },
      { t: 30.5, pos: [dx + 15.9, dy - 2.6, dz - 18.2], look: [dx + 15.0, dy - 2.75, dz - 23.5], fov: 55.5 },
      { t: 31.25, pos: [dx + 15.8, dy - 2.55, dz - 19.3], look: [dx + 15.05, dy - 2.65, dz - 25.0], fov: 56.5 },
      { t: 32.15, pos: [dx + 14.9, dy - 1.75, dz - 28.5], look: [dx + 16.0, dy - 2.15, dz - 44.0], fov: 60.5 },
      { t: 33.25, pos: [dx + 16.0, dy - 1.9, dz - 40.5], look: [dx + 16.0, dy - 2.35, dz - 53.5], fov: 62.0 },
      { t: 34.1, pos: [dx + 16.0, dy - 1.6, dz - 48.0], look: [dx + 16.0, dy - 2.4, dz - 53.5], fov: 62.0 },
      { t: 42.2, pos: [dx + 16.0, dy - 1.2, dz - 47.4], look: [dx + 16.0, dy - 1.8, dz - 53.5], fov: 62.0 },
    ];

    this.timelines = {
      classic: {
        dawnPeak: DAWN_PEAK,
        dawnHold: DAWN_HOLD,
        dawnEnd: DAWN_END,
        portalT: 17.5,
        bonkT: BONK_T,
        chestT: 26.8,
        endCardT: 32.5,
        titleT: 32.8,
        endT: 35.5,
        meadowKeys: classicMeadowKeys,
        dungeonKeys: classicDungeonKeys,
        fireflyMotion: false,
        useRig: false,
      },
      firefly: {
        dawnPeak: DAWN_PEAK,
        dawnHold: 1.65,
        dawnEnd: 4.5,
        portalT: 23.5,
        bonkT: 30.8,
        chestT: 34.0,
        endCardT: 39.7,
        titleT: 40.0,
        endT: 42.7,
        meadowKeys: fireflyMeadowKeys,
        dungeonKeys: fireflyDungeonKeys,
        fireflyMotion: true,
        useRig: true,
      },
    };

    const worldMetrics = {
      sampleMeadowHeight,
      portalPos: PORTAL_POS,
      dungeonOrigin: DUNGEON_ORIGIN,
      bonkStage: BONK_STAGE,
    };
    this.rigSpecs = {
      firefly: buildFireflyTrackSpec(worldMetrics),
    };

    // cam-10 (wave 10): the firefly flight after 15.0 s. `?cam10=0` = today's flight and timeline; `?cam10=a` = V2
    // (unmodified rig); `b` (or `1`) = V2b (opt-in firefly behaviours); no param = CAM10_DEFAULT. 0..15.0 s is spliced bit-for-bit from today.
    const cam10Param = typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('cam10') : null;
    this.cam10 =
      cam10Param === '0' ? '0' : cam10Param === 'a' ? 'a' : cam10Param === 'b' || cam10Param === '1' ? 'b' : CAM10_DEFAULT;
    if (this.cam10 !== '0') {
      const v2tl = this.cam10 === 'a' ? FIREFLY_V2_TIMELINE : FIREFLY_V2B_TIMELINE;
      this.cam10Spec = this.cam10 === 'a' ? buildFireflyV2TrackSpec(worldMetrics) : buildFireflyV2bTrackSpec(worldMetrics);
      // only the camera-driven beats move; the wipe, dawn, end card (39.7), title (40.0) and stop (42.7) stay
      this.fireflyCam10Timeline = { ...this.timelines.firefly, portalT: v2tl.portalT, bonkT: v2tl.bonkT, chestT: v2tl.chestT };
    } else {
      this.cam10Spec = null;
      this.fireflyCam10Timeline = null;
    }

    const params = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
    const queryVariant: TrailerVariant = params?.get('trailer') === 'classic' ? 'classic' : 'firefly';
    const rigParam = params?.get('rig');
    if (rigParam) {
      if (rigParam === 'off') {
        this.rigOff = true;
      } else if (rigParam in RIG_PRESETS) {
        this.rigLayers = { ...RIG_PRESETS[rigParam as RigPresetName] };
      } else {
        const parts = new Set(rigParam.split(',').map((s) => s.trim().toLowerCase()));
        this.rigLayers = {
          path: parts.has('path'),
          pacing: parts.has('pacing'),
          gaze: parts.has('gaze'),
          feel: parts.has('feel'),
        };
      }
    }
    this.defaultVariant = queryVariant;
    this.activeVariant = queryVariant;

    // Hotkey O toggles the alternative Firefly Stroll without disturbing main.ts's P binding.
    if (typeof window !== 'undefined') {
      window.addEventListener('keydown', (e) => {
        if (e.repeat || e.ctrlKey || e.metaKey || e.altKey || e.code !== 'KeyO') return;
        const el = e.target as HTMLElement | null;
        if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)) {
          return;
        }
        e.preventDefault();
        this.toggle('firefly');
      });
      const director = this;
      (globalThis as Record<string, unknown>).__sunlitTrailer = {
        get variant(): TrailerVariant {
          return director.activeVariant;
        },
        setVariant: (v: TrailerVariant) => {
          this.defaultVariant = v;
          if (!this.playing) this.activeVariant = v;
        },
        start: (v?: TrailerVariant) => this.start(v),
        stop: () => this.stop(),
        toggleFirefly: () => this.toggle('firefly'),
        get rigLayers(): CameraRigLayers {
          return {
            ...director.rigLayers,
            feelDetail: director.rigLayers.feelDetail ? { ...director.rigLayers.feelDetail } : undefined,
          };
        },
        /** True while rig variants play their accepted keys (`?rig=off` / `rigPreset('off')`). */
        get rigOff(): boolean {
          return director.rigOff;
        },
        /** cam-10 firefly flight from `?cam10=`: '0' today, 'a' V2, 'b' V2b; no param = CAM10_DEFAULT. */
        get cam10(): '0' | 'a' | 'b' {
          return director.cam10;
        },
        setRigLayers: (partial: Partial<CameraRigLayers>) => {
          this.rigLayers = {
            ...this.rigLayers,
            ...partial,
            feelDetail: partial.feelDetail
              ? { ...this.rigLayers.feelDetail, ...partial.feelDetail }
              : this.rigLayers.feelDetail,
          };
          this.rigOff = false;
          this.refreshActiveTrack();
        },
        rigPreset: (name: RigPresetName | 'off') => {
          if (name === 'off') {
            this.rigOff = true;
          } else {
            const preset = RIG_PRESETS[name];
            if (!preset) return;
            this.rigLayers = { ...preset };
            this.rigOff = false;
          }
          this.refreshActiveTrack();
        },
        trackStats: (v: TrailerVariant = 'firefly'): TrackDiagnostics | null => {
          const baked = this.getOrBakeTrack(v);
          return baked ? baked.diagnostics : null;
        },
        samplePose: (t: number, v: TrailerVariant = 'firefly'): CameraPose | null => {
          const baked = this.getOrBakeTrack(v);
          if (!baked) return null;
          return baked.sample(t, createCameraPose());
        },
        /** cam-10 focus hook for dof-10 captures: a plain copy of getFocus at t (default: the director clock). */
        focus: (t?: number) => {
          const f = director.getFocus(createTrailerFocus(), t);
          return {
            playing: f.playing,
            variant: f.variant,
            t: f.t,
            shot: f.shot,
            subject: f.subject ? [f.subject[0], f.subject[1], f.subject[2]] : null,
            weight: f.weight,
            subjectId: f.subjectId,
            look: f.look ? [f.look[0], f.look[1], f.look[2]] : null,
          };
        },
      };
    }

    this.titleCard = new TitleCard(this.engine.hudLayer, engine.app.renderer.resolution);
    this.layout(engine.app.screen.width, engine.app.screen.height);
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  layout(width: number, height: number): void {
    // Gilded die-cut sticker title on look-dev's warm end card: top band, scales with H / 1080, clear of the relic.
    this.titleCard.layout(width, height);
  }

  toggle(variant?: TrailerVariant): void {
    if (this.playing) {
      const next = variant ?? this.defaultVariant;
      if (variant !== undefined && next !== this.activeVariant) {
        this.stop();
        this.start(next);
      } else {
        this.stop();
      }
    } else {
      this.start(variant);
    }
  }

  start(variant?: TrailerVariant): void {
    boostTier2Compile();
    this.activeVariant = variant ?? this.defaultVariant;
    const tl = this.timelineFor(this.activeVariant);
    this.playing = true;
    this.clock = 0;
    this.portalCrossed = false;
    this.bonkDone = false;
    this.chestStarted = false;
    this.endCardShown = false;
    this.titleShown = false;
    this.titleCard.reset();
    this.finale.reset();
    this.inkFilter.setEndCard(0, { instant: true });
    this.activeBakedTrack = tl.useRig && !this.rigOff ? this.getOrBakeTrack(this.activeVariant) : null;
    if (this.activeBakedTrack) {
      this.activeBakedTrack.sample(0, this.rigPose);
      this.engine.setFovOverride(this.rigPose.fov);
    } else {
      this.engine.setFovOverride(tl.meadowKeys[0]?.fov ?? OPEN_FOV);
    }
    // Every beat repeatable: creatures back to their seeded start, the bonk skeleton on its mark.
    for (const snail of this.glideSnails) {
      snail.reset();
      snail.setGlideWatch(true);
    }
    for (const sk of this.skeletons) sk.reset();
    this.skeletons[0]?.stageAt(BONK_STAGE.x, BONK_STAGE.z, BONK_STAGE.yaw);
    setLookTime(0); // look clock = trailer clock, so every play shows the same clouds and sky (trailer camera pass, wave 5)
    if (document.pointerLockElement) document.exitPointerLock();

    // Reset to meadow & start in Painted Sunlit with a quick fade-in from black + dawn grade.
    this.engine.setZone('meadow');
    this.engine.setCameraMode('trailer');
    this.inkFilter.setPreset(1, true);
    this.inkFilter.setWipe(1.25, 0, 0.5, 0.5, true);
    this.inkFilter.setBlackFade(1);
    this.inkFilter.setOpeningGrade(tl.dawnPeak);
    document.body.classList.add('hud-hidden');
    this.prevShotIndex = 0;
    this.refreshSunShadows();
    this.engine.taa.reset();
  }

  stop(): void {
    const wasPlaying = this.playing;
    this.playing = false;
    this.activeBakedTrack = null;
    this.activeVariant = this.defaultVariant;
    if (wasPlaying) {
      // Sync player yaw/pitch from the camera so stopping mid-trailer does not snap to yaw 0.
      const q = this.engine.view3d.camera.quaternion;
      const fwd = quatForward([q.x, q.y, q.z, q.w]);
      this.player.yaw = Math.atan2(-fwd[0], -fwd[2]);
      this.player.pitch = clamp(Math.asin(clamp(fwd[1], -0.98, 0.98)), -1.35, 1.35);
    }
    this.engine.setFovOverride(null);
    this.titleCard.reset();
    this.inkFilter.setInkMixOverride(null);
    this.inkFilter.setBlackFade(0);
    this.inkFilter.setOpeningGrade(0);
    this.inkFilter.setEndCard(0, { instant: true });
    this.finale.setRelicEndCard(0, { instant: true });
    for (const snail of this.glideSnails) snail.setGlideWatch(false);
    for (const sk of this.skeletons) sk.reset();
    this.inkFilter.setPreset(1, true);
    this.inkFilter.setWipe(1.2, 0, 0.5, 0.5, true);
    this.engine.setCameraMode('fps');
    document.body.classList.remove('hud-hidden');
    this.engine.taa.reset();
  }

  /** The meadow snails the trailer glides past (main.ts). */
  setGlideSnails(snails: SnailEntity[]): void {
    this.glideSnails = snails;
  }

  /** The snail the F3 bookmark frames (optional; without it F3 uses the old fixed pose). */
  setShowcaseSnail(snail: SnailEntity): void {
    this.showcaseSnail = snail;
  }

  jumpToBookmark(slot: 1 | 2 | 3 | 4 | 5 | 6 | 7): void {
    boostTier2Compile();
    if (this.playing) this.stop();
    this.finale.reset();
    // dng-8 (wave 8 rune wall, `?slice=1` only; null otherwise): every bookmark starts with the wall closed
    this.dungeon.runeWall?.reset();
    // Release any staged skeleton; only F5 stages one again below.
    for (const sk of this.skeletons) sk.reset();

    if (slot <= 4) {
      this.engine.setZone('meadow');
      if (slot === 1) {
        const y = sampleMeadowHeight(0, 34) + 1.7;
        this.player.teleportTo(0, y, 34, 0, -0.04);
      } else if (slot === 2) {
        const y = sampleMeadowHeight(-22, -4) + 2.8;
        this.player.teleportTo(-22, y, -4, 0.85, -0.18);
      } else if (slot === 3) {
        if (this.showcaseSnail) {
          // F3: a front three-quarter view of the flower snail. Reset it to the patrol angle the frame (and the cottage
          // snail site) was chosen for; without it live F3 showed any patrol phase.
          this.showcaseSnail.reset(1.7527);
          const p = this.showcaseSnail.showcasePose();
          this.player.teleportTo(p.x, p.y, p.z, p.yaw, p.pitch);
        } else {
          const y = sampleMeadowHeight(5, 16) + 1.7;
          this.player.teleportTo(5, y, 16, 0.4, -0.15);
        }
      } else {
        // 1.6 m left and 1 m back from the old (0, -18) eye, aimed at the portal: the whole arch crown fits, and clear
        // sky separates the windmill tower (WINDMILL_SITE) from the left pier (lead, 2026-12-03; tested in shots/lead-f4test/b).
        const y = sampleMeadowHeight(0, -18) + 1.8;
        this.player.teleportTo(-1.6, y, -17, -0.225, 0.03);
      }
      this.refreshSunShadows();
    } else {
      this.engine.setZone('dungeon');
      if (slot === 5) {
        this.player.teleportTo(DUNGEON_ORIGIN.x + 16, DUNGEON_ORIGIN.y - 2.4, DUNGEON_ORIGIN.z - 14, 0, -0.06);
        // The foreground skeleton waits in the left third, turned 3/4 to the camera, so the magic circle and the
        // sanctum door stay clear (creative round 2, Do next 7). A swipe still bonks it; reset() returns it to patrol.
        this.skeletons[0]?.stageAt(F5_STAGE.x, F5_STAGE.z, F5_STAGE.yaw);
        this.dungeon.triggerRunePulse(new Vector3(DUNGEON_ORIGIN.x + 16, DUNGEON_ORIGIN.y - 4.5, DUNGEON_ORIGIN.z - 16), 0);
      } else if (slot === 6) {
        this.player.teleportTo(DUNGEON_ORIGIN.x + 16, DUNGEON_ORIGIN.y - 2.0, DUNGEON_ORIGIN.z - 48, 0, -0.08);
      } else {
        // dng-8 / Wave 16 Vault of the Solar Wyrm showcase (F7 / `?secret=1`): wide Sanctum->Vault composition
        this.player.teleportTo(DUNGEON_ORIGIN.x + 12.2, DUNGEON_ORIGIN.y - 2.5, DUNGEON_ORIGIN.z - 50.0, -0.30, 0.09);
        this.dungeon.runeWall?.reset();
        this.dungeon.runeWall?.trigger({ showcase: true });
      }
    }
    this.engine.taa.reset();
  }

  update(dt: number): void {
    if (!this.playing) return;
    this.clock += dt;
    const t = this.clock;
    const tl = this.timelineFor(this.activeVariant);

    // Opening fade-in from black (165 ms), driven deterministically from t.
    const fadeBlack = t < OPEN_FADE_IN_S ? 1 - smooth01(t / OPEN_FADE_IN_S) : 0;
    this.inkFilter.setBlackFade(fadeBlack);

    // Scoped dawn opening grade (look-dev 5): warm peach-gold / lavender through the opening, off by dawnEnd.
    const dawnK = t <= tl.dawnHold ? tl.dawnPeak : tl.dawnPeak * (1 - smooth01((t - tl.dawnHold) / (tl.dawnEnd - tl.dawnHold)));
    this.inkFilter.setOpeningGrade(dawnK);

    // Cross live portal into Dungeon Vestibule.
    if (t >= tl.portalT && !this.portalCrossed) {
      this.portalCrossed = true;
      this.engine.setZone('dungeon');
      this.engine.audio.emit('portal_cross', { direction: 'enter' });
      // look-dev's whoosh: a 0.4 s cyan edge ripple that peaks on this frame (hides the cut) and a 62 -> 65 -> 62 FOV kick.
      triggerPortalWhoosh({ direction: 'enter' });
      this.dungeon.triggerRunePulse(new Vector3(DUNGEON_ORIGIN.x, DUNGEON_ORIGIN.y, DUNGEON_ORIGIN.z - 2), 0);
    }

    // Skeleton bonk cameo in the Crystal Nave: the staged skeleton scatters away from the lens (creatures' hook).
    if (t >= tl.bonkT && !this.bonkDone) {
      this.bonkDone = true;
      this.skeletons[0]?.bonkFromCamera();
    }

    // Trigger Big Fat Treasure Chest Finale.
    if (t >= tl.chestT && !this.chestStarted) {
      this.chestStarted = true;
      this.finale.start();
    }

    // Closing ink card: ease the warm grade in 0.3 s before the title so the scene is warm when letters pop.
    if (t >= tl.endCardT && !this.endCardShown) {
      this.endCardShown = true;
      this.inkFilter.setInkMixOverride(0.95);
      // Warm end card (look-dev): warm grade + selective colour on warm hues; the relic glows into colour (creatures).
      this.inkFilter.setEndCard(1);
      this.finale.setRelicEndCard(1);
    }
    if (t >= tl.titleT && !this.titleShown) {
      this.titleShown = true;
      this.titleCard.show();
    }
    if (this.titleShown) this.titleCard.update(t - tl.titleT);

    // Evaluate the camera: baked layered rig (firefly) or classic r3 Hermite spline (bit-for-bit preserved).
    const cam = this.engine.view3d.camera;
    if (this.activeBakedTrack) {
      this.activeBakedTrack.sample(t, this.rigPose);
      if (this.rigPose.shotIndex !== this.prevShotIndex) {
        this.prevShotIndex = this.rigPose.shotIndex;
        this.refreshSunShadows();
        this.engine.taa.reset();
      }
      this.engine.setFovOverride(this.rigPose.fov);
      cam.position.set(this.rigPose.pos[0], this.rigPose.pos[1], this.rigPose.pos[2]);
      Q_CAM.set(this.rigPose.quat[0], this.rigPose.quat[1], this.rigPose.quat[2], this.rigPose.quat[3]);
      cam.quaternion = Q_CAM;
      this.player.position.set(this.rigPose.pos[0], this.rigPose.pos[1], this.rigPose.pos[2]);
    } else {
      const camPos = new Vector3();
      const lookPos = new Vector3();
      const inMeadow = t < tl.portalT;
      const keys = inMeadow ? tl.meadowKeys : tl.dungeonKeys;
      const fov = this.sampleSpline(keys, t, camPos, lookPos);
      const shot = this.legacyShot(tl, t);
      if (shot !== this.prevShotIndex) {
        this.prevShotIndex = shot;
        this.refreshSunShadows();
        this.engine.taa.reset();
      }

      let bankRad = 0;
      if (tl.fireflyMotion) {
        const floatW = inMeadow
          ? windowWeight(t, 0.5, 22.9, 1.1)
          : 0.45 * (windowWeight(t, 24.0, 30.2, 0.7) + windowWeight(t, 31.5, 33.8, 0.6));
        if (floatW > 0) {
          camPos.x += floatW * 0.14 * Math.sin(t * 0.95 + 0.4);
          camPos.y += floatW * (0.22 * Math.sin(t * 1.45) + 0.08 * Math.sin(t * 2.65 + 0.9));
          camPos.z += floatW * 0.14 * Math.cos(t * 0.85 + 1.1);
          lookPos.x += floatW * 0.15 * Math.sin(t * 0.72);
          lookPos.y += floatW * 0.18 * Math.sin(t * 1.1 + 0.5);
        }
        const bankW = inMeadow
          ? windowWeight(t, 1.4, 22.7, 0.9)
          : windowWeight(t, 24.8, 30.1, 0.7) + windowWeight(t, 31.6, 33.4, 0.5);
        if (bankW > 0) {
          bankRad = bankW * this.sampleBankAngle(keys, t, inMeadow ? 0 : tl.portalT, inMeadow ? tl.portalT : tl.endT);
        }
      }

      this.engine.setFovOverride(fov);
      cam.position.copyFrom(camPos);
      cam.lookAt(lookPos);
      if (bankRad !== 0) {
        Q_ROLL.setFromAxisAngle(AXIS_Z, bankRad);
        cam.quaternion.multiply(Q_ROLL, Q_CAM);
        cam.quaternion = Q_CAM;
      }
      // Keep player position synced for grass-parting & zone atmosphere
      this.player.position.copyFrom(camPos);
    }

    if (t >= tl.endT) {
      this.stop();
    }
  }

  /**
   * cam-10 read-only focus hook (dof-10): the strongest active FocusTarget and the authored look point at `t`
   * (default: the director clock). Reads the same specs and baked track the camera plays; changes nothing.
   */
  getFocus(out: TrailerFocus = this.focusScratch, t?: number): TrailerFocus {
    const tt = t ?? this.clock;
    const variant = this.activeVariant;
    const tl = this.timelineFor(variant);
    out.playing = this.playing;
    out.variant = variant;
    out.t = tt;
    out.subject = null;
    out.weight = 0;
    out.subjectId = null;
    out.look = null;

    const track = tl.useRig && !this.rigOff ? this.getOrBakeTrack(variant) : null;
    if (!track) {
      // Legacy keys (classic, or firefly with the rig off): no FocusTargets; the key look spline is the focus cue.
      const inMeadow = tt < tl.portalT;
      out.shot = this.legacyShot(tl, tt);
      const keys = inMeadow ? tl.meadowKeys : tl.dungeonKeys;
      this.sampleSpline(keys, tt, this.focusPos, this.focusLook);
      out.lookBuf[0] = this.focusLook.x;
      out.lookBuf[1] = this.focusLook.y;
      out.lookBuf[2] = this.focusLook.z;
      out.look = out.lookBuf;
      return out;
    }

    const pose = track.sample(tt, this.focusPose);
    out.shot = pose.shotIndex;
    // The spliced firefly track plays today's spec before the join, the cam-10 spec after it.
    const spec =
      variant === 'firefly' && this.cam10Spec && tt >= CAM10_SPLICE.joinT ? this.cam10Spec : this.rigSpecs[variant];
    const shot = spec?.shots[pose.shotIndex];
    if (!shot) return out;

    // Authored look point: linear in t between the waypoints that carry one.
    const wps = shot.waypoints;
    let prev = -1;
    let next = -1;
    for (let i = 0; i < wps.length; i++) {
      if (!wps[i].look) continue;
      if (wps[i].t <= tt) prev = i;
      else {
        next = i;
        break;
      }
    }
    if (prev >= 0 || next >= 0) {
      const a = wps[prev >= 0 ? prev : next].look!;
      const b = wps[next >= 0 ? next : prev].look!;
      const ta = wps[prev >= 0 ? prev : next].t;
      const tb = wps[next >= 0 ? next : prev].t;
      const u = tb > ta ? clamp((tt - ta) / (tb - ta), 0, 1) : 0;
      out.lookBuf[0] = lerp(a[0], b[0], u);
      out.lookBuf[1] = lerp(a[1], b[1], u);
      out.lookBuf[2] = lerp(a[2], b[2], u);
      out.look = out.lookBuf;
    }

    // Strongest FocusTarget (gaze layer only): peak weight x C2 envelope x the gaze layer's sweep-rate gate.
    const targets = shot.focusTargets;
    if (!track.layers.gaze || !targets || targets.length === 0) return out;
    const dtS = 1 / 60;
    let poseB = track.sample(tt + dtS, this.focusPoseB);
    let sign = 1;
    if (poseB.shotIndex !== pose.shotIndex) {
      poseB = track.sample(tt - dtS, this.focusPoseB);
      sign = -1;
    }
    const vx = (sign * (poseB.pos[0] - pose.pos[0])) / dtS;
    const vy = (sign * (poseB.pos[1] - pose.pos[1])) / dtS;
    const vz = (sign * (poseB.pos[2] - pose.pos[2])) / dtS;
    const gazeDefaults = shot.zone === 'meadow' ? DEFAULT_MEADOW_GAZE_PARAMS : DEFAULT_DUNGEON_GAZE_PARAMS;
    const rateDefault = shot.gaze?.targetRateDeg ?? gazeDefaults.targetRateDeg;
    for (let k = 0; k < targets.length; k++) {
      const ft = targets[k];
      const env = asymmetricWindow(tt, ft.tIn, ft.tOut, ft.fadeIn, ft.fadeOut);
      if (env <= 1e-5) continue;
      const pt = typeof ft.point === 'function' ? ft.point(tt) : ft.point;
      const dx = pt[0] - pose.pos[0];
      const dy = pt[1] - pose.pos[1];
      const dz = pt[2] - pose.pos[2];
      const dist = Math.hypot(dx, dy, dz);
      if (dist < 0.15) continue;
      const vAlong = (vx * dx + vy * dy + vz * dz) / dist;
      const vPerp = Math.sqrt(Math.max(0, vx * vx + vy * vy + vz * vz - vAlong * vAlong));
      const sweep = vPerp / dist;
      const budget = ((ft.maxRateDeg ?? rateDefault) * Math.PI) / 180;
      const rateGate = sweep > budget ? budget / sweep : 1;
      const w = clamp(ft.weight * env * rateGate, 0, 1);
      if (w > out.weight) {
        out.weight = w;
        out.subjectId = ft.id;
        out.subjectBuf[0] = pt[0];
        out.subjectBuf[1] = pt[1];
        out.subjectBuf[2] = pt[2];
        out.subject = out.subjectBuf;
      }
    }
    return out;
  }

  /**
   * cam-10 camera bus (`src/director/cameraBus.ts`, `window.__sunlitCam`): call once per fixed tick, right after the
   * trailer / player tick. Trailer: every field is a pure function of the clock (seek-safe). Free play: live camera,
   * smoothed velocity. Read-only for everyone else; it never moves the camera.
   */
  publishCamera(dt: number): void {
    const bus = CAMERA_BUS;
    bus.tick++;
    const cam = this.engine.view3d.camera;
    const q = cam.quaternion;
    this.busQuat[0] = q.x;
    this.busQuat[1] = q.y;
    this.busQuat[2] = q.z;
    this.busQuat[3] = q.w;
    quatForward(this.busQuat, bus.fwd);
    bus.pos[0] = cam.position.x;
    bus.pos[1] = cam.position.y;
    bus.pos[2] = cam.position.z;

    if (this.playing) {
      const t = this.clock;
      const variant = this.activeVariant;
      const tl = this.timelineFor(variant);
      const flight = variant === 'firefly' && !this.rigOff ? this.cam10 : null;
      bus.trailer = true;
      bus.variant = variant;
      bus.flight = flight;
      bus.t = t;
      bus.zone = t < tl.portalT ? 'meadow' : 'dungeon';
      const track = this.activeBakedTrack;
      const h = 1 / 30;
      let ax = 0;
      let ay = 0;
      let az = 0;
      let bx = 0;
      let by = 0;
      let bz = 0;
      let span = 0;
      if (track) {
        const p = track.sample(t, this.busPose);
        bus.shot = p.shotIndex;
        bus.fovDeg = p.fov;
        let a = track.sample(t - h, this.busPoseA);
        let ta = t - h;
        if (ta < track.tStart || a.shotIndex !== p.shotIndex) {
          a = track.sample(t, this.busPoseA);
          ta = t;
        }
        let b = track.sample(t + h, this.busPoseB);
        let tb = t + h;
        if (tb > track.tEnd || b.shotIndex !== p.shotIndex) {
          b = track.sample(t, this.busPoseB);
          tb = t;
        }
        ax = a.pos[0];
        ay = a.pos[1];
        az = a.pos[2];
        bx = b.pos[0];
        by = b.pos[1];
        bz = b.pos[2];
        span = tb - ta;
      } else {
        // Legacy keys (classic, rig off): central difference of the key spline (the small float wobble is left out).
        const inMeadow = t < tl.portalT;
        const keys = inMeadow ? tl.meadowKeys : tl.dungeonKeys;
        bus.shot = this.legacyShot(tl, t);
        const ta = Math.max(this.legacyLo + 1e-4, t - h);
        const tb = Math.min(this.legacyHi - 1e-4, t + h);
        bus.fovDeg = this.sampleSpline(keys, t, this.busV0, this.busV2);
        this.sampleSpline(keys, ta, this.busV0, this.busV2);
        ax = this.busV0.x;
        ay = this.busV0.y;
        az = this.busV0.z;
        this.sampleSpline(keys, tb, this.busV1, this.busV2);
        bx = this.busV1.x;
        by = this.busV1.y;
        bz = this.busV1.z;
        span = tb - ta;
      }
      if (span > 1e-6) {
        bus.vel[0] = (bx - ax) / span;
        bus.vel[1] = (by - ay) / span;
        bus.vel[2] = (bz - az) / span;
      } else {
        bus.vel[0] = 0;
        bus.vel[1] = 0;
        bus.vel[2] = 0;
      }
      setBeat(bus.beats.portal, tl.portalT, t);
      setBeat(bus.beats.bonk, tl.bonkT, t);
      setBeat(bus.beats.chest, tl.chestT, t);
      setBeat(bus.beats.burst, tl.chestT + BURST_AFTER_CHEST_S, t);
      setBeat(bus.beats.endCard, tl.endCardT, t);
      const key = `${variant}:${flight ?? '-'}:${tl.portalT}:${tl.bonkT}:${tl.chestT}`;
      if (key !== this.busWindowsKey) {
        this.busWindowsKey = key;
        this.busWindows = buildCameraWindows(variant, flight, tl);
      }
      bus.heroWindows = this.busWindows;
      bus.hero = 0;
      bus.heroId = null;
      bus.read = 0;
      bus.readId = null;
      for (let i = 0; i < this.busWindows.length; i++) {
        const win = this.busWindows[i];
        const w = windowWeightAt(win, t);
        if (win.kind === 'hero' && w > bus.hero) {
          bus.hero = w;
          bus.heroId = win.id;
        } else if (win.kind === 'read' && w > bus.read) {
          bus.read = w;
          bus.readId = win.id;
        }
      }
    } else {
      this.busFreeT += dt;
      bus.trailer = false;
      bus.variant = null;
      bus.flight = null;
      bus.t = this.busFreeT;
      bus.zone = this.engine.telemetry.zone;
      bus.shot = bus.zone === 'meadow' ? 0 : 1;
      bus.fovDeg = cam.fov;
      const dx = bus.pos[0] - this.busPrev[0];
      const dy = bus.pos[1] - this.busPrev[1];
      const dz = bus.pos[2] - this.busPrev[2];
      if (!this.busHasPrev || dt <= 0 || dx * dx + dy * dy + dz * dz > 25) {
        // First tick or a teleport (> 5 m in one tick): restart the smoothing.
        bus.vel[0] = 0;
        bus.vel[1] = 0;
        bus.vel[2] = 0;
      } else {
        const k = 1 - Math.exp(-dt / 0.1);
        bus.vel[0] += (dx / dt - bus.vel[0]) * k;
        bus.vel[1] += (dy / dt - bus.vel[1]) * k;
        bus.vel[2] += (dz / dt - bus.vel[2]) * k;
      }
      clearBeat(bus.beats.portal);
      clearBeat(bus.beats.bonk);
      clearBeat(bus.beats.chest);
      clearBeat(bus.beats.burst);
      clearBeat(bus.beats.endCard);
      bus.heroWindows = NO_WINDOWS;
      bus.hero = 0;
      bus.heroId = null;
      bus.read = 0;
      bus.readId = null;
    }
    bus.speed = Math.hypot(bus.vel[0], bus.vel[1], bus.vel[2]);
    this.busPrev[0] = bus.pos[0];
    this.busPrev[1] = bus.pos[1];
    this.busPrev[2] = bus.pos[2];
    this.busHasPrev = true;
  }

  /**
   * Legacy keys (classic, rig off): the shot that holds t. Hard cuts are `cut` keys; the meadow shots come first, the
   * dungeon shots after the portal. Returns the shot index; sets legacyLo / legacyHi to that shot's time bounds.
   */
  private legacyShot(tl: TrailerTimeline, t: number): number {
    const inMeadow = t < tl.portalT;
    const keys = inMeadow ? tl.meadowKeys : tl.dungeonKeys;
    let index = 0;
    if (!inMeadow) {
      index = 1;
      for (const k of tl.meadowKeys) if (k.cut) index++;
    }
    let lo = keys[0].t;
    let hi = keys[keys.length - 1].t;
    for (const k of keys) {
      if (!k.cut) continue;
      if (k.t <= t) {
        index++;
        if (k.t > lo) lo = k.t;
      } else if (k.t < hi) {
        hi = k.t;
      }
    }
    this.legacyLo = lo;
    this.legacyHi = hi;
    return index;
  }

  /** Mid-play rig switch: rebake for the new layers, or drop to the accepted keys when off. */
  private refreshActiveTrack(): void {
    if (!this.playing || !this.timelineFor(this.activeVariant).useRig) return;
    this.activeBakedTrack = this.rigOff ? null : this.getOrBakeTrack(this.activeVariant);
  }

  /** The timeline a variant plays: the cam-10 firefly timeline unless `?cam10=0` or the rig is off (legacy keys). */
  private timelineFor(variant: TrailerVariant): TrailerTimeline {
    if (variant === 'firefly' && this.fireflyCam10Timeline && !this.rigOff) return this.fireflyCam10Timeline;
    return this.timelines[variant];
  }

  private getOrBakeTrack(variant: TrailerVariant): BakedTrack | null {
    const spec = this.rigSpecs[variant];
    if (!spec) return null;
    // cam-10: firefly = today's bake for 0..15.0 s, a 0.5 s crossfade, then the V2 / V2b flight (splice.ts)
    const next = variant === 'firefly' ? this.cam10Spec : null;
    const key = `${variant}:${next ? `cam10${this.cam10}:` : ''}${rigLayersKey(this.rigLayers)}`;
    let baked = this.bakedCache.get(key);
    if (!baked) {
      baked = next ? bakeSplicedTrack(spec, next, this.rigLayers) : bakeCameraTrack(spec, this.rigLayers);
      this.bakedCache.set(key, baked);
    }
    return baked;
  }

  private sampleBankAngle(keys: Keyframe[], t: number, minT: number, maxT: number): number {
    const h = 0.25;
    const tA = Math.max(minT, t - h);
    const tB = Math.min(maxT, t + h);
    if (tB - tA < 0.05) return 0;
    const pA = new Vector3();
    const pMid = new Vector3();
    const pB = new Vector3();
    const tmp = new Vector3();
    this.sampleSpline(keys, tA, pA, tmp);
    this.sampleSpline(keys, t, pMid, tmp);
    this.sampleSpline(keys, tB, pB, tmp);
    const v1x = (pMid.x - pA.x) / Math.max(1e-3, t - tA);
    const v1z = (pMid.z - pA.z) / Math.max(1e-3, t - tA);
    const v2x = (pB.x - pMid.x) / Math.max(1e-3, tB - t);
    const v2z = (pB.z - pMid.z) / Math.max(1e-3, tB - t);
    const turn = Math.atan2(v1x * v2z - v1z * v2x, v1x * v2x + v1z * v2z);
    const speed = Math.hypot(0.5 * (v1x + v2x), 0.5 * (v1z + v2z));
    return clamp(-turn * 0.42 * clamp(speed / 7.0, 0, 1), -0.105, 0.105);
  }

  private sampleSpline(keys: Keyframe[], t: number, outPos: Vector3, outLook: Vector3): number {
    if (t <= keys[0].t) {
      outPos.set(...keys[0].pos);
      outLook.set(...keys[0].look);
      return keys[0].fov ?? 62;
    }
    const last = keys.length - 1;
    if (t >= keys[last].t) {
      outPos.set(...keys[last].pos);
      outLook.set(...keys[last].look);
      return keys[last].fov ?? 62;
    }

    let i1 = 0;
    for (let i = 0; i < last; i++) {
      if (t >= keys[i].t && t <= keys[i + 1].t) {
        i1 = i;
        break;
      }
    }
    const i2 = i1 + 1;
    const span = Math.max(0.001, keys[i2].t - keys[i1].t);
    const rawU = clamp((t - keys[i1].t) / span, 0, 1);
    const k1 = keys[i1];
    const k2 = keys[i2];
    const k0 = !k1.cut && i1 > 0 ? keys[i1 - 1] : null;
    const k3 = i2 < last && !keys[i2 + 1].cut ? keys[i2 + 1] : null;
    const u = !k0 && !k3 && k1.ease ? lerp(rawU, smooth01(rawU), k1.ease) : rawU;

    const evalV3 = (pick: (k: Keyframe) => V3): V3 =>
      [0, 1, 2].map((i) =>
        evalHermite1D(
          k0 ? pick(k0)[i] : null,
          pick(k1)[i],
          pick(k2)[i],
          k3 ? pick(k3)[i] : null,
          k0 ? k0.t : null,
          k1.t,
          k2.t,
          k3 ? k3.t : null,
          u,
        ),
      ) as V3;

    const p = evalV3((k) => k.pos);
    const l = evalV3((k) => k.look);
    outPos.set(p[0], p[1], p[2]);
    outLook.set(l[0], l[1], l[2]);

    return evalHermite1D(
      k0 ? (k0.fov ?? 62) : null,
      k1.fov ?? 62,
      k2.fov ?? 62,
      k3 ? (k3.fov ?? 62) : null,
      k0 ? k0.t : null,
      k1.t,
      k2.t,
      k3 ? k3.t : null,
      u,
    );
  }
}
