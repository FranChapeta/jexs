/**
 * What the solver knows of the bodies it moves: where the center of their mass is, how
 * hard they are to move and to turn, and how fast they do both. They are read from the
 * store once a step, solved here in the world's own axes, and written back.
 */
import {
  EntityStore, STRIDE, F_TX, F_SX, F_VX, F_WX, F_QX, F_INV_MASS, F_MOVE_X, F_MOVE_Y, F_FLAGS,
  FLAG_PHYSICS, FLAG_SLEEPING, FLAG_FIXED_ROTATION,
} from "./EntityStore.js";
import { rotateVecByQuat } from "./quat.js";
import { findBody, findParent, push, readVelocity } from "./family.js";
import { makeSolid, readKind, readSolid, type SolidKind } from "./shapes.js";

// ─── Mass ───────────────────────────────────────────────────────────────────

/** How spread out a solid's mass is along each of its axes: its variance, of its half size squared. */
const SPREAD: Record<SolidKind, readonly [number, number, number]> = {
  box: [1 / 3, 1 / 3, 1 / 3],
  cylinder: [1 / 4, 1 / 4, 1 / 3],
  sphere: [1 / 5, 1 / 5, 1 / 5],
  cone: [3 / 20, 3 / 20, 3 / 20],
  ramp: [1 / 3, 2 / 9, 2 / 9],
  triangle: [1 / 6, 2 / 9, 1 / 3],
  face: [0, 0, 0],
};

/** Where a solid's mass is centered from the middle of its box, of its half size. */
const CENTER: Record<SolidKind, readonly [number, number, number]> = {
  box: [0, 0, 0],
  cylinder: [0, 0, 0],
  sphere: [0, 0, 0],
  cone: [0, 0, -1 / 2],
  ramp: [0, -1 / 3, -1 / 3],
  triangle: [0, 1 / 3, 0],
  face: [0, 0, 0],
};

const _solid = makeSolid();
const _size = new Float64Array(3), _mid = new Float64Array(3);

/** Set `_size` to half an entity's size, without its parent's, and `_mid` to the middle of its box from what it turns about. */
function readSize(store: EntityStore, slot: number): SolidKind {
  const d = store.data, b = slot * STRIDE + F_SX, id = store.meta[slot]?.meshId;
  const bounds = id ? store.meshes.get(id)?.bounds : undefined;
  for (let k = 0; k < 3; k++) {
    const scale = d[b + k];
    _size[k] = Math.abs(scale) / 2 * (bounds ? bounds.max[k] - bounds.min[k] : 1);
    _mid[k] = bounds ? scale * (bounds.min[k] + bounds.max[k]) / 2 : 0;
  }
  return readKind(store.shapeType[slot], _size[2] === 0);
}

/** Turn an entity about the center of its mass by (x, y, z), an axis as long as the angle in radians, in its parent's axes. */
function turnOwn(store: EntityStore, slot: number, x: number, y: number, z: number): void {
  const angle = Math.sqrt(x * x + y * y + z * z);
  if (angle === 0) return;
  const d = store.data, b = slot * STRIDE, q = b + F_QX;
  const qx = d[q], qy = d[q + 1], qz = d[q + 2], qw = d[q + 3];
  const s = Math.sin(angle / 2) / angle, w = Math.cos(angle / 2);
  x *= s; y *= s; z *= s;
  let nx = w * qx + x * qw + y * qz - z * qy;
  let ny = w * qy - x * qz + y * qw + z * qx;
  let nz = w * qz + x * qy - y * qx + z * qw;
  let nw = w * qw - x * qx - y * qy - z * qz;
  const len = Math.sqrt(nx * nx + ny * ny + nz * nz + nw * nw);
  d[q] = nx /= len; d[q + 1] = ny /= len; d[q + 2] = nz /= len; d[q + 3] = nw /= len;

  const center = CENTER[readSize(store, slot)];
  const cx = _mid[0] + center[0] * _size[0], cy = _mid[1] + center[1] * _size[1], cz = _mid[2] + center[2] * _size[2];
  if (cx !== 0 || cy !== 0 || cz !== 0) {
    const from = rotateVecByQuat(cx, cy, cz, qx, qy, qz, qw), to = rotateVecByQuat(cx, cy, cz, nx, ny, nz, nw);
    for (let k = 0; k < 3; k++) d[b + F_TX + k] += from[k] - to[k];
  }
  store.invalidateWorldTransform(slot);
}

/** Turn a body on for `dt` by its own spin. What turns freely keeps its angular momentum, so one that isn't round wobbles. */
export function spinOn(store: EntityStore, slot: number, dt: number, plane: boolean): void {
  const d = store.data, w = slot * STRIDE + F_WX, q = slot * STRIDE + F_QX;
  const x = d[w], y = d[w + 1], z = d[w + 2];
  if (x === 0 && y === 0 && z === 0) return;
  if (plane || (x === 0 && y === 0 && d[q] === 0 && d[q + 1] === 0)) { turnOwn(store, slot, x * dt, y * dt, z * dt); return; }

  const spread = SPREAD[readSize(store, slot)];
  const vx = spread[0] * _size[0] ** 2, vy = spread[1] * _size[1] ** 2, vz = spread[2] * _size[2] ** 2;
  const ix = vy + vz, iy = vx + vz, iz = vx + vy;
  const own = rotateVecByQuat(x, y, z, -d[q], -d[q + 1], -d[q + 2], d[q + 3]);
  const momentum = rotateVecByQuat(own[0] * ix, own[1] * iy, own[2] * iz, d[q], d[q + 1], d[q + 2], d[q + 3]);
  turnOwn(store, slot, x * dt, y * dt, z * dt);
  if (ix === 0 || iy === 0 || iz === 0 || vz === 0) return;
  const after = rotateVecByQuat(...momentum, -d[q], -d[q + 1], -d[q + 2], d[q + 3]);
  d.set(rotateVecByQuat(after[0] / ix, after[1] / iy, after[2] / iz, d[q], d[q + 1], d[q + 2], d[q + 3]), w);
}

/** Turn a vector of the world into one in the axes of an entity's parent, which its spin is in. */
function toParentAxes(store: EntityStore, slot: number, v: Float64Array, back = false): Float64Array {
  const parent = findParent(store, slot);
  if (parent === -1) return v;
  const wt = store.getWorldTransform(parent), way = back ? 1 : -1;
  v.set(rotateVecByQuat(v[0], v[1], v[2], way * wt[6], way * wt[7], way * wt[8], wt[9]));
  return v;
}

// ─── The bodies being solved ────────────────────────────────────────────────

/** Numbers kept per body. */
export const BODY = 28;
/** The center of its mass. */
export const B_X = 0;
/** Its velocity and spin as they are solved, and what they were before. */
export const B_V = 3, B_W = 6, B_V0 = 9, B_W0 = 12;
/** How easily it is moved, and along each axis by friction, which a body that drives itself resists. */
export const B_INV = 15, B_GRIP = 16;
/** How easily it is turned: the xx, xy, xz, yy, yz and zz of its inverse inertia. */
export const B_TURN = 19;
/** How far it reaches from its center. */
export const B_REACH = 25;

/** The bodies of the step, the first one being the immovable world. */
export let bodies = new Float64Array(BODY * 64);
let _slots: number[] = [];
let _indexes = new Int32Array(0);
let _plane = false;

/** Start a step without any body. With `plane` they turn only in the xy plane. */
export function openBodies(store: EntityStore, plane: boolean): void {
  for (const slot of _slots) if (slot >= 0 && slot < _indexes.length) _indexes[slot] = 0;
  if (_indexes.length < store.count) _indexes = new Int32Array(store.count * 2);
  _slots = [-1];
  _plane = plane;
  bodies.fill(0, 0, BODY);
}

/** The slot of a body, -1 for the world. */
export const slotAt = (body: number): number => _slots[body];
/** The body of a slot, 0 if it wasn't read in. */
export const bodyAt = (slot: number): number => _indexes[slot];

/** How far the smallest of the bodies that move reaches. */
export function leastReach(): number {
  let least = Infinity;
  for (let i = BODY; i < _slots.length * BODY; i += BODY) if (bodies[i + B_INV] > 0) least = Math.min(least, bodies[i + B_REACH]);
  return least;
}

/** One number for two slots, in this order. */
export const pairKey = (a: number, b: number): number => a * 0x100000 + b;

const _v = new Float64Array(3), _w = new Float64Array(3), _at = new Float64Array(3);

/** Read into `out` the center of a solid's mass. */
function readCenter(s: typeof _solid, out: Float64Array): void {
  const c = CENTER[s.kind], m = s.axes;
  const x = c[0] * s.half[0], y = c[1] * s.half[1], z = c[2] * s.half[2];
  for (let k = 0; k < 3; k++) out[k] = s.center[k] + m[k] * x + m[k + 3] * y + m[k + 6] * z;
}

/** Where the center of an entity's mass is in the world. */
export function findCenter(store: EntityStore, slot: number): number[] {
  readCenter(readSolid(store, slot, _solid), _at);
  return [..._at];
}

/** The body that moves when `slot` is pushed, read in if it wasn't yet. */
export function useBody(store: EntityStore, slot: number): number {
  const body = findBody(store, slot);
  if (_indexes[body] > 0) return _indexes[body];
  const index = _slots.length, i = index * BODY, d = store.data, b = body * STRIDE;
  _slots.push(body);
  _indexes[body] = index;
  if (bodies.length < i + BODY) {
    const more = new Float64Array(bodies.length * 2);
    more.set(bodies);
    bodies = more;
  }

  const o = bodies, s = readSolid(store, body, _solid);
  readCenter(s, _at);
  readVelocity(store, body, _v);
  for (let k = 0; k < 3; k++) _w[k] = d[b + F_WX + k];
  toParentAxes(store, body, _w, true);
  const [x, y, z] = _at;
  // One carried by a body that turns goes round with it
  for (let up = findParent(store, body); up !== -1; up = findParent(store, up)) {
    const u = up * STRIDE;
    if (d[u + F_INV_MASS] === 0 || !(d[u + F_FLAGS] & FLAG_PHYSICS)) continue;
    const turn = new Float64Array([d[u + F_WX], d[u + F_WX + 1], d[u + F_WX + 2]]);
    toParentAxes(store, up, turn, true);
    readCenter(readSolid(store, up, _solid), _at);
    const rx = x - _at[0], ry = y - _at[1], rz = z - _at[2];
    _v[0] += turn[1] * rz - turn[2] * ry; _v[1] += turn[2] * rx - turn[0] * rz; _v[2] += turn[0] * ry - turn[1] * rx;
    for (let k = 0; k < 3; k++) _w[k] += turn[k];
  }

  // What carries it was read into the same solid
  if (findParent(store, body) !== -1) readSolid(store, body, _solid);
  const { half: h, axes: m } = s, flags = d[b + F_FLAGS];
  o[i + B_X] = x; o[i + B_X + 1] = y; o[i + B_X + 2] = z;
  for (let k = 0; k < 3; k++) {
    o[i + B_V + k] = o[i + B_V0 + k] = _v[k];
    o[i + B_W + k] = o[i + B_W0 + k] = _w[k];
  }
  o[i + B_REACH] = Math.max(h[0], h[1], s.flat ? 0 : h[2]);

  const inv = flags & FLAG_PHYSICS ? d[b + F_INV_MASS] : 0;
  const drivenX = d[b + F_MOVE_X] === d[b + F_MOVE_X], drivenY = d[b + F_MOVE_Y] === d[b + F_MOVE_Y];
  o[i + B_INV] = inv;
  o[i + B_GRIP] = drivenX ? 0 : inv;
  o[i + B_GRIP + 1] = drivenY ? 0 : inv;
  o[i + B_GRIP + 2] = inv;

  o.fill(0, i + B_TURN, i + B_TURN + 6);
  if (inv === 0 || drivenX || drivenY || flags & FLAG_FIXED_ROTATION) return index;
  const spread = SPREAD[s.kind];
  const vx = spread[0] * h[0] * h[0], vy = spread[1] * h[1] * h[1], vz = spread[2] * h[2] * h[2];
  const ease = [vy + vz, vx + vz, vx + vy];
  if (_plane) {
    let about = 0;
    for (let k = 0; k < 3; k++) about += ease[k] * m[k * 3 + 2] * m[k * 3 + 2];
    o[i + B_TURN + 5] = about > 0 ? inv / about : 0;
    return index;
  }
  for (let k = 0; k < 3; k++) {
    // One without depth turns only in its own plane
    const e = ease[k] > 0 && (k === 2 || !s.flat) ? inv / ease[k] : 0;
    const ax = m[k * 3], ay = m[k * 3 + 1], az = m[k * 3 + 2];
    o[i + B_TURN] += e * ax * ax; o[i + B_TURN + 1] += e * ax * ay; o[i + B_TURN + 2] += e * ax * az;
    o[i + B_TURN + 3] += e * ay * ay; o[i + B_TURN + 4] += e * ay * az;
    o[i + B_TURN + 5] += e * az * az;
  }
  return index;
}

/** Whether a body can move and isn't asleep. */
export function isAwake(store: EntityStore, body: number): boolean {
  return bodies[body * BODY + B_INV] > 0 && !(store.data[_slots[body] * STRIDE + F_FLAGS] & FLAG_SLEEPING);
}

/** Change a body's velocity and spin by an impulse `by` × (x, y, z), `r` away from its center. */
export function pushAt(body: number, x: number, y: number, z: number, r: ArrayLike<number>, by: number): void {
  const o = bodies, i = body * BODY, inv = o[i + B_INV];
  if (inv === 0) return;
  x *= by; y *= by; z *= by;
  o[i + B_V] += inv * x; o[i + B_V + 1] += inv * y; o[i + B_V + 2] += inv * z;
  turnBy(body, r[1] * z - r[2] * y, r[2] * x - r[0] * z, r[0] * y - r[1] * x);
}

/** Change a body's spin by an angular impulse. */
export function turnBy(body: number, x: number, y: number, z: number): void {
  const o = bodies, t = body * BODY + B_TURN, w = body * BODY + B_W;
  o[w] += o[t] * x + o[t + 1] * y + o[t + 2] * z;
  o[w + 1] += o[t + 1] * x + o[t + 3] * y + o[t + 4] * z;
  o[w + 2] += o[t + 2] * x + o[t + 4] * y + o[t + 5] * z;
}

/** Move and turn a body of the store by a world vector and an axis as long as the angle. */
function place(store: EntityStore, slot: number, move: Float64Array, turn: Float64Array): void {
  push(store, slot, F_TX, move[0], move[1], move[2]);
  toParentAxes(store, slot, turn);
  turnOwn(store, slot, turn[0], turn[1], turn[2]);
  store.invalidateWorldTransform(slot);
}

/** Forget how fast every body goes, to solve how far to move them instead. */
export function clearSpeeds(): void {
  for (let i = 0; i < _slots.length * BODY; i += BODY) bodies.fill(0, i + B_V, i + B_W0 + 3);
}

/** Put every body where it would be had it gone all step, of `dt`, as it was solved to since. */
export function placeBodies(store: EntityStore, dt: number): void {
  for (let body = 1; body < _slots.length; body++) {
    const i = body * BODY, o = bodies;
    if (o[i + B_INV] === 0) continue;
    let any = false;
    for (let k = 0; k < 3; k++) {
      _v[k] = (o[i + B_V + k] - o[i + B_V0 + k]) * dt;
      _w[k] = (o[i + B_W + k] - o[i + B_W0 + k]) * dt;
      if (_v[k] !== 0 || _w[k] !== 0) any = true;
      o[i + B_X + k] += _v[k];
    }
    if (any) place(store, _slots[body], _v, _w);
  }
}

/** Give the store the velocity and spin its bodies were solved to have. */
export function writeSpeeds(store: EntityStore): void {
  for (let body = 1; body < _slots.length; body++) {
    const i = body * BODY, o = bodies, slot = _slots[body];
    if (o[i + B_INV] === 0) continue;
    push(store, slot, F_VX, o[i + B_V] - o[i + B_V0], o[i + B_V + 1] - o[i + B_V0 + 1], o[i + B_V + 2] - o[i + B_V0 + 2]);
    for (let k = 0; k < 3; k++) _w[k] = o[i + B_W + k] - o[i + B_W0 + k];
    toParentAxes(store, slot, _w);
    for (let k = 0; k < 3; k++) store.data[slot * STRIDE + F_WX + k] += _w[k];
  }
}

/** Add to an entity's velocity (x, y, z), as a push at the world point `at` that turns it too. */
export function strike(store: EntityStore, slot: number, x: number, y: number, z: number, at: ArrayLike<number>, plane: boolean): void {
  openBodies(store, plane);
  const body = useBody(store, slot), i = body * BODY, inv = bodies[i + B_INV];
  if (inv === 0) return;
  pushAt(body, x, y, z, [at[0] - bodies[i], at[1] - bodies[i + 1], (at[2] ?? bodies[i + 2]) - bodies[i + 2]], 1 / inv);
  writeSpeeds(store);
}
