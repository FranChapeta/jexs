/** What shape an entity has in 3D, where that is, and how copies of it are drawn. */

import {
  STRIDE, F_FLAGS, F_QX, F_SX, F_SY, F_SZ, FLAG_BILLBOARD, FLAG_ORIGIN, type Bounds, type EntityMeta, type EntityStore,
} from "@jexs/physics";
import type { GlInstance, GpuMesh, GpuShape, Layout, TextureInfo } from "./types.js";
import { MultiDraw, type ManyDraws, type ShapeCopies } from "./multiDraw.js";
import type { DepthProgram, DepthPrograms } from "./depthPass.js";
import type { Solid } from "./looks.js";
import { mat4Billboard, mat4ModelQuat, turnInPlace } from "./math.js";
import { CUBE_VERTS, FLAT_QUAD_VERTS, SHAPE_3D, SHAPE_FLAT, getRoundedCubeVerts, shareVertices } from "./geometry.js";
import { bindFollows } from "./boneTable.js";
import { COPY_ATTRIB, MESH_STRIDE, MESH_STRIDE_BYTES } from "./shaders.js";
import { bindVertices } from "./vertices.js";

/** Whether an entity is given as points to join or dot, not as a surface. */
export function isOutline(meta: EntityMeta): boolean {
  return meta.type === "line" || meta.type === "line-strip" || meta.type === "points";
}

// ─── Where an entity is ──────────────────────────────────────────────────────

const _place = new Float64Array(7);

/** Where an entity is drawn in this frame and how it is turned, as the shaders have it: 7 numbers, which the next call writes over. */
export function readPlace(store: EntityStore, slot: number): Float64Array {
  if (store.between && store.interpolationAlpha !== 1 && store.isBetween(slot)) return store.readDrawn(slot, _place);
  const { rows } = store, b = slot * STRIDE;
  for (let k = 0; k < 3; k++) _place[k] = rows[b + k];
  for (let k = 0; k < 4; k++) _place[3 + k] = rows[b + F_QX + k];
  return _place;
}

/** Write the model matrix of an entity into `out`, from its number `at` on, as `copy_model` works it out in the shaders. */
export function readModel({ store, rowTable: { facing } }: GlInstance, slot: number, out: Float32Array, at: number): void {
  const { rows } = store, b = slot * STRIDE, flags = rows[b + F_FLAGS];
  const w = rows[b + F_SX], h = rows[b + F_SY], depth = rows[b + F_SZ];
  const place = readPlace(store, slot), x = place[0], y = place[1], z = place[2];
  if (flags & FLAG_BILLBOARD) {
    // In ortho the camera is the same way from everything
    const far = facing[3] === 1;
    mat4Billboard(
      out, at, x, y, z, w, h, depth || 0.01,
      facing[0] + (far ? x : 0), facing[1] + (far ? y : 0), facing[2] + (far ? z : 0), facing[4], facing[5], facing[6],
    );
  } else mat4ModelQuat(out, at, x, y, z, w, h, depth || 0.01, place[3], place[4], place[5], place[6]);
  if (!(flags & FLAG_ORIGIN)) turnInPlace(out, at, w, h, depth);
}

/** The box around an entity's mesh, if it has one, as it is bent. */
export function findBounds({ store, bones }: GlInstance, slot: number): Bounds | undefined {
  const entry = store.findMesh(slot);
  return entry?.skin ? bones.findBounds(store, slot, entry.skin) : entry?.bounds;
}

/** Write the sphere around an entity to its place in `spheres`: its center and radius. Gives whether that is another than it was. */
export function placeSphere(inst: GlInstance, slot: number, reachesAnywhere: boolean): boolean {
  const { store, spheres } = inst, { rows } = store, b = slot * STRIDE, s = slot * 4, flags = rows[b + F_FLAGS];
  const place = readPlace(store, slot), px = place[0], py = place[1], pz = place[2], qx = place[3], qy = place[4], qz = place[5], qw = place[6];
  const w = rows[b + F_SX], h = rows[b + F_SY], depth = rows[b + F_SZ], deep = depth || 0.01;
  const bounds = findBounds(inst, slot);
  let x: number, y: number, z: number, hx = w / 2, hy = h / 2, hz = deep / 2;
  if (!bounds && !(flags & FLAG_ORIGIN)) {
    // It turns about its center
    x = px + hx; y = py + hy; z = pz + depth / 2;
  } else {
    let cx = hx, cy = hy, cz = hz;
    if (bounds) {
      const { min, max } = bounds;
      hx = (max[0] - min[0]) / 2 * w; hy = (max[1] - min[1]) / 2 * h; hz = (max[2] - min[2]) / 2 * deep;
      cx = (min[0] + max[0]) / 2 * w; cy = (min[1] + max[1]) / 2 * h; cz = (min[2] + max[2]) / 2 * deep;
    }
    if (flags & FLAG_BILLBOARD) {
      // It turns about its place with the camera
      const away = Math.sqrt(cx * cx + cy * cy + cz * cz);
      x = px; y = py; z = pz;
      hx = Math.sqrt(hx * hx + hy * hy + hz * hz) + away; hy = hz = 0;
    } else {
      const x2 = qx + qx, y2 = qy + qy, z2 = qz + qz;
      const xx = qx * x2, xy = qx * y2, xz = qx * z2, yy = qy * y2, yz = qy * z2, zz = qz * z2, wx = qw * x2, wy = qw * y2, wz = qw * z2;
      x = px + (1 - yy - zz) * cx + (xy - wz) * cy + (xz + wy) * cz;
      y = py + (xy + wz) * cx + (1 - xx - zz) * cy + (yz - wx) * cz;
      z = pz + (xz - wy) * cx + (yz + wx) * cy + (1 - xx - yy) * cz;
    }
  }
  // A rotation that isn't of length 1 makes it longer or shorter along each axis
  const off = 4 * (qx * qx + qy * qy + qz * qz + qw * qw - 1);
  if (off > 1e-5 || off < -1e-5) {
    hx *= Math.sqrt(Math.max(0, 1 + off * (qy * qy + qz * qz)));
    hy *= Math.sqrt(Math.max(0, 1 + off * (qx * qx + qz * qz)));
    hz *= Math.sqrt(Math.max(0, 1 + off * (qx * qx + qy * qy)));
  }
  const radius = reachesAnywhere ? Infinity : Math.fround(Math.sqrt(hx * hx + hy * hy + hz * hz));
  x = Math.fround(x); y = Math.fround(y); z = Math.fround(z);
  if (spheres[s] === x && spheres[s + 1] === y && spheres[s + 2] === z && spheres[s + 3] === radius) return false;
  spheres[s] = x; spheres[s + 1] = y; spheres[s + 2] = z; spheres[s + 3] = radius;
  return true;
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

// ─── What shape it has ───────────────────────────────────────────────────────

/** Custom vertices as geometry, kept by the array they were given in, which is replaced and never changed. */
const _customGeometry = new WeakMap<number[], Float32Array>();

/** What an outline without vertices of its own is drawn as. They are on the card as they are, unlike those of a quad. */
const OUTLINE_VERTS = FLAT_QUAD_VERTS.slice();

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
  if (isOutline(meta)) return OUTLINE_VERTS;
  if (!(depth > 0)) return SHAPE_FLAT[meta.type] || FLAT_QUAD_VERTS;
  if (meta.borderRadius && meta.borderRadius > 0) return getRoundedCubeVerts(meta.borderRadius);
  return SHAPE_3D[meta.type] || CUBE_VERTS;
}

/** Those vertices on the card, where they are put when they are first drawn. An entity's `own` and those of outlines go as they are, one after the other. */
export function findShape({ gl, shapes }: GlInstance, geometry: Float32Array, own: boolean): GpuShape {
  let shape = shapes.get(geometry);
  if (shape) return shape;
  const { vertices, indices } = own ? { vertices: geometry, indices: null } : shareVertices(geometry);
  shape = uploadShape(gl, vertices, MESH_STRIDE_BYTES, indices ?? undefined);
  shapes.set(geometry, shape);
  return shape;
}

/** Put vertices on the card in buffers of their own. */
export function uploadShape(gl: WebGL2RenderingContext, vertices: Float32Array, stride: number, indices?: Uint16Array | Uint32Array): GpuShape {
  const vbo = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);
  return { firstVertex: 0, vertCount: vertices.byteLength / stride, ...uploadIndices(gl, { vbo, stride }, indices) };
}

/** Have vertices that are on the card be read by these indices, if there are any. */
export function uploadIndices(
  gl: WebGL2RenderingContext, vertices: Pick<Layout, "vbo" | "stride" | "follows">, indices?: Uint16Array | Uint32Array,
): Pick<GpuShape, "layout" | "firstIndex" | "indexCount" | "indexType"> {
  const ibo = indices ? gl.createBuffer() : null;
  if (indices) {
    // They would become those of the layout that is bound
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
  }
  return {
    layout: { ...vertices, ibo, vao: null, first: -1 },
    firstIndex: 0, indexCount: indices?.length ?? 0, indexType: indices instanceof Uint32Array ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT,
  };
}

/** The version of an entity's mesh that it is drawn as in this frame. */
export function meshOf({ store, levels }: GlInstance, slot: number): GpuMesh | undefined {
  const mesh = store.findMesh(slot)?.gpu as GpuMesh | undefined, versions = mesh?.versions;
  return versions ? versions.meshes[versions.drawn[levels[slot]]] : mesh;
}

/** The picture on an entity: its own, or else its mesh's. */
export function pictureOf(inst: GlInstance, meta: EntityMeta, mesh: GpuMesh | undefined): TextureInfo | undefined {
  const name = meta.textureName ?? mesh?.texture;
  return name ? inst.textures.get(name) : undefined;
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
export function findUnseen({ gl, store: { rows } }: GlInstance, slot: number, meta: EntityMeta, mesh: GpuMesh | undefined): number {
  if (meta.doubleSided ?? mesh?.doubleSided) return 0;
  const b = slot * STRIDE;
  // Flat shapes are seen from both sides, and an entity's own vertices may go around either way
  if (!mesh && (meta.vertices || isOutline(meta) || !(rows[b + F_SZ] > 0))) return 0;
  return rows[b + F_SX] * rows[b + F_SY] * (rows[b + F_SZ] || 0.01) < 0 ? gl.FRONT : gl.BACK;
}

// ─── Copies ──────────────────────────────────────────────────────────────────

/** Leave out this side of the triangles that are drawn next, see `findUnseen`. */
export function cullSide(gl: WebGL2RenderingContext, unseen: number): void {
  if (unseen === 0) gl.disable(gl.CULL_FACE);
  else {
    gl.enable(gl.CULL_FACE);
    gl.cullFace(unseen);
  }
}

/** Have what is drawn next read the vertices of a layout, and the copies from the `first` on, or without one from wherever it last did. */
export function bindLayout({ gl, copyBuf }: GlInstance, layout: Layout, first = Math.max(layout.first, 0)): void {
  if (layout.vao) gl.bindVertexArray(layout.vao);
  else {
    layout.vao = gl.createVertexArray();
    gl.bindVertexArray(layout.vao);
    bindVertices(gl, layout);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, layout.ibo);
    bindFollows(gl, layout);
    gl.enableVertexAttribArray(COPY_ATTRIB);
    gl.vertexAttribDivisor(COPY_ATTRIB, 1);
  }
  if (layout.first === first) return;
  gl.bindBuffer(gl.ARRAY_BUFFER, copyBuf);
  gl.vertexAttribIPointer(COPY_ATTRIB, 1, gl.UNSIGNED_INT, 4, first * 4);
  layout.first = first;
}

/** Draw copies of a shape, from the `first` of those that are uploaded on. */
export function drawCopies(inst: GlInstance, { layout, vertCount, firstIndex, indexCount, indexType }: GpuShape, mode: number, first: number, count: number): void {
  const { gl } = inst;
  bindLayout(inst, layout, first);
  if (layout.ibo) gl.drawElementsInstanced(mode, indexCount, indexType, firstIndex * (indexType === gl.UNSIGNED_INT ? 4 : 2), count);
  else gl.drawArraysInstanced(mode, 0, vertCount, count);
}

/** Upload the first `count` copies, and with them up to `end` what `MultiDraw` wrote after those. */
export function uploadCopies({ gl, copyBuf, multiDraw }: GlInstance, copies: Uint32Array, count: number, end: number): void {
  gl.bindBuffer(gl.ARRAY_BUFFER, copyBuf);
  gl.bufferData(gl.ARRAY_BUFFER, copies.subarray(0, count), gl.DYNAMIC_DRAW);
  if (end > count) multiDraw?.upload(copies, end);
}

/** How many bits each round of a sort goes by, three of which are all 32. */
const DIGIT = 11, DIGITS = 2 ** DIGIT;

const _counts = new Uint32Array(DIGITS * 3);
let _keys = new Uint32Array(0), _otherKeys = new Uint32Array(0), _otherSlots = new Uint32Array(0);

/**
 * Put the first `count` slots in the order of the distance each has, the nearest first or the `farthest`. Those as far as each other stay
 * in the order they are in.
 */
export function sortByDistance(slots: Uint32Array, count: number, distances: Float32Array, farthest = false): void {
  if (count < 2) return;
  if (count > _keys.length) [_keys, _otherKeys, _otherSlots] = [0, 1, 2].map(() => new Uint32Array(count * 2));
  const bits = new Int32Array(distances.buffer, distances.byteOffset, distances.length), counts = _counts.fill(0), flip = farthest ? -1 : 0;
  for (let i = 0; i < count; i++) {
    // The bits of numbers are in the same order as they are, but for those under 0, which are the other way around
    const at = bits[slots[i]], key = ((at < 0 ? ~at : at | 0x80000000) ^ flip) >>> 0;
    _keys[i] = key;
    counts[key & DIGITS - 1]++;
    counts[DIGITS + (key >>> DIGIT & DIGITS - 1)]++;
    counts[DIGITS * 2 + (key >>> DIGIT * 2)]++;
  }
  let keys = _keys, otherKeys = _otherKeys, from = slots, to: Uint32Array = _otherSlots;
  for (let round = 0; round < 3; round++) {
    const first = round * DIGITS, shift = round * DIGIT;
    let total = 0;
    for (let i = first; i < first + DIGITS; i++) {
      const many = counts[i];
      counts[i] = total;
      total += many;
    }
    for (let i = 0; i < count; i++) {
      const at = counts[first + (keys[i] >>> shift & DIGITS - 1)]++;
      otherKeys[at] = keys[i];
      to[at] = from[i];
    }
    [keys, otherKeys] = [otherKeys, keys];
    [from, to] = [to, from];
  }
  slots.set(from.subarray(0, count));
}

/** Copies next to each other that share what `ids` has for their slots. */
export interface Group {
  id: number;
  first: number;
  count: number;
}

let _groupOf = new Uint32Array(0);

/** Write slots into `copies`, from `at` on, those with the same id next to each other and in the order the first of each comes up. */
export function groupCopies(slots: Uint32Array, count: number, ids: Uint32Array, copies: Uint32Array, at: number): Group[] {
  const groups: Group[] = [];
  for (let i = 0; i < count; i++) {
    const id = ids[slots[i]];
    if (id >= _groupOf.length) {
      const more = new Uint32Array(id * 2 + 64);
      more.set(_groupOf);
      _groupOf = more;
    }
    const known = _groupOf[id];
    if (known > 0) groups[known - 1].count++;
    else _groupOf[id] = groups.push({ id, first: 0, count: 1 });
  }
  for (const group of groups) {
    group.first = at;
    at += group.count;
    _groupOf[group.id] = group.first;
  }
  for (let i = 0; i < count; i++) copies[_groupOf[ids[slots[i]]]++] = slots[i];
  for (const { id } of groups) _groupOf[id] = 0;
  return groups;
}

// ─── Depth ───────────────────────────────────────────────────────────────────

/** Copies that a pass that draws depth draws together: of one shape, or of `many` that are drawn as the first is. */
export interface SolidBatch {
  solid: Solid;
  parts: ShapeCopies[];
  many: ManyDraws | null;
}

/** Whether a solid can be drawn with others of its layout. */
const isPlain = ({ picture, mesh, shape }: Solid): boolean => !picture && !mesh?.skin && shape.layout.ibo !== null;

let _slots = new Uint32Array(0), _copies = new Uint32Array(0);

/**
 * Put what is solid in each of some views together by how it is drawn, and upload it, for `drawSolids`. `list` writes the slots
 * in a view and gives how many there are, all of which have to have a solid.
 */
export function gatherSolids(inst: GlInstance, views: number, list: (into: Uint32Array, view: number) => number): SolidBatch[][] {
  const { looks, store: { count }, multiDraw } = inst, found: SolidBatch[][] = [];
  if (count > _slots.length) _slots = new Uint32Array(count * 2);
  if (MultiDraw.roomFor(count * views) > _copies.length) _copies = new Uint32Array(MultiDraw.roomFor(count * views * 2));
  let total = 0;
  for (let view = 0; view < views; view++) {
    const many = list(_slots, view), batches: SolidBatch[] = [];
    // The last of those of each layout, which are few
    const open: SolidBatch[] = [];
    for (const { id, first, count } of groupCopies(_slots, many, looks.solidIds, _copies, total)) {
      const solid = looks.solids.list[id];
      if (!solid) continue;
      const { shape, mode, unseen } = solid, part = { shape, first, count, look: 0 }, plain = multiDraw !== null && isPlain(solid);
      const along = plain && open.find(batch => batch.solid.mode === mode && batch.solid.unseen === unseen && MultiDraw.canJoin(batch.solid.shape, shape));
      if (along) along.parts.push(part);
      else {
        const batch = { solid, parts: [part], many: null };
        batches.push(batch);
        if (plain) open.push(batch);
      }
    }
    found.push(batches);
    total += many;
  }
  if (total === 0) return found;
  let end = total;
  multiDraw?.start();
  for (const batch of found.flat()) {
    if (!multiDraw || batch.parts.length === 1) continue;
    batch.many = multiDraw.take(batch.parts, _copies, end);
    end = batch.many.end;
  }
  uploadCopies(inst, _copies, total, end);
  return found;
}

/**
 * Draw the depth of what `gatherSolids` found in a view, where and as the main pass draws it.
 * `setView` gives each program that is used its uniforms, by where they are.
 */
export function drawSolids(
  inst: GlInstance, solids: SolidBatch[], programs: DepthPrograms, setView: (at: DepthProgram["at"]) => void,
): void {
  const { gl } = inst;
  let using: DepthProgram | null = null, unseen = 0;
  for (const holes of [false, true]) {
    for (const { solid: { shape, mesh, mode, picture, cutoff, unseen: hidden }, parts, many } of solids) {
      if (!!picture !== holes) continue;
      const together = many && programs.findMany(), program = together || programs.find(holes, !!mesh?.skin);
      if (!program) continue;
      if (program !== using) {
        gl.useProgram(program.program);
        setView(program.at);
        using = program;
      }
      if (hidden !== unseen) cullSide(gl, hidden);
      unseen = hidden;
      if (picture) {
        gl.bindTexture(gl.TEXTURE_2D, picture.tex);
        gl.uniform1f(program.at.u_alphaCutoff, cutoff);
      }
      if (together) inst.multiDraw?.draw(inst, shape, mode, many, program.at.copy_draws);
      else for (const { shape, first, count } of parts) drawCopies(inst, shape, mode, first, count);
    }
  }
  cullSide(gl, 0);
  gl.bindVertexArray(null);
}
