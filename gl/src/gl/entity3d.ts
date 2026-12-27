/** Where a 3D entity is drawn, and what shape it has. */

import {
  STRIDE, F_SX, F_SY, F_SZ, F_CR, F_CA, F_FLAGS, F_U, F_OPACITY, FLAG_VISIBLE, type Bounds, type EntityMeta, type EntityStore,
} from "@jexs/physics";
import type { GlInstance, GpuMesh, MeshVersions, TextureInfo } from "./types.js";
import type { DepthPass, DepthProgram } from "./depthPass.js";
import { keepCoverage } from "./textures.js";
import { mat4Billboard, mat4ModelQuat, mat4Multiply, turnInPlace, _projM, _viewM } from "./math.js";
import { setCameraMatrices } from "./camera.js";
import { eyeOf, pickLevel, settleVersions, type Eye } from "./levels.js";
import { CUBE_VERTS, FLAT_QUAD_VERTS, SHAPE_3D, SHAPE_FLAT, getRoundedCubeVerts, shareVertices } from "./geometry.js";
import { bindFollows } from "./boneTable.js";
import { BONE_ATTRIBS, COPY_ATTRIBS, INST_STRIDE, MESH_STRIDE, MODEL_ATTRIBS } from "./shaders.js";
import { bindVertices } from "./vertices.js";

/** Whether an entity is given as points to join or dot, not as a surface. */
export function isOutline(meta: EntityMeta): boolean {
  return meta.type === "line" || meta.type === "line-strip" || meta.type === "points";
}

/** Whether an entity is see-through: all of it, or only the clear parts of its picture. One that is cut out by its picture isn't. */
export function findSeeThrough(inst: GlInstance, slot: number, meta: EntityMeta, mesh = meshOf(inst, slot)): "all" | "parts" | null {
  const d = inst.store.data, b = slot * STRIDE;
  if (d[b + F_CA] * d[b + F_OPACITY] * (mesh?.color[3] ?? 1) < 1 || (meta.blend ?? "normal") !== "normal") return "all";
  return findCutoff(meta, mesh) === undefined && pictureOf(inst, meta, mesh)?.clear ? "parts" : null;
}

/** Whether an entity casts shadows: all do that aren't emissive or see-through, unless told, or too far away to be drawn. */
export function castsShadow(inst: GlInstance, slot: number): boolean {
  const meta = inst.store.meta[slot];
  return !!meta && !inst.beyond[slot] && !!(meta.castShadow ?? (!meta.emissive && !findSeeThrough(inst, slot, meta)));
}

/** Have room for where every entity is. */
export function makeSlotRoom(inst: GlInstance): void {
  const { count } = inst.store;
  if (count <= inst.distances.length) return;
  inst.models = new Float32Array(count * 32);
  inst.spheres = new Float32Array(count * 8);
  inst.distances = new Float32Array(count * 2);
  inst.placed = new Float64Array(count * 2 * PLACED).fill(NaN);
  inst.placedBounds = [];
  inst.levels = new Uint8Array(count * 2);
  inst.gone = new Float32Array(count * 2);
  inst.beyond = new Uint8Array(count * 2);
}

/** Over which part of the distance it is drawn to an entity fades out. */
const FADE = 0.1;

/** How much of a placed entity is gone for an eye, as it is no longer drawn at `far` from it, or further when that is zoomed in. */
function findGone({ spheres }: GlInstance, slot: number, far: number, { x, y, z, ortho, zoom }: Eye): number {
  if (ortho) return 0;
  const s = slot * 4, away = Math.hypot(spheres[s] - x, spheres[s + 1] - y, spheres[s + 2] - z);
  return Math.min(Math.max((away / (far * zoom) - 1 + FADE) / FADE, 0), 1);
}

/** Work out where every entity is this frame: its model matrix, whether it is in view and how far away. */
export function placeModels(inst: GlInstance): void {
  makeSlotRoom(inst);
  const { store, spheres, distances, placed, camera: cam, gone, beyond, eyes, distanceScale } = inst;
  const eye = eyeOf(cam, inst.vpHeight);
  setCameraMatrices(inst);
  const planes = viewPlanes(mat4Multiply(_projM, _viewM)), picked: MeshVersions[] = [], bent: number[] = [];
  for (let slot = 0; slot < store.count; slot++) {
    const s = slot * 4;
    distances[slot] = Infinity;
    gone[slot] = beyond[slot] = 0;
    const meta = store.meta[slot];
    // A pivot isn't drawn, whatever is attached to it, and of a whole file its parts are
    if (!(store.data[slot * STRIDE + F_FLAGS] & FLAG_VISIBLE) || meta?.type === "pivot" || meta?.model) {
      spheres[s + 3] = -Infinity;
      placed[slot * PLACED] = NaN;
      continue;
    }
    updateModel(inst, slot);
    if (meta?.drawDistance !== undefined) {
      const far = meta.drawDistance * distanceScale;
      gone[slot] = findGone(inst, slot, far, eye);
      beyond[slot] = gone[slot] === 1 && eyes.every(other => findGone(inst, slot, far, other) === 1) ? 1 : 0;
      if (beyond[slot]) continue;
    }
    const mesh = gpuMesh(store, meta), versions = mesh?.versions;
    // What it is drawn as from far away may bend when it doesn't
    if (mesh?.skin || versions?.given) bent.push(slot);
    if (versions && pickLevel(inst, slot, versions)) picked.push(versions);
    if (gone[slot] === 1 || meta?.castShadow === "only" || !inSight(spheres, slot, planes)) continue;
    distances[slot] = -(_viewM[2] * spheres[s] + _viewM[6] * spheres[s + 1] + _viewM[10] * spheres[s + 2] + _viewM[14]);
  }
  picked.forEach(settleVersions);
  inst.bones.fill(store, bent.map(slot => [slot, meshOf(inst, slot)?.skin]));
}

/** Work out an entity's model matrix and the sphere around it, unless it is where it was. */
export function updateModel(inst: GlInstance, slot: number): void {
  if (!hasMoved(inst, slot)) return;
  placeModel(inst, slot);
  placeSphere(inst, slot);
}

/** How many numbers `placed` holds for a slot: its place, size and rotation, and what kind of shape it has. */
const PLACED = 11;

/** Whether what a slot's matrix and sphere are worked out from isn't what it last was, and keep what it is now. */
function hasMoved(inst: GlInstance, slot: number): boolean {
  const { store, placed, placedBounds } = inst;
  const meta = store.meta[slot], at = slot * PLACED;
  // It moves with what it is attached to, or turns with the camera
  if (meta?.parent || meta?.billboard) {
    placed[at] = NaN;
    return true;
  }
  const bounds = findBounds(inst, slot);
  const kind = (store.turnsInPlace(slot) ? 1 : 0) + (reachesAnywhere(meta) ? 2 : 0);
  const { data, renderPos, renderRot } = store, p = slot * 3, b = slot * STRIDE, q = slot * 4;
  if (
    placed[at] === renderPos[p] && placed[at + 1] === renderPos[p + 1] && placed[at + 2] === renderPos[p + 2]
    && placed[at + 3] === data[b + F_SX] && placed[at + 4] === data[b + F_SY] && placed[at + 5] === data[b + F_SZ]
    && placed[at + 6] === renderRot[q] && placed[at + 7] === renderRot[q + 1]
    && placed[at + 8] === renderRot[q + 2] && placed[at + 9] === renderRot[q + 3]
    && placed[at + 10] === kind && placedBounds[slot] === bounds
  ) return false;
  for (let i = 0; i < 3; i++) {
    placed[at + i] = renderPos[p + i];
    placed[at + 3 + i] = data[b + F_SX + i];
  }
  for (let i = 0; i < 4; i++) placed[at + 6 + i] = renderRot[q + i];
  placed[at + 10] = kind;
  placedBounds[slot] = bounds;
  return true;
}

/** Whether an entity can be drawn anywhere: vertices of its own can put it there, and MSDF text is over the scene, not in it. */
function reachesAnywhere(meta: EntityMeta | null | undefined): boolean {
  return !!(meta?.vertices || meta?.text?.msdf);
}

/** The six planes around what a view and projection show (Gribb-Hartmann method). */
export function viewPlanes(vp: Float32Array): Float32Array {
  const planes = new Float32Array(24);
  for (let i = 0; i < 6; i++) {
    const row = i >> 1; // 0,0,1,1,2,2
    const sign = (i & 1) ? -1 : 1;
    const a = vp[3] + sign * vp[row];
    const b = vp[7] + sign * vp[4 + row];
    const c = vp[11] + sign * vp[8 + row];
    const d = vp[15] + sign * vp[12 + row];
    const len = Math.sqrt(a * a + b * b + c * c) || 1;
    planes[i * 4] = a / len;
    planes[i * 4 + 1] = b / len;
    planes[i * 4 + 2] = c / len;
    planes[i * 4 + 3] = d / len;
  }
  return planes;
}

/** Whether any of a slot's sphere is within planes, such as those around a view. */
export function inSight(spheres: Float32Array, slot: number, planes: Float32Array): boolean {
  const s = slot * 4, x = spheres[s], y = spheres[s + 1], z = spheres[s + 2], radius = spheres[s + 3];
  for (let i = 0; i < planes.length; i += 4) {
    if (planes[i] * x + planes[i + 1] * y + planes[i + 2] * z + planes[i + 3] < -radius) return false;
  }
  return true;
}

/** The box around an entity's mesh, if it has one, as it is bent. It is another object only when that changes. */
export function findBounds({ store, bones }: GlInstance, slot: number): Bounds | undefined {
  const meta = store.meta[slot], entry = meta?.meshId ? store.meshes.get(meta.meshId) : undefined;
  return entry?.skin ? bones.findBounds(store, slot, entry.skin) : entry?.bounds;
}

/** Work out the sphere around a placed entity, into its place in `spheres`. */
function placeSphere(inst: GlInstance, slot: number): void {
  const { store, models, spheres } = inst;
  const meta = store.meta[slot], m = slot * 16;
  // Half its size, and its center, before it is placed
  let hx = 0.5, hy = 0.5, hz = 0.5, cx = 0.5, cy = 0.5, cz = 0.5;
  const bounds = findBounds(inst, slot);
  if (bounds) {
    const { min, max } = bounds;
    hx = (max[0] - min[0]) / 2; hy = (max[1] - min[1]) / 2; hz = (max[2] - min[2]) / 2;
    cx = min[0] + hx; cy = min[1] + hy; cz = min[2] + hz;
  }
  const m0 = models[m], m1 = models[m + 1], m2 = models[m + 2];
  const m4 = models[m + 4], m5 = models[m + 5], m6 = models[m + 6];
  const m8 = models[m + 8], m9 = models[m + 9], m10 = models[m + 10];
  const s = slot * 4;
  spheres[s] = m0 * cx + m4 * cy + m8 * cz + models[m + 12];
  spheres[s + 1] = m1 * cx + m5 * cy + m9 * cz + models[m + 13];
  spheres[s + 2] = m2 * cx + m6 * cy + m10 * cz + models[m + 14];
  spheres[s + 3] = reachesAnywhere(meta) ? Infinity : Math.sqrt(
    hx * hx * (m0 * m0 + m1 * m1 + m2 * m2)
    + hy * hy * (m4 * m4 + m5 * m5 + m6 * m6)
    + hz * hz * (m8 * m8 + m9 * m9 + m10 * m10),
  );
}

/** Work out the model matrix of an entity, into its place in `models`. */
function placeModel(inst: GlInstance, slot: number): void {
  const { store, camera: cam, models } = inst, at = slot * 16;
  const meta = store.meta[slot];
  const d = store.data, rp = store.renderPos, rq = store.renderRot;
  const b = slot * STRIDE, p = slot * 3, q = slot * 4;
  let x = rp[p], y = rp[p + 1], z = rp[p + 2];
  let w = d[b + F_SX], h = d[b + F_SY], depth = d[b + F_SZ];
  let qx = rq[q], qy = rq[q + 1], qz = rq[q + 2], qw = rq[q + 3];
  if (meta?.parent) {
    const t = store.getWorldTransform(slot, true);
    x = t[0]; y = t[1]; z = t[2];
    w = t[3]; h = t[4]; depth = t[5];
    qx = t[6]; qy = t[7]; qz = t[8]; qw = t[9];
  }
  if (meta?.billboard) {
    // In ortho the camera is the same way from everything
    const [ex, ey, ez] = cam.ortho
      ? [x + _viewM[2], y + _viewM[6], z + _viewM[10]]
      : [cam.x + cam.shakeX, cam.y + cam.shakeY, cam.z];
    mat4Billboard(models, at, x, y, z, w, h, depth || 0.01, ex, ey, ez, cam.up);
  } else mat4ModelQuat(models, at, x, y, z, w, h, depth || 0.01, qx, qy, qz, qw);
  if (store.turnsInPlace(slot)) turnInPlace(models, at, w, h, depth);
}

/** Custom vertices as geometry, kept by the array they were given in, which is replaced and never changed. */
const _customGeometry = new WeakMap<number[], Float32Array>();

/** The vertices of an entity that has no mesh, each a position, a normal and a place in the entity's picture. */
export function entityGeometry(meta: EntityMeta, depth: number): Float32Array {
  if (meta.vertices) {
    let geometry = _customGeometry.get(meta.vertices);
    if (!geometry) {
      geometry = new Float32Array(meta.vertices.length / 2 * MESH_STRIDE);
      for (let i = 0; i < geometry.length / MESH_STRIDE; i++) {
        const x = meta.vertices[i * 2], y = meta.vertices[i * 2 + 1];
        geometry.set([x, y, 0, 0, 0, 1, x, 1 - y], i * MESH_STRIDE);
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

/** What of an entity's mesh is on the card, if it has one and it is there. */
function gpuMesh(store: EntityStore, meta: EntityMeta | null | undefined): GpuMesh | undefined {
  return meta?.meshId ? store.meshes.get(meta.meshId)?.gpu as GpuMesh | undefined : undefined;
}

/** The version of an entity's mesh that it is drawn as in this frame. */
export function meshOf({ store, levels }: GlInstance, slot: number): GpuMesh | undefined {
  const mesh = gpuMesh(store, store.meta[slot]), versions = mesh?.versions;
  return versions ? versions.meshes[versions.drawn[levels[slot]]] : mesh;
}

/** The picture on an entity: its own, or else its mesh's. */
export function pictureOf(inst: GlInstance, meta: EntityMeta, mesh: GpuMesh | undefined): TextureInfo | undefined {
  const name = meta.textureName ?? mesh?.texture;
  return name ? inst.textures.get(name) : undefined;
}

const _color = new Float32Array(4);

/** An entity's color, over that of its mesh. The next call writes over it. */
export function entityColor(store: EntityStore, slot: number, mesh?: GpuMesh): Float32Array {
  const d = store.data, b = slot * STRIDE;
  for (let i = 0; i < 4; i++) _color[i] = d[b + F_CR + i] * (mesh ? mesh.color[i] : 1);
  _color[3] *= d[b + F_OPACITY];
  return _color;
}

/** The skeleton of a shape that bends. */
export const skinOf = (shape: Float32Array | GpuMesh) => shape instanceof Float32Array ? undefined : shape.skin;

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

/** The buffers of a built-in shape, made when it is first drawn. */
export function findShapeBuffers(inst: GlInstance, verts: Float32Array): { vbo: WebGLBuffer; ibo: WebGLBuffer } {
  const { gl } = inst;
  let buffers = inst.shapeBuffers.get(verts);
  if (!buffers) {
    const { vertices, indices } = shareVertices(verts);
    buffers = { vbo: gl.createBuffer(), ibo: gl.createBuffer() };
    gl.bindBuffer(gl.ARRAY_BUFFER, buffers.vbo);
    gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buffers.ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
    inst.shapeBuffers.set(verts, buffers);
  }
  return buffers;
}

let _keys = new BigUint64Array(0), _words = new Uint32Array(0), _floats = new Float32Array(0);

/**
 * Put slots in the order of the distance each has, the nearest first.
 *
 * The bits of numbers that aren't negative are in the same order as the numbers, so each
 * distance is put above its slot in a whole number, which sort without a function to compare them.
 */
export function sortNearest(slots: number[], distances: Float32Array): number[] {
  if (slots.length < 2) return slots;
  if (slots.length > _keys.length) {
    _keys = new BigUint64Array(slots.length * 2);
    _words = new Uint32Array(_keys.buffer);
    _floats = new Float32Array(_keys.buffer);
  }
  for (let i = 0; i < slots.length; i++) {
    _words[i * 2] = slots[i];
    _floats[i * 2 + 1] = Math.max(0, distances[slots[i]]);
  }
  _keys.subarray(0, slots.length).sort();
  for (let i = 0; i < slots.length; i++) slots[i] = _words[i * 2];
  return slots;
}

/** The array instances are written to, with room for every entity. */
export function instanceRoom(inst: GlInstance): Float32Array {
  const needed = inst.store.count * INST_STRIDE;
  if (needed > inst.instanceData.length) inst.instanceData = new Float32Array(needed * 2);
  return inst.instanceData;
}

/** Draw `copies` of a shape whose attributes and indices are set. One that is an entity's `own` vertices has no indices. */
export function drawCopies(gl: WebGL2RenderingContext, shape: Float32Array | GpuMesh, mode: number, copies: number, own = false): void {
  if (shape instanceof Float32Array) {
    const corners = shape.length / MESH_STRIDE;
    if (own) gl.drawArraysInstanced(mode, 0, corners, copies);
    else gl.drawElementsInstanced(mode, corners, gl.UNSIGNED_SHORT, 0, copies);
  } else if (shape.ibo) {
    gl.drawElementsInstanced(mode, shape.indexCount, shape.indexType, 0, copies);
  } else {
    gl.drawArraysInstanced(mode, 0, shape.vertCount, copies);
  }
}

/**
 * What of an entity's picture is less solid than this isn't there, and the rest is solid: all of it
 * at 0. Without one, the entity is as see-through as its picture. A mesh whose material is solid
 * makes its own picture so, not another it is given.
 */
export function findCutoff(meta: EntityMeta, mesh: GpuMesh | undefined): number | undefined {
  return meta.alphaCutoff ?? (meta.textureName && !mesh?.alphaCutoff ? undefined : mesh?.alphaCutoff);
}

/**
 * The side of an entity's triangles that isn't drawn, or 0 when both are: their back, unless they are `doubleSided`.
 * A mirrored one shows its vertices going around the other way, so what the card takes for the front is its back.
 */
export function findUnseen({ gl, store, models }: GlInstance, slot: number, meta: EntityMeta, mesh: GpuMesh | undefined): number {
  if (meta.doubleSided ?? mesh?.doubleSided) return 0;
  // Flat shapes are seen from both sides, and an entity's own vertices may go around either way
  if (!mesh && (meta.vertices || isOutline(meta) || !(store.data[slot * STRIDE + F_SZ] > 0))) return 0;
  const o = slot * 16, x = o + 4, y = o + 8;
  const determinant = models[o] * (models[x + 1] * models[y + 2] - models[x + 2] * models[y + 1])
    - models[x] * (models[o + 1] * models[y + 2] - models[o + 2] * models[y + 1])
    + models[y] * (models[o + 1] * models[x + 2] - models[o + 2] * models[x + 1]);
  return determinant < 0 ? gl.FRONT : gl.BACK;
}

/** Leave out this side of the triangles that are drawn next, see `findUnseen`. */
export function cullSide(gl: WebGL2RenderingContext, unseen: number): void {
  if (unseen === 0) gl.disable(gl.CULL_FACE);
  else {
    gl.enable(gl.CULL_FACE);
    gl.cullFace(unseen);
  }
}

/** Entities of one shape. Their model matrices are next to each other in the instance buffer. */
interface Solids {
  shape: Float32Array | GpuMesh;
  /** Whether the shape is an entity's own `vertices`. */
  own: boolean;
  mode: number;
  /** The picture they are cut out by, if they are, the part of it they show and what of that isn't there. */
  picture?: TextureInfo;
  rect: ArrayLike<number>;
  cutoff: number;
  /** The side of their triangles that isn't drawn, see `findUnseen`. */
  unseen: number;
  /** The slots by the views they are in, for each view to need only runs next to each other. */
  runs: number[][];
  /** Where in the instance buffer each run starts, and where the last ends. */
  starts: number[];
  /** For a mesh that bends, where in that buffer it says where the bones of each start, in numbers. */
  firstBones: number;
}

/**
 * The run for an entity, by which of up to three views it is in, a bit each. View 0 draws runs 0
 * to 2, view 1 runs 1 to 3 and view 2 runs 2 to 4, so some are drawn for one view too many.
 */
const RUNS = [-1, 0, 1, 1, 4, 2, 3, 2];

/** All of a picture, as the part of it that is shown. */
const WHOLE = new Float64Array([0, 0, 1, 1]);

const _solid: Omit<Solids, "runs" | "starts" | "firstBones"> = { shape: FLAT_QUAD_VERTS, own: false, mode: 0, picture: undefined, rect: WHOLE, cutoff: 0, unseen: 0 };

/**
 * What a pass that draws depth draws an entity as, if it does. One that is as see-through as its picture is
 * solid all over, unless it is to be cut out at `clearCutoff`. What it gives is written over the next time.
 */
export function findSolid(inst: GlInstance, slot: number, clearCutoff = 0): typeof _solid | null {
  const { gl, store } = inst, meta = store.meta[slot];
  if (!meta || meta.text?.msdf) return null;
  const mesh = meshOf(inst, slot);
  if (!mesh && (meta.meshId || !SHAPE_3D[meta.type])) return null;

  const shown = pictureOf(inst, meta, mesh), told = findCutoff(meta, mesh);
  _solid.shape = mesh ?? entityGeometry(meta, store.data[slot * STRIDE + F_SZ]);
  _solid.own = !mesh && !!meta.vertices;
  _solid.mode = _solid.own ? entityDrawMode(gl, meta) : gl.TRIANGLES;
  _solid.cutoff = told ?? (shown?.clear ? clearCutoff : 0);
  _solid.picture = _solid.cutoff > 0 ? shown : undefined;
  if (_solid.picture && told) keepCoverage(inst, _solid.picture, told);
  _solid.unseen = findUnseen(inst, slot, meta, mesh);
  const at = slot * STRIDE + F_U;
  _solid.rect = mesh || !_solid.picture ? WHOLE : store.data.subarray(at, at + 4);
  return _solid;
}

/**
 * Every solid entity in any of up to three views by its shape, the side that is seen and what it is cut out by, with their model matrices uploaded,
 * for `drawSolids`: what the shadow and SSAO passes read depth from. `findViews` tells which views a slot is in, a bit each.
 * `clearCutoff` is that of `findSolid`.
 */
export function gatherSolids(inst: GlInstance, findViews: (slot: number) => number, clearCutoff = 0): Solids[] {
  const { gl, store, models } = inst;
  const groups = new Map<object, Solids[]>();
  for (let i = 0; i < store.count; i++) {
    const views = findViews(i);
    const solid = views === 0 ? null : findSolid(inst, i, clearCutoff);
    if (!solid) continue;
    const { shape, own, picture, rect, cutoff, unseen } = solid, kind = own ? store.meta[i]! : shape;
    const looks = groups.get(kind) ?? [];
    let group = looks.find(look => look.picture === picture && look.unseen === unseen
      && (!picture || (look.cutoff === cutoff && (look.rect === rect || [0, 1, 2, 3].every(k => rect[k] === look.rect[k])))));
    if (!group) {
      group = { ...solid, runs: [[], [], [], [], []], starts: [], firstBones: 0 };
      looks.push(group);
      groups.set(kind, looks);
    }
    group.runs[RUNS[views]].push(i);
  }

  const solids = [...groups.values()].flat();
  const matrices = instanceRoom(inst);
  let offset = 0;
  for (const { runs, starts } of solids) {
    for (const slots of runs) {
      starts.push(offset / 16);
      for (const slot of slots) {
        for (let i = 0; i < 16; i++) matrices[offset++] = models[slot * 16 + i];
      }
    }
    starts.push(offset / 16);
  }
  for (const group of solids) {
    if (!skinOf(group.shape)) continue;
    group.firstBones = offset;
    for (const slot of group.runs.flat()) matrices[offset++] = inst.bones.starts[slot];
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, inst.instanceBuf);
  gl.bufferData(gl.ARRAY_BUFFER, matrices.subarray(0, offset), gl.DYNAMIC_DRAW);
  return solids;
}

/**
 * Draw the depth of what `gatherSolids` found in one of its views, where and as the main pass draws it.
 * `setView` gives each program that is used its uniforms, by where they are.
 */
export function drawSolids(
  inst: GlInstance, solids: Solids[], view: number, pass: DepthPass, setView: (at: Record<string, WebGLUniformLocation | null>) => void,
): void {
  const seen = solids.filter(({ starts }) => starts[view + 3] > starts[view]);
  for (const [holes, bent] of [[false, false], [false, true], [true, false], [true, true]]) {
    const some = seen.filter(({ picture, shape }) => !!picture === holes && !!skinOf(shape) === bent);
    const found = some.length > 0 ? pass.programs.find(holes, bent) : null;
    if (!found) continue;
    inst.gl.useProgram(found.program);
    setView(found.at);
    drawWith(inst, some, view, pass, found.at);
  }
}

function drawWith(inst: GlInstance, solids: Solids[], view: number, pass: DepthPass, at: DepthProgram["at"]): void {
  const { gl } = inst;
  for (const solid of solids) {
    const { shape, own, mode, starts, picture, rect, cutoff, unseen } = solid;
    useLayout(inst, pass, solid, view);
    cullSide(gl, unseen);
    if (picture) {
      gl.bindTexture(gl.TEXTURE_2D, picture.tex);
      gl.uniform4f(at.u_uvRect, rect[0], rect[1], rect[2], rect[3]);
      gl.uniform1f(at.u_alphaCutoff, cutoff);
    }
    drawCopies(gl, shape, mode, starts[view + 3] - starts[view], own);
  }
  cullSide(gl, 0);
  gl.bindVertexArray(null);
}

const COLUMNS = MODEL_ATTRIBS.map((_, i) => COPY_ATTRIBS.u_model + i);

/** Have the copies of a shape read from its vertices, and their matrices from the `first` of the instance buffer on. Both are kept for the next time in this view. */
function useLayout(inst: GlInstance, pass: DepthPass, { shape, own, starts, firstBones }: Solids, view: number): void {
  const { gl } = inst, first = starts[view], bends = !!skinOf(shape), { a_firstBone } = BONE_ATTRIBS;
  let layouts = pass.layouts.get(shape);
  if (!layouts) pass.layouts.set(shape, layouts = []);
  let layout = layouts[view];
  if (layout) gl.bindVertexArray(layout.vao);
  else {
    layouts[view] = layout = { vao: gl.createVertexArray(), first: -1 };
    if (!(shape instanceof Float32Array)) shape.vaos.push(layout.vao);
    gl.bindVertexArray(layout.vao);
    const mesh = shape instanceof Float32Array ? null : shape;
    const { vbo, ibo } = !(shape instanceof Float32Array) ? shape : own ? { vbo: inst.prog3dBuf, ibo: null } : findShapeBuffers(inst, shape);
    bindVertices(gl, vbo, mesh, false);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    for (const column of COLUMNS) {
      gl.enableVertexAttribArray(column);
      gl.vertexAttribDivisor(column, 1);
    }
    if (mesh) bindFollows(gl, mesh);
  }
  if (bends) {
    gl.bindBuffer(gl.ARRAY_BUFFER, inst.instanceBuf);
    gl.vertexAttribPointer(a_firstBone, 1, gl.FLOAT, false, 4, (firstBones + first - starts[0]) * 4);
  }
  if (layout.first !== first) {
    gl.bindBuffer(gl.ARRAY_BUFFER, inst.instanceBuf);
    COLUMNS.forEach((column, i) => gl.vertexAttribPointer(column, 4, gl.FLOAT, false, 64, first * 64 + i * 16));
    layout.first = first;
  }
  // All that have vertices of their own share a buffer, for each to be there only as it is drawn
  if (own && shape instanceof Float32Array) {
    gl.bindBuffer(gl.ARRAY_BUFFER, inst.prog3dBuf);
    gl.bufferData(gl.ARRAY_BUFFER, shape, gl.DYNAMIC_DRAW);
  }
}
