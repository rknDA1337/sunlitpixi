import { PERF14 } from '../look/perf14Flag';

export type AaMode = 'taa' | 'msaa';

const q: URLSearchParams | null = typeof location === 'undefined' ? null : new URLSearchParams(location.search);
const aaParam = q?.get('aa');
const mode: AaMode =
  aaParam === 'msaa' ? 'msaa' : aaParam === 'taa' ? 'taa' : PERF14.on ? 'taa' : 'msaa';

const scaleRaw = q?.get('renderScale');
const scaleParsed = scaleRaw !== null && scaleRaw !== undefined && scaleRaw !== '' ? Number(scaleRaw) : 1.0;
const renderScale = Number.isFinite(scaleParsed) ? Math.min(1.0, Math.max(0.5, scaleParsed)) : 1.0;

/** Anti-aliasing & dynamic resolution scaling switches (`?aa=taa|msaa`, `?renderScale=0.5..1.0`). */
export const AA: { readonly mode: AaMode; renderScale: number } = {
  mode,
  renderScale,
};

/** Updates active render scale at runtime (used by opt-in DRS controller). */
export function setRenderScale(scale: number): void {
  AA.renderScale = Number.isFinite(scale) ? Math.min(1.0, Math.max(0.5, scale)) : 1.0;
}
