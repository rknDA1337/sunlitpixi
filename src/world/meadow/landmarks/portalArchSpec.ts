/**
 * Rune portal archway: the opening contract shared by the Blender model (tools/blender/landmarks/portal_arch.py),
 * the portal energy shader (src/shaders/portalRimBit.ts) and the arch stone glow.
 *
 * Coordinates are metres relative to the portal anchor (ground centre of the frozen 3.4 x 4.4 quad, which sits at
 * anchor z + 0.05). The opening is a rectangle with a semicircular head; the frozen quad's edges and top corners are
 * buried in solid masonry outside it.
 */
export const PORTAL_ARCH = {
  /** Half-width of the opening at the visible stone faces (jamb stones stand 2 cm proud of the core at 1.60). */
  halfWidth: 1.58,
  /** Springline height (where the semicircle starts). */
  spring: 2.7,
  /** Intrados radius at the visible stone faces (crown = spring + radius = 4.28). */
  radius: 1.58,
  /** The quad plane, relative to the anchor. */
  quadZ: 0.05,
  /** Wave 6 (2A): real depth in front of the cartouche window plane (3 cm pocket + 1.5 cm proud frame), metres. */
  cartoucheLip: 0.045,
  /** GLB key and mesh names (wave 6, 2A: the cyan rune inlays became bronze cartouche frames + windows). */
  model: 'landmarks/portal_arch',
  meshes: { stone: 'arch_stone', frames: 'arch_frames', windows: 'arch_windows', vines: 'arch_vines' },
} as const;

/** Packed for shader uniforms: (halfWidth, spring, radius, total outline length). */
export function portalArchShape(): [number, number, number, number] {
  const { halfWidth, spring, radius } = PORTAL_ARCH;
  return [halfWidth, spring, radius, 2 * spring + Math.PI * radius];
}
