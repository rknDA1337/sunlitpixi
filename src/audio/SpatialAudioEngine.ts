import { Matrix4, type Camera3D } from '@pixi/3d';
import type { SoundCueEvent, SoundCueId } from '../engine/AudioHooks';
import { whenDungeonReady } from '../engine/bootCompile';
import type { DemoEngine, WorldZone } from '../engine/DemoEngine';
import { clamp, lerp, smoothstep } from '../engine/mathUtils';
import type { DungeonHandles } from '../world/DungeonWorld';
import { DUNGEON_ORIGIN } from '../world/DungeonWorld';
import { CAMP_SITE, PORTAL_SITE, SPRING_SITE, STREAM_COURSE, WINDMILL_SITE } from '../world/meadow/layout';
import { sampleMeadowHeight } from '../world/Heightfield';
import { NAVE } from '../world/dungeon/nave/naveKit';
import {
  AMBIENCE_PATHS,
  BIRD_CHIRP_PATHS,
  CHAIN_PATHS,
  COIN_SPILL_PATH,
  CUE_PATHS,
  DRIP_PATHS,
  FOOTSTEP_PATHS,
  GEM_BOUNCE_PATHS,
  GULL_PATHS,
  IR_PATHS,
  JUMP_PATHS,
  MUSIC_PATHS,
  PORTAL_PATHS,
  WHEAT_OVERLAY_PATHS,
  audioUrl,
} from './audioCatalog';
import {
  classifyAcousticRoom,
  classifyFootstepSurface,
  nearestDungeonBrazier,
  sampleRimExposure,
  sampleStreamRibbon,
  sampleTreeBirdContext,
  type AcousticRoom,
  type FootstepSurface,
  type TreeCanopySample,
  type Vec3Like,
} from './surfaces';

export interface SpatialAudioState {
  ready: boolean;
  soundEnabled: boolean;
  musicEnabled: boolean;
  room: AcousticRoom;
  surface: FootstepSurface;
}

interface LoopChannel {
  gain: GainNode;
  panner?: PannerNode;
}

interface CueSpatialProfile {
  gain: number;
  refDistance: number;
  rolloffFactor: number;
  maxDistance: number;
  wetScale: number;
  pitchJitter: number;
}

const _camWorld = new Matrix4();
const VALID_SURFACES = new Set<string>(['grass', 'wheat', 'stone', 'dirt', 'water', 'metal', 'glass']);

const SURFACE_GAIN_MULT: Record<FootstepSurface, number> = {
  grass: 0.92,
  wheat: 0.94,
  stone: 0.88,
  dirt: 0.90,
  water: 1.06,
  metal: 0.94,
  glass: 0.96,
};

const CUE_PROFILES: Partial<Record<SoundCueId, CueSpatialProfile>> = {
  swipe: { gain: 0.78, refDistance: 2.0, rolloffFactor: 1.0, maxDistance: 24, wetScale: 0.55, pitchJitter: 0.05 },
  vault_empowered_swipe: { gain: 0.92, refDistance: 3.0, rolloffFactor: 0.9, maxDistance: 36, wetScale: 0.75, pitchJitter: 0.03 },
  ink_wipe: { gain: 0.72, refDistance: 2.0, rolloffFactor: 1.0, maxDistance: 24, wetScale: 0.0, pitchJitter: 0.03 },
  skeleton_alert: { gain: 0.82, refDistance: 3.2, rolloffFactor: 1.25, maxDistance: 34, wetScale: 1.0, pitchJitter: 0.07 },
  skeleton_scatter: { gain: 0.96, refDistance: 4.0, rolloffFactor: 1.1, maxDistance: 40, wetScale: 1.0, pitchJitter: 0.06 },
  skeleton_reassemble: { gain: 0.86, refDistance: 3.5, rolloffFactor: 1.15, maxDistance: 36, wetScale: 0.95, pitchJitter: 0.05 },
  skeleton_step: { gain: 0.54, refDistance: 3.2, rolloffFactor: 1.3, maxDistance: 26, wetScale: 0.92, pitchJitter: 0.09 },
  snail_tuck: { gain: 0.84, refDistance: 2.6, rolloffFactor: 1.3, maxDistance: 26, wetScale: 0.85, pitchJitter: 0.06 },
  sparkle_pickup: { gain: 0.68, refDistance: 2.5, rolloffFactor: 1.1, maxDistance: 20, wetScale: 0.75, pitchJitter: 0.08 },
  rune_pulse: { gain: 0.78, refDistance: 5.5, rolloffFactor: 0.9, maxDistance: 48, wetScale: 0.90, pitchJitter: 0.04 },
  chest_wobble: { gain: 0.82, refDistance: 4.5, rolloffFactor: 1.0, maxDistance: 36, wetScale: 0.85, pitchJitter: 0.03 },
  chest_open: { gain: 0.94, refDistance: 5.5, rolloffFactor: 0.9, maxDistance: 44, wetScale: 0.82, pitchJitter: 0.02 },
  coin_bounce: { gain: 0.88, refDistance: 5.5, rolloffFactor: 0.95, maxDistance: 36, wetScale: 0.90, pitchJitter: 0.09 },
  relic_fanfare: { gain: 0.86, refDistance: 8.0, rolloffFactor: 0.65, maxDistance: 55, wetScale: 0.65, pitchJitter: 0.01 },
  vault_lock: { gain: 0.90, refDistance: 6.0, rolloffFactor: 0.9, maxDistance: 45, wetScale: 0.88, pitchJitter: 0.02 },
  vault_doors: { gain: 0.96, refDistance: 7.5, rolloffFactor: 0.85, maxDistance: 55, wetScale: 0.95, pitchJitter: 0.02 },
  vault_brazier: { gain: 0.86, refDistance: 6.5, rolloffFactor: 1.0, maxDistance: 48, wetScale: 0.95, pitchJitter: 0.05 },
  vault_word_power: { gain: 0.92, refDistance: 9.0, rolloffFactor: 0.72, maxDistance: 60, wetScale: 0.72, pitchJitter: 0.01 },
};

const DEFAULT_CUE_PROFILE: CueSpatialProfile = {
  gain: 0.84,
  refDistance: 4.0,
  rolloffFactor: 1.1,
  maxDistance: 40,
  wetScale: 0.85,
  pitchJitter: 0.05,
};

const OPENING_MEADOW_PATHS: readonly string[] = [
  AMBIENCE_PATHS.meadowWind,
  AMBIENCE_PATHS.meadowGustLeaves,
  AMBIENCE_PATHS.meadowRimWind,
  AMBIENCE_PATHS.meadowWaterfall,
  AMBIENCE_PATHS.meadowStream,
  AMBIENCE_PATHS.meadowStreamBed,
  AMBIENCE_PATHS.meadowBirds,
  AMBIENCE_PATHS.meadowBirdsCanopy,
];

function setPannerPosition(panner: PannerNode, x: number, y: number, z: number, now: number, rampS = 0): void {
  if (panner.positionX) {
    if (rampS > 0) {
      panner.positionX.setTargetAtTime(x, now, rampS);
      panner.positionY.setTargetAtTime(y, now, rampS);
      panner.positionZ.setTargetAtTime(z, now, rampS);
    } else {
      panner.positionX.setValueAtTime(x, now);
      panner.positionY.setValueAtTime(y, now);
      panner.positionZ.setValueAtTime(z, now);
    }
  } else {
    panner.setPosition(x, y, z);
  }
}

function extractDetailPos(detail?: Record<string, number | string>): Vec3Like | null {
  if (!detail) return null;
  const { x, y, z } = detail;
  if (typeof x === 'number' && typeof y === 'number' && typeof z === 'number' && Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
    return { x, y, z };
  }
  return null;
}

/**
 * Full Web Audio spatial engine for Sunlit Ink.
 *
 * - Strictly zero Web Audio allocations until the first real user gesture so headless capture runs stay silent/untouched.
 * - Sound ON by default (activates on unlock); Optional Music OFF by default (M hotkey / HUD button).
 * - Outdoor world runs strictly dry (0% reverb); Dungeon crossfades smoothly between Vestibule (1.20s) and Crystal Nave (2.65s) stone IRs.
 * - World-anchored gameplay cues route through 3D HRTF PannerNodes with distance air-damping and continuous indoor wet sends.
 */
export class SpatialAudioEngine {
  private readonly engine: DemoEngine;
  private readonly dungeon: DungeonHandles;

  private ctx: AudioContext | null = null;
  private unlockPromise: Promise<void> | null = null;
  private ready = false;
  private destroyed = false;

  private soundEnabled = true;
  private musicEnabled = false;
  private tabHidden = typeof document !== 'undefined' ? document.hidden : false;

  private masterGain!: GainNode;
  private outdoorFilter!: BiquadFilterNode;
  private outdoorGain!: GainNode;
  private waterfallFilter!: BiquadFilterNode;
  private indoorDryGain!: GainNode;
  private wetSendVestibule!: GainNode;
  private convolverVestibule!: ConvolverNode;
  private wetSendCathedral!: GainNode;
  private convolverCathedral!: ConvolverNode;
  private portalGain!: GainNode;

  private musicMeadowGain: GainNode | null = null;
  private musicDungeonGain: GainNode | null = null;
  private musicLoading: Promise<void> | null = null;

  private readonly buffers = new Map<string, AudioBuffer>();
  private readonly loading = new Map<string, Promise<AudioBuffer>>();
  private readonly loops = new Map<string, LoopChannel>();
  private readonly lastPicked = new Map<string, string>();
  private readonly stateListeners = new Set<(s: SpatialAudioState) => void>();

  private activeRoom: AcousticRoom = 'meadow';
  private activeSurface: FootstepSurface = 'grass';
  private activeZone: WorldZone = 'meadow';
  private stepPanSign = 1;
  private gustBoost = 0;
  private dripTimer = 1.6;
  private chainTimer = 11.0;
  private gullTimer = 3.8;
  private birdChirpTimer = 1.8;
  private portalHoldUntil = 0;
  private activePortalSweep: { panner: PannerNode; startTime: number; duration: number; enter: boolean } | null = null;
  private hasPrevCam = false;
  private readonly prevCamPos: Vec3Like = { x: 0, y: 2, z: 34 };

  private readonly camPos: Vec3Like = { x: 0, y: 2, z: 34 };
  private readonly camFwd: Vec3Like = { x: 0, y: 0, z: -1 };
  private readonly camUp: Vec3Like = { x: 0, y: 1, z: 0 };
  private readonly camRight: Vec3Like = { x: 1, y: 0, z: 0 };

  private readonly portalArchPos: Vec3Like;

  private readonly unsubCue: () => void;
  private readonly onGestureBound: () => void;
  private readonly onVisibilityBound: () => void;

  constructor(engine: DemoEngine, dungeon: DungeonHandles) {
    this.engine = engine;
    this.dungeon = dungeon;
    this.portalArchPos = {
      x: PORTAL_SITE.x,
      y: sampleMeadowHeight(PORTAL_SITE.x, PORTAL_SITE.z) + 2.2,
      z: PORTAL_SITE.z + 0.05,
    };
    this.unsubCue = engine.audio.onCue((ev) => this.handleCue(ev));

    this.onGestureBound = () => {
      if (!this.destroyed) void this.unlock();
    };
    this.onVisibilityBound = () => {
      this.tabHidden = document.hidden;
      this.syncMasterMute();
    };

    window.addEventListener('pointerdown', this.onGestureBound, { capture: true, passive: true });
    window.addEventListener('keydown', this.onGestureBound, { capture: true, passive: true });
    document.addEventListener('visibilitychange', this.onVisibilityBound);
  }

  onStateChange(listener: (state: SpatialAudioState) => void): () => void {
    this.stateListeners.add(listener);
    listener(this.getState());
    return () => this.stateListeners.delete(listener);
  }

  getState(): SpatialAudioState {
    return {
      ready: this.ready,
      soundEnabled: this.soundEnabled,
      musicEnabled: this.musicEnabled,
      room: this.activeRoom,
      surface: this.activeSurface,
    };
  }

  readonly debugApi = {
    getState: () => this.getState(),
    unlock: () => this.unlock(),
    toggleMute: () => this.toggleMute(),
    toggleMusic: () => this.toggleMusic(),
    getDiagnostics: () => {
      const loops: Record<string, number> = {};
      for (const [k, ch] of this.loops) {
        loops[k] = Number(ch.gain.gain.value.toFixed(3));
      }
      return {
        ...this.getState(),
        ctxState: this.ctx?.state ?? 'uninitialized',
        bufferCount: this.buffers.size,
        outdoorGain: this.outdoorGain ? Number(this.outdoorGain.gain.value.toFixed(3)) : 0,
        outdoorLpfHz: this.outdoorFilter ? Math.round(this.outdoorFilter.frequency.value) : 0,
        waterfallLpfHz: this.waterfallFilter ? Math.round(this.waterfallFilter.frequency.value) : 0,
        wetVestibule: this.wetSendVestibule ? Number(this.wetSendVestibule.gain.value.toFixed(3)) : 0,
        wetCathedral: this.wetSendCathedral ? Number(this.wetSendCathedral.gain.value.toFixed(3)) : 0,
        loops,
      };
    },
  };

  private notifyState(): void {
    const snap = this.getState();
    for (const fn of this.stateListeners) fn(snap);
  }

  private detachGestureListeners(): void {
    window.removeEventListener('pointerdown', this.onGestureBound, true);
    window.removeEventListener('keydown', this.onGestureBound, true);
  }

  async unlock(): Promise<void> {
    if (this.destroyed) return;
    if (this.unlockPromise) {
      if (this.ctx?.state === 'suspended') {
        await Promise.race([
          this.ctx.resume().then(() => {
            if (this.ctx?.state === 'running') this.detachGestureListeners();
          }).catch(() => {}),
          this.yieldGap(120),
        ]);
      } else if (this.ctx?.state === 'running') {
        this.detachGestureListeners();
      }
      return this.unlockPromise;
    }

    this.unlockPromise = (async () => {
      const AC =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AC) return;

      const ctx = new AC({ latencyHint: 'interactive' });
      this.ctx = ctx;
      if (ctx.state === 'suspended') {
        await Promise.race([ctx.resume().catch(() => {}), this.yieldGap(120)]);
      }
      this.buildGraph(ctx);
      await this.preloadOpening();
      if (this.destroyed) return;

      this.startAmbientLoops();
      this.ready = true;
      this.syncMasterMute(true);
      this.updateMusicBalance(0.4);
      this.notifyState();

      // Remove gesture listeners once active & running; keep them if autoplay was suspended so first interaction resumes it.
      if (ctx.state === 'running') {
        this.detachGestureListeners();
      }
      void this.preloadDeferredCore();
    })();

    return this.unlockPromise;
  }

  async toggleMute(): Promise<boolean> {
    this.soundEnabled = !this.soundEnabled;
    if (this.soundEnabled && !this.unlockPromise) {
      await this.unlock();
    } else {
      this.syncMasterMute();
    }
    this.notifyState();
    return this.soundEnabled;
  }

  async toggleMusic(): Promise<boolean> {
    this.musicEnabled = !this.musicEnabled;
    this.notifyState();
    if (!this.unlockPromise) {
      await this.unlock();
    }
    if (this.musicEnabled && !this.musicMeadowGain && !this.musicLoading && this.ctx) {
      this.musicLoading = this.loadAndStartMusic();
      await this.musicLoading;
    }
    this.updateMusicBalance(this.musicEnabled ? 1.8 : 0.9);
    return this.musicEnabled;
  }

  private syncMasterMute(instant = false): void {
    if (!this.ctx || !this.masterGain) return;
    const t = this.ctx.currentTime;
    const active = this.soundEnabled && !this.tabHidden;
    const target = active ? 0.92 : 0.0;
    if (instant) {
      this.masterGain.gain.setValueAtTime(target, t);
    } else {
      this.masterGain.gain.setTargetAtTime(target, t, 0.025);
    }
  }

  private buildGraph(c: AudioContext): void {
    this.masterGain = c.createGain();
    this.masterGain.gain.value = 0.0;

    const compressor = c.createDynamicsCompressor();
    compressor.threshold.value = -3;
    compressor.knee.value = 6;
    compressor.ratio.value = 8;
    compressor.attack.value = 0.003;
    compressor.release.value = 0.15;
    this.masterGain.connect(compressor).connect(c.destination);

    // Outdoor dry bus (0% reverb send)
    this.outdoorFilter = c.createBiquadFilter();
    this.outdoorFilter.type = 'lowpass';
    this.outdoorFilter.frequency.value = 20000;
    this.outdoorFilter.Q.value = 0.65;

    this.outdoorGain = c.createGain();
    this.outdoorGain.gain.value = 1.0;
    this.outdoorFilter.connect(this.outdoorGain).connect(this.masterGain);

    this.waterfallFilter = c.createBiquadFilter();
    this.waterfallFilter.type = 'lowpass';
    this.waterfallFilter.frequency.value = 5000;
    this.waterfallFilter.connect(this.outdoorFilter);

    // Indoor dry + Vestibule/Cathedral Convolver sends
    this.indoorDryGain = c.createGain();
    this.indoorDryGain.gain.value = 1.0;
    this.indoorDryGain.connect(this.masterGain);

    this.wetSendVestibule = c.createGain();
    this.wetSendVestibule.gain.value = 0.0;
    this.convolverVestibule = c.createConvolver();
    this.wetSendVestibule.connect(this.convolverVestibule).connect(this.masterGain);

    this.wetSendCathedral = c.createGain();
    this.wetSendCathedral.gain.value = 0.0;
    this.convolverCathedral = c.createConvolver();
    this.wetSendCathedral.connect(this.convolverCathedral).connect(this.masterGain);

    this.portalGain = c.createGain();
    this.portalGain.gain.value = 0.94;
    this.portalGain.connect(this.masterGain);
  }

  private loadBuffer(relPath: string): Promise<AudioBuffer> {
    const existing = this.buffers.get(relPath);
    if (existing) return Promise.resolve(existing);
    const inflight = this.loading.get(relPath);
    if (inflight) return inflight;

    const p = (async () => {
      const res = await fetch(audioUrl(relPath));
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${relPath}`);
      const ab = await res.arrayBuffer();
      if (!this.ctx) throw new Error('AudioContext closed');
      const buf = await this.ctx.decodeAudioData(ab);
      this.buffers.set(relPath, buf);
      this.loading.delete(relPath);
      return buf;
    })();
    this.loading.set(relPath, p);
    return p;
  }

  private yieldGap(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async preloadOpening(): Promise<void> {
    if (this.engine.telemetry.zone === 'dungeon') {
      const [irVest, irCath] = await Promise.all([
        this.loadBuffer(IR_PATHS.vestibule).catch(() => null),
        this.loadBuffer(IR_PATHS.cathedral).catch(() => null),
        this.loadBuffer(AMBIENCE_PATHS.dungeonAir).catch(() => null),
        this.loadBuffer(AMBIENCE_PATHS.dungeonDraft).catch(() => null),
        this.loadBuffer(AMBIENCE_PATHS.dungeonBrazier).catch(() => null),
        this.loadBuffer(AMBIENCE_PATHS.dungeonSanctumHum).catch(() => null),
      ]);
      if (this.destroyed) return;
      if (irVest) this.convolverVestibule.buffer = irVest;
      if (irCath) this.convolverCathedral.buffer = irCath;
      return;
    }
    await Promise.allSettled(OPENING_MEADOW_PATHS.map((p) => this.loadBuffer(p).catch(() => null)));
  }

  private async preloadDeferredCore(): Promise<void> {
    if (this.destroyed) return;
    if (!this.convolverVestibule.buffer) {
      const irVest = await this.loadBuffer(IR_PATHS.vestibule).catch(() => null);
      if (this.destroyed) return;
      if (irVest) this.convolverVestibule.buffer = irVest;
      await this.yieldGap(16);
    }
    if (this.destroyed) return;
    if (!this.convolverCathedral.buffer) {
      const irCath = await this.loadBuffer(IR_PATHS.cathedral).catch(() => null);
      if (this.destroyed) return;
      if (irCath) this.convolverCathedral.buffer = irCath;
      await this.yieldGap(16);
    }

    for (const p of Object.values(AMBIENCE_PATHS)) {
      if (this.destroyed) return;
      if (!this.buffers.has(p)) {
        await this.loadBuffer(p).catch(() => null);
        await this.yieldGap(16);
      }
    }
    if (this.destroyed) return;
    this.startAmbientLoops();

    // Decode portal & primary footsteps one file at a time with frame gaps so unlock stays hitch-free.
    const restCore: string[] = [
      PORTAL_PATHS.enter,
      PORTAL_PATHS.exit,
      ...FOOTSTEP_PATHS.grass,
      ...FOOTSTEP_PATHS.stone,
      ...JUMP_PATHS,
      ...CUE_PATHS.swipe,
    ];
    for (const p of restCore) {
      if (this.destroyed) return;
      if (!this.buffers.has(p)) {
        await this.loadBuffer(p).catch(() => null);
        await this.yieldGap(16);
      }
    }
    await this.preloadRemainingSfx();
  }

  private async preloadRemainingSfx(): Promise<void> {
    await whenDungeonReady();
    if (this.destroyed) return;
    await this.yieldGap(250);
    const paths = new Set<string>([
      ...BIRD_CHIRP_PATHS,
      ...GULL_PATHS,
      ...DRIP_PATHS,
      ...CHAIN_PATHS,
      ...FOOTSTEP_PATHS.dirt,
      ...FOOTSTEP_PATHS.water,
      ...FOOTSTEP_PATHS.metal,
      ...FOOTSTEP_PATHS.glass,
      ...WHEAT_OVERLAY_PATHS,
      COIN_SPILL_PATH,
      ...GEM_BOUNCE_PATHS,
      ...Object.values(CUE_PATHS).flat(),
    ]);
    for (const p of paths) {
      if (this.destroyed) return;
      if (!this.buffers.has(p)) {
        await this.loadBuffer(p).catch(() => null);
        await this.yieldGap(32);
      }
    }
  }

  private async loadAndStartMusic(): Promise<void> {
    if (!this.ctx || this.destroyed) return;
    try {
      const [mMeadow, mDungeon] = await Promise.all([
        this.loadBuffer(MUSIC_PATHS.meadow),
        this.loadBuffer(MUSIC_PATHS.dungeon),
      ]);
      if (this.destroyed || !this.ctx) return;

      const c = this.ctx;
      const gMeadow = c.createGain();
      const gDungeon = c.createGain();
      gMeadow.gain.value = 0;
      gDungeon.gain.value = 0;
      gMeadow.connect(this.masterGain);
      gDungeon.connect(this.masterGain);

      const sMeadow = c.createBufferSource();
      sMeadow.buffer = mMeadow;
      sMeadow.loop = true;
      sMeadow.connect(gMeadow);

      const sDungeon = c.createBufferSource();
      sDungeon.buffer = mDungeon;
      sDungeon.loop = true;
      sDungeon.connect(gDungeon);

      const t = c.currentTime;
      sMeadow.start(t);
      sDungeon.start(t);

      this.musicMeadowGain = gMeadow;
      this.musicDungeonGain = gDungeon;
    } catch {
      this.musicEnabled = false;
      this.notifyState();
    } finally {
      this.musicLoading = null;
    }
  }

  private updateMusicBalance(fadeSec = 2.5): void {
    if (!this.ctx || !this.musicMeadowGain || !this.musicDungeonGain) return;
    const t = this.ctx.currentTime;
    const tau = fadeSec / 3.0;
    const target = this.musicEnabled ? 0.34 : 0.0;
    const inMeadow = this.engine.telemetry.zone === 'meadow';
    this.musicMeadowGain.gain.setTargetAtTime(inMeadow ? target : 0.0, t, tau);
    this.musicDungeonGain.gain.setTargetAtTime(inMeadow ? 0.0 : target, t, tau);
  }

  private startAmbientLoops(): void {
    if (!this.ctx) return;
    const c = this.ctx;

    const addGlobal = (key: string, path: string, target: AudioNode) => {
      if (this.loops.has(key)) return;
      const buf = this.buffers.get(path);
      if (!buf) return;
      const src = c.createBufferSource();
      src.buffer = buf;
      src.loop = true;
      const gain = c.createGain();
      gain.gain.value = 0;
      src.connect(gain).connect(target);
      src.start(c.currentTime, Math.random() * Math.min(2, buf.duration * 0.5));
      this.loops.set(key, { gain });
    };

    const addPoint3D = (
      key: string,
      path: string,
      pos: Vec3Like,
      refDistance: number,
      rolloffFactor: number,
      targets: Array<{ node: AudioNode; gain?: number }>,
      maxDistance = 120,
      startOffsetFrac?: number,
      playbackRate = 1.0,
    ) => {
      if (this.loops.has(key)) return;
      const buf = this.buffers.get(path);
      if (!buf) return;
      const src = c.createBufferSource();
      src.buffer = buf;
      src.loop = true;
      src.playbackRate.value = playbackRate;

      const gain = c.createGain();
      gain.gain.value = 0;

      const panner = c.createPanner();
      panner.panningModel = 'HRTF';
      panner.distanceModel = 'inverse';
      panner.refDistance = refDistance;
      panner.maxDistance = maxDistance;
      panner.rolloffFactor = rolloffFactor;
      setPannerPosition(panner, pos.x, pos.y, pos.z, c.currentTime);

      src.connect(gain).connect(panner);
      for (const t of targets) {
        if (t.gain !== undefined && t.gain < 1) {
          const send = c.createGain();
          send.gain.value = t.gain;
          panner.connect(send).connect(t.node);
        } else {
          panner.connect(t.node);
        }
      }

      const startOffset =
        startOffsetFrac !== undefined
          ? (startOffsetFrac % 1) * buf.duration
          : Math.random() * Math.min(2, buf.duration * 0.5);
      src.start(c.currentTime, startOffset);
      this.loops.set(key, { gain, panner });
    };

    addGlobal('meadow_wind', AMBIENCE_PATHS.meadowWind, this.outdoorFilter);
    addGlobal('meadow_gust', AMBIENCE_PATHS.meadowGustLeaves, this.outdoorFilter);
    addGlobal('meadow_rim', AMBIENCE_PATHS.meadowRimWind, this.outdoorFilter);
    addGlobal('meadow_birds', AMBIENCE_PATHS.meadowBirds, this.outdoorFilter);
    addGlobal('stream_bed', AMBIENCE_PATHS.meadowStreamBed, this.outdoorFilter);
    addGlobal('dungeon_air', AMBIENCE_PATHS.dungeonAir, this.indoorDryGain);
    addGlobal('dungeon_draft', AMBIENCE_PATHS.dungeonDraft, this.indoorDryGain);

    // Volumetric dual-point stream ribbon (decorrelated upstream + downstream HRTF emitters)
    const ribbon0 = sampleStreamRibbon(this.camPos.x, this.camPos.z);
    addPoint3D('stream_up', AMBIENCE_PATHS.meadowStream, ribbon0.upstream, 3.5, 1.22, [{ node: this.outdoorFilter }], 95, 0.05, 1.015);
    addPoint3D('stream_down', AMBIENCE_PATHS.meadowStream, ribbon0.downstream, 3.5, 1.22, [{ node: this.outdoorFilter }], 95, 0.54, 0.985);

    // Tree-anchored 3D canopy songbird emitters (follow the 2 nearest sheltered tree crowns; silent on bare windy cliffs!)
    const trees0 = sampleTreeBirdContext(this.camPos.x, this.camPos.z);
    addPoint3D('birds_tree_a', AMBIENCE_PATHS.meadowBirdsCanopy, trees0.nearest, 3.2, 1.65, [{ node: this.outdoorFilter }], 28, 0.08, 1.01);
    addPoint3D('birds_tree_b', AMBIENCE_PATHS.meadowBirdsCanopy, trees0.second, 3.2, 1.65, [{ node: this.outdoorFilter }], 28, 0.55, 0.985);

    addPoint3D(
      'spring',
      AMBIENCE_PATHS.meadowSpring,
      { x: SPRING_SITE.x, y: sampleMeadowHeight(SPRING_SITE.x, SPRING_SITE.z) + 0.3, z: SPRING_SITE.z },
      1.8,
      1.55,
      [{ node: this.outdoorFilter }],
    );

    const wfEnd = STREAM_COURSE[STREAM_COURSE.length - 1];
    addPoint3D(
      'waterfall',
      AMBIENCE_PATHS.meadowWaterfall,
      { x: wfEnd.x, y: sampleMeadowHeight(wfEnd.x, wfEnd.z) - 2.0, z: wfEnd.z },
      7.5,
      0.92,
      [{ node: this.waterfallFilter }],
    );

    addPoint3D(
      'campfire',
      AMBIENCE_PATHS.meadowCampfire,
      { x: CAMP_SITE.x, y: sampleMeadowHeight(CAMP_SITE.x, CAMP_SITE.z) + 0.5, z: CAMP_SITE.z },
      2.0,
      1.45,
      [{ node: this.outdoorFilter }],
    );

    addPoint3D(
      'windmill',
      AMBIENCE_PATHS.meadowWindmill,
      { x: WINDMILL_SITE.x, y: sampleMeadowHeight(WINDMILL_SITE.x, WINDMILL_SITE.z) + 5.2, z: WINDMILL_SITE.z },
      4.5,
      1.2,
      [{ node: this.outdoorFilter }],
    );

    // Subtle magical hum anchored directly at the shimmering meadow portal archway (tight ~8m radius, strictly meadow-only)
    addPoint3D(
      'portal_hum',
      AMBIENCE_PATHS.portalHum,
      this.portalArchPos,
      1.6,
      1.9,
      [{ node: this.outdoorFilter }],
      18,
    );

    addPoint3D(
      'brazier',
      AMBIENCE_PATHS.dungeonBrazier,
      nearestDungeonBrazier(this.camPos, false),
      2.0,
      1.5,
      [
        { node: this.indoorDryGain },
        { node: this.wetSendVestibule, gain: 0.22 },
        { node: this.wetSendCathedral, gain: 0.18 },
      ],
    );

    const dais = this.dungeon.chestDaisPos;
    addPoint3D(
      'sanctum',
      AMBIENCE_PATHS.dungeonSanctumHum,
      { x: dais.x, y: dais.y + 1.4, z: dais.z },
      4.2,
      1.25,
      [
        { node: this.indoorDryGain },
        { node: this.wetSendCathedral, gain: 0.22 },
      ],
    );
  }

  update(dt: number, camera: Camera3D, gustLevel: number): void {
    if (!this.ready || this.destroyed || !this.ctx) return;

    camera.getGlobalTransform(_camWorld);
    const e = _camWorld.elements;
    this.camPos.x = e[12];
    this.camPos.y = e[13];
    this.camPos.z = e[14];

    // Forward = -Z axis, Up = +Y axis, Right = +X axis
    const fx = -e[8];
    const fy = -e[9];
    const fz = -e[10];
    const fLen = Math.hypot(fx, fy, fz) || 1;
    this.camFwd.x = fx / fLen;
    this.camFwd.y = fy / fLen;
    this.camFwd.z = fz / fLen;

    const ux = e[4];
    const uy = e[5];
    const uz = e[6];
    const uLen = Math.hypot(ux, uy, uz) || 1;
    this.camUp.x = ux / uLen;
    this.camUp.y = uy / uLen;
    this.camUp.z = uz / uLen;

    const rx = e[0];
    const ry = e[1];
    const rz = e[2];
    const rLen = Math.hypot(rx, ry, rz) || 1;
    this.camRight.x = rx / rLen;
    this.camRight.y = ry / rLen;
    this.camRight.z = rz / rLen;

    const c = this.ctx;
    const now = c.currentTime;
    const lst = c.listener;
    if (lst.positionX && lst.forwardX && lst.upX) {
      lst.positionX.setValueAtTime(this.camPos.x, now);
      lst.positionY.setValueAtTime(this.camPos.y, now);
      lst.positionZ.setValueAtTime(this.camPos.z, now);
      lst.forwardX.setValueAtTime(this.camFwd.x, now);
      lst.forwardY.setValueAtTime(this.camFwd.y, now);
      lst.forwardZ.setValueAtTime(this.camFwd.z, now);
      lst.upX.setValueAtTime(this.camUp.x, now);
      lst.upY.setValueAtTime(this.camUp.y, now);
      lst.upZ.setValueAtTime(this.camUp.z, now);
    } else {
      lst.setPosition(this.camPos.x, this.camPos.y, this.camPos.z);
      lst.setOrientation(this.camFwd.x, this.camFwd.y, this.camFwd.z, this.camUp.x, this.camUp.y, this.camUp.z);
    }

    const zone = this.engine.telemetry.zone;
    if (zone !== this.activeZone) {
      this.activeZone = zone;
      this.updateMusicBalance(2.5);
    }

    const acoustic = classifyAcousticRoom(zone, this.camPos);
    const { room, vestibuleOcclusion, naveBlend, sanctumBlend, vaultBlend } = acoustic;
    const surf = classifyFootstepSurface(zone, {
      x: this.camPos.x,
      y: this.camPos.y - 1.7,
      z: this.camPos.z,
    });
    if (room !== this.activeRoom || surf !== this.activeSurface) {
      this.activeRoom = room;
      this.activeSurface = surf;
      this.notifyState();
    }

    const jumped =
      !this.hasPrevCam ||
      Math.hypot(this.camPos.x - this.prevCamPos.x, this.camPos.y - this.prevCamPos.y, this.camPos.z - this.prevCamPos.z) > 10.0;
    this.prevCamPos.x = this.camPos.x;
    this.prevCamPos.y = this.camPos.y;
    this.prevCamPos.z = this.camPos.z;
    this.hasPrevCam = true;

    // Keep any active portal crossing HRTF sweep locked to the live listener basis across the 287m zone teleport!
    if (this.activePortalSweep) {
      const sw = this.activePortalSweep;
      const u = clamp((now - sw.startTime) / sw.duration, 0, 1);
      const fwdDist = lerp(1.8, -2.6, u);
      const sideSign = sw.enter ? 1 : -1;
      const sideDist = lerp(0.34, -0.26, u) * sideSign;
      setPannerPosition(
        sw.panner,
        this.camPos.x + this.camFwd.x * fwdDist + this.camRight.x * sideDist,
        this.camPos.y + 0.04,
        this.camPos.z + this.camFwd.z * fwdDist + this.camRight.z * sideDist,
        now,
      );
      if (u >= 1) this.activePortalSweep = null;
    }

    // Dynamic 3D point-loop anchors (snap immediately on bookmark/portal teleports)
    const outdoorSampleX = zone === 'meadow' ? this.camPos.x : this.portalArchPos.x;
    const outdoorSampleZ = zone === 'meadow' ? this.camPos.z : this.portalArchPos.z;
    const ribbon = sampleStreamRibbon(outdoorSampleX, outdoorSampleZ);
    const streamUpCh = this.loops.get('stream_up');
    if (streamUpCh?.panner) {
      setPannerPosition(streamUpCh.panner, ribbon.upstream.x, ribbon.upstream.y, ribbon.upstream.z, now, jumped ? 0 : 0.05);
    }
    const streamDownCh = this.loops.get('stream_down');
    if (streamDownCh?.panner) {
      setPannerPosition(streamDownCh.panner, ribbon.downstream.x, ribbon.downstream.y, ribbon.downstream.z, now, jumped ? 0 : 0.05);
    }

    const treeCtx = sampleTreeBirdContext(outdoorSampleX, outdoorSampleZ);
    const birdTreeA = this.loops.get('birds_tree_a');
    if (birdTreeA?.panner) {
      setPannerPosition(birdTreeA.panner, treeCtx.nearest.x, treeCtx.nearest.y, treeCtx.nearest.z, now, jumped ? 0 : 0.14);
    }
    const birdTreeB = this.loops.get('birds_tree_b');
    if (birdTreeB?.panner) {
      setPannerPosition(birdTreeB.panner, treeCtx.second.x, treeCtx.second.y, treeCtx.second.z, now, jumped ? 0 : 0.14);
    }

    const brazierCh = this.loops.get('brazier');
    if (brazierCh?.panner) {
      const vaultOpen = this.dungeon.runeWall?.isOpen ?? false;
      const bp = nearestDungeonBrazier(this.camPos, vaultOpen);
      setPannerPosition(brazierCh.panner, bp.x, bp.y, bp.z, now, jumped ? 0 : 0.12);
    }

    // Waterfall distance low-pass (15 kHz close <=8m -> 780 Hz far >=56m) + seamless stream handoff
    const wfEnd = STREAM_COURSE[STREAM_COURSE.length - 1];
    const wfDist = Math.hypot(outdoorSampleX - wfEnd.x, outdoorSampleZ - wfEnd.z);
    const wfT = smoothstep(8, 56, wfDist);
    const wfCutoff = 15000 * Math.pow(780 / 15000, wfT);
    this.waterfallFilter.frequency.setTargetAtTime(wfCutoff, now, 0.06);

    const springDist = Math.hypot(outdoorSampleX - SPRING_SITE.x, outdoorSampleZ - SPRING_SITE.z);
    const streamHandoff =
      (1 - 0.55 * (1 - smoothstep(1.5, 5.5, springDist))) *
      (1 - 0.55 * (1 - smoothstep(4.0, 16.0, wfDist)));
    const streamNearBed = 1 - smoothstep(1.2, 7.5, ribbon.center.dist);

    // Outdoor wind, rim exposure & proximity-gated portal hum.
    // While in the dungeon, evaluate outdoor rim exposure at the Meadow portal arch so Vestibule doorway
    // bleed carries the warm sunlit meadow breeze & plaza trees instead of z=-300 cliff wind!
    this.gustBoost = Math.max(0, this.gustBoost - dt * 0.45);
    const gust = clamp(gustLevel + this.gustBoost, 0, 1);
    const rim = sampleRimExposure(outdoorSampleX, outdoorSampleZ);
    const distPortal = Math.hypot(
      this.camPos.x - this.portalArchPos.x,
      this.camPos.y - this.portalArchPos.y,
      this.camPos.z - this.portalArchPos.z,
    );
    const portalHumProx = zone === 'meadow' ? 1 - smoothstep(1.8, 8.5, distPortal) : 0;
    const tau = 0.06;

    const setLoop = (k: string, val: number) => {
      const ch = this.loops.get(k);
      if (ch) ch.gain.gain.setTargetAtTime(val, now, tau);
    };

    // Tree-anchored songbirds: heard up in nearby sheltered tree canopies, naturally absent on open windy cliff rims!
    const birdWindGate = (1 - smoothstep(0.14, 0.68, rim)) * (1 - 0.35 * gust);
    const treeAProx = 1 - smoothstep(4.0, 20.0, treeCtx.nearest.dist);
    const treeBProx = 1 - smoothstep(4.0, 20.0, treeCtx.second.dist);
    const groveBedGate = treeCtx.canopyDensity * (1 - smoothstep(0.05, 0.32, rim)) * (1 - 0.35 * gust);

    setLoop('meadow_wind', 0.44 + 0.20 * (1 - gust));
    setLoop('meadow_gust', 0.04 + 0.62 * gust);
    setLoop('meadow_rim', 0.02 + 0.60 * rim);
    setLoop('meadow_birds', 0.065 * groveBedGate);
    setLoop('birds_tree_a', 0.25 * treeAProx * birdWindGate);
    setLoop('birds_tree_b', 0.20 * treeBProx * birdWindGate);
    setLoop('stream_up', 0.38 * streamHandoff);
    setLoop('stream_down', 0.38 * streamHandoff);
    setLoop('stream_bed', 0.25 * streamHandoff * streamNearBed);
    setLoop('spring', 0.40);
    setLoop('waterfall', 0.64);
    setLoop('campfire', 0.46);
    setLoop('windmill', 0.48);
    setLoop('portal_hum', 0.24 * portalHumProx);

    // Continuous zone bus crossfade, portal-view directional bleed & smooth IR transitions
    const inPortalTransition = now < this.portalHoldUntil;
    if (room === 'meadow') {
      if (!inPortalTransition) {
        this.outdoorGain.gain.setTargetAtTime(1.0, now, 0.05);
        this.outdoorFilter.frequency.setTargetAtTime(20000, now, 0.05);
      }
      this.wetSendVestibule.gain.setTargetAtTime(0.0, now, 0.012);
      this.wetSendCathedral.gain.setTargetAtTime(0.0, now, 0.012);
      setLoop('dungeon_air', 0.0);
      setLoop('dungeon_draft', 0.0);
      setLoop('brazier', 0.0);
      setLoop('sanctum', 0.0);
    } else {
      // Directional outdoor bleed through the open Vestibule exit portal (brighter when facing back toward sunlight!)
      const toExitX = DUNGEON_ORIGIN.x - this.camPos.x;
      const toExitY = DUNGEON_ORIGIN.y + 2.2 - this.camPos.y;
      const toExitZ = DUNGEON_ORIGIN.z + 0.05 - this.camPos.z;
      const toExitLen = Math.hypot(toExitX, toExitY, toExitZ) || 1;
      const facingExit = clamp(
        (this.camFwd.x * toExitX + this.camFwd.y * toExitY + this.camFwd.z * toExitZ) / toExitLen,
        -1,
        1,
      );
      const viewFactor = 0.5 + 0.5 * facingExit;
      const openFrac = 1 - vestibuleOcclusion;
      const outBleed = Math.pow(openFrac, 1.5) * (0.28 + 0.24 * viewFactor);
      const outCutoff = 210 + Math.pow(openFrac, 1.35) * (640 + 540 * viewFactor);

      if (!inPortalTransition) {
        this.outdoorGain.gain.setTargetAtTime(outBleed, now, 0.055);
        this.outdoorFilter.frequency.setTargetAtTime(outCutoff, now, 0.055);
      }

      // Smooth Vestibule (1.20s) -> Crystal Nave (2.65s) -> Sanctum -> Vault IR crossfade
      const vestWet = 0.36 * (1 - naveBlend);
      const cathWet = 0.50 * naveBlend * (1 - 0.20 * sanctumBlend + 0.16 * vaultBlend);
      this.wetSendVestibule.gain.setTargetAtTime(vestWet, now, 0.06);
      this.wetSendCathedral.gain.setTargetAtTime(cathWet, now, 0.06);

      // Smoothly evolving subterranean air, draft, brazier & sanctum beds
      const airGain = lerp(lerp(0.54, 0.60, naveBlend), 0.42, sanctumBlend);
      const draftGain = lerp(lerp(0.14, 0.46, naveBlend), 0.20, sanctumBlend);
      const brazierGain = lerp(0.30, 0.40, naveBlend);
      const sanctumGain = (0.09 * naveBlend + 0.38 * sanctumBlend) * (1 - 0.32 * vaultBlend);

      setLoop('dungeon_air', airGain);
      setLoop('dungeon_draft', draftGain);
      setLoop('brazier', brazierGain);
      setLoop('sanctum', sanctumGain);
    }

    // Isolated 3D songbird chirps spawned strictly up in nearby visible sheltered tree crowns (never mid-air on cliffs!)
    if (room === 'meadow' && rim < 0.62 && treeCtx.nearby.length > 0) {
      this.birdChirpTimer -= dt * (0.75 + 0.5 * treeCtx.canopyDensity);
      if (this.birdChirpTimer <= 0) {
        this.birdChirpTimer = 2.8 + Math.random() * 4.4;
        this.spawnTreeBirdChirp(treeCtx.nearby, rim);
      }
    } else if (room === 'meadow') {
      this.birdChirpTimer = Math.min(this.birdChirpTimer, 1.8);
    }

    // Distant Public Domain coastal gulls near F2 Cliff Vista & windswept rim headlands
    if (room === 'meadow' && rim > 0.18) {
      this.gullTimer -= dt * (0.7 + 0.8 * rim);
      if (this.gullTimer <= 0) {
        this.gullTimer = 9.5 + Math.random() * 11.5;
        this.spawnMeadowGull(rim);
      }
    } else if (room === 'meadow') {
      // Ready to greet the player cleanly shortly after arriving at a cliff overlook
      this.gullTimer = Math.min(this.gullTimer, 3.2);
    }

    // Echoing cathedral drips + rare hanging chain creaks inside Nave / Sanctum
    if (naveBlend > 0.55) {
      this.dripTimer -= dt;
      if (this.dripTimer <= 0) {
        this.dripTimer = lerp(1.5, 3.4, sanctumBlend) + Math.random() * 2.8;
        this.spawnNaveDrip();
      }
      if (sanctumBlend < 0.4) {
        this.chainTimer -= dt;
        if (this.chainTimer <= 0) {
          this.chainTimer = 14 + Math.random() * 14;
          this.spawnNaveChain();
        }
      }
    }
  }

  private spawnTreeBirdChirp(nearby: readonly TreeCanopySample[], rimExposure: number): void {
    if (!this.ctx || nearby.length === 0) return;
    const path = this.pickNonRepeating('amb:bird_chirp', BIRD_CHIRP_PATHS);
    const buf = this.buffers.get(path);
    if (!buf) return;

    // Pick a nearby sheltered tree crown (bias slightly toward closer crowns while allowing cross-grove calls)
    const tree = nearby[Math.floor(Math.random() * nearby.length)];
    const c = this.ctx;
    const src = c.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = 0.94 + Math.random() * 0.14;

    const windAtten = 1 - smoothstep(0.15, 0.65, rimExposure);
    const g = c.createGain();
    g.gain.value = (0.28 + Math.random() * 0.12) * windAtten;

    const pan = c.createPanner();
    pan.panningModel = 'HRTF';
    pan.distanceModel = 'inverse';
    pan.refDistance = 3.8;
    pan.maxDistance = 28.0;
    pan.rolloffFactor = 1.45;
    setPannerPosition(
      pan,
      tree.x + (Math.random() - 0.5) * 1.4,
      tree.y + (Math.random() - 0.3) * 1.0,
      tree.z + (Math.random() - 0.5) * 1.4,
      c.currentTime,
    );

    // Distance air absorption keeps farther tree chirps warm & natural
    let lpf: BiquadFilterNode | null = null;
    if (tree.dist > 8) {
      const t = smoothstep(8, 22, tree.dist);
      lpf = c.createBiquadFilter();
      lpf.type = 'lowpass';
      lpf.frequency.value = 14000 * Math.pow(3400 / 14000, t);
      lpf.Q.value = 0.65;
      src.connect(g).connect(lpf).connect(pan).connect(this.outdoorFilter);
    } else {
      src.connect(g).connect(pan).connect(this.outdoorFilter);
    }
    src.onended = () => {
      src.disconnect();
      g.disconnect();
      lpf?.disconnect();
      pan.disconnect();
    };
    src.start(c.currentTime);
  }

  private spawnMeadowGull(rimExposure: number): void {
    if (!this.ctx) return;
    const path = this.pickNonRepeating('amb:gull', GULL_PATHS);
    const buf = this.buffers.get(path);
    if (!buf) return;

    const c = this.ctx;
    const src = c.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = 0.94 + Math.random() * 0.12;

    const g = c.createGain();
    g.gain.value = (0.18 + 0.14 * rimExposure) * (0.85 + Math.random() * 0.3);

    const pan = c.createPanner();
    pan.panningModel = 'HRTF';
    pan.distanceModel = 'inverse';
    pan.refDistance = 14.0;
    pan.maxDistance = 140.0;
    pan.rolloffFactor = 0.72;

    // Anchor near the W/NW circling vista gulls (-36, 15, -20) when on the west cliff, or outward over the cloud sea
    const nearWestCliff = this.camPos.x < -8 && this.camPos.z < 20;
    let gx: number;
    let gy: number;
    let gz: number;
    if (nearWestCliff) {
      const ang = Math.random() * Math.PI * 2;
      const rad = 10 + Math.random() * 16;
      gx = -36 + Math.cos(ang) * rad;
      gy = 13 + Math.random() * 7;
      gz = -20 + Math.sin(ang) * rad;
    } else {
      const outLen = Math.hypot(this.camPos.x, this.camPos.z) || 1;
      const ox = this.camPos.x / outLen;
      const oz = this.camPos.z / outLen;
      const side = (Math.random() - 0.5) * 28;
      const dist = 22 + Math.random() * 16;
      gx = this.camPos.x + ox * dist - oz * side;
      gy = this.camPos.y + 8 + Math.random() * 8;
      gz = this.camPos.z + oz * dist + ox * side;
    }
    setPannerPosition(pan, gx, gy, gz, c.currentTime);

    src.connect(g).connect(pan).connect(this.outdoorFilter);
    src.onended = () => {
      src.disconnect();
      g.disconnect();
      pan.disconnect();
    };
    src.start(c.currentTime);
  }

  private spawnNaveDrip(): void {
    if (!this.ctx) return;
    const path = this.pickNonRepeating('amb:drip', DRIP_PATHS);
    const buf = this.buffers.get(path);
    if (!buf) return;

    const c = this.ctx;
    const src = c.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = 0.94 + Math.random() * 0.12;

    const g = c.createGain();
    g.gain.value = 0.34 + Math.random() * 0.22;

    const pan = c.createPanner();
    pan.panningModel = 'HRTF';
    pan.distanceModel = 'inverse';
    pan.refDistance = 3.0;
    pan.rolloffFactor = 1.1;
    setPannerPosition(
      pan,
      DUNGEON_ORIGIN.x + NAVE.cx + (Math.random() - 0.5) * 13,
      DUNGEON_ORIGIN.y + NAVE.floorY + 3.5 + Math.random() * 5,
      DUNGEON_ORIGIN.z - 15 - Math.random() * 22,
      c.currentTime,
    );

    src.connect(g).connect(pan);
    pan.connect(this.indoorDryGain);
    pan.connect(this.wetSendCathedral);
    src.onended = () => {
      src.disconnect();
      g.disconnect();
      pan.disconnect();
    };
    src.start(c.currentTime);
  }

  private spawnNaveChain(): void {
    if (!this.ctx) return;
    const path = this.pickNonRepeating('amb:chain', CHAIN_PATHS);
    const buf = this.buffers.get(path);
    if (!buf) return;

    const c = this.ctx;
    const src = c.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = 0.9 + Math.random() * 0.14;

    const g = c.createGain();
    g.gain.value = 0.18 + Math.random() * 0.11;

    const pan = c.createPanner();
    pan.panningModel = 'HRTF';
    pan.distanceModel = 'inverse';
    pan.refDistance = 4.0;
    pan.rolloffFactor = 1.2;
    setPannerPosition(
      pan,
      DUNGEON_ORIGIN.x + NAVE.cx + (Math.random() > 0.5 ? 6.5 : -6.5),
      DUNGEON_ORIGIN.y + NAVE.floorY + 7.5,
      DUNGEON_ORIGIN.z - 18 - Math.random() * 18,
      c.currentTime,
    );

    src.connect(g).connect(pan);
    pan.connect(this.indoorDryGain);
    pan.connect(this.wetSendCathedral);
    src.onended = () => {
      src.disconnect();
      g.disconnect();
      pan.disconnect();
    };
    src.start(c.currentTime);
  }

  private handleCue(event: SoundCueEvent): void {
    if (!this.ready || this.destroyed || !this.ctx) return;
    const cue = event.cue;

    if (cue === 'portal_cross') {
      const dir = event.detail?.direction === 'exit' ? 'exit' : 'enter';
      this.onPortalCross(dir);
      return;
    }

    if (cue === 'footstep_grass' || cue === 'footstep_stone') {
      const rawSurf = event.detail?.surface;
      const surf: FootstepSurface =
        typeof rawSurf === 'string' && VALID_SURFACES.has(rawSurf)
          ? (rawSurf as FootstepSurface)
          : cue === 'footstep_stone'
            ? 'stone'
            : 'grass';

      if (event.detail?.jump) {
        this.playJumpOff(surf);
        return;
      }

      const rawImpact = typeof event.detail?.impact === 'number' ? event.detail.impact : 0.72;
      const stairDir = typeof event.detail?.stair === 'number' ? event.detail.stair : 0;
      this.playFootstep(
        surf,
        Boolean(event.detail?.land),
        Boolean(event.detail?.sprint),
        rawImpact,
        stairDir,
        Boolean(event.detail?.crouch),
      );
      return;
    }

    if (cue === 'wind_gust') {
      this.gustBoost = Math.min(0.65, this.gustBoost + 0.5);
      return;
    }

    const candidates = CUE_PATHS[cue];
    if (!candidates || candidates.length === 0) return;

    let profile = CUE_PROFILES[cue] ?? DEFAULT_CUE_PROFILE;
    let path: string;
    let gain = profile.gain;
    let rate = 1.0 + (Math.random() * 2 - 1) * profile.pitchJitter;

    if (cue === 'chest_wobble' && typeof event.detail?.step === 'number') {
      const idx = clamp(Math.floor(event.detail.step) - 1, 0, candidates.length - 1);
      path = candidates[idx];
      gain = profile.gain * (0.86 + idx * 0.14);
      rate = (0.97 + idx * 0.04) * (1 + (Math.random() * 2 - 1) * 0.02);
    } else if (cue === 'coin_bounce') {
      const kind = event.detail?.kind;
      const impact = typeof event.detail?.impact === 'number' ? clamp(event.detail.impact, 0.25, 1.0) : 0.85;
      const settled = Boolean(event.detail?.settled);
      if (kind === 'spill') {
        path = COIN_SPILL_PATH;
        gain = 0.96;
        rate = 0.98 + Math.random() * 0.04;
        profile = { gain: 0.96, refDistance: 6.5, rolloffFactor: 0.85, maxDistance: 42, wetScale: 0.78, pitchJitter: 0.02 };
      } else if (kind === 'gem') {
        path = this.pickNonRepeating('cue:gem_bounce', GEM_BOUNCE_PATHS);
        gain = profile.gain * (0.44 + 0.56 * impact);
        rate = (settled ? 1.09 : 0.97 + (1 - impact) * 0.08) * (0.95 + Math.random() * 0.10);
      } else {
        path = this.pickNonRepeating(`cue:${cue}`, candidates);
        gain = profile.gain * (0.48 + 0.56 * impact);
        rate = (settled ? 1.07 : 0.95 + (1 - impact) * 0.09) * (0.93 + Math.random() * 0.14);
      }
    } else {
      path = this.pickNonRepeating(`cue:${cue}`, candidates);
    }

    const pos = extractDetailPos(event.detail);
    if (pos) {
      void this.playOneShot3DAsync(path, pos, gain, rate, profile);
    } else {
      void this.playOneShotAsync(path, gain, rate, 0, 0, profile.wetScale);
    }
  }

  private onPortalCross(direction: 'enter' | 'exit'): void {
    if (!this.ctx) return;
    const c = this.ctx;
    const now = c.currentTime;
    const enter = direction === 'enter';
    const path = enter ? PORTAL_PATHS.enter : PORTAL_PATHS.exit;
    const buf = this.buffers.get(path);

    if (buf) {
      const src = c.createBufferSource();
      src.buffer = buf;

      const panner = c.createPanner();
      panner.panningModel = 'HRTF';
      panner.distanceModel = 'inverse';
      panner.refDistance = 1.1;

      // Directional front-to-back sweep locked to the 0.40s visual portal ripple & 0.12s FOV crest.
      // Tracked per-frame in update() relative to the live listener so the 287m Meadow<->Dungeon teleport
      // never strands the PannerNode in the previous world!
      const sideSign = enter ? 1 : -1;
      setPannerPosition(
        panner,
        this.camPos.x + this.camFwd.x * 1.8 + this.camRight.x * 0.34 * sideSign,
        this.camPos.y + 0.04,
        this.camPos.z + this.camFwd.z * 1.8 + this.camRight.z * 0.34 * sideSign,
        now,
      );
      const sweep = { panner, startTime: now, duration: 0.38, enter };
      this.activePortalSweep = sweep;

      src.connect(panner).connect(this.portalGain);
      // On entry, let a subtle wisp of the crossing whoosh bloom into the Vestibule stone chamber
      let vestSend: GainNode | null = null;
      if (enter) {
        vestSend = c.createGain();
        vestSend.gain.value = 0.24;
        panner.connect(vestSend).connect(this.wetSendVestibule);
      }
      src.onended = () => {
        if (this.activePortalSweep === sweep) this.activePortalSweep = null;
        src.disconnect();
        panner.disconnect();
        vestSend?.disconnect();
      };
      src.start(now);
    }

    if (enter) {
      this.activeZone = 'dungeon';
      this.activeRoom = 'vestibule';
      this.portalHoldUntil = now + 0.15;
      this.outdoorFilter.frequency.cancelScheduledValues(now);
      this.outdoorFilter.frequency.setValueAtTime(Math.max(580, this.outdoorFilter.frequency.value), now);
      this.outdoorFilter.frequency.exponentialRampToValueAtTime(580, now + 0.12);
      this.outdoorGain.gain.setTargetAtTime(0.24, now, 0.048);
      this.wetSendVestibule.gain.setTargetAtTime(0.36, now, 0.045);
    } else {
      this.activeZone = 'meadow';
      this.activeRoom = 'meadow';
      this.portalHoldUntil = now + 0.34;
      // Cut reverb INPUT sends immediately while letting already-convolved indoor tails decay organically!
      this.wetSendVestibule.gain.setTargetAtTime(0.0, now, 0.006);
      this.wetSendCathedral.gain.setTargetAtTime(0.0, now, 0.006);
      this.outdoorFilter.frequency.cancelScheduledValues(now);
      this.outdoorFilter.frequency.setValueAtTime(520, now);
      this.outdoorFilter.frequency.exponentialRampToValueAtTime(20000, now + 0.32);
      this.outdoorGain.gain.setTargetAtTime(1.0, now, 0.048);
    }

    this.updateMusicBalance(2.5);
    this.notifyState();
  }

  private playJumpOff(surface: FootstepSurface): void {
    const jmpPath = this.pickNonRepeating('step:jump', JUMP_PATHS);
    void this.playOneShotAsync(jmpPath, 0.38, 0.96 + Math.random() * 0.08, 0, 0, 0.35);

    const toeCandidates = FOOTSTEP_PATHS[surface];
    const toePath = this.pickNonRepeating(`step:${surface}`, toeCandidates);
    void this.playOneShotAsync(toePath, 0.22 * SURFACE_GAIN_MULT[surface], 1.08 + Math.random() * 0.06, 0, 0, 0.55);
  }

  private playFootstep(
    surface: FootstepSurface,
    isLand: boolean,
    isSprint: boolean,
    impact = 0.72,
    stairDir = 0,
    isCrouch = false,
  ): void {
    const candidates = FOOTSTEP_PATHS[surface];
    const path = this.pickNonRepeating(`step:${surface}`, candidates);
    this.stepPanSign *= -1;
    const pan = this.stepPanSign * 0.11;
    const surfMult = SURFACE_GAIN_MULT[surface];
    const crouchGain = isCrouch && !isLand ? 0.60 : 1.0;
    const baseGain =
      (isLand ? 0.50 + 0.28 * clamp(impact, 0.2, 1.0) : isSprint ? 0.56 : 0.48) *
      surfMult *
      crouchGain *
      (stairDir < 0 ? 1.06 : stairDir > 0 ? 0.96 : 1.0);
    const stairPitch = stairDir < 0 ? 0.96 : stairDir > 0 ? 1.04 : 1.0;
    const crouchPitch = isCrouch && !isLand ? 0.95 : 1.0;
    const rate = (isLand ? 0.91 : isSprint ? 1.05 : 1.0) * stairPitch * crouchPitch;

    void this.playOneShotAsync(path, baseGain, rate * (0.94 + Math.random() * 0.12), pan, 0, 0.85);

    if (surface === 'wheat') {
      const ov = this.pickNonRepeating('step_ov:wheat', WHEAT_OVERLAY_PATHS);
      void this.playOneShotAsync(ov, (isSprint ? 0.48 : 0.40) * crouchGain, 0.95 + Math.random() * 0.10, pan, 0.014, 0.0);
    }
    if (isLand) {
      const settle = this.pickNonRepeating(`step:${surface}`, candidates);
      void this.playOneShotAsync(settle, baseGain * 0.64, 1.03, -pan * 0.8, 0.072, 0.80);
    }
  }

  private async playOneShotAsync(
    relPath: string,
    gainVal: number,
    playbackRate: number,
    panVal = 0,
    delaySec = 0,
    wetScale = 0.85,
  ): Promise<void> {
    if (!this.ctx || this.destroyed) return;
    let buf = this.buffers.get(relPath);
    if (!buf) {
      try {
        buf = await this.loadBuffer(relPath);
      } catch {
        return;
      }
    }
    if (!this.ctx || this.destroyed) return;

    const c = this.ctx;
    const startAt = c.currentTime + delaySec;
    const src = c.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = playbackRate;

    const g = c.createGain();
    const dbJitter = Math.pow(10, (Math.random() * 2.4 - 1.2) / 20);
    g.gain.value = gainVal * dbJitter;

    const pan = c.createStereoPanner();
    pan.pan.value = panVal;

    src.connect(g).connect(pan);
    const extraNodes = this.routeEffect(pan, wetScale);

    src.onended = () => {
      src.disconnect();
      g.disconnect();
      pan.disconnect();
      for (const n of extraNodes) n.disconnect();
    };
    src.start(startAt);
  }

  private async playOneShot3DAsync(
    relPath: string,
    pos: Vec3Like,
    gainVal: number,
    playbackRate: number,
    profile: CueSpatialProfile,
  ): Promise<void> {
    if (!this.ctx || this.destroyed) return;
    let buf = this.buffers.get(relPath);
    if (!buf) {
      try {
        buf = await this.loadBuffer(relPath);
      } catch {
        return;
      }
    }
    if (!this.ctx || this.destroyed) return;

    const c = this.ctx;
    const now = c.currentTime;
    const src = c.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = playbackRate;

    const g = c.createGain();
    const dbJitter = Math.pow(10, (Math.random() * 2.0 - 1.0) / 20);
    g.gain.value = gainVal * dbJitter;

    const panner = c.createPanner();
    panner.panningModel = 'HRTF';
    panner.distanceModel = 'inverse';
    panner.refDistance = profile.refDistance;
    panner.maxDistance = profile.maxDistance;
    panner.rolloffFactor = profile.rolloffFactor;
    setPannerPosition(panner, pos.x, pos.y, pos.z, now);

    // Subtle air-absorption LPF for distant 3D cues so far dungeon/meadow events sit naturally in depth
    const dist = Math.hypot(pos.x - this.camPos.x, pos.y - this.camPos.y, pos.z - this.camPos.z);
    let distLpf: BiquadFilterNode | null = null;
    if (dist > profile.refDistance * 2.2) {
      const t = smoothstep(profile.refDistance * 2.2, profile.maxDistance * 0.85, dist);
      distLpf = c.createBiquadFilter();
      distLpf.type = 'lowpass';
      distLpf.frequency.value = 16000 * Math.pow(2400 / 16000, t);
      distLpf.Q.value = 0.65;
      src.connect(g).connect(distLpf).connect(panner);
    } else {
      src.connect(g).connect(panner);
    }

    const extraNodes = this.routeEffect(panner, profile.wetScale);

    src.onended = () => {
      src.disconnect();
      g.disconnect();
      distLpf?.disconnect();
      panner.disconnect();
      for (const n of extraNodes) n.disconnect();
    };
    src.start(now);
  }

  private routeEffect(node: AudioNode, wetScale = 1.0): AudioNode[] {
    if (this.engine.telemetry.zone === 'meadow' || wetScale <= 0) {
      // Strictly dry outside (0% reverb send); UI/ink wipes bypass indoor reverb too
      node.connect(this.engine.telemetry.zone === 'meadow' ? this.outdoorFilter : this.indoorDryGain);
      return [];
    }
    node.connect(this.indoorDryGain);
    if (!this.ctx) return [];
    // Connect to BOTH vestibule & cathedral send buses so smooth stair-gallery crossfades apply automatically!
    if (wetScale < 0.99) {
      const send = this.ctx.createGain();
      send.gain.value = wetScale;
      node.connect(send);
      send.connect(this.wetSendVestibule);
      send.connect(this.wetSendCathedral);
      return [send];
    }
    node.connect(this.wetSendVestibule);
    node.connect(this.wetSendCathedral);
    return [];
  }

  private pickNonRepeating(key: string, items: readonly string[]): string {
    if (items.length <= 1) return items[0];
    const prev = this.lastPicked.get(key);
    let idx = Math.floor(Math.random() * items.length);
    if (items[idx] === prev) idx = (idx + 1) % items.length;
    this.lastPicked.set(key, items[idx]);
    return items[idx];
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.unsubCue();
    window.removeEventListener('pointerdown', this.onGestureBound, true);
    window.removeEventListener('keydown', this.onGestureBound, true);
    document.removeEventListener('visibilitychange', this.onVisibilityBound);
    this.stateListeners.clear();
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }
}
