/**
 * The speech bubble's simulation: a TypeScript port of `fit`, `contentPoints`, `stepSim` and `advanceTo` from the
 * creative prototype shots/creative/title/bubble/bubble.js (spec docs/creative/title-bubble.md section 2).
 *
 * Units: card space = 1080p px with x = 0 at the screen centre and y down from the screen top (the prototype's
 * screen px divided by its S, and shifted by W / 2). The TitleCard root scales card space by s.
 * Time: seconds since the card was shown (dt = t - 32.8). Fixed step 1/480 s; a seek back resets and replays from 0,
 * so `advanceTo(t)` gives the same state whether it is reached in one call or many (captures stay exact).
 *
 * Port changes (same results, faster): `fit` takes the 1/n root once per aspect after the max (it is monotonic),
 * precomputes |dx|^n and |dy|^n per point, drops dominated points, uses a precomputed aspect grid and picks the
 * aspect by kn r^(n/2) (monotonic in the area), so a fit costs ~221 x (a few) multiply-adds instead of ~53 k Math.pow.
 */

/** Design constants (1080p px, seconds), copied from the prototype's `C`. */
export const BUBBLE = {
  titlePx: 100, subPx: 28, letterSp: 5, subLetterSp: 1.5, ink: 7,
  titleY: 124, subY: 194, // content row centres (card y at 1080p)
  fitLead: 0.1, // the bubble fits the content 0.10 s ahead, so letters pop INTO room
  marginX: 34, marginY: 24, subMarginX: 28, subMarginY: 16,
  tilt: [-3.5, 2.5, -2.0, 3.0, -2.5, 1.8, 0, -2.8, 3.2, -2.2],
  bob: [0, -4, 1, -2, 3, -1, 0, 2, -3, 1],
  popStart: 0.1, popStagger: 0.045, popDur: 0.32, popOvershoot: 1.65,
  subStart: 0.58, subDur: 0.3,
  seed: 34, // radius of the first blob before any letter
  shapeHz: 3.0, shapeZeta: 0.32, // centre + radii springs (fast, elastic)
  mode2Hz: 2.4, modeZeta0: 0.14, modeZetaK: 0.025,
  kickLetter: 90, kickSub: 120, // px/s velocity kick per mode
  breathe: [[3.5, 0.42, 0.0], [2.0, 0.31, 1.0], [2.0, 0.57, 2.0], [1.5, 0.49, 0.5]], // amp px, Hz, phase (2c, 2s, 3c, 3s)
  floatPx: 2.5, floatHz: 0.33,
  tailStart: 0.4, tailLen: 58, tailR0: 20, tailR1: 3.5, tailK: 16, tailHz: 2.2, tailZeta: 0.28, tailAngle: 1.25,
  relicY: 0.47, // the tail points toward the relic (screen fraction)
  fadeStart: 2.45, fadeEnd: 2.7,
  outline: 6, outlineBottom: 1.8,
  step: 1 / 480,
} as const;

/** One title letter at rest (card space). `box` is the ink-free glyph box around the cap-height centre. */
export interface BubbleLetter {
  ch: string;
  x: number;
  box: { l: number; r: number; t: number; b: number };
  tilt: number; // rad
  bob: number; // rest y offset (bob + faked Bounce)
  space: boolean;
  t0: number; // pop start
}

export interface BubbleContent {
  letters: BubbleLetter[];
  capH: number;
  sub: { w: number; asc: number; desc: number };
  subT0: number;
}

type Spring = [number, number]; // value, velocity

interface SimState {
  t: number;
  shape: { cx: Spring; cy: Spring; a: Spring; b: Spring };
  modes: { c: Spring; s: Spring }[]; // k = 2..6
  tip: [number, number] | null;
  tipV: [number, number];
  tailLen: Spring;
  fired: Set<number>; // letter indices; -1 = subtitle
}

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

export const floatAt = (t: number): number => BUBBLE.floatPx * Math.sin(2 * Math.PI * BUBBLE.floatHz * t);

function spring(st: Spring, target: number, hz: number, zeta: number, dt: number): void {
  const w = 2 * Math.PI * hz;
  st[1] += (-w * w * (st[0] - target) - 2 * zeta * w * st[1]) * dt;
  st[0] += st[1] * dt;
}

export class BubbleSim {
  private s!: SimState;
  /** Scratch, reused every step: points (x, y pairs), |dx|^n, |dy|^n, Pareto front. */
  private pts: number[] = [];
  private xn = new Float64Array(96);
  private yn = new Float64Array(96);
  private front: number[] = [];
  /** Aspect grid a/b = 1..12 by 0.05 (the prototype's accumulated loop), with r^-n and r^(n/2). */
  private readonly grid: { r: number[]; rn: number[]; rh: number[] };

  /**
   * @param content letter + subtitle layout (card space)
   * @param n superellipse exponent (BUBBLE_N)
   * @param tail tail on (BUBBLE_TAIL)
   * @param screenH screen height in card units (H / s), for the relic aim
   */
  constructor(
    private content: BubbleContent,
    readonly n: number,
    readonly tail: boolean,
    public screenH = 1080,
  ) {
    const r: number[] = [], rn: number[] = [], rh: number[] = [];
    for (let x = 1.0; x <= 12; x += 0.05) { r.push(x); rn.push(Math.pow(x, -n)); rh.push(Math.pow(x, n / 2)); }
    this.grid = { r, rn, rh };
    this.reset();
  }

  get state(): Readonly<SimState> {
    return this.s;
  }

  reset(): void {
    this.s = {
      t: 0,
      shape: { cx: [0, 0], cy: [BUBBLE.titleY + 20, 0], a: [0, 0], b: [0, 0] },
      modes: Array.from({ length: 5 }, () => ({ c: [0, 0] as Spring, s: [0, 0] as Spring })),
      tip: null,
      tipV: [0, 0],
      tailLen: [0, 0],
      fired: new Set(),
    };
  }

  /** Step to the last whole 1/480 s step at or before t; a seek back resets and replays from 0. */
  advanceTo(t: number): void {
    if (t < this.s.t - 1e-9) this.reset();
    while (this.s.t + BUBBLE.step <= t + 1e-9) this.stepSim(BUBBLE.step);
  }

  /** Content points (x, y pairs appended to `out`) at time t: letter boxes grown by ink + margins, the subtitle box. */
  private contentPoints(t: number, out: number[]): void {
    const L = this.content;
    const ty = BUBBLE.titleY;
    const fy = floatAt(t);
    const ink = BUBBLE.ink, mx = BUBBLE.marginX, my = BUBBLE.marginY;
    for (const l of L.letters) {
      if (l.space || t < l.t0) continue;
      const c = Math.cos(l.tilt), s = Math.sin(l.tilt);
      const xl = l.box.l - ink - mx, xr = l.box.r + ink + mx, yt = l.box.t - ink - my, yb = l.box.b + ink + my;
      const oy = ty + l.bob + fy;
      out.push(l.x + xl * c - yt * s, oy + xl * s + yt * c);
      out.push(l.x + xr * c - yt * s, oy + xr * s + yt * c);
      out.push(l.x + xl * c - yb * s, oy + xl * s + yb * c);
      out.push(l.x + xr * c - yb * s, oy + xr * s + yb * c);
    }
    if (t >= L.subT0) {
      const hw = L.sub.w / 2 + BUBBLE.subMarginX, y0 = BUBBLE.subY + fy;
      const top = y0 - L.sub.asc / 2 - BUBBLE.subMarginY, bot = y0 + L.sub.asc / 2 + L.sub.desc + BUBBLE.subMarginY;
      out.push(-hw, top, hw, top, -hw, bot, hw, bot);
    }
  }

  /** The smallest-area superellipse (exponent n, centre = box centre) around the points; aspect a/b 1..12 by 0.05. */
  private fit(pts: number[]): { cx: number; cy: number; a: number; b: number } {
    if (!pts.length) return { cx: 0, cy: BUBBLE.titleY + 20, a: BUBBLE.seed, b: BUBBLE.seed };
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (let i = 0; i < pts.length; i += 2) {
      x0 = Math.min(x0, pts[i]); x1 = Math.max(x1, pts[i]);
      y0 = Math.min(y0, pts[i + 1]); y1 = Math.max(y1, pts[i + 1]);
    }
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, n = this.n;
    const m = pts.length / 2;
    const xn = this.xn.length >= m ? this.xn : (this.xn = new Float64Array(m * 2));
    const yn = this.yn.length >= m ? this.yn : (this.yn = new Float64Array(m * 2));
    // Keep only the Pareto front: a point with both |dx|^n and |dy|^n <= another's can never give the max
    // (exact: the max is still taken over the same expression, so the fit is bit-identical).
    const front = this.front;
    front.length = 0;
    for (let j = 0; j < m; j++) {
      const x = (xn[j] = Math.pow(Math.abs(pts[2 * j] - cx), n));
      const y = (yn[j] = Math.pow(Math.abs(pts[2 * j + 1] - cy), n));
      let dominated = false;
      for (let f = 0; f < front.length; f++) if (xn[front[f]] >= x && yn[front[f]] >= y) { dominated = true; break; }
      if (dominated) continue;
      let w = 0;
      for (let f = 0; f < front.length; f++) { const i = front[f]; if (!(x >= xn[i] && y >= yn[i])) front[w++] = i; }
      front.length = w;
      front.push(j);
    }
    // area = k^2 r with k = kn^(1/n) is monotonic in g = kn r^(n/2): pick the aspect by g, take the root once
    const { r: rs, rn: rns, rh: rhs } = this.grid;
    let bestG = Infinity, bestI = 0, bestKn = 0;
    for (let i = 0; i < rs.length; i++) {
      const rn = rns[i];
      let kn = 0;
      for (const j of front) { const v = xn[j] * rn + yn[j]; if (v > kn) kn = v; }
      const g = kn * rhs[i];
      if (g < bestG) { bestG = g; bestI = i; bestKn = kn; }
    }
    const k = Math.pow(bestKn, 1 / n);
    return { cx, cy, a: k * rs[bestI], b: k };
  }

  private normAngle(px: number, py: number): number {
    const sh = this.s.shape;
    return Math.atan2((py - sh.cy[0]) / Math.max(sh.b[0], 1), (px - sh.cx[0]) / Math.max(sh.a[0], 1));
  }

  private kick(theta: number, j: number): void {
    this.s.modes.forEach((md, i) => {
      const k = i + 2;
      md.c[1] += j * Math.cos(k * theta);
      md.s[1] += j * Math.sin(k * theta);
    });
  }

  /** Tail base (inside the wall at the normalised angle) and the unit direction toward the relic. */
  tailGeom(): { base: [number, number]; dir: [number, number] } {
    const sh = this.s.shape, th = BUBBLE.tailAngle;
    const base: [number, number] = [sh.cx[0] + 0.86 * sh.a[0] * Math.cos(th), sh.cy[0] + 0.86 * sh.b[0] * Math.sin(th)];
    let dx = 0 - base[0], dy = BUBBLE.relicY * this.screenH - base[1];
    const len = Math.hypot(dx, dy) || 1;
    dx /= len; dy /= len;
    return { base, dir: [dx, dy] };
  }

  private stepSim(dt: number): void {
    const s = this.s;
    const t = s.t;
    const L = this.content;
    // events: each letter pop kicks every mode at the letter's angle; the subtitle kicks at the bottom
    for (let i = 0; i < L.letters.length; i++) {
      const l = L.letters[i];
      if (l.space || s.fired.has(i) || t < l.t0) continue;
      s.fired.add(i);
      this.kick(this.normAngle(l.x, BUBBLE.titleY + l.bob), BUBBLE.kickLetter);
    }
    if (!s.fired.has(-1) && t >= L.subT0) { s.fired.add(-1); this.kick(Math.PI / 2, BUBBLE.kickSub); }
    // shape springs toward the fit of the union of the content now and 0.10 s ahead
    const pts = this.pts;
    pts.length = 0;
    this.contentPoints(t, pts);
    this.contentPoints(t + BUBBLE.fitLead, pts);
    const f = this.fit(pts);
    const sh = s.shape;
    spring(sh.cx, f.cx, BUBBLE.shapeHz, BUBBLE.shapeZeta, dt);
    spring(sh.cy, f.cy, BUBBLE.shapeHz, BUBBLE.shapeZeta, dt);
    spring(sh.a, f.a, BUBBLE.shapeHz, BUBBLE.shapeZeta, dt);
    spring(sh.b, f.b, BUBBLE.shapeHz, BUBBLE.shapeZeta, dt);
    // wobble modes: capillary dispersion f_k ~ sqrt(k (k-1) (k+2)); slow gas forcing on modes 2 and 3
    s.modes.forEach((md, i) => {
      const k = i + 2;
      const hz = BUBBLE.mode2Hz * Math.sqrt((k * (k - 1) * (k + 2)) / 8);
      const z = BUBBLE.modeZeta0 + BUBBLE.modeZetaK * k;
      let tc = 0, ts = 0;
      if (k <= 3) {
        const [ac, fc, pc] = BUBBLE.breathe[(k - 2) * 2], [as, fs, ps] = BUBBLE.breathe[(k - 2) * 2 + 1];
        const on = clamp01((t - 0.6) / 0.6);
        tc = on * ac * Math.sin(2 * Math.PI * fc * t + pc);
        ts = on * as * Math.sin(2 * Math.PI * fs * t + ps);
      }
      spring(md.c, tc, hz, z, dt);
      spring(md.s, ts, hz, z, dt);
    });
    // tail: the length grows, the tip lags on its own spring
    spring(s.tailLen, t >= BUBBLE.tailStart && this.tail ? BUBBLE.tailLen : 0, BUBBLE.shapeHz, 0.4, dt);
    const tg = this.tailGeom();
    const len = Math.max(s.tailLen[0], 1);
    const target: [number, number] = [tg.base[0] + tg.dir[0] * len, tg.base[1] + tg.dir[1] * len];
    if (!s.tip) s.tip = [target[0], target[1]];
    const w = 2 * Math.PI * BUBBLE.tailHz;
    for (let a = 0; a < 2; a++) {
      s.tipV[a] += (-w * w * (s.tip[a] - target[a]) - 2 * BUBBLE.tailZeta * w * s.tipV[a]) * dt;
      s.tip[a] += s.tipV[a] * dt;
    }
    s.t += dt;
  }
}
