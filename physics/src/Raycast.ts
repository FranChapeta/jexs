/**
 * Ray-casting primitives and EntityStore ray queries.
 *
 * Lives in core/ so both server (Physics) and client (GL) can use it.
 * No WebGL or rendering dependencies.
 */

import { EntityStore, STRIDE, F_FLAGS, FLAG_VISIBLE } from "./EntityStore.js";
import { raycastBvh } from "./Bvh.js";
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

export interface RayHit {
  id: string;
  slot: number;
  distance: number;
  /** Where the ray hit, `[x, y, z]`. */
  point: [number, number, number];
}

/**
 * Cast a ray against all visible entities in an EntityStore.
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
    const b = i * STRIDE;
    if (!(d[b + F_FLAGS] & FLAG_VISIBLE)) continue;
    const meta = store.meta[i];
    if (!meta) continue;

    if (maskGroups && !maskGroups.has(meta.group)) continue;

    // Mesh entity: an exact triangle hit, by descending the BVH with the ray in
    // the mesh's local space. Its direction is scaled with it, not normalized
    // again, so a distance along it is one along the world ray.
    if (meta.meshId) {
      const entry = store.meshes.get(meta.meshId);
      if (entry && entry.positions) {
        ensureBvh(entry);
        const [tx, ty, tz, wsx, wsy, wsz, qx, qy, qz, qw] = store.getWorldTransform(i);
        const sx = wsx || 1e-6, sy = wsy || 1e-6, sz = wsz || 1e-6;
        const [lox, loy, loz] = worldToMeshLocal(ox, oy, oz, tx, ty, tz, sx, sy, sz, -qx, -qy, -qz, qw);
        const [ldx, ldy, ldz] = worldToMeshLocal(dx, dy, dz, 0, 0, 0, sx, sy, sz, -qx, -qy, -qz, qw);
        const out = { t: Infinity };
        const triHit = raycastBvh(
          entry.bvh!, entry.positions, entry.indices ?? null,
          lox, loy, loz, ldx, ldy, ldz, Infinity, out,
        );
        if (triHit < 0) continue;
        hits.push({
          id: meta.id, slot: i, distance: out.t,
          point: [ox + dx * out.t, oy + dy * out.t, oz + dz * out.t],
        });
        continue;
      }
    }

    const [x, y, z, w, h, depth] = store.getBox(i);
    const t = rayAABB(ox, oy, oz, dx, dy, dz, x, y, z, x + w, y + h, z + (depth || 0.01));
    if (t < 0) continue;

    hits.push({
      id: meta.id,
      slot: i,
      distance: t,
      point: [ox + dx * t, oy + dy * t, oz + dz * t],
    });
  }

  hits.sort((a, b) => a.distance - b.distance);
  return hits;
}
