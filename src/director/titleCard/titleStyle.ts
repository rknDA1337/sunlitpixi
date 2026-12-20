/**
 * Active title card style and layout options for the trailer end card.
 *
 * 'bubble' (default): the shader speech bubble (docs/creative/title-bubble.md).
 * 'sticker': the gilded die-cut sticker (docs/creative/title-card.md), kept reachable.
 */
export type TitleStyle = 'bubble' | 'sticker';
export const TITLE_STYLE: TitleStyle = 'bubble';

/** Bubble options (docs/creative/title-bubble.md section 5). */
/** 'caps' = "SUNLIT INK" (default); 'mixed' = "Sunlit Ink". */
export const BUBBLE_CASE: 'caps' | 'mixed' = 'caps';
/** The speech tail, aimed at the relic ("the relic speaks"). */
export const BUBBLE_TAIL = true;
/** Oval tightness: superellipse exponent. 2.6 = tighter margins (default); 2.2 = rounder. */
export const BUBBLE_N = 2.6;
