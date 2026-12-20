import { Container3D, Matrix4, Mesh3D, PlaneGeometry, type FlatMaterial } from '@pixi/3d';
import { CAMERA_BUS } from '../../../director/cameraBus';
import { registerLookTicker } from '../../../look/lookClock';
import { HAZE_SOURCES } from '../../../look/post/heatHazeSources';
import { makeFlameCardMaterial, makeWallGlowMaterial } from '../dungeonFx';
import { DLIGHT13 } from './dlightFlag';
import { DLIGHT_RT, onDlightToggle } from './dlightDebug';

/**
 * dlight-13 (wave 13, `dlight13=1`): the brazier fire rig. Flame cards, the shared flicker, the flame points for
 * fire-13's embers. Built from naveBays.ts (one hook) when DLIGHT13.flames.
 *
 * `brazierFlicker(i, t)` is the nave rig's `fire(i, t)` (NaveHall.ts), so the flames, the rig light and the shadow
 * jitter breathe together. i = brazier index in brazierLightPositions() order (west wall first).
 */
export function brazierFlicker(i: number, t: number): number {
  return 1 + 0.09 * Math.sin(t * 11.3 + i * 2.1) * Math.sin(t * 6.7 + i) + 0.05 * Math.sin(t * 17.9 + i * 0.7);
}

/** World-space flame base points (coal bed), filled when the flames are built; fire-13 reads them (dynamic import). */
export const BRAZIER_FLAMES: { base: { x: number; y: number; z: number }[]; tip: number } = { base: [], tip: 1.35 };

/** metres per flame unit (the shader's flame is ~1.25 units tall): 1.3 = a ~1.6 m flame over the coals */
const FLAME_SCALE = 1.3;
const CARD_W = 0.95 * FLAME_SCALE;
const CARD_H = 1.55 * FLAME_SCALE;
/** how deep the card sits in the coals (the bowl rim hides it) */
const CARD_SINK = 0.16;

export interface LegacyFlameLike {
  visible: boolean;
  autoUpdate?: boolean;
  playing?: boolean;
  play?(): void;
  stop?(): void;
  update?(): void;
}

/**
 * Build one flame card per coal-bed point (`basesLocal` in `parent`'s space). Returns the flame materials (the ticker
 * drives them on the look clock).
 */
export function buildBrazierFlames(
  parent: Container3D,
  basesLocal: { x: number; y: number; z: number }[],
  /** the old flames (particle systems, core meshes): shown again by `__dlight13.flames(false)` */
  legacy: LegacyFlameLike[] = [],
  /** the old lathe flame cores: scale factor setter (0 = hidden while the cards show) */
  setCoreScale?: (k: number) => void,
): FlatMaterial[] {
  const root = new Container3D({ label: 'dlight-flames', parent });
  let legacyWarmed = !DLIGHT13.flames;
  const apply = (on: boolean) => {
    root.visible = on;
    for (const l of legacy) {
      l.visible = !on;
      if (on) {
        l.stop?.();
        if ('autoUpdate' in l) l.autoUpdate = false;
      } else {
        if ('autoUpdate' in l) l.autoUpdate = true;
        if (!l.playing) l.play?.();
        if (!legacyWarmed && l.update) {
          for (let i = 0; i < 60; i++) l.update();
        }
      }
    }
    if (!on) legacyWarmed = true;
    setCoreScale?.(on ? 0.001 : 1);
  };
  apply(DLIGHT_RT.flames);
  onDlightToggle('flames', apply);
  const geo = new PlaneGeometry({ width: CARD_W, height: CARD_H });
  const mats: FlatMaterial[] = [];
  basesLocal.forEach((b, k) => {
    const m = makeFlameCardMaterial(0.37 + k * 1.618, { w: CARD_W, h: CARD_H, radius: 0.36, scale: FLAME_SCALE }, `dlight-flame-${k}`);
    mats.push(m);
    new Mesh3D({
      geometry: geo,
      material: m,
      position: { x: b.x, y: b.y + CARD_H * 0.5 - CARD_SINK, z: b.z },
      billboardMode: 'cylindrical',
      castShadow: false,
      receiveShadow: false,
      label: `dlight-flame-${k}`,
      parent: root,
    });
  });
  // bowl glow (`glow13`): a small warm card that faces the camera and stands BOWL_PULL m in front of the bowl (toward
  // the camera, moved each tick), so the fire tints the bowl's front instead of hiding behind its rim
  const bowlGlows: { mesh: Mesh3D; mat: FlatMaterial }[] = [];
  if (DLIGHT13.glow) {
    const bgeo = new PlaneGeometry({ width: BOWL_GLOW.w, height: BOWL_GLOW.h });
    basesLocal.forEach((b, k) => {
      const mat = makeWallGlowMaterial(2.17 + k * 0.77, BOWL_GLOW, `dlight-bowl-glow-${k}`);
      const mesh = new Mesh3D({
        geometry: bgeo,
        material: mat,
        position: { x: b.x, y: b.y - BOWL_DROP - BOWL_GLOW.cy + BOWL_GLOW.h * 0.5, z: b.z },
        billboardMode: 'cylindrical',
        castShadow: false,
        receiveShadow: false,
        label: `dlight-bowl-glow-${k}`,
        parent: root,
      });
      bowlGlows.push({ mesh, mat });
    });
  }
  const inv = new Matrix4();
  // world points for fire-13 and the heat haze (the cached world transform; right from the first rendered frame on)
  BRAZIER_FLAMES.base = basesLocal.map((b) => ({ ...b }));
  HAZE_SOURCES.pts = BRAZIER_FLAMES.base;
  HAZE_SOURCES.height = BRAZIER_FLAMES.tip;
  const wm = new Matrix4();
  registerLookTicker((time, dt) => {
    if (CAMERA_BUS.zone !== 'dungeon' && dt !== 0) return;
    const w = parent.getGlobalTransform(wm, true).elements;
    basesLocal.forEach((p, k) => {
      const o = BRAZIER_FLAMES.base[k];
      o.x = w[0] * p.x + w[4] * p.y + w[8] * p.z + w[12];
      o.y = w[1] * p.x + w[5] * p.y + w[9] * p.z + w[13];
      o.z = w[2] * p.x + w[6] * p.y + w[10] * p.z + w[14];
    });
    if (!DLIGHT_RT.flames && dt !== 0) return;
    mats.forEach((m, k) => {
      const d = m.data.dFlame as Float32Array;
      d[0] = time;
      d[2] = DLIGHT13.flameGain * brazierFlicker(k, time);
      m.update();
    });
    if (bowlGlows.length) {
      const cam = (globalThis as { __sunlit?: { engine?: { view3d?: { camera?: Container3D } } } }).__sunlit?.engine?.view3d?.camera;
      const cw = cam ? cam.getGlobalPosition() : null;
      inv.getInverse(parent.getGlobalTransform(wm, true));
      const e = inv.elements;
      // camera in parent space
      const cx = cw ? e[0] * cw.x + e[4] * cw.y + e[8] * cw.z + e[12] : 0;
      const cz = cw ? e[2] * cw.x + e[6] * cw.y + e[10] * cw.z + e[14] : 0;
      bowlGlows.forEach((g, k) => {
        const b = basesLocal[k];
        let dx = cx - b.x;
        let dz = cz - b.z;
        const dl = Math.hypot(dx, dz);
        if (!cw || dl < 1e-3) {
          dx = 0;
          dz = 0;
        } else {
          dx /= dl;
          dz /= dl;
        }
        g.mesh.position.set(b.x + dx * BOWL_PULL, b.y - BOWL_DROP - BOWL_GLOW.cy + BOWL_GLOW.h * 0.5, b.z + dz * BOWL_PULL);
        const d = g.mat.data.dGlow as Float32Array;
        d[0] = time;
        d[2] = DLIGHT13.bowlGain * (1 + (brazierFlicker(k, time) - 1) * 1.6);
        g.mat.update();
      });
    }
  });
  return mats;
}

/** bowl glow card (m): width, height, glow centre over the card bottom (at the coal bed), falloff radius */
const BOWL_GLOW = { w: 1.5, h: 1.1, cy: 0.5, radius: 0.5 };
/** how far in front of the coal bed (toward the camera) the bowl glow stands: past the bowl's front rim */
const BOWL_PULL = 0.62;
/** the bowl glow centre sits this far under the coal bed (on the bowl body) */
const BOWL_DROP = 0.12;

/** wall glow quad (m): width, height, glow centre over the quad bottom, falloff radius */
const GLOW = { w: 3.4, h: 3.8, cy: 1.3, radius: 1.3 };

/**
 * Warm light pools on the stone behind the braziers so bricks around each flame catch orange bounce light.
 * `walls`: per brazier (same order as the flames), glow centre on the wall (parent space, a few cm off the stone) and wall yaw.
 * Shown and hidden with the flame cards (`__dlight13.flames`).
 */
export function buildWallGlows(parent: Container3D, walls: { at: { x: number; y: number; z: number }; yaw: number }[]): FlatMaterial[] {
  const root = new Container3D({ label: 'dlight-wall-glows', parent });
  root.visible = DLIGHT_RT.flames;
  onDlightToggle('flames', (on) => {
    root.visible = on;
  });
  const geo = new PlaneGeometry({ width: GLOW.w, height: GLOW.h });
  const mats = walls.map((wl, k) => {
    const m = makeWallGlowMaterial(0.91 + k * 2.39, GLOW, `dlight-wall-glow-${k}`);
    new Mesh3D({
      geometry: geo,
      material: m,
      position: { x: wl.at.x, y: wl.at.y - GLOW.cy + GLOW.h * 0.5, z: wl.at.z },
      rotation: { x: 0, y: wl.yaw, z: 0 },
      castShadow: false,
      receiveShadow: false,
      label: `dlight-wall-glow-${k}`,
      parent: root,
    });
    return m;
  });
  registerLookTicker((time, dt) => {
    if ((CAMERA_BUS.zone !== 'dungeon' || !DLIGHT_RT.flames) && dt !== 0) return;
    mats.forEach((m, k) => {
      const d = m.data.dGlow as Float32Array;
      d[0] = time;
      // the light pool breathes a little harder than the flame card (the rig light's flicker)
      d[2] = DLIGHT13.glowGain * (1 + (brazierFlicker(k, time) - 1) * 1.6);
      m.update();
    });
  });
  return mats;
}
