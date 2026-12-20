/**
 * dof-10 look values (Neon round 1 plan, shots/dof10/neon/r1/answer.md; dev: `__sunlitLook.dof.look`, a change shows next frame).
 *
 * The lens model is a thin lens with an entrance pupil of diameter A (m). The signed circle of confusion, as a
 * fraction of the screen HEIGHT (so 720p captures, 1080p renders and 1440p FPS runs show the same picture), is
 *   coc(z) = A / (2 tan(fovY / 2)) * (1 / zf - 1 / z)      (> 0 behind the focus plane, < 0 in front)
 * then scaled by nearScale / farScale and clamped to maxNear / maxFar. A is far larger than a real firefly's eye:
 * the macro look is the point (a 6 cm pupil focused at 6 m blurs the far sky by ~1 % of the height).
 *
 * sim2-b (wave 13, default ON, `?dof13=0` reverts to wave-10 tables and butterfly lane): prevents foreground
 * butterflies from pulling DoF blur over scenic views by swapping in `DOF_SHOTS_V13` (meadow travel spans aperture 0,
 * vistas near-only, reduced far blur on sword/portal spans, BONK/relic trims in dungeon), clamping maxFar 0.014 /
 * maxNear 0.022 / minFocus 2.5, disabling the butterfly focus lane (lifeHabitats.ts, lifeSimPass.ts), and ignoring
 * focus subjects nearer than minFocus (dofFocus.ts). Without `?dof13`, wave-10 tables are still reachable.
 */
const q13: URLSearchParams | null = typeof location === 'undefined' ? null : new URLSearchParams(location.search);
export const DOF13 = {
  /** Default ON (`?dof13=0` selects the wave-10 tables and butterfly focus lane). */
  on: q13 !== null && q13.get('dof13') !== '0',
};

export interface DofShot {
  id: string;
  /** trailer span [t0, t1) s */
  t0: number;
  t1: number;
  /** entrance pupil diameter (m); 0 = no depth of field in this span */
  aperture: number;
  /** focus override: 'subject' (default: the director's strongest FocusTarget), 'look', a world point, or metres */
  focus?: 'subject' | 'look' | [number, number, number] | number;
  /** with a metres focus: ramp to this distance (m) across the span (linear in diopters), e.g. a camera dropping into grass */
  focusTo?: number;
  /** rack time (s, ~90 % of a pull) */
  rack?: number;
  nearScale?: number;
  farScale?: number;
}

export const DOF_LOOK = {
  /** pupil (m) where no shot is authored (0 = off; every trailer span is authored) */
  defaultAperture: 0.0,
  /** a FocusTarget below this weight is ignored (the look point is used) */
  subjectMinWeight: 0.3,
  /** focus distance clamp (m) */
  minFocus: 0.4,
  maxFocus: 400,
  /** default rack time (s) */
  rack: 0.7,
  /** a camera move longer than this in one tick is a cut: the focus snaps (m) */
  cutJump: 2.5,
  /** ease-in time after the ink gates clear (s); the drop to 0 on an ink gate is instant */
  amountTau: 0.22,
  /** CoC radius clamps (fraction of the screen height; 0.028 = 30 px at 1080p, 0.020 = 21.6 px) */
  maxNear: 0.028,
  maxFar: 0.024,
  /** 7-blade cinema prime heptagon, crisp facets, slightly tilted off-horizontal (0 blades = round) */
  blades: 7,
  bladeRound: 0.14,
  bladeRot: 0.25,
  /** symmetric double-disc cat's-eye vignetting toward the frame edges (zero centroid shift), 0 = off */
  catEye: 0.45,
  /** highlight bokeh: extra weight for true HDR sources (max channel above hiLo, full at hiHi), with an edge rim (Neon r2) */
  hiBoost: 2.8,
  hiLo: 1.05,
  hiHi: 2.2,
  /** split gather sample counts (maximum; the 1/8 tile picks 16 / 24 / full far, 12 / 18 / full near; Neon r2) */
  farSamples: 36,
  nearSamples: 24,
};
if (DOF13.on) {
  // Neon dof13 rank 3: no Vaseline background (15 px far cap at 1080p), a gentler near smear, no focus nearer than 2.5 m
  Object.assign(DOF_LOOK, { maxFar: 0.014, maxNear: 0.022, minFocus: 2.5 });
}

/** Authored spans per trailer variant (Neon round 1, docs/neon/dof10-r1-prompt.md -> shots/dof10/neon/r1/answer.md). */
const DOF_SHOTS_V10: Record<string, DofShot[]> = {
  firefly: [
    // Opening ink wipe -> crisp aerial dawn vista
    { id: 'ff-opening-ink',      t0: 0.0,   t1: 1.55,  aperture: 0,     focus: 'subject',              rack: 0.30 },
    { id: 'ff-opening-vista',    t0: 1.55,  t1: 5.60,  aperture: 0.060, focus: 'subject',              rack: 0.90, nearScale: 1.10, farScale: 0.40 },
    // Stream run: dip into wheat -> macro skim -> cottage snail -> campfire
    { id: 'ff-wheat-entry',      t0: 5.60,  t1: 7.10,  aperture: 0.120, focus: 6.5,                    rack: 0.80, nearScale: 1.05, farScale: 1.05 },
    { id: 'ff-stream-macro',     t0: 7.10,  t1: 8.75,  aperture: 0.145, focus: 4.8,                    rack: 0.60, nearScale: 1.05, farScale: 1.15 },
    { id: 'ff-cottage-snail',    t0: 8.75,  t1: 10.35, aperture: 0.125, focus: 'subject',              rack: 0.55, nearScale: 0.90, farScale: 1.15 },
    { id: 'ff-spring-camp',      t0: 10.35, t1: 13.60, aperture: 0.120, focus: 'subject',              rack: 0.60, nearScale: 0.85, farScale: 1.10 },
    // Cliff tor & floating castle (rack far so misted silhouette stays crisp) -> climb -> crest
    { id: 'ff-castle-vista',     t0: 13.60, t1: 16.40, aperture: 0.065, focus: 120,                    rack: 0.70, nearScale: 1.25, farScale: 0.00 },
    { id: 'ff-thermal-rise',     t0: 16.40, t1: 17.90, aperture: 0.085, focus: 'subject',              rack: 0.80, nearScale: 1.15, farScale: 0.00 },
    { id: 'ff-canopy-crest',     t0: 17.90, t1: 19.30, aperture: 0.095, focus: 'subject',              rack: 0.85, nearScale: 1.00, farScale: 0.45 },
    { id: 'ff-grove-dive',       t0: 19.30, t1: 20.55, aperture: 0.110, focus: 'subject',              rack: 0.70, nearScale: 1.10, farScale: 0.90 },
    // SIGNATURE 3-PLANE RACK: near wheat -> Sword in the Stone -> macro glint hover -> pillar wipe to portal
    // dof-10 r3 proposal (measured: the nearest wheat is 5.5 m at 20.75 s, ~3.5 m at 21.15 s): ramp 5.5 -> 3.6 m
    { id: 'ff-near-grass-pull',  t0: 20.55, t1: 21.15, aperture: 0.135, focus: 5.5, focusTo: 3.6,      rack: 0.35, nearScale: 1.00, farScale: 1.15 },
    { id: 'ff-sword-notice',     t0: 21.15, t1: 22.05, aperture: 0.150, focus: [9.5, 3.53, 4.0],       rack: 0.36, nearScale: 1.15, farScale: 1.15 },
    { id: 'ff-sword-glint',      t0: 22.05, t1: 23.05, aperture: 0.170, focus: [9.5, 3.53, 4.0],       rack: 0.45, nearScale: 1.55, farScale: 1.20 },
    { id: 'ff-pillar-to-portal', t0: 23.05, t1: 24.30, aperture: 0.140, focus: [0, 6.05, -24.0],       rack: 0.48, nearScale: 1.25, farScale: 0.75 },
    { id: 'ff-cobble-portal',    t0: 24.30, t1: 25.75, aperture: 0.145, focus: [0, 6.05, -24.0],       rack: 0.55, nearScale: 1.20, farScale: 1.10 },
    { id: 'ff-portal-commit',    t0: 25.75, t1: 26.40, aperture: 0.055, focus: [0, 6.05, -24.0],       rack: 0.35, nearScale: 0.85, farScale: 0.90 },
    // Portal cut (26.4 s) -> Vestibule -> Stair -> Cathedral Nave -> BONK -> Sanctum Finale
    { id: 'ff-vestibule-grotto', t0: 26.40, t1: 27.85, aperture: 0.110, focus: [0, -78.2, -312.9],     rack: 0.50, nearScale: 1.10, farScale: 0.90 },
    { id: 'ff-stair-reveal',     t0: 27.85, t1: 29.35, aperture: 0.105, focus: 'subject',              rack: 0.65, nearScale: 1.20, farScale: 0.75 },
    { id: 'ff-nave-wonder',      t0: 29.35, t1: 30.85, aperture: 0.125, focus: [16.0, -82.2, -323.5],  rack: 0.65, nearScale: 1.20, farScale: 1.05 },
    { id: 'ff-bonk-hero',        t0: 30.85, t1: 32.35, aperture: 0.155, focus: [15.2, -82.72, -323.5], rack: 0.38, nearScale: 1.15, farScale: 1.20 },
    { id: 'ff-post-bonk-dart',   t0: 32.35, t1: 34.35, aperture: 0.100, focus: 'subject',              rack: 0.55, nearScale: 1.15, farScale: 0.85 },
    { id: 'ff-chest-wobble',     t0: 34.35, t1: 36.05, aperture: 0.125, focus: 'subject',              rack: 0.55, nearScale: 1.10, farScale: 0.95 },
    { id: 'ff-chest-ink-hold',   t0: 36.05, t1: 37.35, aperture: 0,     focus: 'subject',              rack: 0.22 },
    { id: 'ff-relic-coins',      t0: 37.35, t1: 39.40, aperture: 0.135, focus: 'subject',              rack: 0.45, nearScale: 1.50, farScale: 0.65 },
    { id: 'ff-end-card',         t0: 39.40, t1: 43.00, aperture: 0,     focus: 'subject',              rack: 0.22 },
  ],
  classic: [
    { id: 'cl-opening-ink',      t0: 0.0,   t1: 1.50,  aperture: 0,     focus: 'look',                 rack: 0.25 },
    { id: 'cl-opening-vista',    t0: 1.50,  t1: 4.50,  aperture: 0.055, focus: 'look',                 rack: 0.85, nearScale: 1.00, farScale: 0.35 },
    { id: 'cl-meadow-path',      t0: 4.50,  t1: 7.40,  aperture: 0.105, focus: 'look',                 rack: 0.70, nearScale: 1.15, farScale: 0.90 },
    { id: 'cl-cliff-vista',      t0: 7.40,  t1: 10.00, aperture: 0.060, focus: 120,                    rack: 0.65, nearScale: 1.20, farScale: 0.00 },
    { id: 'cl-sword-arc',        t0: 10.00, t1: 12.60, aperture: 0.140, focus: [9.5, 3.53, 4.0],       rack: 0.50, nearScale: 1.20, farScale: 1.10 },
    { id: 'cl-portal-approach',  t0: 12.60, t1: 16.40, aperture: 0.115, focus: [0, 6.05, -24.0],       rack: 0.60, nearScale: 1.15, farScale: 0.95 },
    { id: 'cl-portal-commit',    t0: 16.40, t1: 17.50, aperture: 0.050, focus: [0, 6.05, -24.0],       rack: 0.35, nearScale: 0.85, farScale: 0.85 },
    { id: 'cl-vestibule-stair',  t0: 17.50, t1: 21.80, aperture: 0.090, focus: 'look',                 rack: 0.65, nearScale: 1.10, farScale: 0.75 },
    { id: 'cl-bonk-hero',        t0: 21.80, t1: 24.15, aperture: 0.140, focus: [15.2, -82.72, -323.5], rack: 0.45, nearScale: 1.10, farScale: 1.15 },
    { id: 'cl-nave-to-sanctum',  t0: 24.15, t1: 26.70, aperture: 0.090, focus: [16.0, -82.35, -353.5], rack: 0.60, nearScale: 1.10, farScale: 0.85 },
    { id: 'cl-chest-wobble',     t0: 26.70, t1: 28.35, aperture: 0.110, focus: [16.0, -82.35, -353.5], rack: 0.50, nearScale: 1.05, farScale: 0.90 },
    { id: 'cl-chest-ink-hold',   t0: 28.35, t1: 29.60, aperture: 0,     focus: [16.0, -82.35, -353.5], rack: 0.22 },
    { id: 'cl-relic-coins',      t0: 29.60, t1: 32.20, aperture: 0.120, focus: [16.0, -82.15, -353.5], rack: 0.45, nearScale: 1.20, farScale: 0.60 },
    { id: 'cl-end-card',         t0: 32.20, t1: 36.00, aperture: 0,     focus: [16.0, -82.15, -353.5], rack: 0.22 },
  ],
};

/**
 * dof13 (Neon, shots/lead-w10/dof13/neon/answer.md section 2 rank 2): the meadow travel is sharp (aperture 0; the
 * focus spring keeps tracking, so the sword span at 21.15 s opens locked), vistas blur only the near frame (far 0),
 * the sword / portal spans keep a soft foreground with a legible background, the dungeon is kept (BONK / relic trims).
 */
const DOF_SHOTS_V13: Record<string, DofShot[]> = {
  firefly: [
    { id: 'ff-opening-ink',      t0: 0.0,   t1: 1.55,  aperture: 0,     focus: 'subject',              rack: 0.30 },
    // replaces the opening vista, wheat entry, stream macro, cottage snail and spring camp spans
    { id: 'ff-meadow-flight',    t0: 1.55,  t1: 13.60, aperture: 0,     focus: 'look',                 rack: 0.70 },
    { id: 'ff-castle-vista',     t0: 13.60, t1: 16.40, aperture: 0.055, focus: 120,                    rack: 0.70, nearScale: 1.10, farScale: 0.00 },
    { id: 'ff-thermal-rise',     t0: 16.40, t1: 17.90, aperture: 0.075, focus: 'subject',              rack: 0.80, nearScale: 1.05, farScale: 0.00 },
    { id: 'ff-canopy-crest',     t0: 17.90, t1: 19.30, aperture: 0.075, focus: 'subject',              rack: 0.85, nearScale: 0.95, farScale: 0.00 },
    // absorbs ff-near-grass-pull: no blur, the focus tracks silently
    { id: 'ff-grove-dive',       t0: 19.30, t1: 21.15, aperture: 0,     focus: 'subject',              rack: 0.55 },
    { id: 'ff-sword-notice',     t0: 21.15, t1: 22.05, aperture: 0.125, focus: [9.5, 3.53, 4.0],       rack: 0.40, nearScale: 1.15, farScale: 0.70 },
    { id: 'ff-sword-glint',      t0: 22.05, t1: 23.05, aperture: 0.105, focus: [9.5, 3.53, 4.0],       rack: 0.45, nearScale: 1.00, farScale: 0.50 },
    { id: 'ff-pillar-to-portal', t0: 23.05, t1: 24.30, aperture: 0.115, focus: [0, 6.05, -24.0],       rack: 0.48, nearScale: 1.15, farScale: 0.35 },
    { id: 'ff-cobble-portal',    t0: 24.30, t1: 25.75, aperture: 0.115, focus: [0, 6.05, -24.0],       rack: 0.55, nearScale: 1.15, farScale: 0.45 },
    { id: 'ff-portal-commit',    t0: 25.75, t1: 26.40, aperture: 0.045, focus: [0, 6.05, -24.0],       rack: 0.35, nearScale: 0.80, farScale: 0.30 },
    // dungeon: kept, but for the BONK and relic trims
    { id: 'ff-vestibule-grotto', t0: 26.40, t1: 27.85, aperture: 0.110, focus: [0, -78.2, -312.9],     rack: 0.50, nearScale: 1.10, farScale: 0.90 },
    { id: 'ff-stair-reveal',     t0: 27.85, t1: 29.35, aperture: 0.105, focus: 'subject',              rack: 0.65, nearScale: 1.20, farScale: 0.75 },
    { id: 'ff-nave-wonder',      t0: 29.35, t1: 30.85, aperture: 0.125, focus: [16.0, -82.2, -323.5],  rack: 0.65, nearScale: 1.20, farScale: 1.05 },
    { id: 'ff-bonk-hero',        t0: 30.85, t1: 32.35, aperture: 0.145, focus: [15.2, -82.72, -323.5], rack: 0.38, nearScale: 1.10, farScale: 1.00 },
    { id: 'ff-post-bonk-dart',   t0: 32.35, t1: 34.35, aperture: 0.100, focus: 'subject',              rack: 0.55, nearScale: 1.15, farScale: 0.85 },
    { id: 'ff-chest-wobble',     t0: 34.35, t1: 36.05, aperture: 0.125, focus: 'subject',              rack: 0.55, nearScale: 1.10, farScale: 0.95 },
    { id: 'ff-chest-ink-hold',   t0: 36.05, t1: 37.35, aperture: 0,     focus: 'subject',              rack: 0.22 },
    { id: 'ff-relic-coins',      t0: 37.35, t1: 39.40, aperture: 0.130, focus: 'subject',              rack: 0.45, nearScale: 1.30, farScale: 0.60 },
    { id: 'ff-end-card',         t0: 39.40, t1: 43.00, aperture: 0,     focus: 'subject',              rack: 0.22 },
  ],
  classic: [
    { id: 'cl-opening-ink',      t0: 0.0,   t1: 1.50,  aperture: 0,     focus: 'look',                 rack: 0.25 },
    // replaces the opening vista and the meadow path
    { id: 'cl-meadow-flight',    t0: 1.50,  t1: 7.40,  aperture: 0,     focus: 'look',                 rack: 0.60 },
    { id: 'cl-cliff-vista',      t0: 7.40,  t1: 10.00, aperture: 0.055, focus: 120,                    rack: 0.65, nearScale: 1.05, farScale: 0.00 },
    { id: 'cl-sword-arc',        t0: 10.00, t1: 12.60, aperture: 0.100, focus: [9.5, 3.53, 4.0],       rack: 0.50, nearScale: 1.10, farScale: 0.50 },
    { id: 'cl-portal-approach',  t0: 12.60, t1: 16.40, aperture: 0.095, focus: [0, 6.05, -24.0],       rack: 0.60, nearScale: 1.10, farScale: 0.45 },
    { id: 'cl-portal-commit',    t0: 16.40, t1: 17.50, aperture: 0.045, focus: [0, 6.05, -24.0],       rack: 0.35, nearScale: 0.80, farScale: 0.30 },
    // dungeon: kept, but for the BONK far trim
    { id: 'cl-vestibule-stair',  t0: 17.50, t1: 21.80, aperture: 0.090, focus: 'look',                 rack: 0.65, nearScale: 1.10, farScale: 0.75 },
    { id: 'cl-bonk-hero',        t0: 21.80, t1: 24.15, aperture: 0.140, focus: [15.2, -82.72, -323.5], rack: 0.45, nearScale: 1.10, farScale: 1.00 },
    { id: 'cl-nave-to-sanctum',  t0: 24.15, t1: 26.70, aperture: 0.090, focus: [16.0, -82.35, -353.5], rack: 0.60, nearScale: 1.10, farScale: 0.85 },
    { id: 'cl-chest-wobble',     t0: 26.70, t1: 28.35, aperture: 0.110, focus: [16.0, -82.35, -353.5], rack: 0.50, nearScale: 1.05, farScale: 0.90 },
    { id: 'cl-chest-ink-hold',   t0: 28.35, t1: 29.60, aperture: 0,     focus: [16.0, -82.35, -353.5], rack: 0.22 },
    { id: 'cl-relic-coins',      t0: 29.60, t1: 32.20, aperture: 0.120, focus: [16.0, -82.15, -353.5], rack: 0.45, nearScale: 1.20, farScale: 0.60 },
    { id: 'cl-end-card',         t0: 32.20, t1: 36.00, aperture: 0,     focus: [16.0, -82.15, -353.5], rack: 0.22 },
  ],
};

/** The live table: dof13's with `?dof13=1`, else the wave-10 one. */
export const DOF_SHOTS: Record<string, DofShot[]> = DOF13.on ? DOF_SHOTS_V13 : DOF_SHOTS_V10;
