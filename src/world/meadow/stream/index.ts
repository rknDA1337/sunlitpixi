import { Container3D } from '@pixi/3d';
import { registerLookTicker } from '../../../look/lookClock';
import { SLICE } from '../../../look/pbr/sliceFlag';
import { springWaterY } from '../foliage/springBasin';
import { buildCourse, groundY } from './course';
import { buildBanks } from './banks';
import { buildDragonflies } from './dragonflies';
import { buildFall } from './fall';
import { buildFall10 } from './fall10';
import { buildMist10 } from './mist10';
import { buildFord } from './ford';
import { buildMist } from './mist';
import { buildReeds } from './reeds';
import { buildRibbon } from './ribbon';
import { createRipples } from './ripples';
import { buildRiverbed, computeStreamProfile } from './riverbed';
import { WATER10_FALL, WATER10_MIST } from './water10Flag';

/**
 * Stream + waterfall (wave 5, area `stream`; docs/wave5-briefs.md, docs/board/stream.md). Owner: the stream member.
 * `MeadowWorld.ts` (lead) calls `buildStream` and `update` every frame.
 *
 * The course is STREAM_COURSE (layout.ts): from the spring basin's outflow east across the path, through the wheat band
 * and over the E rim at th 20 deg. Three meshes: the ribbon (opaque toon water), the fall (opaque, discards the gaps)
 * and the mist puffs at its foot.
 */
export interface StreamHandles {
  root: Container3D;
  update(time: number, dt: number): void;
}

export function buildStream(parent: Container3D): StreamHandles {
  const root = new Container3D({ label: 'meadow-stream', parent });
  const course = buildCourse();
  const profile = SLICE.on ? computeStreamProfile(course, springWaterY()) : undefined;
  const bed = profile ? buildRiverbed(root, course, profile) : null;
  const ribbon = buildRibbon(root, course, profile);
  // water-10 step 3: the wind-bowed waterfall (slice only; `?water10Fall=0` = the wave-9 fall with the water-10 stream)
  const fall10 = SLICE.on && WATER10_FALL;
  const fall = fall10
    ? buildFall10(root, ribbon.lip, ribbon.flow, ribbon.lipWidth)
    : buildFall(root, ribbon.lip, ribbon.flow, ribbon.lipWidth);
  // water-10 step 4 (default ON since 2026-12-07; `?water10Mist=0` = the wave-9 foot): the wind-blown foot on the water-10 fall
  const mist = fall10 && WATER10_MIST ? buildMist10(root, fall) : buildMist(root, fall);
  const ford = buildFord(root, course);
  buildBanks(root, course, profile);
  buildReeds(root, course);
  const dragonflies = buildDragonflies(root, course);
  mist.update(0); // set the pool and foam clock before the first look tick
  // dev handle (water-9): the stream root for A/B captures (`__sunlitWater.root.children`, toggle `.visible`)
  (globalThis as { __sunlitWater?: unknown }).__sunlitWater = {
    root,
    bed: bed?.mesh ?? null,
    ribbon: ribbon.mesh,
    fall: fall.mesh,
    lip: ribbon.lip,
    dir: fall.dir,
    fallAt: fall.at, // water-10 probe: the fall centre line at distance d (m) from the lip
    groundY,
  };

  // the painted flow and the fall streaks run on the deterministic look clock (captures are repeatable)
  const ripples = createRipples(course, ribbon.material);
  const isChainVisible = (): boolean => {
    let cur: Container3D | null = root;
    while (cur) {
      if (!cur.visible) return false;
      cur = cur.parent;
    }
    return true;
  };
  registerLookTicker((time, dt) => {
    if (!isChainVisible() && dt !== 0) return;
    if (SLICE.on) {
      (ribbon.material.data.wfTime as Float32Array)[0] = time;
      ripples.update(time, dt);
      ribbon.material.update();
      if (bed) {
        (bed.material.data.sbTime as Float32Array)[0] = time;
        bed.material.update();
      }
      (fall.material.data.ffTime as Float32Array)[0] = time;
      fall.material.update();
      // the fall's opaque water body shares the ffTime array (water-9)
      // water-10: Material3D copies data arrays on assignment, so the body has its own ffTime; fall10's body bows with the
      // clock and must get it (the wave-9 body's clock stays 0: its streaks never moved; kept for `water10Fall=0`)
      if (fall10 && fall.backing) (fall.backing.data.ffTime as Float32Array)[0] = time;
      fall.backing?.update();
    } else {
      (ribbon.material.data.stTime as Float32Array)[0] = time;
      // ford ripples from the player's feet (reads WIND.player, own 4-slot ring), written before the material update
      ripples.update(time, dt);
      ribbon.material.update();
      (fall.material.data.stTime as Float32Array)[0] = time;
      fall.material.update();
      if (ford) {
        (ford.material.data.stTime as Float32Array)[0] = time;
        ford.material.update();
      }
    }
    // the impact (pool ripples, foam heap, spray) runs on the same deterministic clock
    mist.update(time);
    // the dragonflies hover and dart on the same clock
    dragonflies.update(time);
  });

  return {
    root,
    update(_time: number, _dt: number) {
      // everything animates from the look ticker above
    },
  };
}
