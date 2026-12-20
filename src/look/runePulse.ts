import type { ShaderBit } from '@pixi/3d';

/**
 * Travelling rune pulse colour (owner: look-dev; wave 6 item 9, shared for magic-6's 1A geode, condition C2). ONE copy
 * of the ring that celToonBit adds on the floor runes, so a bit that overwrites finalColor (the geode shards) can
 * redraw it without a third copy.
 *
 * `ztRunePulseCol(pos, pulse, origin)` -> linear HDR colour of the ring at world position `pos`, ALREADY x pulse.z, with
 * NO surface weight (celToonBit multiplies it by its floor / rune weights, the caller by its own weight). It returns 0
 * when the pulse is off (pulse.w <= 0.5).
 *  pulse  = material.runePulse  (radius m, width m, intensity, enabled)
 *  origin = material.runeOrigin (x, y, z, mode): mode 0 = arrival wave (gold crest, amethyst afterglow behind it, thin
 *           aqua lead line just ahead of it); mode 1 = chest finale disc (gold crest only).
 * `ztRunePulseColAt(dist, pulse, mode)`: the same colour for a distance (m) from the origin (for a virtual hit point).
 * Gold (2.0, 1.35, 0.3) blooms; amethyst (magicAmethyst x 1.3) stays under the bloom threshold; aqua (magicAqua x 0.9) is
 * an accent only. No pow: the ring is squared by hand.
 *
 * Use: list `runePulseBit` in your bit's `requires` (the compiler adds it once per shader; celToonBit requires it
 * too). Do NOT paste the WGSL into a bit's `gpu.header`: on a toon material celToonBit already brings the function in,
 * and a second copy is a duplicate definition (the shader fails). So the string is not exported. A material in
 * DungeonWorld's naveMaterials (pulseMaterials) gets runePulse / runeOrigin written each frame.
 * Copies that still have their own ring: src/world/dungeon/vestibule/vestibuleLight.ts (needs the crest and tail
 * weights for its stone tint) and mgPulse in src/look/magic/core.ts (shape only).
 */
const RUNE_PULSE_WGSL = /* wgsl */ `
// Travelling rune pulse (src/look/runePulse.ts): ring colour x intensity, no surface weight. mode 0 arrival, 1 finale.
fn ztRunePulseColAt(dist: f32, pulse: vec4<f32>, mode: f32) -> vec3<f32> {
  let x = (dist - pulse.x) / max(pulse.y * 0.55, 0.2);
  let ring = exp(-x * x);
  let behind = pulse.x - dist;
  let tail = select(0.0, exp(-behind / 3.0), behind > 0.0) * (1.0 - ring);
  let leadX = (x - 1.3) * 3.2;
  let lead = exp(-leadX * leadX);
  let gold = vec3<f32>(2.0, 1.35, 0.3);
  let amethyst = vec3<f32>(0.47, 0.145, 1.0) * 1.3;
  let aqua = vec3<f32>(0.04, 0.81, 0.53) * 0.9;
  let arrive = gold * ring + amethyst * tail + aqua * lead;
  return mix(arrive, gold * ring, clamp(mode, 0.0, 1.0)) * pulse.z;
}
fn ztRunePulseCol(pos: vec3<f32>, pulse: vec4<f32>, origin: vec4<f32>) -> vec3<f32> {
  if (pulse.w <= 0.5) { return vec3<f32>(0.0); }
  return ztRunePulseColAt(distance(pos, origin.xyz), pulse, origin.w);
}
`;

/** Header-only bit (no material fields): list it in `requires`. Unique name (shaders cache by name). */
export const runePulseBit: ShaderBit = {
  name: 'sunlitRunePulse',
  gpu: { header: RUNE_PULSE_WGSL },
};
