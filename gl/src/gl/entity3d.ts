/** Where a 3D entity is drawn, and what shape it has. */

import {
  STRIDE, F_SX, F_SY, F_SZ, F_FLAGS, FLAG_VISIBLE, type EntityMeta,
} from "@jexs/physics";
import type { GlInstance, GpuMesh } from "./types.js";
import { mat4Billboard, mat4ModelQuat, turnInPlace } from "./math.js";
import { CUBE_VERTS, FLAT_QUAD_VERTS, SHAPE_3D, SHAPE_FLAT, getRoundedCubeVerts } from "./geometry.js";
import { GEO_STRIDE_BYTES, INST_STRIDE, MESH_STRIDE_BYTES } from "./shaders.js";

/** Whether an entity is given as points to join or dot, not as a surface. */
export function isOutline(meta: EntityMeta): boolean {
  return meta.type === "line" || meta.type === "line-strip" || meta.type === "points";
}

/** An entity's model matrix, in a shared array the next call overwrites. */
export function entityModel(inst: GlInstance, slot: number): Float32Array {
  const { store, camera: cam } = inst;
  const meta = store.meta[slot];
  const d = store.data, rp = store.renderPos, rq = store.renderRot;
  const b = slot * STRIDE, p = slot * 3, q = slot * 4;
  let x = rp[p], y = rp[p + 1], z = rp[p + 2];
  let w = d[b + F_SX], h = d[b + F_SY], depth = d[b + F_SZ];
  let qx = rq[q], qy = rq[q + 1], qz = rq[q + 2], qw = rq[q + 3];
  if (meta?.parent) [x, y, z, w, h, depth, qx, qy, qz, qw] = store.getWorldTransform(slot, true);
  const model = meta?.billboard
    ? mat4Billboard(x, y, z, w, h, depth || 0.01, cam.x + cam.shakeX, cam.y + cam.shakeY, cam.z)
    : mat4ModelQuat(x, y, z, w, h, depth || 0.01, qx, qy, qz, qw);
  return store.turnsInPlace(slot) ? turnInPlace(model, w, h, depth) : model;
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

/** The buffer of a built-in shape's vertices, made when it is first drawn. */
export function shapeBuffer(inst: GlInstance, verts: Float32Array): WebGLBuffer {
  const { gl } = inst;
  let buf = inst.geoVBOs.get(verts);
  if (!buf) {
    buf = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
    inst.geoVBOs.set(verts, buf);
  }
  return buf;
}

/**
 * Put slots in the order of how far away each is, the nearest first.
 *
 * The bits of numbers that aren't negative are in the same order as the numbers, so each
 * distance is put above its slot in a whole number, which sort without a function to compare them.
 */
export function sortNearest(slots: number[], distances: number[]): number[] {
  const keys = new BigUint64Array(slots.length);
  const words = new Uint32Array(keys.buffer), floats = new Float32Array(keys.buffer);
  for (let i = 0; i < slots.length; i++) {
    words[i * 2] = slots[i];
    floats[i * 2 + 1] = Math.max(0, distances[i]);
  }
  keys.sort();
  return slots.map((_, i) => words[i * 2]);
}

/** The array instances are written to, with room for every entity. */
export function instanceRoom(inst: GlInstance): Float32Array {
  const needed = inst.store.count * INST_STRIDE;
  if (needed > inst.instanceData.length) inst.instanceData = new Float32Array(needed * 2);
  return inst.instanceData;
}

/** Draw `copies` of a shape whose attributes are set. */
export function drawCopies(gl: WebGL2RenderingContext, shape: Float32Array | GpuMesh, mode: number, copies: number): void {
  if (shape instanceof Float32Array) {
    gl.drawArraysInstanced(mode, 0, shape.length / 6, copies);
  } else if (shape.ibo) {
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, shape.ibo);
    gl.drawElementsInstanced(mode, shape.indexCount, shape.indexType, 0, copies);
  } else {
    gl.drawArraysInstanced(mode, 0, shape.vertCount, copies);
  }
}

/** Entities of one shape. Their model matrices are next to each other in the instance buffer. */
interface Solids {
  shape: Float32Array | GpuMesh;
  /** Whether the shape is an entity's own `vertices`. */
  own: boolean;
  mode: number;
  slots: number[];
}

/**
 * Every solid entity by its shape, with their model matrices uploaded, for
 * `drawSolids`: what the shadow and SSAO passes read depth from.
 */
export function gatherSolids(inst: GlInstance, emissive: boolean): Solids[] {
  const { gl, store } = inst;
  const groups = new Map<object, Solids>();
  for (let i = 0; i < store.count; i++) {
    const b = i * STRIDE;
    if (!(store.data[b + F_FLAGS] & FLAG_VISIBLE)) continue;
    const meta = store.meta[i];
    if (!meta || (meta.emissive && !emissive)) continue;
    const mesh = meta.meshId ? store.meshes.get(meta.meshId)?.gpu as GpuMesh | undefined : undefined;
    if (!mesh && (meta.meshId || !SHAPE_3D[meta.type])) continue;

    const shape = mesh ?? entityGeometry(meta, store.data[b + F_SZ]);
    const own = !mesh && !!meta.vertices;
    const group = groups.get(own ? meta : shape);
    if (group) group.slots.push(i);
    else groups.set(own ? meta : shape, { shape, own, mode: own ? entityDrawMode(gl, meta) : gl.TRIANGLES, slots: [i] });
  }

  const solids = [...groups.values()];
  const matrices = instanceRoom(inst);
  let offset = 0;
  for (const { slots } of solids) {
    for (const slot of slots) {
      matrices.set(entityModel(inst, slot), offset);
      offset += 16;
    }
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, inst.instanceBuf);
  gl.bufferData(gl.ARRAY_BUFFER, matrices.subarray(0, offset), gl.DYNAMIC_DRAW);
  return solids;
}

/** Draw the position of what `gatherSolids` found with the program in use, where and as the main pass draws it. */
export function drawSolids(inst: GlInstance, solids: Solids[], aPosition: number, aModel: number[]): void {
  const { gl } = inst;
  gl.enableVertexAttribArray(aPosition);
  for (const column of aModel) {
    gl.enableVertexAttribArray(column);
    gl.vertexAttribDivisor(column, 1);
  }
  let first = 0; // the byte the group's matrices start at
  for (const { shape, own, mode, slots } of solids) {
    gl.bindBuffer(gl.ARRAY_BUFFER, inst.instanceBuf);
    aModel.forEach((column, i) => gl.vertexAttribPointer(column, 4, gl.FLOAT, false, 64, first + i * 16));
    first += slots.length * 64;

    if (!(shape instanceof Float32Array)) {
      gl.bindBuffer(gl.ARRAY_BUFFER, shape.vbo);
      gl.vertexAttribPointer(aPosition, 3, gl.FLOAT, false, MESH_STRIDE_BYTES, 0);
    } else {
      // An entity's own vertices may be new every frame, so no buffer is kept for them
      gl.bindBuffer(gl.ARRAY_BUFFER, own ? inst.prog3dBuf : shapeBuffer(inst, shape));
      if (own) gl.bufferData(gl.ARRAY_BUFFER, shape, gl.DYNAMIC_DRAW);
      gl.vertexAttribPointer(aPosition, 3, gl.FLOAT, false, GEO_STRIDE_BYTES, 0);
    }
    drawCopies(gl, shape, mode, slots.length);
  }
  for (const column of aModel) {
    gl.vertexAttribDivisor(column, 0);
    gl.disableVertexAttribArray(column);
  }
}
