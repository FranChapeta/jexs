/**
 * Which bodies of a world may touch in a step. Each has a box around all the way it goes
 * in it, and the boxes are gone through in the order they begin along one axis, so each
 * is only compared with those that begin before it ends. That needs no size to be known
 * of a world, be it in pixels or meters, or of what is in it.
 *
 * What is at rest is only compared with what isn't, and while the store wasn't told that it
 * changed it isn't read or put in order again: a level costs little however much there is
 * of it.
 */
import {
  EntityStore, STRIDE, F_FLAGS, FLAG_SLEEPING, FLAG_TRIGGER, MOTION, M_INV_MASS,
} from "./EntityStore.js";
import { maskAllows } from "./collision.js";
import { pairKey } from "./bodies.js";
import { readBounds } from "./shapes.js";
import { isWalker, reachDown } from "./walkers.js";

/** How far apart, of the smaller one's size, two bodies are still held apart: ones that lie on each other touch by nothing. */
const NEAR = 0.01;
/** How much more spread out along another axis the bodies have to be to go through them along that one. */
const TURN_AXIS = 1.5;
/** Added to the key of a pair whose second body doesn't move, to come after all others. */
const STILL = 2 ** 41;
/** Which list a body is in. */
const ACTIVE = 1, RESTING = 2;
/** Numbers of how spread out a list is: how many boxes it has along x, y and z, the sum of their middles and that of those squared, and whether any is flat. */
const SPREAD = 10;
/** Numbers kept of each body in a list, in its order: where its box begins and ends along the axis, and then along the second one. */
const SPAN = 4;

/** How far a body goes that nothing moves. */
const _none = new Float64Array(3);

const _worlds = new WeakMap<EntityStore, Neighbors>();

/** The neighbors of a store's bodies. */
export function openNeighbors(store: EntityStore): Neighbors {
  let world = _worlds.get(store);
  if (!world) _worlds.set(store, world = new Neighbors(store));
  world.open();
  return world;
}

export class Neighbors {
  /** What each body takes up: its lowest x, y and z, then its highest. */
  bounds = new Float64Array(0);
  /** The same for all the way it goes in the step, and what is near. */
  private reach = new Float64Array(0);
  /** Which of them are flat. */
  private flat = new Uint8Array(0);
  /** What the store's `touched` had for each when it was last read, or NaN if it was awake. */
  private seen = new Float64Array(0);
  /** Which list each is in, or 0 for neither. */
  private list = new Uint8Array(0);
  /** The step each was last read in. */
  private readIn = new Float64Array(0);
  private step = 0;
  /** Bodies nothing moves that were at rest as they were taken in, how many, and the step that was last still so in: `readIn` isn't kept up for each. */
  private settled = new Uint8Array(0);
  private settledCount = 0;
  private settledIn = 0;
  /** The others of those that nothing moves. */
  private unsettled: number[] = [];
  /** How often the store's meshes had changed at the last step, and whether they have since. */
  private meshChanges = -1;
  private newMeshes = false;
  /** Those that have to be compared with the ones at rest, in the order their boxes begin along `axis`: they are awake, or have changed, or are triggers. */
  private active: number[] = [];
  /** Those at rest, in the same order. */
  private resting: number[] = [];
  /** How many at rest were read in this step, and whether the list may have ones that aren't in order yet. */
  private restingRead = 0;
  private newResting = false;
  private restingSpread: Float64Array = new Float64Array(SPREAD);
  private axis = 0;
  /** The axis most of those that meet along the first are told apart by. */
  private second = 1;
  /** The spans of each list, side by side as they are gone through. */
  private activeSpans: Float64Array = new Float64Array(0);
  private restingSpans: Float64Array = new Float64Array(0);

  constructor(private readonly store: EntityStore) {}

  /** Start a step. */
  open(): void {
    this.step++;
    this.restingRead = 0;
    const { count, meshes } = this.store;
    this.newMeshes = this.meshChanges !== meshes.changes;
    this.meshChanges = meshes.changes;
    if (this.flat.length >= count) return;
    this.bounds = new Float64Array(count * 12);
    this.reach = new Float64Array(count * 12);
    this.flat = new Uint8Array(count * 2);
    this.seen = new Float64Array(count * 2).fill(NaN);
    this.list = new Uint8Array(count * 2);
    this.readIn = new Float64Array(count * 2);
    this.settled = new Uint8Array(count * 2);
    this.settledCount = 0;
    this.active.length = this.resting.length = 0;
    this.newResting = true;
  }

  /** Read again what a body takes up. */
  readBounds(slot: number): void {
    this.flat[slot] = readBounds(this.store, slot, this.bounds, slot * 6) ? 1 : 0;
  }

  /**
   * Take in the bodies that nothing moves. If they are the `same` as in the last step, and the store wasn't told of any since,
   * those at rest are taken in all at once.
   */
  takeStill(slots: readonly number[], isSame: boolean): void {
    const { settled, readIn, step } = this, before = this.settledIn === step - 1;
    let rest = this.unsettled;
    if (!isSame || !before || this.newMeshes || this.settledCount + rest.length !== slots.length) {
      for (const slot of slots) if (settled[slot] && before) readIn[slot] = step - 1;
      settled.fill(0);
      this.settledCount = 0;
      rest = slots.slice();
    }
    this.restingRead += this.settledCount;
    this.settledIn = step;
    this.unsettled = [];
    for (const slot of rest) {
      if (!this.keep(slot)) this.read(slot, slot, _none);
      if (this.list[slot] === RESTING) { settled[slot] = 1; this.settledCount++; }
      else this.unsettled.push(slot);
    }
  }

  /** Whether a body was read in this step. */
  private isRead(slot: number): boolean {
    return this.readIn[slot] === this.step || (this.settled[slot] === 1 && this.settledIn === this.step);
  }

  /** Take in a body that nothing moves as it was in the last step. Returns false if it has to be read again. */
  private keep(slot: number): boolean {
    const { readIn, step } = this;
    if (this.list[slot] !== RESTING || readIn[slot] !== step - 1 || this.seen[slot] !== this.store.touched[slot] || this.newMeshes) return false;
    readIn[slot] = step;
    this.restingRead++;
    return true;
  }

  /** Take in a body that went by `move` in this step, as part of `body`. */
  read(slot: number, body: number, move: Float64Array): void {
    const { store, seen, readIn, step } = this, { rows, touched } = store;
    const awake = store.motion[body * MOTION + M_INV_MASS] > 0 && !(rows[body * STRIDE + F_FLAGS] & FLAG_SLEEPING);
    // What a step moves is told of when it is over. Of what isn't awake, that is only what something else carries along
    const isMoved = awake || readIn[slot] !== step - 1 || seen[slot] !== touched[slot] || (store.parents[slot] !== -1 && store.isBetween(slot));
    readIn[slot] = step;
    // An awake one may end the step elsewhere than it is now
    seen[slot] = awake ? NaN : touched[slot];

    let active = isMoved || (rows[slot * STRIDE + F_FLAGS] & FLAG_TRIGGER) !== 0;
    // A mesh may be registered after the entity that is drawn with it
    if (isMoved || (this.newMeshes && store.meshIndex[slot] !== -1)) active = this.readReach(slot, move) || active;

    if (!active) this.restingRead++;
    if (this.list[slot] === (active ? ACTIVE : RESTING)) return;
    this.list[slot] = active ? ACTIVE : RESTING;
    (active ? this.active : this.resting).push(slot);
    if (!active) this.newResting = true;
  }

  /** Read again what a body takes up on its way through the step. Returns whether that isn't what it was. */
  private readReach(slot: number, move: Float64Array): boolean {
    const { bounds, reach } = this, b = slot * 6;
    this.readBounds(slot);
    const near = NEAR * this.longestSide(slot);
    let changed = false;
    for (let k = 0; k < 3; k++) {
      const low = Math.min(bounds[b + k], bounds[b + k] - move[k]) - near, high = Math.max(bounds[b + k + 3], bounds[b + k + 3] - move[k]) + near;
      if (reach[b + k] !== low || reach[b + k + 3] !== high) changed = true;
      // One that is nowhere is near nothing
      reach[b + k] = low === low ? low : Infinity;
      reach[b + k + 3] = high === high ? high : -Infinity;
    }
    if (isWalker(this.store, slot)) {
      reachDown(this.store, slot, reach, b);
      return true;
    }
    return changed;
  }

  /** The longest side of what a body takes up. */
  private longestSide(slot: number): number {
    const o = this.bounds, b = slot * 6;
    return Math.max(o[b + 3] - o[b], o[b + 4] - o[b + 1], o[b + 5] - o[b + 2]);
  }

  /** How near each other two bodies have to be, where they are now, to be held apart, or -1 if they aren't that near. */
  readNear(sa: number, sb: number): number {
    const o = this.bounds, a = sa * 6, b = sb * 6, near = NEAR * Math.min(this.longestSide(sa), this.longestSide(sb));
    // Two flat entities collide in 2D whatever their z
    const dims = this.flat[sa] && this.flat[sb] ? 2 : 3;
    for (let k = 0; k < dims; k++) {
      if (o[a + k] >= o[b + k + 3] + near || o[b + k] >= o[a + k + 3] + near) return -1;
    }
    return near;
  }

  /** Drop from a list the bodies that went to the other one, or weren't read in this step. */
  private keepRead(slots: number[], which: number): void {
    const { list } = this;
    let kept = 0;
    for (const slot of slots) {
      if (list[slot] !== which) continue;
      if (this.isRead(slot)) slots[kept++] = slot;
      else list[slot] = 0;
    }
    slots.length = kept;
  }

  private readSpread(slots: number[]): Float64Array {
    const { reach, flat } = this, out = new Float64Array(SPREAD);
    for (const slot of slots) {
      if (flat[slot]) out[9] = 1;
      for (let k = 0; k < 3; k++) {
        const mid = (reach[slot * 6 + k] + reach[slot * 6 + k + 3]) / 2;
        if (!Number.isFinite(mid)) continue;
        out[k]++; out[k + 3] += mid; out[k + 6] += mid * mid;
      }
    }
    return out;
  }

  /** Put the bodies read in this step in the order they begin along the axis they are the most spread out on. */
  private sortBodies(): void {
    const { reach, active, resting } = this;
    this.keepRead(active, ACTIVE);
    const restingChanged = this.newResting || this.restingRead !== resting.length;
    if (restingChanged) {
      this.keepRead(resting, RESTING);
      this.restingSpread = this.readSpread(resting);
      this.newResting = false;
    }

    const a = this.readSpread(active), r = this.restingSpread, spread = [0, 0, 0];
    // Two flat ones may touch however far apart they are along z
    const dims = a[9] || r[9] ? 2 : 3;
    for (let k = 0; k < dims; k++) {
      const count = a[k] + r[k];
      if (count > 0) spread[k] = (a[k + 6] + r[k + 6]) / count - ((a[k + 3] + r[k + 3]) / count) ** 2;
    }
    let widest = this.axis < dims ? this.axis : 0;
    for (let k = 0; k < dims; k++) if (spread[k] > spread[widest] * TURN_AXIS) widest = k;
    const begin = (a: number, b: number) => reach[a * 6 + widest] - reach[b * 6 + widest] || a - b;
    active.sort(begin);
    if (restingChanged || widest !== this.axis) resting.sort(begin);
    let second = widest === 0 ? 1 : 0;
    if (dims === 3 && spread[3 - widest - second] > spread[second]) second = 3 - widest - second;
    this.activeSpans = this.readSpans(active, this.activeSpans, widest, second);
    if (restingChanged || widest !== this.axis || second !== this.second) this.restingSpans = this.readSpans(resting, this.restingSpans, widest, second);
    this.axis = widest;
    this.second = second;
  }

  /** Read the spans of a list into `out`, or into a longer one if they don't fit. */
  private readSpans(slots: number[], out: Float64Array, axis: number, second: number): Float64Array {
    const { reach } = this;
    if (out.length < slots.length * SPAN) out = new Float64Array(slots.length * SPAN * 2);
    for (let i = 0, o = 0; i < slots.length; i++, o += SPAN) {
      const b = slots[i] * 6;
      out[o] = reach[b + axis]; out[o + 1] = reach[b + axis + 3];
      out[o + 2] = reach[b + second]; out[o + 3] = reach[b + second + 3];
    }
    return out;
  }

  /**
   * The pairs of bodies whose boxes meet, one of them moving and not both at rest, by
   * `pairKey`. Those of two that move come first, then those with one that doesn't,
   * which is the second and has `STILL` added. `moves` says which do.
   */
  findPairs(moves: Uint8Array): Float64Array {
    this.sortBodies();
    const { active, resting, activeSpans: spans } = this, keys: number[] = [];
    for (let i = 0; i < active.length; i++) {
      const o = i * SPAN, end = spans[o + 1], low = spans[o + 2], high = spans[o + 3];
      for (let j = i + 1, p = o + SPAN; j < active.length && spans[p] <= end; j++, p += SPAN) {
        if (spans[p + 2] <= high && spans[p + 3] >= low) this.addPair(active[i], active[j], moves, keys);
      }
    }
    if (active.length > 0) {
      this.sweep(active, spans, resting, this.restingSpans, true, moves, keys);
      this.sweep(resting, this.restingSpans, active, spans, false, moves, keys);
    }
    return Float64Array.from(keys).sort();
  }

  /** Compare each of `slots` with those of `others` that begin within it, or right where it does if `ties`. */
  private sweep(slots: number[], spans: Float64Array, others: number[], otherSpans: Float64Array, ties: boolean, moves: Uint8Array, keys: number[]): void {
    let from = 0;
    for (let i = 0; i < slots.length; i++) {
      const o = i * SPAN, begin = spans[o], end = spans[o + 1], low = spans[o + 2], high = spans[o + 3];
      while (from < others.length && (otherSpans[from * SPAN] < begin || (!ties && otherSpans[from * SPAN] === begin))) from++;
      for (let j = from, p = from * SPAN; j < others.length && otherSpans[p] <= end; j++, p += SPAN) {
        if (otherSpans[p + 2] <= high && otherSpans[p + 3] >= low) this.addPair(slots[i], others[j], moves, keys);
      }
    }
  }

  /** Add the key of two bodies to `keys` if their boxes meet, and they may touch. */
  private addPair(sa: number, sb: number, moves: Uint8Array, keys: number[]): void {
    if (!moves[sa] && !moves[sb]) return;
    const { store, reach, flat } = this, a = sa * 6, b = sb * 6, dims = flat[sa] && flat[sb] ? 2 : 3;
    for (let k = 0; k < dims; k++) if (reach[a + k] > reach[b + k + 3] || reach[b + k] > reach[a + k + 3]) return;
    if (!maskAllows(store, sa, sb)) return;
    if (moves[sa] && moves[sb]) keys.push(pairKey(Math.min(sa, sb), Math.max(sa, sb)));
    else keys.push(STILL + (moves[sa] ? pairKey(sa, sb) : pairKey(sb, sa)));
  }
}

/** The first and the second slot of a pair `findPairs` found. */
export const readFirst = (key: number): number => Math.floor((key >= STILL ? key - STILL : key) / 0x100000);
export const readSecond = (key: number): number => (key >= STILL ? key - STILL : key) % 0x100000;
