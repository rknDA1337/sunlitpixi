import type { Camera3D, Mesh3D } from '@pixi/3d';

const refractiveMeshes: Mesh3D[] = [];

/**
 * Registers a mesh that renders in the `blendedRefraction` pass so the render graph can gate
 * `blendedRefraction` (and its opaque color/depth copies) off when none are visible.
 */
export function registerRefractiveMesh(mesh: Mesh3D): void {
  if (!refractiveMeshes.includes(mesh)) {
    refractiveMeshes.push(mesh);
  }
}

/** Returns true if at least one registered refractive mesh is world-visible and intersects `camera.frustum`. */
export function hasVisibleRefractiveMesh(camera: Camera3D): boolean {
  const frustum = camera.frustum;
  for (let i = 0; i < refractiveMeshes.length; i++) {
    const mesh = refractiveMeshes[i];
    if (!mesh.destroyed && mesh.worldVisible !== 0 && frustum.intersectsSphere(mesh.boundingSphere)) {
      return true;
    }
  }
  return false;
}
