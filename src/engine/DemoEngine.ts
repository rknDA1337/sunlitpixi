import {
  BatchedMesh3D,
  Container3D,
  type Geometry3D,
  Quaternion,
  Vector3,
  type ColorHandle,
  type Fog,
  type Hemisphere,
  type Pass3D,
  type RenderGraph,
  type RenderSession,
  View3D,
} from '@pixi/3d';
import { Application, Container, WebGPURenderer } from 'pixi.js';
import { AA } from './aaFlag';
import { DrsController, type DrsTargetFps } from './drsController';
import { installLessEqualDepth } from './depthPrepass';
import { installMipStorageUsage, precompileSpdAsync } from '../look/spdDownsample';
import { precompileHiZAsync } from '../look/hiz/HiZPass';
import { flushProbeBake, setProbeBakeDeferred } from '../look/gi';
import { precompileProbeBakeAsync } from '../look/gi/probes/SunlitProbeBakery';
import { GPU_SIM } from '../fx/gpuSim/GpuSimScheduler';
import { CAMERA_BUS } from '../director/cameraBus';
import { AssetRegistry } from './AssetRegistry';
import { AudioHooks } from './AudioHooks';
import { createSunlitGraph3D, type SunlitGraphHooks } from './createSunlitGraph3D';
import { tickLook } from '../look/lookClock';
import { WHOOSH_FOV_DEG, tickWhoosh, whooshFovKick } from '../look/whoosh';
import '../look/materials'; // installs the calibrated ToonMaterial defaults (celToonBit)
import { LIGHTS, MEADOW_FOG } from '../look/palette';
import { installMipCap } from '../look/mipCap';
import { PERF14 } from '../look/perf14Flag';
import { PERF15 } from '../look/perf15Flag';
import { TaaController } from '../look/post/TaaController';
import { upgradeColorHandleToDisplayRes } from '../look/post/TaaEffect';
import { REFL10 } from '../look/refl/refl10Flag';
import { SLICE } from '../look/pbr/sliceFlag';
import { loadSliceEnv, applySliceEnv, awaitDungeonSliceEnv } from '../look/pbr/sliceEnv';
import { hasVisibleRefractiveMesh } from '../world/meadow/stream/refractiveRegistry';
import {
  BOOT_ASYNC,
  BOOT_TIER,
  beginBootCompileSession,
  type BootCompileSession,
  getBootPrecompileTier,
  isBootPrecompiling,
  isDungeonReady,
  precompileBootPipelines,
  setBootDetachedRoots,
  setBootPrecompiling,
  setBootWarmupActive,
  whenDungeonReady,
} from './bootCompile';
import { createGpuDevice } from './gpuDevice';
import { installGpuProfiler } from './gpuProfiler';

export type CameraMode = 'fps' | 'fly' | 'trailer' | 'cinematic';
export type WorldZone = 'meadow' | 'dungeon';

export interface EngineTelemetry {
  fps: number;
  frameMs: number;
  rendererType: string;
  zone: WorldZone;
  cameraMode: CameraMode;
  drsTargetFps: number;
  renderScale: number;
}

export interface DemoSceneCallbacks {
  fixedUpdate?: (dt: number) => void;
  update?: (dt: number) => void;
  onResize?: (width: number, height: number) => void;
}

export interface BootWarmupPose {
  zone: WorldZone;
  position: readonly [number, number, number];
  target: readonly [number, number, number];
  fov?: number;
}

/**
 * Core WebGPU-first PixiJS v8 + `@pixi/3d` engine for Sunlit Ink.
 *
 * - Enforces `preference: 'webgpu'` (with clean fallback notice if WebGPU is unavailable).
 * - Maintains mutable `environment`, `background`, and linear `fog` objects (never changing `fog.type`).
 * - Owns a deterministic 60 Hz fixed-step accumulator and single CameraMode state machine.
 */
export class DemoEngine {
  readonly app: Application;
  readonly view3d: View3D;
  readonly worldRoot: Container3D;
  readonly overworldRoot: Container3D;
  readonly dungeonRoot: Container3D;
  readonly hudLayer: Container;
  readonly audio: AudioHooks;
  readonly assets: AssetRegistry;
  readonly taa: TaaController;
  readonly drs: DrsController;

  /** Hemisphere fill for PBR materials (ToonMaterial ignores it). Values: look/palette.ts. */
  readonly environment: Hemisphere = {
    skyColor: LIGHTS.meadow.hemiSky,
    groundColor: LIGHTS.meadow.hemiGround,
    intensity: LIGHTS.meadow.hemiIntensity,
  };

  /** Linear fog; look/zoneAtmosphere.ts mutates it per zone (never change `type`). */
  readonly fog: Fog = {
    type: 'linear',
    color: MEADOW_FOG.color,
    near: MEADOW_FOG.near,
    far: MEADOW_FOG.far,
  };

  readonly telemetry: EngineTelemetry = {
    fps: 60,
    frameMs: 16.6,
    rendererType: 'webgpu',
    zone: 'meadow',
    cameraMode: 'fps',
    drsTargetFps: PERF15.drsTarget,
    renderScale: AA.renderScale,
  };

  /** Camera field of view (degrees); the portal whoosh breathes it by WHOOSH_FOV_DEG (look/whoosh.ts). */
  static readonly BASE_FOV = 62;
  /**
   * Trailer FOV override (lead, wave 4): the opening crane-in eases 52 -> 62. null = BASE_FOV. The whoosh kick still
   * adds on top. The trailer sets it every frame as a pure function of its clock and clears it in stop().
   */
  private fovOverride: number | null = null;
  private vaultFovBoost = 0;
  private playerFovOffset = 0;

  setFovOverride(fov: number | null): void {
    this.fovOverride = fov;
  }

  setVaultFovBoost(deg: number): void {
    this.vaultFovBoost = deg;
  }

  setPlayerFovOffset(deg: number): void {
    this.playerFovOffset = deg;
  }

  private readonly fixedDt = 1 / 60;
  private accumulator = 0;
  private callbacks: DemoSceneCallbacks = {};
  private warmupPoses: readonly BootWarmupPose[] = [];
  private destroyed = false;
  private ownedDevice: GPUDevice | null = null;
  private spdComputePromise: Promise<void> = Promise.resolve();
  private bgComputePromise: Promise<void> = Promise.resolve();
  private dungeonDetached = false;
  private deferredMeadowRoot: Container3D | null = null;
  private deferredMeadowParent: Container3D | null = null;
  private deferredAttached = false;
  private resolveDeferredAttached: (() => void) | null = null;
  private readonly deferredAttachedPromise: Promise<void>;

  get isDeferredAttached(): boolean {
    return this.deferredAttached;
  }

  whenDeferredAttached(): Promise<void> {
    return this.deferredAttachedPromise;
  }

  private markDeferredAttached(): void {
    this.deferredAttached = true;
    this.resolveDeferredAttached?.();
    this.resolveDeferredAttached = null;
  }

  private invalidateSubtreeBatches(root: Container3D): void {
    const walk = (node: Container3D): void => {
      if (node instanceof BatchedMesh3D) {
        const b = (node as unknown as {
          batch?: { invalidateDrawCaches(): void; invalidate(i: number): void; items: unknown[] };
        }).batch;
        if (b) {
          b.invalidateDrawCaches();
          for (let i = 0; i < b.items.length; i++) b.invalidate(i);
        }
      }
      for (const ch of node.children as Container3D[]) walk(ch);
    };
    walk(root);
  }

  setDeferredMeadowRoot(root: Container3D | null): void {
    this.deferredMeadowRoot = root;
    this.deferredMeadowParent = root?.parent ?? null;
  }

  private syncBootDetachedRoots(): void {
    if (BOOT_TIER !== 'split') return;
    const roots: Container3D[] = [];
    if (this.dungeonDetached || this.dungeonRoot.parent !== this.worldRoot) roots.push(this.dungeonRoot);
    if (this.deferredMeadowRoot && this.deferredMeadowRoot.parent !== this.deferredMeadowParent) {
      roots.push(this.deferredMeadowRoot);
    }
    setBootDetachedRoots(roots);
  }

  private detachDeferredMeadow(): void {
    if (this.deferredMeadowRoot?.parent) {
      this.deferredMeadowParent = this.deferredMeadowRoot.parent;
      this.deferredMeadowParent.removeChild(this.deferredMeadowRoot);
    }
  }

  private attachDeferredMeadow(): void {
    if (!this.deferredMeadowRoot) return;
    if (this.deferredMeadowParent && this.deferredMeadowRoot.parent !== this.deferredMeadowParent) {
      this.deferredMeadowParent.addChild(this.deferredMeadowRoot);
    }
    this.deferredMeadowRoot.visible = true;
    this.invalidateSubtreeBatches(this.deferredMeadowRoot);
    this.syncBootDetachedRoots();
  }

  private constructor(
    app: Application,
    ownedDevice: GPUDevice | null = null,
    roots?: { overworldRoot?: Container3D; dungeonRoot?: Container3D },
  ) {
    this.app = app;
    this.ownedDevice = ownedDevice;
    this.deferredAttachedPromise = new Promise<void>((r) => {
      this.resolveDeferredAttached = r;
    });
    this.audio = new AudioHooks();
    this.assets = new AssetRegistry();

    // Look calibration (look-dev, docs/art-bible.md): the scene renders as LINEAR light
    // ('custom'); InkFilterEffect (always the last pass) applies exposure, a hue-preserving filmic
    // shoulder and the display encode in the same full-screen pass as the grade and ink. Greens and
    // golds stay saturated (no ACES hue skew) and the separate tone-mapping output pass is saved.
    // The meadow sky is a WGSL dome (look/skyDome.ts); the background is the fog colour.
    this.view3d = new View3D({
      autoResize: true,
      shadowQuality: 'high',
      toneMapping: 'custom',
      exposure: 1,
      resolution: AA.renderScale === 1 ? 'inherit' : app.renderer.resolution * AA.renderScale,
      environment: this.environment,
      background: this.fog.color,
      fog: this.fog,
      graph: (renderer, options) => {
        const inkPass = options.passes?.find((p) => 'activePresetId' in p) as
          | { activePresetId?: number }
          | undefined;
        const hooks: SunlitGraphHooks = {
          shouldRunRefraction: (session: RenderSession): boolean => {
            if (!PERF14.on) return true;
            if (isBootPrecompiling()) return getBootPrecompileTier() !== 2;
            return (
              this.telemetry.zone === 'meadow' &&
              this.overworldRoot.visible &&
              hasVisibleRefractiveMesh(session.view3d.camera)
            );
          },
          shouldRunWaterSsr: (session: RenderSession): boolean => {
            if (isBootPrecompiling()) return getBootPrecompileTier() !== 2;
            return (
              this.telemetry.zone === 'meadow' &&
              this.overworldRoot.visible &&
              hasVisibleRefractiveMesh(session.view3d.camera)
            );
          },
          shouldRunSceneHiZ: (): boolean => {
            if (!REFL10.on) return false;
            if (isBootPrecompiling()) return getBootPrecompileTier() !== 1;
            return this.telemetry.zone === 'dungeon' && (inkPass?.activePresetId ?? 1) !== 3;
          },
        };
        const graph = createSunlitGraph3D(renderer, options, hooks);
        if (AA.mode === 'taa') {
          upgradePostTaaChainToDisplayRes(graph);
        }
        return graph;
      },
    });
    this.taa = new TaaController(app, this.view3d);
    this.drs = new DrsController(this, PERF15.drsTarget as DrsTargetFps);
    this.view3d.camera.fov = DemoEngine.BASE_FOV;
    this.view3d.camera.near = 0.1;
    // (light-8, wave 8 item 4) near-cascade sun shadows: the library's wider PCF with the slice on (`sliceShadow=0` = pcf)
    if (SLICE.on && SLICE.shadow) this.view3d.shadowFilter = 'pcf-high';
    this.view3d.camera.far = 420;

    // Never clear or hide `view3d.root` — it owns `view3d.camera`.
    this.worldRoot = new Container3D({ label: 'world-root', parent: this.view3d.root });
    if (roots?.overworldRoot) {
      this.overworldRoot = roots.overworldRoot;
      this.worldRoot.addChild(this.overworldRoot);
    } else {
      this.overworldRoot = new Container3D({ label: 'overworld-root', parent: this.worldRoot });
    }
    if (roots?.dungeonRoot) {
      this.dungeonRoot = roots.dungeonRoot;
      this.worldRoot.addChild(this.dungeonRoot);
    } else {
      this.dungeonRoot = new Container3D({ label: 'dungeon-root', parent: this.worldRoot });
    }

    this.hudLayer = new Container({ label: 'hud-layer' });
    this.app.stage.addChild(this.view3d, this.hudLayer);

    this.wireLoop();
  }

  static async create(
    mount: HTMLElement = document.body,
    opts?: { deferEnv?: boolean; overworldRoot?: Container3D; dungeonRoot?: Container3D },
  ): Promise<DemoEngine | null> {
    if (!('gpu' in navigator) || !navigator.gpu) {
      const fallback = document.getElementById('webgpu-fallback');
      if (fallback) fallback.hidden = false;
      return null;
    }

    const gpu = await createGpuDevice();
    if (!gpu) {
      const fallback = document.getElementById('webgpu-fallback');
      if (fallback) fallback.hidden = false;
      return null;
    }
    installLessEqualDepth(gpu.device);
    installMipStorageUsage(gpu.device);
    void gpu.device.lost.then((info) => {
      if (!engineRef?.destroyed) console.warn('[DemoEngine] WebGPU device lost:', info.reason, info.message);
    });

    let engineRef: DemoEngine | null = null;
    const app = new Application();
    const rendererOpts = {
      gpu: gpu as unknown as undefined,
      antialias: AA.mode === 'msaa',
      resizeTo: window,
      resolution: Math.min(window.devicePixelRatio || 1, 2),
      autoDensity: true,
      backgroundColor: 0x8fd3ff,
      // Pixi 8.23 GCSystem destroys GPU buffers still held by cached @pixi/3d render bundles; fixed scene needs no GC.
      gcActive: false,
    };
    // Initialize WebGPURenderer directly so Pixi doesn't re-probe isWebGPUSupported() with a duplicate requestAdapter/Device.
    const renderer = new WebGPURenderer();
    await renderer.init(rendererOpts as never);
    // Ensure Pixi's async GpuLimitsSystem._detectOverrideConstantsSupport probe settles
    // before any shader capture/compile so Tier-1 dry frames and live frames emit identical WGSL.
    gpu.device.pushErrorScope('validation');
    await gpu.device.popErrorScope().catch(() => null);
    await Promise.resolve();
    const spdComputePromise = BOOT_ASYNC ? precompileSpdAsync(gpu.device) : Promise.resolve();
    const bgComputePromise = BOOT_ASYNC
      ? Promise.all([
          precompileProbeBakeAsync(gpu.device),
          precompileHiZAsync(gpu.device),
        ]).then(() => undefined)
      : Promise.resolve();
    app.renderer = renderer;
    const appPlugins = (Application as unknown as {
      _plugins?: Array<{ init(this: Application, opts: unknown): void }>;
    })._plugins;
    appPlugins?.forEach((plugin) => plugin.init.call(app, rendererOpts));
    app.ticker.stop();

    app.canvas.className = 'sunlit-canvas';
    app.canvas.addEventListener('wheel', (e) => e.preventDefault(), { passive: false });
    mount.appendChild(app.canvas);

    const engine = new DemoEngine(app, gpu.device, opts);
    engine.spdComputePromise = spdComputePromise;
    engine.bgComputePromise = bgComputePromise;
    engineRef = engine;
    installMipCap(app.renderer);
    installGpuProfiler(app, engine.view3d);
    if (SLICE.on && !opts?.deferEnv) await loadSliceEnv(engine.view3d);
    engine.telemetry.rendererType = app.renderer.name ?? 'webgpu';
    return engine;
  }

  get cameraMode(): CameraMode {
    return this.telemetry.cameraMode;
  }

  setCameraMode(mode: CameraMode): void {
    this.telemetry.cameraMode = mode;
    if (mode !== 'fps' && mode !== 'fly') this.playerFovOffset = 0;
  }

  ensureDungeonAttached(): void {
    if (!this.destroyed && (this.dungeonDetached || this.dungeonRoot.parent !== this.worldRoot)) {
      this.dungeonDetached = false;
      this.worldRoot.addChild(this.dungeonRoot);
      this.invalidateSubtreeBatches(this.dungeonRoot);
      this.syncBootDetachedRoots();
    }
  }

  setZone(zone: WorldZone): void {
    this.telemetry.zone = zone;
    if (zone === 'dungeon') {
      this.ensureDungeonAttached();
      if (SLICE.on) applySliceEnv(this.view3d, 1);
    }
  }

  setPersistentPasses(passes: Pass3D[]): void {
    this.view3d.passes = passes;
  }

  setCallbacks(callbacks: DemoSceneCallbacks): void {
    // The look clock (sky drift, cloud-shadow offsets) ticks right after the scene update, both in
    // the ticker and in advance(), so frozen captures stay deterministic.
    const update = callbacks.update;
    this.callbacks = {
      ...callbacks,
      update: (dt: number) => {
        update?.(dt);
        tickLook(dt);
        // portal whoosh (wave 3): one clock for the filter ripple and the FOV kick (62 -> 65 -> 62)
        tickWhoosh(dt);
        const playerFov = this.telemetry.cameraMode === 'fps' || this.telemetry.cameraMode === 'fly' ? this.playerFovOffset : 0;
        const fov = (this.fovOverride ?? DemoEngine.BASE_FOV) + playerFov + WHOOSH_FOV_DEG * whooshFovKick() + this.vaultFovBoost;
        if (this.view3d.camera.fov !== fov) this.view3d.camera.fov = fov;
      },
    };
  }

  /** Registers extra viewpoints (e.g. Dungeon Vestibule/Nave) visited during boot shader precompile & warmup. */
  setBootWarmupPoses(poses: readonly BootWarmupPose[]): void {
    this.warmupPoses = poses;
  }

  private preReserveDeferredGeometryAtlas(): void {
    const pipes = (
      this.app.renderer as unknown as {
        renderPipes?: {
          view3d?: {
            atlasPool?: {
              _atlases?: Record<
                string,
                {
                  attributeKey?: string;
                  _vertexCount: number;
                  _indexCount: number;
                  _ensureVertexCapacity(n: number): void;
                  _ensureIndexCapacity(n: number): void;
                  update(): void;
                }
              >;
            };
          };
        };
      }
    ).renderPipes?.view3d?.atlasPool?._atlases;
    if (!pipes) return;
    for (const atlas of Object.values(pipes)) {
      const key = atlas.attributeKey ?? '';
      if (
        key === 'aColor:unorm16x4|aNormal:snorm16x4|aPosition:float32x3|' ||
        key === 'aColor:unorm8x4|aNormal:snorm8x4|aPosition:float32x3|' ||
        key === 'aColor:unorm8x4|aNormal:snorm16x4|aPosition:float32x3|'
      ) {
        atlas._ensureVertexCapacity(Math.max(atlas._vertexCount + 900_000, 1_900_000));
        atlas._ensureIndexCapacity(Math.max(atlas._indexCount + 2_700_000, 6_600_000));
      } else if (key === 'aNormal:snorm16x4|aPosition:float32x3|' || key === 'aNormal:snorm8x4|aPosition:float32x3|') {
        atlas._ensureVertexCapacity(Math.max(atlas._vertexCount + 45_000, 120_000));
        atlas._ensureIndexCapacity(Math.max(atlas._indexCount + 120_000, 400_000));
      }
    }
  }

  /** Allocates and uploads a single static geometry into @pixi/3d's GeometryAtlas incrementally. */
  prepackGeometry(geometry: Geometry3D | null | undefined): void {
    if (!geometry || this.destroyed) return;
    const renderer = this.app.renderer as unknown as {
      renderPipes?: {
        view3d?: {
          atlasPool?: {
            _atlases?: Record<string, { _vertexBuffer: unknown; _indexBuffer: unknown }>;
            allocate(g: Geometry3D): { atlas?: { _vertexBuffer: unknown; _indexBuffer: unknown } } | null;
            update(): void;
          };
        };
      };
      buffer?: { updateBuffer(b: unknown): void };
    };
    const pool = renderer.renderPipes?.view3d?.atlasPool;
    if (!pool || !geometry.indexBuffer?.data) return;
    for (const attr of Object.values(geometry.attributes)) {
      if ((attr as { instance?: boolean }).instance) return;
    }
    const alloc = pool.allocate(geometry);
    pool.update();
    if (alloc?.atlas && renderer.buffer) {
      renderer.buffer.updateBuffer(alloc.atlas._vertexBuffer);
      renderer.buffer.updateBuffer(alloc.atlas._indexBuffer);
    }
  }

  /** Renders silent warmup frames so WebGPU pipelines and caches populate before playback. */
  warmup(frames = 1): void {
    const cam = this.view3d.camera;
    const origPos = new Vector3(cam.position.x, cam.position.y, cam.position.z);
    const origQuat = new Quaternion(cam.quaternion.x, cam.quaternion.y, cam.quaternion.z, cam.quaternion.w);
    const origFov = cam.fov;
    const origZone = this.telemetry.zone;
    const origOverworld = this.overworldRoot.visible;
    const origDungeon = this.dungeonRoot.visible;

    try {
      this.setZone(origZone);
      this.overworldRoot.visible = origOverworld;
      this.dungeonRoot.visible = origDungeon;
      cam.fov = origFov;
      cam.position.copyFrom(origPos);
      cam.quaternion = origQuat;

      setBootWarmupActive(false);
      if (SLICE.on) applySliceEnv(this.view3d, origZone === 'dungeon' ? 1 : 0);
      for (let i = 0; i < frames; i++) {
        this.app.render();
      }
      this.taa.reset();
    } finally {
      this.setZone(origZone);
      this.overworldRoot.visible = origOverworld;
      this.dungeonRoot.visible = origDungeon;
      cam.fov = origFov;
      cam.position.copyFrom(origPos);
      cam.quaternion = origQuat;
      if (SLICE.on) applySliceEnv(this.view3d, origZone === 'dungeon' ? 1 : 0);
      setBootWarmupActive(false);
    }
  }

  /**
   * boot-11 (default ON with the slice; `?bootAsync=0` = off): compiles the boot pipelines in parallel first (dry frames +
   * `createRenderPipelineAsync`, src/engine/bootCompile.ts), pre-bakes dungeon IBL, then runs warmup frames across
   * registered dungeon viewpoints + Meadow so bundles, post passes & shaders are 100% warm before first portal entry.
   */
  warmupAsync(frames = 1): Promise<void> | undefined {
    if (!BOOT_ASYNC) {
      setBootPrecompiling(true);
      try {
        this.warmup(frames);
        this.markDeferredAttached();
        if (!this.destroyed && !this.frozen) this.app.ticker.start();
      } finally {
        setBootPrecompiling(false);
      }
      return undefined;
    }
    return this.bootWarmup(frames);
  }

  /** Starts overlapped Stage-1 dry capture and async pipeline compilation before remaining world pieces build. */
  async startOverlappedBoot(
    spawnPos: readonly [number, number, number],
    spawnLookAt: readonly [number, number, number],
  ): Promise<BootCompileSession | null> {
    if (!BOOT_ASYNC || BOOT_TIER !== 'split') return null;
    this.app.ticker.stop();
    const canvas = this.app.canvas as HTMLCanvasElement;
    canvas.style.visibility = 'hidden';
    setBootWarmupActive(true);
    await this.spdComputePromise;

    const onTierTransition = (tier: 0 | 1 | 2): void => this.applyBootTierTransition(tier);
    const session = beginBootCompileSession(
      this.app,
      () => (this.view3d as unknown as { _invalidateBundleCaches(): void })._invalidateBundleCaches(),
      onTierTransition,
    );
    if (!session) {
      setBootWarmupActive(false);
      canvas.style.visibility = '';
      return null;
    }

    this.setZone('meadow');
    this.overworldRoot.visible = true;
    const cam = this.view3d.camera;
    cam.fov = DemoEngine.BASE_FOV;
    cam.position.set(spawnPos[0], spawnPos[1], spawnPos[2]);
    cam.lookAt(new Vector3(spawnLookAt[0], spawnLookAt[1], spawnLookAt[2]));
    CAMERA_BUS.pos[0] = spawnPos[0];
    CAMERA_BUS.pos[1] = spawnPos[1];
    CAMERA_BUS.pos[2] = spawnPos[2];
    session.captureTier1Wave(undefined, true);
    return session;
  }

  /** Captures remaining Stage-1 pipelines, awaits Tier-1 completion, captures Tier-2 poses, and warms up. */
  async finishOverlappedBoot(
    session: BootCompileSession,
    frames = 1,
    onBackgroundStage3?: () => Promise<void>,
  ): Promise<void> {
    const cam = this.view3d.camera;
    const origPos = new Vector3(cam.position.x, cam.position.y, cam.position.z);
    const origQuat = new Quaternion(cam.quaternion.x, cam.quaternion.y, cam.quaternion.z, cam.quaternion.w);
    const origFov = cam.fov;
    const origZone = this.telemetry.zone;
    const origOverworld = this.overworldRoot.visible;
    const origDungeon = this.dungeonRoot.visible;
    const lookTarget = new Vector3();

    const applyPose = (idx: number): void => {
      if (idx < 0) {
        this.setZone(origZone);
        this.overworldRoot.visible = origOverworld;
        this.dungeonRoot.visible = origDungeon;
        if (SLICE.on) applySliceEnv(this.view3d, origZone === 'dungeon' ? 1 : 0);
        cam.fov = origFov;
        cam.position.copyFrom(origPos);
        cam.quaternion = origQuat;
        return;
      }
      const pose = this.warmupPoses[idx];
      if (!pose) return;
      this.setZone(pose.zone);
      this.overworldRoot.visible = pose.zone === 'meadow';
      this.dungeonRoot.visible = pose.zone === 'dungeon';
      if (SLICE.on) applySliceEnv(this.view3d, pose.zone === 'dungeon' ? 1 : 0);
      cam.fov = pose.fov ?? origFov;
      cam.position.set(pose.position[0], pose.position[1], pose.position[2]);
      lookTarget.set(pose.target[0], pose.target[1], pose.target[2]);
      cam.lookAt(lookTarget);
    };

    try {
      await Promise.all([this.bgComputePromise, awaitDungeonSliceEnv()]);
      await session.finishAndCaptureTier2(
        this.warmupPoses.length,
        applyPose,
        (tier) => this.applyBootTierTransition(tier),
      );
      await GPU_SIM.whenZoneReady('meadow', 5000, false);
      if (!this.destroyed) {
        applyPose(-1);
        this.preReserveDeferredGeometryAtlas();
        setProbeBakeDeferred(false);
        this.warmup(frames);
        const gpuDev = (this.app.renderer as unknown as { gpu?: { device?: GPUDevice } }).gpu?.device;
        if (gpuDev) await gpuDev.queue.onSubmittedWorkDone();
        if (this.destroyed) return;
        session.startTier2Compile(() =>
          Promise.all([
            GPU_SIM.whenReady(5000),
            onBackgroundStage3 ? onBackgroundStage3() : Promise.resolve(),
          ]).then(() => undefined),
        );
        void whenDungeonReady().then(() => {
          if (this.destroyed) return;
          const nextFrame = () =>
            new Promise<void>((r) =>
              typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => r()) : setTimeout(r, 0),
            );
          void (async () => {
            await nextFrame();
            if (this.destroyed) return;
            this.ensureDungeonAttached();
            await nextFrame();
            if (this.destroyed) return;
            this.attachDeferredMeadow();
            this.markDeferredAttached();
          })();
        });
        if (!this.frozen) this.app.ticker.start();
      }
    } finally {
      setBootWarmupActive(false);
      (this.app.canvas as HTMLCanvasElement).style.visibility = '';
    }
  }

  private applyBootTierTransition(tier: 0 | 1 | 2): void {
    if (BOOT_TIER !== 'split') return;
    if (tier === 1) {
      this.detachDeferredMeadow();
      if (this.dungeonRoot.parent === this.worldRoot) this.worldRoot.removeChild(this.dungeonRoot);
      this.dungeonDetached = true;
      setBootDetachedRoots(this.deferredMeadowRoot ? [this.dungeonRoot, this.deferredMeadowRoot] : [this.dungeonRoot]);
    } else if (tier === 2) {
      setBootDetachedRoots([]);
      this.ensureDungeonAttached();
      this.attachDeferredMeadow();
    } else {
      if (!isDungeonReady() && this.telemetry.zone !== 'dungeon') {
        this.detachDeferredMeadow();
        if (this.dungeonRoot.parent === this.worldRoot) this.worldRoot.removeChild(this.dungeonRoot);
        this.dungeonDetached = true;
        this.syncBootDetachedRoots();
      } else {
        setBootDetachedRoots([]);
        this.attachDeferredMeadow();
      }
    }
  }

  private async bootWarmup(frames: number): Promise<void> {
    const ticker = this.app.ticker;
    ticker.stop();
    const canvas = this.app.canvas as HTMLCanvasElement;
    const savedVisibility = canvas.style.visibility;
    canvas.style.visibility = 'hidden';
    // Provisional capture handle (ready: false) for the compile wait: modules that poll `__sunlit.engine` attach now
    // instead of after the compile (GpuSimScheduler gives up 30 s after register(); Neon r1 #2). main.ts then replaces
    // it with the full API and `ready: true`. Capture tools wait for `ready`.
    const w = window as unknown as { __sunlit?: unknown };
    if (!w.__sunlit) w.__sunlit = { ready: false, engine: this };
    const cam = this.view3d.camera;
    const origPos = new Vector3(cam.position.x, cam.position.y, cam.position.z);
    const origQuat = new Quaternion(cam.quaternion.x, cam.quaternion.y, cam.quaternion.z, cam.quaternion.w);
    const origFov = cam.fov;
    const origZone = this.telemetry.zone;
    const origOverworld = this.overworldRoot.visible;
    const origDungeon = this.dungeonRoot.visible;
    const lookTarget = new Vector3();

    const onDryFrame = (idx: number): void => {
      if (idx < 0 || idx === 0) {
        this.setZone(origZone);
        this.overworldRoot.visible = origOverworld;
        this.dungeonRoot.visible = origDungeon;
        if (SLICE.on) applySliceEnv(this.view3d, origZone === 'dungeon' ? 1 : 0);
        cam.fov = origFov;
        cam.position.copyFrom(origPos);
        cam.quaternion = origQuat;
        return;
      }
      const pose = this.warmupPoses[idx - 1];
      if (!pose) return;
      this.setZone(pose.zone);
      this.overworldRoot.visible = true;
      this.dungeonRoot.visible = true;
      if (SLICE.on) applySliceEnv(this.view3d, pose.zone === 'dungeon' ? 1 : 0);
      cam.fov = pose.fov ?? origFov;
      cam.position.set(pose.position[0], pose.position[1], pose.position[2]);
      lookTarget.set(pose.target[0], pose.target[1], pose.target[2]);
      cam.lookAt(lookTarget);
    };

    const onTierTransition = (tier: 0 | 1 | 2): void => this.applyBootTierTransition(tier);

    setBootWarmupActive(true);
    try {
      await Promise.all([this.spdComputePromise, this.bgComputePromise, awaitDungeonSliceEnv()]);
      // Frame 0 captures Tier 1 (Meadow only); extra dry frames capture Tier 2 Dungeon + Vestibule poses.
      await precompileBootPipelines(
        this.app,
        1 + this.warmupPoses.length,
        () => (this.view3d as unknown as { _invalidateBundleCaches(): void })._invalidateBundleCaches(),
        onDryFrame,
        1,
        onTierTransition,
      );
      await GPU_SIM.whenReady(5000);
    } finally {
      try {
        if (!this.destroyed) {
          this.warmup(frames);
          if (BOOT_TIER === 'split') {
            void whenDungeonReady().then(() => {
              if (!this.destroyed) {
                this.ensureDungeonAttached();
                this.attachDeferredMeadow();
                this.markDeferredAttached();
              }
            });
          } else {
            this.markDeferredAttached();
          }
          if (!this.frozen) ticker.start();
        }
      } finally {
        setBootWarmupActive(false);
        canvas.style.visibility = savedVisibility;
      }
    }
  }

  /**
   * Capture support (tools/shoot.mjs): deterministic fast-forward at 60 Hz through the same
   * fixed + frame callbacks the ticker runs. Does not render.
   */
  advance(seconds: number): void {
    const n = Math.max(0, Math.round(seconds * 60));
    this.advancing = true;
    try {
      for (let i = 0; i < n; i++) {
        this.callbacks.fixedUpdate?.(this.fixedDt);
        this.callbacks.update?.(this.fixedDt);
      }
    } finally {
      this.advancing = false;
    }
  }

  /** Capture support: stop/start the ticker (no updates, no renders while frozen). */
  setFrozen(frozen: boolean): void {
    this.frozen = frozen;
    if (frozen) {
      flushProbeBake();
      this.app.ticker.stop();
    } else {
      this.app.ticker.start();
    }
  }

  get isFrozen(): boolean {
    return this.frozen;
  }

  get fixedAlpha(): number {
    return this.frozen || this.advancing ? 1 : Math.min(Math.max(this.accumulator / this.fixedDt, 0), 1);
  }

  private frozen = false;
  private advancing = false;

  private wireLoop(): void {
    this.app.ticker.add((ticker) => {
      if (this.destroyed || this.frozen) return;
      const dt = Math.min(ticker.deltaMS / 1000, 0.1);
      if (dt > 0) {
        const instMs = dt * 1000;
        const instFps = 1 / dt;
        const alpha = 0.1;
        this.telemetry.frameMs = this.telemetry.frameMs * (1 - alpha) + instMs * alpha;
        this.telemetry.fps = this.telemetry.fps * (1 - alpha) + instFps * alpha;
        this.drs.update(instMs, this.frozen);
      }
      this.telemetry.drsTargetFps = this.drs.targetFps;
      this.telemetry.renderScale = this.drs.scale;

      if (this.callbacks.fixedUpdate) {
        this.accumulator = Math.min(this.accumulator + dt, this.fixedDt * 5);
        while (this.accumulator >= this.fixedDt) {
          this.callbacks.fixedUpdate(this.fixedDt);
          this.accumulator -= this.fixedDt;
        }
      }

      this.callbacks.update?.(dt);
    });

    this.app.renderer.on('resize', (width: number, height: number) => {
      this.drs.onResize();
      this.callbacks.onResize?.(width, height);
    });
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.markDeferredAttached();
    this.taa.destroy();
    this.audio.destroy();
    this.assets.destroy();
    this.app.destroy(true, { children: true });
    this.ownedDevice?.destroy();
    this.ownedDevice = null;
  }
}

function upgradePostTaaChainToDisplayRes(graph: RenderGraph): void {
  const passes = (graph as unknown as {
    _passes: Array<{ pass: { name: string }; colorHandles: ColorHandle[] }>;
  })._passes;
  const taaIdx = passes.findIndex((ap) => ap.pass.name === 'taa:resolve');
  if (taaIdx < 0) return;
  for (let i = taaIdx; i < passes.length; i++) {
    const ap = passes[i];
    const name = ap.pass.name;
    if (name === 'taa:resolve' || name.startsWith('dof:comp') || name === 'bloom:combine') {
      for (const h of ap.colorHandles) upgradeColorHandleToDisplayRes(graph, h);
    }
  }
}
