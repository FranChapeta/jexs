/**
 * How an entity with a parent moves in the world. What it has as its own of its place and velocity
 * is its parent's to scale and turn; its row, contacts, gravity and rays are the world's.
 */
import {
  EntityStore, STRIDE, F_QX, F_SX, F_FLAGS, FLAG_PHYSICS, MOTION, M_VX, M_INV_MASS,
} from "./EntityStore.js";
import { rotateVecByQuat } from "./quat.js";

/** Whether an entity is a body that can be moved. */
export const isMovable = (store: EntityStore, slot: number): boolean =>
  store.motion[slot * MOTION + M_INV_MASS] > 0 && (store.rows[slot * STRIDE + F_FLAGS] & FLAG_PHYSICS) !== 0;

/**
 * The body that moves when `slot` is pushed: itself, or for an immovable child of a
 * moving body, that body. Such a child is part of its parent, like a shield it holds.
 */
export function findBody(store: EntityStore, slot: number): number {
  for (let i = slot; i !== -1; i = store.parents[i]) if (isMovable(store, i)) return i;
  return slot;
}

/** Whether two entities belong together, so never collide: one carries the other, or one body carries both. */
export function isFamily(store: EntityStore, slotA: number, slotB: number): boolean {
  const { parents } = store;
  if (parents[slotA] === -1 && parents[slotB] === -1) return false;
  if (findBody(store, slotA) === findBody(store, slotB)) return true;
  for (let i = parents[slotA]; i !== -1; i = parents[i]) if (i === slotB) return true;
  for (let i = parents[slotB]; i !== -1; i = parents[i]) if (i === slotA) return true;
  return false;
}

/** Turn a vector of the world, in place, into one that what an entity has as its own is in. */
export function toOwn(store: EntityStore, slot: number, v: Float64Array): Float64Array {
  const parent = store.parents[slot];
  if (parent === -1) return v;
  const d = store.rows, s = parent * STRIDE + F_SX, q = parent * STRIDE + F_QX;
  const [x, y, z] = rotateVecByQuat(v[0], v[1], v[2], -d[q], -d[q + 1], -d[q + 2], d[q + 3]);
  v[0] = x / (d[s] || 1); v[1] = y / (d[s + 1] || 1); v[2] = z / (d[s + 2] || 1);
  return v;
}

/** Turn a vector of an entity's own, in place, into one of the world. */
export function toWorld(store: EntityStore, slot: number, v: Float64Array): Float64Array {
  const parent = store.parents[slot];
  if (parent === -1) return v;
  const d = store.rows, s = parent * STRIDE + F_SX, q = parent * STRIDE + F_QX;
  v.set(rotateVecByQuat(v[0] * d[s], v[1] * d[s + 1], v[2] * d[s + 2], d[q], d[q + 1], d[q + 2], d[q + 3]));
  return v;
}

const _step = new Float64Array(3);

/** Move an entity by a vector of the world. */
export function pushPlace(store: EntityStore, slot: number, x: number, y: number, z: number): void {
  _step[0] = x; _step[1] = y; _step[2] = z;
  toOwn(store, slot, _step);
  const own = store.ownNumbers(slot), b = store.ownBase(slot);
  own[b] += _step[0]; own[b + 1] += _step[1]; own[b + 2] += _step[2];
  store.place(slot, false);
}

/** Add a vector of the world to an entity's velocity. */
export function pushSpeed(store: EntityStore, slot: number, x: number, y: number, z: number): void {
  _step[0] = x; _step[1] = y; _step[2] = z;
  toOwn(store, slot, _step);
  const v = slot * MOTION + M_VX;
  for (let k = 0; k < 3; k++) store.motion[v + k] += _step[k];
}

const _carried = new Float64Array(3);

/** Read an entity's velocity in the world into `out`: its own, and that of the bodies that carry it. */
export function readVelocity(store: EntityStore, slot: number, out: Float64Array): Float64Array {
  const { motion, parents } = store, v = slot * MOTION + M_VX;
  out[0] = motion[v]; out[1] = motion[v + 1]; out[2] = motion[v + 2];
  if (parents[slot] === -1) return out;
  toWorld(store, slot, out);
  for (let i = parents[slot]; i !== -1; i = parents[i]) {
    if (!isMovable(store, i)) continue;
    for (let k = 0; k < 3; k++) _carried[k] = motion[i * MOTION + M_VX + k];
    toWorld(store, i, _carried);
    for (let k = 0; k < 3; k++) out[k] += _carried[k];
  }
  return out;
}
