import { Vector3, type ColorHandle, type Container3D, type Pass3D, type RenderGraph, type RenderSession } from '@pixi/3d';
import type { Geometry, WebGLRenderer, WebGPURenderer } from 'pixi.js';
import { INK_BURST, inkBurstRadius, type InkBurstHook } from './inkBurstConfig';
import { buildInkBurstGeometry } from './inkBurstGeometry';
import { InkBurstMaskPass } from './InkBurstMaskPass';
import { InkBurstPreviewEffect } from './InkBurstPreviewEffect';

/** The engine parts the burst reads (DemoEngine satisfies it). */
export interface InkBurstEngine {
  view3d: { camera: Container3D & { near: number; far: number }; passes: readonly Pass3D[] };
  setPersistentPasses(passes: Pass3D[]): void;
}

/** Late-bound scene targets: main.ts builds the chest, finale and trailer after the post stack. */
export interface InkBurstTargets {
  chest: { root: Container3D; relic: Container3D };
  finale: { readonly isPlaying: boolean };
  trailer: { readonly isPlaying: boolean };
}

export interface InkBurstOptions {
  engine: InkBurstEngine;
  /** The ink filter: the burst registers itself as its hook (`setInkBurst`) when the filter offers one. */
  inkFilter: object;
  /** Called lazily (never during construction); may throw or return null until main.ts has built the targets. */
  targets: () => InkBurstTargets | null;
}

const INK_BURST_OPT_IN =
  typeof location !== 'undefined' && new URLSearchParams(location.search).get('inkBurst') === '1';

const V_A = new Vector3();
const V_B = new Vector3();

/**
 * Ink burst controller (owner: ink-burst; Neon's plan, docs/inkburst/neon-plan.md). Owns the burst clock (advanced
 * only in `fixedUpdate`, so the look is a pure function of time in captures and the trailer), the triggers and the
 * shared fleck geometry, and implements the ink filter's `InkBurstHook`.
 * Triggers: (1) the chest finale: 1.10 s after the relic first shows in a playing finale (finale t 3.90 s; classic
 * trailer 30.70 s), at the relic; (2) free play: key B (ignored while the trailer plays): at the relic / chest centre
 * within 18 m of the chest, else 4.5 m ahead of the camera. The origin is snapped once. A finale restart or reset clears
 * a running burst, so one never carries over into another capture view.
 */
export class InkBurstController implements InkBurstHook {
  private readonly engine: InkBurstEngine;
  private readonly inkFilter: { update?: (dt: number) => void };
  private readonly getTargets: () => InkBurstTargets | null;
  private geometry: Geometry | null = null;
  private enabledFlag = INK_BURST_OPT_IN;
  /** Burst age (s); < 0 = no burst. */
  private ageS = -1;
  readonly origin = { x: 0, y: 0, z: 0 };
  private armed = false;
  private delayS = 0;
  private prevLive = false;
  private prevPlaying = false;
  private prevRelic = false;
  private surfaceW: number = INK_BURST.surface;
  private rimW: number = INK_BURST.rim;
  private debug = false;
  private preview: InkBurstPreviewEffect | null = null;
  /** Mutated in syncPreview() (1x1 when idle, undefined when active) so idle frames don't pin full-res VRAM. */
  private readonly maskOpts: { width?: number; height?: number; format: 'rgba8unorm'; label: string } = {
    width: 1,
    height: 1,
    format: 'rgba8unorm',
    label: 'inkBurstMask',
  };
  /** Dev / capture API, exposed as `__sunlit.inkBurst` by main.ts. */
  readonly debugApi: Record<string, unknown>;

  constructor(o: InkBurstOptions) {
    this.engine = o.engine;
    this.inkFilter = o.inkFilter as { update?: (dt: number) => void };
    this.getTargets = o.targets;
    if (this.enabledFlag) {
      (o.inkFilter as { setInkBurst?: (hook: InkBurstHook | null) => void }).setInkBurst?.(this);
    }
    if (typeof window !== 'undefined') window.addEventListener('keydown', this.onKey);
    this.debugApi = this.makeDebugApi();
  }

  get age(): number {
    return Math.max(0, this.ageS);
  }

  get isActive(): boolean {
    return this.enabledFlag && this.ageS >= 0 && this.ageS < INK_BURST.duration;
  }

  /** Fixed 60 Hz step (main.ts calls it right after `finale.update(dt)`). */
  fixedUpdate(dt: number): void {
    if (!this.enabledFlag && this.ageS < 0) return;
    const t = this.targets();
    if (t) {
      const playing = t.finale.isPlaying;
      const relic = t.chest.relic.visible;
      const live = playing && relic;
      // a finale (re)start or a reset (the relic hides) ends any running burst
      if ((playing && !this.prevPlaying) || (!relic && this.prevRelic)) this.clear();
      if (live && !this.prevLive) {
        this.armed = true;
        this.delayS = 0;
      } else if (!live) {
        this.armed = false;
      } else if (this.armed) {
        this.delayS += dt;
        if (this.delayS >= INK_BURST.finaleDelay - 1e-6) {
          this.armed = false;
          if (this.enabledFlag) this.fireAt(t.chest.relic.getGlobalPosition(V_A));
          this.prevLive = live;
          this.prevPlaying = playing;
          this.prevRelic = relic;
          this.syncPreview();
          return; // the burst shows at age 0 on its first frame
        }
      }
      this.prevLive = live;
      this.prevPlaying = playing;
      this.prevRelic = relic;
    }
    if (this.ageS >= 0) {
      this.ageS += dt;
      if (this.ageS >= INK_BURST.duration) this.ageS = -1;
    }
    this.syncPreview();
  }

  /** Starts a burst now at a world point. */
  fireAt(p: { x: number; y: number; z: number }): void {
    this.origin.x = p.x;
    this.origin.y = p.y;
    this.origin.z = p.z;
    this.ageS = 0;
    this.syncPreview();
  }

  clear(): void {
    this.ageS = -1;
    this.syncPreview();
  }

  // ---- InkBurstHook -------------------------------------------------------------------------------------------

  buildMaskPass(graph: RenderGraph, renderer: WebGLRenderer | WebGPURenderer): ColorHandle {
    this.geometry ??= buildInkBurstGeometry();
    // Create with full-size options so RenderGraph._describe computes full viewport dims when active,
    // then wrap its descriptor fn so idle frames return 1x1 (reading mutable this.maskOpts).
    const mask = graph.createColor({ format: 'rgba8unorm', label: 'inkBurstMask' });
    const resEntry = (graph as unknown as {
      _resources?: Array<{ describe?: (s: RenderSession) => { width: number; height: number } }>;
    })._resources?.[mask._id];
    if (resEntry?.describe) {
      const origDescribe = resEntry.describe;
      resEntry.describe = (s: RenderSession) => {
        const desc = origDescribe(s);
        if (this.maskOpts.width !== undefined) desc.width = this.maskOpts.width;
        if (this.maskOpts.height !== undefined) desc.height = this.maskOpts.height;
        return desc;
      };
    }
    graph.addPass(new InkBurstMaskPass({ renderer, source: this, geometry: this.geometry, depth: graph.sceneDepth, writes: mask }));
    return mask;
  }

  writeUniforms(uBurstA: Float32Array, uBurstB: Float32Array, uBurstOrigin: Float32Array): void {
    if (!this.isActive) {
      uBurstA[0] = 0;
      uBurstA[3] = 0;
      uBurstB[0] = 0;
      uBurstB[1] = 0;
      uBurstB[2] = 0;
      return;
    }
    const age = this.ageS;
    uBurstA[0] = 1;
    uBurstA[1] = inkBurstRadius(age);
    uBurstA[2] = INK_BURST.shellHalfWidth;
    uBurstA[3] = age;
    uBurstB[0] = age < INK_BURST.surfaceEnd ? this.surfaceW : 0;
    uBurstB[1] = this.rimW;
    uBurstB[2] = this.debug ? 1 : 0;
    uBurstB[3] = 0;
    uBurstOrigin[0] = this.origin.x;
    uBurstOrigin[1] = this.origin.y;
    uBurstOrigin[2] = this.origin.z;
    uBurstOrigin[3] = 0;
  }

  // ---- triggers and helpers ------------------------------------------------------------------------------------

  private targets(): InkBurstTargets | null {
    try {
      return this.getTargets();
    } catch {
      return null; // main.ts has not built the targets yet
    }
  }

  private readonly onKey = (e: KeyboardEvent): void => {
    if (e.code !== 'KeyB' || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
    const t = this.targets();
    if (!t || t.trailer.isPlaying || !this.enabledFlag) return;
    this.fireAt(this.freePlayAnchor(t, V_B));
  };

  /** Key B anchor: the relic (if shown) or the chest centre near the chest, else 4.5 m ahead of the camera. */
  private freePlayAnchor(t: InkBurstTargets, out: Vector3): Vector3 {
    const cam = this.engine.view3d.camera;
    const cp = cam.getGlobalPosition(V_A);
    const chestPos = t.chest.root.getGlobalPosition(out);
    const d = Math.hypot(cp.x - chestPos.x, cp.y - chestPos.y, cp.z - chestPos.z);
    if (d < INK_BURST.keyChestRange) {
      if (t.chest.relic.visible) return t.chest.relic.getGlobalPosition(out);
      out.y += INK_BURST.chestCentreY;
      return out;
    }
    // camera forward = its local -Z, rotated by its quaternion (the camera hangs from view.root)
    const q = cam.quaternion;
    const fx = -2 * (q.x * q.z + q.w * q.y);
    const fy = -2 * (q.y * q.z - q.w * q.x);
    const fz = -(1 - 2 * (q.x * q.x + q.y * q.y));
    out.set(cp.x + fx * INK_BURST.keyAhead, cp.y + fy * INK_BURST.keyAhead, cp.z + fz * INK_BURST.keyAhead);
    return out;
  }

  private syncPreview(): void {
    const active = this.isActive;
    this.maskOpts.width = active ? undefined : 1;
    this.maskOpts.height = active ? undefined : 1;
    this.preview?.set(active ? 1 : 0, this.debug);
  }

  /**
   * Debug API calls change the burst outside the update loop; a frozen capture then renders without an update, so the
   * filter's burst uniforms would stay stale. `update(0)` only re-syncs its uniforms (no lerp, no clock change).
   */
  private refreshFilter(): void {
    this.inkFilter.update?.(0);
    this.syncPreview();
  }

  private makeDebugApi(): Record<string, unknown> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this;
    const pick = (x?: number, y?: number, z?: number): { x: number; y: number; z: number } => {
      if (x !== undefined && y !== undefined && z !== undefined) return { x, y, z };
      const t = self.targets();
      if (t) return self.freePlayAnchor(t, new Vector3());
      return { x: 0, y: 0, z: 0 };
    };
    return {
      /** Fire now at (x, y, z), or at the key-B anchor. */
      trigger: (x?: number, y?: number, z?: number) => {
        self.fireAt(pick(x, y, z));
        self.refreshFilter();
      },
      /** Show the burst frozen-ready at `age` s (origin as for trigger). */
      at: (age: number, x?: number, y?: number, z?: number) => {
        self.fireAt(pick(x, y, z));
        self.ageS = Math.max(0, age);
        self.refreshFilter();
      },
      clear: () => {
        self.clear();
        self.refreshFilter();
      },
      /** The hook object itself (dev tools: tools/inkburst/_shim.gen.js binds it to a patched filter). */
      hook: self,
      get enabled() {
        return self.enabledFlag;
      },
      set enabled(v: boolean) {
        self.enabledFlag = !!v;
        if (!v) self.clear();
        self.refreshFilter();
      },
      surface: (v?: number) => {
        if (v !== undefined) self.surfaceW = Math.max(0, v);
        self.refreshFilter();
        return self.surfaceW;
      },
      rim: (v?: number) => {
        if (v !== undefined) self.rimW = Math.max(0, v);
        self.refreshFilter();
        return self.rimW;
      },
      debugMask: (on?: boolean) => {
        if (on !== undefined) self.debug = !!on;
        self.refreshFilter();
        return self.debug;
      },
      state: () => ({
        enabled: self.enabledFlag,
        active: self.isActive,
        age: self.ageS,
        radius: self.ageS >= 0 ? inkBurstRadius(self.ageS) : 0,
        origin: { ...self.origin },
        armed: self.armed,
        delay: self.delayS,
        preview: !!self.preview,
      }),
      /**
       * DEV AID: append (true) or remove (false) the stand-in composite after the ink filter, to see the mask before
       * look-dev's hook exists. Runtime only; a GI toggle drops it.
       */
      preview: (on = true) => {
        const list = [...self.engine.view3d.passes];
        if (on && !self.preview) {
          self.preview = new InkBurstPreviewEffect(self);
          self.engine.setPersistentPasses([...list, self.preview]);
        } else if (!on && self.preview) {
          const p = self.preview;
          self.preview = null;
          self.engine.setPersistentPasses(list.filter((x) => x !== p));
        }
        self.syncPreview();
        return !!self.preview;
      },
    };
  }
}
