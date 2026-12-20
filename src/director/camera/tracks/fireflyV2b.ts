/**
 * Firefly Stroll V2b (42.7 s) TrackSpec using Deliverable B's additive creature behaviors:
 *  - speed-coupled non-periodic firefly buoyancy cadence (fireflyBreath)
 *  - figure-8 hover-inspect weaving with curious head-tilt & micro-FOV lean-in
 *  - world-target curious glances with underdamped arrival overshoot & settle
 *  - asymmetric portal-threshold check-and-commit hesitation breath
 *  - C2-onset damped-spring physical startle recoil at BONK and buoyant shockwave at chest burst
 *
 * 0.0..15.0 s stays bit-equal via splice.ts; every behavior gates smoothly ON after 15.55 s so
 * the 15.0..15.5 s crossfade remains invisible (< 0.05 m / < 0.35 deg).
 */
import type {
  BeatLock,
  CameraBehavior,
  DwellZone,
  FireflyBreathParams,
  FocusTarget,
  TrackSpec,
  V3,
  Waypoint,
  WorldMetrics,
} from '../types.ts';

/** Event times TrailerDirector fires for this flight (s). endCardT, titleT and endT are fixed. */
export const FIREFLY_V2B_TIMELINE = {
  portalT: 26.4,
  bonkT: 31.95,
  chestT: 34.55,
  endCardT: 39.7,
  titleT: 40.0,
  endT: 42.7,
} as const;

/** Deterministic cottage snail patrol (mirrors SnailEntity.ts: SNAIL_SITES[2], r = 0.8, 0.22 rad/s). */
const COTTAGE_SNAIL = { x: 4.45, z: 23.16, r: 0.8 } as const;

function hash01(x: number, z: number, seed: number): number {
  const v = Math.sin(x * 12.9898 + z * 78.233 + seed * 37.719) * 43758.5453;
  return v - Math.floor(v);
}

function makePatrolSnailTarget(
  cx: number,
  cz: number,
  r: number,
  yOffset: number,
  sampleY: (x: number, z: number) => number,
): (t: number) => V3 {
  const startAngle = hash01(cx, cz, 5) * Math.PI * 2;
  return (t: number): V3 => {
    const a = startAngle + 0.22 * t;
    const x = cx + Math.cos(a) * r;
    const z = cz + Math.sin(a) * r;
    return [x, sampleY(x, z) + yOffset, z];
  };
}

/** Deterministic Skeleton 1 patrol (mirrors main.ts / SkeletonEntity.ts: r = 2.2, 0.65 rad/s). */
function makeDungeonSkeleton1Target(dx: number, dy: number, dz: number): (t: number) => V3 {
  const cx = dx + 12.5;
  const cz = dz - 33.0;
  const startAngle = hash01(cx, cz, 1) * Math.PI * 2;
  return (t: number): V3 => {
    const a = startAngle + 0.65 * t;
    return [cx + Math.cos(a) * 2.2, dy - 3.25, cz + Math.sin(a) * 2.2];
  };
}

/** Time-keyed aim point: cubic Hermite in time, Catmull-Rom tangents, zero end tangents, held outside the keys. */
function makeAimTrack(keys: ReadonlyArray<{ t: number; p: V3 }>): (t: number) => V3 {
  const n = keys.length;
  const tans: V3[] = keys.map((_k, i): V3 => {
    const a = keys[i - 1];
    const b = keys[i + 1];
    if (!a || !b) return [0, 0, 0];
    const dt = b.t - a.t;
    return [(b.p[0] - a.p[0]) / dt, (b.p[1] - a.p[1]) / dt, (b.p[2] - a.p[2]) / dt];
  });
  return (t: number): V3 => {
    const first = keys[0]!;
    const last = keys[n - 1]!;
    if (t <= first.t) return first.p;
    if (t >= last.t) return last.p;
    let i = 0;
    while (keys[i + 1]!.t < t) i++;
    const k0 = keys[i]!;
    const k1 = keys[i + 1]!;
    const m0 = tans[i]!;
    const m1 = tans[i + 1]!;
    const dt = k1.t - k0.t;
    const u = (t - k0.t) / dt;
    const u2 = u * u;
    const u3 = u2 * u;
    const h00 = 2 * u3 - 3 * u2 + 1;
    const h10 = (u3 - 2 * u2 + u) * dt;
    const h01 = -2 * u3 + 3 * u2;
    const h11 = (u3 - u2) * dt;
    return [
      h00 * k0.p[0] + h10 * m0[0] + h01 * k1.p[0] + h11 * m1[0],
      h00 * k0.p[1] + h10 * m0[1] + h01 * k1.p[1] + h11 * m1[1],
      h00 * k0.p[2] + h10 * m0[2] + h01 * k1.p[2] + h11 * m1[2],
    ];
  };
}

/** Builds the Firefly V2b TrackSpec (Deliverable B, using additive rig creature behaviors). */
export function buildFireflyV2bTrackSpec(world: WorldMetrics): TrackSpec {
  const h = world.sampleMeadowHeight;
  const pxPortal = world.portalPos.x;
  const pzPortal = world.portalPos.z;
  const yPortal = h(pxPortal, pzPortal) + 1.85;
  const dx = world.dungeonOrigin.x;
  const dy = world.dungeonOrigin.y;
  const dz = world.dungeonOrigin.z;
  const tl = FIREFLY_V2B_TIMELINE;

  const cottageSnailAt = makePatrolSnailTarget(COTTAGE_SNAIL.x, COTTAGE_SNAIL.z, COTTAGE_SNAIL.r, 0.65, h);
  const skel1At = makeDungeonSkeleton1Target(dx, dy, dz);
  const swordBaseY = h(9.5, 4.0);
  const wmBaseY = h(-9.5, -33.0);
  const wmHubPos: V3 = [-9.5 + 3.5 * Math.sin(-0.25), wmBaseY + 10.55, -33.0 + 3.5 * Math.cos(-0.25)];
  const amberHeroPos: V3 = [-5.41, h(-5.41, -17.67) + 0.9, -17.67];

  const meadowExploreAimAt = makeAimTrack([
    { t: 16.0, p: [-24.0, 2.2, -24.0] },
    { t: 17.0, p: [-12.5, wmBaseY + 3.8, -28.0] },
    { t: 17.95, p: [-6.5, wmBaseY + 4.4, -22.5] },
    { t: 18.85, p: [-0.5, 5.8, -10.0] },
    { t: 19.65, p: [7.8, swordBaseY + 2.2, 2.8] },
    { t: 20.6, p: [9.5, swordBaseY + 1.75, 3.8] },
    { t: 21.45, p: [9.5, swordBaseY + 1.62, 4.0] },
    { t: 22.2, p: [9.4, swordBaseY + 1.55, 3.9] },
    { t: 22.8, p: [8.8, swordBaseY + 1.8, 2.4] },
    { t: 23.45, p: [3.2, yPortal + 1.0, -14.0] },
    { t: 24.25, p: [0.2, yPortal + 0.55, -24.5] },
    { t: 25.15, p: [0.0, yPortal + 0.15, -29.0] },
    { t: tl.portalT, p: [0.0, yPortal, -32.0] },
  ]);

  const dungeonExploreAimAt = makeAimTrack([
    { t: tl.portalT, p: [dx, dy + 1.8, dz - 12.9] },
    { t: 26.85, p: [dx + 1.8, dy + 1.72, dz - 12.8] },
    { t: 27.6, p: [dx + 14.0, dy + 0.3, dz - 15.0] },
    { t: 28.35, p: [dx + 24.5, dy - 1.0, dz - 18.5] },
    { t: 29.05, p: [dx + 20.5, dy - 1.15, dz - 25.5] },
    { t: 29.85, p: [dx + 16.4, dy - 0.9, dz - 33.0] },
    { t: 30.55, p: [dx + 15.6, dy - 1.55, dz - 29.5] },
    { t: 31.15, p: [world.bonkStage.x - 0.15, dy - 2.72, world.bonkStage.z] },
  ]);

  const chestFinaleAimAt = makeAimTrack([
    { t: tl.chestT, p: [dx + 16.0, dy - 2.45, dz - 53.5] },
    { t: 36.45, p: [dx + 16.0, dy - 2.38, dz - 53.5] },
    { t: 37.35, p: [dx + 16.0, dy - 2.22, dz - 53.5] },
    { t: 38.55, p: [dx + 16.0, dy - 2.12, dz - 53.5] },
    { t: tl.endCardT, p: [dx + 16.0, dy - 2.054, dz - 53.5] },
  ]);

  // ----------------------------------------------------------------------------------------------
  // Shot 1: Meadow Unbroken One-Take Flight (0.0 .. 26.4 s)
  // ----------------------------------------------------------------------------------------------
  const meadowWaypoints: Waypoint[] = [
    // Kept 0.0..14.3 s waypoints (unchanged from firefly.ts; feed the 15.0..15.5 s splice crossfade)
    { t: 0.0, pin: true, pos: [65.0, 22.0, 89.0], look: [34.0, 2.5, 28.0], fov: 53.0, label: 'opening-start' },
    { t: 2.8, pin: true, pos: [59.0, 17.0, 76.0], look: [26.0, 4.0, 24.0], fov: 56.0, label: 'opening-reveal' },
    { t: 4.8, pos: [58.5, 9.2, 36.5], look: [16.0, h(16, 25) + 1.8, 25.0], fov: 60.0, label: 'east-rim-turn' },
    { t: 6.4, pos: [42.5, h(42.5, 35.5) + 3.4, 35.5], look: [12.0, h(12, 22) + 1.2, 21.0], fov: 61.0, label: 'wheat-stream' },
    { t: 8.0, pos: [23.0, h(23, 27.5) + 2.6, 27.5], look: [9.0, h(9, 24.0) + 1.1, 24.0], fov: 60.0, label: 'brook-entry' },
    { t: 9.1, pos: [14.5, h(14.5, 23.2) + 2.1, 23.2], look: [5.2, h(5.2, 23.1) + 0.7, 23.1], fov: 59.0, label: 'brook-arch' },
    { t: 10.2, pin: true, pos: [5.8, h(5.8, 21.8) + 2.0, 21.8], look: [-3.8, h(-3.8, 20.0) + 0.8, 19.5], fov: 58.0, label: 'cottage-snail' },
    { t: 11.4, pos: [0.8, h(0.8, 20.2) + 1.7, 20.2], look: [-6.8, h(-6.8, 14.2) + 1.1, 14.0], fov: 57.5, label: 'spring-basin' },
    { t: 13.0, pin: true, pos: [-9.0, h(-9.0, 16.4) + 2.4, 16.4], look: [-18.0, h(-18, 4) + 1.8, 3.0], fov: 60.5, label: 'camp-glide' },
    { t: 14.3, pos: [-19.4, h(-19.4, 7.6) + 3.4, 7.6], look: [-28.0, 1.5, -14.0], fov: 61.5, label: 'west-slope' },

    // V2b meadow flight after 15.0 s
    { t: 15.6, pin: true, pos: [-26.2, h(-26.2, 2.5) + 4.4, 2.5], look: [-34.0, 0.2, -20.0], fov: 62.0, label: 'cliff-tor' },
    { t: 16.5, pos: [-26.5, 2.4, -3.2], look: [-14.0, wmBaseY + 4.0, -28.0], fov: 61.2, label: 'cliff-updraft' },
    { t: 17.55, pos: [-24.4, 10.4, -9.2], look: [-9.5, wmBaseY + 4.8, -29.0], fov: 61.0, label: 'thermal-rise' },
    { t: 18.5, pin: true, pos: [-18.8, 16.0, -9.8], look: [-2.0, 6.2, -11.5], fov: 61.4, label: 'canopy-crest' },
    { t: 19.65, pos: [-8.6, 11.2, -1.6], look: [8.0, swordBaseY + 2.0, 3.0], fov: 60.4, label: 'grove-drift' },
    { t: 20.6, pos: [0.2, 6.1, 5.6], look: [9.5, swordBaseY + 1.7, 3.8], fov: 59.2, label: 'path-cross' },
    { t: 21.45, pos: [5.8, h(5.8, 9.8) + 2.2, 9.8], look: [9.5, swordBaseY + 1.6, 4.0], fov: 57.8, label: 'sword-notice' },
    { t: 22.2, pin: true, pos: [10.2, h(10.2, 9.6) + 2.1, 9.6], look: [9.4, swordBaseY + 1.55, 3.9], fov: 56.6, label: 'sword-glint-in' },
    { t: 22.85, pos: [10.5, h(10.5, 7.6) + 2.15, 7.6], look: [8.8, swordBaseY + 1.8, 2.4], fov: 56.6, label: 'sword-glint-peak' },
    { t: 23.5, pos: [6.2, h(6.2, 5.2) + 2.2, 5.2], look: [0.8, yPortal + 0.8, -22.0], fov: 58.2, label: 'sword-clear-sw' },
    { t: 24.25, pos: [2.0, h(2.0, -1.5) + 2.35, -1.5], look: [-0.3, yPortal + 0.55, -25.5], fov: 59.6, label: 'portal-reveal' },
    { t: 25.0, pos: [-0.6, h(-0.6, -9.6) + 2.35, -9.6], look: [-0.2, yPortal + 0.3, -27.5], fov: 60.5, label: 'cobble-glide' },
    { t: 25.65, tension: 0.45, pos: [-0.5, yPortal + 0.25, -16.4], look: [0, yPortal + 0.08, -28.0], fov: 61.3, label: 'portal-decision' },
    { t: 25.98, pin: true, tension: 0.85, pos: [-0.08, yPortal + 0.04, -19.8], look: [0, yPortal + 0.02, -30.0], fov: 62.0, label: 'portal-align' },
    { t: tl.portalT, pin: true, tension: 1.0, pos: [0, yPortal, -23.4], look: [0, yPortal, -32.0], fov: 62.0, label: 'portal-cross' },
  ];

  const meadowDwells: DwellZone[] = [
    { atT: 1.2, radiusM: 12.0, slowFactor: 0.55, label: 'opening-overlook-dwell' },
    { atT: 9.7, radiusM: 6.5, slowFactor: 0.65, label: 'cottage-snail-linger' },
    { atT: 12.4, radiusM: 6.0, slowFactor: 0.7, label: 'camp-cozy-linger' },
    { atT: 15.8, radiusM: 7.5, slowFactor: 0.68, label: 'castle-cliff-linger' },
    { atT: 18.5, radiusM: 4.5, slowFactor: 0.68, label: 'canopy-crest-hang' },
    { atT: 21.15, radiusM: 6.0, slowFactor: 0.7, label: 'sword-entry-ease' },
    { atT: 22.55, radiusM: 3.8, slowFactor: 0.56, label: 'sword-glint-hover' },
    { atT: 25.65, radiusM: 5.5, slowFactor: 0.64, label: 'portal-decision-breath' },
  ];

  const meadowFocusTargets: FocusTarget[] = [
    {
      id: 'opening-island-waterfall',
      point: [34.0, 2.5, 28.0],
      weight: 1.0,
      tIn: 0.0,
      tOut: 2.3,
      fadeIn: 0.0,
      fadeOut: 1.4,
      allowBackward: true,
    },
    {
      id: 'stream-into-island',
      point: [14.0, h(14.0, 30.0) + 1.5, 30.0],
      weight: 0.92,
      tIn: 3.6,
      tOut: 5.4,
      fadeIn: 1.2,
      fadeOut: 1.0,
    },
    {
      id: 'cottage-snail-glance',
      point: cottageSnailAt,
      weight: 0.72,
      tIn: 8.75,
      tOut: 9.85,
      fadeIn: 0.55,
      fadeOut: 0.65,
      framingBias: { yawDeg: -2.0, pitchDeg: -1.5 },
    },
    {
      id: 'spring-and-camp',
      point: [-6.8, h(-6.8, 14.2) + 1.0, 14.2],
      weight: 0.72,
      tIn: 11.1,
      tOut: 12.6,
      fadeIn: 0.5,
      fadeOut: 0.75,
    },
    {
      id: 'floating-castle-vista',
      point: [-36.0, 1.0, -24.0],
      weight: 0.78,
      tIn: 14.4,
      tOut: 15.3,
      fadeIn: 0.65,
      fadeOut: 1.5,
      framingBias: { yawDeg: 2.0, pitchDeg: 0.5 },
    },
    {
      id: 'meadow-explore-curiosity',
      point: meadowExploreAimAt,
      weight: 0.95,
      tIn: 16.65,
      tOut: tl.portalT,
      fadeIn: 1.2,
      fadeOut: 0.0,
      allowBackward: true,
      maxRateDeg: 140,
    },
  ];

  const meadowBeatLocks: BeatLock[] = [
    {
      id: 'opening-ink-hold',
      tStart: 0.0,
      tEnd: 0.35,
      rampIn: 0.0,
      rampOut: 1.15,
      verifyAt: {
        t: 0.0,
        pos: [65.0, 22.0, 89.0],
        look: [34.0, 2.5, 28.0],
        fov: 53.0,
        maxBankDeg: 0.01,
      },
    },
    {
      id: 'portal-exit-meadow',
      tStart: 25.98,
      tEnd: tl.portalT,
      rampIn: 0.55,
      rampOut: 0.0,
      verifyAt: {
        t: tl.portalT,
        pos: [0, yPortal, -23.4],
        look: [0, yPortal, -32.0],
        fov: 62.0,
        maxBankDeg: 0.01,
      },
    },
  ];

  const meadowBreath: FireflyBreathParams = {
    // Gated ON cleanly after the 15.0..15.5 s splice crossfade so the join stays identical to V2.
    activeAfterT: 15.55,
    rampInS: 0.65,
    upAmpM: 0.095,
    sideAmpM: 0.065,
    fwdAmpM: 0.03,
    fovAmpDeg: 0.35,
    liftBias: 0.24,
    baseFreqHz: 0.37,
    cruiseSpeed: 11.5,
    cruiseScale: 0.28,
    seed: 71,
  };

  const meadowBehaviors: CameraBehavior[] = [
    {
      kind: 'hover-inspect',
      id: 'cliff-thermal-float',
      tStart: 16.15,
      tEnd: 17.25,
      fadeIn: 0.55,
      fadeOut: 0.55,
      rightAmpM: 0.16,
      upAmpM: 0.2,
      cycles: 0.75,
      tiltDeg: -0.65,
    },
    {
      kind: 'curious-glance',
      id: 'windmill-sail-glance',
      target: wmHubPos,
      tStart: 17.15,
      tEnd: 17.85,
      fadeIn: 0.45,
      fadeOut: 0.65,
      strength: 0.24,
      overshoot: 0.18,
      maxAngleDeg: 11,
      headTiltDeg: -1.0,
    },
    {
      kind: 'hover-inspect',
      id: 'canopy-crest-hang',
      tStart: 18.2,
      tEnd: 18.9,
      fadeIn: 0.45,
      fadeOut: 0.55,
      rightAmpM: 0.16,
      upAmpM: 0.22,
      cycles: 0.5,
      phaseRad: 0.3,
      fovDeltaDeg: 0.8,
    },
    {
      // Buoyant figure-8 admiration & curious head-tilt right through the 22.0..22.9 s steel blade glint.
      kind: 'hover-inspect',
      id: 'sword-glint-admire',
      tStart: 22.05,
      tEnd: 22.85,
      fadeIn: 0.55,
      fadeOut: 0.55,
      rightAmpM: 0.22,
      upAmpM: 0.15,
      fwdAmpM: 0.1,
      cycles: 1.0,
      tiltDeg: 2.0,
      fovDeltaDeg: -1.2,
    },
    {
      // Quick peripheral curiosity flick toward the glowing amber crystal on the left of the cobble road.
      kind: 'curious-glance',
      id: 'amber-crystal-flick',
      target: amberHeroPos,
      tStart: 24.3,
      tEnd: 24.65,
      fadeIn: 0.35,
      fadeOut: 0.45,
      strength: 0.18,
      overshoot: 0.2,
      maxAngleDeg: 8.5,
      headTiltDeg: -1.3,
    },
    {
      // Asymmetric check-and-commit hover hesitation right before entering the violet portal.
      kind: 'hesitate',
      id: 'portal-threshold-breath',
      tStart: 25.05,
      duration: 0.85,
      peakFrac: 0.44,
      backM: 0.32,
      upM: 0.18,
      rightM: -0.08,
      tiltDeg: 1.4,
      fovDeltaDeg: -1.1,
    },
  ];

  // ----------------------------------------------------------------------------------------------
  // Shot 2: Dungeon Vestibule -> Stair Gallery -> Crystal Nave -> BONK -> Sanctum Finale (26.4 .. 42.7 s)
  // ----------------------------------------------------------------------------------------------
  const bonkLook: V3 = [dx + 15.05, dy - 2.72, dz - 23.5];

  const dungeonWaypoints: Waypoint[] = [
    { t: tl.portalT, pin: true, tension: 1.0, pos: [dx, dy + 1.8, dz - 0.5], look: [dx, dy + 1.75, dz - 10.0], fov: 62.0, label: 'portal-enter' },
    { t: 27.3, pos: [dx + 0.15, dy + 1.62, dz - 6.0], look: [dx + 3.5, dy + 1.35, dz - 11.0], fov: 61.5, label: 'vestibule-awe' },
    { t: 27.95, pos: [dx + 3.5, dy + 1.48, dz - 7.5], look: [dx + 24.5, dy - 1.0, dz - 18.5], fov: 62.6, label: 'doorway-arch' },
    { t: 28.6, pos: [dx + 8.8, dy + 0.2, dz - 7.7], look: [dx + 21.5, dy - 1.15, dz - 24.5], fov: 63.8, label: 'stair-reveal' },
    { t: 29.35, pos: [dx + 14.5, dy - 1.05, dz - 8.8], look: [dx + 16.5, dy - 0.9, dz - 32.0], fov: 64.4, label: 'stair-landing' },
    { t: 30.1, pos: [dx + 16.9, dy - 1.4, dz - 12.8], look: [dx + 15.8, dy - 1.4, dz - 30.0], fov: 62.8, label: 'nave-wonder' },
    { t: 31.0, pos: [dx + 16.7, dy - 2.15, dz - 16.3], look: [dx + 15.2, dy - 2.65, dz - 23.5], fov: 58.2, label: 'skel-approach' },
    { t: 31.7, pin: true, tension: 0.7, pos: [dx + 15.95, dy - 2.58, dz - 18.2], look: bonkLook, fov: 55.5, label: 'bonk-in' },
    { t: 32.2, pin: true, tension: 0.7, pos: [dx + 15.9, dy - 2.52, dz - 18.8], look: bonkLook, fov: 56.2, label: 'bonk-out' },
    { t: 32.85, pos: [dx + 16.75, dy - 1.62, dz - 23.6], look: [dx + 16.0, dy - 2.2, dz - 44.0], fov: 60.2, label: 'startle-lift' },
    { t: 33.65, pos: [dx + 16.8, dy - 1.55, dz - 32.2], look: [dx + 16.0, dy - 2.25, dz - 50.0], fov: 61.5, label: 'nave-gold-draw' },
    { t: tl.chestT, pin: true, tension: 0.45, pos: [dx + 16.0, dy - 1.85, dz - 41.4], look: [dx + 16.0, dy - 2.45, dz - 53.5], fov: 61.5, label: 'sanctum-wake' },
    { t: 35.65, pos: [dx + 16.38, dy - 1.84, dz - 46.6], look: [dx + 16.0, dy - 2.42, dz - 53.5], fov: 59.4, label: 'chest-curious' },
    { t: 36.45, pin: true, tension: 0.75, pos: [dx + 16.0, dy - 1.82, dz - 47.9], look: [dx + 16.0, dy - 2.38, dz - 53.5], fov: 58.6, label: 'chest-ink-hold' },
    // Shares the burst pullback between a gentle spline lift and the damped golden-burst shockwave behavior.
    { t: 37.45, pin: true, tension: 0.45, pos: [dx + 16.0, dy - 1.54, dz - 47.25], look: [dx + 16.0, dy - 2.22, dz - 53.5], fov: 61.4, label: 'chest-burst-buoy' },
    { t: 38.55, pos: [dx + 16.0, dy - 1.38, dz - 47.46], look: [dx + 16.0, dy - 2.12, dz - 53.5], fov: 62.0, label: 'relic-rise' },
    { t: tl.endCardT, pin: true, tension: 0.95, pos: [dx + 16.0, dy - 1.312, dz - 47.572], look: [dx + 16.0, dy - 2.054, dz - 53.5], fov: 62.0, label: 'end-card-start' },
    { t: tl.endT, pin: true, tension: 1.0, pos: [dx + 16.0, dy - 1.2, dz - 47.4], look: [dx + 16.0, dy - 1.8, dz - 53.5], fov: 62.0, label: 'finale-end' },
  ];

  const dungeonDwells: DwellZone[] = [
    { atT: 27.2, radiusM: 3.5, slowFactor: 0.58, label: 'vestibule-grotto-awe' },
    { atT: 29.85, radiusM: 4.5, slowFactor: 0.62, label: 'cathedral-nave-breathe' },
    { atT: 31.9, radiusM: 2.8, slowFactor: 0.48, label: 'bonk-cautious-hover' },
    { atT: 36.45, radiusM: 2.0, slowFactor: 0.45, label: 'chest-ink-stillness' },
  ];

  const dungeonFocusTargets: FocusTarget[] = [
    {
      id: 'dungeon-vestibule-to-nave',
      point: dungeonExploreAimAt,
      weight: 0.96,
      tIn: tl.portalT,
      tOut: 30.55,
      fadeIn: 0.0,
      fadeOut: 0.75,
      maxRateDeg: 64,
    },
    {
      id: 'bonk-skeleton-lock',
      point: [world.bonkStage.x, dy - 2.72, world.bonkStage.z],
      weight: 1.0,
      tIn: 31.15,
      tOut: 32.15,
      fadeIn: 0.75,
      fadeOut: 0.45,
      framingBias: { yawDeg: 1.8, pitchDeg: 0.0 },
    },
    {
      id: 'sanctum-chest-draw',
      point: chestFinaleAimAt,
      weight: 1.0,
      tIn: 32.9,
      tOut: tl.endT,
      fadeIn: 0.85,
      fadeOut: 0.0,
      allowBackward: true,
    },
  ];

  const dungeonBeatLocks: BeatLock[] = [
    {
      id: 'portal-enter-dungeon',
      tStart: tl.portalT,
      tEnd: tl.portalT + 0.25,
      rampIn: 0.0,
      rampOut: 0.65,
      verifyAt: {
        t: tl.portalT,
        pos: [dx, dy + 1.8, dz - 0.5],
        look: [dx, dy + 1.75, dz - 10.0],
        fov: 62.0,
        maxBankDeg: 0.01,
      },
    },
    {
      // Holds exact BONK framing through bonkT (31.95 s), then releases crisply so the physical startle recoil reads.
      id: 'bonk-beat-lock',
      tStart: 31.7,
      tEnd: 31.96,
      rampIn: 0.65,
      rampOut: 0.16,
      verifyAt: {
        t: tl.bonkT,
        look: bonkLook,
        maxBankDeg: 0.01,
      },
    },
    {
      id: 'end-card-lock',
      tStart: tl.endCardT,
      tEnd: tl.endT,
      rampIn: 0.85,
      rampOut: 0.0,
      verifyAt: {
        t: tl.endCardT,
        pos: [dx + 16.0, dy - 1.312, dz - 47.572],
        look: [dx + 16.0, dy - 2.054, dz - 53.5],
        fov: 62.0,
        maxBankDeg: 0.01,
      },
    },
  ];

  const dungeonBreath: FireflyBreathParams = {
    upAmpM: 0.055,
    sideAmpM: 0.035,
    fwdAmpM: 0.018,
    fovAmpDeg: 0.22,
    liftBias: 0.2,
    baseFreqHz: 0.31,
    cruiseSpeed: 9.5,
    cruiseScale: 0.25,
    seed: 139,
  };

  const dungeonBehaviors: CameraBehavior[] = [
    {
      kind: 'hover-inspect',
      id: 'vestibule-grotto-awe',
      tStart: 27.0,
      tEnd: 27.45,
      fadeIn: 0.35,
      fadeOut: 0.35,
      rightAmpM: 0.09,
      upAmpM: 0.13,
      cycles: 0.85,
      tiltDeg: -1.3,
      fovDeltaDeg: -0.9,
    },
    {
      kind: 'hover-inspect',
      id: 'cathedral-nave-wonder',
      tStart: 29.75,
      tEnd: 30.35,
      fadeIn: 0.45,
      fadeOut: 0.45,
      rightAmpM: 0.15,
      upAmpM: 0.17,
      cycles: 0.85,
      tiltDeg: 1.4,
      fovDeltaDeg: 1.0,
    },
    {
      // Inquisitive head-tilt & slight underdamped glance locking onto Skeleton 0 right before "!" alerts.
      kind: 'curious-glance',
      id: 'skeleton-spot-lock',
      target: [world.bonkStage.x, dy - 2.72, world.bonkStage.z],
      tStart: 30.85,
      tEnd: 31.25,
      fadeIn: 0.35,
      fadeOut: 0.35,
      strength: 0.22,
      overshoot: 0.22,
      maxAngleDeg: 10,
      headTiltDeg: -1.7,
    },
    {
      // Immediate crisp biological startle recoil right after bonkT = 31.95 s (peaks at ~32.22 s).
      kind: 'startle',
      id: 'bonk-startle-recoil',
      tStart: 31.96,
      duration: 1.05,
      peakFrac: 0.24,
      ringAmp: 0.12,
      backM: 0.36,
      upM: 0.34,
      rightM: 0.18,
      yawDeg: -1.4,
      pitchDeg: 2.6,
      rollDeg: -2.3,
      fovDeltaDeg: 1.8,
    },
    {
      // Wary peripheral check of patrolling Skeleton 1 on the left as we dart past down the center-right lane.
      kind: 'curious-glance',
      id: 'skel1-passing-check',
      target: skel1At,
      tStart: 32.8,
      tEnd: 33.05,
      fadeIn: 0.25,
      fadeOut: 0.4,
      strength: 0.16,
      overshoot: 0.15,
      maxAngleDeg: 8,
      headTiltDeg: -1.1,
    },
    {
      // Curious figure-8 weave & head-tilt watching the golden chest squash and triple-wobble.
      kind: 'hover-inspect',
      id: 'chest-wobble-curiosity',
      tStart: 35.3,
      tEnd: 36.1,
      fadeIn: 0.4,
      fadeOut: 0.38,
      rightAmpM: 0.16,
      upAmpM: 0.1,
      cycles: 0.9,
      tiltDeg: 1.7,
      fovDeltaDeg: -1.0,
    },
    {
      // Warm buoyant shockwave ripple on the 36.75 s golden burst, settling cleanly 0.8 s before endCardT.
      kind: 'startle',
      id: 'chest-burst-shockwave',
      tStart: 36.75,
      duration: 2.15,
      peakFrac: 0.25,
      ringAmp: 0.08,
      backM: 0.42,
      upM: 0.24,
      pitchDeg: 1.6,
      rollDeg: 0.9,
      fovDeltaDeg: 1.5,
    },
  ];

  return {
    id: 'firefly-v2b',
    sampleRate: 60,
    sampleGroundY: h,
    shots: [
      {
        id: 'firefly-meadow',
        zone: 'meadow',
        waypoints: meadowWaypoints,
        dwells: meadowDwells,
        focusTargets: meadowFocusTargets,
        beatLocks: meadowBeatLocks,
        behaviors: meadowBehaviors,
        fireflyBreath: meadowBreath,
        minGroundClearanceM: 0.95,
        feel: {
          maxYawRate: 0.96,
        },
      },
      {
        id: 'firefly-dungeon',
        zone: 'dungeon',
        waypoints: dungeonWaypoints,
        dwells: dungeonDwells,
        focusTargets: dungeonFocusTargets,
        beatLocks: dungeonBeatLocks,
        behaviors: dungeonBehaviors,
        fireflyBreath: dungeonBreath,
        feel: {
          maxYawRate: 0.98,
          maxBankRad: 0.075,
          driftPosAmp: [0.065, 0.085, 0.065],
          driftRotDeg: [0.26, 0.22, 0.16],
          driftScale: 0.5,
        },
      },
    ],
  };
}