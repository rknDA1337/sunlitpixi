import { FINALE, PALETTE, lin, type Vec4 } from '../palette';

/**
 * Wave-6 magic palette (owner: magic-6). Palette spec is in `docs/wave6-magic-brief.md` section 2; the entries live
 * in `src/look/palette.ts` (look-dev, roles in the art bible section 2). Jade and aqua are ACCENT ONLY. Keep computed
 * colours out of the ink crown key (red/green ~0 with blue/green ~0.5; docs/TEAM.md section 8).
 */
export const MAGIC_HEX = {
  /** LEAD dungeon magic hue. */
  amethyst: PALETTE.magicAmethyst,
  /** Shadow facets, abyss depth. */
  amethystDeep: PALETTE.magicAmethystDeep,
  /** Nave gem tips (passes the end-card warm key: keep it off screen there above HDR luma ~0.45). */
  tourmaline: PALETTE.magicTourmaline,
  /** ACCENT ONLY (small areas): geode hearts, the deepest abyss layer. */
  jade: PALETTE.magicJade,
  /** ACCENT ONLY: a thin dungeon-side portal edge band. */
  aqua: PALETTE.magicAqua,
  /** Lancet light beams (cool white). */
  moonBeam: PALETTE.moonBeam,
  /** Sanctum apse back. */
  sanctumLapis: PALETTE.sanctumLapis,
  // reused entries (already in the palette)
  gold: PALETTE.gold,
  goldDeep: PALETTE.goldDeep,
  emberGold: PALETTE.emberGold,
  /** Meadow sunstone shadow body (geode meadow set). */
  emberOrange: PALETTE.emberOrange,
  ruby: PALETTE.ruby,
  /** FINALE.cream (moon-opal rims). */
  cream: FINALE.cream,
  /** Meadow sunstone shards: the ramp root (rust; architecture's meadow_crystals.py --geode COLOR_0) = deep body. */
  sunstoneRoot: 0x9a3e14,
  /** Abyss body, brief 5A: #101530 (deep) .. #1E2758 (upper wall). */
  abyssDeep: 0x101530,
  abyssStone: 0x1e2758,
} as const;

export type MagicHexName = keyof typeof MAGIC_HEX;

/** Linear RGB (w = 1) of a magic palette entry. */
export function magicLin(name: MagicHexName): Vec4 {
  return lin(MAGIC_HEX[name]);
}
