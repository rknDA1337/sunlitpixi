import { Geometry3D } from '@pixi/3d';
import { MeshBuilder, hexToLinear, mixRGBA, toMat4, type RGBA, type Vec3 } from '../../geometry/kit/index.ts';
import { SLICE } from '../../look/pbr/sliceFlag';

/**
 * Geode-heart shards built in code (wave 6, 1A part 2; owner: architecture), for kits that place their crystals in TS
 * (the vestibule grotto). Same data contract as tools/blender/dungeon/crystal_geode.py, read by magic-6's geode bit
 * (docs/board/magic.md "2A + 1A"):
 *  - axis a = the spec rotation applied to +Y; it must point up (the bit rebuilds a.y = +sqrt(...)): shards with
 *    a.y < 0.2 are skipped with a warning (hanging shards stay on another material);
 *  - frame x = normalize(cross(+Y, a)), y = cross(a, x); a regular hex prism (corners at +-30 deg from x, so a flat
 *    facet faces +x), base ring = the apothem, taper 0.85 at the shoulder, a buried ring at h = -0.15, and a pyramid tip
 *    of 2.1 apothems (the bit's facet slopes assume that tip);
 *  - uv0 = (a.x + 2 n, a.z), n = round(apothem / 0.005); aColor1 = (x_l + 0.5, y_l + 0.5, (h + 0.2) / 3,
 *    (top + 0.2) / 3) per vertex (shard frame, metres, h from the root along a);
 *  - colour = the albedo ramp (root -> body -> pale tip, linear mix) with per-facet value jitter.
 * No bevels (the Blender kits have them). Flat shaded, one geometry for all shards (one draw).
 */
export interface GeodeShardSpec {
  pos: Vec3;
  rot: Vec3;
  /** base-ring apothem (m) */
  apothem: number;
  /** tip height above the root (m) */
  top: number;
  /** sRGB hex: root, body, pale tip */
  ramp: readonly [number, number, number];
}

const TAPER = 0.85;
const BURY = 0.15;
const COS30 = Math.cos(Math.PI / 6);

function cross(p: Vec3, q: Vec3): Vec3 {
  return [p[1] * q[2] - p[2] * q[1], p[2] * q[0] - p[0] * q[2], p[0] * q[1] - p[1] * q[0]];
}

function rampAt(ramp: readonly [number, number, number], t: number): RGBA {
  const [root, body, hot] = ramp;
  return t < 0.45
    ? mixRGBA(hexToLinear(root), hexToLinear(body), t / 0.45)
    : mixRGBA(hexToLinear(body), hexToLinear(hot), Math.pow((t - 0.45) / 0.55, 2.2));
}

/** The arrays (MeshBuilder arrays + aColor1), for probes; `buildGeodeShards` wraps them in a Geometry3D. */
export function geodeShardArrays(specs: readonly GeodeShardSpec[]): { arrays: ReturnType<MeshBuilder['toArrays']>; colors1: Float32Array } {
  const b = new MeshBuilder();
  const c1: number[] = [];
  let facet = 0;
  for (const s of specs) {
    const m = toMat4({ rotation: s.rot });
    const al = Math.hypot(m[4], m[5], m[6]);
    const a: Vec3 = [m[4] / al, m[5] / al, m[6] / al];
    if (a[1] < 0.2) {
      console.warn('[geodeKit] a shard axis points down or sideways: skipped');
      continue;
    }
    const cl = Math.hypot(a[2], a[0]);
    const x: Vec3 = cl > 1e-4 ? [a[2] / cl, 0, -a[0] / cl] : [1, 0, 0];
    const y = cross(a, x);
    const ap = s.apothem;
    const top = s.top;
    const tip = Math.min(2.1 * ap, top * 0.6);
    const hb = top - tip;
    const n = Math.round(ap / 0.005);
    const uv: [number, number] = [a[0] + 2 * n, a[2]];
    const w = (l: Vec3): Vec3 => [
      s.pos[0] + x[0] * l[0] + y[0] * l[1] + a[0] * l[2],
      s.pos[1] + x[1] * l[0] + y[1] * l[1] + a[1] * l[2],
      s.pos[2] + x[2] * l[0] + y[2] * l[1] + a[2] * l[2],
    ];
    const ring = (h: number, r: number): Vec3[] => {
      const out: Vec3[] = [];
      const rr = r / COS30;
      for (let i = 0; i < 6; i++) {
        const th = Math.PI / 6 + (Math.PI / 3) * i;
        out.push([rr * Math.cos(th), rr * Math.sin(th), h]);
      }
      return out;
    };
    const rings = [ring(-BURY, ap * 0.9), ring(0, ap), ring(hb, ap * TAPER)];
    const apex: Vec3 = [0, 0, top];
    /** One flat facet from local points (fan); `out` = a local direction that points out of the shard there. */
    const face = (pts: Vec3[], out: Vec3): void => {
      const k = 0.82 + (0.36 * ((facet++ * 2654435761) % 1000)) / 1000;
      const P = pts.map(w);
      const e1: Vec3 = [P[1]![0] - P[0]![0], P[1]![1] - P[0]![1], P[1]![2] - P[0]![2]];
      const e2: Vec3 = [P[2]![0] - P[0]![0], P[2]![1] - P[0]![1], P[2]![2] - P[0]![2]];
      let nn = cross(e1, e2);
      const ow = [x[0] * out[0] + y[0] * out[1] + a[0] * out[2], x[1] * out[0] + y[1] * out[1] + a[1] * out[2], x[2] * out[0] + y[2] * out[1] + a[2] * out[2]];
      const flip = nn[0] * ow[0]! + nn[1] * ow[1]! + nn[2] * ow[2]! < 0;
      const nl = Math.hypot(nn[0], nn[1], nn[2]) || 1;
      nn = [nn[0] / nl, nn[1] / nl, nn[2] / nl];
      if (flip) nn = [-nn[0], -nn[1], -nn[2]];
      const base = b.vertexCount;
      pts.forEach((l, i) => {
        const c = rampAt(s.ramp, Math.max(0, Math.min(1, l[2] / top)));
        b.vertex(P[i]!, nn, uv, [c[0] * k, c[1] * k, c[2] * k, 1]);
        c1.push(l[0] + 0.5, l[1] + 0.5, (l[2] + 0.2) / 3, (top + 0.2) / 3);
      });
      for (let i = 1; i + 1 < pts.length; i++) {
        if (flip) b.triangle(base, base + i + 1, base + i);
        else b.triangle(base, base + i, base + i + 1);
      }
    };
    for (let k = 0; k < 2; k++) {
      for (let i = 0; i < 6; i++) {
        const j = (i + 1) % 6;
        const th = Math.PI / 3 * (i + 1); // the facet between corners i and j faces this direction
        face([rings[k]![i]!, rings[k]![j]!, rings[k + 1]![j]!, rings[k + 1]![i]!], [Math.cos(th), Math.sin(th), 0]);
      }
    }
    for (let i = 0; i < 6; i++) {
      const j = (i + 1) % 6;
      const th = Math.PI / 3 * (i + 1);
      face([rings[2]![i]!, rings[2]![j]!, apex], [Math.cos(th), Math.sin(th), 0.5]);
    }
    face([...rings[0]!].reverse(), [0, 0, -1]);
  }
  return { arrays: b.toArrays(), colors1: new Float32Array(c1) };
}

export function buildGeodeShards(specs: readonly GeodeShardSpec[]): Geometry3D {
  const { arrays: arr, colors1 } = geodeShardArrays(specs);
  return new Geometry3D({
    positions: arr.positions,
    normals: arr.normals,
    uvs: arr.uvs,
    colors: arr.colors,
    colors1,
    indices: arr.indices,
  });
}

/** `dngHalo=0` (URL): the wave-8 cream grotto halo (dng-9 A/B). */
const DNG_HALO = !(typeof location !== 'undefined' && new URLSearchParams(location.search).get('dngHalo') === '0');

/** 1A part 2 vestibule switch: `__sunlitDungeon.vestGeode(true | false)`. Default ON (false shows cyan crystals). */
export const VEST_GEODE = {
  on: true,
  /** grotto rig light intensity + colour under the geode (colour null = PALETTE.magicAmethyst). Brass-gold 2.0: an
   * amethyst light (1.5-3.0) clips the blue channel over 50-77% of the niche (OFF 17-25%), so the amethyst shards
   * blend into a flat violet niche; emberGold 2.0 keeps it at 22-32% (sweeps a6-61..63) and reads amethyst + brass */
  grotto: 2.0,
  grottoColor: 0xffc94a as number | null,
  /** grotto halo (additive air glow) colour and strength under the geode (null = the old cyan 0x35e5ff); cream
   * (FINALE cream) lifts the niche air behind the amethyst shards, sweep a6-63; 0.8 gives the strongest focal pull
   * (shards vs niche, dE x OFF vchan / ff 24.60 / grotto 1.12 / 1.01 / 0.70 vs 1.03 / 0.94 / 0.65 at 0.5, a6-74) */
  // (dng-9 wave 9 task 3a, slice only, `dngHalo=0` = the wave-8 cream 0.64: the cream halo still bleached the amethyst
  // tip into a white haze. A cooler lavender at 0.5 (-22 %) keeps a soft violet glow behind the tip: shard vs niche
  // dE 43.9 (cream 0.64: 33.6, no halo: 46.5), tip blue clip 9.4 % (cream 6.4 %); sweep shots/dng9/t3s, ff 24.12)
  halo: (SLICE.on && DNG_HALO ? 0xa898cf : 0xfff1cf) as number | null,
  // (pbr-8 wave 8: alcove back-wall halo reduced 20% under the slice so PBR amethyst sits against a quieter niche; flag off keeps 0.8)
  haloK: SLICE.on ? (DNG_HALO ? 0.5 : 0.64) : 0.8,
};
const vestSwitches: ((on: boolean) => void)[] = [];
export function registerVestGeode(fn: (on: boolean) => void): void {
  vestSwitches.push(fn);
  fn(VEST_GEODE.on);
}
export function setVestGeode(on: boolean): void {
  VEST_GEODE.on = on;
  for (const s of vestSwitches) s(on);
}
/** Dev knob (sweep): the grotto light intensity under the geode; applies at once when the geode is on. */
export function setVestGrotto(intensity: number, color?: number | null, halo?: number | null, haloK?: number): void {
  VEST_GEODE.grotto = intensity;
  if (color !== undefined) VEST_GEODE.grottoColor = color;
  if (halo !== undefined) VEST_GEODE.halo = halo;
  if (haloK !== undefined) VEST_GEODE.haloK = haloK;
  setVestGeode(VEST_GEODE.on);
}
