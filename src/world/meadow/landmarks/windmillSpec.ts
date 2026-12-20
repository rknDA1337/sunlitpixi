/**
 * Hero windmill-on-ruins: the contract shared by the Blender model (tools/blender/landmarks/windmill.py) and the
 * game loader (windmill.ts). The site itself is WINDMILL_SITE in layout.ts (lead-owned).
 *
 * Model space: pivot = ground centre of the tower, +Z = the front (door, sails, ruin entrance). The game puts the
 * pivot at sampleMeadowHeight(site) and turns the model by `yaw` about +Y. The Blender script reads `yaw` and the
 * site from these two files and drapes the ruin wall and the rubble onto the terrain, so after a change to either,
 * re-run the script.
 */
export const WINDMILL = {
  model: 'landmarks/windmill',
  meshes: {
    stone: 'mill_stone',
    timber: 'mill_timber',
    roof: 'mill_roof',
    sailFrame: 'mill_sails_frame',
    sailCloth: 'mill_sails_cloth',
    pennantTop: 'mill_pennant_top',
    pennantPier: 'mill_pennant_pier',
  },
  /** Turn about +Y (radians): the front looks toward the F1 spawn; negative swings the hub left, clear of the arch in F4. */
  yaw: -0.25,
  /** Hub (windshaft end) in model space; the sail meshes are hub-local and turn about +Z. */
  hub: { x: 0, y: 10.55, z: 3.5 },
  /** Up-tilt of the windshaft (radians), as on a real tower mill. */
  shaftTilt: 0.07,
  sailRadius: 5.4,
  /** Pennant roots in model space (printed by the Blender script); the meshes are root-local along +X. */
  pennants: [
    { mesh: 'mill_pennant_top', root: { x: 0.04, y: 14.02, z: 0 }, length: 2.4, phase: 0.15 },
    { mesh: 'mill_pennant_pier', root: { x: -2.563, y: 2.513, z: -3.001 }, length: 1.6, phase: 0.6 },
  ],
  /** Footprint (metres): plinth, ruin ring wall, rubble scatter. */
  footprint: { plinth: 2.85, ruinWall: 3.75, rubble: 5.9 },
} as const;
