import { computeCloudSeaBuffers } from './cloudSeaBuffers';

self.onmessage = (
  ev: MessageEvent<{ sunDir: readonly [number, number, number]; cloudDrift: readonly [number, number] }>,
) => {
  const res = computeCloudSeaBuffers(ev.data.sunDir, ev.data.cloudDrift);
  (self as unknown as Worker).postMessage(res, [
    res.pos.buffer,
    res.nor.buffer,
    res.col.buffer,
    res.col1.buffer,
    res.idx.buffer,
  ]);
};
