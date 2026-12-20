/** Public barrel for the layered baked camera rig (src/director/camera). */
export * from './types.ts';
export * from './math.ts';
export * from './path.ts';
export * from './pacing.ts';
export * from './gaze.ts';
export * from './behaviors.ts';
export * from './feel.ts';
export * from './bake.ts';
export * from './splice.ts';
export { COTTAGE_SNAIL, buildFireflyTrackSpec, makePatrolSnailTarget } from './tracks/firefly.ts';
// cam-10 (wave 10): the firefly flight after 15.0 s (V2 = unmodified rig, V2b = with the opt-in behaviours)
export { FIREFLY_V2_TIMELINE, buildFireflyV2TrackSpec } from './tracks/fireflyV2.ts';
export { FIREFLY_V2B_TIMELINE, buildFireflyV2bTrackSpec } from './tracks/fireflyV2b.ts';
