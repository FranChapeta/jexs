/**
 * How an entity with a parent moves in the world. Its translation and velocity are
 * its parent's to scale and turn; contacts, gravity and rays are the world's.
 */
import {
  EntityStore, STRIDE, F_TX, F_VX, F_INV_MASS, F_FLAGS, FLAG_PHYSICS,
} from "./EntityStore.js";
import { rotateVecByQuat } from "./quat.js";

/** The slot of an entity's parent, or -1. */
export function findParent(store: EntityStore, slot: number): number {
  const parent = store.meta[slot]?.parent;
  return parent ? store.slot(parent) : -1;
}

/**
 * The body that moves when `slot` is pushed: itself, or for an immovable child of a
 * moving body, that body. Such a child is part of its parent, like a shield it holds.
 */
export function findBody(store: EntityStore, slot: number): number {
  for (let i = slot; i !== -1; i = findParent(store, i)) {
    const b = i * STRIDE;
    if (store.data[b + F_INV_MASS] > 0 && store.data[b + F_FLAGS] & FLAG_PHYSICS) return i;
  }
  return slot;
}

/** Whether two entities belong together, so never collide: one carries the other, or one body carries both. */
export function isFamily(store: EntityStore, slotA: number, slotB: number): boolean {
  if (!store.meta[slotA]?.parent && !store.meta[slotB]?.parent) return false;
  if (findBody(store, slotA) === findBody(store, slotB)) return true;
  for (const [slot, other] of [[slotA, slotB], [slotB, slotA]]) {
    for (let i = findParent(store, slot); i !== -1; i = findParent(store, i)) if (i === other) return true;
  }
  return false;
}

/** Turn a vector of the world, in place, into one an entity's own fields are in. */
export function toOwn(store: EntityStore, slot: number, v: Float64Array): Float64Array {
  const parent = findParent(store, slot);
  if (parent === -1) return v;
  const [, , , sx, sy, sz, qx, qy, qz, qw] = store.getWorldTransform(parent);
  const [x, y, z] = rotateVecByQuat(v[0], v[1], v[2], -qx, -qy, -qz, qw);
  v[0] = x / (sx || 1); v[1] = y / (sy || 1); v[2] = z / (sz || 1);
  return v;
}

/** Turn a vector of an entity's own fields, in place, into one of the world. */
export function toWorld(store: EntityStore, slot: number, v: Float64Array): Float64Array {
  const parent = findParent(store, slot);
  if (parent === -1) return v;
  const [, , , sx, sy, sz, qx, qy, qz, qw] = store.getWorldTransform(parent);
  v.set(rotateVecByQuat(v[0] * sx, v[1] * sy, v[2] * sz, qx, qy, qz, qw));
  return v;
}

const _step = new Float64Array(3);

/** Add a vector of the world to an entity's translation (`F_TX`) or velocity (`F_VX`). */
export function push(store: EntityStore, slot: number, field: typeof F_TX | typeof F_VX, x: number, y: number, z: number): void {
  _step[0] = x; _step[1] = y; _step[2] = z;
  toOwn(store, slot, _step);
  const b = slot * STRIDE + field;
  for (let k = 0; k < 3; k++) store.data[b + k] += _step[k];
}

const _carried = new Float64Array(3);

/** Read an entity's velocity in the world into `out`: its own, and that of the bodies that carry it. */
export function readVelocity(store: EntityStore, slot: number, out: Float64Array): Float64Array {
  const d = store.data, v = slot * STRIDE + F_VX;
  out[0] = d[v]; out[1] = d[v + 1]; out[2] = d[v + 2];
  if (!store.meta[slot]?.parent) return out;
  toWorld(store, slot, out);
  for (let i = findParent(store, slot); i !== -1; i = findParent(store, i)) {
    const b = i * STRIDE;
    if (d[b + F_INV_MASS] === 0 || !(d[b + F_FLAGS] & FLAG_PHYSICS)) continue;
    for (let k = 0; k < 3; k++) _carried[k] = d[b + F_VX + k];
    toWorld(store, i, _carried);
    for (let k = 0; k < 3; k++) out[k] += _carried[k];
  }
  return out;
}
