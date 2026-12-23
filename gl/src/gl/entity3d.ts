/** Where a 3D entity is drawn, and what shape it has. */

import { STRIDE, F_SX, F_SY, F_SZ, F_QX, F_QY, F_QZ, F_QW, type EntityMeta } from "@jexs/physics";
import type { GlInstance } from "./types.js";
import { mat4Billboard, mat4ModelQuat } from "./math.js";
import { CUBE_VERTS, FLAT_QUAD_VERTS, SHAPE_3D, SHAPE_FLAT, getRoundedCubeVerts } from "./geometry.js";

/** Whether an entity is given as points to join or dot, not as a surface. */
export function isOutline(meta: EntityMeta): boolean {
  return meta.type === "line" || meta.type === "line-strip" || meta.type === "points";
}

/** An entity's model matrix, in a shared array the next call overwrites. */
export function entityModel(inst: GlInstance, slot: number): Float32Array {
  const { store, camera: cam } = inst;
  const meta = store.meta[slot];
  const d = store.data, rp = store.renderPos;
  const b = slot * STRIDE, p = slot * 3;
  let x = rp[p], y = rp[p + 1], z = rp[p + 2];
  let w = d[b + F_SX], h = d[b + F_SY], depth = d[b + F_SZ];
  let qx = d[b + F_QX], qy = d[b + F_QY], qz = d[b + F_QZ], qw = d[b + F_QW];
  if (meta?.parent) [x, y, z, w, h, depth, qx, qy, qz, qw] = store.getWorldTransform(slot, true);
  depth ||= 0.01;
  return meta?.billboard
    ? mat4Billboard(x, y, z, w, h, depth, cam.x + cam.shakeX, cam.y + cam.shakeY, cam.z)
    : mat4ModelQuat(x, y, z, w, h, depth, qx, qy, qz, qw);
}

/** Custom vertices as geometry, kept by the array they were given in, which is replaced and never changed. */
const _customGeometry = new WeakMap<number[], Float32Array>();

/** The vertices of an entity that has no mesh, each a position and a normal. */
export function entityGeometry(meta: EntityMeta, depth: number): Float32Array {
  if (meta.vertices) {
    let geometry = _customGeometry.get(meta.vertices);
    if (!geometry) {
      geometry = new Float32Array(meta.vertices.length / 2 * 6);
      for (let i = 0; i < geometry.length / 6; i++) {
        geometry.set([meta.vertices[i * 2], meta.vertices[i * 2 + 1], 0, 0, 0, 1], i * 6);
      }
      _customGeometry.set(meta.vertices, geometry);
    }
    return geometry;
  }
  if (isOutline(meta)) return FLAT_QUAD_VERTS;
  if (!(depth > 0)) return SHAPE_FLAT[meta.type] || FLAT_QUAD_VERTS;
  if (meta.borderRadius && meta.borderRadius > 0) return getRoundedCubeVerts(meta.borderRadius);
  return SHAPE_3D[meta.type] || CUBE_VERTS;
}

/** How `entityGeometry`'s vertices are joined. */
export function entityDrawMode(gl: WebGL2RenderingContext, meta: EntityMeta): number {
  switch (meta.type) {
    case "points":     return gl.POINTS;
    case "line":       return gl.LINES;
    case "line-strip": return gl.LINE_STRIP;
    case "circle":     return meta.vertices ? gl.TRIANGLE_FAN : gl.TRIANGLES;
    default:           return gl.TRIANGLES;
  }
}
