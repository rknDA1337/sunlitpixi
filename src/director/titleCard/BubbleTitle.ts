import { CanvasSource, CanvasTextMetrics, Container, FillGradient, Rectangle, Sprite, Text, TextStyle, Texture } from 'pixi.js';
import { BUBBLE, BubbleSim, floatAt, type BubbleContent, type BubbleLetter } from './bubbleSim';
import { createBubbleMesh, type BubbleMesh } from './bubbleShader';
import { TITLE_FONT } from './titleFont';
import { BUBBLE_CASE, BUBBLE_N, BUBBLE_TAIL } from './titleStyle';

/**
 * The shader speech bubble title (spec docs/creative/title-bubble.md). Ported from the prototype shots/creative/title/bubble/bubble.js: the bubble mesh (bubbleShader.ts) is fitted every
 * 1/480 s step to the letters + subtitle (bubbleSim.ts); the letters are Pixi Text, layered by pass (all ink, then
 * all fills); the subtitle is one natively letter-spaced canvas line, so the font's contextual Bounce shapes it.
 * No rim, halo, pill or titleInk filter (the bubble is the border; its shader draws its own boil).
 *
 * Every value is a pure function of dt = seconds since show (TrailerDirector passes t - 32.8).
 */

const TITLE_CAPS = 'SUNLIT INK';
const TITLE_MIXED = 'Sunlit Ink';
const SUBTITLE = 'powered by PixiJS 3D + WebGPU';
const INK = 0x2a2118;
const INK_CSS = '#2A2118';
/** Pixi strokes are centred: visible ink line = 14 / 2 = 7 px (spec: stroke.width 14, join round). */
const INK_STROKE = 2 * BUBBLE.ink;
/** Text padding (px): glyph overhang beyond the advance box. */
const TEXT_PAD = 12;
/** Quad padding around the fitted bounds (shadow, tail, wobble), card px. */
const QUAD_PAD = 40;
const DEG = Math.PI / 180;

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));
const easeOutBack = (k: number, c: number): number => 1 + (c + 1) * (k - 1) ** 3 + c * (k - 1) ** 2;

interface LetterNodes {
  l: BubbleLetter;
  ink: Text;
  fill: Text;
}

export class BubbleTitle {
  private readonly bubble: BubbleMesh;
  private readonly inkLayer = new Container({ label: 'bubble-ink' });
  private readonly fillLayer = new Container({ label: 'bubble-fills' });
  private readonly subNode = new Container({ label: 'bubble-subtitle' });
  private readonly subSprite = new Sprite();
  private readonly letters: LetterNodes[] = [];
  private sim: BubbleSim | null = null;
  private content: BubbleContent | null = null;
  private family = '';
  private subRes = 0;
  /** Card-space box of the letters' ink at rest + the subtitle (no margins, no bubble). */
  readonly box = new Rectangle();
  readonly title = BUBBLE_CASE === 'caps' ? TITLE_CAPS : TITLE_MIXED;

  constructor(slot: Container, contentLayer: Container) {
    this.bubble = createBubbleMesh();
    slot.addChild(this.bubble.mesh);
    this.subNode.addChild(this.subSprite);
    contentLayer.addChild(this.inkLayer, this.fillLayer, this.subNode);
  }

  /** Every Text, for resolution updates and checks. */
  get texts(): Text[] {
    return this.letters.flatMap((n) => [n.ink, n.fill]);
  }

  get subResolution(): number {
    return this.subRes;
  }

  /** Lay out and create the text with `family` (after the font settles). `bundled`: fake Bounce + half bob. */
  build(family: string, bundled: boolean, screenH: number): void {
    this.family = family;
    const ctx = document.createElement('canvas').getContext('2d');
    if (!ctx) return;
    // ---- layout (measured, as the prototype's layoutFor) ----
    ctx.font = this.fontStr(BUBBLE.titlePx);
    ctx.letterSpacing = '0px';
    ctx.textAlign = 'center'; // actualBoundingBoxLeft/Right depend on textAlign: measure as drawn
    ctx.textBaseline = 'alphabetic';
    const chars = [...this.title];
    const adv = chars.map((ch) => ctx.measureText(ch).width);
    const capH = ctx.measureText('H').actualBoundingBoxAscent;
    const total = adv.reduce((a, b) => a + b, 0) + BUBBLE.letterSp * (chars.length - 1);
    const bounce = BUBBLE_CASE === 'caps' ? TITLE_FONT.bounceEmCaps : TITLE_FONT.bounceEm;
    let x = -total / 2;
    const letters: BubbleLetter[] = chars.map((ch, i) => {
      const m = ctx.measureText(ch);
      const cx = x + adv[i] / 2;
      x += adv[i] + BUBBLE.letterSp;
      const bob = BUBBLE.bob[i % BUBBLE.bob.length];
      return {
        ch,
        x: cx,
        box: { l: -m.actualBoundingBoxLeft, r: m.actualBoundingBoxRight, t: capH / 2 - m.actualBoundingBoxAscent, b: capH / 2 + m.actualBoundingBoxDescent },
        tilt: BUBBLE.tilt[i % BUBBLE.tilt.length] * DEG,
        bob: bundled ? TITLE_FONT.bobScale * bob + (bounce[i] ?? 0) * BUBBLE.titlePx : bob,
        space: ch.trim() === '',
        t0: Infinity,
      };
    });
    // pop order: centre-out (the bubble grows symmetrically from the middle)
    const order = letters.map((_, i) => i).filter((i) => !letters[i].space).sort((a, b) => Math.abs(letters[a].x) - Math.abs(letters[b].x));
    order.forEach((i, k) => { letters[i].t0 = BUBBLE.popStart + k * BUBBLE.popStagger; });
    ctx.font = this.fontStr(BUBBLE.subPx);
    ctx.letterSpacing = `${BUBBLE.subLetterSp}px`;
    const sm = ctx.measureText(SUBTITLE);
    this.content = {
      letters,
      capH,
      sub: { w: sm.width, asc: sm.actualBoundingBoxAscent, desc: sm.actualBoundingBoxDescent },
      subT0: BUBBLE.subStart,
    };
    this.sim = new BubbleSim(this.content, BUBBLE_N, BUBBLE_TAIL, screenH);

    // ---- letter Text: ink pass + fill pass, rotating/scaling about the cap-height centre ----
    const font = CanvasTextMetrics.measureFont(this.fontStr(BUBBLE.titlePx));
    const lineH = font.ascent + font.descent;
    const baselineFromCentre = (font.ascent - font.descent) / 2;
    // Ember gradient over y = cap centre - 0.62 capH .. + 0.58 capH (prototype). Pixi maps a vertical local gradient's
    // stop offsets onto the line box (baseline - ascent .. baseline + descent), so convert.
    const u0 = (font.ascent - capH / 2 - 0.62 * capH) / lineH;
    const u1 = (font.ascent - capH / 2 + 0.58 * capH) / lineH;
    const ember = new FillGradient({
      type: 'linear',
      start: { x: 0, y: 0 },
      end: { x: 0, y: 1 },
      textureSpace: 'local',
      colorStops: [
        { offset: u0, color: 0xffc94a },
        { offset: (u0 + u1) / 2, color: 0xff8a2a },
        { offset: u1, color: 0xe8451f },
      ],
    });
    const base = { fontFamily: family, fontWeight: TITLE_FONT.weight, fontSize: BUBBLE.titlePx, padding: TEXT_PAD } as const;
    const inkStyle = new TextStyle({ ...base, fill: INK, stroke: { color: INK, width: INK_STROKE, join: 'round' } });
    const fillStyle = new TextStyle({ ...base, fill: ember });
    for (const l of letters) {
      if (l.space) continue;
      const ink = new Text({ text: l.ch, style: inkStyle, anchor: 0.5 });
      const fill = new Text({ text: l.ch, style: fillStyle, anchor: 0.5 });
      for (const t of [ink, fill]) t.pivot.set(0, baselineFromCentre - capH / 2);
      this.inkLayer.addChild(ink);
      this.fillLayer.addChild(fill);
      this.letters.push({ l, ink, fill });
    }
    this.measureBox();
  }

  private fontStr(px: number): string {
    return `${TITLE_FONT.weight} ${px}px ${this.family}`;
  }

  /** Letters' ink box at rest (tilt + bob) united with the subtitle box; card space. */
  private measureBox(): void {
    const c = this.content;
    if (!c) return;
    let x0 = -c.sub.w / 2, x1 = c.sub.w / 2;
    let y0 = BUBBLE.subY - c.sub.asc / 2, y1 = BUBBLE.subY + c.sub.asc / 2 + c.sub.desc;
    for (const l of c.letters) {
      if (l.space) continue;
      const cs = Math.cos(l.tilt), sn = Math.sin(l.tilt), k = BUBBLE.ink;
      for (const [px, py] of [[l.box.l - k, l.box.t - k], [l.box.r + k, l.box.t - k], [l.box.l - k, l.box.b + k], [l.box.r + k, l.box.b + k]]) {
        const rx = l.x + px * cs - py * sn, ry = BUBBLE.titleY + l.bob + px * sn + py * cs;
        x0 = Math.min(x0, rx); x1 = Math.max(x1, rx); y0 = Math.min(y0, ry); y1 = Math.max(y1, ry);
      }
    }
    this.box.x = x0; this.box.y = y0; this.box.width = x1 - x0; this.box.height = y1 - y0;
  }

  /**
   * Text resolution `res` (texture px per card unit) and the screen height in card units (the tail aims at the relic
   * at 47 % of it). A new screen height resets the simulation; the next update replays it from 0.
   */
  layout(res: number, screenH: number): void {
    for (const n of this.letters) { n.ink.resolution = res; n.fill.resolution = res; }
    if (res !== this.subRes) this.rasterizeSub(res);
    if (this.sim && Math.abs(this.sim.screenH - screenH) > 1e-6) {
      this.sim.screenH = screenH;
      this.sim.reset();
    }
  }

  /**
   * The subtitle as ONE canvas line with native letter spacing (ctx.letterSpacing). Pixi Text draws letter-spaced
   * text one character at a time (CanvasTextMetrics.experimentalLetterSpacing is off app-wide), which would drop the
   * font's contextual Bounce (GSUB rlig); this keeps the whole line shaped, as in the prototype.
   */
  private rasterizeSub(res: number): void {
    const c = this.content;
    if (!c) return;
    this.subRes = res;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const font = `${TITLE_FONT.weight} ${BUBBLE.subPx * res}px ${this.family}`;
    ctx.font = font;
    ctx.letterSpacing = `${BUBBLE.subLetterSp * res}px`;
    const m = ctx.measureText(SUBTITLE);
    const pad = Math.ceil(4 * res);
    const left = Math.max(0, m.actualBoundingBoxLeft);
    const asc = Math.max(m.fontBoundingBoxAscent, m.actualBoundingBoxAscent);
    const desc = Math.max(m.fontBoundingBoxDescent, m.actualBoundingBoxDescent);
    canvas.width = Math.ceil(left + Math.max(m.width, m.actualBoundingBoxRight) + 2 * pad);
    canvas.height = Math.ceil(asc + desc + 2 * pad);
    ctx.font = font; // a resize resets the context state
    ctx.letterSpacing = `${BUBBLE.subLetterSp * res}px`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = INK_CSS;
    const ox = pad + left, oy = pad + asc;
    ctx.fillText(SUBTITLE, ox, oy);
    const old = this.subSprite.texture;
    this.subSprite.texture = new Texture({ source: new CanvasSource({ resource: canvas }) });
    if (old && old !== Texture.EMPTY) old.destroy(true);
    // node origin = (centre of the advance, baseline - asc / 2): the prototype draws centred at baseline asc / 2 below
    this.subSprite.scale.set(1 / res);
    this.subSprite.position.set(-(ox + m.width / 2) / res, -oy / res + c.sub.asc / 2);
  }

  /** Pure function of dt. */
  update(dt: number): void {
    const c = this.content, sim = this.sim;
    if (!c || !sim) return;
    const fy = floatAt(dt);
    for (const { l, ink, fill } of this.letters) {
      const k = clamp01((dt - l.t0) / BUBBLE.popDur);
      const e = easeOutBack(k, BUBBLE.popOvershoot);
      const on = dt >= l.t0;
      const scale = 0.35 + 0.65 * e;
      const y = BUBBLE.titleY + 22 * (1 - e) + l.bob + fy;
      const alpha = clamp01((dt - l.t0) / 0.12);
      for (const t of [ink, fill]) {
        t.visible = on;
        t.position.set(l.x, y);
        t.rotation = l.tilt;
        t.scale.set(scale);
        t.alpha = alpha;
      }
    }
    const ks = clamp01((dt - c.subT0) / BUBBLE.subDur);
    const es = easeOutBack(ks, 1.3);
    this.subNode.visible = dt >= c.subT0;
    this.subNode.position.set(0, BUBBLE.subY + 12 * (1 - es) + fy);
    this.subNode.scale.set(0.84 + 0.16 * es);
    this.subNode.alpha = clamp01((dt - c.subT0) / 0.12);

    sim.advanceTo(dt);
    this.writeUniforms(dt);
  }

  private writeUniforms(t: number): void {
    const sim = this.sim;
    if (!sim) return;
    const st = sim.state, sh = st.shape, m = st.modes, u = this.bubble.uniforms;
    const tg = sim.tailGeom();
    const a = Math.max(sh.a[0], 0), b = Math.max(sh.b[0], 0);
    // a small blob stays round (n 2.0); the exponent reaches n as the bubble widens past the seed
    const nEff = 2.0 + (sim.n - 2.0) * clamp01((sh.a[0] - sh.b[0]) / 120);
    u.uCentre[0] = sh.cx[0]; u.uCentre[1] = sh.cy[0];
    u.uRadii[0] = a; u.uRadii[1] = b;
    u.uModesA.set([m[0].c[0], m[0].s[0], m[1].c[0], m[1].s[0]]);
    u.uModesB.set([m[2].c[0], m[2].s[0], m[3].c[0], m[3].s[0]]);
    u.uModesC.set([m[4].c[0], m[4].s[0], t, nEff]);
    const tip = st.tip ?? tg.base;
    u.uTailA.set([tg.base[0], tg.base[1], tip[0], tip[1]]);
    const tailOn = sim.tail && st.tailLen[0] > 2 ? 1 : 0;
    const r0 = BUBBLE.tailR0 * clamp01(st.tailLen[0] / 20);
    u.uTailB.set([r0, BUBBLE.tailR1, BUBBLE.tailK, tailOn]);
    u.uLook.set([BUBBLE.outline, BUBBLE.outlineBottom, 0.006 * Math.sin(2 * Math.PI * 0.27 * t), 0]);
    // quad: the bubble box grown by the wobble, united with the tail, + padding
    let amp = 0;
    for (const md of m) amp += Math.abs(md.c[0]) + Math.abs(md.s[0]);
    let x0 = sh.cx[0] - a - amp, x1 = sh.cx[0] + a + amp, y0 = sh.cy[0] - b - amp, y1 = sh.cy[0] + b + amp;
    if (tailOn) {
      for (const [px, py, r] of [[tg.base[0], tg.base[1], r0], [tip[0], tip[1], BUBBLE.tailR1]]) {
        x0 = Math.min(x0, px - r); x1 = Math.max(x1, px + r); y0 = Math.min(y0, py - r); y1 = Math.max(y1, py + r);
      }
    }
    this.bubble.setQuad(x0 - QUAD_PAD, y0 - QUAD_PAD, x1 + QUAD_PAD, y1 + QUAD_PAD);
  }

  /** Show or hide the bubble mesh (for cost checks). */
  set bubbleVisible(v: boolean) {
    this.bubble.mesh.visible = v;
  }

  /**
   * The drawn outline's outer edge (wall + half the ink line, boil ignored) and the tail's tip disc, in card space,
   * for the clearance check. `samples` points on the wall.
   */
  outline(samples = 360): { wall: [number, number][]; tail: { base: [number, number]; tip: [number, number]; r0: number; r1: number; on: boolean } } {
    const u = this.bubble.uniforms;
    const n = u.uModesC[3], a = Math.max(u.uRadii[0], 1), b = Math.max(u.uRadii[1], 1), rot = u.uLook[2];
    const cr = Math.cos(rot), sr = Math.sin(rot);
    const md = [u.uModesA[0], u.uModesA[1], u.uModesA[2], u.uModesA[3], u.uModesB[0], u.uModesB[1], u.uModesB[2], u.uModesB[3], u.uModesC[0], u.uModesC[1]];
    const wall: [number, number][] = [];
    for (let i = 0; i < samples; i++) {
      const th = (i / samples) * 2 * Math.PI - Math.PI;
      const ct = Math.cos(th), st = Math.sin(th);
      const k = 1 / Math.pow(Math.pow(Math.max(Math.abs(ct), 1e-6), n) + Math.pow(Math.max(Math.abs(st), 1e-6), n), 1 / n);
      const qx = a * ct * k, qy = b * st * k;
      const rad = Math.hypot(qx, qy);
      let disp = 0;
      for (let j = 0; j < 5; j++) disp += md[2 * j] * Math.cos((j + 2) * th) + md[2 * j + 1] * Math.sin((j + 2) * th);
      const half = (BUBBLE.outline + BUBBLE.outlineBottom * Math.max(0, st)) / 2;
      const r = rad + disp + half;
      const ux = qx / rad, uy = qy / rad;
      const wx = ux * r, wy = uy * r;
      // q = R d  ->  d = R^T q
      wall.push([u.uCentre[0] + cr * wx - sr * wy, u.uCentre[1] + sr * wx + cr * wy]);
    }
    return {
      wall,
      tail: { base: [u.uTailA[0], u.uTailA[1]], tip: [u.uTailA[2], u.uTailA[3]], r0: u.uTailB[0] + BUBBLE.outline / 2, r1: u.uTailB[1] + BUBBLE.outline / 2, on: u.uTailB[3] > 0.5 },
    };
  }

  /** Simulation state for checks (card units). */
  simInfo(): { t: number; cx: number; cy: number; a: number; b: number; n: number; tailLen: number; tip: number[] | null } | null {
    const s = this.sim?.state;
    if (!s || !this.sim) return null;
    return { t: s.t, cx: s.shape.cx[0], cy: s.shape.cy[0], a: s.shape.a[0], b: s.shape.b[0], n: this.bubble.uniforms.uModesC[3], tailLen: s.tailLen[0], tip: s.tip ? [...s.tip] : null };
  }
}
