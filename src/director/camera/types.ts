/**
 * Public types for the baked, layered trailer camera rig (camera rig plan, wave 5).
 * Pure data & math contracts — zero renderer, DOM, or @pixi/3d runtime dependencies so
 * both TrailerDirector (browser/Vite) and tools/trailer/check_path.mjs (Node) share one source.
 */

/** 3D point or vector tuple [x, y, z] in world metres (right-handed, +Y up, camera looks down local -Z). */
export type V3 = readonly [number, number, number];
/** Mutable 3D vector tuple used for zero-allocation out-params. */
export type MutableV3 = [number, number, number];
/** Unit quaternion [x, y, z, w] matching @pixi/3d's Quaternion layout. */
export type Q4 = readonly [number, number, number, number];
/** Mutable unit quaternion tuple [x, y, z, w]. */
export type MutableQ4 = [number, number, number, number];

/** Output of sampling a baked track at trailer time t (reused per frame: zero allocations). */
export interface CameraPose {
  pos: MutableV3;
  quat: MutableQ4;
  fov: number;
  /** Signed local-Z bank angle in radians (informational; already composed into quat). */
  bankRad: number;
  /** Instantaneous path speed in m/s (informational, for diagnostics). */
  speed: number;
  /** Index of the active shot at time t. */
  shotIndex: number;
}

/** Fine-grained A/B switches inside Layer 4 (Feel); all default to true when layers.feel is true. */
export interface FeelDetailFlags {
  /** Zero-phase bidirectional position micro-smoothing for C2 curvature continuity. */
  posSmooth?: boolean;
  /** Analytical critically damped quaternion spring in so(3). */
  orientSpring?: boolean;
  /** Soft-knee angular velocity and acceleration limiter. */
  angularClamp?: boolean;
  /** Anticipatory lateral-acceleration aerodynamic banking spring. */
  bank?: boolean;
  /** Speed-coupled FOV breathing spring. */
  speedFov?: boolean;
  /** Seeded 3-octave quintic fBm position + micro-gaze hover drift. */
  drift?: boolean;
  /** Additive living-creature behaviors (hover-inspect, curious-glance, hesitate, startle, breath). */
  behaviors?: boolean;
}

/** Switchable A/B layer configuration. Classic r3 stays outside the rig until explicitly migrated. */
export interface CameraRigLayers {
  /** Layer 1: true = 3D centripetal Catmull-Rom; false = legacy per-axis overshoot-safe Hermite. */
  path: boolean;
  /** Layer 2: true = arc-length P(s) + curvature speed gate + dwell zones; false = raw keyframe time. */
  pacing: boolean;
  /** Layer 3: true = look-ahead flight direction + weighted S^2 FocusTarget mixer; false = time-locked look spline. */
  gaze: boolean;
  /** Layer 4: true = springs, bank, angular clamp, speed FOV, seeded fBm drift; false = raw pass-through. */
  feel: boolean;
  /** Optional sub-switches inside Layer 4. */
  feelDetail?: FeelDetailFlags;
}

export type RigPresetName = 'full' | 'option1' | 'legacy' | 'pathOnly' | 'noFeel';

/** World geometry callbacks injected by TrailerDirector or check_path.mjs (keeps rig pure & decoupled). */
export interface WorldMetrics {
  sampleMeadowHeight: (x: number, z: number) => number;
  portalPos: { readonly x: number; readonly z: number };
  dungeonOrigin: { readonly x: number; readonly y: number; readonly z: number };
  bonkStage: { readonly x: number; readonly z: number; readonly yaw: number };
}

/** A spatial waypoint along one continuous shot. */
export interface Waypoint {
  /** Authored timestamp (s). Exact arrival time when `pin: true` (or first/last key of a shot). */
  t: number;
  pos: V3;
  /**
   * Reference look target (world point). Used directly when Layer 3 (`gaze`) is OFF or inside a
   * `gaze` BeatLock; optional when `gaze` is ON (falls back to flight direction if omitted).
   */
  look?: V3;
  /** Authored base vertical FOV in degrees (default 60). */
  fov?: number;
  /**
   * Locks arrival at this waypoint's exact arc length to exact timestamp `t` under Layer 2 pacing.
   * First and last waypoints of every shot are implicitly pinned.
   */
  pin?: boolean;
  /**
   * Local curve tension in [0, 1] (default 0 = standard centripetal Catmull-Rom; 1 = straight linear corner).
   * Useful for straight portal thresholds or steady hero settles.
   */
  tension?: number;
  /** Optional debug label (e.g. 'portal-entry', 'bonk-hover', 'canopy-crest'). */
  label?: string;
}

/** A soft speed-reduction zone anchored to a timestamp or waypoint index along a shot. */
export interface DwellZone {
  /** Center time (s) along the shot (mapped to its arc length s_center before pacing solves). */
  atT: number;
  /** Half-width in metres of arc length over which the C2 bump eases in and out. */
  radiusM: number;
  /** Local speed multiplier at the center, e.g. 0.55 = 45% slower hover/linger. */
  slowFactor: number;
  label?: string;
}

/** Weighted landmark or subject glance mixed with flight-direction gaze on the unit sphere S^2. */
export interface FocusTarget {
  id: string;
  /** Static world point or deterministic function of trailer time t (e.g. patrolling snail). */
  point: V3 | ((t: number) => V3);
  /** Peak weight in [0, 1]. 1.0 = full focus lock; 0.65 = 65% glance blended with flight heading. */
  weight: number;
  /** Start of hold plateau (s). */
  tIn: number;
  /** End of hold plateau (s). */
  tOut: number;
  /** C2 ease-in ramp duration before tIn (s); shorter feels like curious discovery. */
  fadeIn: number;
  /** C2 linger-out duration after tOut (s); longer lets the eye linger as the body drifts away. */
  fadeOut: number;
  /**
   * Optional framing bias in degrees (positive yawDeg shifts aim LEFT, placing subject right-of-center;
   * positive pitchDeg tilts aim UP). Keeps BONK/ruin/waterfall off-center cleanly.
   */
  framingBias?: {
    yawDeg?: number;
    pitchDeg?: number;
  };
  /** If true, keeps full weight even when the target passes > 110 deg behind flight velocity. Default false. */
  allowBackward?: boolean;
  /**
   * Max sweep rate (deg/s) this target may add to the gaze: weight is scaled by budget / (v_perp / d), so a subject
   * passed at close range fades out instead of whipping the view. Default GazeParams.targetRateDeg.
   */
  maxRateDeg?: number;
}

/** Which feel/rig channels a BeatLock overrides to exact authored values. */
export interface BeatLockChannels {
  pos?: boolean;
  gaze?: boolean;
  bank?: boolean;
  fov?: boolean;
  drift?: boolean;
}

/**
 * Guarantees exact framing at fixed trailer beats (opening, portal, BONK, chest finale).
 * Inside [tStart, tEnd], locked channels are 100% pinned to the exact unsmoothed authored pose;
 * outside, they blend smoothly via C2 quintic smootherstep over rampIn / rampOut.
 */
export interface BeatLock {
  id: string;
  tStart: number;
  tEnd: number;
  rampIn: number;
  rampOut: number;
  /** Defaults to all channels locked (true). */
  channels?: BeatLockChannels;
  /** Optional automated acceptance verification asserted by tools/trailer/check_path.mjs. */
  verifyAt?: {
    t: number;
    pos?: V3;
    look?: V3;
    fov?: number;
    maxBankDeg?: number;
  };
}

/** Tuning parameters for Layer 2 (Pacing). */
export interface PacingParams {
  /** Curvature reference kappa_ref (1/m) where speed drops to ~0.707x. Default 0.14 (R ~ 7 m). */
  curvatureRef: number;
  /** Minimum curvature speed multiplier floor so tight turns never stall. Default 0.42. */
  minCurvatureScale: number;
  /** Gaussian smoothing sigma (m of arc length) applied to kappa(s) so braking anticipates turns. Default 1.6. */
  curvatureSmoothM: number;
  /** Half-width (m of arc length) for C2 smoothing of slowness multiplier across beat pins. Default 3.0. */
  pinBlendM: number;
}

/** Tuning parameters for Layer 3 (Gaze). */
export interface GazeParams {
  /** Velocity-scaled flight look-ahead time (s). Default 0.45. */
  leadTimeS: number;
  /** Minimum flight look-ahead distance (m) so slow hovers never degenerate. Default 4.0. */
  minLeadDistM: number;
  /** Maximum flight look-ahead distance (m) on fast swoops. Default 15.0. */
  maxLeadDistM: number;
  /** Subtle downward horizon bias (degrees) applied to base flight heading. Default -4.5 meadow / -1.5 dungeon. */
  horizonPitchDeg: number;
  /** Zero-phase smoothing time (s) of the flight heading (removes look-ahead jitter, keeps lead). */
  flightSmoothS: number;
  /** Soft cap (deg) on flight-heading pitch up: climbs keep the horizon low instead of filling the frame with sky. */
  maxFlightPitchUpDeg: number;
  /** Soft cap (deg, positive) on flight-heading pitch down: dives do not stare at the ground. */
  maxFlightPitchDownDeg: number;
  /** Default per-target sweep budget (deg/s), see FocusTarget.maxRateDeg. */
  targetRateDeg: number;
  /** Look-down limit: the view ray must meet flat ground no closer than this (m); 0 = off. Meadow only. */
  groundLookMinM: number;
  /** Light zero-phase smoothing time (s) of the final gaze direction. */
  finalSmoothS: number;
}

/** Tuning parameters for Layer 4 (Feel). */
export interface FeelParams {
  /** Zero-phase position smoothing half-window (s). Small (~0.12 s) rounds C1 Catmull-Rom knots to C2 without corner cutting. */
  posSmoothTauS: number;
  /** Critically damped so(3) orientation spring angular frequency omega (rad/s). Default 8.5. */
  orientOmega: number;
  /** Soft-knee max yaw angular rate (rad/s). Default 1.15 (~66 deg/s). */
  maxYawRate: number;
  /** Soft-knee max pitch angular rate (rad/s). Default 0.78 (~45 deg/s). */
  maxPitchRate: number;
  /** Max angular acceleration (rad/s^2). Default 4.2. */
  maxAngAccel: number;
  /** Bank anticipation lead (s). Default 0.12. */
  bankLeadS: number;
  /** Lateral acceleration (m/s^2) producing ~76% of maxBankRad via tanh. Default 8.5. */
  bankLatAccelRef: number;
  /** Max aerodynamic bank roll (rad). Default 0.105 (~6.0 deg). */
  maxBankRad: number;
  /** Critically damped bank roll spring omega (rad/s). Default 6.0. */
  bankOmega: number;
  /** Reference cruise speed (m/s) where speed-coupled FOV delta is 0. Default 8.5. */
  fovCruiseSpeed: number;
  /** FOV breathing sensitivity (deg per 100% above/below cruise speed). Default 2.6. */
  fovSpeedGain: number;
  /** Clamp [minDeltaDeg, maxDeltaDeg] for speed-coupled FOV. Default [-1.5, 2.8]. */
  fovDeltaMin: number;
  fovDeltaMax: number;
  /** Hard safety bounds [minFov, maxFov] on final output FOV (deg). Default [50, 66]. */
  fovFloor: number;
  fovCeiling: number;
  /** Critically damped FOV spring omega (rad/s). Default 4.5. */
  fovOmega: number;
  /** Seeded 3-octave quintic fBm drift amplitudes (pos in m, rot in deg) and base frequency (Hz). */
  driftSeed: number;
  driftFreqHz: number;
  driftPosAmp: V3;
  driftRotDeg: readonly [number, number, number]; // [yawDeg, pitchDeg, rollDeg]
  /** Multiplier for drift inside this shot (e.g. 1.0 meadow, 0.42 dungeon). */
  driftScale: number;
}


/** Buoyant figure-8 hover weave with curious head-tilt and micro-FOV lean-in. */
export interface HoverInspectBehavior {
  readonly kind: 'hover-inspect';
  readonly id: string;
  readonly tStart: number;
  readonly tEnd: number;
  readonly fadeIn: number;
  readonly fadeOut: number;
  /** Lateral weave amplitude along camera +right (m). */
  readonly rightAmpM?: number;
  /** Vertical buoyant lift amplitude along world +Y (m). */
  readonly upAmpM?: number;
  /** Subtle lean-in/out amplitude along camera +forward (m). */
  readonly fwdAmpM?: number;
  /** Number of Lissajous hover cycles across [tStart, tEnd]. Default 1.0. */
  readonly cycles?: number;
  /** Starting phase in radians. Default 0. */
  readonly phaseRad?: number;
  /** Curious head-tilt roll in degrees (+ = left wing down). */
  readonly tiltDeg?: number;
  /** Subtle FOV lean-in/breath delta in degrees (negative = tighter focus). */
  readonly fovDeltaDeg?: number;
}

/** Biological attention glance toward a world subject with underdamped arrival overshoot and head-tilt. */
export interface CuriousGlanceBehavior {
  readonly kind: 'curious-glance';
  readonly id: string;
  /** Static world point or deterministic function of trailer time t. */
  readonly target: V3 | ((t: number) => V3);
  readonly tStart: number;
  readonly tEnd: number;
  readonly fadeIn: number;
  readonly fadeOut: number;
  /** Gaze deflection strength in [0, 0.7] toward target. */
  readonly strength: number;
  /** Underdamped arrival overshoot fraction (e.g. 0.18 = 18% peak overshoot that settles onto hold). Default 0.16. */
  readonly overshoot?: number;
  /** Soft-knee ceiling on deflection angle in degrees. Default 14. */
  readonly maxAngleDeg?: number;
  /** Paired curious head-tilt roll in degrees. */
  readonly headTiltDeg?: number;
  /** Optional micro-FOV curiosity delta in degrees. */
  readonly fovDeltaDeg?: number;
}

/** Asymmetric check-and-commit hover hesitation (e.g. pausing before crossing a portal). */
export interface HesitateBehavior {
  readonly kind: 'hesitate';
  readonly id: string;
  readonly tStart: number;
  readonly duration: number;
  /** Normalized peak time in (0.15, 0.85). Default 0.45. */
  readonly peakFrac?: number;
  /** Pullback along camera -forward (m, positive pulls back). */
  readonly backM?: number;
  /** Buoyant upward lift along world +Y (m). */
  readonly upM?: number;
  /** Subtle lateral drift along camera +right (m). */
  readonly rightM?: number;
  /** Peering head-tilt roll in degrees. */
  readonly tiltDeg?: number;
  /** Subtle peering pitch delta in degrees. */
  readonly pitchDeg?: number;
  /** Micro-FOV tighten/widen in degrees. */
  readonly fovDeltaDeg?: number;
}

/** C2-onset damped-spring recoil or buoyant shockwave (e.g. BONK startle or golden burst). */
export interface StartleBehavior {
  readonly kind: 'startle';
  readonly id: string;
  readonly tStart: number;
  readonly duration: number;
  /** Normalized attack peak fraction in (0.12, 0.5). Default 0.24. */
  readonly peakFrac?: number;
  /** Optional secondary damped settle ripple amplitude in [0, 0.22]. Default 0.10. */
  readonly ringAmp?: number;
  /** Recoil distance along camera -forward (m, positive pushes back). */
  readonly backM?: number;
  /** Buoyant lift along world +Y (m). */
  readonly upM?: number;
  /** Lateral dodge along camera +right (m). */
  readonly rightM?: number;
  /** Flinch yaw in degrees (+ = left). */
  readonly yawDeg?: number;
  /** Flinch pitch in degrees (+ = up). */
  readonly pitchDeg?: number;
  /** Flinch roll in degrees (+ = left wing down). */
  readonly rollDeg?: number;
  /** Brief FOV gasp/bloom in degrees. */
  readonly fovDeltaDeg?: number;
}

/** Additive C2-continuous creature behavior evaluated inside Layer 4 (off unless authored). */
export type CameraBehavior =
  | HoverInspectBehavior
  | CuriousGlanceBehavior
  | HesitateBehavior
  | StartleBehavior;

/** Speed-coupled non-periodic firefly buoyancy & hover breathing cadence (off unless authored). */
export interface FireflyBreathParams {
  /** Smoothly enables breathing after this timestamp (s) so splice crossfades remain untouched. */
  readonly activeAfterT?: number;
  /** C2 ramp-in duration after activeAfterT (s). Default 0.6. */
  readonly rampInS?: number;
  /** Vertical buoyancy amplitude at slow hover (m). */
  readonly upAmpM: number;
  /** Lateral hover sway amplitude at slow hover (m). */
  readonly sideAmpM: number;
  /** Subtle longitudinal drift amplitude at slow hover (m). Default 0. */
  readonly fwdAmpM?: number;
  /** Subtle breathing FOV amplitude (deg). Default 0. */
  readonly fovAmpDeg?: number;
  /** Asymmetric upward wingbeat lift shaping in [0, 0.4]. Default 0.22. */
  readonly liftBias?: number;
  /** Base breathing frequency (Hz); overtones use golden-ratio multiples so cadence never repeats. Default 0.37. */
  readonly baseFreqHz?: number;
  /** Speed (m/s) at which hover buoyancy settles down to cruiseScale. Default 11.0. */
  readonly cruiseSpeed?: number;
  /** Amplitude multiplier at cruise speed. Default 0.28. */
  readonly cruiseScale?: number;
  /** Deterministic phase seed. Default 71. */
  readonly seed?: number;
}
/** One continuous shot (no internal cuts; cuts split a TrackSpec into consecutive ShotSpecs). */
export interface ShotSpec {
  id: string;
  zone: 'meadow' | 'dungeon';
  /** Waypoints sorted strictly increasing in t. First and last timestamps define [tStart, tEnd]. */
  waypoints: readonly Waypoint[];
  dwells?: readonly DwellZone[];
  focusTargets?: readonly FocusTarget[];
  beatLocks?: readonly BeatLock[];
  pacing?: Partial<PacingParams>;
  gaze?: Partial<GazeParams>;
  feel?: Partial<FeelParams>;
  /** Optional additive creature behaviors (hover-inspect, curious-glance, hesitate, startle). */
  behaviors?: readonly CameraBehavior[];
  /** Optional speed-coupled non-periodic firefly hover buoyancy cadence. */
  fireflyBreath?: FireflyBreathParams;
  /** Optional per-sample terrain floor clearance guard (m) applied after drift. */
  minGroundClearanceM?: number;
}

/** Complete multi-shot camera track specification (e.g. Firefly Stroll or future Classic). */
export interface TrackSpec {
  id: string;
  /** Fixed bake frequency in Hz (default 60, matching DemoEngine.fixedDt). */
  sampleRate?: number;
  shots: readonly ShotSpec[];
  /** Optional ground height sampler for post-drift clearance clamping in meadow shots. */
  sampleGroundY?: (x: number, z: number) => number;
}

/** Packed 60 Hz arrays for a single continuous shot (SOA layout for cache efficiency). */
export interface BakedShot {
  readonly id: string;
  readonly zone: 'meadow' | 'dungeon';
  readonly tStart: number;
  readonly tEnd: number;
  readonly sampleRate: number;
  readonly count: number;
  /** Packed [x, y, z] per sample (length = count * 3). */
  readonly pos: Float32Array;
  /** Packed [x, y, z, w] unit quaternion per sample (length = count * 4, hemisphere-continuous). */
  readonly quat: Float32Array;
  /** Vertical FOV in degrees per sample (length = count). */
  readonly fov: Float32Array;
  /** Local-Z bank angle in radians per sample (length = count). */
  readonly bank: Float32Array;
  /** Instantaneous path speed in m/s per sample (length = count). */
  readonly speed: Float32Array;
}

/** Summary diagnostics computed during baking (exposed via __sunlitTrailer.trackStats() & check_path.mjs). */
export interface TrackDiagnostics {
  readonly trackId: string;
  readonly sampleRate: number;
  readonly totalSamples: number;
  readonly memoryBytes: number;
  readonly bakeMs: number;
  readonly minSpeed: number;
  readonly maxSpeed: number;
  readonly maxAngularRateDegS: number;
  readonly maxAngularRateAtT: number;
  readonly maxAngularAccelRadS2: number;
  readonly maxBankDeg: number;
  readonly minFov: number;
  readonly maxFov: number;
  readonly beatChecks: readonly BeatCheckResult[];
}

export interface BeatCheckResult {
  readonly id: string;
  readonly t: number;
  readonly posErrorM: number;
  readonly lookErrorDeg: number;
  readonly fovErrorDeg: number;
  readonly bankDeg: number;
  readonly pass: boolean;
}

/** Baked multi-shot track with O(1) allocation-free sampling at any trailer time t. */
export interface BakedTrack {
  readonly id: string;
  readonly tStart: number;
  readonly tEnd: number;
  readonly layers: CameraRigLayers;
  readonly shots: readonly BakedShot[];
  readonly diagnostics: TrackDiagnostics;
  /** Sample camera pose at trailer time t (pure function of t; never interpolates across shot cuts). */
  sample(t: number, out: CameraPose): CameraPose;
}
