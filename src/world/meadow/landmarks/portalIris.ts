import { Container3D, Mesh3D } from '@pixi/3d';
import type { Geometry3D } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { MeshBuilder, extrudePolygon } from '../../../geometry/kit';
import type { Vec2 } from '../../../geometry/kit';
import { makeToon } from '../../../look/materials';
import { PALETTE } from '../../../look/palette';
import { makeArchGlowStone } from './portalArch';
import { PORTAL_ARCH } from './portalArchSpec';

/**
 * 3B, kinetic blade iris (wave 6; owner architecture-6; the EDGE on the entry quad is magic-6's, src/look/magic/iris.ts;
 * seam: docs/board/magic.md "3B"). Lead (2026-12-05): entry portal only; blades and the open value are architecture's;
 * `open` comes from the nearer of the two portal distances (entry and exit), so the blades open whenever the camera
 * approaches from either side (the exit pass shows the meadow arch from behind).
 *
 * Layout `head`: `blades` stone leaves fill the semicircular head, radial about (0, spring), blade 0 from the right
 * springer (+x seen from the meadow) running CCW, each over 180/blades degrees. 13 blades = the 13 head voussoirs of
 * portal_arch.glb (lead, 06:50): the seams fall on the voussoir joints (13.85 deg steps, measured on the GLB intrados;
 * the joints radiate from (0, spring)) and blade 6 sits centred under the keystone, so no seam cuts it. The keystone is
 * 12 % wider each side in portal_arch.py, so its two joints sit 1.66 deg outside the nearest equal seams. Each tip is a straight brass chord at
 * apothem `radius - insetRest * (1 - open)`: the same polygon magic-6's edge draws on the quad (4 cm behind the tips).
 * The jambs have no blades. Neighbours overlap by `overlap` per side.
 *
 * Option 1 (lead, 07:4x): the blades stand at the FRONT of the reveal. At the quad plane the 0.49 m soffit in front of
 * them hid most of the closed ring from eye height. Their whole envelope stays behind the solid core's face (z 0.44,
 * CORE_D in portal_arch.py): in front of the core the voussoir joints are open 2.8 cm grooves, and the seams sit on
 * those joints. At open 1 the tips slide `hideMargin` past the core intrados (r 1.60), so the blades are fully inside
 * the core. magic-6's edge on the quad reprojects the tip polygon from the tip mid-plane (tipDz = tipZ - quadZ).
 * Leaves, not an arch order (the seams continue the voussoir joints, so the tone has to tell them apart): every blade
 * is tilted `tilt` about its bisector, its CCW side forward (a pinwheel: each blade lies over its CCW neighbour), and
 * carries a sawtooth tone across its width: a contact-shadow band beside the neighbour's edge, then dark to light
 * toward its own exposed CCW edge. Side faces darker, alternating light / dark stone. A dark slot strip on the intrados
 * marks where they go.
 *
 * Cost: one dynamic geometry per material (stone body + slot, brass tips): +2 draws (+2 outline), ~1.6k tris.
 * Positions are rewritten only when `open` changes (rest + slide * open).
 */
export const PORTAL_IRIS = {
  /**
   * 3B switch (default OFF). Off: the blades are built but hidden and the edge bit on the entry quad is
   * inert (PortalSystem.ts does not call setupIrisPortal). `__sunlitPortal.iris(true)` turns both on at runtime.
   */
  on: false,
  /** = the head voussoirs of portal_arch.glb (seams on their joints, one blade under the keystone). */
  blades: 13,
  /** Tip inset at rest, m (magic-6's IrisPortalOptions.insetRest; creative limit <= 0.25). */
  insetRest: 0.25,
  /**
   * Blade mid-plane at the bisector, relative to the anchor (option 1: the front of the reveal). Envelope with the tilt:
   * 0.372..0.428, behind the core face at 0.44. magic-6's tipDz = tipZ - quadZ = 0.35.
   */
  tipZ: 0.4,
  /** Blade thickness, m. */
  thick: 0.03,
  /** Pinwheel tilt about each blade's bisector (rad): the CCW side forward, over the next blade. */
  tilt: (3 * Math.PI) / 180,
  /** Radial blade length from the tip, m (at rest 1.33..1.73, at open 1.58..1.98: always hidden in the ring). */
  length: 0.4,
  /** Side overlap with each neighbour, m (none on the springline sides of the first and last blade). */
  overlap: 0.035,
  /** Brass tip depth, m. */
  brass: 0.035,
  /** Stone body colour (a shade cooler and darker than the dressed voussoirs, so the leaves read), jitter per blade. */
  stone: 0xaaa597,
  stoneJitter: 0.015,
  /** Alternate blades lighter / darker by this fraction (it dominates the jitter). */
  tone: 0.05,
  /** Sawtooth tone across each blade: factor at the shadow band's edge -> at the blade's exposed CCW edge. */
  saw: [0.74, 1.12] as [number, number],
  /** Side faces (the seam steps) and the contact-shadow band: colour factors. */
  seamDark: 0.55,
  shadowDark: 0.5,
  /** Contact-shadow band on each blade's front face, just past its CW neighbour's edge (m, ~3 px at 10 m). */
  shadowW: 0.03,
  /** Extra slide at open 1 so the tips end inside the core (its intrados is a 24-gon of r 1.597..1.60), m. */
  hideMargin: 0.035,
  /** Slot strip on the intrados: colour, radius (2 mm inside the 1.58 intrados), half width in z (covers the tilt). */
  slot: 0x2a2633,
  slotR: 1.578,
  slotHalf: 0.032,
  /** Distance (m, camera to the opening's springline centre) where the blades start to open / are fully open. */
  openFar: 16,
  openNear: 7,
};

/** 0 = rest, 1 = fully open: smoothstep from openFar to openNear (m). */
export function irisOpenFor(distance: number): number {
  const { openFar, openNear } = PORTAL_IRIS;
  return smooth01((openFar - distance) / (openFar - openNear));
}

/** Outward slide of the blades for an open value, m: insetRest * open, plus the hide margin near open 1. */
export function irisSlide(open: number): number {
  const P = PORTAL_IRIS;
  return P.insetRest * open + P.hideMargin * smooth01((open - 0.85) / 0.15);
}

function smooth01(x: number): number {
  const t = Math.min(Math.max(x, 0), 1);
  return t * t * (3 - 2 * t);
}

export interface PortalIrisHandles {
  root: Container3D;
  /** Poses the blades (0 = rest, 1 = open). Cheap when unchanged. */
  setOpen(open: number): void;
  readonly open: number;
  /** Shows or hides the blades (the meshes themselves, so the GI bake skips them too). */
  setOn(on: boolean): void;
}

interface Slider {
  geo: Geometry3D;
  rest: Float32Array;
  /** Per vertex slide direction xy (0, 0 = static). */
  dir: Float32Array;
}

function slider(b: MeshBuilder, dir: Float32Array): Slider {
  const geo = b.toGeometry({ dynamic: true });
  const rest = Float32Array.from(geo.positions as Float32Array);
  return { geo, rest, dir };
}

export interface PortalIrisMeshes {
  /** Stone bodies + the slot strip (vertex colours). */
  stone: MeshBuilder;
  /** Brass tips (vertex colours). */
  brass: MeshBuilder;
  /** Per vertex slide direction xy for each builder (0, 0 = static). */
  stoneDir: Float32Array;
  brassDir: Float32Array;
}

/** The blades at rest, in the arch's frame (anchor-relative). Pure: no materials or scene. */
export function portalIrisMeshes(): PortalIrisMeshes {
  const P = PORTAL_IRIS;
  const n = P.blades;
  const step = Math.PI / n;
  const tanH = Math.tan(step / 2);
  const a = PORTAL_ARCH.radius - P.insetRest;
  const cy = PORTAL_ARCH.spring;

  const stoneB = new MeshBuilder();
  const brassB = new MeshBuilder();
  const stoneDir: number[] = [];
  const brassDir: number[] = [];
  const pushDir = (dirs: number[], count: number, ux: number, uy: number) => {
    for (let i = 0; i < count; i++) dirs.push(ux, uy);
  };

  // half width of the wedge at x (distance from the tip chord, along the bisector): the seams on the voussoir joints
  const half = (x: number) => (a + x) * tanH;
  // a blade strip from x0 to x1 between two side lines (local y), tone factor k0 at `lo` -> k1 at `hi` (vertex colours
  // interpolate across the strip); side faces darker (the seam steps)
  const strip = (x0: number, x1: number, lo: (x: number) => number, hi: (x: number) => number, depth: number, color: number, k0: number, k1: number): MeshBuilder => {
    const shape: Vec2[] = [
      [x0, lo(x0)],
      [x1, lo(x1)],
      [x1, hi(x1)],
      [x0, hi(x0)],
    ];
    return extrudePolygon(shape, { depth, bevel: 0, creaseAngle: 30 }).colorBy((v) => {
      const l = lo(v.x);
      const t = Math.min(Math.max((v.y - l) / Math.max(hi(v.x) - l, 1e-6), 0), 1);
      const k = k0 + (k1 - k0) * t;
      return scaleHex(color, Math.abs(v.ny) > 0.75 ? k * P.seamDark : k);
    });
  };
  // one blade piece (body or tip) in the blade's frame, tilted about the bisector: the CCW (+y) side forward. Blades
  // after the first carry the contact-shadow band just past the CW neighbour's edge (which lies over their CW side).
  const piece = (x0: number, x1: number, k: number, depth: number, color: number): MeshBuilder => {
    const ovLo = k === 0 ? 0 : P.overlap;
    const ovHi = k === n - 1 ? 0 : P.overlap;
    const lo = (x: number) => -(half(x) + ovLo);
    const hi = (x: number) => half(x) + ovHi;
    const out = new MeshBuilder();
    const [s0, s1] = P.saw;
    if (k === 0) {
      out.append(strip(x0, x1, lo, hi, depth, color, s0, s1), { rotation: [P.tilt, 0, 0] });
      return out;
    }
    const b0 = (x: number) => -half(x) + P.overlap;
    const b1 = (x: number) => -half(x) + P.overlap + P.shadowW;
    const sd = P.shadowDark;
    const flat = new MeshBuilder();
    flat.append(strip(x0, x1, lo, b0, depth, color, sd, sd));
    flat.append(strip(x0, x1, b0, b1, depth, color, sd, sd));
    flat.append(strip(x0, x1, b1, hi, depth, color, s0, s1));
    out.append(flat, { rotation: [P.tilt, 0, 0] });
    return out;
  };

  for (let k = 0; k < n; k++) {
    const phi = step * (k + 0.5);
    const ux = Math.cos(phi);
    const uy = Math.sin(phi);
    const trs = { position: [a * ux, cy + a * uy, P.tipZ] as [number, number, number], rotation: [0, 0, phi] as [number, number, number] };
    // alternating tone (dominant) + a small deterministic jitter per blade
    const j = (1 + (k % 2 === 0 ? P.tone : -P.tone)) * (1 + P.stoneJitter * Math.sin(k * 12.9898 + 4.1));
    const body = piece(P.brass, P.length, k, P.thick, scaleHex(P.stone, j));
    stoneB.append(body, trs, { keepParts: true });
    pushDir(stoneDir, body.vertexCount, ux, uy);
    // the brass tip is 2 mm thinner: a 1 mm step front and back reads as the joint between brass and stone
    const tip = piece(0, P.brass + 0.002, k, P.thick - 0.002, PALETTE.gold);
    brassB.append(tip, trs, { keepParts: true });
    pushDir(brassDir, tip.vertexCount, ux, uy);
  }

  // slot strip on the intrados (static), facing the centre
  {
    const segs = 48;
    const zf = P.tipZ + P.slotHalf;
    const zb = P.tipZ - P.slotHalf;
    const v0 = stoneB.vertexCount;
    stoneB.beginPart();
    for (let i = 0; i <= segs; i++) {
      const t = (Math.PI * i) / segs;
      const c = Math.cos(t);
      const s = Math.sin(t);
      const x = P.slotR * c;
      const y = cy + P.slotR * s;
      stoneB.addVertex(x, y, zb, -c, -s, 0, i / segs, 0);
      stoneB.addVertex(x, y, zf, -c, -s, 0, i / segs, 1);
    }
    for (let i = 0; i < segs; i++) {
      const b0 = v0 + i * 2;
      // (back_i, front_i, front_i+1, back_i+1): normal toward the centre
      stoneB.quad(b0, b0 + 1, b0 + 3, b0 + 2);
    }
    stoneB.endPart();
    stoneB.setColor(P.slot, { vertexStart: v0, vertexCount: (segs + 1) * 2 });
    pushDir(stoneDir, (segs + 1) * 2, 0, 0);
  }
  return { stone: stoneB, brass: brassB, stoneDir: Float32Array.from(stoneDir), brassDir: Float32Array.from(brassDir) };
}

/**
 * Builds the blades in the arch's frame (root at the portal anchor, like buildPortalArch).
 * @param anchor - the portal's base anchor (PORTAL_POS at meadow height)
 * @param collect - the meadow's landmark materials (look refresh)
 */
export function buildPortalIris(
  parent: Container3D,
  anchor: { x: number; y: number; z: number },
  collect: ToonMaterial[],
): PortalIrisHandles {
  const P = PORTAL_IRIS;
  const root = new Container3D({ label: 'portal-iris', position: { ...anchor }, parent });
  const m = portalIrisMeshes();
  const stone = slider(m.stone, m.stoneDir);
  const brass = slider(m.brass, m.brassDir);
  const stoneMat = makeArchGlowStone('portal-iris-stone', anchor, collect);
  const brassMat = makeToon('metalGold', { vertexColors: true, collect, label: 'portal-iris-brass' });
  const meshes = [
    new Mesh3D({ geometry: stone.geo, material: stoneMat, castShadow: false, label: 'portal-iris-stone', parent: root }),
    new Mesh3D({ geometry: brass.geo, material: brassMat, castShadow: false, label: 'portal-iris-brass', parent: root }),
  ];
  const setOn = (on: boolean) => {
    root.visible = on;
    // the probe bake walks every mesh and checks only the mesh's own flag
    for (const m of meshes) m.visible = on;
  };
  setOn(P.on);

  let open = 0;
  const pose = (s: Slider, d: number) => {
    const p = s.geo.positions as Float32Array;
    const r = s.rest;
    const dir = s.dir;
    const count = r.length / 3;
    for (let i = 0; i < count; i++) {
      p[i * 3] = r[i * 3] + dir[i * 2] * d;
      p[i * 3 + 1] = r[i * 3 + 1] + dir[i * 2 + 1] * d;
    }
    s.geo.attributes.aPosition.buffer.update();
  };

  return {
    root,
    get open() {
      return open;
    },
    setOn,
    setOpen(v: number) {
      const o = Math.min(Math.max(v, 0), 1);
      if (Math.abs(o - open) < 1e-4) return;
      open = o;
      const d = irisSlide(o);
      pose(stone, d);
      pose(brass, d);
    },
  };
}

function scaleHex(hex: number, k: number): number {
  const r = Math.min(255, Math.round(((hex >> 16) & 255) * k));
  const g = Math.min(255, Math.round(((hex >> 8) & 255) * k));
  const b = Math.min(255, Math.round((hex & 255) * k));
  return (r << 16) | (g << 8) | b;
}
