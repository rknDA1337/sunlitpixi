import { DOF13, DOF_LOOK, DOF_SHOTS, type DofShot } from './dofLook';

/**
 * dof-10 focus controller (CPU, on the look clock: `registerLookTicker` runs after the scene update and inside
 * `advance()`, so a frozen capture that seeks with advance() gets the same focus as a real-time play).
 *
 * Each tick:
 *  1. the focus source (main.ts wiring; cam-10's read-only director hook) gives the trailer clock, the shot and the
 *     camera's current subject (strongest FocusTarget) or its look point;
 *  2. the authored shot table (dofLook.ts DOF_SHOTS, Neon's plan) may override the subject and sets the lens:
 *     the aperture, near / far scales and the rack time for that span of the trailer;
 *  3. the target focus distance is the subject's VIEW-SPACE z (the same z the shader reads from the depth buffer);
 *  4. a critically damped spring pulls the focus in DIOPTERS (1 / z): a rack between 0.6 m and 40 m then spends its
 *     time evenly across the visible change, as a focus puller's hand does. The aperture eases the same way.
 *     A new shot (the portal cut) or a camera jump of more than `cutJump` m in one tick (classic's cuts) snaps both.
 *     Feed-forward (Neon r2): while the shot and the target source stay the same, the target's own speed in diopters
 *     (clamped to +-1.5 / s, lightly smoothed) drives the spring too, so a subject the camera flies at stays sharp
 *     (no steady lag); a new shot or source starts from rest, so a rack between planes still glides.
 */
export type V3 = [number, number, number];

export interface DofFocusSample {
  playing: boolean;
  variant: string;
  /** director clock (s) */
  t: number;
  /** baked shot index (changes at a cut) */
  shot: number;
  /** strongest active FocusTarget point (world), or null */
  subject: V3 | null;
  /** its weight 0..1 */
  weight: number;
  /** the camera's look / aim point at t (world), or null */
  look: V3 | null;
}

export type DofFocusSource = (out: DofFocusSample) => DofFocusSample | null;

export interface DofCameraLike {
  position: { x: number; y: number; z: number };
  quaternion: { x: number; y: number; z: number; w: number };
}

/** Live focus state (read by the effect each render; dev: `__sunlitLook.dof.state`). */
export const DOF_STATE = {
  /** a trailer plays (the effect is in the graph only then: one rebuild at start and stop) */
  playing: false,
  /** 0 = no depth of field (free play, a zero-aperture span); eased */
  amount: 0,
  /** focus distance, view-space metres (smoothed) */
  zf: 10,
  /** spring velocity (diopters / s) */
  vel: 0,
  /** entrance pupil diameter (m): the lens strength; eased */
  aperture: 0,
  nearScale: 1,
  farScale: 1,
  /** the raw target (m) and its source, for the debug probe */
  target: 10,
  src: 'none' as string,
  shotId: '' as string,
  t: 0,
  shot: -1,
};

const sample: DofFocusSample = { playing: false, variant: '', t: 0, shot: 0, subject: null, weight: 0, look: null };

function viewZ(cam: DofCameraLike, p: V3): number {
  // camera forward = q * (0, 0, -1)
  const { x, y, z, w } = cam.quaternion;
  const fx = -(2 * (x * z + w * y));
  const fy = -(2 * (y * z - w * x));
  const fz = -(1 - 2 * (x * x + y * y));
  return (p[0] - cam.position.x) * fx + (p[1] - cam.position.y) * fy + (p[2] - cam.position.z) * fz;
}

function shotAt(variant: string, t: number): DofShot | null {
  const list = DOF_SHOTS[variant];
  if (!list) return null;
  for (const s of list) if (t >= s.t0 && t < s.t1) return s;
  return null;
}

export class DofFocusController {
  private readonly lastPos: V3 = [0, 0, 0];
  /** feed-forward: last target (diopters), its shot id and source, and the smoothed target speed (diopters / s) */
  private prevX1 = 0;
  private prevShotId = '';
  private prevSrc = '';
  private vTarget = 0;

  constructor(
    private readonly source: DofFocusSource,
    private readonly camera: () => DofCameraLike,
  ) {}

  update(dt: number): void {
    const st = DOF_STATE;
    const s = this.source(sample);
    const cam = this.camera();
    const playing = !!s && s.playing;
    st.playing = playing;
    const shot = playing ? shotAt(s.variant, s.t) : null;
    const lensOn = playing && (shot ? shot.aperture > 0 : DOF_LOOK.defaultAperture > 0);

    // target distance: the shot's own focus wins, then the director's subject, then its look point
    let target = st.target;
    let src = 'hold';
    if (playing && s) {
      const f = shot?.focus;
      if (typeof f === 'number') {
        target = f;
        if (shot && typeof shot.focusTo === 'number') {
          const u = Math.min(Math.max((s.t - shot.t0) / Math.max(shot.t1 - shot.t0, 1e-3), 0), 1);
          target = 1 / (1 / f + (1 / shot.focusTo - 1 / f) * u);
        }
        src = 'shot-m';
      } else if (Array.isArray(f)) {
        target = viewZ(cam, f as V3);
        src = 'shot-pt';
      } else if (DOF13.on && f !== 'look' && s.subject && s.weight >= DOF_LOOK.subjectMinWeight) {
        // dof13 (Neon rank 4): a FocusTarget swept past or behind the lens (ff 12.8: view z ~1.8 m) never pulls the
        // focus in; take the subject only from minFocus out, then the look point, else hold the last target
        const zs = viewZ(cam, s.subject);
        const zl = s.look ? viewZ(cam, s.look) : -1;
        if (zs >= DOF_LOOK.minFocus) {
          target = zs;
          src = 'subject';
        } else if (zl >= DOF_LOOK.minFocus) {
          target = zl;
          src = 'look';
        }
      } else if (s.subject && s.weight >= DOF_LOOK.subjectMinWeight && f !== 'look') {
        target = viewZ(cam, s.subject);
        src = 'subject';
      } else if (s.look) {
        target = viewZ(cam, s.look);
        src = 'look';
      }
    }
    target = Math.min(Math.max(target, DOF_LOOK.minFocus), DOF_LOOK.maxFocus);
    st.target = target;
    st.src = src;
    st.shotId = shot?.id ?? '';
    st.t = s?.t ?? 0;

    const aperture = shot ? shot.aperture : DOF_LOOK.defaultAperture;
    const nearScale = shot?.nearScale ?? 1;
    const farScale = shot?.farScale ?? 1;
    const rack = Math.max(shot?.rack ?? DOF_LOOK.rack, 0.05);

    // a cut: the director's shot index changes (the portal), or the camera jumps (classic's keyframe cuts)
    const jump = Math.hypot(cam.position.x - this.lastPos[0], cam.position.y - this.lastPos[1], cam.position.z - this.lastPos[2]);
    this.lastPos[0] = cam.position.x;
    this.lastPos[1] = cam.position.y;
    this.lastPos[2] = cam.position.z;
    const cut = (!!s && s.shot !== st.shot) || jump > DOF_LOOK.cutJump;
    const x1 = 1 / target;
    if (dt <= 0 || cut || st.shot < 0) {
      // a seek (setLookTime: dt 0), a cut or the first tick: snap
      this.prevX1 = x1;
      this.prevShotId = st.shotId;
      this.prevSrc = src;
      this.vTarget = 0;
      st.zf = target;
      st.vel = 0;
      st.aperture = aperture;
      st.nearScale = nearScale;
      st.farScale = farScale;
      st.amount = lensOn ? 1 : 0;
      st.shot = s ? s.shot : -1;
      return;
    }
    // the target's own speed (same shot, same source); else 0 so a rack starts from rest
    const same = st.shotId === this.prevShotId && src === this.prevSrc;
    const vRaw = same ? Math.min(Math.max((x1 - this.prevX1) / dt, -1.5), 1.5) : 0;
    this.vTarget = same ? this.vTarget + (vRaw - this.vTarget) * (1 - Math.exp(-dt / 0.06)) : 0;
    this.prevX1 = x1;
    this.prevShotId = st.shotId;
    this.prevSrc = src;
    // critically damped spring on 1/z; omega from the rack time (~90 % of the way in `rack` seconds)
    const omega = 4 / rack;
    const steps = Math.max(1, Math.ceil(dt * 240));
    const h = dt / steps;
    let x = 1 / st.zf;
    let v = st.vel;
    const vT = this.vTarget;
    for (let i = 0; i < steps; i++) {
      const a = -2 * omega * (v - vT) - omega * omega * (x - x1);
      v += a * h;
      x += v * h;
    }
    st.zf = Math.min(Math.max(1 / Math.max(x, 1e-4), DOF_LOOK.minFocus), DOF_LOOK.maxFocus);
    st.vel = v;
    const k = 1 - Math.exp(-dt * (4 / rack));
    st.aperture += (aperture - st.aperture) * k;
    st.nearScale += (nearScale - st.nearScale) * k;
    st.farScale += (farScale - st.farScale) * k;
    const ka = 1 - Math.exp(-dt / DOF_LOOK.amountTau);
    st.amount += ((lensOn ? 1 : 0) - st.amount) * ka;
    if (!playing) st.amount = 0;
  }
}
