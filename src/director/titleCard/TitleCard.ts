import { CanvasTextMetrics, Container, FillGradient, Graphics, Rectangle, Text, TextStyle } from 'pixi.js';
import { getBootPrecompileTier, registerBootPrecompileHook } from '../../engine/bootCompile';
import { BubbleTitle } from './BubbleTitle';
import { createTitleInkFilter, type TitleInkUniforms } from './titleInkFilter';
import { TITLE_FAMILY_LOADED, TITLE_FONT, titleFontReady } from './titleFont';
import { TITLE_STYLE } from './titleStyle';

export { TITLE_FONT } from './titleFont';
export { TITLE_STYLE } from './titleStyle';

/**
 * Friendly trailer end title. TITLE_STYLE (titleStyle.ts) picks the look:
 * - 'bubble' (default): the shader speech bubble, BubbleTitle.ts
 *   (spec docs/creative/title-bubble.md). This class then keeps the root, scale, fade, prewarm and checks.
 * - 'sticker': the "Gilded Die-Cut Sticker" (spec: docs/creative/title-card.md), the code below:
 *
 * Mixed-case "Sunlit Ink" in Shantell Sans (titleFont.ts; Comic Sans MS fallback): cream-to-gold gradient face, thin espresso ink line, cream rim,
 * soft espresso drop shadow and a screen-blended amber halo; a roof-red pill carries the subtitle. Letters pop in
 * left to right, float, boil at 8 fps and catch one glint (WGSL `titleInk` on the letter group only).
 *
 * Every frame is a pure function of `dt` = seconds since the card was shown (TrailerDirector passes t - 32.8),
 * so seeking captures (`__sunlit.trailer(t)`) are exact. All sizes are 1080p px; the root scales by s = H / 1080.
 */

const TITLE = 'Sunlit Ink';
const SUBTITLE = 'powered by PixiJS 3D + WebGPU';
const INK = 0x2a2118;
const CREAM = 0xfff1cf;
const PILL_RED = 0xd2553f; // PALETTE.roofRed
const HALO_AMBER = 0xffa83a;

const LETTER_SPACING = 3;
const TITLE_Y = 121;
const SUB_Y = 216;
const HALO_REST_ALPHA = 0.45;
/** Shadow layer dropShadow distance: Pixi grows the text canvas by it (right and bottom), so the layer pivots back. */
const SHADOW_DISTANCE = 8;
/** Stroke widths (Pixi strokes are centred: visible = width / 2). Ink line 7 px; cream rim 2 px outside it. */
const INK_STROKE = 14;
const RIM_STROKE = 18;
const PILL_H = 42;
const PILL_SHADOW_DY = 4;

/**
 * Rest pose per index of "Sunlit Ink" (index 6 is the space and keeps its slot in the timing). The rest y is
 * BOB_PX x TITLE_FONT.bobScale + TITLE_FONT.bounceEm x size with the bundled face, plain BOB_PX with the fallback.
 */
const TILT_DEG = [-3.5, 2.5, -2.0, 3.0, -2.5, 1.8, 0, -2.8, 3.2, -2.2];
const BOB_PX = [0, -4, 1, -2, 3, -1, 0, 2, -3, 1];

/** Timeline (s since show), spec section 6. */
/**
 * Halo [title-card change; spec: one word-wide halo, 0.10-0.45]: one halo per word. Each fades in (easeOutQuad) from
 * `lead` s after its first letter starts until its last letter settles, so no glow shows before its letters
 * (a single halo showed a blurred "Ink" at 33.0-33.2 s). Sunlit: dt 0.20-0.64; Ink: dt 0.45-0.78.
 */
const T_HALO = { lead: 0.06 };
const T_LETTER = { start: 0.14, stagger: 0.036, dur: 0.32, fade: 0.12, fromScale: 0.35, fromY: 22, back: 1.65 };
const T_SUB = { start: 0.52, dur: 0.34, fade: 0.12, fromScale: 0.84, fromY: 12, back: 1.3 };
const T_FLOAT = { from: 0.78, to: 1.1 };
const T_GLINT = { start: 1.05, end: 1.8, from: -0.3, to: 1.3 };
const T_EXIT = { start: 2.45, end: 2.7 };

const DEG = Math.PI / 180;
/**
 * Boot prewarm: the card draws once at this alpha (invisible) so its 29 text canvases and the titleInk / screen-blend
 * pipelines exist before 32.8 s. Without it the first end-card frame took ~405 ms (measured, fresh page, 1600x900).
 */
const PREWARM_ALPHA = 0.004;
const PILL_W_HALF = (w: number): number => w / 2 + 1.5; // + half the 3 px pill stroke

const clamp01 = (x: number): number => (x < 0 ? 0 : x > 1 ? 1 : x);
const lerp = (a: number, b: number, k: number): number => a + (b - a) * k;
const easeOutBack = (k: number, c: number): number => 1 + (c + 1) * (k - 1) ** 3 + c * (k - 1) ** 2;
const easeOutQuad = (k: number): number => 1 - (1 - k) * (1 - k);
const easeInQuad = (k: number): number => k * k;
const easeInOutSine = (k: number): number => -(Math.cos(Math.PI * k) - 1) / 2;
const smoothstep = (e0: number, e1: number, x: number): number => {
  const k = clamp01((x - e0) / (e1 - e0));
  return k * k * (3 - 2 * k);
};

interface Glyph {
  index: number;
  x: number;
  adv: number;
  shadow: Text;
  rim: Text;
  face: Text;
}

export class TitleCard {
  /** Root container (child of engine.hudLayer). */
  readonly root = new Container({ label: 'title-card', visible: false });

  /** One screen-blended halo Text per word, with the dt window it fades in over. */
  private readonly halos: { text: Text; start: number; end: number }[] = [];
  private readonly haloLayer = new Container({ label: 'title-halos' });
  /**
   * Empty slot BEHIND the letters and the pill (in front of the halo) for a future bubble node
   * (docs/creative/title-bubble.md). Size it from `contentBox`.
   */
  readonly bubbleSlot = new Container({ label: 'title-bubble-slot' });
  /** Letters + subtitle (the bubble's content). The halo stays outside it. */
  private readonly content = new Container({ label: 'title-content' });
  private readonly letters = new Container({ label: 'title-letters' });
  private readonly shadowLayer = new Container({ label: 'title-shadows' });
  private readonly rimLayer = new Container({ label: 'title-rims' });
  private readonly faceLayer = new Container({ label: 'title-faces' });
  private readonly subtitle = new Container({ label: 'title-subtitle' });
  private readonly pillShadow = new Graphics();
  private readonly pill = new Graphics();
  private subText: Text | null = null;
  private readonly glyphs: Glyph[] = [];
  private readonly ink: TitleInkUniforms;
  private readonly baseResolution: number;
  private readonly box = new Rectangle();
  private scaleS = 1;
  private screen: { width: number; height: number } | null = null;
  private lastDt = 0;
  /** Rest y offset per title index (from TITLE_Y): bob + faked Bounce (set in build). */
  private restY: number[] = BOB_PX.slice();
  /** Font stack the text was built with ('' until the font promise settles). */
  private family = '';
  /** The bubble title (TITLE_STYLE 'bubble'), built with the text. */
  private bubbleTitle: BubbleTitle | null = null;
  /** Resolves when the text is built (after the font loads, or with the fallback stack if it fails). */
  readonly ready: Promise<void>;

  constructor(parent: Container, baseResolution: number) {
    this.baseResolution = baseResolution;
    const ink = createTitleInkFilter();
    this.ink = ink.uniforms;
    this.letters.addChild(this.shadowLayer, this.rimLayer, this.faceLayer);
    if (TITLE_STYLE === 'sticker') this.letters.filters = [ink.filter]; // the bubble uses no filter
    this.subtitle.addChild(this.pillShadow, this.pill);

    // halo (screen blend) -> bubble slot -> content (filtered letters + pill). The halo stays OUTSIDE the filtered
    // group: the filter renders onto transparent, so a screen blend inside it would have nothing to blend with.
    this.content.addChild(this.letters, this.subtitle);
    this.root.addChild(this.haloLayer, this.bubbleSlot, this.content);
    parent.addChild(this.root);
    // debug handle for the capture harness (hudLayer child 'title-card' -> .titleCard.debugInfo()); not an API
    Object.defineProperty(this.root, 'titleCard', { value: this });
    this.reset();
    // The text is built once the font settles. Never measure the bundled face's font string before it loads: Pixi
    // caches text measurements per font string, so fallback advances would stick to it.
    this.ready = titleFontReady.then((loaded) => this.build(loaded ? TITLE_FAMILY_LOADED : TITLE_FONT.fallback, loaded));
  }

  /**
   * Build every Text (letters, halos, subtitle), the pill and the content box with `family`; then prewarm.
   * `bundled`: the bundled face loaded, so the faked Bounce and the reduced bob apply (not to the fallback face).
   */
  private build(family: string, bundled: boolean): void {
    this.family = family;
    if (TITLE_STYLE === 'bubble') {
      this.bubbleTitle = new BubbleTitle(this.bubbleSlot, this.content);
      this.bubbleTitle.build(family, bundled, this.screen ? this.screen.height / this.scaleS : 1080);
      this.box.copyFrom(this.bubbleTitle.box);
      this.finishBuild();
      return;
    }
    this.restY = BOB_PX.map((bob, i) =>
      bundled ? bob * TITLE_FONT.bobScale + (TITLE_FONT.bounceEm[i] ?? 0) * TITLE_FONT.size : bob,
    );
    const faceFill = new FillGradient({
      type: 'linear',
      start: { x: 0, y: 0.12 },
      end: { x: 0, y: 0.92 },
      textureSpace: 'local',
      colorStops: [
        { offset: 0, color: CREAM },
        { offset: 0.55, color: 0xffc94a },
        { offset: 1, color: 0xf2bd3d },
      ],
    });
    const base = { fontFamily: family, fontWeight: TITLE_FONT.weight, fontSize: TITLE_FONT.size } as const;
    const faceStyle = new TextStyle({ ...base, fill: faceFill, stroke: { color: INK, width: INK_STROKE, join: 'round' }, padding: 20 });
    const rimStyle = new TextStyle({ ...base, fill: CREAM, stroke: { color: CREAM, width: RIM_STROKE, join: 'round' }, padding: 20 });
    const shadowStyle = new TextStyle({
      ...base,
      fill: { color: INK, alpha: 0 },
      stroke: { color: INK, alpha: 0, width: RIM_STROKE, join: 'round' },
      dropShadow: { color: INK, alpha: 0.72, angle: Math.PI / 2, blur: 10, distance: SHADOW_DISTANCE },
      padding: 24,
    });
    const layoutStyle = new TextStyle({ ...base, letterSpacing: 0 });

    // Letter centres from measured advances (font-independent: fallback faces have other widths), spec section 4.
    const total = CanvasTextMetrics.measureText(TITLE, layoutStyle).width + (TITLE.length - 1) * LETTER_SPACING;
    for (let i = 0; i < TITLE.length; i++) {
      const ch = TITLE[i];
      if (ch === ' ') continue;
      const prefix = i > 0 ? CanvasTextMetrics.measureText(TITLE.slice(0, i), layoutStyle).width : 0;
      const adv = CanvasTextMetrics.measureText(ch, layoutStyle).width;
      const x = prefix + adv / 2 + i * LETTER_SPACING - total / 2;
      const shadow = new Text({ text: ch, style: shadowStyle, anchor: 0.5 });
      // Pixi adds dropShadow.distance to the canvas width and height, so anchor 0.5 sits distance/2 off the glyph.
      shadow.pivot.set(-SHADOW_DISTANCE / 2, -SHADOW_DISTANCE / 2);
      const rim = new Text({ text: ch, style: rimStyle, anchor: 0.5 });
      const face = new Text({ text: ch, style: faceStyle, anchor: 0.5 });
      this.shadowLayer.addChild(shadow);
      this.rimLayer.addChild(rim);
      this.faceLayer.addChild(face);
      this.glyphs.push({ index: i, x, adv, shadow, rim, face });
    }

    // Halo: transparent glyph + amber drop shadow = a soft glow baked by the canvas (no filter), screen-blended.
    // One per word, centred on that word's letters, so each word's glow arrives with its own letters.
    const haloStyle = new TextStyle({
      ...base,
      letterSpacing: LETTER_SPACING,
      fill: { color: HALO_AMBER, alpha: 0 },
      stroke: { color: HALO_AMBER, alpha: 0, width: 42, join: 'round' },
      dropShadow: { color: HALO_AMBER, alpha: 1, angle: 0, blur: 20, distance: 0 },
      padding: 40,
    });
    for (const m of TITLE.matchAll(/\S+/g)) {
      const first = m.index ?? 0;
      const last = first + m[0].length - 1;
      const g0 = this.glyphs.find((g) => g.index === first);
      const g1 = this.glyphs.find((g) => g.index === last);
      if (!g0 || !g1) continue;
      const text = new Text({ text: m[0], style: haloStyle, anchor: 0.5 });
      text.blendMode = 'screen';
      text.position.set((g0.x - g0.adv / 2 + g1.x + g1.adv / 2) / 2, TITLE_Y);
      this.haloLayer.addChild(text);
      this.halos.push({
        text,
        start: T_LETTER.start + T_LETTER.stagger * first + T_HALO.lead,
        end: T_LETTER.start + T_LETTER.stagger * last + T_LETTER.dur,
      });
    }

    const subText = new Text({
      text: SUBTITLE,
      style: {
        fontFamily: family,
        fontWeight: TITLE_FONT.weight,
        fontSize: 24,
        letterSpacing: 1.5,
        fill: CREAM,
        stroke: { color: INK, width: 4, join: 'round' },
        padding: 4,
      },
      anchor: 0.5,
    });
    this.subText = subText;
    const w = Math.round(subText.width + 44);
    this.pillShadow.clear().roundRect(-w / 2, -PILL_H / 2 + PILL_SHADOW_DY, w, PILL_H, PILL_H / 2).fill({ color: INK, alpha: 0.55 });
    this.pill.clear().roundRect(-w / 2, -PILL_H / 2, w, PILL_H, PILL_H / 2).fill(PILL_RED).stroke({ color: INK, width: 3 });
    this.subtitle.addChild(subText);
    this.measureContentBox(family, w, layoutStyle);
    this.finishBuild();
  }

  private finishBuild(): void {
    if (this.screen) this.layout(this.screen.width, this.screen.height);
    if (this.root.visible) {
      this.update(this.lastDt); // already showing (font arrived late): no prewarm
    } else if (getBootPrecompileTier() === 1) {
      const unreg = registerBootPrecompileHook((active) => {
        if (getBootPrecompileTier() === 1) return;
        unreg();
        if (!this.root.visible && active) this.prewarm();
      });
    } else {
      this.prewarm();
    }
  }

  /** Draw the settled card once, almost transparent, on the next render; hide it on the render after. */
  private prewarm(): void {
    this.update(1.5);
    this.root.alpha = PREWARM_ALPHA;
    this.root.visible = true;
    let renders = 0;
    this.root.onRender = () => {
      // onRender runs before Pixi builds the frame: the first call lets this frame draw the card, the second hides it.
      if (++renders < 2) return;
      this.endPrewarm();
      this.reset();
    };
  }

  private endPrewarm(): void {
    this.root.onRender = null;
  }

  /**
   * Content box in card space (1080p px, before the root scale s): the ink bounds of the letters at their rest pose
   * (tilt + bob, cream rim included) united with the pill and its shadow. Excludes the halo, the drop shadow and
   * the entrance/float motion. Origin: card space (x = 0 at the screen centre, y down from the screen top).
   */
  get contentBox(): Rectangle {
    return this.box;
  }

  private measureContentBox(family: string, pillW: number, layoutStyle: TextStyle): void {
    const fontString = `${TITLE_FONT.weight} ${TITLE_FONT.size}px ${family}`;
    const font = CanvasTextMetrics.measureFont(fontString);
    // Text anchor 0.5 centres the line box (ascent + descent); the baseline sits (ascent - descent) / 2 below it.
    const baselineFromCentre = (font.ascent - font.descent) / 2;
    const ctx = document.createElement('canvas').getContext('2d');
    let x0 = -PILL_W_HALF(pillW);
    let x1 = PILL_W_HALF(pillW);
    let y0 = SUB_Y - PILL_H / 2;
    let y1 = SUB_Y + PILL_H / 2 + PILL_SHADOW_DY;
    const pad = RIM_STROKE / 2;
    if (ctx) {
      ctx.font = fontString;
      for (const g of this.glyphs) {
        const ch = TITLE[g.index];
        const m = ctx.measureText(ch);
        const adv = CanvasTextMetrics.measureText(ch, layoutStyle).width;
        const cy = TITLE_Y + this.restY[g.index];
        const left = -adv / 2 - m.actualBoundingBoxLeft - pad;
        const right = -adv / 2 + m.actualBoundingBoxRight + pad;
        const top = baselineFromCentre - m.actualBoundingBoxAscent - pad;
        const bottom = baselineFromCentre + m.actualBoundingBoxDescent + pad;
        const a = TILT_DEG[g.index] * DEG;
        const c = Math.cos(a);
        const sn = Math.sin(a);
        for (const [px, py] of [[left, top], [right, top], [left, bottom], [right, bottom]]) {
          const rx = g.x + px * c - py * sn;
          const ry = cy + px * sn + py * c;
          x0 = Math.min(x0, rx);
          x1 = Math.max(x1, rx);
          y0 = Math.min(y0, ry);
          y1 = Math.max(y1, ry);
        }
      }
    }
    this.box.x = x0;
    this.box.y = y0;
    this.box.width = x1 - x0;
    this.box.height = y1 - y0;
  }

  /** Scale with the screen height (1080p = 1) and re-rasterise text so 1440p stays crisp. */
  layout(width: number, height: number): void {
    this.screen = { width, height };
    const s = Math.min(2, Math.max(0.6, height / 1080));
    this.scaleS = s;
    this.root.scale.set(s);
    this.root.position.set(width / 2, 0);
    const res = this.baseResolution * Math.max(1, s);
    for (const g of this.glyphs) {
      g.shadow.resolution = res;
      g.rim.resolution = res;
      g.face.resolution = res;
    }
    for (const h of this.halos) h.text.resolution = res;
    if (this.subText) this.subText.resolution = res;
    this.ink.uScale = s;
    this.bubbleTitle?.layout(res, height / s);
  }

  /** Make the card visible; `update(dt)` drives every value from then on. */
  show(): void {
    this.endPrewarm();
    this.root.visible = true;
  }

  /** Hide and return to the pre-entrance state (alpha 0, glint off, boil clock 0). */
  reset(): void {
    this.endPrewarm();
    this.root.visible = false;
    this.update(0);
  }

  /** Card scale s (for checks). */
  get scale(): number {
    return this.scaleS;
  }

  /** Pure function of dt = seconds since show (32.8 s in the trailer). */
  update(dt: number): void {
    this.lastDt = dt;
    this.root.alpha = 1 - easeInQuad(clamp01((dt - T_EXIT.start) / (T_EXIT.end - T_EXIT.start)));
    if (this.bubbleTitle) {
      this.bubbleTitle.update(dt); // the bubble fades with the root (2.45-2.70 s, the same as the prototype)
      return;
    }
    for (const h of this.halos) {
      h.text.alpha = HALO_REST_ALPHA * easeOutQuad(clamp01((dt - h.start) / (h.end - h.start)));
    }

    const floatW = smoothstep(T_FLOAT.from, T_FLOAT.to, dt);
    for (const g of this.glyphs) {
      const i = g.index;
      const start = T_LETTER.start + T_LETTER.stagger * i;
      const k = clamp01((dt - start) / T_LETTER.dur);
      const e = easeOutBack(k, T_LETTER.back);
      const scale = lerp(T_LETTER.fromScale, 1, e);
      const y = TITLE_Y + lerp(T_LETTER.fromY, this.restY[i], e) + Math.sin(dt * 2.6 + i * 0.65) * 2.5 * floatW;
      const rot = (TILT_DEG[i] + Math.sin(dt * 2.1 + i * 0.8) * 1.1 * floatW) * DEG;
      const alpha = clamp01((dt - start) / T_LETTER.fade);
      for (const t of [g.shadow, g.rim, g.face]) {
        t.position.set(g.x, y);
        t.rotation = rot;
        t.scale.set(scale);
        t.alpha = alpha;
      }
    }

    const ks = clamp01((dt - T_SUB.start) / T_SUB.dur);
    const es = easeOutBack(ks, T_SUB.back);
    this.subtitle.position.set(0, SUB_Y + lerp(T_SUB.fromY, 0, es));
    this.subtitle.scale.set(lerp(T_SUB.fromScale, 1, es));
    this.subtitle.alpha = clamp01((dt - T_SUB.start) / T_SUB.fade);

    this.ink.uTime = dt;
    this.ink.uGlint =
      dt >= T_GLINT.start && dt <= T_GLINT.end
        ? lerp(T_GLINT.from, T_GLINT.to, easeInOutSine((dt - T_GLINT.start) / (T_GLINT.end - T_GLINT.start)))
        : -1;
  }

  /** The bubble title (null for the sticker or before the font settles); for checks. */
  get bubble(): BubbleTitle | null {
    return this.bubbleTitle;
  }

  /** Screen-space bounds of the whole stack and the scale, for the clearance check. */
  debugInfo(): {
    style: string;
    font: string;
    s: number;
    resolutions: number[];
    contentBox: { x: number; y: number; width: number; height: number };
    screenTop: number;
    screenBottom: number;
  } {
    const s = this.scaleS;
    const texts = [...this.halos.map((h) => h.text), ...(this.subText ? [this.subText] : []), ...this.glyphs.flatMap((g) => [g.shadow, g.rim, g.face]), ...(this.bubbleTitle?.texts ?? [])];
    const resolutions = texts.map((t) => t.resolution);
    if (this.bubbleTitle) resolutions.push(this.bubbleTitle.subResolution);
    return {
      style: TITLE_STYLE,
      font: this.family,
      s,
      resolutions: [...new Set(resolutions)],
      contentBox: { x: this.box.x, y: this.box.y, width: this.box.width, height: this.box.height },
      screenTop: this.box.y * s,
      screenBottom: this.box.bottom * s,
    };
  }
}
