import type { SoundCueId } from '../engine/AudioHooks';
import type { FootstepSurface } from './surfaces';

const BASE = (import.meta.env.BASE_URL || '/').replace(/\/?$/, '/');

/** Resolve a mastered audio pack relative path under `public/audio/`. */
export const audioUrl = (rel: string): string => `${BASE}audio/${rel}`;

export const IR_PATHS = {
  vestibule: 'ir/ir_vestibule_stone.ogg',
  cathedral: 'ir/ir_nave_cathedral.ogg',
} as const;

export const AMBIENCE_PATHS = {
  meadowWind: 'ambience/meadow_wind.ogg',
  meadowGustLeaves: 'ambience/meadow_gust_leaves.ogg',
  meadowRimWind: 'ambience/meadow_rim_wind.ogg',
  meadowBirds: 'ambience/meadow_birds.ogg',
  meadowBirdsCanopy: 'ambience/meadow_birds_canopy.ogg',
  dungeonAir: 'ambience/dungeon_air.ogg',
  dungeonDraft: 'ambience/dungeon_draft.ogg',
  meadowStream: 'ambience/meadow_stream.ogg',
  meadowStreamBed: 'ambience/meadow_stream_bed.ogg',
  meadowSpring: 'ambience/meadow_spring.ogg',
  meadowWaterfall: 'ambience/meadow_waterfall.ogg',
  meadowCampfire: 'ambience/meadow_campfire.ogg',
  meadowWindmill: 'ambience/meadow_windmill.ogg',
  portalHum: 'ambience/portal_hum.ogg',
  dungeonBrazier: 'ambience/dungeon_brazier.ogg',
  dungeonSanctumHum: 'ambience/dungeon_sanctum_hum.ogg',
} as const;

export const BIRD_CHIRP_PATHS: readonly string[] = [
  'ambience/meadow_bird_01.ogg',
  'ambience/meadow_bird_02.ogg',
  'ambience/meadow_bird_03.ogg',
  'ambience/meadow_bird_04.ogg',
  'ambience/meadow_bird_05.ogg',
];

export const COIN_SPILL_PATH = 'sfx/coin_spill.ogg';
export const GEM_BOUNCE_PATHS: readonly string[] = [
  'sfx/gem_bounce_01.ogg',
  'sfx/gem_bounce_02.ogg',
];

export const GULL_PATHS: readonly string[] = [
  'ambience/meadow_gull_01.ogg',
  'ambience/meadow_gull_02.ogg',
  'ambience/meadow_gull_03.ogg',
];

export const DRIP_PATHS: readonly string[] = [
  'ambience/dungeon_drip_01.ogg',
  'ambience/dungeon_drip_02.ogg',
  'ambience/dungeon_drip_03.ogg',
  'ambience/dungeon_drip_04.ogg',
  'ambience/dungeon_drip_05.ogg',
  'ambience/dungeon_drip_06.ogg',
];

export const CHAIN_PATHS: readonly string[] = [
  'sfx/chain_creak_01.ogg',
  'sfx/chain_creak_02.ogg',
];

export const PORTAL_PATHS = {
  enter: 'portal/portal_enter.ogg',
  exit: 'portal/portal_exit.ogg',
} as const;

const GRASS_STEPS = [1, 2, 3, 4, 5, 6].map((i) => `footsteps/grass_0${i}.ogg`);
const STONE_STEPS = [1, 2, 3, 4, 5, 6].map((i) => `footsteps/stone_0${i}.ogg`);
const DIRT_STEPS = [1, 2, 3, 4, 5, 6].map((i) => `footsteps/dirt_0${i}.ogg`);
const WATER_STEPS = [1, 2, 3, 4].map((i) => `footsteps/water_0${i}.ogg`);
const METAL_STEPS = [1, 2, 3, 4].map((i) => `footsteps/metal_0${i}.ogg`);
const GLASS_STEPS = [1, 2, 3, 4].map((i) => `footsteps/glass_0${i}.ogg`);

export const JUMP_PATHS: readonly string[] = [
  'footsteps/jump_01.ogg',
  'footsteps/jump_02.ogg',
];

export const WHEAT_OVERLAY_PATHS: readonly string[] = [
  'footsteps/wheat_01.ogg',
  'footsteps/wheat_02.ogg',
  'footsteps/wheat_03.ogg',
];

export const FOOTSTEP_PATHS: Record<FootstepSurface, readonly string[]> = {
  grass: GRASS_STEPS,
  wheat: GRASS_STEPS,
  stone: STONE_STEPS,
  dirt: DIRT_STEPS,
  water: WATER_STEPS,
  metal: METAL_STEPS,
  glass: GLASS_STEPS,
};

export const CUE_PATHS: Record<SoundCueId, readonly string[]> = {
  wind_gust: [AMBIENCE_PATHS.meadowGustLeaves],
  ink_wipe: ['sfx/ink_wipe.ogg'],
  footstep_grass: GRASS_STEPS,
  footstep_stone: STONE_STEPS,
  swipe: ['sfx/swipe_01.ogg', 'sfx/swipe_02.ogg'],
  skeleton_alert: ['sfx/skeleton_alert.ogg'],
  skeleton_scatter: ['sfx/skeleton_scatter.ogg'],
  skeleton_reassemble: ['sfx/skeleton_reassemble.ogg'],
  skeleton_step: ['sfx/skeleton_step_01.ogg', 'sfx/skeleton_step_02.ogg', 'sfx/skeleton_step_03.ogg', 'sfx/skeleton_step_04.ogg'],
  snail_tuck: ['sfx/snail_tuck.ogg'],
  sparkle_pickup: ['sfx/sparkle_pickup.ogg'],
  portal_cross: [PORTAL_PATHS.enter, PORTAL_PATHS.exit],
  rune_pulse: ['sfx/rune_pulse.ogg'],
  chest_wobble: ['sfx/chest_wobble.ogg', 'sfx/chest_wobble_02.ogg', 'sfx/chest_wobble_03.ogg'],
  chest_open: ['sfx/chest_open.ogg'],
  coin_bounce: ['sfx/coin_bounce_01.ogg', 'sfx/coin_bounce_02.ogg', 'sfx/coin_bounce_03.ogg', 'sfx/coin_bounce_04.ogg'],
  relic_fanfare: ['sfx/relic_fanfare.ogg'],
  vault_lock: ['sfx/vault_lock.ogg'],
  vault_doors: ['sfx/vault_doors.ogg'],
  vault_brazier: ['sfx/vault_brazier.ogg'],
  vault_word_power: ['sfx/vault_word_power.ogg'],
  vault_empowered_swipe: ['sfx/swipe_empowered.ogg'],
};

export const MUSIC_PATHS = {
  meadow: 'music/music_meadow.ogg',
  dungeon: 'music/music_dungeon.ogg',
} as const;
