/**
 * The joints between entities: a distance to keep, a spring, a ball to turn around, or a hinge.
 *
 * Each step a joint undoes what the step did to it, in place and in speed, and then puts
 * right what was off before. What it holds is where its anchors are in the world, so it
 * turns with its entities, and turns the bodies it pulls on away from their centers.
 */

import { EntityStore, STRIDE, F_QX, F_QY, F_QZ, F_QW, F_SX, F_SZ, F_FLAGS, FLAG_ORIGIN, FLAG_SLEEPING, MOTION, M_INV_MASS } from "./EntityStore.js";
import type { Vec } from "@jexs/core";
import {
  bodies, BODY, B_X, findCenter, B_V, B_V0, B_W, B_W0, B_INV, B_TURN, B_REACH,
  clearSpeeds, isAwake, placeBodies, pushAt, slotAt, turnBy, useBody,
} from "./bodies.js";
import { findBody } from "./family.js";
import { rotateVecByQuat } from "./quat.js";
import {
  addJointRows, addRepairRows, closeRows, holdRows, makePlace, openRows, pullRows, readPlace, recallRows, rememberRows, type AxisJoint, type Frames, type Place,
} from "./jointRows.js";
import { groupBodies, sharedGroup, keepAwake, wakeBody } from "./sleep.js";

// ─── Types ──────────────────────────────────────────────────────────────────

export type ConstraintType = "distance" | "spring" | "ball" | "hinge" | "general";

export interface Constraint extends AxisJoint {
  id: string;
  type: ConstraintType;
  /** Either is the world for a general joint if it is empty, its anchor being a place in it. */
  entityA: string;
  entityB: string;
  restLength: number;
  stiffness: number;
  damping: number;
  /** Where it holds each entity, from the corner its translation puts, before it is turned. Its center if left out. */
  anchorA?: Vec;
  anchorB?: Vec;
  /** For hinge: what it turns about, in the axes of each entity. The z axis of the world if left out. */
  axisA?: Vec;
  axisB?: Vec;
  /** For hinge: min angle (degrees). NaN = unconstrained. */
  minAngle: number;
  /** For hinge: max angle (degrees). NaN = unconstrained. */
  maxAngle: number;
  /** Whether what it joins still collides with each other. */
  collide?: boolean;
  /** The entity whose model it is of. */
  owner?: string;
  /** What it was pulled and turned by in the last step, per second, which is about what it needs in the next. */
  pull?: number[];
  twist?: number[];
  /** How far its anchors were apart when it was last solved. */
  seen?: number;
}

/** A general joint as it is within one step: how B was placed from A before it, and is now. */
interface General {
  joint: Constraint; slotA: number; slotB: number; a: number; b: number; now: Place;
  /** Left out while both sleep: if one is woken within the step, neither has moved in it yet. */
  before?: Place;
}

/** A joint as it is within one step: its bodies, what its anchors are apart, and what they were before the step. */
export interface Held {
  joint: Constraint;
  slotA: number; slotB: number;
  a: number; b: number;
  /** Whether it holds them in x and y alone, as either is flat. */
  flat: boolean;
  /** Where its anchors are from the centers of its bodies, and where they were before the step. That is where it pulls at, or what swings on it would slow down. */
  ra: number[]; rb: number[];
  fromA: number[]; fromB: number[];
  gap: number[];
  before: number[];
  /** How easily the anchors are parted, or that inverted for a ball and a hinge. */
  ease: number[];
  pull: number[];
  twist: number[];
  /** What B turns about from A, how far off that is, and by which angle it is turned about it. */
  axis: number[]; off: number[]; offBefore: number[];
  angle: number; angleBefore: number;
  /** What it was turned by to stay within its angles. */
  low: number; high: number;
  /** The speed its anchors part at, for contacts to leave as it is. */
  speed: number[];
  turning: number[];
}

// ─── Solver ─────────────────────────────────────────────────────────────────

const NONE = [0, 0, 0];
/** What a spring pulls with, for each unit it is stretched and of its stiffness. */
const SPRING_PULL = 4;
/** How often the joints are gone through to put them right, how little, of its body's size, is right, and how little is left for its bodies to rest. */
const REPAIRS = 12, RIGHT = 1e-7, SETTLED = 1e-3;
/** The cosine of the most an anchor may turn about its body in a step and still be pulled at where it was. */
const ALONG = 0.9;
/** A change too small to wake a body for. */
const STILL = 1e-3;

const dot = (a: ArrayLike<number>, b: ArrayLike<number>): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
/** How long a vector is. */
const measure = (v: ArrayLike<number>): number => Math.hypot(v[0], v[1], v[2]);
const cross = (a: ArrayLike<number>, b: ArrayLike<number>): number[] =>
  [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/** Where an entity is held in the world. */
function readAnchor(store: EntityStore, slot: number, anchor: Vec | undefined): number[] {
  const d = store.rows, b = slot * STRIDE, inPlace = d[b + F_FLAGS] & FLAG_ORIGIN ? 0 : 0.5;
  const mid = [0, 1, 2].map(k => d[b + F_SX + k] * inPlace);
  const off = mid.map((m, k) => (anchor?.[k] ?? m) - m);
  const turned = rotateVecByQuat(off[0], off[1], off[2], d[b + F_QX], d[b + F_QY], d[b + F_QZ], d[b + F_QW]);
  return turned.map((t, k) => d[b + k] + mid[k] + t);
}

const isFlat = ({ rows }: EntityStore, slotA: number, slotB: number): boolean =>
  rows[slotA * STRIDE + F_SZ] === 0 || rows[slotB * STRIDE + F_SZ] === 0;

/** What the anchors of a joint are apart, from A to B: in the plane if either entity is flat. */
export function readGap(store: EntityStore, slotA: number, slotB: number, { anchorA, anchorB }: Pick<Constraint, "anchorA" | "anchorB">): number[] {
  const a = readAnchor(store, slotA, anchorA), b = readAnchor(store, slotB, anchorB);
  return [b[0] - a[0], b[1] - a[1], isFlat(store, slotA, slotB) ? 0 : b[2] - a[2]];
}

/** The way an entity's own `axis` points in the world, or the world's `axis` in its own when `back`. */
export function turnAxis(store: EntityStore, slot: number, axis: ArrayLike<number>, back = false): number[] {
  const d = store.rows, q = slot * STRIDE + F_QX, way = back ? -1 : 1;
  return rotateVecByQuat(axis[0], axis[1], axis[2] ?? 0, way * d[q], way * d[q + 1], way * d[q + 2], d[q + 3]);
}

const Z = [0, 0, 1];

/** Read what a hinge's entities are turned from each other. */
function readTurn(store: EntityStore, h: Held): { axis: number[]; off: number[]; angle: number } {
  const { axisA = Z, axisB = Z } = h.joint;
  const axis = turnAxis(store, h.slotA, axisA);
  const d = store.rows, a = h.slotA * STRIDE + F_QX, b = h.slotB * STRIDE + F_QX;
  const ax = d[a], ay = d[a + 1], az = d[a + 2], aw = d[a + 3], bx = d[b], by = d[b + 1], bz = d[b + 2], bw = d[b + 3];
  // How B is turned as seen from A, and how much of that is about the axis
  const x = aw * bx - ax * bw - ay * bz + az * by;
  const y = aw * by + ax * bz - ay * bw - az * bx;
  const z = aw * bz - ax * by + ay * bx - az * bw;
  const w = aw * bw + ax * bx + ay * by + az * bz;
  const angle = 2 * Math.atan2(x * axisA[0] + y * axisA[1] + z * (axisA[2] ?? 0), w);
  return { axis, off: cross(axis, turnAxis(store, h.slotB, axisB)), angle: angle - 2 * Math.PI * Math.round(angle / (2 * Math.PI)) };
}

/** Where an entity is held, from the center of the body that carries it. */
function readArm(store: EntityStore, slot: number, anchor: Vec | undefined): number[] {
  const center = findCenter(store, findBody(store, slot));
  return readAnchor(store, slot, anchor).map((p, k) => p - center[k]);
}

/** The way an entity's x, y and z axes point in the world, one after the other. */
function readAxes(store: EntityStore, slot: number): number[] {
  if (slot === -1) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const d = store.rows, q = slot * STRIDE + F_QX, x = d[q], y = d[q + 1], z = d[q + 2], w = d[q + 3];
  return [
    1 - 2 * (y * y + z * z), 2 * (x * y + z * w), 2 * (x * z - y * w),
    2 * (x * y - z * w), 1 - 2 * (x * x + z * z), 2 * (y * z + x * w),
    2 * (x * z + y * w), 2 * (y * z - x * w), 1 - 2 * (x * x + y * y),
  ];
}

/** Where an entity is held, or that place in the world without one. */
const readPlaceOf = (store: EntityStore, slot: number, anchor: Vec | undefined): number[] =>
  slot === -1 ? [0, 1, 2].map(k => anchor?.[k] ?? 0) : readAnchor(store, slot, anchor);

/** Read where the frames of a general joint are. */
function readFrames(store: EntityStore, { joint: { anchorA, anchorB }, slotA, slotB }: Pick<General, "joint" | "slotA" | "slotB">): Frames {
  return {
    at: readPlaceOf(store, slotA, anchorA), to: readPlaceOf(store, slotB, anchorB),
    axesA: readAxes(store, slotA), axesB: readAxes(store, slotB),
  };
}

const _nowhere = makePlace();

/** Whether what carries an entity moves and is awake. */
function isRestless(store: EntityStore, slot: number): boolean {
  if (slot === -1) return false;
  const body = findBody(store, slot);
  return store.motion[body * MOTION + M_INV_MASS] > 0 && !(store.rows[body * STRIDE + F_FLAGS] & FLAG_SLEEPING);
}

let _opened: General[] = [], _general: General[] = [];

/** Whether what a joint was given for is gone. */
export const isUndone = (store: EntityStore, { type, entityA, entityB }: Constraint): boolean =>
  [entityA, entityB].some(id => store.slot(id) === -1 && !(type === "general" && id === ""));

/** Read what every joint holds before the step moves it. Joints whose entity is gone are dropped. */
export function openJoints(store: EntityStore, constraints: Constraint[]): Held[] {
  const held: Held[] = [];
  _opened = [];
  for (let i = constraints.length - 1; i >= 0; i--) {
    const joint = constraints[i], slotA = store.slot(joint.entityA), slotB = store.slot(joint.entityB);
    if (isUndone(store, joint)) {
      constraints.splice(i, 1);
      continue;
    }
    if (slotA !== -1 && slotB !== -1 && findBody(store, slotA) === findBody(store, slotB)) continue;
    if (joint.type === "general") {
      const h: General = { joint, slotA, slotB, a: 0, b: 0, now: _nowhere };
      if (isRestless(store, slotA) || isRestless(store, slotB)) h.before = readPlace(readFrames(store, h), makePlace());
      _opened.push(h);
      continue;
    }
    const h: Held = {
      joint, slotA, slotB, a: 0, b: 0, flat: isFlat(store, slotA, slotB), ra: [], rb: [], gap: [],
      fromA: readArm(store, slotA, joint.anchorA), fromB: readArm(store, slotB, joint.anchorB), before: readGap(store, slotA, slotB, joint), ease: [],
      pull: [0, 0, 0], twist: [0, 0, 0], axis: Z, off: [0, 0, 0], offBefore: [0, 0, 0], angle: 0, angleBefore: 0, low: 0, high: 0, speed: [], turning: [],
    };
    if (joint.type === "hinge") {
      const { off, angle } = readTurn(store, h);
      h.offBefore = off;
      h.angleBefore = angle;
    }
    held.push(h);
  }
  return held;
}

/** What every joint that was read holds. */
export function* findHeld(held: Held[]): Generator<number> {
  for (const { slotA, slotB } of [...held, ..._opened]) {
    if (slotA !== -1) yield slotA;
    if (slotB !== -1) yield slotB;
  }
}

/** The bodies of every joint that don't collide with each other. */
export function* findJoined(store: EntityStore, held: Held[]): Generator<[number, number]> {
  for (const { joint, slotA, slotB } of [...held, ..._opened]) if (!joint.collide && slotA !== -1 && slotB !== -1) yield [findBody(store, slotA), findBody(store, slotB)];
}

/** Wake the bodies of a joint that has gone, for what it held them from. */
export function wakeJoined(store: EntityStore, { entityA, entityB }: Constraint): void {
  for (const entity of [entityA, entityB]) {
    const slot = store.slot(entity);
    if (slot !== -1) wakeBody(store, findBody(store, slot));
  }
}

let _held: Held[] = [];

/** What an angular impulse along `v` turns body `i` by. */
function turnFrom(i: number, v: ArrayLike<number>): number[] {
  const t = i * BODY + B_TURN, o = bodies;
  return [o[t] * v[0] + o[t + 1] * v[1] + o[t + 2] * v[2], o[t + 1] * v[0] + o[t + 3] * v[1] + o[t + 4] * v[2], o[t + 2] * v[0] + o[t + 4] * v[1] + o[t + 5] * v[2]];
}

const inverseMass = (body: number): number => bodies[body * BODY + B_INV];

/** How easily the anchors are parted along the unit vector `v`. */
function easeAlong({ a, b, ra, rb, fromA, fromB }: Held, v: number[]): number {
  return inverseMass(a) + inverseMass(b) + dot(cross(ra, v), turnFrom(a, cross(fromA, v))) + dot(cross(rb, v), turnFrom(b, cross(fromB, v)));
}

/** The cosine between two arms, 1 for ones without a length. */
const cosine = (a: number[], b: number[]): number => {
  const size = measure(a) * measure(b);
  return size > 1e-9 ? dot(a, b) / size : 1;
};

/** Read into a joint where its anchors are now, and how easily they are moved, by a pull on where they were unless `here`. */
function readAnchors(store: EntityStore, h: Held, here = false): void {
  const { joint, slotA, slotB, a, b, flat } = h, pa = readAnchor(store, slotA, joint.anchorA), pb = readAnchor(store, slotB, joint.anchorB);
  h.gap = [pb[0] - pa[0], pb[1] - pa[1], flat ? 0 : pb[2] - pa[2]];
  h.ra = pa.map((p, k) => p - bodies[a * BODY + B_X + k]);
  h.rb = pb.map((p, k) => p - bodies[b * BODY + B_X + k]);
  // What turned far in one step is nowhere near where it was, and would be pulled the wrong way
  if (here || cosine(h.fromA, h.ra) < ALONG) h.fromA = h.ra;
  if (here || cosine(h.fromB, h.rb) < ALONG) h.fromB = h.rb;
  if (joint.type !== "ball" && joint.type !== "hinge") return;

  // How a push along x, y and z parts them, inverted
  const m: number[][] = [];
  for (const e of [[1, 0, 0], [0, 1, 0], [0, 0, 1]]) {
    const ea = cross(turnFrom(a, cross(h.fromA, e)), h.ra), eb = cross(turnFrom(b, cross(h.fromB, e)), h.rb), inv = inverseMass(a) + inverseMass(b);
    m.push(e.map((x, k) => x * inv + ea[k] + eb[k]));
  }
  // One that doesn't hold them along z never pulls that way, see `readChange`
  if (flat) { m[0][2] = m[1][2] = m[2][0] = m[2][1] = 0; m[2][2] = 1; }
  const [x, y, z] = m, yz = cross(y, z), det = dot(x, yz);
  h.ease = [...yz, ...cross(z, x), ...cross(x, y)].map(v => v / det);
}

/** Take in the joints the solver is to hold. Returns how many. */
export function loadJoints(store: EntityStore, held: Held[], dt: number): number {
  _held = [];
  for (const h of held) {
    const { joint } = h;
    h.a = useBody(store, h.slotA);
    h.b = useBody(store, h.slotB);
    if (h.a === h.b || inverseMass(h.a) + inverseMass(h.b) === 0) continue;
    readAnchors(store, h);
    const length = measure(h.gap), moved = joint.seen === undefined || Math.abs(joint.seen - length) > STILL;
    if (!moved && !isAwake(store, h.a) && !isAwake(store, h.b)) continue;
    for (const body of [h.a, h.b]) if (inverseMass(body) > 0) wakeBody(store, slotAt(body));
    groupBodies(h.a, h.b);
    if (joint.type === "hinge") Object.assign(h, readTurn(store, h));
    _held.push(h);
  }
  loadGeneral(store, dt);
  return _held.length + _general.length;
}

/** Take in the general joints. */
function loadGeneral(store: EntityStore, dt: number): void {
  _general = [];
  openRows();
  for (const h of _opened) {
    if (!isRestless(store, h.slotA) && !isRestless(store, h.slotB)) continue;
    h.a = h.slotA === -1 ? 0 : useBody(store, h.slotA);
    h.b = h.slotB === -1 ? 0 : useBody(store, h.slotB);
    if (h.a === h.b || inverseMass(h.a) + inverseMass(h.b) === 0) continue;
    if (!isAwake(store, h.a) && !isAwake(store, h.b)) continue;
    for (const body of [h.a, h.b]) if (inverseMass(body) > 0) wakeBody(store, slotAt(body));
    groupBodies(h.a, h.b);
    const frames = readFrames(store, h);
    h.now = readPlace(frames, makePlace());
    addJointRows(h.joint, h.a, h.b, h.before ?? h.now, h.now, frames.to, dt);
    _general.push(h);
  }
  closeRows();
}

/** Give the general joints what they were given in the last step. They come before the contacts: what stands on a wheel is to press it down for the ground to hold it. */
export function recallGeneral(dt: number): void {
  if (_general.length > 0) recallRows(dt);
}

/** The groups of bodies that joints hold. */
export const jointGroups = (): Set<number> => new Set([..._held, ..._general].map(({ a, b }) => sharedGroup(a, b)));

/** What a joint's anchors and bodies have been parted and turned by since the step moved them, along the axes it holds them. */
function readChange({ a, b, ra, rb, flat }: Held, since: number, sinceTurn: number): { part: number[]; turn: number[] } {
  const o = bodies, i = a * BODY, j = b * BODY;
  const part = [0, 0, 0], turn = [0, 0, 0], wa = [0, 0, 0], wb = [0, 0, 0];
  for (let k = 0; k < 3; k++) {
    wa[k] = o[i + B_W + k] - (since ? o[i + sinceTurn + k] : 0);
    wb[k] = o[j + B_W + k] - (since ? o[j + sinceTurn + k] : 0);
    turn[k] = wb[k] - wa[k];
  }
  const ta = cross(wa, ra), tb = cross(wb, rb);
  for (let k = 0; k < 3; k++) {
    part[k] = o[j + B_V + k] - o[i + B_V + k] - (since ? o[j + since + k] - o[i + since + k] : 0) + tb[k] - ta[k];
  }
  if (flat) part[2] = 0;
  return { part, turn };
}

/** Pull the anchors of a joint together by an impulse. */
function pull(h: Held, v: number[], by = 1): void {
  pushAt(h.a, v[0], v[1], v[2], h.fromA, -by);
  pushAt(h.b, v[0], v[1], v[2], h.fromB, by);
  for (let k = 0; k < 3; k++) h.pull[k] += v[k] * by;
}

/** Turn the bodies of a joint against each other by an angular impulse. */
function twist(h: Held, v: number[], by: number): void {
  turnBy(h.a, -v[0] * by, -v[1] * by, -v[2] * by);
  turnBy(h.b, v[0] * by, v[1] * by, v[2] * by);
  for (let k = 0; k < 3; k++) h.twist[k] += v[k] * by;
}

/** Pull a ball or a hinge so that its anchors part by `v` more a second. Returns how fast that is. */
function partBy(h: Held, v: number[]): number {
  const e = h.ease;
  pull(h, [e[0] * v[0] + e[1] * v[1] + e[2] * v[2], e[3] * v[0] + e[4] * v[1] + e[5] * v[2], e[6] * v[0] + e[7] * v[1] + e[8] * v[2]]);
  return measure(v);
}

/** Turn the bodies of a hinge so that they turn from each other by `v` more a second, other than about it. */
function alignBy(h: Held, v: number[]): void {
  const { axis } = h, side = Math.abs(axis[0]) < 0.6 ? [1, 0, 0] : [0, 1, 0];
  const s = cross(axis, side), len = measure(s), p = s.map(x => x / len), q = cross(axis, p);
  // Both ways at once, as each turns the other
  const ip = turnFrom(h.a, p).map((x, k) => x + turnFrom(h.b, p)[k]), iq = turnFrom(h.a, q).map((x, k) => x + turnFrom(h.b, q)[k]);
  const pp = dot(ip, p), pq = dot(ip, q), qq = dot(iq, q), det = pp * qq - pq * pq;
  if (!(det > 1e-12 * pp * qq)) return;
  const vp = dot(v, p), vq = dot(v, q);
  twist(h, p, (vp * qq - vq * pq) / det);
  twist(h, q, (vq * pp - vp * pq) / det);
}

const isPin = ({ joint }: Held): boolean => joint.type === "ball" || joint.type === "hinge";

/**
 * Give every joint what it was given in the last step, as far as that brings all that hang
 * together closer to right. It is what they need if they hang still, and too much or for
 * nothing if they have since moved, or can't all be right.
 */
export function recallJoints(dt: number): void {
  const groups = new Map<number, { fits: number; does: number }>(), carried = _held.filter(({ joint }) => joint.pull && joint.type !== "spring");
  const parts = carried.map(h => readChange(h, B_V0, B_W0));
  for (const h of carried) {
    const { pull: last = NONE, twist: turn = NONE } = h.joint, length = measure(h.before);
    if (isPin(h)) pull(h, last, dt);
    else if (length > 1e-6) pull(h, h.before, dot(last, h.before) / (length * length) * dt);
    if (h.joint.type === "hinge") twist(h, turn, dt);
  }
  carried.forEach((h, i) => {
    const group = sharedGroup(h.a, h.b), { part, turn } = parts[i], now = readChange(h, B_V0, B_W0);
    let sum = groups.get(group);
    if (!sum) groups.set(group, sum = { fits: 0, does: 0 });
    for (let k = 0; k < 3; k++) {
      sum.fits += h.pull[k] * ((h.before[k] - h.gap[k]) / dt - part[k]) + h.twist[k] * ((h.offBefore[k] - h.off[k]) / dt - turn[k]);
      sum.does += h.pull[k] * (now.part[k] - part[k]) + h.twist[k] * (now.turn[k] - turn[k]);
    }
  });
  for (const h of carried) {
    const { fits, does } = groups.get(sharedGroup(h.a, h.b))!, by = (does > 0 ? Math.max(fits / does, 0) : 0) - 1;
    pull(h, [...h.pull], by);
    twist(h, [...h.twist], by);
  }
}

/** Keep a hinge within its angles, or as far past them as it was. */
function limit(h: Held, turn: number[], dt: number): void {
  const { minAngle, maxAngle } = h.joint;
  if (Number.isNaN(minAngle) || Number.isNaN(maxAngle)) return;
  const { axis } = h, ease = dot(axis, turnFrom(h.a, axis)) + dot(axis, turnFrom(h.b, axis));
  if (ease === 0) return;
  // Taken the short way round from where it was
  let angle = h.angle + dot(turn, axis) * dt;
  angle -= 2 * Math.PI * Math.round((angle - h.angleBefore) / (2 * Math.PI));
  const least = Math.min(minAngle * Math.PI / 180, h.angleBefore), most = Math.max(maxAngle * Math.PI / 180, h.angleBefore);
  const low = Math.max(0, h.low + (least - angle) / (dt * ease));
  twist(h, axis, low - h.low);
  angle += (low - h.low) * dt * ease;
  h.low = low;
  const high = Math.min(0, h.high + (most - angle) / (dt * ease));
  twist(h, axis, high - h.high);
  h.high = high;
}

/**
 * Go through every joint once, undoing what the step did. A distance is kept by a pull
 * the way the anchors were before it, which is what lets a pendulum swing on without
 * gaining or losing any height. There and back, so that what one end of a chain needs
 * reaches the other. Returns the most it changed how fast any two anchors part.
 */
export function pullJoints(dt: number): number {
  let most = pullGeneral();
  for (const h of _held.reverse()) {
    if (h.joint.type === "spring") continue;
    const { before } = h;
    const { part, turn } = readChange(h, B_V0, B_W0);
    if (h.joint.type === "hinge") {
      alignBy(h, h.offBefore.map((o, k) => (o - h.off[k]) / dt - turn[k]));
      limit(h, readChange(h, B_V0, B_W0).turn, dt);
    }
    if (isPin(h)) {
      const { part: now } = readChange(h, B_V0, B_W0);
      most = Math.max(most, partBy(h, before.map((b, k) => (b - h.gap[k]) / dt - now[k])));
      continue;
    }
    const gap = h.gap.map((g, k) => g + part[k] * dt), length = measure(before);
    if (length < 1e-6) continue;
    const along = dot(gap, before) / length, room = along * along - dot(gap, gap) + length * length;
    // Past a quarter turn in one step, straight at each other is all that is left
    const straight = along > 0 && room > 0, way = (straight ? before : gap).map(x => x / (measure((straight ? before : gap)) || 1));
    const by = straight ? Math.sqrt(room) - along : length - measure(gap);
    pull(h, way, by / (dt * easeAlong(h, way)));
    most = Math.max(most, Math.abs(by) / dt);
  }
  return most;
}

let _back = false;

function pullGeneral(): number {
  if (_general.length === 0) return 0;
  _back = !_back;
  return pullRows(_back);
}

/** Note how fast the bodies of every joint part and turn, for contacts to leave as it is. */
export function holdJoints(dt: number): void {
  if (_general.length > 0) holdRows();
  for (const h of _held) {
    const { part, turn } = readChange(h, B_V0, B_W0), speed = readChange(h, 0, 0);
    h.gap = h.gap.map((g, k) => g + part[k] * dt);
    h.off = h.off.map((o, k) => o + turn[k] * dt);
    h.speed = speed.part;
    h.turning = speed.turn;
  }
}

/** Go through every joint once, leaving it as fast as `holdJoints` found it. Returns the most it changed that. */
export function keepJoints(): number {
  let most = pullGeneral();
  for (const h of _held.reverse()) {
    if (h.joint.type === "spring") continue;
    if (h.joint.type === "hinge") {
      const { turn } = readChange(h, 0, 0);
      alignBy(h, h.turning.map((t, k) => t - turn[k]));
    }
    const { part } = readChange(h, 0, 0), off = h.speed.map((s, k) => s - part[k]);
    if (isPin(h)) { most = Math.max(most, partBy(h, off)); continue; }
    const length = measure(h.gap);
    if (length < 1e-6) continue;
    const way = h.gap.map(g => g / length);
    pull(h, way, dot(off, way) / easeAlong(h, way));
    most = Math.max(most, Math.abs(dot(off, way)));
  }
  return most;
}

/** Let the springs pull. A stiff one is let give way to its own pull, so it never pulls back harder than it was stretched. */
export function applySprings(dt: number): void {
  for (const h of _held) {
    const { type, restLength, stiffness, damping } = h.joint, length = measure(h.gap);
    if (type !== "spring" || length < 1e-6) continue;
    const way = h.gap.map(g => g / length), parting = dot(readChange(h, 0, 0).part, way);
    const size = stiffness * (length - restLength + parting * dt) + damping * parting;
    const soft = 1 + SPRING_PULL * dt * (damping + stiffness * dt) * easeAlong(h, way);
    pull(h, way, -SPRING_PULL * dt * size / soft);
  }
}

/** Keep what every joint was given for the next step. Then put right what was off before this one: a joint just made, or a pin that was put elsewhere. */
export function closeJoints(store: EntityStore, dt: number): void {
  for (const h of _held) {
    h.joint.pull = h.pull.map(p => p / dt);
    h.joint.twist = h.twist.map((t, k) => (t - (h.low + h.high) * h.axis[k]) / dt);
  }
  if (_general.length > 0) rememberRows(dt);
  const rigid = _held.filter(h => h.joint.type !== "spring");
  if (rigid.length > 0) repair(store, rigid);
  if (_general.length > 0) repairGeneral(store);
  for (const h of _held) {
    const length = h.joint.seen = measure(readGap(store, h.slotA, h.slotB, h.joint));
    if (h.joint.type === "spring" || Math.abs(length - (isPin(h) ? 0 : h.joint.restLength)) <= SETTLED * smallerReach(h)) continue;
    keepAwake(h.a);
    keepAwake(h.b);
  }
}

/** Move the bodies of the general joints to where their stiff limits let them be. */
function repairGeneral(store: EntityStore): void {
  clearSpeeds();
  openRows();
  let most = 0;
  for (const h of _general) {
    const frames = readFrames(store, h);
    readPlace(frames, h.now);
    most = Math.max(most, addRepairRows(h.joint, h.a, h.b, h.now, frames.to));
  }
  if (most < RIGHT) return;
  closeRows();
  for (let i = 0; i < REPAIRS; i++) if (pullRows(i % 2 === 1) < RIGHT) break;
  placeBodies(store, 1);
}

/** How far the smaller of its bodies reaches. */
const smallerReach = ({ a, b }: Held): number => Math.min(bodies[a * BODY + B_REACH] || Infinity, bodies[b * BODY + B_REACH] || Infinity);

function repair(store: EntityStore, rigid: Held[]): void {
  // The bodies are solved once more, with how far to move them for speeds
  clearSpeeds();
  for (const h of rigid) {
    readAnchors(store, h, true);
    if (h.joint.type === "hinge") Object.assign(h, readTurn(store, h));
  }

  let moved = false;
  for (let i = 0; i < REPAIRS; i++) {
    let worst = 0;
    for (const h of rigid.reverse()) {
      const { joint } = h, small = smallerReach(h);
      if (joint.type === "hinge") {
        const { turn } = readChange(h, 0, 0), off = h.off.map((x, k) => -x - turn[k]);
        const past = pastLimit(h, h.angle + dot(turn, h.axis)), ease = dot(h.axis, turnFrom(h.a, h.axis)) + dot(h.axis, turnFrom(h.b, h.axis));
        worst = Math.max(worst, measure(off.map((x, k) => x - dot(off, h.axis) * h.axis[k])), Math.abs(past));
        alignBy(h, off);
        if (past !== 0 && ease > 0) twist(h, h.axis, -past / ease);
      }
      const { part } = readChange(h, 0, 0), gap = h.gap.map((g, k) => g + part[k]), length = measure(gap);
      const rest = isPin(h) ? 0 : joint.restLength;
      worst = Math.max(worst, Math.abs(length - rest) / small);
      if (isPin(h)) { partBy(h, gap.map(g => -g)); continue; }
      if (length < 1e-6) continue;
      const way = gap.map(g => g / length);
      pull(h, way, (rest - length) / easeAlong(h, way));
    }
    if (worst < RIGHT) break;
    moved = true;
  }
  if (moved) placeBodies(store, 1);
}

/** How far a hinge at `angle` is past its limits, the shorter way. */
function pastLimit({ joint: { minAngle, maxAngle } }: Held, angle: number): number {
  const at = angle - 2 * Math.PI * Math.round(angle / (2 * Math.PI)), low = minAngle * Math.PI / 180, high = maxAngle * Math.PI / 180;
  return at < low ? at - low : at > high ? at - high : 0;
}
