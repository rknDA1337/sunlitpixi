/**
 * Typed audio cue identifiers emitted at gameplay and trailer beats.
 * AudioHooks is intentionally silent in v1 (no Web Audio synth) while
 * providing clean hooks to attach real audio packs later.
 */
export type SoundCueId =
  | 'wind_gust'
  | 'ink_wipe'
  | 'footstep_grass'
  | 'footstep_stone'
  | 'swipe'
  | 'skeleton_alert'
  | 'skeleton_scatter'
  | 'skeleton_reassemble'
  | 'skeleton_step'
  | 'snail_tuck'
  | 'sparkle_pickup'
  | 'portal_cross'
  | 'rune_pulse'
  | 'chest_wobble'
  | 'chest_open'
  | 'coin_bounce'
  | 'relic_fanfare'
  | 'vault_lock'
  | 'vault_doors'
  | 'vault_brazier'
  | 'vault_word_power'
  | 'vault_empowered_swipe';

export interface SoundCueEvent {
  cue: SoundCueId;
  time: number;
  detail?: Record<string, number | string>;
}

export type SoundCueListener = (event: SoundCueEvent) => void;

/** Silent typed audio-cue event bus with optional future AudioPack loader stub. */
export class AudioHooks {
  private readonly listeners = new Set<SoundCueListener>();
  private manifest: Record<string, string> | null = null;

  emit(cue: SoundCueId, detail?: Record<string, number | string>): void {
    const event: SoundCueEvent = { cue, time: performance.now(), detail };
    for (const fn of this.listeners) {
      fn(event);
    }
  }

  onCue(listener: SoundCueListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Reserved hook for loading external audio files in a future version. */
  async loadAudioPack(manifest: Record<string, string>): Promise<void> {
    this.manifest = { ...manifest };
  }

  getAudioManifest(): Record<string, string> | null {
    return this.manifest;
  }

  destroy(): void {
    this.listeners.clear();
  }
}
