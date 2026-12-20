import type { ShaderBit } from '@pixi/3d';
import type { ToonMaterial } from '@pixi/3d/extras';
import { INK_STATE } from '../inkMask';
import { registerLookTicker } from '../lookClock';
import { lin } from '../palette';

/**
 * refl-10 step 5B (owner: refl-10, wave 10; `refl10=1` only; Neon r4 plan): animated crystal base caustics on the dungeon
 * stone (nave + vestibule). Each crystal cluster throws a web of light on the floor around its root and on the lower
 * wall faces that look at it: two counter-drifting animated Voronoi edge layers (F2 - F1; 2.1 and 3.1 per m, the
 * second turned 37 deg), the first split 3 ways along the outward direction (+-3.5 cm: violet / cyan prism edges), a
 * 6-spoke crystal modulation, a radial mask that keeps the dark contact at the root and fades out at the cluster
 * radius. Light on stone: tinted by the albedo, soft-capped to 1.35 (steady, under the bloom threshold); out under the
 * ink keys; red guard (the line key must never see cyan on dark stone).
 * The roots (world xyz, radius) load lazily from the world modules (as reflLights.ts: a static import would change the
 * module order of the world -> look/pbr -> look/refl cycle); until they load, every radius is 0 (no caustics).
 */
export type CausticKind = 'nave' | 'vest';

const COUNT: Record<CausticKind, number> = { nave: 16, vest: 3 };
/** (time, 1 - ink keys, aisle centre world x, aisle half width: no cluster reaches inside) */
const AISLE_HALF: Record<CausticKind, number> = { nave: 4.5, vest: 0 };
/** steady ceiling of stone + caustic */
/** caustic light gain (the whole web; Neon r4's 1.0 did not read at 1x: 5.0), steady ceiling, web edge scale (lower:
 *  wider lines), web sharpness (pow). Neon r5: 3.6 / 1.3 / 3.1 / 2.8 (fine threads, not pools). Probe steps must write material.data.ccK2 directly (the look
 *  ticker that copies this object does not run between a probe step and its capture). */
export const CAUSTIC_LOOK = { gain: 3.6, ceil: 1.3, edge: 3.1, sharp: 2.8 };
/** live tuning handle (refl10=1 only): `__sunlitCaustics.gain` (0 = off: caustic-only diffs), `.ceil` */
(globalThis as Record<string, unknown>).__sunlitCaustics = CAUSTIC_LOOK;

interface Root {
  p: [number, number, number];
  r: number;
  core: number;
  fringe: number;
  s: number;
  /** inner mask start, m (default 0.18) */
  inner?: number;
}

async function loadRoots(kind: CausticKind): Promise<{ roots: Root[]; aisleX: number }> {
  const [bays, hall, world] = await Promise.all([
    import('../../world/dungeon/nave/naveBays'),
    import('../../world/dungeon/nave/NaveHall'),
    import('../../world/DungeonWorld'),
  ]);
  const o = world.DUNGEON_ORIGIN;
  const roots: Root[] = [];
  if (kind === 'nave') {
    const c = hall.NAVE_CENTER;
    // naveBays.ts placeCrystals: per bay frame P(kx, ky, kz) = (wallX - side kx, ky, cz - side kz), nave-local
    for (const side of [-1, 1] as const) {
      const wx = side * bays.BAY_WALL_X;
      for (const cz of bays.BAY_CENTERS) {
        roots.push({ p: [o.x + c.x + wx - side * 0.85, o.y + c.y - 0.05, o.z + c.z + cz - side * 1.55], r: 2.6, core: 0x68d8ff, fringe: 0xb878ff, s: 0.48 });
        roots.push({ p: [o.x + c.x + wx - side * 0.7, o.y + c.y - 0.05, o.z + c.z + cz + side * 1.75], r: 1.6, core: 0xc878ff, fringe: 0x64e0ff, s: 0.36 });
      }
    }
    return { roots, aisleX: o.x + c.x };
  }
  // VestibuleHall.ts: the grotto formation (gz -12.9, mound top ~0.44) and the two left-wall clusters, dungeon-local
  roots.push({ p: [o.x, o.y + 0.25, o.z - 12.9], r: 3.4, core: 0xd88cff, fringe: 0xffc8e8, s: 0.55, inner: 1.08 });
  roots.push({ p: [o.x - 2.55, o.y, o.z - 7.4], r: 1.8, core: 0xc680ff, fringe: 0x64e0ff, s: 0.42 });
  roots.push({ p: [o.x - 2.6, o.y, o.z - 10.0], r: 1.5, core: 0xc680ff, fringe: 0x64e0ff, s: 0.42 });
  return { roots, aisleX: 0 };
}

const HEADER = /* wgsl */ `
fn ccHash2(c: vec2<f32>) -> vec2<f32> {
  return fract(sin(vec2<f32>(dot(c, vec2<f32>(127.1, 311.7)), dot(c, vec2<f32>(269.5, 183.3)))) * 43758.5453);
}
// animated cellular web: F2 - F1 (cell edge distance) at uv (1 cell per unit), the feature points orbit in their cells
fn ccWeb(uv: vec2<f32>, t: f32, k: vec2<f32>) -> f32 {
  let i = floor(uv);
  let f = fract(uv);
  var f1 = 8.0;
  var f2 = 8.0;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let g = vec2<f32>(f32(x), f32(y));
      let h = ccHash2(i + g);
      let o = vec2<f32>(0.5) + 0.38 * sin(vec2<f32>(t) * (vec2<f32>(0.6) + 0.5 * h) + 6.2831 * h);
      let d = length(g + o - f);
      if (d < f1) { f2 = f1; f1 = d; } else if (d < f2) { f2 = d; }
    }
  }
  return pow(1.0 - clamp((f2 - f1) * k.x, 0.0, 1.0), k.y);
}
// one cluster's caustic light at p (normal n): P = root xyz + radius, C = core rgb + strength, F = fringe rgb + inner
// mask start m (the dark contact at the root; the grotto's basalt mound stays unlit: Neon r5)
fn ccOne(p: vec3<f32>, n: vec3<f32>, P: vec4<f32>, C: vec4<f32>, F: vec4<f32>, t: f32, k: vec2<f32>) -> vec3<f32> {
  let d = p - P.xyz;
  let r = length(d.xz);
  if (P.w <= 0.0 || r > P.w || d.y < -0.6 || d.y > 1.4) { return vec3<f32>(0.0); }
  let flo = smoothstep(0.5, 0.8, n.y);
  let dir = d.xz / max(r, 1e-3);
  // lower wall / plinth faces that look at the cluster take a share
  let wall = (1.0 - flo) * 0.3 * max(dot(n.xz, -dir), 0.0) * (1.0 - smoothstep(0.35, 0.95, d.y));
  let face = flo + wall;
  if (face <= 0.001) { return vec3<f32>(0.0); }
  let uv0 = select(vec2<f32>(p.x + p.z, p.y), p.xz, flo > 0.5);
  let mv = select(vec2<f32>(0.0, 1.0), dir, flo > 0.5);
  // layer 1: 2.1 per m, drifting outward; split 3 ways (+-3.5 cm) for the prism edges
  let a1 = (uv0 - mv * t * 0.07) * 2.1;
  // per-root id from its position (F.w is the inner mask start)
  let id = fract(P.x * 0.37 + P.z * 0.71) * 10.0;
  let tt = t + id * 1.7;
  let w1 = vec3<f32>(ccWeb(a1 + mv * 0.0735, tt, k), ccWeb(a1, tt, k), ccWeb(a1 - mv * 0.0735, tt, k));
  // layer 2: turned 37 deg, 3.1 per m, slower
  let a2 = mat2x2<f32>(0.7986, 0.6018, -0.6018, 0.7986) * (uv0 - mv * t * 0.05) * 3.1;
  let w2 = ccWeb(a2, t * 1.3 + id * 2.3, k);
  let web = min(vec3<f32>(1.0), w1 * w2 * 2.8 + max(w1, vec3<f32>(w2)) * 0.42);
  let hex = 0.68 + 0.32 * cos(atan2(d.z, d.x) * 6.0 + id);
  let mask = smoothstep(F.w, F.w + 0.3, r) * pow(1.0 - smoothstep(0.35, 1.0, r / P.w), 1.6);
  let shimmer = 1.0 + 0.035 * sin(t * 2.3 + id);
  let col = C.rgb * web + F.rgb * abs(web.r - web.b) * 1.5;
  return col * (hex * mask * face * C.w * shimmer);
}
`;

const bits = new Map<CausticKind, ShaderBit>();

/** The caustic bit for a stone kind (one shared object per kind). Append it after the normal restore (it reads `normal`). */
export function causticsBit(kind: CausticKind): ShaderBit {
  const had = bits.get(kind);
  if (had) return had;
  const n = COUNT[kind];
  const b: Record<string, 'vec4<f32>'> = { ccK: 'vec4<f32>', ccK2: 'vec4<f32>', ccMeta: 'vec4<f32>' };
  const pNames: string[] = [];
  const cNames: string[] = [];
  const fNames: string[] = [];
  for (let i = 0; i < n; i++) {
    b[`ccP${i}`] = 'vec4<f32>';
    b[`ccC${i}`] = 'vec4<f32>';
    b[`ccF${i}`] = 'vec4<f32>';
    pNames.push(`material.ccP${i}`);
    cNames.push(`material.ccC${i}`);
    fNames.push(`material.ccF${i}`);
  }
  const bit: ShaderBit = {
    name: `dngCaustics${n}Refl10`,
    bindings: { material: b },
    gpu: {
      header: HEADER,
      fragment: {
        lobePostLighting: /* wgsl */ `
  {
    let ccPos = input.vPosition;
    let ccN = normalize(normal);
    var ccS = vec3<f32>(0.0);
    if (material.ccK.y > 0.001 && abs(ccPos.x - material.ccK.z) > material.ccK.w) {
      let ccCount = select(min(i32(material.ccMeta.x + 0.5), ${n}), ${n}, material.ccMeta.x <= 0.0);
      var ccPs = array<vec4<f32>, ${n}>(${pNames.join(', ')});
      var ccCs = array<vec4<f32>, ${n}>(${cNames.join(', ')});
      var ccFs = array<vec4<f32>, ${n}>(${fNames.join(', ')});
      for (var ci = 0; ci < ccCount; ci++) {
        ccS += ccOne(ccPos, ccN, ccPs[ci], ccCs[ci], ccFs[ci], material.ccK.x, material.ccK2.zw);
      }
    }
    ccS *= material.ccK.y * material.ccK2.x;
    ccS.r = max(ccS.r, ccS.g * 0.12);
    // light on stone: tinted by the albedo, half desaturated (warm/cool light reads on the cool stone)
    let ccLu = dot(albedo, vec3<f32>(0.2126, 0.7152, 0.0722));
    var ccAdd = ccS * (vec3<f32>(0.45) + 0.9 * mix(albedo, vec3<f32>(ccLu * 1.7), 0.5));
    // steady soft ceiling: stone + caustic never past ccK2.y (only the room left above the stone is filled)
    let ccX = max(ccAdd.r, max(ccAdd.g, ccAdd.b));
    if (ccX > 1e-4) {
      let ccRoom = max(material.ccK2.y - max(finalColor.r, max(finalColor.g, finalColor.b)), 0.0);
      ccAdd *= ccRoom * (1.0 - exp(-ccX / max(ccRoom, 1e-3))) / ccX;
      finalColor += ccAdd;
      finalColor.r = max(finalColor.r, 0.025 * smoothstep(0.0, 0.01, dot(ccAdd, vec3<f32>(0.2126, 0.7152, 0.0722))));
    }
  }
`,
      },
    },
  };
  bits.set(kind, bit);
  return bit;
}

/** Bind the roots (async) and the per-frame time / ink-key fade on a stone material that carries `causticsBit(kind)`. */
export function bindCaustics(m: ToonMaterial, kind: CausticKind): void {
  const n = COUNT[kind];
  for (let i = 0; i < n; i++) {
    m.data[`ccP${i}`] = [0, 0, 0, 0];
    m.data[`ccC${i}`] = [0, 0, 0, 0];
    m.data[`ccF${i}`] = [0, 0, 0, 0];
  }
  m.data.ccK = [0, 1, 0, AISLE_HALF[kind]];
  m.data.ccK2 = [CAUSTIC_LOOK.gain, CAUSTIC_LOOK.ceil, CAUSTIC_LOOK.edge, CAUSTIC_LOOK.sharp];
  m.data.ccMeta = [n, 0, 0, 0];
  m.update();
  void loadRoots(kind).then(({ roots, aisleX }) => {
    roots.slice(0, n).forEach((e, i) => {
      const c = lin(e.core);
      const f = lin(e.fringe);
      m.data[`ccP${i}`] = [...e.p, e.r];
      m.data[`ccC${i}`] = [c[0], c[1], c[2], e.s];
      m.data[`ccF${i}`] = [f[0], f[1], f[2], e.inner ?? 0.18];
    });
    (m.data.ccK as number[])[2] = aisleX;
    m.update();
  });
  registerLookTicker((time) => {
    const keys = Math.min(1, Math.max(INK_STATE.mix * 10, INK_STATE.selective));
    const k = m.data.ccK as number[];
    k[0] = time;
    k[1] = 1 - keys;
    m.data.ccK2 = [CAUSTIC_LOOK.gain, CAUSTIC_LOOK.ceil, CAUSTIC_LOOK.edge, CAUSTIC_LOOK.sharp];
    m.update();
  });
}

/** Appends the caustics to another post bit (the nave's patched floor shade: the caustics land after its darkening). */
export function withCaustics(bit: ShaderBit, kind: CausticKind): ShaderBit {
  const c = causticsBit(kind);
  const fb = bit.bindings?.material ?? {};
  return {
    ...bit,
    name: `${bit.name}${c.name}`,
    bindings: { ...bit.bindings, material: { ...fb, ...(c.bindings?.material ?? {}) } },
    gpu: {
      ...bit.gpu,
      header: `${bit.gpu?.header ?? ''}
${c.gpu?.header ?? ''}`,
      fragment: { ...bit.gpu?.fragment, lobePostLighting: `${bit.gpu?.fragment?.lobePostLighting ?? ''}
${c.gpu?.fragment?.lobePostLighting ?? ''}` },
    },
  };
}
