import './style.css';
import { Container3D, Vector3 } from '@pixi/3d';
import { BatchedMesh3D, Matrix4, Mesh3D, RenderPassBit } from '@pixi/3d';
import { BloomEffect, RenderGraphDebugger } from '@pixi/3d/extras';
import { makeToon } from './look/materials';
import { setLookTime } from './look/lookClock';
import { AA } from './engine/aaFlag';
import { DemoEngine } from './engine/DemoEngine';
import { installInputGuard } from './player/InputGuard';
import { SpatialAudioEngine } from './audio/SpatialAudioEngine';
import { type FilterPresetId, type InkFilterEffect } from './shaders/inkFilterEffect';
import { createPostStack } from './look/postStack';
import { withSliceSsao } from './look/pbr/slicePasses';
import { flushProbeBake, prependSunlitBasePasses, setProbeBakeDeferred, withSunlitGi } from './look/gi';
import { setDofFocusSource, withDof } from './look/post/dofIndex';
import { withHeatHaze } from './look/post/heatHaze';
import { TaaEffect } from './look/post/TaaEffect';
import { updateWind, WIND } from './world/meadow/wind';
import {
  getModelGeometry,
  listModels,
  preloadDeferredMeadowModels,
  preloadDeferredMeadowModelsSequential,
  preloadDungeonModels,
  preloadMeadowModels,
  preloadModels,
} from './engine/ModelLibrary';
import { hdModelExists, loadHdModels } from './engine/hdModels';
import { bootProgress, isBootLoading } from './engine/bootProgress';
import {
  BOOT_ASYNC,
  BOOT_TIER,
  type BootCompileSession,
  boostTier2Compile,
  getBootPrecompileTier,
  registerBootPrecompileHook,
  whenDungeonReady,
} from './engine/bootCompile';
import { GPU_SIM } from './fx/gpuSim/GpuSimScheduler';
import { ARCH_ON, preloadArchAssets } from './look/pbr/archTex';
import { PERF14 } from './look/perf14Flag';
import { awaitDungeonSliceEnv, loadSliceEnv, preloadSliceEnvAssets } from './look/pbr/sliceEnv';
import { CLIFF12, preloadCliff12, preloadCliff12Stage1, preloadCliff12Stage2 } from './world/meadow/foliage/cliff12';
import { preloadLandmarks12 } from './world/meadow/landmarks/landmarks12';
import { preloadDgeoHd } from './world/dungeon/nave/dgeoHd';
import { startWaterTextureLoad } from './world/meadow/stream/waterTextures';
import { RUNE_WALL } from './world/dungeon/sanctum/runeAlcove';
import { FIRE13 } from './world/dungeon/particles/fireFlag';
import {
  attachDeferredMeadowPrewarm,
  buildMeadowWorldAsync,
  buildMeadowWorldOverlapped,
  type MeadowWorldHandles,
} from './world/MeadowWorld';
import { startCloudSeaWorker } from './world/meadow/vista/cloudSea';
import { startGroundCoverWorker } from './world/meadow/foliage/MeadowGroundCover';
import { ensureFreshSunShadows } from './world/meadow/MeadowLighting';
import { preloadAmbientLifeChunks } from './world/meadow/MeadowAmbientLife';
import { buildMeadowFoliage } from './world/FoliageBuilder';
import { hydrateAllFoliageNow, startIdleFoliageHydration, syncFoliageChunksNow } from './world/meadow/foliage/foliageLodSync';
import { DUNGEON_ORIGIN, buildDungeonWorld } from './world/DungeonWorld';
import { awaitFire13Ready } from './world/dungeon/nave/beamMotes';
import { buildPortalSystem } from './world/PortalSystem';
import { CAMERA_BUS } from './director/cameraBus';
import { sampleMeadowHeight } from './world/Heightfield';
import { ComicPopupManager } from './entities/ComicPopup';
import { SkeletonEntity } from './entities/SkeletonEntity';
import { NAVE } from './world/dungeon/nave/naveKit';
import { SLICE } from './look/pbr/sliceFlag';
import { SnailEntity } from './entities/SnailEntity';
import { TreasureChest } from './entities/TreasureChest';
import { ChestFinaleSequence } from './director/ChestFinaleSequence';
import { SwipeEffect } from './player/SwipeEffect';
import { PlayerController } from './player/PlayerController';
import { TrailerDirector } from './director/TrailerDirector';
import { DebugHud } from './director/DebugHud';
import { InkBurstController } from './fx/inkBurst';

/** Optional ticker frame cap (`?maxfps=N` overrides; 0 = uncapped). Captures remain frozen and advance() steps at 60 Hz. */
const DEV_MAX_FPS = 0;

async function bootstrap(): Promise<void> {
  bootProgress.setPhase('WebGPU', 2);
  const overworldRoot = new Container3D({ label: 'overworld-root' });
  const dungeonRoot = new Container3D({ label: 'dungeon-root' });
  const enginePromise = DemoEngine.create(document.getElementById('app') ?? document.body, {
    deferEnv: true,
    overworldRoot,
    dungeonRoot,
  });
  const cloudSeaTask = startCloudSeaWorker();
  const overlappedMode = BOOT_ASYNC && BOOT_TIER === 'split';
  let trailerRef: TrailerDirector | null = null;
  let engineRef: DemoEngine | null = null;
  let inkFilterRef: InkFilterEffect | null = null;

  const startDungeonStage2Tasks = (): Promise<unknown>[] => [
    preloadDungeonModels(),
    preloadDgeoHd(),
    RUNE_WALL.on ? loadHdModels(['dungeon/wyrm_vault_hd']) : Promise.resolve(),
    awaitDungeonSliceEnv(),
    FIRE13.on ? import('./world/dungeon/particles/fireParticles').catch(() => {}) : Promise.resolve(),
  ];

  const runDeferredMeadowStage3Loads = async (): Promise<void> => {
    const skipShipped = new Set<string>();
    if (CLIFF12 && hdModelExists('meadow/islandHull_hd')) skipShipped.add('meadow/islandHull');
    if (CLIFF12 && hdModelExists('overlook/overlook_hd')) skipShipped.add('overlook/overlook');
    if (CLIFF12 && hdModelExists('meadow/islandRocks_hd') && PERF14.outlineProxy) skipShipped.add('meadow/islandRocks');
    await preloadDeferredMeadowModelsSequential(skipShipped, 16);
    await preloadCliff12Stage2();
  };

  const startDeferredMeadowStage3Tasks = (): Promise<unknown>[] => [
    preloadDeferredMeadowModels(),
    preloadCliff12Stage2(),
  ];

  const skipMeadowShipped = new Set<string>();
  if (SLICE.on && ARCH_ON) skipMeadowShipped.add('landmarks/windmill');
  if (CLIFF12 && hdModelExists('meadow/cliffLip_hd') && PERF14.outlineProxy) skipMeadowShipped.add('meadow/cliffLip');

  const meadowAssetTasks: Promise<unknown>[] = [
    preloadSliceEnvAssets(),
    overlappedMode ? preloadMeadowModels(skipMeadowShipped) : preloadModels(),
    preloadArchAssets(),
    overlappedMode ? preloadCliff12Stage1() : preloadCliff12(),
    preloadLandmarks12(),
    startWaterTextureLoad(),
    preloadAmbientLifeChunks(),
  ];
  const fullStage2Tasks: Promise<unknown>[] = overlappedMode
    ? []
    : [...startDungeonStage2Tasks(), ...startDeferredMeadowStage3Tasks()];
  const groundCoverTask = startGroundCoverWorker();
  bootProgress.trackAssets(overlappedMode ? meadowAssetTasks : [...meadowAssetTasks, ...fullStage2Tasks], 6, 32);

  await Promise.all(overlappedMode ? meadowAssetTasks : [...meadowAssetTasks, ...fullStage2Tasks]);
  bootProgress.setPhase('World', 35);

  let meadow!: MeadowWorldHandles;
  let foliage!: ReturnType<typeof buildMeadowFoliage>;
  let overlappedMeadow: Awaited<ReturnType<typeof buildMeadowWorldOverlapped>> | null = null;

  if (overlappedMode) {
    overlappedMeadow = await buildMeadowWorldOverlapped(overworldRoot, cloudSeaTask);
    meadow = overlappedMeadow.handles;
    await new Promise<void>((r) => setTimeout(r, 0));
    foliage = buildMeadowFoliage(overworldRoot, { deferGroundCover: true });
  } else {
    meadow = await buildMeadowWorldAsync(overworldRoot, cloudSeaTask);
    await new Promise<void>((r) => setTimeout(r, 0));
  }

  const engine = await enginePromise;
  if (!engine) {
    bootProgress.abort();
    return;
  }
  engineRef = engine;
  if (overlappedMeadow) engine.setDeferredMeadowRoot(overlappedMeadow.deferredRoot);
  {
    const q = new URLSearchParams(location.search).get('maxfps');
    const cap = q === null ? DEV_MAX_FPS : Math.max(0, Number(q) || 0);
    if (cap > 0) engine.app.ticker.maxFPS = cap;
  }
  await loadSliceEnv(engine.view3d);
  const winEarly = window as unknown as { __sunlit?: unknown };
  if (!winEarly.__sunlit) winEarly.__sunlit = { ready: false, engine };
  GPU_SIM.kickAttach();

  // 1. Persistent render-graph passes + Meadow actors + Portal (built once before Wave A)
  const { outlinePass, bloomEffect, inkFilter } = createPostStack();
  inkFilterRef = inkFilter;
  const basePassesEarly = [outlinePass, bloomEffect, inkFilter];
  const stage1Passes = withHeatHaze(
    withSunlitGi(engine, withSliceSsao(withDof(basePassesEarly, () => engine.view3d.camera))),
  );
  if (AA.mode === 'taa') {
    const taaEffect = new TaaEffect();
    engine.taa.setEffect(taaEffect);
    let at = stage1Passes.findIndex((p) => (p as unknown as { postAnchor?: string }).postAnchor === 'dof');
    if (at < 0) at = stage1Passes.findIndex((p) => p instanceof BloomEffect);
    if (at < 0) at = stage1Passes.indexOf(inkFilter);
    stage1Passes.splice(at < 0 ? Math.max(0, stage1Passes.length - 1) : at, 0, taaEffect);
  }

  const popups = new ComicPopupManager(engine.worldRoot);
  const meadowSnails = [
    new SnailEntity({
      parent: engine.overworldRoot,
      position: { x: 2.5, y: sampleMeadowHeight(2.5, 16), z: 16 },
      garden: 'flower',
      patrolRadius: 1.8,
      audio: engine.audio,
      popups,
    }, sampleMeadowHeight),
    new SnailEntity({
      parent: engine.overworldRoot,
      position: { x: -4.2, y: sampleMeadowHeight(-4.2, 2), z: 2 },
      garden: 'mushroom',
      patrolRadius: 1.5,
      audio: engine.audio,
      popups,
    }, sampleMeadowHeight),
    new SnailEntity({
      parent: engine.overworldRoot,
      position: { x: 4.45, y: sampleMeadowHeight(4.45, 23.16), z: 23.16 },
      garden: 'cottage',
      patrolRadius: 0.8,
      audio: engine.audio,
      popups,
    }, sampleMeadowHeight),
  ];
  WIND.snails = meadowSnails.map((s) => s.root.position);
  const swipe = new SwipeEffect(engine.worldRoot);

  let chest!: TreasureChest;
  let finale!: ChestFinaleSequence;
  const inkBurst = new InkBurstController({ engine, inkFilter, targets: () => ({ chest, finale, trailer: trailerRef! }) });
  const portal = buildPortalSystem(engine, meadow, null, inkFilter);
  prependSunlitBasePasses([portal.portalPass, portal.exitPass]);
  engine.setPersistentPasses([portal.portalPass, portal.exitPass, ...stage1Passes]);

  let overlappedSession: BootCompileSession | null = null;
  if (overlappedMode) {
    setProbeBakeDeferred(true);
    bootProgress.setPhase('Compiling shaders', 40);
    const spawnY = sampleMeadowHeight(0, 34) + 1.7;
    overlappedSession = await engine.startOverlappedBoot([0, spawnY, 34], [0, spawnY - 0.5, 0]);
  }

  let dungeon!: ReturnType<typeof buildDungeonWorld>;
  let spatialAudio!: SpatialAudioEngine;
  try {
    if (overlappedMode) {
      const stage2Assets = Promise.all(startDungeonStage2Tasks());
      await groundCoverTask;
      foliage.attachGroundCover();
      await stage2Assets;
    } else {
      await groundCoverTask;
      foliage = buildMeadowFoliage(overworldRoot);
      await new Promise<void>((r) => setTimeout(r, 0));
    }

    dungeon = buildDungeonWorld(dungeonRoot, {
      isTrailerPlaying: () => trailerRef?.isPlaying ?? false,
      onClimax: (p) => {
        dungeon.triggerRunePulse(new Vector3(p[0], p[1], p[2]), 1);
      },
      onPulse: (p) => {
        dungeon.triggerRunePulse(new Vector3(p[0], p[1], p[2]), 1);
      },
      onSpeedLines: (strength) => {
        inkFilterRef?.pulseSpeedLines(strength);
      },
      onFovBoost: (deg) => {
        engineRef?.setVaultFovBoost(deg);
      },
      onClearFx: () => {
        inkFilterRef?.clearSpeedLines();
        engineRef?.setVaultFovBoost(0);
      },
      onAudioCue: (cue, detail) => {
        engineRef?.audio.emit(cue, detail);
      },
    });
    portal.bindDungeon(dungeon);
    await new Promise<void>((r) => setTimeout(r, 0));
    spatialAudio = new SpatialAudioEngine(engine, dungeon);
  } catch (err) {
    overlappedSession?.abort();
    throw err;
  }

  // 3. Dungeon Creatures & Treasure Chest
  const skelFloor = SLICE.on ? NAVE.floorTop : 0;
  const skeletons = [
    new SkeletonEntity({
      parent: engine.dungeonRoot,
      position: { x: DUNGEON_ORIGIN.x + 16, y: DUNGEON_ORIGIN.y - 4.5 + skelFloor, z: DUNGEON_ORIGIN.z - 22 },
      patrolRadius: 2.8,
      withPotHelmet: true,
      audio: engine.audio,
      popups,
      inkFilter,
    }),
    new SkeletonEntity({
      parent: engine.dungeonRoot,
      position: { x: DUNGEON_ORIGIN.x + 12.5, y: DUNGEON_ORIGIN.y - 4.5 + skelFloor, z: DUNGEON_ORIGIN.z - 33 },
      patrolRadius: 2.2,
      withPotHelmet: false,
      audio: engine.audio,
      popups,
      inkFilter,
    }),
  ];

  const crystalSnailRiderBase = new SnailEntity({
    parent: engine.dungeonRoot,
    position: { x: DUNGEON_ORIGIN.x + 21.0, y: DUNGEON_ORIGIN.y - 4.5 + skelFloor, z: DUNGEON_ORIGIN.z - 27 },
    garden: 'crystal',
    patrolRadius: 1.6,
    audio: engine.audio,
    popups,
  });
  const riderSkeleton = new SkeletonEntity({
    parent: crystalSnailRiderBase.root,
    position: { x: 0, y: 0.55, z: -0.1 },
    patrolRadius: 0,
    withPotHelmet: true,
    audio: engine.audio,
    popups,
    inkFilter,
  });
  riderSkeleton.root.scale.set(0.45, 0.45, 0.45);

  const snails = [...meadowSnails, crystalSnailRiderBase];

  chest = new TreasureChest(engine.dungeonRoot, dungeon.chestDaisPos);
  dungeon.registerDungeonActors([...skeletons.map((s) => s.root), crystalSnailRiderBase.root, chest.root]);
  finale = new ChestFinaleSequence(engine, chest, dungeon, inkFilter, bloomEffect, skeletons);
  if (overlappedMode) await new Promise<void>((r) => setTimeout(r, 0));

  // 4. Player, Trailer Director & HUD
  const player = new PlayerController({
    engine,
    dungeon,
    portal,
    skeletons: [...skeletons, riderSkeleton],
    snails,
    chest,
    finale,
    swipe,
  });
  const trailer = new TrailerDirector(engine, inkFilter, dungeon, portal, player, finale, skeletons);
  trailerRef = trailer;
  // dof-10: the focus subject comes from cam-10's read-only hook (the strongest FocusTarget, the look point, the shot)
  setDofFocusSource(() => trailer.getFocus());
  trailer.setShowcaseSnail(meadowSnails[0]);
  trailer.setGlideSnails(meadowSnails);
  const hud = new DebugHud();

  // 5. Wire UI Buttons & Hotkeys
  let wipeToggle = false;
  const triggerWipe = () => {
    wipeToggle = !wipeToggle;
    engine.audio.emit('ink_wipe');
    inkFilter.setWipe(wipeToggle ? 0.0 : 1.25, 0, 0.5, 0.5, false);
  };

  let pendingTrailerStart = false;
  const toggleTrailerWhenReady = () => {
    if (trailer.isPlaying) {
      pendingTrailerStart = false;
      trailer.stop();
      return;
    }
    if (pendingTrailerStart) return;
    pendingTrailerStart = true;
    void whenFullyLoaded().then(() => {
      const stillPending = pendingTrailerStart;
      pendingTrailerStart = false;
      if (stillPending && !trailer.isPlaying) trailer.start();
    });
  };

  const blurSelf = (ev: Event) => (ev.currentTarget as HTMLElement | null)?.blur();
  document.getElementById('btn-trailer')?.addEventListener('click', (ev) => { blurSelf(ev); toggleTrailerWhenReady(); });
  document.getElementById('btn-wipe')?.addEventListener('click', (ev) => { blurSelf(ev); triggerWipe(); });
  document.getElementById('btn-cam')?.addEventListener('click', (ev) => {
    blurSelf(ev);
    pendingTrailerStart = false;
    if (trailer.isPlaying) trailer.stop();
    engine.setCameraMode(engine.cameraMode === 'fps' ? 'fly' : 'fps');
  });
  document.getElementById('btn-drs')?.addEventListener('click', (ev) => {
    blurSelf(ev);
    engine.drs.cycleTarget();
  });
  const soundBtn = document.getElementById('btn-sound');
  const musicBtn = document.getElementById('btn-music');
  soundBtn?.addEventListener('click', (ev) => { blurSelf(ev); void spatialAudio.toggleMute(); });
  musicBtn?.addEventListener('click', (ev) => { blurSelf(ev); void spatialAudio.toggleMusic(); });
  spatialAudio.onStateChange((st) => {
    if (soundBtn) soundBtn.textContent = st.soundEnabled ? 'Sound: On' : 'Sound: Muted';
    if (musicBtn) musicBtn.textContent = st.musicEnabled ? 'Music: On (M)' : 'Music: Off (M)';
  });

  // Capture-phase browser shortcut & pointer guard + Fullscreen Keyboard Lock
  const toastEl = document.getElementById('fps-toast');
  let toastTimer = 0;
  const hideToast = () => {
    if (toastTimer) {
      window.clearTimeout(toastTimer);
      toastTimer = 0;
    }
    if (toastEl) toastEl.hidden = true;
  };
  const showToast = (msg: string, ms = 5500) => {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.hidden = false;
    if (toastTimer) window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(hideToast, ms);
  };

  const inputGuard = installInputGuard({
    canvas: engine.app.canvas,
    getMode: () => engine.cameraMode,
    onWindowedCtrlTip: () =>
      showToast('Windowed Chrome reserves Ctrl+W / Ctrl+Shift+W — use C to crouch, or click Fullscreen for full key lock'),
  });

  const fullscreenBtn = document.getElementById('btn-fullscreen');
  fullscreenBtn?.addEventListener('click', (ev) => {
    blurSelf(ev);
    void inputGuard.toggleFullscreen();
  });
  inputGuard.onStateChange(({ fullscreen, keyboardLocked }) => {
    if (fullscreen) hideToast();
    if (!fullscreenBtn) return;
    fullscreenBtn.textContent = fullscreen ? '✕ Exit Fullscreen' : '⛶ Fullscreen';
    fullscreenBtn.classList.toggle('is-active', fullscreen);
    fullscreenBtn.title = fullscreen
      ? keyboardLocked
        ? 'Exit Fullscreen (Keyboard Lock active: Ctrl+W / Ctrl+Shift+W captured) (Alt+Enter)'
        : 'Exit Fullscreen (Alt+Enter)'
      : 'Fullscreen + Keyboard Lock (captures Ctrl+W / Ctrl+Shift+W in Chrome) (Alt+Enter)';
  });

  // Top-right HUD Mouse Sensitivity slider
  const sensWrap = document.getElementById('hud-sens');
  const sensInput = document.getElementById('input-sens') as HTMLInputElement | null;
  const sensVal = document.getElementById('val-sens');
  const syncSensUi = (val: number): void => {
    if (sensInput) sensInput.value = val.toFixed(2);
    if (sensVal) sensVal.textContent = `${val.toFixed(2)}×`;
  };
  syncSensUi(player.getMouseSensitivity());
  player.onMouseSensitivityChange(syncSensUi);
  sensInput?.addEventListener('input', () => {
    player.setMouseSensitivity(Number(sensInput.value));
  });
  sensInput?.addEventListener('change', () => sensInput.blur());
  sensInput?.addEventListener('pointerup', () => sensInput.blur());
  sensWrap?.addEventListener('dblclick', () => {
    player.resetMouseSensitivity();
    sensInput?.blur();
  });

  window.addEventListener('keydown', (e) => {
    if (isBootLoading()) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.code === 'KeyP') {
      toggleTrailerWhenReady();
    } else if (e.code === 'KeyT') {
      triggerWipe();
    } else if (e.code === 'KeyH') {
      hud.toggleAllHud();
    } else if (e.code === 'F9') {
      hud.togglePerf();
    } else if (e.code === 'KeyM' && !e.repeat) {
      void spatialAudio.toggleMusic();
    } else if (e.code === 'KeyN' && !e.repeat) {
      void spatialAudio.toggleMute();
    } else if (e.code === 'KeyV') {
      pendingTrailerStart = false;
      if (trailer.isPlaying) trailer.stop();
      engine.setCameraMode(engine.cameraMode === 'fps' ? 'fly' : 'fps');
    } else if (e.code === 'KeyR' && engine.telemetry.zone === 'dungeon') {
      finale.reset();
      dungeon.runeWall?.reset(); // dng-8 (wave 8 rune wall, `?slice=1` only; null otherwise)
    } else if (e.code >= 'Digit1' && e.code <= 'Digit4') {
      const id = Number(e.code.replace('Digit', '')) as FilterPresetId;
      inkFilter.setWipe(1.25, 0, 0.5, 0.5, true);
      inkFilter.setPreset(id);
    }
  });

  // 6. Main Update Loop
  let elapsed = 0;
  engine.setCallbacks({
    fixedUpdate(dt) {
      elapsed += dt;
      if (trailer.isPlaying) {
        trailer.update(dt);
      } else {
        player.update(dt);
      }
      // cam-10: read-only camera bus (window.__sunlitCam), after the camera moved and before the frame update reads it
      trailer.publishCamera(dt);
      finale.update(dt);
      inkBurst.fixedUpdate(dt);
    },
    update(dt) {
      if (!trailer.isPlaying && (engine.cameraMode === 'fps' || engine.cameraMode === 'fly')) {
        player.renderUpdate(dt, engine.fixedAlpha);
      }
      updateWind(elapsed, dt, player.position);
      meadow.update(elapsed, dt);
      foliage.update(elapsed, dt, player.position);
      dungeon.update(elapsed, dt);
      portal.updateZoneAtmosphere(player.position, dt);
      ensureFreshSunShadows(meadow.sun, engine.view3d.camera.position, engine.isFrozen, CAMERA_BUS.shot);

      for (const sk of skeletons) sk.update(elapsed, dt, player.position);
      riderSkeleton.update(elapsed, dt, player.position);
      for (const sn of snails) sn.update(elapsed, dt, player.position);

      swipe.update(dt);
      popups.update(dt);
      inkFilter.update(dt);
      if (!engine.isFrozen) spatialAudio.update(dt, engine.view3d.camera, WIND.gustLevel);
      hud.update(dt, engine, inkFilter, player);
    },
    onResize(w, h) {
      portal.resize(w, h);
      trailer.layout(w, h);
    },
  });

  // Attach GPU fire13 particles module and kick async pipeline creation before boot warmup.
  const win = window as unknown as { __sunlit?: unknown; __sunlitFire13?: { attachNow?: () => void } };
  await awaitFire13Ready();
  win.__sunlitFire13?.attachNow?.();
  GPU_SIM.kickAttach();

  // Warmup WebGPU pipelines across Meadow + Dungeon Vestibule/Exit/Stairs/Nave/Sanctum before first interactive frame
  // so crossing the portal for the first time never stalls on late shader compilation or post-pass cache misses.
  engine.setBootWarmupPoses([
    // Crystal Nave looking south across skeletons, abyss, sanctum chest & vault wall
    {
      zone: 'dungeon',
      position: [DUNGEON_ORIGIN.x + 16.0, DUNGEON_ORIGIN.y - 1.5, DUNGEON_ORIGIN.z - 10.0],
      target: [DUNGEON_ORIGIN.x + 16.0, DUNGEON_ORIGIN.y - 4.0, DUNGEON_ORIGIN.z - 58.0],
      fov: 115,
    },
  ]);
  trailer.publishCamera(0);
  syncFoliageChunksNow();
  meadow.sun.refreshShadows();
  if (overlappedSession) {
    let disposeDeferredPrewarm: (() => void) | null = null;
    const unregDeferredPrewarm = registerBootPrecompileHook((active) => {
      if (active && getBootPrecompileTier() === 2) {
        if (!disposeDeferredPrewarm) {
          disposeDeferredPrewarm = attachDeferredMeadowPrewarm(engine.dungeonRoot, {
            x: DUNGEON_ORIGIN.x + 16,
            y: DUNGEON_ORIGIN.y - 2.0,
            z: DUNGEON_ORIGIN.z - 16,
          });
        }
      } else if (!active) {
        disposeDeferredPrewarm?.();
        disposeDeferredPrewarm = null;
        unregDeferredPrewarm();
      }
    });
    await engine.finishOverlappedBoot(overlappedSession, 1, async () => {
      await runDeferredMeadowStage3Loads();
      await overlappedMeadow?.attachDeferred((geo) => engine.prepackGeometry(geo));
    });
  } else {
    bootProgress.setPhase('Compiling shaders', 40);
    const boot = engine.warmupAsync(1);
    if (boot) await boot;
  }
  void Vector3;
  let fullyLoadedPromise: Promise<void> | null = null;
  const whenFullyLoaded = (): Promise<void> => {
    if (!fullyLoadedPromise) {
      boostTier2Compile();
      fullyLoadedPromise = (async () => {
        await whenDungeonReady();
        await engine.whenDeferredAttached();
        hydrateAllFoliageNow();
        const wt = (globalThis as { __waterTexReady?: Promise<unknown> }).__waterTexReady;
        if (wt) await wt.catch(() => {});
      })();
    }
    return fullyLoadedPromise;
  };
  const isAutoplay = new URLSearchParams(location.search).get('autoplay') === '1';
  if (isAutoplay) {
    bootProgress.setPhase('Preparing audio', 96);
    await Promise.all([whenFullyLoaded(), spatialAudio.unlock().catch(() => {})]);
    trailer.start();
  }
  hud.update(1, engine, inkFilter, player);
  bootProgress.finish();
  if (!isAutoplay) {
    if (overlappedMode) void whenDungeonReady().then(() => startIdleFoliageHydration());
    else startIdleFoliageHydration();
  }

  // 7. Capture/debug API for tools/shoot.mjs (lead-owned; do not remove).
  // Each call puts the demo into a deterministic state for a screenshot.
  let graphDebugger: RenderGraphDebugger | null = null;
  (window as unknown as { __sunlit: unknown }).__sunlit = {
    ready: true,
    whenDungeonReady,
    whenFullyLoaded,
    engine,
    inkFilter,
    bloomEffect,
    audio: spatialAudio.debugApi,
    /** Ink burst dev/capture API (ink-burst): trigger, at, clear, enabled, debugMask, state. */
    inkBurst: inkBurst.debugApi,
    /** Jump to bookmark 1-7 (same as F1-F7). Resets 'cinematic' camera mode back to 'fps' so view matches a fresh page. */
    bookmark: (slot: 1 | 2 | 3 | 4 | 5 | 6 | 7) => {
      if (engine.cameraMode === 'cinematic') engine.setCameraMode('fps');
      trailer.jumpToBookmark(slot);
      trailer.publishCamera(0);
      syncFoliageChunksNow();
      engine.taa.reset();
    },
    /** Fire an F swipe now (capture hook for the meadow's swipe answer, wave 5 nature). */
    swipe: () => player.performSwipe(),
    /** Set filter preset 1-4 instantly. */
    preset: (id: FilterPresetId) => inkFilter.setPreset(id, true),
    /** Freeze the ink->color wipe at a progress value (0 = all ink, 1.25 = all color). */
    wipe: (progress: number, mode: 0 | 1 = 0) => inkFilter.setWipe(progress, mode, 0.5, 0.5, true),
    /** Hide or show the DOM HUD. */
    hud: (visible: boolean) => {
      document.body.classList.toggle('hud-hidden', !visible);
      if (!visible) bootProgress.hideNow();
    },
    /** Deterministically run all updates for `seconds` at 60 Hz (no rendering). */
    advance: (seconds: number) => engine.advance(seconds),
    /** Stop/start the ticker. While frozen nothing updates or renders; call render(). */
    freeze: (frozen: boolean) => {
      engine.setFrozen(frozen);
      if (frozen) engine.taa.reset();
    },
    /** Render one frame now (use while frozen). */
    render: () => {
      trailer.publishCamera(0);
      syncFoliageChunksNow();
      flushProbeBake();
      meadow.sun.refreshShadows();
      engine.app.render();
    },
    /** Converge TAA over `n` jittered renders at the current frozen pose. */
    convergeTaa: (n = 8) => {
      meadow.sun.refreshShadows();
      engine.taa.converge(n);
    },
    /** Start the chest finale and fast-forward it by `seconds`. */
    chest: (seconds = 0) => {
      trailer.jumpToBookmark(6);
      finale.start();
      engine.advance(seconds);
    },
    /** Start the trailer and fast-forward it to `seconds`. */
    trailer: (seconds = 0) => {
      trailer.start();
      engine.advance(seconds);
    },
    /** Render one frame and return draw-call / mesh / material / triangle totals. */
    stats: () => {
      graphDebugger ??= new RenderGraphDebugger({ view: engine.view3d });
      meadow.sun.refreshShadows();
      engine.app.render();
      const snap = graphDebugger.capture();
      if (!snap) return null;
      const passes: Record<string, { draws: number; meshes: number; tris: number }> = {};
      for (const b of snap.batches) {
        for (const p of b.passes) {
          const e = (passes[p.name] ??= { draws: 0, meshes: 0, tris: 0 });
          e.draws += p.drawCallCount;
          e.meshes += p.renderableCount;
          for (const d of p.draws) e.tris += d.drawnTriangleCount ?? d.sourceTriangleCount ?? 0;
        }
      }
      return { summary: snap.summary, passes };
    },
    /** Place the camera freely (fly mode) at a position looking at a target. */
    camera: (px: number, py: number, pz: number, tx: number, ty: number, tz: number) => {
      if (trailer.isPlaying) trailer.stop();
      engine.setCameraMode('cinematic');
      engine.setZone(py < DUNGEON_ORIGIN.y * 0.5 ? 'dungeon' : 'meadow');
      engine.view3d.camera.position.set(px, py, pz);
      engine.view3d.camera.lookAt(new Vector3(tx, ty, tz));
      player.position.set(px, py, pz);
      trailer.publishCamera(0);
      syncFoliageChunksNow();
      meadow.sun.refreshShadows();
      engine.taa.reset();
    },
    telemetry: () => ({ ...engine.telemetry }),
    /** Get or set opt-in Dynamic Resolution Scaling target FPS (0 | 60 | 90 | 120). */
    drs: (fps?: 0 | 60 | 90 | 120) => {
      if (fps !== undefined) engine.drs.setTarget(fps);
      return engine.drs.getStatus();
    },
    /** Read the current FPS feel & locomotion debug state. */
    fps: () => player.getFeelDebug(),
    /** Get or set mouse look sensitivity multiplier (0.1 - 3.0). */
    sensitivity: (v?: number) => {
      if (v !== undefined) player.setMouseSensitivity(v);
      return player.getMouseSensitivity();
    },
    /** Read the current camera (position, Euler rotation) and the player pose, for harness checks (--print). */
    cameraPose: () => {
      const c = engine.view3d.camera;
      return {
        position: { x: c.position.x, y: c.position.y, z: c.position.z },
        quaternion: { x: c.quaternion.x, y: c.quaternion.y, z: c.quaternion.z, w: c.quaternion.w },
        fov: c.fov,
        yaw: player.yaw,
        pitch: player.pitch,
        player: { x: player.position.x, y: player.position.y, z: player.position.z },
      };
    },
    /** Set the deterministic look clock (sky drift, rims, flicker). The harness sets 0 before every view. */
    lookTime: (t: number) => setLookTime(t),
    /** Set the scene clock (wind, shader time passed through `elapsed`). The harness sets 0 before every view. */
    sceneTime: (t: number) => {
      elapsed = t;
      // A stale swipe from an earlier view must never show in a capture.
      WIND.swipe.t = -1e9;
      engine.taa.reset();
    },
    /** Loaded GLB keys and a geometry accessor (for quick model checks in --eval). */
    models: listModels,
    modelGeometry: getModelGeometry,
    /**
     * Drop a loaded GLB into the live scene with a plain toon material + vertex colors, for checking
     * an asset in context before it is integrated. Example (harness --eval):
     *   __sunlit.previewModel('landmarks/windmill', 0, 3, -30, 1, 0)
     */
    previewModel: (key: string, x: number, y: number, z: number, scale = 1, yaw = 0, meshName?: string) => {
      const dungeonSide = y < DUNGEON_ORIGIN.y * 0.5;
      const parent = dungeonSide ? engine.dungeonRoot : engine.overworldRoot;
      const mesh = new Mesh3D({
        geometry: getModelGeometry(key, meshName),
        material: makeToon('stone', { vertexColors: true, zone: dungeonSide ? 'dungeon' : 'meadow' }),
        position: { x, y, z },
        scale: { x: scale, y: scale, z: scale },
        rotation: { x: 0, y: yaw, z: 0 },
        castShadow: !dungeonSide,
        label: `preview:${key}`,
      });
      parent.addChild(mesh);
      return mesh.label;
    },
    /** Instance N copies of a GLB mesh in a GPU-culled BatchedMesh3D on a grid (batching check). */
    previewBatch: (key: string, meshName: string | undefined, count: number, x: number, y: number, z: number, spacing = 2) => {
      const dungeonSide = y < DUNGEON_ORIGIN.y * 0.5;
      const batch = new BatchedMesh3D({ size: count, cull: 'gpu', label: `previewBatch:${key}`, parent: dungeonSide ? engine.dungeonRoot : engine.overworldRoot });
      const geo = getModelGeometry(key, meshName);
      const mat = makeToon('stone', { vertexColors: true, zone: dungeonSide ? 'dungeon' : 'meadow' });
      const m = new Matrix4();
      const side = Math.ceil(Math.sqrt(count));
      for (let i = 0; i < count; i++) {
        batch.setGeometryAt(i, geo);
        batch.setMaterialAt(i, mat);
        m.makeRotationY(i * 0.7).setPosition({ x: x + (i % side) * spacing, y, z: z + Math.floor(i / side) * spacing });
        batch.setMatrixAt(i, m);
        batch.setPassesAt(i, dungeonSide ? RenderPassBit.OPAQUE : RenderPassBit.OPAQUE | RenderPassBit.SHADOW);
      }
      return batch.label;
    },
    /** Seek / inspect Vault of the Solar Wyrm showcase (teleports & seeks timeline). */
    vaultView: (t = 11.0, inside = false) => {
      engine.setZone('dungeon');
      if (inside) {
        player.teleportTo(DUNGEON_ORIGIN.x + 16.0, DUNGEON_ORIGIN.y - 2.7, DUNGEON_ORIGIN.z - 62.5, 0.0, 0.06);
      } else {
        player.teleportTo(DUNGEON_ORIGIN.x + 12.2, DUNGEON_ORIGIN.y - 2.5, DUNGEON_ORIGIN.z - 50.0, -0.30, 0.09);
      }
      dungeon.runeWall?.seek(t);
      engine.taa.reset();
    },
  };
  // dng-8 (wave 8 rune wall, `?slice=1` only): `?secret=1` boots into the showcase (bookmark 7)
  (window as unknown as { __sunlitFps?: () => ReturnType<PlayerController['getFeelDebug']> }).__sunlitFps = () =>
    player.getFeelDebug();
  if (dungeon.runeWall && new URLSearchParams(location.search).get('secret') === '1') trailer.jumpToBookmark(7);
  window.addEventListener('beforeunload', () => spatialAudio.destroy());
}

void bootstrap();
