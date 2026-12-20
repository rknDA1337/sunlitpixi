import { computeGroundCoverBuffers, type GroundCoverWorkerInput } from './groundCoverBuffers';

self.onmessage = (ev: MessageEvent<GroundCoverWorkerInput>) => {
  const res = computeGroundCoverBuffers(ev.data);
  const transfer: Transferable[] = [
    res.x.buffer,
    res.y.buffer,
    res.z.buffer,
    res.geoIdx.buffer,
    res.kind.buffer,
    res.scale.buffer,
    res.rot.buffer,
    res.hue.buffer,
    res.stiff.buffer,
    res.value.buffer,
    res.rank.buffer,
    res.tilt.buffer,
    res.tx.buffer,
    res.tz.buffer,
    res.gr.buffer,
    res.gg.buffer,
    res.gb.buffer,
    res.cut2.buffer,
    res.in2.buffer,
    res.flowerSpots.buffer,
    res.lawnX.buffer,
    res.lawnZ.buffer,
    res.lawnR.buffer,
    res.lawnG.buffer,
    res.lawnB.buffer,
    res.geoByKindCounts.buffer,
    res.reachGeoCounts.buffer,
  ];
  if (res.tiers11) {
    const t = res.tiers11;
    transfer.push(
      t.x.buffer,
      t.y.buffer,
      t.z.buffer,
      t.geoKind.buffer,
      t.scale.buffer,
      t.sy.buffer,
      t.rot.buffer,
      t.tint.buffer,
      t.param.buffer,
      t.fade.buffer,
      t.look.buffer,
      t.heroTop.buffer,
    );
  }
  (self as unknown as Worker).postMessage(res, transfer);
};
