import { Container3D, DirectionalLight } from '@pixi/3d';

/** First DirectionalLight under the root that has shadow options (the meadow sun). */
export function findSun(root: Container3D): DirectionalLight | null {
  let sun: DirectionalLight | null = null;
  const walk = (n: Container3D): void => {
    if (sun) return;
    if (n instanceof DirectionalLight && (n.castShadow || (n as unknown as { shadow?: unknown }).shadow)) {
      sun = n;
      return;
    }
    for (const c of n.children) walk(c as Container3D);
  };
  walk(root);
  return sun;
}

/** The sun's slot in the view's shadow data, or -1 (hidden, not casting, or no slot claimed this frame). */
export function sunShadowSlot(sun: DirectionalLight | null): number {
  if (!sun || !sun.visible || !sun.castShadow) return -1;
  return (sun as unknown as { _shadowDataIndex: number })._shadowDataIndex ?? -1;
}
