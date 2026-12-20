/**
 * Deterministic look clock (owner: look-dev).
 *
 * DemoEngine calls `tickLook(dt)` after the scene's per-frame update (also inside `advance()`), so
 * everything that animates the look (sky drift, cloud-shadow offsets on factory materials) moves
 * with simulated time and repeats exactly in frozen captures. Never use `global.uTime` for this:
 * it is `performance.now()`.
 */
export type LookTicker = (time: number, dt: number) => void;

const tickers = new Set<LookTicker>();
let lookTime = 0;

export function registerLookTicker(fn: LookTicker): () => void {
  tickers.add(fn);
  fn(lookTime, 0);
  return () => tickers.delete(fn);
}

export function tickLook(dt: number): void {
  lookTime += dt;
  for (const fn of tickers) fn(lookTime, dt);
}

export function getLookTime(): number {
  return lookTime;
}

/**
 * Jump the look clock to `t` (captures: the page runs in real time for a variable while before the harness
 * freezes it, so reset to a fixed time before each view). Calls every ticker with (t, 0).
 */
export function setLookTime(t: number): void {
  lookTime = t;
  for (const fn of tickers) fn(lookTime, 0);
}
