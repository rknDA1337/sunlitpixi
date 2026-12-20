import type { SoundCueId } from '../../../engine/AudioHooks';
import { RUNE_GLOW, type RuneTileKey } from '../../../look/pbr/dngRune';
import { RUNE_WALL, type RuneAlcove } from './runeAlcove';
import { createRuneSparks, runeSwipeReward } from './runeSparks';

/**
 * Vault of the Solar Wyrm 11.0s Reveal Choreography (Wave 16).
 *
 * Timeline (deterministic under `__sunlit.advance`, zero late shaders):
 *   0.0 - 1.8s : Celestial Lock (orrery rings lock & iris shrinks, AudioHooks 'vault_lock')
 *   1.0 - 2.8s : Halo Ascent (brackets retract, rings tilt smoothly into overhead halo)
 *   1.8 - 4.0s : Ancient Doors Part (heavy sculpted doors grind into pockets, subtle tremor, shaft & lights ramp)
 *   2.8 - 4.6s : Sanctuary Awakens (gold conduits race inward, 4 braziers ignite, Mirror-Well & Solar-Wyrm Heart rise)
 *   4.2 - 7.4s : Word of Power Ignites (motes stream from chest -> curved Wyrm Wall, runes climb stone, AudioHooks 'vault_word_power')
 *   7.4 - 9.4s : Dragon-Power Absorption Climax (t=7.45s: InkBurst shockwave + speed lines + FOV swell + rune pulse + 12 ribbons)
 *   9.4 - 11.0s: Settled Sovereign Sanctuary (ambient golden embers, breathing Word Wall, empowered Solar-Wyrm Slash armed!)
 */
export interface RuneWallEffects {
  onClimax?: (heartWorldPos: [number, number, number]) => void;
  onPulse?: (heartWorldPos: [number, number, number]) => void;
  onSpeedLines?: (strength: number) => void;
  onFovBoost?: (deg: number) => void;
  onClearFx?: () => void;
  onAudioCue?: (cue: SoundCueId, detail?: Record<string, number | string>) => void;
}

export interface RuneWallSequence {
  trigger(o?: { showcase?: boolean }): void;
  reset(): void;
  readonly isOpen: boolean;
  readonly started: boolean;
  /** True after free-play Dragon-Power absorption completes (arms boosted Solar-Wyrm Slash). */
  isEmpowered(): boolean;
  /** Damped camera shake amplitude (0 when settled/closed). */
  readonly cameraTremor: number;
  setClue(on: boolean): void;
  update(dt: number): void;
  seek(t: number): void;
}

const END = 11.0;
const ss = (a: number, b: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

const IGNITE: Record<RuneTileKey, [number, number]> = {
  clue: [1.8, 2.8],
  line: [1.8, 3.0],
  left: [4.2, 5.8],
  right: [4.6, 6.2],
  centre: [5.2, 7.4],
};

const CLUE_HINT = 0.35;
const WASH_RES = 3.8;
const WASH_KEEP = 0.35;
const HINTED: RuneTileKey[] = ['clue', 'line'];

export function createRuneWallSequence(a: RuneAlcove, fx: RuneWallEffects = {}): RuneWallSequence {
  let t = -1;
  let clue = false;
  let reward = false;
  let livePlay = false; // audio/one-shot climax FX only when advancing naturally, not static seek/reset
  let firedLock = false;
  let firedDoors = false;
  let firedBrazier1 = false;
  let firedBrazier2 = false;
  let firedWord = false;
  let firedClimax = false;
  let tremor = 0;

  const sparks = createRuneSparks();
  const arm = (): void => {
    runeSwipeReward.fire = reward && t >= 7.6 ? sparks.fire : null;
  };

  const pose = (): void => {
    if (t < 0) {
      tremor = 0;
      fx.onFovBoost?.(0);
      a.setDoor(0);
      a.setIris(0);
      a.setOrreryHalo(0, 0);
      a.setVaultLights(0, 0, 0, 0, 0, 0);
      a.setWarm(0);
      a.setHeart(0, 0);
      for (const k of Object.keys(IGNITE) as RuneTileKey[]) {
        const hint = clue && HINTED.includes(k);
        a.setReveal(k, { fill: hint ? 1.15 : 0, hot: 0, level: hint ? CLUE_HINT : 0 });
      }
      a.setClue(clue);
      a.setRibbons(-1, -1);
      a.setWash(0, 0, 0);
      a.setCap(RUNE_GLOW.cap);
      a.setPulse(0);
      a.commit();
      return;
    }

    a.setIris(ss(0.1, 1.1, t));
    a.setOrreryHalo(ss(0.2, 1.5, t), ss(1.0, 2.8, t));
    a.setDoor(ss(1.8, 4.0, t));
    a.setClue(true);

    // Smoothly ramp Vault lighting, conduits, braziers, volumetric shaft & levitating Heart
    const litK = ss(1.8, 3.6, t);
    const conduitK = ss(2.2, 3.8, t) * (1.25 - 0.30 * ss(9.0, END, t));
    const frontFlameK = ss(2.8, 3.3, t) * (1.25 - 0.20 * ss(9.0, END, t));
    const rearFlameK = ss(3.8, 4.3, t) * (1.25 - 0.20 * ss(9.0, END, t));
    const climaxBoost = Math.exp(-(((t - 7.55) / 0.45) ** 2));
    const shaftK = ss(2.2, 5.2, t) * (0.9 + 0.55 * climaxBoost);
    const sceneKeyK = ss(2.0, 4.4, t) * (1.0 + 1.1 * climaxBoost);
    a.setVaultLights(litK, conduitK, frontFlameK, rearFlameK, shaftK, sceneKeyK);

    const heartRise = ss(3.2, 5.4, t);
    a.setHeart(heartRise, t);

    // Breath & glyph ignition
    const level = 1 - (1 - RUNE_GLOW.settled) * ss(8.2, END, t);
    const surge = Math.exp(-(((t - 7.5) / 0.16) ** 2));
    for (const k of Object.keys(IGNITE) as RuneTileKey[]) {
      const [s0, s1] = IGNITE[k];
      const f = Math.min(1, Math.max(0, (t - s0) / (s1 - s0)));
      if (HINTED.includes(k)) {
        a.setReveal(k, { fill: 1.15, hot: f > 0 && f < 1 ? 1 : 0, level: CLUE_HINT + (level - CLUE_HINT) * ss(s0, s1, t) });
        continue;
      }
      a.setReveal(k, {
        fill: f * 1.15,
        hot: f > 0 && f < 1 ? 1 : 0,
        level: t >= s0 ? level * (1 + (k === 'centre' ? 0.55 : 0.35) * surge) : 0,
      });
    }
    a.setCap(RUNE_GLOW.cap + 0.95 * surge);
    const breath = t >= 7.5 ? 0.5 + 0.5 * Math.sin((t - 7.5) * 1.8) : 0;
    a.setPulse(breath);
    a.setWarm(ss(4.6, 7.4, t) * (1 + 0.45 * surge) * (1 - 0.3 * ss(9.0, END, t)));

    // Ribbons & Motes
    a.setRibbons(t >= 7.4 ? t - 7.4 : -1, t >= 3.8 && t < 7.4 ? (t - 3.8) / 3.6 : -1);

    // Gold wash shockwave & warm amber stone bounce
    const wr = 9.5 * ss(7.4, 8.8, t);
    a.setWash(
      wr,
      wr > 0 ? 1 - ss(8.2, 9.1, t) : 0,
      WASH_RES * ss(7.5, 9.0, t) * (1 - (1 - WASH_KEEP) * ss(9.0, END, t)),
    );

    // Camera tremor & FOV breath
    const doorTremor = ss(1.8, 2.1, t) * (1 - ss(3.7, 4.1, t)) * 0.018;
    const climaxTremor = Math.exp(-(((t - 7.55) / 0.35) ** 2)) * 0.024;
    tremor = t < 9.5 ? doorTremor + climaxTremor : 0;
    fx.onFovBoost?.(5.5 * Math.exp(-(((t - 7.7) / 0.55) ** 2)));

    a.commit();
  };

  if (RUNE_WALL.openAtBoot) {
    t = END;
    pose();
  }

  return {
    trigger(o) {
      if (t >= 0) return;
      void o;
      t = 0;
      reward = true;
      livePlay = true;
      firedLock = false;
      firedDoors = false;
      firedBrazier1 = false;
      firedBrazier2 = false;
      firedWord = false;
      firedClimax = false;
      pose();
    },
    reset() {
      t = RUNE_WALL.openAtBoot ? END : -1;
      clue = false;
      reward = false;
      livePlay = false;
      firedLock = false;
      firedDoors = false;
      firedBrazier1 = false;
      firedBrazier2 = false;
      firedWord = false;
      firedClimax = false;
      tremor = 0;
      fx.onFovBoost?.(0);
      fx.onClearFx?.();
      arm();
      pose();
    },
    get isOpen() {
      return t >= 3.4;
    },
    get started() {
      return t >= 0;
    },
    isEmpowered() {
      return reward && t >= 7.6;
    },
    get cameraTremor() {
      return tremor;
    },
    setClue(on) {
      if (clue === on) return;
      clue = on;
      if (t < 0) pose();
    },
    update(dt) {
      sparks.tick(dt);
      if (t >= 0 && t < END) {
        t = Math.min(END, t + dt);
        pose();
        if (livePlay) {
          const posDetail = (p: readonly [number, number, number]) => ({ x: p[0], y: p[1], z: p[2] });
          if (!firedLock && t >= 0.15) { firedLock = true; fx.onAudioCue?.('vault_lock', posDetail(a.audioAnchors.lock)); }
          if (!firedDoors && t >= 1.8) { firedDoors = true; fx.onAudioCue?.('vault_doors', posDetail(a.audioAnchors.doors)); }
          if (!firedBrazier1 && t >= 2.8) { firedBrazier1 = true; fx.onAudioCue?.('vault_brazier', posDetail(a.audioAnchors.frontBraziers)); }
          if (!firedBrazier2 && t >= 3.8) { firedBrazier2 = true; fx.onAudioCue?.('vault_brazier', posDetail(a.audioAnchors.rearBraziers)); }
          if (!firedWord && t >= 4.5) { firedWord = true; fx.onAudioCue?.('vault_word_power', posDetail(a.audioAnchors.wordWall)); }
          if (!firedClimax && t >= 7.45) {
            firedClimax = true;
            fx.onClimax?.(a.heartWorldPos);
            fx.onPulse?.(a.heartWorldPos);
            fx.onAudioCue?.('rune_pulse', { source: 'vault', ...posDetail(a.heartWorldPos) });
            fx.onSpeedLines?.(0.45);
          }
        }
      }
      arm();
    },
    seek(x) {
      livePlay = false;
      t = x;
      fx.onClearFx?.();
      pose();
      arm();
    },
  };
}
