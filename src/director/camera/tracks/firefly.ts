/**
 * Firefly Stroll (42.7 s) TrackSpec on the layered baked camera rig (camera rig plan, wave 5).
 * Two continuous shots split cleanly at portalT = 23.5 s (Meadow 0..23.5, Dungeon 23.5..42.7).
 *
 * Addresses all three lead notes from the baseline firefly review:
 *  1. Canopy skim (17.2..18.4 s): crests at y = 16.5 m (camera-rig review: keeps the foreground canopy like the
 *     accepted cut), clearing the tall-rolled (-18, -10) birch crown (topY = 14.2 m) by > 2.3 m.
 *  2. Bird silhouette (~18.4 s): clears vista Bird 1 (y ~ 12.7..13.0 m) by > 4.5 m (check_path).
 *  3. Stair gallery (25.3..25.9 s): glides swiftly past the tunnel arch along z = -8.2 while
 *     gaze leads diagonally across the stepped parapet straight into the illuminated Crystal Nave
 *     (lancet godrays, bay crystals, magic circle) instead of holding on the blank north-east wall.
 */
import type { BeatLock, DwellZone, FocusTarget, TrackSpec, V3, Waypoint, WorldMetrics } from '../types.ts';

/** Deterministic cottage snail patrol (mirrors SnailEntity.ts: SNAIL_SITES[2], r = 0.8, 0.22 rad/s). */
export const COTTAGE_SNAIL = { x: 4.45, z: 23.16, r: 0.8 } as const;

function hash01(x: number, z: number, seed: number): number {
  const v = Math.sin(x * 12.9898 + z * 78.233 + seed * 37.719) * 43758.5453;
  return v - Math.floor(v);
}

export function makePatrolSnailTarget(cx: number, cz: number, r: number, yOffset: number, sampleY: (x: number, z: number) => number): (t: number) => V3 {
  const startAngle = hash01(cx, cz, 5) * Math.PI * 2;
  return (t: number): V3 => {
    const a = startAngle + 0.22 * t;
    const x = cx + Math.cos(a) * r;
    const z = cz + Math.sin(a) * r;
    return [x, sampleY(x, z) + yOffset, z];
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

/** Builds the complete Firefly Stroll TrackSpec from injected world metrics (zero @pixi/3d dependency). */
export function buildFireflyTrackSpec(world: WorldMetrics): TrackSpec {
  const h = world.sampleMeadowHeight;
  const pxPortal = world.portalPos.x;
  const pzPortal = world.portalPos.z;
  const yPortal = h(pxPortal, pzPortal) + 1.85;
  const dx = world.dungeonOrigin.x;
  const dy = world.dungeonOrigin.y;
  const dz = world.dungeonOrigin.z;

  const cottageSnailAt = makePatrolSnailTarget(COTTAGE_SNAIL.x, COTTAGE_SNAIL.z, COTTAGE_SNAIL.r, 0.65, h);
  // Climb aim (defect B): windmill while rising, down into the grove (portal left), on to the sword ruin.
  // Keys follow the accepted look keys (16.8, 18.1, 19.3), so the crest frames the island, not the sky.
  // Grove and ruin keys aim high (y 8, ruin + 5) so the treeline stays in the upper third at 18.4-19.4 (M7).
  const climbAimAt = makeAimTrack([
    { t: 16.2, p: [-18.0, 4.5, -26.0] },
    { t: 17.2, p: [-11.0, 5.2, -19.5] },
    { t: 18.1, p: [-3.2, 8.0, -12.2] },
    { t: 19.4, p: [9.5, h(9.5, 4.0) + 5.0, 4.0] },
  ]);

  // ----------------------------------------------------------------------------------------------
  // Shot 1: Meadow Unbroken One-Take Flight (0.0 .. 23.5 s)
  // ----------------------------------------------------------------------------------------------
  const meadowWaypoints: Waypoint[] = [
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
    { t: 15.6, pin: true, pos: [-26.2, h(-26.2, 2.5) + 4.4, 2.5], look: [-34.0, 0.2, -20.0], fov: 62.0, label: 'cliff-tor' },
    { t: 16.8, pos: [-26.2, h(-26.2, -3.5) + 5.6, -3.5], look: [-18.0, 6.2, -26.0], fov: 61.0, label: 'cliff-climb' },
    // Canopy crest 16.5 m (Neon had 17.8): clears the (-18, -10) birch (14.2 m) by 2.3 m, Bird 1 by > 4.5 m
    { t: 18.05, pos: [-21.8, 16.5, -7.8], look: [-3.0, 5.5, -10.0], fov: 61.0, label: 'canopy-crest' },
    // Lower than Neon's 16.0 so the dive to the sword ruin stays shallow (Bird 1 clearance 3.3 m, check_path)
    { t: 19.25, pos: [-10.8, 14.5, -1.2], look: [9.5, h(9.5, 4) + 1.6, 4.0], fov: 60.0, label: 'grove-descent' },
    // Sweeping south-to-north parallax orbit around Sword Ruin (9.5, 4.0) — zero hairpin reversal!
    { t: 20.05, pos: [-0.8, h(-0.8, 9.6) + 3.2, 9.6], look: [9.5, h(9.5, 4) + 1.7, 4.0], fov: 59.0, label: 'sword-entry' },
    { t: 20.85, pin: true, pos: [9.0, h(9.0, 11.4) + 2.0, 11.4], look: [9.2, h(9.5, 4) + 1.9, 3.6], fov: 57.5, label: 'sword-south' },
    // 1.0 m out and 0.5 m up from Neon's (11.6, 7.8) (lead, 21.8 s): the right stub stays out of the right third
    { t: 21.55, pos: [12.1, h(12.1, 8.7) + 2.45, 8.7], look: [4.5, h(9.5, 4) + 2.0, -10.0], fov: 58.0, label: 'sword-east' },
    // 0.5 m south-west of Neon's (6.0, 2.4): the left arch pillar passes 1.0 m from the lens, not 0.5 m
    { t: 22.2, pos: [5.65, h(5.65, 2.75) + 2.1, 2.75], look: [-0.5, yPortal + 0.8, -26.0], fov: 59.5, label: 'portal-reveal' },
    { t: 22.85, pos: [-1.8, h(-1.8, -9.5) + 2.2, -9.5], look: [-0.2, yPortal + 0.4, -27.5], fov: 61.0, label: 'cobble-approach' },
    { t: 23.22, pin: true, tension: 0.75, pos: [-0.55, yPortal + 0.25, -18.2], look: [0, yPortal + 0.05, -28.0], fov: 62.0, label: 'portal-align' },
    { t: 23.5, pin: true, tension: 1.0, pos: [0, yPortal, -23.4], look: [0, yPortal, -32.0], fov: 62.0, label: 'portal-cross' },
  ];

  const meadowDwells: DwellZone[] = [
    { atT: 1.2, radiusM: 12.0, slowFactor: 0.55, label: 'opening-overlook-dwell' },
    { atT: 9.7, radiusM: 6.5, slowFactor: 0.65, label: 'cottage-snail-linger' },
    { atT: 12.4, radiusM: 6.0, slowFactor: 0.7, label: 'camp-cozy-linger' },
    { atT: 15.8, radiusM: 7.5, slowFactor: 0.68, label: 'castle-cliff-linger' },
    { atT: 21.2, radiusM: 6.5, slowFactor: 0.62, label: 'sword-ruin-orbit-dwell' },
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
      // M7: the east-rim turn looks along the stream into the island (accepted look keys 4.8 / 6.4), not at the cloud sea.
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
      id: 'climb-windmill-grove',
      point: climbAimAt,
      weight: 0.92,
      tIn: 16.6,
      tOut: 19.5,
      fadeIn: 1.2,
      fadeOut: 0.9,
      maxRateDeg: 60,
    },
    {
      id: 'sword-ruin-hero',
      point: [9.5, h(9.5, 4.0) + 1.7, 4.0],
      weight: 0.85,
      tIn: 19.75,
      tOut: 21.05,
      fadeIn: 0.7,
      fadeOut: 0.75,
      framingBias: { yawDeg: 4.5, pitchDeg: 0.5 },
      allowBackward: true,
    },
    {
      id: 'windmill-portal-lock',
      point: [0, yPortal, -32.0],
      weight: 1.0,
      tIn: 22.15,
      tOut: 23.5,
      fadeIn: 0.85,
      fadeOut: 0.0,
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
      tStart: 23.22,
      tEnd: 23.5,
      rampIn: 0.75,
      rampOut: 0.0,
      verifyAt: {
        t: 23.5,
        pos: [0, yPortal, -23.4],
        look: [0, yPortal, -32.0],
        fov: 62.0,
        maxBankDeg: 0.01,
      },
    },
  ];

  // ----------------------------------------------------------------------------------------------
  // Shot 2: Dungeon Vestibule -> Stair Gallery -> Crystal Nave -> BONK -> Sanctum Finale (23.5 .. 42.7 s)
  // ----------------------------------------------------------------------------------------------
  const bonkLook: V3 = [dx + 15.0, dy - 2.75, dz - 23.5];

  const dungeonWaypoints: Waypoint[] = [
    { t: 23.5, pin: true, tension: 1.0, pos: [dx, dy + 1.8, dz - 0.5], look: [dx, dy + 1.75, dz - 10.0], fov: 62.0, label: 'portal-enter' },
    { t: 24.55, pos: [dx + 0.35, dy + 1.75, dz - 5.9], look: [dx + 5.0, dy + 1.4, dz - 9.2], fov: 62.0, label: 'vestibule-bend' },
    // Hug slightly north (z = -8.2) & glide briskly past tunnel arch so the gaze opens diagonally into the Crystal Nave
    { t: 25.3, pos: [dx + 3.6, dy + 1.55, dz - 8.2], look: [dx + 16.0, dy - 0.5, dz - 20.5], fov: 63.0, label: 'doorway-arch' },
    { t: 26.15, pos: [dx + 9.4, dy + 0.05, dz - 8.2], look: [dx + 16.5, dy - 1.5, dz - 25.0], fov: 64.0, label: 'stair-balcony' },
    { t: 27.05, pos: [dx + 14.9, dy - 1.15, dz - 8.6], look: [dx + 16.0, dy - 2.0, dz - 27.0], fov: 65.0, label: 'stair-foot-clear' },
    { t: 28.0, pos: [dx + 16.1, dy - 1.45, dz - 11.8], look: [dx + 15.8, dy - 2.25, dz - 28.0], fov: 64.5, label: 'nave-reveal' },
    { t: 29.2, pos: [dx + 17.0, dy - 1.7, dz - 15.6], look: [dx + 15.2, dy - 2.6, dz - 24.0], fov: 60.5, label: 'nave-arc' },
    // Tight BONK beat (bonkT = 30.8, 3.2 s before chestT = 34.0, 5.4 s before burst 36.2)
    { t: 30.5, pin: true, tension: 0.7, pos: [dx + 15.9, dy - 2.6, dz - 18.2], look: bonkLook, fov: 55.5, label: 'bonk-in' },
    { t: 31.25, pin: true, tension: 0.7, pos: [dx + 15.8, dy - 2.55, dz - 19.3], look: [dx + 15.05, dy - 2.7, dz - 23.8], fov: 56.5, label: 'bonk-out' },
    // High-left post-BONK exit clearing tumbling bones/helmet & skeleton 1
    { t: 32.15, pos: [dx + 14.95, dy - 1.8, dz - 28.5], look: [dx + 16.0, dy - 2.15, dz - 44.0], fov: 60.5, label: 'post-bonk-clear' },
    { t: 33.2, pos: [dx + 16.0, dy - 1.9, dz - 40.5], look: [dx + 16.0, dy - 2.35, dz - 53.5], fov: 62.0, label: 'sanctum-arch' },
    // Chest hero framing + warm end card (39.7) + title card (40.0) + stop (42.7)
    { t: 34.0, pin: true, tension: 0.9, pos: [dx + 16.0, dy - 1.6, dz - 48.0], look: [dx + 16.0, dy - 2.4, dz - 53.5], fov: 62.0, label: 'chest-hero' },
    { t: 42.7, pin: true, tension: 1.0, pos: [dx + 16.0, dy - 1.2, dz - 47.4], look: [dx + 16.0, dy - 1.8, dz - 53.5], fov: 62.0, label: 'finale-end' },
  ];

  const dungeonDwells: DwellZone[] = [
    { atT: 27.6, radiusM: 5.0, slowFactor: 0.72, label: 'nave-reveal-breathe' },
    { atT: 30.8, radiusM: 3.5, slowFactor: 0.55, label: 'bonk-hover-dwell' },
  ];

  const dungeonFocusTargets: FocusTarget[] = [
    {
      id: 'vestibule-crystal-grotto',
      point: [dx, dy + 1.8, dz - 12.9],
      weight: 0.95,
      tIn: 23.5,
      tOut: 24.25,
      fadeIn: 0.0,
      fadeOut: 1.4,
    },
    {
      // Leads gaze diagonally past the tunnel arch straight into the Crystal Nave (fixes 25.3..25.9 blank wall!)
      id: 'crystal-nave-reveal',
      point: [dx + 16.0, dy - 1.8, dz - 25.5],
      weight: 0.92,
      tIn: 25.3,
      tOut: 28.6,
      fadeIn: 0.9,
      fadeOut: 0.65,
    },
    {
      id: 'bonk-skeleton-lock',
      point: [world.bonkStage.x, dy - 2.75, world.bonkStage.z],
      weight: 1.0,
      tIn: 30.35,
      tOut: 31.3,
      fadeIn: 0.75,
      fadeOut: 0.45,
      // Slight left aim bias keeps skeleton slightly right-of-center so "BONK!" stays uncropped
      framingBias: { yawDeg: 2.2, pitchDeg: 0.0 },
    },
    {
      id: 'sanctum-chest-hero',
      point: [dx + 16.0, dy - 2.2, dz - 53.5],
      weight: 1.0,
      tIn: 32.5,
      tOut: 42.7,
      fadeIn: 0.7,
      fadeOut: 0.0,
      allowBackward: true,
    },
  ];

  const dungeonBeatLocks: BeatLock[] = [
    {
      id: 'portal-enter-dungeon',
      tStart: 23.5,
      tEnd: 23.8,
      rampIn: 0.0,
      rampOut: 0.65,
      verifyAt: {
        t: 23.5,
        pos: [dx, dy + 1.8, dz - 0.5],
        look: [dx, dy + 1.75, dz - 10.0],
        fov: 62.0,
        maxBankDeg: 0.01,
      },
    },
    {
      id: 'bonk-beat-lock',
      tStart: 30.5,
      tEnd: 31.25,
      rampIn: 0.75,
      rampOut: 0.55,
      verifyAt: {
        t: 30.8,
        look: bonkLook,
        maxBankDeg: 0.01,
      },
    },
    {
      id: 'chest-finale-lock',
      tStart: 34.0,
      tEnd: 42.7,
      rampIn: 0.75,
      rampOut: 0.0,
      verifyAt: {
        t: 34.0,
        pos: [dx + 16.0, dy - 1.6, dz - 48.0],
        look: [dx + 16.0, dy - 2.4, dz - 53.5],
        fov: 62.0,
        maxBankDeg: 0.01,
      },
    },
  ];

  return {
    id: 'firefly',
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
        minGroundClearanceM: 0.95,
      },
      {
        id: 'firefly-dungeon',
        zone: 'dungeon',
        waypoints: dungeonWaypoints,
        dwells: dungeonDwells,
        focusTargets: dungeonFocusTargets,
        beatLocks: dungeonBeatLocks,
      },
    ],
  };
}
