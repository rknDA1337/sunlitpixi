/** Zero-import shared TAA state between TaaController/TaaEffect and InkFilterEffect. */
export const TAA_STATE = {
  active: false,
  historyValid: false,
  jitterUv: [0, 0] as [number, number],
  jitterPx: [0, 0] as [number, number],
};
