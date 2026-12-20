import { Vector3 } from '@pixi/3d';
import type { BloomEffect } from '@pixi/3d/extras';
import type { DemoEngine } from '../engine/DemoEngine';
import { clamp, easeOutBack, lerp } from '../engine/mathUtils';
import type { InkFilterEffect } from '../shaders/inkFilterEffect';
import type { SkeletonEntity } from '../entities/SkeletonEntity';
import type { TreasureChest } from '../entities/TreasureChest';
import type { DungeonHandles } from '../world/DungeonWorld';
import type { ChestDaisInfo } from '../entities/chest/chestLoot';

/**
 * Ink beat (M5, wave 3 crest): a short graphic freeze just before the burst. The filter eases the ink in (k 9), so the
 * override starts at 1.78 s to read as ~0.35 s of full ink before 2.2 s. The scoped selective colour keeps everything
 * above HDR luminance `threshold` in colour (soft knee 0.75x..1.3x), so the gold glows through the ink picture with
 * converging speed lines. The gold CRESTS into the burst: from `rampFrom` the seam, its leak blades, the finale light
 * and the bloom rise on an ease-in curve (power `rampPow`) and reach their peaks on the 2.2 s burst frame; the seam
 * peak stays at the art-bible 3.5 (1.3 here). The gold trims glow from within (`trim`, HeroChest.setTrimGlow), so the
 * whole chest frame crosses the selective knee as gold, not just the seam hairline; the glow holds `trimHold` s into
 * the burst, then fades over `trimFade` s. After the burst the selective colour releases on its own slower curve
 * (exp(-releaseRate x s), off at `release` s) while the ink eases out (k 9), so the gold never dips to khaki between
 * the beat and the colour picture. Each pair is [at rampFrom, at 2.2 s].
 */
const INK_BEAT = {
  start: 1.78,
  rampFrom: 1.6,
  rampPow: 2,
  seam: [0.9, 1.3],
  leak: [1.0, 2.4],
  light: [9, 14],
  bloom: [1.1, 1.5],
  trim: [0, 1.05],
  trimHold: 0.1,
  trimFade: 0.25,
  release: 0.6,
  releaseRate: 4,
  ruby: 1.6,
  speedLines: 0.85,
  threshold: 1.2,
} as const;
/** Ink-beat crest weight at finale time t: 0 at `rampFrom`, 1 at the 2.2 s burst, easing in. */
const crest = (t: number) => clamp((t - INK_BEAT.rampFrom) / (2.2 - INK_BEAT.rampFrom), 0, 1) ** INK_BEAT.rampPow;
/**
 * Relic turn (M5): a decelerating flourish (one full turn) while it rises, then it faces the camera with a gentle
 * +-25 deg sway, so it never turns edge-on (also after the sequence ends and when the camera moves).
 */
const RELIC_TURN = { turns: 1, spinTime: 1.3, sway: 0.44, swayRate: 1.5, follow: 4 } as const;
/**
 * Warm end card (wave 3, `setRelicEndCard`): the relic glow eases toward the end-card level at `rate` (1/s), a dim
 * warm rim light (finale light, `light` x k) keeps the gold modelled, and the relic keeps its hover bob at `hoverY`.
 */
const END_CARD = { rate: 5, light: 1.5, hoverY: 1.85, bob: 0.08, bobRate: 3.5 } as const;
/**
 * Relic star-rays and end-card gold motes: rays bloom out over `rayIn` s from `rayFrom` (finale time), once the relic's flourish spin has
 * settled (it turns edge-on before ~3.3 s: the rays read as a white streak then), hold at 1 to the end of the
 * sequence, settle to `rayAfter` after it (the relic keeps hovering) and return to 1 on the end card. The ray clock
 * runs while the relic shows. Motes: only on the end card (its eased weight).
 */
const RELIC_FX = { rayFrom: 3.4, rayIn: 0.55, rayAfter: 0.7 } as const;
/**
 * Mouth flash (wave 3 M3). The seam slab (opaque, painted gold) spans the chest opening, so once the lid opens it is
 * seen face-on. It used to hold the 3.5 peak for 0.12 s and sink over 0.9 s: tonemapHue burned it to a cream "page"
 * (29.02-29.10 s in the trailer). Now it glows `glow` seam units (~1.1 emissive, ember gold) for `flash` s only, which
 * passes the ink beat's selective key as honey gold. The finale runs in fixedUpdate (1/60) and its clock starts at 0,
 * so the burst is always fixed step 133 (bt = 1/60) and the flash is exactly that one step; on step 134 (the
 * ink-to-colour step) a lit slab read as a pale tan page (w3-24), so it stops there. Then the slab hides and the coin bed
 * and red velvet show. A/B (w3-23): under burst light 22 every tested glow on the slab (gold 1.1-2.4, amber 1.1-1.6)
 * reads cream or peach in the colour frames; with no glow it is a flat mustard sheet. Below 1.1: not tested.
 */
const MOUTH = { flash: 0.025, glow: 0.41 } as const;
const V_CAM = new Vector3();
const V_REL = new Vector3();

/**
 * Deterministic 5.5-second dopamine choreography for opening the Big Fat Treasure Chest.
 * Identical in playable mode (E/Click) and Trailer Mode (P).
 * No HUD chrome or banners during chest opening; the story beats play out through the chest, lighting, burst, ink beat,
 * and relic alone. The trailer end-card title bubble appears afterward via TrailerDirector / TitleCard.
 */
export class ChestFinaleSequence {
  private readonly engine: DemoEngine;
  private readonly chest: TreasureChest;
  private readonly dungeon: DungeonHandles;
  private readonly inkFilter: InkFilterEffect;
  private readonly bloom: BloomEffect;
  private readonly skeletons: SkeletonEntity[];

  private active = false;
  private clock = 0;
  private wobbleCount = 0;
  private lootBounceCooldown = 0;
  private lootBounceCount = 0;
  private inkBeatTriggered = false;
  private burstTriggered = false;
  /** The selective colour's post-burst release ran to its end (switched off). */
  private releaseDone = false;
  private relicTriggered = false;
  /** Relic clock (s since it appeared); keeps running after the sequence so the relic keeps facing the camera. */
  private relicClock = 0;
  private relicYaw = 0;
  /** Star-ray clock (s since the relic appeared; runs while it shows). */
  private rayClock = 0;
  /** End-card relic glow (current, target), 0..1. */
  private endCard = 0;
  private endCardTarget = 0;
  /** Finale light intensity this frame (the end card never dims it below its own rim level). */
  private lightNow = 0;

  constructor(
    engine: DemoEngine,
    chest: TreasureChest,
    dungeon: DungeonHandles,
    inkFilter: InkFilterEffect,
    bloom: BloomEffect,
    skeletons: SkeletonEntity[],
  ) {
    this.engine = engine;
    this.chest = chest;
    this.dungeon = dungeon;
    this.inkFilter = inkFilter;
    this.bloom = bloom;
    this.skeletons = skeletons;
    // debug handle for the capture harness (`chest.root.finale.setRelicEndCard(1)`); not part of the API
    Object.defineProperty(chest.root, 'finale', { value: this });
    // Dais tiers for the loot bounce (architecture exposes them on DungeonHandles; optional until it lands).
    const dais = (dungeon as DungeonHandles & { chestDais?: ChestDaisInfo }).chestDais;
    if (dais) chest.setDais(dais);
  }

  get isPlaying(): boolean {
    return this.active;
  }

  start(): void {
    if (this.active) return;
    this.reset();
    this.active = true;
    this.clock = 0;
    // No floor pulse here (agreed with architecture, M5): one gold pulse at the t 2.2 s burst only, which
    // architecture shapes into a soft warm disc on the dais (the old start pulse ran past the dais as a flat band).
    const cp = this.chest.root.position;
    this.engine.audio.emit('rune_pulse', { source: 'chest', x: cp.x, y: cp.y + 0.6, z: cp.z });
  }

  /**
   * Trailer end card hook: 0..1 eases the relic core and halo glow up (inside the 5.0 ceiling) and adds a dim warm rim
   * light, so the relic stays in colour through the ink filter's selective colour without the burst light. If the relic
   * is not up yet, it appears at its hover height. `reset()` clears it (instantly).
   */
  setRelicEndCard(k: number, opts: { instant?: boolean } = {}): void {
    this.endCardTarget = clamp(k, 0, 1);
    if (opts.instant) this.endCard = this.endCardTarget;
    if (this.endCardTarget > 0 && !this.chest.relic.visible) {
      this.relicTriggered = true;
      this.chest.relic.visible = true;
      this.chest.relic.position.y = END_CARD.hoverY;
    }
    this.applyEndCard();
  }

  /** World position of the relic (its core), e.g. to frame the end card. */
  relicWorldPosition(out: Vector3 = new Vector3()): Vector3 {
    return this.chest.relic.getGlobalPosition(out);
  }

  /** Relic glow and the rim light from the end-card weight (the finale's own light wins while it is brighter). */
  private applyEndCard(): void {
    this.chest.setRelicGlow(this.endCard);
    const rim = END_CARD.light * this.endCard;
    if (rim > 0 || !this.active) this.chest.setLight(Math.max(this.active ? this.lightNow : 0, rim));
  }

  reset(): void {
    this.active = false;
    this.lootBounceCooldown = 0;
    this.lootBounceCount = 0;
    this.endCard = 0;
    this.endCardTarget = 0;
    this.lightNow = 0;
    this.clock = 0;
    this.wobbleCount = 0;
    this.inkBeatTriggered = false;
    this.burstTriggered = false;
    this.releaseDone = false;
    this.relicTriggered = false;
    this.chest.reset();
    this.inkFilter.setInkMixOverride(null);
    this.inkFilter.setSelectiveColor(0, { instant: true });
    this.inkFilter.setSpeedLinesTarget(0);
    this.inkFilter.setWipe(1.2, 0, 0.5, 0.5, true);
    this.bloom.intensity = 0.6;
    this.relicClock = 0;
    this.relicYaw = 0;
    this.rayClock = 0;
    for (const sk of this.skeletons) sk.setCheerMode(false);
  }

  /**
   * Chest-burst light, all derived from the finale clock (deterministic): seam glow, god-ray intensity,
   * the finale-only point light and the ruby. Peaks are short so the frame keeps its darks.
   */
  private updateLight(t: number): void {
    const c = this.chest;
    let seam = 0;
    let rays = 0;
    let leak = 0;
    let mouth = 0;
    let light = 0;
    let trim = 0;
    let ruby = 1.1;
    if (t < 0.8) {
      const k = t / 0.8;
      seam = 0.35 * k;
      light = 2.5 * k;
      ruby = 1.1 + 0.3 * k;
    } else if (t < 1.6) {
      const wt = (t - 0.8) / 0.8;
      const hop = Math.abs(Math.sin(wt * Math.PI * 3));
      seam = 0.55 + 0.35 * wt + 0.3 * hop;
      leak = (0.5 + 0.6 * wt) * (0.5 + 0.5 * hop);
      light = 3 + 5 * wt + 3 * hop;
      ruby = 1.4 + 0.2 * hop;
    } else if (t < 2.2) {
      // the beat: the gold crests into the burst (seam, leak blades and light peak on the 2.2 s frame)
      const e = crest(t);
      seam = lerp(INK_BEAT.seam[0], INK_BEAT.seam[1], e);
      leak = lerp(INK_BEAT.leak[0], INK_BEAT.leak[1], e);
      light = lerp(INK_BEAT.light[0], INK_BEAT.light[1], e);
      trim = lerp(INK_BEAT.trim[0], INK_BEAT.trim[1], e);
      ruby = INK_BEAT.ruby;
    } else {
      const bt = t - 2.2;
      // seam slab: a short honey-gold flash on the burst frame(s), then hidden so the coin bed and velvet show
      seam = bt < MOUTH.flash ? MOUTH.glow : 0;
      // rays: fast swell, short peak, then a calm level
      const swell = clamp(bt / 0.18, 0, 1);
      rays = swell * (0.75 + 0.65 * Math.exp(-bt * 1.4));
      if (t > 4.6) rays *= 1 - 0.5 * clamp((t - 4.6) / 0.9, 0, 1);
      // mouth glow under the fountain: lower than the beams so the coins in it stay gold, not cream
      mouth = rays * 0.6;
      leak = 1.2 * Math.max(0, 1 - bt / 0.15);
      // light: burst then settle; zeroed by the end of the sequence
      light = 22 * Math.exp(-bt * 1.8) + 9 * swell;
      if (t > 4.5) light *= 1 - clamp((t - 4.5) / 1.0, 0, 1);
      ruby = 1.6 - 0.5 * clamp(bt / 1.5, 0, 1);
      trim = INK_BEAT.trim[1] * clamp(1 - (bt - INK_BEAT.trimHold) / INK_BEAT.trimFade, 0, 1);
    }
    c.setSeamGlow(seam);
    c.setRayIntensity(rays, leak, mouth, t);
    this.lightNow = light;
    c.setLight(light);
    c.setRubyGlow(ruby);
    c.setTrimGlow(trim);
  }

  /**
   * Relic yaw: a flourish spin that decelerates into facing the camera, then a gentle sway about that facing.
   * The relic's disc faces local +-Z, so yaw = the camera's bearing from the relic in chest space.
   */
  private updateRelicTurn(dt: number): void {
    this.relicClock += dt;
    const relic = this.chest.relic;
    this.engine.view3d.camera.getGlobalPosition(V_CAM);
    this.chest.root.toLocal(V_CAM, undefined, V_REL);
    const face = Math.atan2(V_REL.x - relic.position.x, V_REL.z - relic.position.z);
    // first frame: start on the facing, so the flourish ends square to the camera
    if (this.relicClock <= dt) this.relicYaw = face;
    this.relicYaw += (face - this.relicYaw) * (1 - Math.exp(-RELIC_TURN.follow * dt));
    const k = clamp(this.relicClock / RELIC_TURN.spinTime, 0, 1);
    const spin = (1 - k) ** 3 * Math.PI * 2 * RELIC_TURN.turns; // one turn that eases out to 0
    const swayIn = clamp((this.relicClock - RELIC_TURN.spinTime * 0.6) / 0.8, 0, 1);
    const sway = Math.sin((this.relicClock - RELIC_TURN.spinTime * 0.6) * RELIC_TURN.swayRate) * RELIC_TURN.sway * swayIn;
    relic.rotation.y = this.relicYaw + spin + sway;
  }

  /** Star-rays and end-card motes from the finale time `t` (sequence) or the end-card weight. */
  private updateRelicFx(dt: number, t: number | null): void {
    if (!(this.relicTriggered && this.chest.relic.visible)) {
      this.chest.setRelicRays(0, 0);
      this.chest.setEndCardMotes(0, 0);
      return;
    }
    this.rayClock += dt;
    const seq = t === null ? RELIC_FX.rayAfter : 1 - (1 - clamp((t - RELIC_FX.rayFrom) / RELIC_FX.rayIn, 0, 1)) ** 3;
    this.chest.setRelicRays(Math.max(seq, this.endCard), this.rayClock);
    this.chest.setEndCardMotes(this.endCard, this.rayClock);
  }

  update(dt: number): void {
    this.lootBounceCooldown = Math.max(0, this.lootBounceCooldown - dt);
    const chestPos = this.chest.root.position;
    this.chest.updateLoot(dt, (lx, ly, lz, speed, isGem, settled) => {
      if (this.lootBounceCooldown > 0 || this.lootBounceCount >= 28) return;
      if (speed < 1.2 && !settled) return;
      this.lootBounceCount++;
      this.lootBounceCooldown = speed >= 4.2 ? 0.044 : settled ? 0.072 : 0.056;
      this.engine.audio.emit('coin_bounce', {
        kind: isGem ? 'gem' : 'coin',
        impact: clamp(speed / 8.5, 0.28, 1.0),
        settled: settled ? 1 : 0,
        x: chestPos.x + lx,
        y: chestPos.y + ly,
        z: chestPos.z + lz,
      });
    });
    if (this.relicTriggered && this.chest.relic.visible) this.updateRelicTurn(dt);
    if (this.endCard > 0 || this.endCardTarget > 0) {
      this.endCard += (this.endCardTarget - this.endCard) * (1 - Math.exp(-END_CARD.rate * dt));
      if (Math.abs(this.endCardTarget - this.endCard) < 1e-3) this.endCard = this.endCardTarget;
      if (!this.active) {
        // after the sequence the relic keeps hovering (its bob runs on the finale clock)
        this.clock += dt;
        this.chest.relic.position.y = END_CARD.hoverY + Math.sin(this.clock * END_CARD.bobRate) * END_CARD.bob;
      }
    }
    if (!this.active) {
      if (this.endCard > 0 || this.endCardTarget > 0) this.applyEndCard();
      this.updateRelicFx(dt, null);
      return;
    }

    this.clock += dt;
    const t = this.clock;
    this.updateRelicFx(dt, t);

    // 0.0 - 0.8s: Anticipation squash + golden seam glow
    if (t < 0.8) {
      const k = clamp(t / 0.8, 0, 1);
      this.chest.bodyGroup.scale.set(1 + k * 0.08, 1 - k * 0.12, 1 + k * 0.08);
      // the lid strains against the clasp: a sliver of gold light escapes at the seam
      this.chest.lidPivot.rotation.x = -0.02 * k;
    }

    // 0.8 - 1.6s: Triple escalating wobble + ink dust puffs
    if (t >= 0.8 && t < 1.6) {
      const wt = (t - 0.8) / 0.8;
      const stepIdx = Math.floor(wt * 3) + 1;
      if (stepIdx > this.wobbleCount) {
        this.wobbleCount = stepIdx;
        this.chest.dustPuffs.spawn(8, { position: { x: 0, y: 0.2, z: 0 } });
        const cp = this.chest.root.position;
        this.engine.audio.emit('chest_wobble', { step: stepIdx, x: cp.x, y: cp.y + 0.65, z: cp.z });
      }
      const wob = Math.sin(wt * Math.PI * 6) * (0.08 + wt * 0.1);
      this.chest.bodyGroup.rotation.z = wob;
      this.chest.bodyGroup.position.y = Math.abs(Math.sin(wt * Math.PI * 3)) * 0.16;
      // lid chatters open a little more on every hop, puffing light out of the seam
      this.chest.lidPivot.rotation.x = -(0.025 + (0.04 + wt * 0.06) * Math.abs(Math.sin(wt * Math.PI * 3)));
    }

    // 1.6 - 2.2s: tension freeze; the ink beat snaps in for the last ~0.35 s
    if (t >= 1.6 && t < 2.2) {
      if (!this.inkBeatTriggered && t >= INK_BEAT.start) {
        this.inkBeatTriggered = true;
        this.inkFilter.setInkMixOverride(0.92);
        this.inkFilter.setSelectiveColor(1, { threshold: INK_BEAT.threshold, instant: true });
        this.inkFilter.setSpeedLinesTarget(INK_BEAT.speedLines);
      }
      // a wider bloom halo around the seam passes the selective knee, so the gold reads as a glow, not a hairline; it
      // grows with the crest
      if (this.inkBeatTriggered) this.bloom.intensity = lerp(INK_BEAT.bloom[0], INK_BEAT.bloom[1], crest(t));
      this.chest.bodyGroup.rotation.z = 0;
      this.chest.bodyGroup.position.y = 0;
      this.chest.lidPivot.rotation.x = -0.06;
    }

    // 2.2 - 2.8s: THE GOLDEN BURST!
    if (t >= 2.2) {
      if (!this.burstTriggered) {
        this.burstTriggered = true;
        const cp = this.chest.root.position;
        this.engine.audio.emit('chest_open', { x: cp.x, y: cp.y + 0.85, z: cp.z });
        this.inkFilter.setInkMixOverride(null);
        // the selective colour is NOT switched off here: the radial wipe restarts from 0 on this frame, so an instant
        // off left the first burst frames all ink with no gold (the 2.2 s gap). It releases below; reset() and the
        // trailer still switch it off instantly.
        this.inkFilter.setSpeedLinesTarget(0);
        this.inkFilter.setWipe(0.0, 1, 0.5, 0.48, true);
        this.inkFilter.setWipe(1.35, 1, 0.5, 0.48, false);
        this.inkFilter.pulseSpeedLines(0.7);
        this.bloom.intensity = 1.05;
        this.chest.burstLoot(2026);
        this.lootBounceCooldown = 0;
        this.lootBounceCount = 0;
        this.engine.audio.emit('coin_bounce', {
          kind: 'spill',
          x: cp.x,
          y: cp.y + 0.92,
          z: cp.z + 0.25,
        });
        this.dungeon.triggerRunePulse(this.chest.root.position, 1);
        for (const sk of this.skeletons) sk.setCheerMode(true);
      }

      // selective-colour release: slower than the ink ease (k 9), so keyed gold stays in colour while the ink leaves
      const rel = t - 2.2;
      if (rel < INK_BEAT.release) {
        this.inkFilter.setSelectiveColor(Math.exp(-rel * INK_BEAT.releaseRate), { instant: true });
      } else if (!this.releaseDone) {
        this.releaseDone = true;
        this.inkFilter.setSelectiveColor(0, { instant: true });
      }

      const openT = clamp((t - 2.2) / 0.45, 0, 1);
      this.chest.lidPivot.rotation.x = -easeOutBack(openT) * 1.95;
      this.chest.bodyGroup.scale.set(
        lerp(1.12, 1.0, openT),
        lerp(0.88, 1.0, openT),
        lerp(1.12, 1.0, openT),
      );
      this.bloom.intensity = lerp(this.bloom.intensity, 0.65, 1 - Math.exp(-3 * dt));
      this.chest.godRays.rotation.y += dt * 0.6;
    }

    // 2.8 - 4.5s: Sun-Crest Relic rises
    if (t >= 2.8) {
      if (!this.relicTriggered) {
        this.relicTriggered = true;
        this.chest.relic.visible = true;
        const cp = this.chest.root.position;
        this.engine.audio.emit('relic_fanfare', { x: cp.x, y: cp.y + 1.85, z: cp.z });
      }
      const rt = clamp((t - 2.8) / 0.9, 0, 1);
      this.chest.relic.position.y = lerp(1.1, 1.85, easeOutBack(rt)) + Math.sin(t * 3.5) * 0.08;
    }

    this.updateLight(t);
    if (this.endCard > 0) this.applyEndCard();

    // 4.5 - 5.5s: settle (the light fades in updateLight); the sequence ends at 5.5 s
    if (t >= 5.5) {
      this.chest.setLight(0);
      this.active = false;
    }
  }
}
