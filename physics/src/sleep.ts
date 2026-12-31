/**
 * Bodies at rest are put to sleep, so they cost nothing until something happens to them.
 * Those that touch or are joined rest on each other: they fall asleep together, and
 * whatever wakes one wakes them all.
 */
import {
  EntityStore, STRIDE, F_FLAGS, FLAG_PHYSICS, FLAG_SLEEPING,
  MOTION, M_VX, M_WX, M_MOVE_X, M_MOVE_Y, M_MOVE_Z, M_ISLAND, M_INV_MASS, M_STIR,
} from "./EntityStore.js";
import { B_INV, B_REACH, BODY, bodies, bodyAt, slotAt } from "./bodies.js";
import { openCensus } from "./census.js";
import { findBody } from "./family.js";
import { readBounds, readSolid, makeSolid } from "./shapes.js";

/** How much of its size a body that rests on something may still move in a second, and one that is on its own. */
const REST_SPEED = 0.05, DRIFT_SPEED = 0.001;
/** How long a body has to be at rest: a second and a half, in `TICKS` a second. */
const TICKS = 10_000, REST_TIME = 1.5 * TICKS;
/** How much of a body's motion of late is still that from before after a 60th of a second, the rest being what it has now. */
const MOTION_KEPT = 0.8;

let _group = new Int32Array(0);
/** 1 for a body that rests on another, 2 for one that isn't to rest yet. */
let _touched = new Uint8Array(0);
/** The groups with a body that isn't at rest, by the slot they are known by. */
let _restless = new Uint8Array(0);
let _island = 0;

const _solid = makeSolid();
const _near = new Float64Array(6), _body = new Float64Array(6);

function findGroup(slot: number): number {
  while (_group[slot] !== slot) slot = _group[slot] = _group[_group[slot]];
  return slot;
}

/** Start the groups of a step, every body on its own. */
export function openGroups(store: EntityStore): void {
  if (_group.length < store.count) {
    _group = new Int32Array(store.count * 2);
    _touched = new Uint8Array(store.count * 2);
    _restless = new Uint8Array(store.count * 2);
  }
  _touched.fill(0, 0, store.count);
  _restless.fill(0, 0, store.count);
  for (let i = 0; i < store.count; i++) _group[i] = i;
}

/** Note that two bodies of the solver hold each other, or one is held by what doesn't move. */
export function groupBodies(a: number, b: number): void {
  const sa = slotAt(a), sb = slotAt(b), movesA = bodies[a * BODY + B_INV] > 0, movesB = bodies[b * BODY + B_INV] > 0;
  if (movesA) _touched[sa] ||= 1;
  if (movesB) _touched[sb] ||= 1;
  if (movesA && movesB) _group[findGroup(sa)] = findGroup(sb);
}

/** The group of two bodies that hold each other. */
export const sharedGroup = (a: number, b: number): number => findGroup(slotAt(bodies[a * BODY + B_INV] > 0 ? a : b));

/** Keep a body of the solver from falling asleep in this step. */
export function keepAwake(body: number): void {
  if (body > 0) _touched[slotAt(body)] = 2;
}

/** Put the groups to sleep that have all been at rest for long enough, after a step of `dt` seconds. */
export function sleepAtRest(store: EntityStore, slots: number[], dt: number): void {
  const d = store.rows, m = store.motion, { restTime } = store, kept = MOTION_KEPT ** (dt * 60), ticks = Math.round(dt * TICKS);
  for (const slot of slots) {
    const v = slot * MOTION;
    if (m[v + M_INV_MASS] === 0 || d[slot * STRIDE + F_FLAGS] & FLAG_SLEEPING) continue;
    const body = bodyAt(slot);
    let reach = bodies[body * BODY + B_REACH];
    if (body === 0) {
      const { half } = readSolid(store, slot, _solid);
      reach = Math.max(half[0], half[1], half[2]);
    }
    const vx = m[v + M_VX], vy = m[v + M_VX + 1], vz = m[v + M_VX + 2], wx = m[v + M_WX], wy = m[v + M_WX + 1], wz = m[v + M_WX + 2];
    // Math.hypot is many times slower, and this is for every body that is awake
    const speed = Math.sqrt(vx * vx + vy * vy + vz * vz) + Math.sqrt(wx * wx + wy * wy + wz * wz) * reach;
    const stir = m[v + M_STIR] = (1 - kept) * speed + kept * m[v + M_STIR];
    const still = _touched[slot] < 2 && stir <= 2 * reach * (_touched[slot] ? REST_SPEED : DRIFT_SPEED) && !(m[v + M_MOVE_X] || m[v + M_MOVE_Y] || m[v + M_MOVE_Z]);
    restTime[slot] = still ? Math.min(restTime[slot] + ticks, REST_TIME) : 0;
  }

  for (const slot of slots) if (m[slot * MOTION + M_INV_MASS] > 0 && restTime[slot] < REST_TIME) _restless[findGroup(slot)] = 1;
  /** The first body of each group that falls asleep. */
  const firsts = new Map<number, number>();
  for (const slot of slots) {
    const v = slot * MOTION, flags = slot * STRIDE + F_FLAGS, group = findGroup(slot);
    if (_restless[group] || m[v + M_INV_MASS] === 0 || d[flags] & FLAG_SLEEPING) continue;
    m.fill(0, v + M_VX, v + M_VX + 3);
    m.fill(0, v + M_WX, v + M_WX + 3);
    d[flags] |= FLAG_SLEEPING;
    // One on its own is no island: nothing has to be looked for when it wakes
    const first = firsts.get(group);
    if (first === undefined) firsts.set(group, slot);
    else if (m[first * MOTION + M_ISLAND] === 0) m[first * MOTION + M_ISLAND] = ++_island;
    m[v + M_ISLAND] = first === undefined ? 0 : m[first * MOTION + M_ISLAND];
  }
}

function rouse(store: EntityStore, slot: number): void {
  store.rows[slot * STRIDE + F_FLAGS] &= ~FLAG_SLEEPING;
  store.motion[slot * MOTION + M_STIR] = 0;
  store.restTime[slot] = 0;
}

/** Put a body to rest where it is, until something wakes it. */
export function restBody(store: EntityStore, slot: number): void {
  const v = slot * MOTION, { motion } = store;
  motion.fill(0, v + M_VX, v + M_VX + 3);
  motion.fill(0, v + M_WX, v + M_WX + 3);
  motion[v + M_ISLAND] = 0;
  store.rows[slot * STRIDE + F_FLAGS] |= FLAG_SLEEPING;
}

/** Wake a sleeping body, and those it fell asleep with. */
export function wakeBody(store: EntityStore, slot: number): void {
  if (!(store.rows[slot * STRIDE + F_FLAGS] & FLAG_SLEEPING)) return;
  rouse(store, slot);
  const island = store.motion[slot * MOTION + M_ISLAND];
  if (island !== 0) wakeIslands(store, new Set([island]));
}

/** Wake the bodies that fell asleep in these groups. */
export function wakeIslands(store: EntityStore, islands: Set<number>): void {
  for (const i of openCensus(store).awake) {
    if (store.rows[i * STRIDE + F_FLAGS] & FLAG_SLEEPING && islands.has(store.motion[i * MOTION + M_ISLAND])) rouse(store, i);
  }
}

/** Whether what sleeps in a box rests against another. */
function isAgainst(body: Float64Array, near: Float64Array, isFlat: boolean): boolean {
  const flat = isFlat && near[5] - near[2] <= body[5] - body[2];
  for (let k = 0; k < (flat ? 2 : 3); k++) {
    const slack = 0.02 * (body[k + 3] - body[k]);
    if (body[k] - slack > near[k + 3] || body[k + 3] + slack < near[k]) return false;
  }
  return true;
}

/** Wake the bodies that rest against any of these boxes, and those they fell asleep with. */
export function wakeNear(store: EntityStore, boxes: readonly Float64Array[]): void {
  if (boxes.length === 0) return;
  const islands = new Set<number>();
  // What nothing moves has nothing to be woken for
  for (const i of openCensus(store).awake) {
    const island = store.motion[i * MOTION + M_ISLAND];
    if (!(store.rows[i * STRIDE + F_FLAGS] & FLAG_SLEEPING) || islands.has(island)) continue;
    const isFlat = readBounds(store, i, _body);
    if (!boxes.some(near => isAgainst(_body, near, isFlat))) continue;
    rouse(store, i);
    if (island !== 0) islands.add(island);
  }
  if (islands.size > 0) wakeIslands(store, islands);
}

/** Wake an entity that is about to change or go, with its children, and the bodies that rest against them. */
export function wakeAround(store: EntityStore, slot: number): void {
  const boxes: Float64Array[] = [];
  gatherFixed(store, slot, boxes);
  store.disturbed?.push(...boxes);
  wakeNear(store, boxes);
}

/** Wake an entity with its children, and gather the boxes around those of them that nothing moves. */
function gatherFixed(store: EntityStore, slot: number, boxes: Float64Array[]): void {
  wakeBody(store, slot);
  if (store.rows[slot * STRIDE + F_FLAGS] & FLAG_PHYSICS && store.motion[findBody(store, slot) * MOTION + M_INV_MASS] === 0) {
    readBounds(store, slot, _near);
    boxes.push(_near.slice());
  }
  store.eachChild(slot, child => gatherFixed(store, child, boxes));
}
