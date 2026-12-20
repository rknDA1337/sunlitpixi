import shantellUrl from './fonts/ShantellSans-B-800.woff2?url';

/**
 * The ONE font setting for the trailer title card (title and subtitle). Change the setting here only.
 *
 * Shantell Sans (SIL OFL 1.1; license in ./fonts/OFL.txt), configured at wght 800, INFM 100, BNCE 50,
 * 107 px (= the ink height of Comic Sans MS Bold 104).
 * The bundled file is a static instance of the variable font pinned to that setting and subset to Latin-1 as WOFF2
 * (57 KB instead of 1.28 MB). To use a new wght/INFM/BNCE setting, update `instance` here and in
 * shots/title-card/_tools/build_title_font.py and regenerate the WOFF2 file.
 * "Shantell Sans Informal" is OUR @font-face family name. Bounce is contextual (GSUB `rlig` cycles .alt1-3 forms
 * along one shaped run), so the subtitle (one Text) gets real Bounce, but the title's one-Text-per-letter layers
 * get none: `bounceEm` fakes it on them.
 */
export const TITLE_FONT = {
  face: 'Shantell Sans Informal',
  src: shantellUrl,
  /** What the static file is pinned to (documentation: the file cannot change it). */
  instance: 'wght 800, INFM 100, BNCE 50, SPAC 0',
  weight: '800',
  size: 107,
  /**
   * Word-shaped Bounce 50 offsets for "Sunlit Ink" (em x size, + = down; the space keeps its slot), measured with
   * HarfBuzz at wght 800 / INFM 100 / BNCE 50 and centred on their mean (docs/creative/title-card.md section 2).
   * Other text: letter k gets [0, 0.035, 0.09][k % 3] em minus the mean. All zeros = Bounce 0.
   */
  bounceEm: [-0.048, -0.021, 0.044, -0.048, 0.002, 0.057, 0, -0.048, 0.019, 0.042],
  /** The same for the bubble's caps "SUNLIT INK" (docs/creative/title-bubble.md section 3). */
  bounceEmCaps: [-0.045, -0.01, 0.037, -0.045, 0.002, 0.048, 0, -0.045, 0.025, 0.032],
  /** Rest-bob scale while Bounce is on (the two vertical patterns must not add up). 1 for Bounce 0. */
  bobScale: 0.5,
  /** Used alone if the bundled face fails to load. No `cursive` (spec section 2). */
  fallback: '"Comic Sans MS", "Comic Sans", "Chalkboard SE", sans-serif',
} as const;

/**
 * Family stack with the bundled face first. Use it only AFTER the face has loaded: Pixi caches text measurements
 * per font string (CanvasTextMetrics), so a string measured with the fallback glyphs would keep the wrong advances.
 */
export const TITLE_FAMILY_LOADED = `"${TITLE_FONT.face}", ${TITLE_FONT.fallback}`;

const STYLE_ID = 'title-card-font';
const LOAD_TIMEOUT_MS = 5000;

function injectFontFace(): void {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent =
    `@font-face { font-family: "${TITLE_FONT.face}"; src: url("${TITLE_FONT.src}") format("woff2"); ` +
    `font-weight: ${TITLE_FONT.weight}; font-style: normal; font-display: block; }`;
  document.head.appendChild(style);
}

function faceLoaded(): boolean {
  for (const f of document.fonts) {
    if (f.family.replace(/["']/g, '') === TITLE_FONT.face && f.status === 'loaded') return true;
  }
  return false;
}

/**
 * Starts loading at module import (early in boot). Resolves true once the bundled face is loaded; false if it failed
 * or took longer than LOAD_TIMEOUT_MS (the card then lays out with the fallback stack).
 */
export const titleFontReady: Promise<boolean> = (async () => {
  injectFontFace();
  try {
    await Promise.race([
      document.fonts.load(`${TITLE_FONT.weight} ${TITLE_FONT.size}px "${TITLE_FONT.face}"`),
      new Promise((resolve) => setTimeout(resolve, LOAD_TIMEOUT_MS)),
    ]);
  } catch {
    // a failed load falls through to the status check
  }
  return faceLoaded();
})();
