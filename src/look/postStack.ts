import { BloomEffect, OutlinePass } from '@pixi/3d/extras';
import { InkOutlinePass } from './inkOutlinePass';
import { KeyedBloomEffect } from './keyedBloom';
import { InkFilterEffect } from '../shaders/inkFilterEffect';
import { POST } from './palette';
import { PERF14 } from './perf14Flag';

/**
 * Global post-processing stack (owner: look-dev). main.ts calls this once.
 * Values live in look/palette.ts (POST) and are documented in docs/art-bible.md.
 *
 * Order in view.passes: [portalPass, outlinePass, bloomEffect, inkFilter].
 * - Bloom runs on linear HDR light. Threshold 2.0 -> soft knee starts at 1.0: lit surfaces
 *   (soft-capped at ~1.05 by celToonBit) never bloom; emissive strength >= 2.4 does.
 * - InkFilterEffect is the ONLY tone curve (view toneMapping is 'custom'); it must stay last and
 *   enabled, or the frame would show raw linear light.
 */
export function createPostStack(): { outlinePass: OutlinePass; bloomEffect: BloomEffect; inkFilter: InkFilterEffect } {
  // Screen-space ink hull, linear ink colour (wave 2 M3; see inkOutlinePass.ts). Same pass name and type.
  const outlinePass: OutlinePass = new InkOutlinePass();
  // KeyedBloomEffect = the stock bloom, but no glow on ink-picture line-key pixels (src/look/inkLineKey.ts)
  const keyedBloom = new KeyedBloomEffect({
    threshold: POST.bloomThreshold,
    intensity: POST.bloomIntensity,
    radius: POST.bloomRadius,
    levels: 5,
    resolution: 0.5,
  });
  const inkFilter = new InkFilterEffect({ preset: 1 });
  if (PERF14.uberPost) {
    keyedBloom.setFusedWithInk(true, () => inkFilter.enabled);
    inkFilter.setFusedBloom(keyedBloom);
  }
  const bloomEffect: BloomEffect = keyedBloom;
  return { outlinePass, bloomEffect, inkFilter };
}
