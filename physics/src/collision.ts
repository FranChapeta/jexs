/**
 * Collision detection.
 *
 * Pure functions operating on the rows of an EntityStore. Any two shapes collide
 * as the solids they are drawn as (see shapes.ts), turned as they are; a mesh
 * collides by its triangles. What a contact does to them is the solver's (solver.ts).
 */

import {
  EntityStore,
  STRIDE,
  F_TX, F_TY, F_TZ,
  F_SX, F_SY, F_SZ,
  F_QX, F_QY, F_QZ,
  F_QW, F_FLAGS, FLAG_TRIGGER,
  MOTION, M_INV_MASS,
  SHAPE_RECT, SHAPE_CIRCLE, SHAPE_MESH,
} from "./EntityStore.js";
import type { Contact } from "./nodes/Physics.js";
import { buildBvh, queryAabb, readTriangle } from "./Bvh.js";
import type { BVH, MeshEntry, Triangles } from "./Mesh.js";
import { rotateInto, rotateVecByQuat } from "./quat.js";
import { findBody, readVelocity } from "./family.js";
import { isWalker, liftWalker } from "./walkers.js";
import { addPoints, thin, type ContactPoint } from "./manifold.js";
import { makeSolid, put3, readSolid, readSolidBounds, reachAlong, restsOn, touchSolids, type Solid, type Touch } from "./shapes.js";

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Whether the mask of either body includes the group of the other. */
export function maskAllows(store: EntityStore, sa: number, sb: number): boolean {
  return (store.maskBits[sa] & (1 << store.groupId[sb])) !== 0
      || (store.maskBits[sb] & (1 << store.groupId[sa])) !== 0;
}

/** Whether an entity fills the box its own fields give, unturned. */
function isUpright(store: EntityStore, slot: number): boolean {
  const d = store.rows, b = slot * STRIDE;
  return d[b + F_QX] === 0 && d[b + F_QY] === 0 && d[b + F_QZ] === 0
    && store.meshIndex[slot] === -1 && store.parents[slot] === -1;
}

const _velA = new Float64Array(3), _velB = new Float64Array(3);

// ─── Detection primitives ───────────────────────────────────────────────────

/** Check Z-axis overlap. Returns overlap amount, or 0 if both have zero depth (2D mode). */
function zOverlap(d: Float32Array, ba: number, bb: number): number {
  const az = d[ba + F_TZ], ad = d[ba + F_SZ];
  const bz = d[bb + F_TZ], bd = d[bb + F_SZ];
  if (ad === 0 && bd === 0) return 0;
  const adEff = ad || 0.01, bdEff = bd || 0.01;
  const oz = Math.min(az + adEff, bz + bdEff) - Math.max(az, bz);
  return oz > 0 ? oz : -1;
}

/** Two boxes that aren't turned. `plane` parts them within the xy plane. */
function rectVsRect(d: Float32Array, slotA: number, slotB: number, plane: boolean, near: number): Contact | null {
  const ba = slotA * STRIDE, bb = slotB * STRIDE;
  const ax = d[ba+F_TX], ay = d[ba+F_TY], aw = d[ba+F_SX], ah = d[ba+F_SY];
  const bx = d[bb+F_TX], by = d[bb+F_TY], bw = d[bb+F_SX], bh = d[bb+F_SY];

  const overlapX = Math.min(ax+aw, bx+bw) - Math.max(ax, bx);
  const overlapY = Math.min(ay+ah, by+bh) - Math.max(ay, by);
  if (Math.min(overlapX, overlapY) <= -near || Math.max(overlapX, overlapY) <= 0) return null;

  const oz = zOverlap(d, ba, bb);
  if (oz < 0) return null;

  const acx = ax + aw/2, acy = ay + ah/2;
  const bcx = bx + bw/2, bcy = by + bh/2;

  if (!plane && oz > 0 && oz < overlapX && oz < overlapY) {
    const acz = d[ba+F_TZ] + (d[ba+F_SZ] || 0.01) / 2;
    const bcz = d[bb+F_TZ] + (d[bb+F_SZ] || 0.01) / 2;
    return { slotA, slotB, nx: 0, ny: 0, nz: acz < bcz ? 1 : -1, depth: oz, trigger: false, points: [] };
  }
  if (overlapX < overlapY) {
    return { slotA, slotB, nx: acx < bcx ? 1 : -1, ny: 0, nz: 0, depth: overlapX, trigger: false, points: [] };
  }
  return { slotA, slotB, nx: 0, ny: acy < bcy ? 1 : -1, nz: 0, depth: overlapY, trigger: false, points: [] };
}

/**
 * Whether a flat entity is moving along its plane into a wall, both upright. They are
 * parted in that plane then: it would slip over or under the wall by its own thickness.
 */
function slidesInto(store: EntityStore, flat: number, wall: number): boolean {
  const shape = store.shapeType[wall];
  if (shape !== SHAPE_RECT && shape !== SHAPE_CIRCLE) return false;
  if (store.motion[findBody(store, flat) * MOTION + M_INV_MASS] === 0) return false;
  return readVelocity(store, flat, _velA)[2] === readVelocity(store, wall, _velB)[2];
}

// ─── Triangle-mesh collision (BVH) ──────────────────────────────────────────

const _triBuf = new Float32Array(9);
const _triCandidates: number[] = [];

const NONE: Triangles = { positions: new Float32Array(0) };

/** The triangles of a mesh, wherever they are. None if a renderer had them and is gone. */
export function readTriangles({ bvh, positions, indices, restore }: MeshEntry): Triangles {
  return bvh ?? (positions ? { positions, indices } : restore?.() ?? NONE);
}

/** The tree of a mesh's triangles, built the first time something has to do with them. */
export function findBvh(entry: MeshEntry): BVH {
  if (entry.bvh) return entry.bvh;
  const { positions, indices = null } = readTriangles(entry);
  entry.minTriEdge = computeMinTriEdge(positions, indices);
  return entry.bvh = buildBvh(positions, indices);
}

/**
 * Shortest triangle edge in mesh-local space — used as a tunneling threshold:
 * a body moving faster than this distance per step against a mesh face can skip
 * over it entirely, so the narrowphase falls back to sub-stepping.
 */
function computeMinTriEdge(
  positions: Float32Array,
  indices: Uint16Array | Uint32Array | null,
): number {
  const triCount = indices ? indices.length / 3 : positions.length / 9;
  let minSq = Infinity;
  for (let t = 0; t < triCount; t++) {
    const i0 = indices ? indices[t * 3]     : t * 3;
    const i1 = indices ? indices[t * 3 + 1] : t * 3 + 1;
    const i2 = indices ? indices[t * 3 + 2] : t * 3 + 2;
    const ax = positions[i0 * 3], ay = positions[i0 * 3 + 1], az = positions[i0 * 3 + 2];
    const bx = positions[i1 * 3], by = positions[i1 * 3 + 1], bz = positions[i1 * 3 + 2];
    const cx = positions[i2 * 3], cy = positions[i2 * 3 + 1], cz = positions[i2 * 3 + 2];
    const e0 = (bx-ax)*(bx-ax) + (by-ay)*(by-ay) + (bz-az)*(bz-az);
    const e1 = (cx-bx)*(cx-bx) + (cy-by)*(cy-by) + (cz-bz)*(cz-bz);
    const e2 = (ax-cx)*(ax-cx) + (ay-cy)*(ay-cy) + (az-cz)*(az-cz);
    if (e0 > 0 && e0 < minSq) minSq = e0;
    if (e1 > 0 && e1 < minSq) minSq = e1;
    if (e2 > 0 && e2 < minSq) minSq = e2;
  }
  return minSq === Infinity ? 0 : Math.sqrt(minSq);
}

/** Write a point of the world to `out` as one in the space of a mesh there, turned back by the last four. */
export function worldToMeshLocal(
  out: Float64Array,
  x: number, y: number, z: number,
  tx: number, ty: number, tz: number,
  sx: number, sy: number, sz: number,
  iqx: number, iqy: number, iqz: number, iqw: number,
): void {
  rotateInto(out, x - tx, y - ty, z - tz, iqx, iqy, iqz, iqw);
  out[0] /= sx; out[1] /= sy; out[2] /= sz;
}

/** A triangle a solid touches, and how. */
interface Leaf extends Touch { corners: Float64Array; center: Float64Array; front: boolean }
/** Those of the last mesh, the first `_leafCount` of ones that are written over. */
const _leaves: Leaf[] = [];
let _leafCount = 0;

const _face = makeSolid("face");
const _bounds = new Float64Array(6);
const _local = new Float64Array(6);
const _turned = new Float64Array(3);
/** Straight out of the triangle that is looked at. */
const _out: Touch = { nx: 0, ny: 0, nz: 0, depth: 0 };

/** How much further than a solid needs it is known what of a mesh is there, of its own size. */
const ROOM = 0.5;
/** After how many times a solid is looked at again whose room was too small to be worth it. */
const CRAMPED = 16;
/** How many pairs of a solid and a mesh have their room kept. */
const MOST_ROOMS = 4096;

/** A box around a solid, in the space of a mesh, that none of its triangles is in. */
interface Room {
  bvh: BVH;
  box: Float64Array;
  /** How many times more it isn't worth finding it again. */
  wait: number;
}
const _rooms = new WeakMap<EntityStore, Map<number, Room>>();

/** Whether `_local` is within a room. */
function isWithin({ box }: Room): boolean {
  return _local[0] > box[0] && _local[1] > box[1] && _local[2] > box[2] && _local[3] < box[3] && _local[4] < box[4] && _local[5] < box[5];
}

/**
 * Find how much room there is around `_local`, which no triangle is in: a larger box, less on the
 * sides where one is. Each of those is beyond a side of `_local`, so it can always be left out.
 */
function findRoom(bvh: BVH, room: Room): void {
  const { box } = room, l = _local, most = ROOM * Math.max(l[3] - l[0], l[4] - l[1], l[5] - l[2]);
  for (let k = 0; k < 3; k++) { box[k] = l[k] - most; box[k + 3] = l[k + 3] + most; }
  _triCandidates.length = 0;
  queryAabb(bvh, box[0], box[1], box[2], box[3], box[4], box[5], _triCandidates);
  for (let i = 0; i < _triCandidates.length; i++) {
    readTriangle(bvh.positions, bvh.indices, _triCandidates[i], _triBuf);
    if (isOutside(_triBuf, box)) continue;
    let side = 0, at = 0, widest = -1;
    for (let k = 0; k < 3; k++) {
      const high = Math.max(_triBuf[k], _triBuf[k + 3], _triBuf[k + 6]), low = Math.min(_triBuf[k], _triBuf[k + 3], _triBuf[k + 6]);
      if (l[k] - high > widest) { widest = l[k] - high; side = k; at = high; }
      if (low - l[k + 3] > widest) { widest = low - l[k + 3]; side = k + 3; at = low; }
    }
    box[side] = at;
  }
  // One that it is out of by the next step costs more than it saves
  let least = Infinity;
  for (let k = 0; k < 3; k++) least = Math.min(least, l[k] - box[k], box[k + 3] - l[k + 3]);
  room.wait = least < most * 0.05 ? CRAMPED : 0;
}

/** The room of a solid beside a mesh, as it was last found. */
function openRoom(store: EntityStore, mesh: number, other: number, bvh: BVH): Room {
  let rooms = _rooms.get(store);
  if (!rooms) _rooms.set(store, rooms = new Map());
  const key = other * 0x100000 + mesh;
  let room = rooms.get(key);
  if (!room) {
    if (rooms.size >= MOST_ROOMS) rooms.clear();
    rooms.set(key, room = { bvh, box: new Float64Array(6), wait: 0 });
  } else if (room.bvh !== bvh) {
    room.bvh = bvh;
    room.box.fill(0);
    room.wait = 0;
  }
  return room;
}

/** The solid that was last read to be compared with a mesh, and how fast it went. */
const _solidM = makeSolid(), _velM = new Float64Array(3);

/**
 * How the solid of an entity touches a mesh, on the way out of the triangle it is deepest in. The
 * mesh's surface has a front, and the solid is only ever pushed out through that:
 * a triangle it is behind is passed over, unless its center went through it within
 * this step's `dt`. Every triangle it touches is left in `_leaves`, and the solid in `_solidM`,
 * which is read already when it is `again` that of the last call.
 */
function touchMesh(store: EntityStore, slotM: number, slotO: number, trigger: boolean, entry: MeshEntry, dt: number, again: boolean): Touch | null {
  if (!again) {
    readTouching(store, slotO, _solidM, trigger);
    // What a walker steps over isn't in its way, so its own box ends above that
    readSolidBounds(_solidM, _bounds);
    readVelocity(store, slotO, _velM);
  }
  // How far it went against the mesh in this step
  readVelocity(store, slotM, _velB);
  return touchFaces(store, slotM, slotO, _solidM, entry, (_velM[0] - _velB[0]) * dt, (_velM[1] - _velB[1]) * dt, (_velM[2] - _velB[2]) * dt);
}

/** How deep a solid that doesn't move is in the triangles of a mesh, or 0. */
export function touchTriangles(store: EntityStore, slotM: number, solid: Solid, entry: MeshEntry): number {
  readSolidBounds(solid, _bounds);
  return touchFaces(store, slotM, -1, solid, entry, 0, 0, 0)?.depth ?? 0;
}

/** Whether a triangle is beyond one of the sides of a box. */
function isOutside(t: Float32Array, box: Float64Array): boolean {
  for (let k = 0; k < 3; k++) {
    if (Math.max(t[k], t[k + 3], t[k + 6]) < box[k] || Math.min(t[k], t[k + 3], t[k + 6]) > box[k + 3]) return true;
  }
  return false;
}

/** The same for a solid that went by (mx, my, mz) and is in the box of `_bounds`. It is that of `slotO`, or of nothing in the store at -1. */
function touchFaces(store: EntityStore, slotM: number, slotO: number, solid: Solid, entry: MeshEntry, mx: number, my: number, mz: number): Touch | null {
  _leafCount = 0;
  const bvh = findBvh(entry);

  const d = store.rows, b = slotM * STRIDE, tx = d[b + F_TX], ty = d[b + F_TY], tz = d[b + F_TZ];
  const qx = d[b + F_QX], qy = d[b + F_QY], qz = d[b + F_QZ], qw = d[b + F_QW];
  const sx = d[b + F_SX] || 1e-6, sy = d[b + F_SY] || 1e-6, sz = d[b + F_SZ] || 1e-6;
  const cx = solid.center[0], cy = solid.center[1], cz = solid.center[2];

  // The box around it, and where it came from, in the mesh's own space
  _local.fill(Infinity, 0, 3);
  _local.fill(-Infinity, 3);
  for (let i = 0; i < 8; i++) {
    rotateInto(
      _turned,
      (i & 1 ? Math.max(_bounds[3], cx - mx) : Math.min(_bounds[0], cx - mx)) - tx,
      (i & 2 ? Math.max(_bounds[4], cy - my) : Math.min(_bounds[1], cy - my)) - ty,
      (i & 4 ? Math.max(_bounds[5], cz - mz) : Math.min(_bounds[2], cz - mz)) - tz,
      -qx, -qy, -qz, qw,
    );
    for (let k = 0; k < 3; k++) {
      const at = _turned[k] / (k === 0 ? sx : k === 1 ? sy : sz);
      if (at < _local[k]) _local[k] = at;
      if (at > _local[k + 3]) _local[k + 3] = at;
    }
  }
  const room = slotO === -1 ? null : openRoom(store, slotM, slotO, bvh);
  if (room && isWithin(room)) return null;
  _triCandidates.length = 0;
  queryAabb(bvh, _local[0], _local[1], _local[2], _local[3], _local[4], _local[5], _triCandidates);

  const mirrored = sx * sy * sz < 0;
  let best: Touch | null = null;
  // On a mesh's edge every way out may be a little back from its triangle: the least so then
  let aside: Touch | null = null, leastBack = -0.5;
  let isFree = true;
  for (let at = 0; at < _triCandidates.length; at++) {
    readTriangle(bvh.positions, bvh.indices, _triCandidates[at], _triBuf);
    if (isOutside(_triBuf, _local)) continue;
    isFree = false;
    const v = _face.corners, c = _face.center.fill(0);
    for (let i = 0; i < 9; i += 3) {
      rotateInto(_turned, _triBuf[i] * sx, _triBuf[i + 1] * sy, _triBuf[i + 2] * sz, qx, qy, qz, qw);
      v[i] = _turned[0] + tx; v[i + 1] = _turned[1] + ty; v[i + 2] = _turned[2] + tz;
      for (let k = 0; k < 3; k++) c[k] += v[i + k] / 3;
    }
    for (let i = 0; i < 9; i++) v[i] -= c[i % 3];

    const ux = v[3] - v[0], uy = v[4] - v[1], uz = v[5] - v[2];
    const wx = v[6] - v[0], wy = v[7] - v[1], wz = v[8] - v[2];
    let nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
    const area = (mirrored ? -1 : 1) * Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (area === 0) continue;
    nx /= area; ny /= area; nz /= area;

    // How high its center is over the front, and its lowest point
    const height = (cx - c[0]) * nx + (cy - c[1]) * ny + (cz - c[2]) * nz;
    const under = reachAlong(solid, -nx, -ny, -nz) - height;
    if (under <= 0) continue;

    const rise = mx * nx + my * ny + mz * nz;
    _out.nx = nx; _out.ny = ny; _out.nz = nz; _out.depth = under;
    let found: Touch | null;
    if (height < 0 && height - rise >= 0 && crosses(cx - c[0], cy - c[1], cz - c[2], mx, my, mz, height / rise, nx, ny, nz)) {
      found = _out;
    } else if (solid.kind !== "box" && restsOn(_face, solid, nx, ny, nz, height, under)) {
      found = _out;
    } else {
      found = touchSolids(_face, solid, false, 0, _out);
      if (!found) continue;
      const forward = found.nx * nx + found.ny * ny + found.nz * nz;
      if (forward < -1e-6) {
        // Straight back from in front, it is as near to the other side: turn it round
        if (forward > leastBack) { leastBack = forward; aside = { ...found }; }
        if (height < 0 || forward > -0.999) continue;
        found = _out;
      }
    }
    const { depth } = found, front = found.nx * nx + found.ny * ny + found.nz * nz > 0.999;
    const leaf = _leaves[_leafCount] ??= { nx: 0, ny: 0, nz: 0, depth: 0, corners: new Float64Array(9), center: new Float64Array(3), front };
    _leafCount++;
    leaf.nx = found.nx; leaf.ny = found.ny; leaf.nz = found.nz; leaf.depth = depth; leaf.front = front;
    for (let i = 0; i < 9; i++) leaf.corners[i] = v[i];
    put3(leaf.center, 0, c);
    if (!best || depth > best.depth) best = leaf;
  }
  if (room && isFree) {
    if (room.wait > 0) room.wait--;
    else findRoom(bvh, room);
  }
  return best ?? aside;
}

/**
 * Where a solid touches the mesh `touchMesh` found it to, deepest in as `best` says.
 * It lies on every triangle that faces the way it is pushed out, and is held by the
 * front of any other; the sides of those, which lie within the surface, are nothing to it.
 */
function readMeshPoints(solid: Solid, best: Touch, sign: number): ContactPoint[] {
  const points: ContactPoint[] = [], ways: Touch[] = [best];
  for (let i = 0; i < _leafCount; i++) {
    const { nx, ny, nz, front } = _leaves[i];
    if (front && !ways.some(w => w.nx * nx + w.ny * ny + w.nz * nz > 0.98)) ways.push({ nx, ny, nz, depth: 0 });
  }
  for (const way of ways) {
    const from = points.length;
    for (let i = 0; i < _leafCount; i++) {
      const leaf = _leaves[i];
      const alike = leaf.nx * way.nx + leaf.ny * way.ny + leaf.nz * way.nz > 0.98;
      if (!alike || !(leaf === best || leaf.front)) continue;
      _face.corners.set(leaf.corners);
      _face.center.set(leaf.center);
      addPoints(_face, solid, leaf, false, points);
    }
    if (points.length === from) {
      const back = best.depth / 2, reach = reachAlong(solid, -best.nx, -best.ny, -best.nz) - back;
      const [x, y, z] = solid.center;
      const { nx, ny, nz, depth } = best;
      points.push({ nx, ny, nz, depth, x: x - nx * reach, y: y - ny * reach, z: z - nz * reach });
    }
    thin(points, from);
  }
  if (sign < 0) for (const p of points) { p.nx = -p.nx; p.ny = -p.ny; p.nz = -p.nz; }
  return points;
}

/** Whether a point that moved by (mx, my, mz) to (x, y, z) went through `_face`, whose plane it was in the fraction `t` before the end. */
function crosses(x: number, y: number, z: number, mx: number, my: number, mz: number, t: number, nx: number, ny: number, nz: number): boolean {
  const v = _face.corners;
  let left = false, right = false;
  for (let i = 0; i < 9; i += 3) {
    const j = (i + 3) % 9;
    const ex = v[j] - v[i], ey = v[j + 1] - v[i + 1], ez = v[j + 2] - v[i + 2];
    const px = x - mx * t - v[i], py = y - my * t - v[i + 1], pz = z - mz * t - v[i + 2];
    const side = (ey * pz - ez * py) * nx + (ez * px - ex * pz) * ny + (ex * py - ey * px) * nz;
    if (side > 0) left = true;
    if (side < 0) right = true;
  }
  return !(left && right);
}

// ─── Public API ─────────────────────────────────────────────────────────────

const _solidA = makeSolid(), _solidB = makeSolid();

/** Read the solid an entity collides as. One that walks steps over what is low, but a trigger is told of all of it. */
function readTouching(store: EntityStore, slot: number, out: Solid, trigger: boolean): Solid {
  readSolid(store, slot, out);
  return !trigger && isWalker(store, slot) ? liftWalker(store, slot, out) : out;
}

/**
 * How two entities touch, or null. Two meshes touch as the boxes around them. Ones less
 * than `near` apart count too, with a depth less than nothing, unless either is a mesh.
 * `again` tells that the last call was for the same body beside another mesh, and that nothing of it changed since.
 */
export function detectCollision(
  store: EntityStore, slotA: number, slotB: number, dt: number, near = 0, again = false,
): Contact | null {
  const d = store.rows;
  const trigger = !!((d[slotA * STRIDE + F_FLAGS] | d[slotB * STRIDE + F_FLAGS]) & FLAG_TRIGGER);
  const shapeA = store.shapeType[slotA], shapeB = store.shapeType[slotB];

  if ((shapeA === SHAPE_MESH) !== (shapeB === SHAPE_MESH)) {
    const sign = shapeA === SHAPE_MESH ? 1 : -1, mesh = sign > 0 ? slotA : slotB, other = sign > 0 ? slotB : slotA;
    const entry = store.findTriangles(mesh);
    if (entry) {
      const t = touchMesh(store, mesh, other, trigger, entry, dt, again);
      if (!t) return null;
      const points = trigger ? [] : readMeshPoints(_solidM, t, sign);
      return { slotA, slotB, nx: t.nx * sign, ny: t.ny * sign, nz: t.nz * sign, depth: t.depth, trigger, points };
    }
  }

  if (shapeA === SHAPE_RECT && shapeB === SHAPE_RECT && isUpright(store, slotA) && isUpright(store, slotB)
    && (trigger || !isWalker(store, slotA) && !isWalker(store, slotB))) {
    const flatA = d[slotA * STRIDE + F_SZ] === 0, flatB = d[slotB * STRIDE + F_SZ] === 0;
    const plane = flatA !== flatB && (flatA ? slidesInto(store, slotA, slotB) : slidesInto(store, slotB, slotA));
    const c = rectVsRect(d, slotA, slotB, plane, near);
    if (c) c.trigger = trigger;
    if (c && !trigger) addPoints(readSolid(store, slotA, _solidA), readSolid(store, slotB, _solidB), c, plane || (flatA && flatB), c.points);
    return c;
  }

  const a = readTouching(store, slotA, _solidA, trigger), b = readTouching(store, slotB, _solidB, trigger);
  let plane = a.flat && b.flat;
  if (a.flat !== b.flat && a.axes[8] === 1 && b.axes[8] === 1
    && (a.flat ? slidesInto(store, slotA, slotB) : slidesInto(store, slotB, slotA))) {
    if (Math.abs(a.center[2] - b.center[2]) >= a.half[2] + b.half[2]) return null;
    plane = true;
  }
  const t = touchSolids(a, b, plane, near), points: ContactPoint[] = [];
  if (t && !trigger) addPoints(a, b, t, plane, points);
  return t && { slotA, slotB, nx: t.nx, ny: t.ny, nz: t.nz, depth: t.depth, trigger, points };
}
