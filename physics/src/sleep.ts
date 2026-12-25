/**
 * Bodies at rest are put to sleep, so they cost nothing until something happens to them.
 * Those that touch or are joined rest on each other: they fall asleep together, and
 * whatever wakes one wakes them all.
 */
import {
  EntityStore, STRIDE, F_VX, F_WX, F_MOVE_X, F_MOVE_Y, F_FLAGS, F_ISLAND, F_INV_MASS,
  FLAG_PHYSICS, FLAG_SLEEPING,
} from "./EntityStore.js";
import { B_INV, B_REACH, BODY, bodies, countBodies, slotAt } from "./bodies.js";
import { findBody } from "./family.js";
import { readBounds, readSolid, makeSolid } from "./shapes.js";

/** How much of its size a body that rests on something may still move in a second, and one that is on its own. */
const REST_SPEED = 0.05, DRIFT_SPEED = 0.001;
/** How many steps a body has to be at rest: a second and a half. */
const REST_STEPS = 90;
/** How much of a body's motion is this step's, the rest being the steps' before. */
const MOTION_BIAS = 0.2;

let _group = new Int32Array(0);
/** 1 for a body that rests on another, 2 for one that isn't to rest yet. */
let _touched = new Uint8Array(0);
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
  }
  for (let i = 0; i < store.count; i++) { _group[i] = i; _touched[i] = 0; }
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

/** Put the groups to sleep that have all been at rest for long enough. */
export function sleepAtRest(store: EntityStore, slots: number[]): void {
  const d = store.data;
  const reaches = new Map<number, number>();
  for (let i = 1; i < countBodies(); i++) reaches.set(slotAt(i), bodies[i * BODY + B_REACH]);
  for (const slot of slots) {
    const b = slot * STRIDE, flags = d[b + F_FLAGS];
    if (d[b + F_INV_MASS] === 0 || flags & FLAG_SLEEPING) continue;
    let reach = reaches.get(slot);
    if (reach === undefined) {
      const { half } = readSolid(store, slot, _solid);
      reach = Math.max(half[0], half[1], half[2]);
    }
    const vx = d[b + F_VX], vy = d[b + F_VX + 1], vz = d[b + F_VX + 2], wx = d[b + F_WX], wy = d[b + F_WX + 1], wz = d[b + F_WX + 2];
    // Math.hypot is many times slower, and this is for every body that is awake
    const speed = Math.sqrt(vx * vx + vy * vy + vz * vz) + Math.sqrt(wx * wx + wy * wy + wz * wz) * reach;
    const motion = store.motion[slot] = MOTION_BIAS * speed + (1 - MOTION_BIAS) * store.motion[slot];
    const still = _touched[slot] < 2 && motion <= 2 * reach * (_touched[slot] ? REST_SPEED : DRIFT_SPEED) && !(d[b + F_MOVE_X] || d[b + F_MOVE_Y]);
    store.sleepFrames[slot] = still ? Math.min(store.sleepFrames[slot] + 1, REST_STEPS) : 0;
  }

  const restless = new Set<number>();
  for (const slot of slots) if (d[slot * STRIDE + F_INV_MASS] > 0 && store.sleepFrames[slot] < REST_STEPS) restless.add(findGroup(slot));
  const names = new Map<number, number>();
  for (const slot of slots) {
    const b = slot * STRIDE, group = findGroup(slot);
    if (d[b + F_INV_MASS] === 0 || d[b + F_FLAGS] & FLAG_SLEEPING || restless.has(group)) continue;
    if (!names.has(group)) names.set(group, ++_island);
    d.fill(0, b + F_VX, b + F_VX + 3);
    d.fill(0, b + F_WX, b + F_WX + 3);
    d[b + F_ISLAND] = names.get(group)!;
    d[b + F_FLAGS] |= FLAG_SLEEPING;
  }
}

function rouse(store: EntityStore, slot: number): void {
  store.data[slot * STRIDE + F_FLAGS] &= ~FLAG_SLEEPING;
  store.motion[slot] = 0;
  store.sleepFrames[slot] = 0;
}

/** Wake a sleeping body, and those it fell asleep with. */
export function wakeBody(store: EntityStore, slot: number): void {
  const d = store.data, b = slot * STRIDE;
  if (!(d[b + F_FLAGS] & FLAG_SLEEPING)) return;
  rouse(store, slot);
  const island = d[b + F_ISLAND];
  if (island === 0) return;
  for (let i = 0; i < store.count; i++) {
    if (d[i * STRIDE + F_ISLAND] === island && d[i * STRIDE + F_FLAGS] & FLAG_SLEEPING) rouse(store, i);
  }
}

/** Wake an entity that is about to change or go, with its children, and the bodies that rest against them. */
export function wakeAround(store: EntityStore, slot: number): void {
  const d = store.data;
  wakeBody(store, slot);
  if (d[slot * STRIDE + F_FLAGS] & FLAG_PHYSICS && d[findBody(store, slot) * STRIDE + F_INV_MASS] === 0) {
    readBounds(store, slot, _near);
    for (let i = 0; i < store.count; i++) {
      if (!(d[i * STRIDE + F_FLAGS] & FLAG_SLEEPING)) continue;
      const flat = readBounds(store, i, _body) && _near[5] - _near[2] <= _body[5] - _body[2];
      let apart = false;
      for (let k = 0; k < (flat ? 2 : 3) && !apart; k++) {
        const slack = 0.02 * (_body[k + 3] - _body[k]);
        apart = _body[k] - slack > _near[k + 3] || _body[k + 3] + slack < _near[k];
      }
      if (!apart) wakeBody(store, i);
    }
  }
  for (const id of store.meta[slot]?.children ?? []) {
    const child = store.slot(id);
    if (child !== -1) wakeAround(store, child);
  }
}
