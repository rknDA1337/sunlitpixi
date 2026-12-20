import type { ShaderBit } from '@pixi/3d';
import type { Texture } from 'pixi.js';
import type { ToonMaterial } from '@pixi/3d/extras';
import { CAMERA_BUS } from '../../../director/cameraBus';
import { registerLookTicker } from '../../../look/lookClock';
import { makeToon, type ToonFamily } from '../../../look/materials';
import { lin } from '../../../look/palette';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { DLIGHT13 } from '../dlight/dlightFlag';

/**
 * Vestibule lighting (owner: architecture).
 *
 * Lights in @pixi/3d are global, and the meadow sun stays on while the player stands in the meadow, so every
 * toon surface in the vestibule would be lit by a WSW sun through the portal. This post bit (run after
 * celToonBit via `makeToon({ postBits })`) REPLACES `finalColor` with local lighting only:
 *  - dungeon fill (celToonBit's own `shadowTint` / `zGround` uniforms, saturation-boosted shadow albedo);
 *  - up to 8 analytic point lights (lanterns, crystal glow, portal spill) from uniforms: smooth wrapped pools,
 *    hue-preserving soft compression, so no extra PointLight nodes (the view caps at 32 lights);
 *  - a cool magic rim, the celToonBit soft cap (knee 0.92, ceiling 1.12), flat emissive, the rune pulse;
 *  - `vlParams` (lit weight, glow, fill boost, rim): glow adds albedo x glow (inlays, lantern glass, runes).
 * Nothing here reads the scene's lights, so the vestibule looks the same with the sun on or off.
 *
 * Uniforms (vec4): vlP0..vlP7 (world x, y, z, range m), vlC0..vlC7 (linear rgb x intensity, unused), vlParams.
 */
// dng-9 (wave 9 task 2): adds 17th rig light slot under the slice for the nave stair-tunnel wall lantern. Flag off = 16.
const LIGHTS = SLICE.on ? 17 : 16;

// dlight-13 (`dlight13=1`): shadow-casting rig lights. A rig light whose vlC.w = k + 1 is
// multiplied by the engine shadow map of shadow spot k (src/world/dungeon/dlight/shadowRig.ts writes vlShI = the 4
// slots, vlSh0..3 = cone axis + cos). Read once at load: flag off = the same bindings and WGSL as before.
const DSHADOW = DLIGHT13.shadows;

// calculateShadow() is defined by the engine's shadow bit AND by its noShadowBit (returns 1), so every variant compiles
const SHADOW_HEADER = /* wgsl */ `
const VL_INK: f32 = ${DLIGHT13.shInk.toFixed(3)};
fn vlInkProx(p: vec3<f32>, lp: vec4<f32>) -> f32 {
  let x = distance(p, lp.xyz) / max(lp.w, 1e-3);
  return 1.0 - smoothstep(0.25, 0.8, x);
}
fn vlShadowSlot(slot: f32, p: vec3<f32>, n: vec3<f32>, lp: vec3<f32>, d: vec4<f32>) -> f32 {
  if (slot < -0.5) {
    return 1.0;
  }
  let L = normalize(p - lp);
  let fade = smoothstep(d.w, d.w + 0.12, dot(L, d.xyz));
  if (fade <= 0.0) {
    return 1.0;
  }
  let ndl = clamp(dot(n, -L), 0.0, 1.0);
  let s = calculateShadow(slot, 1.0, p, n, ndl);
  return mix(1.0, s, fade);
}
fn vlPickS(k1: f32, s0: f32, s1: f32, s2: f32, s3: f32) -> f32 {
  if (k1 < 0.5) {
    return 1.0;
  }
  return select(select(select(s3, s2, k1 < 3.5), s1, k1 < 2.5), s0, k1 < 1.5);
}
`;

const HEADER_WGSL = /* wgsl */ `
fn vlPoint(p: vec3<f32>, n: vec3<f32>, lp: vec4<f32>, lc: vec4<f32>) -> vec3<f32> {
  let d = lp.xyz - p;
  let r = max(lp.w, 1e-3);
  let d2 = dot(d, d);
  if (d2 >= r * r) {
    return vec3<f32>(0.0);
  }
  let dist = max(sqrt(d2), 1e-4);
  let x = dist / r;
  let win = (1.0 - x * x) * (1.0 - x * x);
  let att = win / (1.0 + 6.0 * x * x);
  let wrap = clamp(dot(n, d / dist) * 0.62 + 0.38, 0.0, 1.0);
  return lc.rgb * att * wrap * wrap;
}
` + (DSHADOW ? SHADOW_HEADER : '');

const inkApply = DSHADOW ? '    vlCol = vlCol * vlInk;\n' : '';
let sharedLightBit: ShaderBit | null = null;

/**
 * Shared vestibule/nave/vault analytic light bit: loops over active light count `vlMeta.x` at runtime
 * so rooms with fewer lights only iterate their active lights while compiling ONE compact WGSL shader.
 */
export function makeVestibuleLightBit(_count: number = LIGHTS): ShaderBit {
  if (sharedLightBit) return sharedLightBit;

  const lightBindings: Record<string, string> = {};
  for (let i = 0; i < LIGHTS; i++) {
    lightBindings[`vlP${i}`] = 'vec4<f32>';
    lightBindings[`vlC${i}`] = 'vec4<f32>';
  }
  if (DSHADOW) {
    for (let k = 0; k < 4; k++) {
      lightBindings[`vlSh${k}`] = 'vec4<f32>';
      lightBindings[`vlShP${k}`] = 'vec4<f32>';
    }
    lightBindings.vlShI = 'vec4<f32>';
  }

  const slotComps: ('x' | 'y' | 'z' | 'w')[] = ['x', 'y', 'z', 'w'];
  const shadowInit = DSHADOW
    ? `    var vlInk = 1.0;
    var vlS0 = 1.0;
    var vlS1 = 1.0;
    var vlS2 = 1.0;
    var vlS3 = 1.0;
` +
      [0, 1, 2, 3]
        .map(
          (k) => `    if (material.vlShI.${slotComps[k]} > -0.5) {
      let shD${k} = material.vlShP${k}.xyz - vlPos;
      if (dot(shD${k}, shD${k}) < material.vlShP${k}.w * material.vlShP${k}.w) {
        vlS${k} = vlShadowSlot(material.vlShI.${slotComps[k]}, vlPos, vlN, material.vlShP${k}.xyz, material.vlSh${k});
        vlInk = min(vlInk, mix(1.0, vlS${k}, VL_INK * vlInkProx(vlPos, material.vlShP${k})));
      }
    }`,
        )
        .join('\n') +
      '\n'
    : '';
  const pNames: string[] = [];
  const cNames: string[] = [];
  for (let i = 0; i < LIGHTS; i++) {
    pNames.push(`material.vlP${i}`);
    cNames.push(`material.vlC${i}`);
  }
  const vlStep = DSHADOW
    ? `vlL += vlPoint(vlPos, vlN, vlPs[li], vlCs[li]) * vlPickS(vlCs[li].w, vlS0, vlS1, vlS2, vlS3);`
    : `vlL += vlPoint(vlPos, vlN, vlPs[li], vlCs[li]);`;
  const lightLoop =
    shadowInit +
    `    let vlCount = select(min(i32(material.vlMeta.x + 0.5), ${LIGHTS}), ${LIGHTS}, material.vlMeta.x <= 0.0);\n` +
    `    var vlPs = array<vec4<f32>, ${LIGHTS}>(${pNames.join(', ')});\n` +
    `    var vlCs = array<vec4<f32>, ${LIGHTS}>(${cNames.join(', ')});\n` +
    `    for (var li = 0; li < vlCount; li++) {\n` +
    `      ${vlStep}\n` +
    `    }\n`;

  sharedLightBit = {
    name: 'sunlitVestibuleLight',
    bindings: { material: { ...lightBindings, vlParams: 'vec4<f32>', vlMeta: 'vec4<f32>' } },
    gpu: {
      header: HEADER_WGSL,
      fragment: {
        lobePostLighting: /* wgsl */ `
  {
    let vlPos = input.vPosition;
    let vlN = normalize(normal);
    var vlL = vec3<f32>(0.0);
${lightLoop}
    let vlUp = clamp(vlN.y * 0.5 + 0.5, 0.0, 1.0);
    // wave 5 (lighting 2's gate note): the M2 probe grid, as celToonBit reads it (this bit replaces its finalColor):
    // rgb = baked bounce for this normal, w = fill scale (openness). zGi.x = 0 (probes off) -> (0, 0, 0, 1) = as before.
    let vlGi = giProbeToon(vlPos, vlN, material.zGi);
    let vlFill = mix(material.zGround.rgb, material.shadowTint.rgb, vlUp) * material.shadowTint.w * material.vlParams.z * vlGi.w;
    let vlLuma = dot(albedo, vec3<f32>(0.2126, 0.7152, 0.0722));
    let vlShadowAlb = max(mix(vec3<f32>(vlLuma), albedo, 1.0 + material.zParams.z), vec3<f32>(0.0));
    // shadowed faces lean toward cool indigo to balance the warm hall fill
    var vlCol = vlShadowAlb * vlFill * vec3<f32>(0.74, 0.8, 1.06);
    vlCol += vlShadowAlb * vlGi.rgb;
    let vlLMax = max(vlL.r, max(vlL.g, vlL.b));
    // under a lamp the albedo half-desaturates, so warm light reads warm on cool stone (not muddy violet)
    let vlLitAlb = mix(albedo, vec3<f32>(vlLuma * 1.7), 0.5);
    vlCol += vlLitAlb * vlL / (1.0 + vlLMax * 0.35);
    // cool magic rim on silhouettes, tinted by the local light
    let vlNdV = max(dot(vlN, viewDir), 0.0);
    let vlRim = smoothstep(0.6, 0.7, 1.0 - vlNdV);
    vlCol += mix(albedo, vec3<f32>(1.0), 0.4) * (vlFill * 1.5 + vlL * 0.3 + vec3<f32>(0.0, 0.02, 0.04)) * vlRim * material.vlParams.w;
${inkApply}    // soft cap (celToonBit numbers): lit surfaces never bloom
    let vlPeak = max(vlCol.r, max(vlCol.g, vlCol.b));
    let vlX = max(vlPeak - 0.92, 0.0) / 0.2;
    let vlMapped = select(vlPeak, 0.92 + 0.2 * vlX / (1.0 + vlX), vlPeak > 0.92);
    vlCol = vlCol * (vlMapped / max(vlPeak, 0.00001));
    var vlOut = vlCol * material.vlParams.x + albedo * material.vlParams.y + material.zEmissive.rgb * material.zEmissive.w;
    // travelling rune pulse (same as celToonBit, which this bit overrides)
    if (material.runePulse.w > 0.5) {
      let vlRd = distance(vlPos, material.runeOrigin.xyz);
      // wave 6 (look-dev's pick 9 in celToonBit, mirrored here because this bit replaces its finalColor): the arrival
      // pulse is a gold crest with an amethyst afterglow behind it and a thin aqua leading edge; the finale disc
      // (runeOrigin.w = 1) stays gold
      let vlX = (vlRd - material.runePulse.x) / max(material.runePulse.y * 0.55, 0.2);
      let vlRing = exp(-vlX * vlX);
      let vlBehind = material.runePulse.x - vlRd;
      let vlTail = select(0.0, exp(-vlBehind / 3.0), vlBehind > 0.0) * (1.0 - vlRing);
      let vlLeadX = (vlX - 1.3) * 3.2;
      let vlLead = exp(-vlLeadX * vlLeadX);
      let vlGoldC = vec3<f32>(2.0, 1.35, 0.3);
      let vlAmeC = vec3<f32>(0.47, 0.145, 1.0) * 1.3;
      let vlAquaC = vec3<f32>(0.04, 0.81, 0.53) * 0.9;
      let vlArrive = vlGoldC * vlRing + vlAmeC * vlTail + vlAquaC * vlLead;
      let vlPulseCol = mix(vlArrive, vlGoldC * vlRing, clamp(material.runeOrigin.w, 0.0, 1.0));
      let vlFloorK = mix(0.3, 1.0, smoothstep(0.5, 0.9, vlN.y));
      let vlRuneK = 0.55 + 0.45 * clamp(vlLuma * 8.0, 0.0, 1.0);
      // 0.55: the hall's stone is light, so the full celToonBit pulse went near-white on the piers
      let vlFull = vlPulseCol * material.runePulse.z * vlFloorK * vlRuneK * 0.55;
      // wave 3 M2 (trailer 17.6-17.7 s): only the rune/glow material (vlParams.y > 0) takes the full pulse. Stone gets a
      // soft colour tint on the floor as the ring passes, no additive wash: the near pillars and floor stayed pale
      // cyan-white. The runes keep glowing; the stone only answers them. The gold finale disc (runeOrigin.w = 1, the
      // approved wave-2 chest burst) keeps the old additive path on every material.
      let vlRuneMat = max(smoothstep(0.05, 0.5, material.vlParams.y), step(0.5, material.runeOrigin.w));
      // stone: gold under the crest, a faint amethyst in the afterglow (floors only, capped as before). The target hue
      // sits ABOVE the stone's own luma (x1.4 gold, x1.1 amethyst): a warm multiply on blue stone lowered its luma and
      // the ring vanished; the wave-3 cyan tint (0.55, 1.05, 1.4) raised it.
      let vlTailK = vlTail * 0.35 * (1.0 - clamp(material.runeOrigin.w, 0.0, 1.0));
      let vlTintK = clamp((vlRing + vlTailK) * material.runePulse.z * smoothstep(0.6, 0.9, vlN.y) * 0.6, 0.0, 0.6);
      let vlL = dot(vlOut, vec3<f32>(0.2126, 0.7152, 0.0722));
      // luma of (1, 0.7, 0.32) = 0.736, of (0.62, 0.42, 1) = 0.504
      let vlCrestC = vec3<f32>(1.0, 0.7, 0.32) * (vlL * 1.9 + 0.01);
      let vlTailC = vec3<f32>(0.62, 0.42, 1.0) * (vlL * 2.2 + 0.005);
      let vlTintTo = (vlCrestC * vlRing + vlTailC * vlTailK) / max(vlRing + vlTailK, 1e-3);
      let vlStone = mix(vlOut, vlTintTo + vlPulseCol * 0.03, vlTintK);
      vlOut = mix(vlStone, vlOut + vlFull, vlRuneMat);
    }
    finalColor = min(vlOut, vec3<f32>(5.0));
  }
`,
      },
    },
  };
  return sharedLightBit;
}

export const vestibuleLightBit: ShaderBit = makeVestibuleLightBit(LIGHTS);

export interface VestLight {
  /** Local position (relative to the vestibule origin). */
  x: number;
  y: number;
  z: number;
  range: number;
  /** Display sRGB colour. */
  color: number;
  intensity: number;
}

export interface VestLightParams {
  /** Weight of the lit result (0 = pure glow). */
  lit: number;
  /** albedo x glow added on top (inlays, lantern glass). >= ~2.4 at full albedo blooms. */
  glow: number;
  /** Multiplier on the dungeon fill (shadow side). */
  fill: number;
  /** Rim strength. */
  rim: number;
}

/** A vestibule material: factory toon (dungeon zone, vertex colours, no fog) + the local light bit. */
export function makeVestibuleToon(
  family: ToonFamily,
  params: VestLightParams,
  opts: {
    outline?: boolean;
    extraBits?: ShaderBit[];
    collect?: ToonMaterial[];
    label: string;
    doubleSided?: boolean;
    /** Default true (kit meshes carry albedo in vertex colours); false for plain geometry with `color`. */
    vertexColors?: boolean;
    /** Base colour (display sRGB). Default white, so vertex colours are the albedo. */
    color?: number;
    texture?: Texture;
    uvScale?: number;
    /** Bits that run after the light bit (they see its finalColor). */
    postBits?: ShaderBit[];
    /** Number of analytic light slots to evaluate (default LIGHTS). */
    lightCount?: number;
  },
): ToonMaterial {
  const m = makeToon(family, {
    zone: 'dungeon',
    vertexColors: opts.vertexColors ?? true,
    // ember/crystal keep their family colour with vertex colours (orange x cyan = green): the vertex colour IS the albedo
    color: opts.color ?? 0xffffff,
    texture: opts.texture,
    uvScale: opts.uvScale,
    fog: false,
    outline: opts.outline,
    doubleSided: opts.doubleSided,
    extraBits: opts.extraBits,
    postBits: [makeVestibuleLightBit(opts.lightCount ?? LIGHTS), ...(opts.postBits ?? [])],
    // the ember/crystal families carry a default glow; the light bit adds its own
    emissive: { color: 0xffffff, strength: 0 },
    collect: opts.collect,
    label: opts.label,
  });
  m.data.vlParams = [params.lit, params.glow, params.fill, params.rim];
  m.data.vlMeta = [Math.max(1, Math.min(LIGHTS, Math.floor(opts.lightCount ?? LIGHTS))), 0, 0, 0];
  if (DSHADOW) {
    // dlight-13: no shadow slot until a shadow rig writes one (vlC.w = 0 on every light: no lookups)
    m.data.vlShI = [-1, -1, -1, -1];
    for (let k = 0; k < 4; k++) {
      m.data[`vlSh${k}`] = [0, -1, 0, 2];
      m.data[`vlShP${k}`] = [0, -1000, 0, 0];
    }
  }
  return m;
}

/**
 * Light rig shared by every vestibule material. `flicker(time)` may scale each light per frame (look clock).
 */
export class VestibuleLightRig {
  private readonly materials: ToonMaterial[] = [];
  private readonly base: [number, number, number][] = [];
  private readonly pBufs: Float32Array[] = [];
  private readonly cBufs: Float32Array[] = [];
  private readonly shPBufs: Float32Array[] = [0, 1, 2, 3].map(() => new Float32Array([0, -1000, 0, 0]));

  constructor(
    private readonly lights: VestLight[],
    private readonly origin: { x: number; y: number; z: number },
    private readonly flicker?: (i: number, time: number) => number,
    private readonly zoneMode: 'vestibule' | 'nave' = 'nave',
  ) {
    if (lights.length > LIGHTS) throw new Error(`vestibule light rig: at most ${LIGHTS} lights`);
    for (const l of lights) {
      const c = lin(l.color);
      this.base.push([c[0] * l.intensity, c[1] * l.intensity, c[2] * l.intensity]);
      this.pBufs.push(new Float32Array(4));
      this.cBufs.push(new Float32Array(4));
    }
    if (flicker) {
      registerLookTicker((time, dt) => {
        if (!this.isActive() && dt !== 0) return;
        this.write(time);
      });
    }
  }

  private isActive(): boolean {
    if (CAMERA_BUS.zone === 'dungeon') return true;
    if (this.zoneMode === 'vestibule') {
      const p = (globalThis as { __sunlitPortal?: { feeds?: () => { entry: boolean } } }).__sunlitPortal;
      return p?.feeds?.().entry ?? true;
    }
    return false;
  }

  /** Change one light's colour (display sRGB) and, optionally, intensity, local height y and range; written to every
   * material at once. */
  setLight(i: number, color: number, intensity?: number, y?: number, range?: number): void {
    const l = this.lights[i];
    if (!l) return;
    l.color = color;
    if (intensity !== undefined) l.intensity = intensity;
    if (y !== undefined) l.y = y;
    if (range !== undefined) l.range = range;
    const c = lin(l.color);
    this.base[i] = [c[0] * l.intensity, c[1] * l.intensity, c[2] * l.intensity];
    this.write(this.time);
  }

  private time = 0;
  /** dlight-13: per light, shadow descriptor k + 1 (0 = none), written to vlC.w (only read with dlight13 shadows on) */
  private readonly shadowOf: number[] = [];

  /** dlight-13: rig light i takes shadow spot k (0..3), or -1 = none. */
  setShadowLight(i: number, k: number): void {
    this.shadowOf[i] = k >= 0 ? k + 1 : 0;
    this.write(this.time);
  }

  /** dlight-13: every material on this rig (the shadow rig writes its uniforms). */
  forEachMaterial(cb: (m: ToonMaterial) => void): void {
    for (const m of this.materials) cb(m);
  }

  add(...mats: ToonMaterial[]): void {
    for (const m of mats) {
      this.materials.push(m);
      m.data.vlMeta = [Math.min(this.lights.length, LIGHTS), 0, 0, 0];
      for (let i = this.lights.length; i < LIGHTS; i++) {
        const p = m.data[`vlP${i}`] as Float32Array | undefined;
        const c = m.data[`vlC${i}`] as Float32Array | undefined;
        if (p) { p[0] = 0; p[1] = -1000; p[2] = 0; p[3] = 0.001; }
        if (c) { c[0] = 0; c[1] = 0; c[2] = 0; c[3] = 0; }
      }
      this.computeLights(this.time);
      this.writeOne(m);
    }
  }

  private computeLights(time: number): void {
    for (let k = 0; k < 4; k++) this.shPBufs[k].set([0, -1000, 0, 0]);
    const n = this.lights.length;
    for (let i = 0; i < n; i++) {
      const l = this.lights[i];
      const k = this.flicker ? this.flicker(i, time) : 1;
      const b = this.base[i];
      const pb = this.pBufs[i];
      pb[0] = this.origin.x + l.x;
      pb[1] = this.origin.y + l.y;
      pb[2] = this.origin.z + l.z;
      pb[3] = l.range;
      const cb = this.cBufs[i];
      cb[0] = b[0] * k;
      cb[1] = b[1] * k;
      cb[2] = b[2] * k;
      const sh = this.shadowOf[i] ?? 0;
      cb[3] = sh;
      if (sh > 0 && sh <= 4) this.shPBufs[sh - 1].set(pb);
    }
  }

  private write(time: number): void {
    this.time = time;
    this.computeLights(time);
    for (const m of this.materials) this.writeOne(m);
  }

  private writeOne(m: ToonMaterial): void {
    const n = this.lights.length;
    for (let i = 0; i < n; i++) {
      const p = m.data[`vlP${i}`] as Float32Array | undefined;
      const c = m.data[`vlC${i}`] as Float32Array | undefined;
      if (p) p.set(this.pBufs[i]);
      if (c) c.set(this.cBufs[i]);
    }
    if (DSHADOW) {
      for (let k = 0; k < 4; k++) {
        const sp = m.data[`vlShP${k}`] as Float32Array | undefined;
        if (sp) sp.set(this.shPBufs[k]);
      }
    }
    m.update();
  }
}
