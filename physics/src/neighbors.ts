/**
 * Which bodies of a world may touch in a step. Each has a box around all the way it goes
 * in it, and the boxes are gone through in the order they begin along one axis, so each
 * is only compared with those that begin before it ends. That needs no size to be known
 * of a world, be it in pixels or meters, or of what is in it.
 *
 * What is at rest is only compared with what isn't, and while it hasn't changed since the
 * last step it isn't read or put in order again: a level costs little however much there
 * is of it.
 */
import {
  EntityStore, STRIDE, F_TX, F_FLAGS, F_INV_MASS, FLAG_SLEEPING, FLAG_TRIGGER,
} from "./EntityStore.js";
import { maskAllows } from "./collision.js";
import { pairKey } from "./bodies.js";
import { readBounds } from "./shapes.js";

/** How far apart, of the smaller one's size, two bodies are still held apart: ones that lie on each other touch by nothing. */
const NEAR = 0.01;
/** Numbers kept of what a body was in the last step: where it was and how it was turned, and what it may touch. */
const SEEN = 14;
/** How much more spread out along another axis the bodies have to be to go through them along that one. */
const TURN_AXIS = 1.5;
/** Added to the key of a pair whose second body doesn't move, to come after all others. */
const STILL = 2 ** 41;
/** Which list a body is in. */
const ACTIVE = 1, RESTING = 2;
/** Numbers of how spread out a list is: how many boxes it has along x, y and z, the sum of their middles and that of those squared, and whether any is flat. */
const SPREAD = 10;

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
  private seen = new Float64Array(0);
  /** Which list each is in, or 0 for neither. */
  private list = new Uint8Array(0);
  /** The step each was last read in. */
  private readIn = new Float64Array(0);
  private step = 0;
  /** Those that have to be compared with the ones at rest, in the order their boxes begin along `axis`: they are awake, or have changed, or are triggers. */
  private active: number[] = [];
  /** Those at rest, in the same order. */
  private resting: number[] = [];
  /** How many at rest were read in this step, and whether the list may have ones that aren't in order yet. */
  private restingRead = 0;
  private newResting = false;
  private restingSpread: Float64Array = new Float64Array(SPREAD);
  private axis = 0;

  constructor(private readonly store: EntityStore) {}

  /** Start a step. */
  open(): void {
    this.step++;
    this.restingRead = 0;
    const { count } = this.store;
    if (this.flat.length >= count) return;
    this.bounds = new Float64Array(count * 12);
    this.reach = new Float64Array(count * 12);
    this.flat = new Uint8Array(count * 2);
    this.seen = new Float64Array(count * 2 * SEEN).fill(NaN);
    this.list = new Uint8Array(count * 2);
    this.readIn = new Float64Array(count * 2);
    this.active.length = this.resting.length = 0;
    this.newResting = true;
  }

  /** Read again what a body takes up. */
  readBounds(slot: number): void {
    this.flat[slot] = readBounds(this.store, slot, this.bounds, slot * 6) ? 1 : 0;
  }

  /** Whether a body is as it was in the last step. Takes in how it is now. */
  private isAsSeen(slot: number): boolean {
    const { store, seen } = this, d = store.data, s = slot * SEEN;
    const carried = !!store.meta[slot]?.parent;
    const from = carried ? store.getWorldTransform(slot) : d, at = carried ? 0 : slot * STRIDE + F_TX;
    const flags = d[slot * STRIDE + F_FLAGS] & ~FLAG_SLEEPING, shape = store.shapeType[slot], group = store.groupId[slot], mask = store.maskBits[slot];
    let same = seen[s + 10] === flags && seen[s + 11] === shape && seen[s + 12] === group && seen[s + 13] === mask;
    for (let k = 0; k < 10; k++) {
      if (seen[s + k] !== from[at + k]) { seen[s + k] = from[at + k]; same = false; }
    }
    if (!same) { seen[s + 10] = flags; seen[s + 11] = shape; seen[s + 12] = group; seen[s + 13] = mask; }
    return same;
  }

  /** Take in a body that went by `move` in this step, as part of `body`. */
  read(slot: number, body: number, move: Float64Array): void {
    const { store } = this;
    if (this.readIn[slot] !== this.step - 1 || this.step === 1) this.seen[slot * SEEN] = NaN;
    this.readIn[slot] = this.step;

    const flags = store.data[body * STRIDE + F_FLAGS], awake = store.data[body * STRIDE + F_INV_MASS] > 0 && !(flags & FLAG_SLEEPING);
    const same = this.isAsSeen(slot);
    let active = awake || !same || (store.data[slot * STRIDE + F_FLAGS] & FLAG_TRIGGER) !== 0;
    // A mesh may be registered after the entity that is drawn with it
    if (!same || awake || store.meshIndex[slot] !== -1) active = this.readReach(slot, move) || active;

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
    const { list, readIn, step } = this;
    let kept = 0;
    for (const slot of slots) {
      if (list[slot] !== which) continue;
      if (readIn[slot] === step) slots[kept++] = slot;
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
    this.axis = widest;
  }

  /**
   * The pairs of bodies whose boxes meet, one of them moving and not both at rest, by
   * `pairKey`. Those of two that move come first, then those with one that doesn't,
   * which is the second and has `STILL` added. `moves` says which do.
   */
  findPairs(moves: Uint8Array): Float64Array {
    this.sortBodies();
    const { store, reach, active, resting, flat, axis } = this, keys: number[] = [];

    const compare = (sa: number, sb: number): void => {
      if (!moves[sa] && !moves[sb]) return;
      const a = sa * 6, b = sb * 6, dims = flat[sa] && flat[sb] ? 2 : 3;
      for (let k = 0; k < dims; k++) if (reach[a + k] > reach[b + k + 3] || reach[b + k] > reach[a + k + 3]) return;
      if (!maskAllows(store, sa, sb)) return;
      if (moves[sa] && moves[sb]) keys.push(pairKey(Math.min(sa, sb), Math.max(sa, sb)));
      else keys.push(STILL + (moves[sa] ? pairKey(sa, sb) : pairKey(sb, sa)));
    };
    /** Compare each of `slots` with those of `others` that begin within it, or right where it does if `ties`. */
    const sweep = (slots: number[], others: number[], ties: boolean): void => {
      let from = 0;
      for (const slot of slots) {
        const low = reach[slot * 6 + axis], high = reach[slot * 6 + axis + 3];
        for (; from < others.length; from++) {
          const begin = reach[others[from] * 6 + axis];
          if (begin > low || (ties && begin === low)) break;
        }
        for (let i = from; i < others.length && reach[others[i] * 6 + axis] <= high; i++) compare(slot, others[i]);
      }
    };
    for (let i = 0; i < active.length; i++) {
      const high = reach[active[i] * 6 + axis + 3];
      for (let j = i + 1; j < active.length && reach[active[j] * 6 + axis] <= high; j++) compare(active[i], active[j]);
    }
    if (active.length > 0) {
      sweep(active, resting, true);
      sweep(resting, active, false);
    }
    return Float64Array.from(keys).sort();
  }
}

/** The slots of a pair `findPairs` found. */
export function readPair(key: number): [number, number] {
  const pair = key >= STILL ? key - STILL : key, sb = pair % 0x100000;
  return [(pair - sb) / 0x100000, sb];
}
