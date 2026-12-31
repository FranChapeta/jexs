/**
 * Ray-casting primitives and EntityStore ray queries.
 *
 * Lives in core/ so both server (Physics) and client (GL) can use it.
 * No WebGL or rendering dependencies.
 */

import { EntityStore, STRIDE, F_QX, F_QY, F_QZ, F_QW, F_SX, F_SY, F_SZ, F_FLAGS, FLAG_PHYSICS, FLAG_VISIBLE, SHAPE_MESH } from "./EntityStore.js";
import type { Bounds, Triangles } from "./Mesh.js";
import { raycastBvh, rayTriangle, readTriangle } from "./Bvh.js";
import { FLAT_DEPTH, makeSolid, raySolid, readNormal, readSolid } from "./shapes.js";
import { findBvh, worldToMeshLocal } from "./collision.js";
import { rotateInto } from "./quat.js";
import { bendTriangles, findPose, findPosedBounds } from "./skeleton.js";

// ─── Ray-AABB intersection ──────────────────────────────────────────────────

/** Ray-AABB intersection (slab method). Returns distance or -1 if no hit. */
export function rayAABB(
  ox: number, oy: number, oz: number,
  dx: number, dy: number, dz: number,
  minX: number, minY: number, minZ: number,
  maxX: number, maxY: number, maxZ: number,
): number {
  let tmin = -Infinity, tmax = Infinity;
  if (Math.abs(dx) > 1e-10) {
    let t1 = (minX - ox) / dx, t2 = (maxX - ox) / dx;
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
    tmin = Math.max(tmin, t1); tmax = Math.min(tmax, t2);
  } else if (ox < minX || ox > maxX) return -1;
  if (Math.abs(dy) > 1e-10) {
    let t1 = (minY - oy) / dy, t2 = (maxY - oy) / dy;
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
    tmin = Math.max(tmin, t1); tmax = Math.min(tmax, t2);
  } else if (oy < minY || oy > maxY) return -1;
  if (Math.abs(dz) > 1e-10) {
    let t1 = (minZ - oz) / dz, t2 = (maxZ - oz) / dz;
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
    tmin = Math.max(tmin, t1); tmax = Math.min(tmax, t2);
  } else if (oz < minZ || oz > maxZ) return -1;
  if (tmin > tmax || tmax < 0) return -1;
  return tmin >= 0 ? tmin : tmax;
}

// ─── Store-level ray query ──────────────────────────────────────────────────

const _solid = makeSolid();

export interface RayHit {
  id: string;
  slot: number;
  distance: number;
  /** Where the ray hit, `[x, y, z]`. */
  point: [number, number, number];
  /** Which part of the entity it hit, by its name in it, if it wasn't the entity itself. */
  part?: string;
  /** Which way what it hit faces there, for a body. */
  normal?: [number, number, number];
}

/** Whether a ray doesn't come near an entity: it is past the ball around all that the entity can be turned to. */
function isPast(
  store: EntityStore, slot: number, bounds: Bounds | undefined,
  ox: number, oy: number, oz: number,
  dx: number, dy: number, dz: number,
): boolean {
  const t = store.rows, b = slot * STRIDE;
  // From the start of the ray to the middle of the ball. A shape turns about its middle, and a mesh about where it is placed
  let x = t[b] - ox, y = t[b + 1] - oy, z = t[b + 2] - oz, w = t[b + F_SX], h = t[b + F_SY], depth = t[b + F_SZ];
  if (bounds) {
    const { min, max } = bounds;
    w *= Math.max(Math.abs(min[0]), Math.abs(max[0]));
    h *= Math.max(Math.abs(min[1]), Math.abs(max[1]));
    depth *= Math.max(Math.abs(min[2]), Math.abs(max[2]));
  } else {
    w /= 2; h /= 2; depth /= 2;
    x += w; y += h; z += depth;
  }
  // A little more than it reaches, for what is flat to have its depth and rounding to change nothing
  const reach = Math.sqrt(w * w + h * h + depth * depth) * 1.001 + 2 * FLAT_DEPTH, reach2 = reach * reach;
  if (x * dx + y * dy + z * dz < 0 && x * x + y * y + z * z > reach2) return true;
  const cx = y * dz - z * dy, cy = z * dx - x * dz, cz = x * dy - y * dx;
  return cx * cx + cy * cy + cz * cz > reach2 * (dx * dx + dy * dy + dz * dz);
}

const _triangle = new Float32Array(9);

/** The least distance along a ray to any of these triangles, or -1. */
function rayTriangles({ positions, indices }: Triangles, ox: number, oy: number, oz: number, dx: number, dy: number, dz: number): number {
  const count = (indices ? indices.length : positions.length / 3) / 3, c = _triangle;
  let nearest = Infinity;
  for (let i = 0; i < count; i++) {
    readTriangle(positions, indices, i, c);
    const t = rayTriangle(ox, oy, oz, dx, dy, dz, c[0], c[1], c[2], c[3], c[4], c[5], c[6], c[7], c[8]);
    if (t >= 0 && t < nearest) nearest = t;
  }
  return nearest === Infinity ? -1 : nearest;
}

/**
 * How far along a ray it meets an entity, or -1: what it is drawn as, a mesh by its
 * triangles, bent as it is. A distance is counted in lengths of (dx, dy, dz).
 */
export function rayEntity(
  store: EntityStore, slot: number,
  ox: number, oy: number, oz: number,
  dx: number, dy: number, dz: number,
): number {
  const entry = store.findMesh(slot);
  const skin = entry?.skin, pose = skin ? findPose(store, slot, skin.bones) : null;
  if (isPast(store, slot, skin && pose ? findPosedBounds(pose, skin) : entry?.bounds, ox, oy, oz, dx, dy, dz)) return -1;
  if (!entry) return raySolid(readSolid(store, slot, _solid), ox, oy, oz, dx, dy, dz);

  // Descend the mesh's BVH with the ray in the mesh's local space. Its direction is
  // scaled with it, not normalized again, so a distance along it is one along the
  // world ray.
  const d = store.rows, b = slot * STRIDE, tx = d[b], ty = d[b + 1], tz = d[b + 2];
  const qx = d[b + F_QX], qy = d[b + F_QY], qz = d[b + F_QZ], qw = d[b + F_QW];
  const sx = d[b + F_SX] || 1e-6, sy = d[b + F_SY] || 1e-6, sz = d[b + F_SZ] || 1e-6;
  worldToMeshLocal(_own, ox, oy, oz, tx, ty, tz, sx, sy, sz, -qx, -qy, -qz, qw);
  worldToMeshLocal(_way, dx, dy, dz, 0, 0, 0, sx, sy, sz, -qx, -qy, -qz, qw);
  const lox = _own[0], loy = _own[1], loz = _own[2], ldx = _way[0], ldy = _way[1], ldz = _way[2];
  if (skin && pose) return rayTriangles(bendTriangles(entry, skin, pose), lox, loy, loz, ldx, ldy, ldz);
  const bvh = findBvh(entry), out = { t: Infinity };
  const hit = raycastBvh(bvh, bvh.positions, bvh.indices, lox, loy, loz, ldx, ldy, ldz, Infinity, out);
  return hit < 0 ? -1 : out.t;
}

/** Where a ray meets a body: how far along it, in lengths of its direction, and which way the body faces there. And the `z` it began at, for one through a flat world. */
export interface BodyHit { t: number; nx: number; ny: number; nz: number; z?: number }

const _near = { t: 0 }, _normal = new Float64Array(3), _own = new Float64Array(3), _way = new Float64Array(3);

/**
 * Whether a ray meets a body, as what it collides as, within `far`, and how in `out`. From within a body that is
 * not a mesh it doesn't. With `oz` not a number the ray goes through the middle of its depth, as in a flat world.
 */
export function rayBody(
  store: EntityStore, slot: number,
  ox: number, oy: number, oz: number,
  dx: number, dy: number, dz: number,
  far: number, out: BodyHit,
): boolean {
  const entry = store.shapeType[slot] === SHAPE_MESH ? store.findTriangles(slot) : undefined;
  if (!entry) {
    const s = readSolid(store, slot, _solid);
    if (oz !== oz) oz = s.center[2];
    const t = raySolid(s, ox, oy, oz, dx, dy, dz, true);
    if (t < 0 || t > far) return false;
    readNormal(s, ox + dx * t, oy + dy * t, oz + dz * t, _normal);
    out.t = t; out.z = oz; out.nx = _normal[0]; out.ny = _normal[1]; out.nz = _normal[2];
    return true;
  }
  const d = store.rows, b = slot * STRIDE, tx = d[b], ty = d[b + 1], tz = d[b + 2];
  if (oz !== oz) oz = tz;
  const qx = d[b + F_QX], qy = d[b + F_QY], qz = d[b + F_QZ], qw = d[b + F_QW];
  const sx = d[b + F_SX] || 1e-6, sy = d[b + F_SY] || 1e-6, sz = d[b + F_SZ] || 1e-6;
  worldToMeshLocal(_own, ox, oy, oz, tx, ty, tz, sx, sy, sz, -qx, -qy, -qz, qw);
  worldToMeshLocal(_way, dx, dy, dz, 0, 0, 0, sx, sy, sz, -qx, -qy, -qz, qw);
  const bvh = findBvh(entry), hit = raycastBvh(bvh, bvh.positions, bvh.indices, _own[0], _own[1], _own[2], _way[0], _way[1], _way[2], far, _near);
  if (hit < 0) return false;
  const c = _triangle;
  readTriangle(bvh.positions, bvh.indices, hit, c);
  const ux = c[3] - c[0], uy = c[4] - c[1], uz = c[5] - c[2], wx = c[6] - c[0], wy = c[7] - c[1], wz = c[8] - c[2];
  // A mesh that isn't as large every way has its normals turned the other way than its sides
  const nx = (uy * wz - uz * wy) / sx, ny = (uz * wx - ux * wz) / sy, nz = (ux * wy - uy * wx) / sz;
  const size = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
  rotateInto(_normal, nx / size, ny / size, nz / size, qx, qy, qz, qw);
  out.nx = _normal[0]; out.ny = _normal[1]; out.nz = _normal[2];
  out.t = _near.t; out.z = oz;
  return true;
}

/**
 * Cast a ray against all visible entities in an EntityStore. A light or a pivot is
 * nothing to hit, unless it is a body. What hits a part of an entity hits that entity.
 * Returns hits sorted by distance (nearest first).
 *
 * @param maskGroups - If provided, only entities whose group is in this set are tested.
 */
export function raycastStore(
  store: EntityStore,
  ox: number, oy: number, oz: number,
  dx: number, dy: number, dz: number,
  maskGroups?: Set<string> | null,
): RayHit[] {
  // A new array per call: the hits are handed to the template, which may store
  // them, so the next raycast must not reuse the same array.
  const hits: RayHit[] = [], byOwner = new Map<string, RayHit>();
  const d = store.rows;

  for (let i = 0; i < store.count; i++) {
    const flags = d[i * STRIDE + F_FLAGS];
    if (!(flags & FLAG_VISIBLE)) continue;
    const meta = store.meta[i];
    if (!meta || meta.model) continue;
    const slot = meta.owner === undefined ? i : store.slot(meta.owner), of = store.meta[slot] ?? meta;
    if (maskGroups && !maskGroups.has(of.group)) continue;
    // Nor is what a model collides as where nothing of it is drawn
    if ((meta.type === "light" || meta.type === "pivot") && (!(flags & FLAG_PHYSICS) || meta.owner !== undefined)) continue;

    const t = rayEntity(store, i, ox, oy, oz, dx, dy, dz);
    if (t < 0) continue;
    const hit: RayHit = { id: of.id, slot, distance: t, point: [ox + dx * t, oy + dy * t, oz + dz * t] };
    if (meta.owner === undefined) { hits.push(hit); continue; }
    hit.part = meta.id.slice(of.id.length + 1);
    if (t < (byOwner.get(of.id)?.distance ?? Infinity)) byOwner.set(of.id, hit);
  }

  hits.push(...byOwner.values());
  hits.sort((a, b) => a.distance - b.distance);
  return hits;
}
