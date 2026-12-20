import {
  ForwardRenderPass,
  Matrix4,
  type ColorHandle,
  type ForwardRenderPassOptions,
  type PassBuilder,
  type PassContext,
  type RenderGraph,
  type RenderSession,
} from '@pixi/3d';
import { PortalMaterial, PortalPass, type PortalPassOptions } from '@pixi/3d/extras';
import { RendererType, type RenderTexture } from 'pixi.js';
import { registerLookTicker } from '../../../look/lookClock';
import { PERF15 } from '../../../look/perf15Flag';
import { PALETTE, lin } from '../../../look/palette';
import { PORTAL_SHIMMER, portalEnergyBit } from '../../../shaders/portalRimBit';
import { portalArchShape } from '../../meadow/landmarks/portalArchSpec';

/**
 * The live view back out of the dungeon (owner: architecture, wave 5).
 *
 * The exit quad in the vestibule shows the REAL meadow: a second PortalPass with the quads swapped (entry = the hall's
 * exit quad, exit = the meadow's entry quad), so a viewer in the hall sees the meadow from the point he would step out
 * at. `LivePortalPass` draws the stock opaque and transparent passes AND the look-dev ink outline hull from the feed
 * camera (the stock PortalPass draws no outline, so the meadow would lose its ink lines), and only while `enabled()`
 * says the view back can be seen (`gate`) (zone dungeon, before the vestibule bend).
 *
 * One fog per frame: every camera shares the view's fog, so PortalSystem holds the fog at meadow values while the player
 * is in the hall (the hall is < 14 m deep: dungeon fog starts at 16 m, so its own surfaces do not change).
 */

const PORTAL_MRT = !(typeof location !== 'undefined' && new URLSearchParams(location.search).get('portalMrt') === '0');

/** A forward pass from the portal camera that runs only on frames the portal draws. */
class GatedFeedPass extends ForwardRenderPass {
  private readonly gate: (session: RenderSession) => boolean;
  private readonly extraColorHandles: readonly ColorHandle[];

  constructor(
    options: ForwardRenderPassOptions,
    gate: (session: RenderSession) => boolean,
    extraColorHandles: readonly ColorHandle[] = [],
  ) {
    super(options);
    this.gate = gate;
    this.extraColorHandles = extraColorHandles;
  }

  override setup(b: PassBuilder): void {
    b.writeColor(b.targetColor);
    for (let i = 0; i < this.extraColorHandles.length; i++) {
      b.writeColor(this.extraColorHandles[i]);
    }
    b.writeDepth(b.targetDepth);
  }

  override condition(session: RenderSession): boolean {
    return this.gate(session) && super.condition(session);
  }
}

export interface LivePortalPassOptions extends PortalPassOptions {
  /** Extra gate, read once per pass per frame (keep it a plain flag set before the render). */
  gate?: () => boolean;
  /** Draw the ink outline hull into the feed (needs the view's InkOutlinePass, which owns the 'outline' shader). */
  outline?: boolean;
  /** Optional max camera distance (m) from entry quad beyond which the feed is skipped. */
  maxDistance?: number;
  /** Enables screen-area-adaptive resolution tiering + distant half-rate cadence (`PERF15.portalOpt`). */
  adaptive?: boolean;
  /** Called during resolve when adaptive resolution tier changes. */
  onAdaptiveScale?: (scale: number) => void;
}

/** Half size of the frozen 3.4 x 4.4 portal quad (local x, y). */
const QUAD_HALF = { x: 1.7, y: 2.2 };
/**
 * The portal well (PortalSystem `WELL`) stands this far behind the quad (local -Z) and shows the same feed: the
 * visibility test includes its corners, so the last frame before a crossing (quad inside the 0.1 m near plane, well
 * still in view) keeps drawing the feed.
 */
const WELL_DEPTH = 0.3;

const _portalVp = new Matrix4();
const _portalView = new Matrix4();
const _portalProj = new Matrix4();
const _portalCamW = new Matrix4();

const ADAPTIVE_SCALES = [0.5, 0.3, 0.18] as const;

/** PortalPass + an outline pass + an extra gate. Same camera pose, clip plane and draw decision as the stock pass. */
export class LivePortalPass extends PortalPass {
  private readonly feedGate: () => boolean;
  private readonly outline: boolean;
  private readonly maxDistance: number;
  private readonly adaptive: boolean;
  private readonly onAdaptiveScale?: (scale: number) => void;
  private lastSession: RenderSession | null = null;
  private cachedDecision = false;
  private cachedOutlineDecision = false;
  private lastScreenH = 1.0;
  private tier = 0;
  private cadencePhase = 0;
  private dirty = true;
  /** Frames in which the feed was drawn (capture proof that it renders only when seen). */
  drawnFrames = 0;

  constructor(options: LivePortalPassOptions) {
    super(options);
    this.feedGate = options.gate ?? (() => true);
    this.outline = options.outline ?? false;
    this.maxDistance = options.maxDistance ?? Infinity;
    this.adaptive = options.adaptive ?? PERF15.portalOpt;
    this.onAdaptiveScale = options.onAdaptiveScale;
  }

  /** Forces the next visible frame to render fresh even at distant half-rate cadence. */
  invalidate(): void {
    this.dirty = true;
  }

  get screenHeight(): number {
    return this.lastScreenH;
  }

  /** World corners of the quad and its well (8 x xyz), filled by `portalOutsideFrustum`. */
  private readonly corners = new Float32Array(24);

  private computeScreenHeight(session: RenderSession): number {
    const cam = session.view3d.camera;
    cam.getGlobalTransform(_portalCamW);
    _portalView.getInverse(_portalCamW);
    const w = Math.max(1, session.viewport.width);
    const h = Math.max(1, session.viewport.height);
    cam.computeProjection(w / h, _portalProj);
    _portalVp.multiplyMatrices(_portalProj, _portalView);
    const m = _portalVp.elements;
    const c = this.corners;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < 24; i += 3) {
      const x = c[i];
      const y = c[i + 1];
      const z = c[i + 2];
      const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
      if (cw <= 0.1) return 1.0;
      const ny = (m[1] * x + m[5] * y + m[9] * z + m[13]) / cw;
      if (ny < minY) minY = ny;
      if (ny > maxY) maxY = ny;
    }
    return Math.min(2.0, Math.max(0.0, (maxY - minY) * 0.5));
  }

  /**
   * True when the quad and its well lie wholly outside ONE plane of the view frustum (near plane included). The stock
   * test (bounding sphere in the frustum) passes whenever the camera is within ~2.8 m of the quad, facing away or not;
   * this skips those frames, e.g. `jamb_hug` (camera 0.25 m in front of the jamb, facing the hall: one quad corner
   * 5 mm in front of the camera plane, inside the near plane). The same frustum the stock test reads.
   */
  private portalOutsideFrustum(session: RenderSession): boolean {
    const planes = session.view3d.camera.frustum.planesData;
    const e = this.entry.worldTransform.elements;
    const c = this.corners;
    for (let i = 0; i < 8; i++) {
      const cx = i & 1 ? QUAD_HALF.x : -QUAD_HALF.x;
      const cy = i & 2 ? QUAD_HALF.y : -QUAD_HALF.y;
      const cz = i & 4 ? -WELL_DEPTH : 0;
      c[i * 3] = e[0] * cx + e[4] * cy + e[8] * cz + e[12];
      c[i * 3 + 1] = e[1] * cx + e[5] * cy + e[9] * cz + e[13];
      c[i * 3 + 2] = e[2] * cx + e[6] * cy + e[10] * cz + e[14];
    }
    // planes face inward: n.p + d < 0 is outside
    for (let p = 0; p < 24; p += 4) {
      let outside = true;
      for (let i = 0; i < 24 && outside; i += 3) {
        if (planes[p] * c[i] + planes[p + 1] * c[i + 1] + planes[p + 2] * c[i + 2] + planes[p + 3] >= 0) outside = false;
      }
      if (outside) return true;
    }
    return false;
  }

  override build(graph: RenderGraph, ctx: PassContext): void {
    const { renderer } = ctx;
    const camera = this.camera;
    // PortalPass._shouldDraw decides once per session and poses the camera; it is private in the typings only
    const stock = this as unknown as { _shouldDraw(session: RenderSession): boolean };
    const gate = (session: RenderSession) => {
      if (session === this.lastSession) {
        return this.cachedDecision;
      }
      this.lastSession = session;

      let withinDist = true;
      if (this.maxDistance < Infinity) {
        const camPos = session.view3d.camera.position;
        const e = this.entry.worldTransform.elements;
        const dx = camPos.x - e[12];
        const dy = camPos.y - e[13];
        const dz = camPos.z - e[14];
        withinDist = dx * dx + dy * dy + dz * dz <= this.maxDistance * this.maxDistance;
      }
      const vis = this.feedGate() && withinDist && !this.portalOutsideFrustum(session);
      if (!vis) {
        this.cachedDecision = false;
        this.cachedOutlineDecision = false;
        this.dirty = true;
        return false;
      }

      if (this.adaptive && PERF15.portalOpt) {
        const sh = this.computeScreenHeight(session);
        this.lastScreenH = sh;
        let nextTier = this.tier;
        if (nextTier === 0 && sh < 0.36) nextTier = 1;
        else if (nextTier === 1 && sh > 0.42) nextTier = 0;
        if (nextTier === 1 && sh < 0.16) nextTier = 2;
        else if (nextTier === 2 && sh > 0.21) nextTier = 1;
        if (nextTier !== this.tier) {
          this.tier = nextTier;
          this.onAdaptiveScale?.(ADAPTIVE_SCALES[nextTier]);
          this.dirty = true;
        }

        const halfRate = sh < 0.14;
        if (halfRate) {
          this.cadencePhase++;
          if (!this.dirty && (this.cadencePhase & 1) === 1) {
            this.cachedDecision = false;
            this.cachedOutlineDecision = false;
            return false;
          }
        }
      }

      const on = stock._shouldDraw(session);
      this.cachedDecision = on;
      this.cachedOutlineDecision = on && (!this.adaptive || !PERF15.portalOpt || this.lastScreenH >= 0.16);
      if (on) {
        this.dirty = false;
        this.drawnFrames++;
      }
      return on;
    };
    const outlineGate = (session: RenderSession) => {
      gate(session);
      return this.cachedOutlineDecision;
    };
    // Align portal feed attachments with main-scene MRT outputs on WebGPU so Pixi/Dawn shares
    // one GPURenderPipeline set instead of compiling a duplicate 1-attachment pipeline per material.
    const extraColorHandles: ColorHandle[] = [];
    if (PORTAL_MRT && renderer.type === RendererType.WEBGPU && graph.sceneOutputs.length > 0) {
      const internalGraph = graph as unknown as {
        _createTransient(type: 'color', describe: () => Record<string, unknown>): ColorHandle;
      };
      for (const out of graph.sceneOutputs) {
        const desc = {
          width: 0,
          height: 0,
          format: out.format,
          scaleMode: out.format.includes('int') ? 'nearest' : undefined,
          autoGenerateMipmaps: false,
          label: `portal_${out.name}`,
          antialias: false,
        };
        extraColorHandles.push(
          internalGraph._createTransient('color', () => {
            const rt = camera.renderTexture!;
            const res = rt.source.resolution;
            desc.width = Math.max(1, Math.round(rt.frame.width * res));
            desc.height = Math.max(1, Math.round(rt.frame.height * res));
            desc.antialias = rt.source.antialias;
            return desc;
          }),
        );
      }
    }

    graph.addPass(new GatedFeedPass({ renderer, name: 'opaque', sort: 'key', camera }, gate, extraColorHandles));
    // the graph keeps ONE descriptor per pass name: the view's InkOutlinePass owns 'outline' (the ink hull shader);
    // this pass shares it by name and only changes the camera
    if (this.outline) graph.addPass(new GatedFeedPass({ renderer, name: 'outline', sort: 'key', camera }, outlineGate, extraColorHandles));
    graph.addPass(new GatedFeedPass({ renderer, name: 'transparent', sort: 'distance', camera }, gate, extraColorHandles));
  }
}

/** Exit rim colour sets (dungeon side). `sun` is the default: the way out reads as daylight in the indigo hall. */
export const EXIT_RIM_STYLES = {
  /** Warm daylight: gold filament and body, soft amber fringe, short flames. */
  sun: { a: lin(0xffcf70, 2.6), b: lin(0xff9448, 1.0), aura: 0.1, reach: 0.5 },
  /** Gold core with the dungeon's cyan rune fringe. */
  goldCyan: { a: lin(PALETTE.emberGold, 2.6), b: lin(PALETTE.crystalCyan, 1.0), aura: 0.1, reach: 0.5 },
  /** The entry's own cyan / magenta (one portal, two faces), entry flames. */
  cyan: { a: lin(PALETTE.crystalCyan, 3.0), b: lin(PALETTE.crystalMagenta, 1.0), aura: 0.22, reach: 1 },
} as const;
export type ExitRimStyle = keyof typeof EXIT_RIM_STYLES;

export interface ExitPortalMaterial {
  material: PortalMaterial;
  setRimStyle(style: ExitRimStyle): void;
}

/**
 * The exit quad's material: the reverse feed through the same energy rim as the entry (portalEnergyBit), shaped to the
 * meadow arch (PORTAL_ARCH), so both faces of the gate show one opening. The quad corners outside the arch are buried in
 * the hall's arched frame (vestibuleKit addThreshold).
 * @param frame - world position of the opening's base centre on the exit quad plane
 */
export function createExitPortalMaterial(texture: RenderTexture, frame: { x: number; y: number; z: number }): ExitPortalMaterial {
  const material = new PortalMaterial({ texture, extraBits: [portalEnergyBit] });
  material.data.spFrame = [frame.x, frame.y, frame.z, 0];
  material.data.spShape = portalArchShape();
  // the distortion stays a little calmer than the entry's: the view out is the reward, not the effect
  material.data.spParams = [1, 0.2, 0.8, 0];
  material.data.spShim = [...PORTAL_SHIMMER];
  const setRimStyle = (style: ExitRimStyle) => {
    const s = EXIT_RIM_STYLES[style];
    material.data.spColA = [...s.a];
    material.data.spColB = [...s.b];
    (material.data.spParams as Float32Array)[1] = s.aura;
    (material.data.spFrame as Float32Array)[3] = s.reach;
    material.update();
  };
  setRimStyle('sun');
  // the rim animates on the look clock (spParams.w), so frozen captures reproduce
  registerLookTicker((time) => {
    (material.data.spParams as Float32Array)[3] = time + 3.7; // phase-shifted from the entry
    material.update();
  });
  return { material, setRimStyle };
}
