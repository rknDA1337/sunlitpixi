import type { ShaderBit } from '@pixi/3d';
import { NAVE } from '../../world/dungeon/nave/naveKit';

/**
 * Nave bay floor circuits recessed (dng-8, wave 8; Neon j1 item 3: "bright flat stickers on rugged PBR stone").
 * The cyan inlays sit in 0.16 m grooves cut 3.5 cm into the bay flagstones (tools/blender/dungeon/nave_bay.py: channels,
 * CH_W 0.13, groove CH_W + 0.03), but the groove lips were baked LIGHT (vertex colour x1.3), so the inlay read as a
 * sticker. Two bits, both `SLICE.on` only, both from one world-space distance field of the six channel polylines
 * (bay-local Blender xy, mirrored per side; the 8 bays at x NAVE.x0 / NAVE.x1, z NAVE.bayZ):
 * - dngCircuitLipBit (nave stone, in dngStone('nave')): a 3 cm dark chiselled border + dark groove walls, albedo x 0.27,
 *   floored at linear (0.024, 0.026, 0.06) (line-key rule r, g > 0.02).
 * - dngCircuitGlowBit (the nave glow material, NaveHall glowMat): the floor strips' albedo x 0.83 (the light bit adds
 *   albedo x glow, so the emission goes 1.5 -> 1.25 relative); keystone runes, lancet glass, coals and flames are
 *   above the floor gate and do not change.
 */
const ORIGIN = { x: 0, y: -80, z: -300 }; // DUNGEON_ORIGIN (src/world/DungeonWorld.ts; imported there from this tree)
const f = (n: number) => n.toFixed(4);
const FLOOR_TOP_Y = ORIGIN.y + NAVE.floorY + NAVE.floorTop;
const BAY_Z0 = ORIGIN.z + NAVE.bayZ[0];

/** WGSL: distance (m) from the world point to the nearest bay channel centre line; 9.0 outside the bay floors. */
const DIST_WGSL = /* wgsl */ `
fn dcSeg(p: vec2<f32>, a: vec2<f32>, b: vec2<f32>) -> f32 {
  let pa = p - a;
  let ba = b - a;
  return length(pa - ba * clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0));
}
fn dcDist(w: vec3<f32>) -> f32 {
  if (abs(w.y - (${f(FLOOR_TOP_Y)})) > 0.06) { return 9.0; }
  let s = select(-1.0, 1.0, w.x > ${f(ORIGIN.x + (NAVE.x0 + NAVE.x1) / 2)});
  let wallX = select(${f(ORIGIN.x + NAVE.x0)}, ${f(ORIGIN.x + NAVE.x1)}, s > 0.0);
  let k = clamp(round((w.z - (${f(BAY_Z0)})) / (${f(-NAVE.bayLen)})), 0.0, ${NAVE.bayZ.length - 1}.0);
  let cz = ${f(BAY_Z0)} - ${f(NAVE.bayLen)} * k;
  let p = vec2<f32>(s * (wallX - w.x), s * (w.z - cz));
  if (p.x < 0.3 || p.x > 5.0 || abs(p.y) > 3.3) { return 9.0; }
  let q = vec2<f32>(p.x, abs(p.y)); // every channel is mirror-symmetric about the bay axis
  var d = dcSeg(q, vec2<f32>(0.75, 0.0), vec2<f32>(4.35, 0.0));
  d = min(d, abs(length(q - vec2<f32>(2.7, 0.0)) - 0.85));
  d = min(d, dcSeg(q, vec2<f32>(1.75, 0.0), vec2<f32>(1.75, 0.3)));
  d = min(d, dcSeg(q, vec2<f32>(1.75, 0.3), vec2<f32>(1.45, 0.6)));
  d = min(d, dcSeg(q, vec2<f32>(1.45, 0.6), vec2<f32>(1.45, 1.25)));
  d = min(d, dcSeg(q, vec2<f32>(3.85, 0.0), vec2<f32>(4.35, 0.9)));
  d = min(d, dcSeg(q, vec2<f32>(2.7, 0.85), vec2<f32>(2.7, 1.7)));
  d = min(d, dcSeg(q, vec2<f32>(2.7, 1.7), vec2<f32>(3.2, 2.2)));
  return d;
}
`;

/**
 * Version switch (Neon j3 item 3: "still neon stickers" with v1 in): `dngCirc=0` = both bits off (the pre-05:02 slice),
 * `dngCirc=1` = v1 (05:02: 3 cm border x 0.27, glow 1.25), default v2: + a soft chisel falloff to 0.22 m (x 0.5 at the
 * border, line-key floor kept), the inlay shaded by the groove lips toward its edges (x 0.3 at the strip edge, a lit
 * core down the middle) and glow x 0.7 at the core (1.5 -> ~1.05; the core saturates g / b after the tonemap, so the
 * edge shade is what reads). The floor lin (0.024, 0.026, 0.06) never darkens a stone below it (r, g > 0.02).
 */
const CIRC = ((q: string | null): 0 | 1 | 2 => (q === '0' ? 0 : q === '1' ? 1 : 2))(
  typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('dngCirc'),
);
const LIP_WGSL = [
  '',
  /* wgsl */ `
  {
    let dcK = 1.0 - smoothstep(0.105, 0.118, dcDist(input.vPosition));
    albedo = mix(albedo, max(albedo * 0.27, vec3<f32>(0.024, 0.026, 0.06)), dcK);
  }
`,
  /* wgsl */ `
  {
    let dcD = dcDist(input.vPosition);
    let dcHard = 1.0 - smoothstep(0.105, 0.118, dcD);
    let dcSoft = (1.0 - smoothstep(0.118, 0.22, dcD)) * (1.0 - dcHard);
    let dcK = mix(1.0, 0.27, dcHard) * mix(1.0, 0.5, dcSoft);
    albedo = max(albedo * dcK, min(albedo, vec3<f32>(0.024, 0.026, 0.06)));
  }
`,
][CIRC];
const GLOW_WGSL = [
  '',
  /* wgsl */ `
  albedo *= mix(1.0, 0.833, 1.0 - smoothstep(0.09, 0.1, dcDist(input.vPosition)));
`,
  /* wgsl */ `
  {
    let dcD = dcDist(input.vPosition);
    albedo *= mix(1.0, 0.7 * mix(1.0, 0.3, smoothstep(0.02, 0.065, dcD)), 1.0 - smoothstep(0.09, 0.1, dcD));
  }
`,
][CIRC];

export const dngCircuitLipBit: ShaderBit = {
  name: 'dngCircuitLip',
  gpu: {
    header: DIST_WGSL,
    fragment: {
      material: LIP_WGSL,
    },
  },
};

export const dngCircuitGlowBit: ShaderBit = {
  name: 'dngCircuitGlow',
  gpu: {
    header: DIST_WGSL,
    fragment: {
      material: GLOW_WGSL,
    },
  },
};
