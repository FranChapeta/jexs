/**
 * What the solver knows of the bodies it moves: where the center of their mass is, how
 * hard they are to move and to turn, and how fast they do both. They are read from the
 * store once a step, solved here in the world's own axes, and written back.
 */
import {
  EntityStore, STRIDE, LOCAL, F_TX, F_SX, F_QX, F_FLAGS, MOTION, M_WX, M_INV_MASS, M_MOVE_X, M_MOVE_Y, M_MOVE_Z,
  FLAG_PHYSICS, FLAG_SLEEPING, FLAG_FIXED_ROTATION, FLAG_TRIGGER, SHAPE_NONE,
} from "./EntityStore.js";
import { rotateVecByQuat } from "./quat.js";
import { findBody, isMovable, pushPlace, pushSpeed, readVelocity } from "./family.js";
import { findFoot } from "./walkers.js";
import { endLength, makeSolid, readKind, readSolid, type Solid, type SolidKind } from "./shapes.js";

// ─── Mass ───────────────────────────────────────────────────────────────────

/** How spread out a solid's mass is along each of its axes: its variance, of its half size squared. */
const SPREAD: Record<Exclude<SolidKind, "capsule">, readonly [number, number, number]> = {
  box: [1 / 3, 1 / 3, 1 / 3],
  cylinder: [1 / 4, 1 / 4, 1 / 3],
  sphere: [1 / 5, 1 / 5, 1 / 5],
  cone: [3 / 20, 3 / 20, 3 / 20],
  ramp: [1 / 3, 2 / 9, 2 / 9],
  triangle: [1 / 6, 2 / 9, 1 / 3],
  face: [0, 0, 0],
};

const _spread: [number, number, number] = [0, 0, 0];

/** How spread out the mass of a solid of this half size is, as `SPREAD`. That of a capsule depends on how long it is. */
function readSpread(kind: SolidKind, h: ArrayLike<number>): readonly [number, number, number] {
  if (kind !== "capsule") return SPREAD[kind];
  const end = endLength(h), line = h[2] - end, straight = 2 * line, round = 4 / 3 * end, all = straight + round || 1;
  _spread[0] = _spread[1] = (straight / 4 + round / 5) / all;
  _spread[2] = h[2] > 0 ? (straight * line * line / 3 + round * (line * line + 3 / 4 * line * end + end * end / 5)) / all / (h[2] * h[2]) : 0;
  return _spread;
}

/** Where a solid's mass is centered from the middle of its box, of its half size. */
const CENTER: Record<SolidKind, readonly [number, number, number]> = {
  box: [0, 0, 0],
  cylinder: [0, 0, 0],
  capsule: [0, 0, 0],
  sphere: [0, 0, 0],
  cone: [0, 0, -1 / 2],
  ramp: [0, -1 / 3, -1 / 3],
  triangle: [0, 1 / 3, 0],
  face: [0, 0, 0],
};

// ─── Bodies made of several shapes ──────────────────────────────────────────

/** How the mass of a body with a model lies: its center from what the body turns about, how hard each unit of it is to turn about each pair of
 * the body's axes (xx, xy, xz, yy, yz, zz), that inverted, and how far it reaches from its center. */
interface Mass { center: number[]; turn: number[]; ease: number[]; reach: number }

let _masses = new Map<number, Mass>();

/** Work out anew how the mass of each body lies, as the parts of a model may have moved since. */
export function forgetMasses(): void {
  if (_masses.size > 0) _masses = new Map();
}

/** How much space a solid takes up, for the parts of a body to weigh by. */
export function readVolume({ kind, half: h }: Solid): number {
  const box = 8 * h[0] * h[1] * h[2];
  switch (kind) {
    case "sphere": return box * Math.PI / 6;
    case "cylinder": return box * Math.PI / 4;
    case "capsule": return Math.PI * h[0] * h[1] * (2 * h[2] - 2 / 3 * endLength(h));
    case "cone": return box * Math.PI / 12;
    case "ramp": case "triangle": return box / 2;
    default: return box;
  }
}

/** Put on to `turn` a mass with these spreads along three unit vectors, away from the center by (x, y, z). */
function addTurn(turn: number[], mass: number, axes: ArrayLike<number>, spread: ArrayLike<number>, x: number, y: number, z: number): void {
  // How spread out it is along each pair of axes, from which comes how hard it is to turn
  const s = [x * x, x * y, x * z, y * y, y * z, z * z];
  for (let k = 0; k < 3; k++) {
    const a = axes[k * 3], b = axes[k * 3 + 1], c = axes[k * 3 + 2], v = spread[k];
    s[0] += v * a * a; s[1] += v * a * b; s[2] += v * a * c; s[3] += v * b * b; s[4] += v * b * c; s[5] += v * c * c;
  }
  turn[0] += mass * (s[3] + s[5]); turn[3] += mass * (s[0] + s[5]); turn[5] += mass * (s[0] + s[3]);
  turn[1] -= mass * s[1]; turn[2] -= mass * s[2]; turn[4] -= mass * s[4];
}

/** Invert a matrix that is the same across its diagonal, given as its xx, xy, xz, yy, yz and zz. */
function invert([a, b, c, d, e, f]: number[]): number[] {
  const x = d * f - e * e, y = c * e - b * f, z = b * e - c * d, det = a * x + b * y + c * z;
  return det > 0 ? [x / det, y / det, z / det, (a * f - c * c) / det, (b * c - a * e) / det, (a * d - b * b) / det] : [0, 0, 0, 0, 0, 0];
}

/** Call `visit` with all that a body collides as: itself, and what it carries that doesn't move by itself. While it `isStepping`, only with what that step goes by. */
export function eachShape(store: EntityStore, body: number, visit: (slot: number) => void, isStepping = false): void {
  if (store.rows[body * STRIDE + F_FLAGS] & FLAG_PHYSICS && store.shapeType[body] !== SHAPE_NONE) visit(body);
  store.eachChild(body, child => { if (!isMovable(store, child)) eachShape(store, child, visit, isStepping); }, isStepping);
}

/** How the mass of what walks lay, by its slot, and all the numbers that went by: it is the same from step to step. */
interface KeptMass { from: number[]; mass?: Mass }
const _kept = new WeakMap<EntityStore, Map<number, KeptMass>>();

/** What is kept of a walker and its foot as they are now. It has no mass if that has to be found again. */
function keptMass(store: EntityStore, body: number, foot: number): KeptMass | undefined {
  const { rows, locals, parents, shapeIndex, meshes } = store;
  if (foot !== body && parents[foot] !== body) return undefined;
  const from = [foot, shapeIndex[body], shapeIndex[foot], meshes.changes], b = body * STRIDE + F_SX;
  for (let k = 0; k < 3; k++) from.push(rows[b + k]);
  // One that is its own foot turns about its own place
  if (foot !== body) for (let k = 0; k < LOCAL; k++) from.push(locals[foot * LOCAL + k]);
  let all = _kept.get(store);
  if (!all) _kept.set(store, all = new Map());
  const known = all.get(body);
  if (known && known.from.length === from.length && known.from.every((v, i) => v === from[i])) return known;
  const kept = { from };
  all.set(body, kept);
  return kept;
}

/**
 * How the mass of a body lies that has a model which says how it collides. Those of others are as their one shape says.
 * One that walks is upright whatever its limbs do, so its mass is that of what it stands on its ground with. A step has
 * to ask for each body before it moves that, as from then on only some of its parts are where it is.
 */
export function findMass(store: EntityStore, body: number): Mass | undefined {
  if (!store.isModelled(body)) return undefined;
  const known = _masses.get(body);
  if (known) return known;
  const d = store.rows, b = body * STRIDE, qx = d[b + F_QX], qy = d[b + F_QX + 1], qz = d[b + F_QX + 2], qw = d[b + F_QX + 3];
  const toOwnAxes = (x: number, y: number, z: number) => rotateVecByQuat(x, y, z, -qx, -qy, -qz, qw);
  const pieces: { mass: number; at: number[]; axes: number[]; spread: number[] }[] = [];
  let reach = 0;
  const foot = findFoot(store, body), kept = foot === -1 ? undefined : keptMass(store, body, foot);
  if (kept?.mass) {
    _masses.set(body, kept.mass);
    return kept.mass;
  }
  const each = (visit: (slot: number) => void) => foot === -1 ? eachShape(store, body, visit) : visit(foot);
  each(slot => {
    if (d[slot * STRIDE + F_FLAGS] & FLAG_TRIGGER) return;
    const s = readSolid(store, slot, _solid), m = s.axes, { half: h } = s, center = [0, 0, 0];
    readCenter(s, center);
    const at = toOwnAxes(center[0] - d[b], center[1] - d[b + 1], center[2] - d[b + 2]), k = readSpread(s.kind, h);
    pieces.push({
      mass: readVolume(s), at, axes: [0, 3, 6].flatMap(i => toOwnAxes(m[i], m[i + 1], m[i + 2])),
      spread: [k[0] * h[0] * h[0], k[1] * h[1] * h[1], k[2] * h[2] * h[2]],
    });
    reach = Math.max(reach, Math.hypot(...at) + Math.max(h[0], h[1], h[2]));
  });

  const said = store.shapes[store.shapeIndex[body]], all = pieces.reduce((sum, { mass }) => sum + mass, 0);
  const size = [d[b + F_SX], d[b + F_SX + 1], d[b + F_SX + 2]];
  const center = said.center ? said.center.map((c, k) => c * size[k])
    : [0, 1, 2].map(k => all > 0 ? pieces.reduce((sum, { mass, at }) => sum + mass * at[k], 0) / all : 0);
  let turn = [0, 0, 0, 0, 0, 0];
  if (said.inertia) {
    const [x, y, z, w] = said.inertiaTurn ?? [0, 0, 0, 1], [a, b, c] = said.inertia, grown = Math.cbrt(Math.abs(size[0] * size[1] * size[2])) ** 2;
    // From how hard it is to turn about each axis to how spread out it is along it
    const half = (a + b + c) / 2, axes = [rotateVecByQuat(1, 0, 0, x, y, z, w), rotateVecByQuat(0, 1, 0, x, y, z, w), rotateVecByQuat(0, 0, 1, x, y, z, w)].flat();
    addTurn(turn, grown, axes, [half - a, half - b, half - c], 0, 0, 0);
  } else if (all > 0) {
    for (const { mass, at, axes, spread } of pieces) addTurn(turn, mass / all, axes, spread, at[0] - center[0], at[1] - center[1], at[2] - center[2]);
  } else turn = [1, 0, 0, 1, 0, 1];
  const mass = { center, turn, ease: invert(turn), reach: reach || 1 };
  _masses.set(body, mass);
  if (kept) kept.mass = mass;
  return mass;
}

/** Turn a matrix as `invert` takes it from a body's axes into those a quaternion turns them to. */
function turnMatrix([a, b, c, d, e, f]: number[], q: ArrayLike<number>, at: number): number[] {
  const x = q[at], y = q[at + 1], z = q[at + 2], w = q[at + 3], out = [0, 0, 0, 0, 0, 0];
  const axes = [rotateVecByQuat(1, 0, 0, x, y, z, w), rotateVecByQuat(0, 1, 0, x, y, z, w), rotateVecByQuat(0, 0, 1, x, y, z, w)];
  const rows = [[a, b, c], [b, d, e], [c, e, f]];
  let n = 0;
  for (let i = 0; i < 3; i++) for (let k = i; k < 3; k++) {
    let sum = 0;
    for (let r = 0; r < 3; r++) for (let s = 0; s < 3; s++) sum += axes[r][i] * rows[r][s] * axes[s][k];
    out[n++] = sum;
  }
  return out;
}

const times = ([a, b, c, d, e, f]: number[], [x, y, z]: number[]): [number, number, number] =>
  [a * x + b * y + c * z, b * x + d * y + e * z, c * x + e * y + f * z];

const _solid = makeSolid();
const _size = new Float64Array(3), _mid = new Float64Array(3);

/** Set `_size` to half an entity's size, without its parent's, and `_mid` to the middle of its box from what it turns about. */
function readSize(store: EntityStore, slot: number): SolidKind {
  const own = store.ownNumbers(slot), b = store.ownBase(slot) + F_SX, bounds = store.findMesh(slot)?.bounds;
  for (let k = 0; k < 3; k++) {
    const scale = own[b + k];
    _size[k] = Math.abs(scale) / 2 * (bounds ? bounds.max[k] - bounds.min[k] : 1);
    _mid[k] = bounds ? scale * (bounds.min[k] + bounds.max[k]) / 2 : 0;
  }
  return readKind(store.shapeType[slot], _size[2] === 0);
}

/** Turn an entity about the center of its mass by (x, y, z), an axis as long as the angle in radians, in its parent's axes. */
function turnOwn(store: EntityStore, slot: number, x: number, y: number, z: number): void {
  const angle = Math.sqrt(x * x + y * y + z * z);
  if (angle === 0) return;
  const d = store.ownNumbers(slot), b = store.ownBase(slot), q = b + F_QX;
  const qx = d[q], qy = d[q + 1], qz = d[q + 2], qw = d[q + 3];
  const s = Math.sin(angle / 2) / angle, w = Math.cos(angle / 2);
  x *= s; y *= s; z *= s;
  let nx = w * qx + x * qw + y * qz - z * qy;
  let ny = w * qy - x * qz + y * qw + z * qx;
  let nz = w * qz + x * qy - y * qx + z * qw;
  let nw = w * qw - x * qx - y * qy - z * qz;
  const len = Math.sqrt(nx * nx + ny * ny + nz * nz + nw * nw);
  d[q] = nx /= len; d[q + 1] = ny /= len; d[q + 2] = nz /= len; d[q + 3] = nw /= len;

  const mass = findMass(store, slot);
  let cx: number, cy: number, cz: number;
  if (mass) [cx, cy, cz] = mass.center;
  else {
    const center = CENTER[readSize(store, slot)];
    cx = _mid[0] + center[0] * _size[0]; cy = _mid[1] + center[1] * _size[1]; cz = _mid[2] + center[2] * _size[2];
  }
  if (cx !== 0 || cy !== 0 || cz !== 0) {
    const from = rotateVecByQuat(cx, cy, cz, qx, qy, qz, qw), to = rotateVecByQuat(cx, cy, cz, nx, ny, nz, nw);
    for (let k = 0; k < 3; k++) d[b + F_TX + k] += from[k] - to[k];
  }
  store.carry(slot);
}

/** Turn a body on for `dt` by its own spin. What turns freely keeps its angular momentum, so one that isn't round wobbles. */
export function spinOn(store: EntityStore, slot: number, dt: number, plane: boolean): void {
  const { motion } = store, d = store.ownNumbers(slot), w = slot * MOTION + M_WX, q = store.ownBase(slot) + F_QX;
  const x = motion[w], y = motion[w + 1], z = motion[w + 2];
  if (x === 0 && y === 0 && z === 0) return;
  const isHeld = (store.rows[slot * STRIDE + F_FLAGS] & FLAG_FIXED_ROTATION) !== 0;
  if (plane || isHeld || (x === 0 && y === 0 && d[q] === 0 && d[q + 1] === 0)) { turnOwn(store, slot, x * dt, y * dt, z * dt); return; }

  const mass = findMass(store, slot);
  if (mass) {
    // The row is turned by what carries it too, and the spin isn't
    const own = rotateVecByQuat(x, y, z, -d[q], -d[q + 1], -d[q + 2], d[q + 3]);
    const momentum = rotateVecByQuat(...times(mass.turn, own), d[q], d[q + 1], d[q + 2], d[q + 3]);
    turnOwn(store, slot, x * dt, y * dt, z * dt);
    const after = times(mass.ease, rotateVecByQuat(...momentum, -d[q], -d[q + 1], -d[q + 2], d[q + 3]));
    motion.set(rotateVecByQuat(...after, d[q], d[q + 1], d[q + 2], d[q + 3]), w);
    return;
  }

  const spread = readSpread(readSize(store, slot), _size);
  const vx = spread[0] * _size[0] ** 2, vy = spread[1] * _size[1] ** 2, vz = spread[2] * _size[2] ** 2;
  const ix = vy + vz, iy = vx + vz, iz = vx + vy;
  const own = rotateVecByQuat(x, y, z, -d[q], -d[q + 1], -d[q + 2], d[q + 3]);
  const momentum = rotateVecByQuat(own[0] * ix, own[1] * iy, own[2] * iz, d[q], d[q + 1], d[q + 2], d[q + 3]);
  turnOwn(store, slot, x * dt, y * dt, z * dt);
  if (ix === 0 || iy === 0 || iz === 0 || vz === 0) return;
  const after = rotateVecByQuat(...momentum, -d[q], -d[q + 1], -d[q + 2], d[q + 3]);
  motion.set(rotateVecByQuat(after[0] / ix, after[1] / iy, after[2] / iz, d[q], d[q + 1], d[q + 2], d[q + 3]), w);
}

/** Turn a vector of the world into one in the axes of an entity's parent, which its spin is in. */
function toParentAxes(store: EntityStore, slot: number, v: Float64Array, back = false): Float64Array {
  const parent = store.parents[slot];
  if (parent === -1) return v;
  const d = store.rows, q = parent * STRIDE + F_QX, way = back ? 1 : -1;
  v.set(rotateVecByQuat(v[0], v[1], v[2], way * d[q], way * d[q + 1], way * d[q + 2], d[q + 3]));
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
function readCenter(s: typeof _solid, out: Float64Array | number[]): void {
  const c = CENTER[s.kind], m = s.axes;
  const x = c[0] * s.half[0], y = c[1] * s.half[1], z = c[2] * s.half[2];
  for (let k = 0; k < 3; k++) out[k] = s.center[k] + m[k] * x + m[k + 3] * y + m[k + 6] * z;
}

/** Where the center of an entity's mass is in the world. */
export function findCenter(store: EntityStore, slot: number): number[] {
  readMiddle(store, slot);
  return [..._at];
}

/** Read into `_at` the center of an entity's mass. */
function readMiddle(store: EntityStore, slot: number): void {
  const mass = findMass(store, slot);
  if (!mass) { readCenter(readSolid(store, slot, _solid), _at); return; }
  const d = store.rows, b = slot * STRIDE, [x, y, z] = mass.center, at = rotateVecByQuat(x, y, z, d[b + F_QX], d[b + F_QX + 1], d[b + F_QX + 2], d[b + F_QX + 3]);
  for (let k = 0; k < 3; k++) _at[k] = d[b + k] + at[k];
}

/** The body that moves when `slot` is pushed, read in if it wasn't yet. */
export function useBody(store: EntityStore, slot: number): number {
  const body = findBody(store, slot);
  if (_indexes[body] > 0) return _indexes[body];
  const index = _slots.length, i = index * BODY, { motion, parents } = store, m0 = body * MOTION;
  _slots.push(body);
  _indexes[body] = index;
  if (bodies.length < i + BODY) {
    const more = new Float64Array(bodies.length * 2);
    more.set(bodies);
    bodies = more;
  }

  const o = bodies, s = _solid;
  readMiddle(store, body);
  readVelocity(store, body, _v);
  for (let k = 0; k < 3; k++) _w[k] = motion[m0 + M_WX + k];
  toParentAxes(store, body, _w, true);
  const [x, y, z] = _at;
  // One carried by a body that turns goes round with it
  for (let up = parents[body]; up !== -1; up = parents[up]) {
    if (!isMovable(store, up)) continue;
    const turn = motion.slice(up * MOTION + M_WX, up * MOTION + M_WX + 3);
    toParentAxes(store, up, turn, true);
    readMiddle(store, up);
    const rx = x - _at[0], ry = y - _at[1], rz = z - _at[2];
    _v[0] += turn[1] * rz - turn[2] * ry; _v[1] += turn[2] * rx - turn[0] * rz; _v[2] += turn[0] * ry - turn[1] * rx;
    for (let k = 0; k < 3; k++) _w[k] += turn[k];
  }

  const mass = findMass(store, body);
  // Not before: what carries it is read into the same solid
  readSolid(store, body, _solid);
  const { half: h, axes: m } = s, flags = store.rows[body * STRIDE + F_FLAGS];
  o[i + B_X] = x; o[i + B_X + 1] = y; o[i + B_X + 2] = z;
  for (let k = 0; k < 3; k++) {
    o[i + B_V + k] = o[i + B_V0 + k] = _v[k];
    o[i + B_W + k] = o[i + B_W0 + k] = _w[k];
  }
  o[i + B_REACH] = mass ? mass.reach : Math.max(h[0], h[1], s.flat ? 0 : h[2]);

  const inv = flags & FLAG_PHYSICS ? motion[m0 + M_INV_MASS] : 0;
  const drivenX = motion[m0 + M_MOVE_X] === motion[m0 + M_MOVE_X], drivenY = motion[m0 + M_MOVE_Y] === motion[m0 + M_MOVE_Y], drivenZ = motion[m0 + M_MOVE_Z] === motion[m0 + M_MOVE_Z];
  o[i + B_INV] = inv;
  o[i + B_GRIP] = drivenX ? 0 : inv;
  o[i + B_GRIP + 1] = drivenY ? 0 : inv;
  o[i + B_GRIP + 2] = drivenZ ? 0 : inv;

  o.fill(0, i + B_TURN, i + B_TURN + 6);
  if (inv === 0 || drivenX || drivenY || drivenZ || flags & FLAG_FIXED_ROTATION) return index;
  if (mass) {
    const q = body * STRIDE + F_QX;
    if (_plane) o[i + B_TURN + 5] = inv / (turnMatrix(mass.turn, store.rows, q)[5] || Infinity);
    else o.set(turnMatrix(mass.ease, store.rows, q).map(e => e * inv), i + B_TURN);
    return index;
  }
  const spread = readSpread(s.kind, h);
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
  return bodies[body * BODY + B_INV] > 0 && !(store.rows[_slots[body] * STRIDE + F_FLAGS] & FLAG_SLEEPING);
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
  pushPlace(store, slot, move[0], move[1], move[2]);
  toParentAxes(store, slot, turn);
  turnOwn(store, slot, turn[0], turn[1], turn[2]);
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
    pushSpeed(store, slot, o[i + B_V] - o[i + B_V0], o[i + B_V + 1] - o[i + B_V0 + 1], o[i + B_V + 2] - o[i + B_V0 + 2]);
    for (let k = 0; k < 3; k++) _w[k] = o[i + B_W + k] - o[i + B_W0 + k];
    toParentAxes(store, slot, _w);
    for (let k = 0; k < 3; k++) store.motion[slot * MOTION + M_WX + k] += _w[k];
  }
}

/** Add to an entity's velocity (x, y, z), as a push at the world point `at` that turns it too. */
export function strike(store: EntityStore, slot: number, x: number, y: number, z: number, at: ArrayLike<number>, plane: boolean): void {
  forgetMasses();
  openBodies(store, plane);
  const body = useBody(store, slot), i = body * BODY, inv = bodies[i + B_INV];
  if (inv === 0) return;
  pushAt(body, x, y, z, [at[0] - bodies[i], at[1] - bodies[i + 1], (at[2] ?? bodies[i + 2]) - bodies[i + 2]], 1 / inv);
  writeSpeeds(store);
}
