/**
 * Ray-casting primitives and EntityStore ray queries.
 *
 * Lives in core/ so both server (Physics) and client (GL) can use it.
 * No WebGL or rendering dependencies.
 */

import { EntityStore, STRIDE, F_FLAGS, FLAG_PHYSICS, FLAG_VISIBLE } from "./EntityStore.js";
import { raycastBvh } from "./Bvh.js";
import { makeSolid, raySolid, readSolid } from "./shapes.js";
import { ensureBvh, worldToMeshLocal } from "./collision.js";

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

/**
 * How far along a ray it meets an entity, or -1: what it is drawn as, a mesh by its
 * triangles. A distance is counted in lengths of (dx, dy, dz).
 */
export function rayEntity(
  store: EntityStore, slot: number,
  ox: number, oy: number, oz: number,
  dx: number, dy: number, dz: number,
): number {
  const meshId = store.meta[slot]?.meshId, entry = meshId ? store.meshes.get(meshId) : undefined;
  if (!entry) return raySolid(readSolid(store, slot, _solid), ox, oy, oz, dx, dy, dz);

  // Descend the mesh's BVH with the ray in the mesh's local space. Its direction is
  // scaled with it, not normalized again, so a distance along it is one along the
  // world ray.
  ensureBvh(entry);
  const [tx, ty, tz, wsx, wsy, wsz, qx, qy, qz, qw] = store.getWorldTransform(slot);
  const sx = wsx || 1e-6, sy = wsy || 1e-6, sz = wsz || 1e-6;
  const [lox, loy, loz] = worldToMeshLocal(ox, oy, oz, tx, ty, tz, sx, sy, sz, -qx, -qy, -qz, qw);
  const [ldx, ldy, ldz] = worldToMeshLocal(dx, dy, dz, 0, 0, 0, sx, sy, sz, -qx, -qy, -qz, qw);
  const out = { t: Infinity };
  const hit = raycastBvh(entry.bvh!, entry.positions, entry.indices ?? null, lox, loy, loz, ldx, ldy, ldz, Infinity, out);
  return hit < 0 ? -1 : out.t;
}

/**
 * Cast a ray against all visible entities in an EntityStore. A light or a pivot is
 * nothing to hit, unless it is a body.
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
  const hits: RayHit[] = [];
  const d = store.data;

  for (let i = 0; i < store.count; i++) {
    const flags = d[i * STRIDE + F_FLAGS];
    if (!(flags & FLAG_VISIBLE)) continue;
    const meta = store.meta[i];
    if (!meta || (maskGroups && !maskGroups.has(meta.group))) continue;
    if ((meta.type === "light" || meta.type === "pivot") && !(flags & FLAG_PHYSICS)) continue;

    const t = rayEntity(store, i, ox, oy, oz, dx, dy, dz);
    if (t >= 0) hits.push({ id: meta.id, slot: i, distance: t, point: [ox + dx * t, oy + dy * t, oz + dz * t] });
  }

  hits.sort((a, b) => a.distance - b.distance);
  return hits;
}
