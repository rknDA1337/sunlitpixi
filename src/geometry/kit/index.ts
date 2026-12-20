/**
 * Sunlit Ink procedural modeling kit. See README.md in this folder.
 * Conventions: Y up, meshes face +Z, CCW front faces, LINEAR vertex colors (hex inputs are sRGB),
 * column-major matrices, Euler XYZ (Rx*Ry*Rz) like @pixi/3d.
 */
export * from './math.ts';
export * from './color.ts';
export * from './noise.ts';
export * from './MeshBuilder.ts';
export * from './primitives.ts';
export * from './deform.ts';
export * from './vertexColors.ts';
export * from './scatter.ts';
export * from './textures.ts';
