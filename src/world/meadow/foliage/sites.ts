/**
 * Meadow scatter sites of wave 2 M4 (owner: meadow). No imports, so meadowPatches (masks) and the builders can
 * both read it without an import cycle.
 *
 * Mossy boulders: x, z, radius (m), squash (height / radius), moss (0..1, top cover). Placed at forest edges, by the
 * cliff, near the sword ruin and along the meadow; the builder drops any that land on the path, a clearing or the
 * cliff face.
 */
export interface BoulderSite {
  x: number;
  z: number;
  r: number;
  squash: number;
  moss: number;
}

export const BOULDER_SITES: readonly BoulderSite[] = [
  // F1 foreground forest edges
  { x: -13.6, z: 21.4, r: 0.95, squash: 0.62, moss: 0.8 },
  { x: -12.4, z: 22.6, r: 0.45, squash: 0.7, moss: 0.6 },
  { x: 12.8, z: 24.2, r: 0.7, squash: 0.58, moss: 0.7 },
  { x: 5.2, z: 23.5, r: 0.4, squash: 0.6, moss: 0.5 },
  // mid meadow, both sides
  { x: -18.6, z: 11.6, r: 1.15, squash: 0.55, moss: 0.9 },
  { x: -17.2, z: 10.4, r: 0.5, squash: 0.66, moss: 0.7 },
  { x: 18.2, z: 14.2, r: 0.85, squash: 0.6, moss: 0.75 },
  { x: -16.4, z: 0.8, r: 0.6, squash: 0.65, moss: 0.6 },
  { x: 19.4, z: -6.2, r: 1.05, squash: 0.52, moss: 0.85 },
  { x: 25.2, z: 12.4, r: 0.9, squash: 0.6, moss: 0.7 },
  { x: -23.2, z: 8.2, r: 1.3, squash: 0.5, moss: 0.9 },
  // by the sword ruin (fallen stones reading as old boulders)
  { x: 12.4, z: 6.6, r: 0.7, squash: 0.55, moss: 0.65 },
  { x: 7.0, z: 1.2, r: 0.42, squash: 0.7, moss: 0.5 },
  // cliff edge, near the windswept tree (the big F2 foreground stone gave way to the cliff-lip shelf, cliffLip.ts)
  { x: -24.4, z: -13.2, r: 0.75, squash: 0.62, moss: 0.45 },
  // far meadow toward the portal hill
  { x: 13.8, z: -25.6, r: 1.0, squash: 0.56, moss: 0.8 },
  { x: -13.6, z: -23.4, r: 0.85, squash: 0.6, moss: 0.75 },
  { x: -6.2, z: -12.8, r: 0.5, squash: 0.62, moss: 0.6 },
];
