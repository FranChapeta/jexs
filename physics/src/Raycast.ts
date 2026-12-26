/**
 * Ray-casting primitives and EntityStore ray queries.
 *
 * Lives in core/ so both server (Physics) and client (GL) can use it.
 * No WebGL or rendering dependencies.
 */

import { EntityStore, STRIDE, F_TX, F_FLAGS, FLAG_PHYSICS, FLAG_VISIBLE } from "./EntityStore.js";
import type { Bounds, Triangles } from "./Mesh.js";
import { raycastBvh, rayTriangle, readTriangle } from "./Bvh.js";
import { FLAT_DEPTH, makeSolid, raySolid, readSolid } from "./shapes.js";
import { findBvh, worldToMeshLocal } from "./collision.js";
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
}

/** Whether a ray doesn't come near an entity: it is past the ball around all that the entity can be turned to. */
function isPast(
  store: EntityStore, slot: number, bounds: Bounds | undefined,
  ox: number, oy: number, oz: number,
  dx: number, dy: number, dz: number,
): boolean {
  const own = !bounds && !store.meta[slot]?.parent, t = own ? store.data : store.getWorldTransform(slot), b = own ? slot * STRIDE + F_TX : 0;
  // From the start of the ray to the middle of the ball. A shape turns about its middle, and a mesh about where it is placed
  let x = t[b] - ox, y = t[b + 1] - oy, z = t[b + 2] - oz, w = t[b + 3], h = t[b + 4], depth = t[b + 5];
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
  const meshId = store.meta[slot]?.meshId, entry = meshId ? store.meshes.get(meshId) : undefined;
  const skin = entry?.skin, pose = skin ? findPose(store, slot, skin.bones, false) : null;
  if (isPast(store, slot, skin && pose ? findPosedBounds(pose, skin) : entry?.bounds, ox, oy, oz, dx, dy, dz)) return -1;
  if (!entry) return raySolid(readSolid(store, slot, _solid), ox, oy, oz, dx, dy, dz);

  // Descend the mesh's BVH with the ray in the mesh's local space. Its direction is
  // scaled with it, not normalized again, so a distance along it is one along the
  // world ray.
  const [tx, ty, tz, wsx, wsy, wsz, qx, qy, qz, qw] = store.getWorldTransform(slot);
  const sx = wsx || 1e-6, sy = wsy || 1e-6, sz = wsz || 1e-6;
  const [lox, loy, loz] = worldToMeshLocal(ox, oy, oz, tx, ty, tz, sx, sy, sz, -qx, -qy, -qz, qw);
  const [ldx, ldy, ldz] = worldToMeshLocal(dx, dy, dz, 0, 0, 0, sx, sy, sz, -qx, -qy, -qz, qw);
  if (skin && pose) return rayTriangles(bendTriangles(entry, skin, pose), lox, loy, loz, ldx, ldy, ldz);
  const bvh = findBvh(entry), out = { t: Infinity };
  const hit = raycastBvh(bvh, bvh.positions, bvh.indices, lox, loy, loz, ldx, ldy, ldz, Infinity, out);
  return hit < 0 ? -1 : out.t;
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
  const d = store.data;

  for (let i = 0; i < store.count; i++) {
    const flags = d[i * STRIDE + F_FLAGS];
    if (!(flags & FLAG_VISIBLE)) continue;
    const meta = store.meta[i];
    if (!meta || meta.model) continue;
    const slot = meta.owner === undefined ? i : store.slot(meta.owner), of = store.meta[slot] ?? meta;
    if (maskGroups && !maskGroups.has(of.group)) continue;
    if ((meta.type === "light" || meta.type === "pivot") && !(flags & FLAG_PHYSICS)) continue;

    const t = rayEntity(store, i, ox, oy, oz, dx, dy, dz);
    if (t < 0) continue;
    const hit: RayHit = { id: of.id, slot, distance: t, point: [ox + dx * t, oy + dy * t, oz + dz * t] };
    if (meta.owner === undefined) hits.push(hit);
    else if (t < (byOwner.get(of.id)?.distance ?? Infinity)) byOwner.set(of.id, hit);
  }

  hits.push(...byOwner.values());
  hits.sort((a, b) => a.distance - b.distance);
  return hits;
}
