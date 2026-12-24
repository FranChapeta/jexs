/**
 * Collision detection and resolution.
 *
 * Pure functions operating on EntityStore Float64Array data. Any two shapes collide
 * as the solids they are drawn as (see shapes.ts), turned as they are; a mesh
 * collides by its triangles.
 */

import {
  EntityStore,
  STRIDE,
  F_TX, F_TY, F_TZ,
  F_SX, F_SY, F_SZ,
  F_QX, F_QY, F_QZ,
  F_VX,
  F_INV_MASS, F_RESTITUTION, F_FRICTION,
  F_FLAGS,
  FLAG_TRIGGER, FLAG_SLEEPING,
  SHAPE_RECT, SHAPE_CIRCLE, SHAPE_MESH,
  type EntityMeta,
} from "./EntityStore.js";
import type { Contact, PhysicsConfig } from "./nodes/Physics.js";
import { buildBvh, queryAabb, readTriangle } from "./Bvh.js";
import type { MeshEntry } from "./Mesh.js";
import { rotateVecByQuat } from "./quat.js";
import { findBody, findParent, push, readVelocity } from "./family.js";
import { makeSolid, readSolid, readBounds, reachAlong, touchSolids, type Solid, type Touch } from "./shapes.js";

// ─── Helpers ────────────────────────────────────────────────────────────────

/**
 * True when this entity should collide as a triangle mesh. An entity must explicitly
 * declare `type: "mesh"` to opt in: any other type with a mesh id renders the mesh but
 * collides as its own shape, as big as the mesh, which is much cheaper.
 */
export function usesMeshCollision(meta: EntityMeta): boolean {
  return meta.type === "mesh" && !!meta.meshId;
}

/**
 * Packed collision-group filter — true if either body's mask includes the
 * other's group. Replaces the `meta.mask.includes(meta.group)` string-array
 * scan with two bitmask ANDs over the shared `groupId`/`maskBits` arrays.
 */
export function maskAllows(store: EntityStore, sa: number, sb: number): boolean {
  return (store.maskBits[sa] & (1 << store.groupId[sb])) !== 0
      || (store.maskBits[sb] & (1 << store.groupId[sa])) !== 0;
}

/** Whether an entity fills the box its own fields give, unturned. */
function isUpright(store: EntityStore, slot: number): boolean {
  const d = store.data, b = slot * STRIDE;
  return d[b + F_QX] === 0 && d[b + F_QY] === 0 && d[b + F_QZ] === 0
    && store.meshIndex[slot] === -1 && findParent(store, slot) === -1;
}

const _velA = new Float64Array(3), _velB = new Float64Array(3);

// ─── Detection primitives ───────────────────────────────────────────────────

/** Check Z-axis overlap. Returns overlap amount, or 0 if both have zero depth (2D mode). */
function zOverlap(d: Float64Array, ba: number, bb: number): number {
  const az = d[ba + F_TZ], ad = d[ba + F_SZ];
  const bz = d[bb + F_TZ], bd = d[bb + F_SZ];
  if (ad === 0 && bd === 0) return 0;
  const adEff = ad || 0.01, bdEff = bd || 0.01;
  const oz = Math.min(az + adEff, bz + bdEff) - Math.max(az, bz);
  return oz > 0 ? oz : -1;
}

/** Two boxes that aren't turned. `plane` parts them within the xy plane. */
function rectVsRect(d: Float64Array, slotA: number, slotB: number, plane: boolean): Contact | null {
  const ba = slotA * STRIDE, bb = slotB * STRIDE;
  const ax = d[ba+F_TX], ay = d[ba+F_TY], aw = d[ba+F_SX], ah = d[ba+F_SY];
  const bx = d[bb+F_TX], by = d[bb+F_TY], bw = d[bb+F_SX], bh = d[bb+F_SY];

  const overlapX = Math.min(ax+aw, bx+bw) - Math.max(ax, bx);
  const overlapY = Math.min(ay+ah, by+bh) - Math.max(ay, by);
  if (overlapX <= 0 || overlapY <= 0) return null;

  const oz = zOverlap(d, ba, bb);
  if (oz < 0) return null;

  const acx = ax + aw/2, acy = ay + ah/2;
  const bcx = bx + bw/2, bcy = by + bh/2;

  if (!plane && oz > 0 && oz < overlapX && oz < overlapY) {
    const acz = d[ba+F_TZ] + (d[ba+F_SZ] || 0.01) / 2;
    const bcz = d[bb+F_TZ] + (d[bb+F_SZ] || 0.01) / 2;
    return { slotA, slotB, nx: 0, ny: 0, nz: acz < bcz ? 1 : -1, depth: oz, trigger: false };
  }
  if (overlapX < overlapY) {
    return { slotA, slotB, nx: acx < bcx ? 1 : -1, ny: 0, nz: 0, depth: overlapX, trigger: false };
  }
  return { slotA, slotB, nx: 0, ny: acy < bcy ? 1 : -1, nz: 0, depth: overlapY, trigger: false };
}

/**
 * Whether a flat entity is moving along its plane into a wall, both upright. They are
 * parted in that plane then: it would slip over or under the wall by its own thickness.
 */
function slidesInto(store: EntityStore, flat: number, wall: number): boolean {
  const shape = store.shapeType[wall];
  if (shape !== SHAPE_RECT && shape !== SHAPE_CIRCLE) return false;
  if (store.data[findBody(store, flat) * STRIDE + F_INV_MASS] === 0) return false;
  return readVelocity(store, flat, _velA)[2] === readVelocity(store, wall, _velB)[2];
}

// ─── Triangle-mesh collision (BVH) ──────────────────────────────────────────

const _triBuf = new Float32Array(9);
const _triCandidates: number[] = [];

/**
 * Lazy BVH build. The mesh entry holds positions + indices from `meshRegister`;
 * the BVH is built the first time collision queries it.
 */
export function ensureBvh(entry: MeshEntry): void {
  if (entry.bvh) return;
  if (!entry.positions) return;
  entry.bvh = buildBvh(entry.positions, entry.indices ?? null);
  entry.minTriEdge = computeMinTriEdge(entry.positions, entry.indices ?? null);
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

export function worldToMeshLocal(
  x: number, y: number, z: number,
  tx: number, ty: number, tz: number,
  sx: number, sy: number, sz: number,
  iqx: number, iqy: number, iqz: number, iqw: number,
): [number, number, number] {
  const rx = x - tx;
  const ry = y - ty;
  const rz = z - tz;
  const [ux, uy, uz] = rotateVecByQuat(rx, ry, rz, iqx, iqy, iqz, iqw);
  return [ux / sx, uy / sy, uz / sz];
}

const _face = makeSolid("face");
const _bounds = new Float64Array(6);
const _local = new Float64Array(6);

/**
 * How a solid touches a mesh, on the way out of the triangle it is deepest in. The
 * mesh's surface has a front, and the solid is only ever pushed out through that:
 * a triangle it is behind is passed over, unless its center went through it within
 * this step's `dt`.
 */
function touchMesh(store: EntityStore, slotM: number, slotO: number, solid: Solid, entry: MeshEntry, dt: number): Touch | null {
  ensureBvh(entry);
  if (!entry.bvh || !entry.positions) return null;

  const [tx, ty, tz, wsx, wsy, wsz, qx, qy, qz, qw] = store.getWorldTransform(slotM);
  const sx = wsx || 1e-6, sy = wsy || 1e-6, sz = wsz || 1e-6;
  // How far it went against the mesh in this step
  readVelocity(store, slotO, _velA);
  readVelocity(store, slotM, _velB);
  const [mx, my, mz] = [(_velA[0] - _velB[0]) * dt, (_velA[1] - _velB[1]) * dt, (_velA[2] - _velB[2]) * dt];
  const [cx, cy, cz] = solid.center;

  // The box around it, and where it came from, in the mesh's own space
  readBounds(store, slotO, _bounds);
  _local.fill(Infinity, 0, 3);
  _local.fill(-Infinity, 3);
  for (let i = 0; i < 8; i++) {
    const p = worldToMeshLocal(
      i & 1 ? Math.max(_bounds[3], cx - mx) : Math.min(_bounds[0], cx - mx),
      i & 2 ? Math.max(_bounds[4], cy - my) : Math.min(_bounds[1], cy - my),
      i & 4 ? Math.max(_bounds[5], cz - mz) : Math.min(_bounds[2], cz - mz),
      tx, ty, tz, sx, sy, sz, -qx, -qy, -qz, qw,
    );
    for (let k = 0; k < 3; k++) {
      _local[k] = Math.min(_local[k], p[k]);
      _local[k + 3] = Math.max(_local[k + 3], p[k]);
    }
  }
  _triCandidates.length = 0;
  queryAabb(entry.bvh, _local[0], _local[1], _local[2], _local[3], _local[4], _local[5], _triCandidates);

  const mirrored = sx * sy * sz < 0;
  let best: Touch | null = null;
  // On a mesh's edge every way out may be a little back from its triangle: the least so then
  let aside: Touch | null = null, leastBack = -0.5;
  for (const triangle of _triCandidates) {
    readTriangle(entry.positions, entry.indices ?? null, triangle, _triBuf);
    const v = _face.corners, c = _face.center.fill(0);
    for (let i = 0; i < 9; i += 3) {
      const [x, y, z] = rotateVecByQuat(_triBuf[i] * sx, _triBuf[i + 1] * sy, _triBuf[i + 2] * sz, qx, qy, qz, qw);
      v[i] = x + tx; v[i + 1] = y + ty; v[i + 2] = z + tz;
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
    let found: Touch | null;
    if (height < 0 && height - rise >= 0 && crosses(cx - c[0], cy - c[1], cz - c[2], mx, my, mz, height / rise, nx, ny, nz)) {
      found = { nx, ny, nz, depth: under };
    } else {
      found = touchSolids(_face, solid, false);
      if (!found) continue;
      const forward = found.nx * nx + found.ny * ny + found.nz * nz;
      if (forward < -1e-6) {
        // Straight back from in front, it is as near to the other side: turn it round
        if (forward > leastBack) { leastBack = forward; aside = { ...found }; }
        if (height < 0 || forward > -0.999) continue;
        found = { nx, ny, nz, depth: under };
      }
    }
    if (!best || found.depth > best.depth) best = { ...found };
  }
  return best ?? aside;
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

/** How two entities touch, or null. Two meshes touch as the boxes around them. */
export function detectCollision(
  store: EntityStore, slotA: number, slotB: number, dt: number,
): Contact | null {
  const d = store.data;
  const trigger = !!((d[slotA * STRIDE + F_FLAGS] | d[slotB * STRIDE + F_FLAGS]) & FLAG_TRIGGER);
  const shapeA = store.shapeType[slotA], shapeB = store.shapeType[slotB];

  if ((shapeA === SHAPE_MESH) !== (shapeB === SHAPE_MESH)) {
    const [mesh, other, sign] = shapeA === SHAPE_MESH ? [slotA, slotB, 1] : [slotB, slotA, -1];
    const meshId = store.meta[mesh]?.meshId;
    const entry = meshId ? store.meshes.get(meshId) : undefined;
    if (entry) {
      const t = touchMesh(store, mesh, other, readSolid(store, other, _solidB), entry, dt);
      return t && { slotA, slotB, nx: t.nx * sign, ny: t.ny * sign, nz: t.nz * sign, depth: t.depth, trigger };
    }
  }

  if (shapeA === SHAPE_RECT && shapeB === SHAPE_RECT && isUpright(store, slotA) && isUpright(store, slotB)) {
    const flatA = d[slotA * STRIDE + F_SZ] === 0, flatB = d[slotB * STRIDE + F_SZ] === 0;
    const plane = flatA !== flatB && (flatA ? slidesInto(store, slotA, slotB) : slidesInto(store, slotB, slotA));
    const c = rectVsRect(d, slotA, slotB, plane);
    if (c) c.trigger = trigger;
    return c;
  }

  const a = readSolid(store, slotA, _solidA), b = readSolid(store, slotB, _solidB);
  let plane = a.flat && b.flat;
  if (a.flat !== b.flat && a.axes[8] === 1 && b.axes[8] === 1
    && (a.flat ? slidesInto(store, slotA, slotB) : slidesInto(store, slotB, slotA))) {
    if (Math.abs(a.center[2] - b.center[2]) >= a.half[2] + b.half[2]) return null;
    plane = true;
  }
  const t = touchSolids(a, b, plane);
  return t && { slotA, slotB, nx: t.nx, ny: t.ny, nz: t.nz, depth: t.depth, trigger };
}

/** Part two entities along their contact, and turn what speed they meet at into a bounce and friction. */
export function resolveCollision(store: EntityStore, { slotA, slotB, nx, ny, nz, depth }: Contact, config?: PhysicsConfig): void {
  const d = store.data;
  const bodyA = findBody(store, slotA), bodyB = findBody(store, slotB);
  const ba = slotA * STRIDE, bb = slotB * STRIDE;
  const invA = d[bodyA * STRIDE + F_INV_MASS], invB = d[bodyB * STRIDE + F_INV_MASS];
  const totalInv = invA + invB;
  if (totalInv === 0) return;

  if (invA > 0) wakeBody(store, bodyA);
  if (invB > 0) wakeBody(store, bodyB);

  /** Push both by `size` along (x, y, z), each its share, A against it and B with it. */
  const part = (field: typeof F_TX | typeof F_VX, size: number, x: number, y: number, z: number) => {
    if (invA > 0) push(store, bodyA, field, -size * x * invA, -size * y * invA, -size * z * invA);
    if (invB > 0) push(store, bodyB, field, size * x * invB, size * y * invB, size * z * invB);
  };
  part(F_TX, depth / totalInv, nx, ny, nz);

  const [vax, vay, vaz] = readVelocity(store, slotA, _velA), [vbx, vby, vbz] = readVelocity(store, slotB, _velB);
  if ((invA === 0 || invB === 0) && config) {
    // On a floor, a body that lands slowly comes to rest
    const [gx, gy, gz = 0] = config.gravity;
    const gLen = Math.sqrt(gx*gx + gy*gy + gz*gz);
    if (gLen > 0 && Math.abs(gx * nx + gy * ny + gz * nz) / gLen > 0.5) {
      const vn = invA > 0 ? vax*nx + vay*ny + vaz*nz : vbx*nx + vby*ny + vbz*nz;
      if (Math.abs(vn) < 2.0) {
        push(store, invA > 0 ? bodyA : bodyB, F_VX, -vn * nx, -vn * ny, -vn * nz);
        return;
      }
    }
  }

  const dvx = vbx-vax, dvy = vby-vay, dvz = vbz-vaz;
  const relN = dvx*nx + dvy*ny + dvz*nz;
  if (relN > 0) return;

  const e = Math.min(d[ba+F_RESTITUTION], d[bb+F_RESTITUTION]);
  const j = -(1+e) * relN / totalInv;
  part(F_VX, j, nx, ny, nz);

  const tvx = dvx - relN*nx, tvy = dvy - relN*ny, tvz = dvz - relN*nz;
  const tLen = Math.sqrt(tvx*tvx + tvy*tvy + tvz*tvz);
  if (tLen > 0.001) {
    const mu = Math.sqrt(d[ba+F_FRICTION] * d[bb+F_FRICTION]);
    part(F_VX, Math.max(-j*mu, -tLen / totalInv), tvx/tLen, tvy/tLen, tvz/tLen);
  }
}

/** Sleep motion threshold — bodies with motion below this are considered at rest. */
const SLEEP_MOTION_THRESHOLD = 0.25;

/** Wake a sleeping body (clear sleep flag + counters). */
export function wakeBody(store: EntityStore, slot: number): void {
  const b = slot * STRIDE;
  if (store.data[b + F_FLAGS] & FLAG_SLEEPING) {
    store.data[b + F_FLAGS] &= ~FLAG_SLEEPING;
    store.motion[slot] = SLEEP_MOTION_THRESHOLD * 2; // above threshold so it doesn't immediately re-sleep
    store.sleepFrames[slot] = 0;
  }
}
