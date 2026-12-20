/**
 * dlight-13: runtime A/B switches (no imports, so look/post and world modules can both use it without a cycle).
 * Console / tools: `__dlight13.flames(false)`, `.shadows(false)`, `.haze(false)`, `.all(on)`, `.state`.
 * Each switch applies AT ONCE (no look tick needed), so `__sunlit.render()` loops can time on vs off.
 */
export type DlightPart = 'flames' | 'shadows' | 'haze';

export const DLIGHT_RT: Record<DlightPart, boolean> = { flames: true, shadows: true, haze: true };

const hooks: Record<DlightPart, ((on: boolean) => void)[]> = { flames: [], shadows: [], haze: [] };

export function onDlightToggle(part: DlightPart, fn: (on: boolean) => void): void {
  hooks[part].push(fn);
  installDlightDebug();
}

export function setDlightPart(part: DlightPart, on: boolean): void {
  DLIGHT_RT[part] = on;
  for (const fn of hooks[part]) fn(on);
}

let installed = false;
function installDlightDebug(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  (window as unknown as { __dlight13: unknown }).__dlight13 = {
    state: DLIGHT_RT,
    flames: (on: boolean) => setDlightPart('flames', on),
    shadows: (on: boolean) => setDlightPart('shadows', on),
    haze: (on: boolean) => setDlightPart('haze', on),
    all: (on: boolean) => {
      setDlightPart('flames', on);
      setDlightPart('shadows', on);
      setDlightPart('haze', on);
    },
  };
}
