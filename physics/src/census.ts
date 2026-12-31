/**
 * Which entities of a store are bodies, kept from step to step. A level is mostly what nothing moves: that is
 * only looked at again when the store was told of it, so a step takes as long as what goes on in it.
 */
import { EntityStore, STRIDE, F_FLAGS, FLAG_PHYSICS, SHAPE_NONE } from "./EntityStore.js";

/** What a slot has: nothing that collides, a body that has to be looked at in every step, or one that nothing moves. */
const NO_BODY = 0, AWAKE = 1, STILL = 2;

const _all = new WeakMap<EntityStore, Census>();

/** The bodies of a store, as they are now. */
export function openCensus(store: EntityStore): Census {
  let census = _all.get(store);
  if (!census) _all.set(store, census = new Census(store));
  census.refresh();
  return census;
}

export class Census {
  private kinds = new Uint8Array(0);
  /** Which bodies move, by themselves or with one that carries them. */
  moves = new Uint8Array(0);
  /** Those to look at in this step, in the order of their slots. */
  awake: number[] = [];
  /** The still ones, maybe with some that aren't anymore, and which are in there. */
  private still: number[] = [];
  private inStill = new Uint8Array(0);
  /** Of all in there, the groups it is in and those it may touch. */
  private stillGroups = 0;
  private stillMasks = 0;
  /** Those of the still that something may touch, which that is, for which groups and masks it was found, and whether it has to be again. */
  met: number[] = [];
  private inMet = new Uint8Array(0);
  private metGroups = 0;
  private metMasks = 0;
  private isMetNew = true;
  /** What the store's clock was, and how many slots there were. */
  private clock = -1;
  private count = 0;

  constructor(private readonly store: EntityStore) {}

  /** Take in what the store was told of since the last step. */
  refresh(): void {
    const { store } = this, { rows, count, clock } = store, told = store.findTouched(this.clock);
    if (this.kinds.length < count) {
      const grow = (old: Uint8Array) => { const next = new Uint8Array(count * 2); next.set(old); return next; };
      this.kinds = grow(this.kinds);
      this.moves = grow(this.moves);
      this.inStill = grow(this.inStill);
      this.inMet = grow(this.inMet);
    }
    const { kinds, inMet, awake } = this, many = told ? told.length : count;
    let isNew = false, left = false;
    for (let i = 0; i < many; i++) {
      const slot = told ? told[i] : i;
      if (slot >= count) continue;
      const was = kinds[slot], is = (rows[slot * STRIDE + F_FLAGS] & FLAG_PHYSICS) !== 0 ? AWAKE : NO_BODY;
      if (was === is) continue;
      kinds[slot] = is;
      if (inMet[slot]) this.isMetNew = true;
      if (is === AWAKE) { awake.push(slot); isNew = true; } else if (was === AWAKE) left = true;
    }
    for (let slot = count; slot < this.count; slot++) {
      if (kinds[slot] === AWAKE) left = true;
      if (inMet[slot]) this.isMetNew = true;
      kinds[slot] = NO_BODY;
    }
    this.clock = clock;
    this.count = count;
    if (left) this.awake = awake.filter(slot => kinds[slot] === AWAKE);
    if (isNew) this.awake.sort((a, b) => a - b);
  }

  /** Have some of those looked at in this step be left alone until the store is told of them. */
  rest(slots: readonly number[]): void {
    if (slots.length === 0) return;
    const { store, kinds, moves, inStill, still } = this;
    for (const slot of slots) {
      kinds[slot] = STILL;
      moves[slot] = 0;
      if (!inStill[slot]) { inStill[slot] = 1; still.push(slot); }
      this.countGroups(slot);
      if (canMeet(store, slot, this.metGroups, this.metMasks)) this.isMetNew = true;
    }
    this.awake = this.awake.filter(slot => kinds[slot] === AWAKE);
  }

  private countGroups(slot: number): void {
    const { shapeType, groupId, maskBits } = this.store;
    if (shapeType[slot] === SHAPE_NONE) return;
    this.stillGroups |= 1 << groupId[slot];
    this.stillMasks |= maskBits[slot];
  }

  /** The groups that bodies are in, and those they may touch. */
  readGroups(): [groups: number, masks: number] {
    const { groupId, maskBits, shapeType } = this.store;
    let groups = this.stillGroups, masks = this.stillMasks;
    for (const slot of this.awake) {
      if (shapeType[slot] === SHAPE_NONE) continue;
      groups |= 1 << groupId[slot];
      masks |= maskBits[slot];
    }
    return [groups, masks];
  }

  /** Find those of the still that a body may touch, going by the groups there are. Returns whether they are the same as in the last step. */
  findMet(groups: number, masks: number): boolean {
    if (!this.isMetNew && groups === this.metGroups && masks === this.metMasks) return true;
    const { kinds, inStill, inMet, still } = this;
    this.still = [];
    this.met = [];
    this.stillGroups = this.stillMasks = 0;
    for (const slot of still) {
      inStill[slot] = kinds[slot] === STILL ? 1 : 0;
      inMet[slot] = 0;
      if (!inStill[slot]) continue;
      this.still.push(slot);
      this.countGroups(slot);
      if (!canMeet(this.store, slot, groups, masks)) continue;
      inMet[slot] = 1;
      this.met.push(slot);
    }
    this.metGroups = groups;
    this.metMasks = masks;
    this.isMetNew = false;
    return false;
  }
}

/** Whether a body has a shape, and may touch one of these groups or one that has its own in these masks. */
export const canMeet = ({ shapeType, maskBits, groupId }: EntityStore, slot: number, groups: number, masks: number): boolean =>
  shapeType[slot] !== SHAPE_NONE && ((maskBits[slot] & groups) !== 0 || (masks & 1 << groupId[slot]) !== 0);
