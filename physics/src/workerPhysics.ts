/**
 * Physics on a worker thread. The store stays this thread's: the worker keeps a copy
 * of its bodies and steps that. It is given those that are awake or were changed, and
 * hands back those it moved, so what stands still costs nothing, however much of it
 * there is. Buffers are handed over, so no memory is shared. What physics has nothing
 * to do with stays here.
 *
 * What is changed here while the worker steps stands, over what the worker made of
 * it. `WorkerWorld` is this thread's side, and `physicsJob` the worker's, which
 * `runJobs` of `@jexs/core` runs.
 */
import {
  EntityStore, STRIDE, LOCAL, F_TX, F_PX, F_PQX, F_QX, F_FLAGS, FLAG_PHYSICS, FLAG_SLEEPING, SHAPE_MESH,
  type Shape,
  MOTION, M_VX, M_VY, M_VZ, M_WX, M_WY, M_WZ, M_ISLAND, M_STIR, M_INV_MASS, M_STAND, M_CARRY, type EntityMeta,
} from "./EntityStore.js";
import { physicsStep, FIXED_DT, type PhysicsConfig, type Contact } from "./nodes/Physics.js";
import { isUndone, wakeJoined, type Constraint } from "./constraints.js";
import { JOINT_ROWS } from "./jointRows.js";
import type { MeshEntry, Triangles } from "./Mesh.js";
import { readTriangles } from "./collision.js";
import { wakeIslands, wakeNear } from "./sleep.js";
import { startJob, type TaskWorkerLike, type JobSetup } from "@jexs/core";

/** All physics worlds share one worker. */
const PHYSICS_WORKER_KEY = "physics";

const NO_TRIANGLES: Triangles = { positions: new Float32Array(0) };

/** The arrays of a store that go to the worker, side by side in one buffer. */
type Slots = Pick<EntityStore,
  "motion" | "rows" | "locals" | "parents" | "groupId" | "maskBits" | "meshIndex" | "shapeIndex" | "restTime" | "shapeType" | "touched">;

/** How many bytes all of them have for a slot. */
const SLOT_BYTES = (MOTION + 1) * 8 + (STRIDE + LOCAL + 5) * 4 + 2 + 1;

function viewSlots(buffer: ArrayBuffer): Slots {
  const capacity = buffer.byteLength / SLOT_BYTES;
  let end = 0;
  // Those of larger numbers come first, so each begins where its numbers may
  const take = (bytes: number): number => (end += capacity * bytes) - capacity * bytes;
  return {
    motion: new Float64Array(buffer, take(MOTION * 8), capacity * MOTION),
    touched: new Float64Array(buffer, take(8), capacity),
    rows: new Float32Array(buffer, take(STRIDE * 4), capacity * STRIDE),
    locals: new Float32Array(buffer, take(LOCAL * 4), capacity * LOCAL),
    parents: new Int32Array(buffer, take(4), capacity),
    groupId: new Int32Array(buffer, take(4), capacity),
    maskBits: new Int32Array(buffer, take(4), capacity),
    meshIndex: new Int32Array(buffer, take(4), capacity),
    shapeIndex: new Int32Array(buffer, take(4), capacity),
    restTime: new Uint16Array(buffer, take(2), capacity),
    shapeType: new Uint8Array(buffer, take(1), capacity),
  };
}

/** Copy what a step reads of a slot, but for what it is attached to. */
function copySlot(from: Slots, a: number, to: Slots, b: number): void {
  copyRun(from.motion, a, to.motion, b, MOTION);
  copyRun(from.rows, a, to.rows, b, STRIDE);
  copyRun(from.locals, a, to.locals, b, LOCAL);
  to.touched[b] = from.touched[a];
  to.groupId[b] = from.groupId[a];
  to.maskBits[b] = from.maskBits[a];
  to.meshIndex[b] = from.meshIndex[a];
  to.shapeIndex[b] = from.shapeIndex[a];
  to.restTime[b] = from.restTime[a];
  to.shapeType[b] = from.shapeType[a];
}

/** A buffer with room for `count` slots: this one if it fits, and isn't far too large. */
function roomFor(spare: ArrayBuffer, count: number): ArrayBuffer {
  let room = 64;
  while (room < count) room *= 2;
  const has = spare.byteLength / SLOT_BYTES;
  return has >= room && has <= room * 4 ? spare : new ArrayBuffer(room * SLOT_BYTES);
}

/** Copy the `each` numbers of a slot. For that few, a view of them costs more. */
function copyRun(from: Slots[keyof Slots], a: number, to: Slots[keyof Slots], b: number, each: number): void {
  for (let k = 0; k < each; k++) to[b * each + k] = from[a * each + k];
}

/** What the worker is given for a batch of steps. */
interface Batch {
  /** Those of its entities that are awake, or aren't as the worker has them, one after another, and the slot each has there. */
  buffer: ArrayBuffer;
  at: Int32Array<ArrayBuffer>;
  /** What each of all its entities is attached to, when that isn't as in the batch before. */
  parents: Int32Array<ArrayBuffer> | null;
  /** The meshes the worker doesn't have yet, by the `meshIndex` of what uses them, and null for those that are gone. */
  meshes: [number, MeshEntry | null][];
  /** The shapes of models it doesn't have yet, which come after those it has. */
  shapes: Shape[];
  /** The joints, when they aren't those of the batch before, and what each holds. */
  joints: Constraint[] | null;
  holds: Float64Array<ArrayBuffer>;
  steps: number; count: number; width: number; height: number; drawn3d: boolean;
  /** Where the clock of the worker's store goes on from: between two whole numbers, for what it tells of not to be taken for what was told of here. */
  clock: number;
}
/** What it gives back: the bodies it moved, put to sleep or woke, and the slot each has there, what the joints hold now, and the contacts of all the steps. */
interface Stepped { buffer: ArrayBuffer; at: Int32Array<ArrayBuffer>; holds: Float64Array<ArrayBuffer>; contacts: Float64Array<ArrayBuffer> }

/** Numbers a contact goes across as: slotA, slotB, nx, ny, nz, depth, trigger, where it is, or NaN if it wasn't solved, its speed and its impulse. */
const CONTACT = 12;

/** Numbers what a joint holds goes across as: the slots of its entities, its last pull and twist, NaN for none, how far apart it was, and what each axis of a general one was given. */
const HOLD = 9 + JOINT_ROWS;

function readHolds(joints: Constraint[], slotOf: (id: string) => number): Float64Array<ArrayBuffer> {
  const holds = new Float64Array(joints.length * HOLD).fill(NaN);
  joints.forEach(({ entityA, entityB, pull, twist, seen, given }, i) => {
    const at = i * HOLD;
    // The world has no slot
    [entityA, entityB].forEach((id, k) => { holds[at + k] = id === "" ? -1 : slotOf(id); });
    if (pull) holds.set(pull, at + 2);
    if (twist) holds.set(twist, at + 5);
    if (seen !== undefined) holds[at + 8] = seen;
    if (given) holds.set(given, at + 9);
  });
  return holds;
}

/** Take what a joint holds, but for the slots. */
function takeHold(joint: Constraint, holds: Float64Array, i: number): void {
  const at = i * HOLD, seen = holds[at + 8];
  joint.pull = Number.isNaN(holds[at + 2]) ? undefined : [...holds.subarray(at + 2, at + 5)];
  joint.twist = Number.isNaN(holds[at + 5]) ? undefined : [...holds.subarray(at + 5, at + 8)];
  joint.seen = Number.isNaN(seen) ? undefined : seen;
  joint.given = Number.isNaN(holds[at + 9]) ? undefined : [...holds.subarray(at + 9, at + HOLD)];
}

/** What a step changes of a body in its `motion`. */
const SPEEDS = [M_VX, M_VY, M_VZ, M_WX, M_WY, M_WZ];
/** Where a row has the place and rotation of a step before. */
const WAS = [F_PX, F_PX + 1, F_PX + 2, F_PQX, F_PQX + 1, F_PQX + 2, F_PQX + 3];
/** Numbers kept of what the worker was given for a slot: the place it has as its own, those speeds, its rotation, the flags and how long it was at rest. */
const KEPT = 15, K_SPEEDS = 3, K_Q = 9, K_FLAGS = 13, K_REST = 14;

/** What `WorkerWorld.places` has for a slot the worker isn't given, and for one that has no place there yet. */
const LEFT_OUT = -1, NO_PLACE = -2;

/** Numbers each world's job on the shared worker. */
let nextJob = 0;

/** A world the worker steps. */
export class WorkerWorld {
  /** How many steps the worker was given and `take` hasn't been called for, or 0. */
  steps = 0;
  /** How many steps the last `take` brought: what it moved is drawn on its way through all of them, while the worker is at the next. */
  span = 1;
  private stepped: Stepped | null = null;
  /**
   * The entities the worker has, by the slot each has there: the bodies, what they are attached to and what joints hold.
   * Each keeps its place, by which the worker knows what pressed on what in the step before.
   */
  private readonly entities: EntityMeta[] = [];
  /** The slots they have here, or -1, and what they were when the worker was given them. */
  private slots: number[] = [];
  private given = new Float64Array(0);
  /** What `touched` was for each as the worker was last given it, or NaN if it has to be given it again. */
  private sent = new Float64Array(0);
  /** What each was attached to then, by the slots there. */
  private parents = new Int32Array(0);
  /** The place on the worker of each slot here. */
  private places = new Int32Array(0);
  /** The joints the worker has. */
  private joints: Constraint[] = [];
  /** The meshes it has, by their `meshIndex`, with their ids and whether that is with their triangles. */
  private readonly meshes = new Map<number, { id: string; entry: MeshEntry; whole: boolean }>();
  /** How many of the shapes of models it has. */
  private shapes = 0;
  /** The buffer that goes back and forth, while it is here. */
  private spare = new ArrayBuffer(0);
  private readonly job;

  constructor(makeWorker: () => TaskWorkerLike, private readonly store: EntityStore, config: PhysicsConfig, onFail: () => void) {
    // Every world in the realm shares the worker, whichever resolver it is of, so its
    // name isn't enough: two on one selector never replace or end each other's job
    this.job = startJob(makeWorker, PHYSICS_WORKER_KEY, `${store.name}#${++nextJob}`, config, {
      done: (data) => { this.stepped = data as Stepped; },
      failed: (why) => {
        console.error("[physics] The worker failed, so physics steps on this thread:", why);
        this.stop(0);
        onFail();
      },
    });
  }

  /** Whether the steps it was given are done. */
  isDone(): boolean {
    return this.stepped !== null;
  }

  /** Give the worker the bodies and joints as they are now, to step. A joint whose entity is gone is dropped from `joints`. */
  give(steps: number, joints: Constraint[]): void {
    const { store } = this, { width, height, drawn3d } = store;
    for (let i = joints.length - 1; i >= 0; i--) {
      if (isUndone(store, joints[i])) joints.splice(i, 1);
    }
    this.findPlaces(joints);
    const { slots, places } = this, count = slots.length, parents = this.readParents(), at = this.findChanged();
    const buffer = roomFor(this.spare, at.length), to = viewSlots(buffer);
    for (let k = 0; k < at.length; k++) {
      const i = at[k], slot = slots[i], stand = store.motion[slot * MOTION + M_STAND];
      copySlot(store, slot, to, k);
      if (stand > 0) to.motion[k * MOTION + M_STAND] = Math.max(places[stand - 1], -1) + 1;
      keepSlot(store, slot, this.given, i);
      this.sent[i] = store.touched[slot];
    }
    this.steps = steps;
    store.disturbed = [];
    const isSame = joints.length === this.joints.length && joints.every((joint, i) => joint === this.joints[i]);
    if (!isSame) this.joints = joints.slice();
    const holds = readHolds(joints, id => places[store.slot(id)]);
    const batch: Batch = { buffer, at, parents, meshes: this.readMeshes(), shapes: store.shapes.slice(this.shapes), joints: isSame ? null : joints, holds, steps, count, width, height, drawn3d, clock: store.clock + 0.5 };
    this.shapes = store.shapes.length;
    this.job.run(batch, [buffer, at.buffer, holds.buffer, ...(parents ? [parents.buffer] : [])]);
  }

  /** What each entity is attached to, by the slots on the worker, or null if that is what the worker has. */
  private readParents(): Int32Array<ArrayBuffer> | null {
    const { store, slots, places } = this, now = new Int32Array(slots.length);
    let isSame = now.length === this.parents.length;
    for (let i = 0; i < now.length; i++) {
      const parent = store.parents[slots[i]];
      now[i] = parent === -1 ? -1 : places[parent];
      isSame &&= now[i] === this.parents[i];
    }
    if (isSame) return null;
    this.parents = now;
    return now.slice();
  }

  /** The slots on the worker of what is awake there or here, or was changed since the worker was given it. */
  private findChanged(): Int32Array<ArrayBuffer> {
    const { store, slots, given, sent } = this, { rows, motion, touched } = store, changed: number[] = [];
    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i], flags = rows[slot * STRIDE + F_FLAGS];
      const kept = flags & FLAG_PHYSICS && motion[slot * MOTION + M_INV_MASS] !== 0 ? flags : 0;
      if (sent[i] !== touched[slot] || given[i * KEPT + K_FLAGS] !== kept || (kept && !(kept & FLAG_SLEEPING))) changed.push(i);
    }
    return Int32Array.from(changed);
  }

  /** Take in which entities the worker is to have now. The last takes the place of one that goes, as in a store, and new ones come after. */
  private findPlaces(joints: Constraint[]): void {
    const { store, entities, slots } = this, { rows, parents, count } = store;
    if (this.places.length < count) this.places = new Int32Array(store.capacity);
    const places = this.places.fill(LEFT_OUT);
    const add = (slot: number): void => {
      for (let i = slot; i !== -1 && places[i] === LEFT_OUT; i = parents[i]) places[i] = NO_PLACE;
    };
    for (let slot = 0; slot < count; slot++) if (rows[slot * STRIDE + F_FLAGS] & FLAG_PHYSICS) add(slot);
    for (const { entityA, entityB } of joints) { add(store.slot(entityA)); add(store.slot(entityB)); }

    for (let i = 0; i < entities.length;) {
      const slot = findEntity(store, entities[i], slots[i]);
      if (slot !== -1 && places[slot] === NO_PLACE) {
        places[slot] = i;
        slots[i++] = slot;
        continue;
      }
      const last = entities.pop(), lastSlot = slots.pop();
      if (i < entities.length && last && lastSlot !== undefined) { entities[i] = last; slots[i] = lastSlot; }
      this.sent[i] = NaN;
    }
    // Those that come after are new there
    this.sent.fill(NaN, entities.length);
    for (let slot = 0; slot < count; slot++) {
      const meta = store.meta[slot];
      if (places[slot] !== NO_PLACE || !meta) continue;
      places[slot] = entities.push(meta) - 1;
      slots.push(slot);
    }
    if (this.sent.length >= slots.length) return;
    this.sent = regrow(this.sent, slots.length * 2).fill(NaN, this.sent.length);
    this.given = regrow(this.given, slots.length * 2 * KEPT);
  }

  /** What the worker is to be given of the meshes of its entities: the box of each, and its triangles if a body collides as them. And which it has that are gone. */
  private readMeshes(): Batch["meshes"] {
    const { store } = this, meshes: Batch["meshes"] = [];
    for (const [index, { id }] of this.meshes) {
      if (store.meshes.has(id)) continue;
      this.meshes.delete(index);
      meshes.push([index, null]);
    }
    for (const slot of this.slots) {
      const whole = store.shapeType[slot] === SHAPE_MESH && (store.rows[slot * STRIDE + F_FLAGS] & FLAG_PHYSICS) !== 0, shape = store.shapeIndex[slot];
      const index = whole && shape !== -1 ? store.shapes[shape].mesh : store.meshIndex[slot], entry = store.meshes.get(store.meshNames[index]);
      if (!entry) continue;
      const had = this.meshes.get(index);
      if (had?.entry === entry && (had.whole || !whole)) continue;
      this.meshes.set(index, { id: store.meshNames[index], entry, whole });
      // Copied on their own, as they may be a part of a whole file, which would all be sent
      const { positions, indices } = whole ? readTriangles(entry) : NO_TRIANGLES;
      meshes.push([index, { bounds: entry.bounds, positions: positions.slice(), indices: indices?.slice() }]);
    }
    return meshes;
  }

  /** Put what the worker made of the bodies in the store, and of the `joints` in those, and give the contacts. */
  take(joints: Constraint[]): Contact[] {
    const { store, stepped, entities } = this;
    if (!stepped) return [];
    const was = this.given, now = viewSlots(stepped.buffer);
    const slots = this.slots = entities.map((meta, i) => findEntity(store, meta, this.slots[i]));
    store.snapshotPlaces();
    const from = this.readPlaces(stepped.at);
    /** The groups that fell asleep with one that was changed or removed since, so they are not at rest. */
    const restless = new Set<number>();
    /** The bodies that are attached to another, by the slots they have on the worker. */
    const carried: number[] = [], taken: number[] = [];
    for (let k = 0; k < stepped.at.length; k++) {
      const i = stepped.at[k], slot = slots[i], asleep = now.rows[k * STRIDE + F_FLAGS] & FLAG_SLEEPING;
      const stands = slot !== -1 && (store.rows[slot * STRIDE + F_FLAGS] & FLAG_PHYSICS) !== 0 && takeBody(store, slot, was, i, now, k, from);
      if (stands && store.parents[slot] !== -1) carried.push(k);
      if (slot !== -1) {
        taken.push(slot);
        const on = now.motion[k * MOTION + M_STAND], walker = store.meta[slot];
        store.motion[slot * MOTION + M_STAND] = on > 0 ? slots[on - 1] + 1 : 0;
        if (on > 0 && walker) store.stood.add(walker);
      }
      if (!stands && asleep) restless.add(now.motion[k * MOTION + M_ISLAND]);
    }
    // What carries them took them along to where they would have been without moving themselves
    for (const k of carried) for (let n = 0; n < WAS.length; n++) store.rows[slots[stepped.at[k]] * STRIDE + WAS[n]] = from[k * WAS.length + n];
    store.touchMoved(taken);
    restless.delete(0);
    if (restless.size > 0) wakeIslands(store, restless);
    wakeNear(store, store.disturbed ?? []);
    const left = new Set(joints);
    this.joints.forEach((joint, i) => {
      takeHold(joint, stepped.holds, i);
      // What fell asleep held by a joint that has since gone isn't at rest
      if (!left.has(joint)) wakeJoined(store, joint);
    });

    const contacts: Contact[] = [], c = stepped.contacts;
    for (let at = 0; at < c.length; at += CONTACT) {
      const slotA = slots[c[at]], slotB = slots[c[at + 1]];
      if (slotA === -1 || slotB === -1) continue;
      contacts.push({ slotA, slotB, nx: c[at + 2], ny: c[at + 3], nz: c[at + 4], depth: c[at + 5], trigger: c[at + 6] !== 0, points: [],
        at: Number.isNaN(c[at + 7]) ? undefined : [c[at + 7], c[at + 8], c[at + 9]], speed: c[at + 10], impulse: c[at + 11] });
    }
    this.spare = stepped.buffer;
    this.stepped = store.disturbed = null;
    this.span = this.steps;
    this.steps = 0;
    return contacts;
  }

  /** Where the entities at these slots of the worker are here, and how they are turned: 7 numbers each, in the order of `WAS`. */
  private readPlaces(at: Int32Array): Float32Array {
    const { store: { rows }, slots } = this, places = new Float32Array(at.length * WAS.length);
    at.forEach((i, k) => {
      if (slots[i] === -1) return;
      const b = slots[i] * STRIDE, to = k * WAS.length;
      for (let n = 0; n < 3; n++) places[to + n] = rows[b + F_TX + n];
      for (let n = 0; n < 4; n++) places[to + 3 + n] = rows[b + F_QX + n];
    });
    return places;
  }

  stop(idleMs: number): void {
    this.store.disturbed = null;
    this.job.stop(idleMs);
  }
}

/** The same numbers with room for `length`. */
function regrow(from: Float64Array, length: number): Float64Array<ArrayBuffer> {
  const to = new Float64Array(length);
  to.set(from);
  return to;
}

/** Keep what `takeBody` compares of a slot, which has slot `i` on the worker. */
function keepSlot(store: EntityStore, slot: number, given: Float64Array, i: number): void {
  const { rows, motion } = store, flags = rows[slot * STRIDE + F_FLAGS], v = slot * MOTION, k = i * KEPT;
  // Nothing is taken for what a step doesn't move
  if (!(flags & FLAG_PHYSICS) || motion[v + M_INV_MASS] === 0) { given[k + K_FLAGS] = 0; return; }
  const own = store.ownNumbers(slot), b = store.ownBase(slot);
  for (let f = 0; f < 3; f++) given[k + f] = own[b + F_TX + f];
  for (let f = 0; f < SPEEDS.length; f++) given[k + K_SPEEDS + f] = motion[v + SPEEDS[f]];
  for (let q = 0; q < 4; q++) given[k + K_Q + q] = own[b + F_QX + q];
  given[k + K_FLAGS] = flags;
  given[k + K_REST] = store.restTime[slot];
}

/** The slot an entity has here now that had `slot`, or -1 if it is gone. */
function findEntity(store: EntityStore, meta: EntityMeta, slot: number): number {
  if (slot < store.count && store.meta[slot] === meta) return slot;
  const moved = store.slot(meta.id);
  return moved !== -1 && store.meta[moved] === meta ? moved : -1;
}

/**
 * Take what the steps made of the body that has slot `i` on the worker, and `n` in what it gave back, but for what has been
 * changed here since the worker was given it. `places` has where each was here before, which it is drawn on its way from: see
 * `span`. Gives whether nothing has.
 */
function takeBody(store: EntityStore, slot: number, was: Float64Array, i: number, now: Slots, n: number, places: Float32Array): boolean {
  const { rows, motion } = store, d = store.ownNumbers(slot), b = store.ownBase(slot), kept = i * KEPT, v = slot * MOTION, w = n * MOTION;
  const isRow = now.parents[n] === -1, own = isRow ? now.rows : now.locals, o = n * (isRow ? STRIDE : LOCAL);
  const row = slot * STRIDE, from = n * STRIDE, p = n * WAS.length;
  let stands = true, moved = false;
  for (let k = 0; k < 3; k++) {
    if (d[b + k] !== was[kept + k]) { stands = false; continue; }
    moved ||= d[b + k] !== own[o + k];
    d[b + k] = own[o + k];
    rows[row + F_PX + k] = places[p + k];
  }
  for (let f = 0; f < SPEEDS.length; f++) {
    if (motion[v + SPEEDS[f]] === was[kept + K_SPEEDS + f]) motion[v + SPEEDS[f]] = now.motion[w + SPEEDS[f]];
    else stands = false;
  }

  let turned = false;
  for (let k = 0; k < 4; k++) turned ||= d[b + F_QX + k] !== was[kept + K_Q + k];
  if (turned) stands = false;
  for (let k = 0; k < 4 && !turned; k++) {
    moved ||= d[b + F_QX + k] !== own[o + F_QX + k];
    d[b + F_QX + k] = own[o + F_QX + k];
    rows[row + F_PQX + k] = places[p + 3 + k];
  }

  // One that was woken here stays awake, and one that was changed only sleeps on if it did
  const flags = rows[row + F_FLAGS], asleep = now.rows[from + F_FLAGS] & FLAG_SLEEPING;
  if ((flags ^ was[kept + K_FLAGS]) & FLAG_SLEEPING || store.restTime[slot] !== was[kept + K_REST]) stands = false;
  if (stands) {
    motion[v + M_STIR] = now.motion[w + M_STIR];
    store.restTime[slot] = now.restTime[n];
  }
  rows[row + F_FLAGS] = asleep && (stands || flags & FLAG_SLEEPING) ? flags | FLAG_SLEEPING : flags & ~FLAG_SLEEPING;
  motion[v + M_ISLAND] = now.motion[w + M_ISLAND];
  for (let k = 0; k < 3; k++) motion[v + M_CARRY + k] = now.motion[w + M_CARRY + k];
  if (moved) {
    store.place(slot);
    store.carryBefore(slot);
  }
  return stands;
}

/** What the physics worker does for each world: keep a store for it, take in what changed, step it, and give back what that moved. */
export const physicsJob: JobSetup = (data) => {
  const config = data as PhysicsConfig, store = new EntityStore(1);
  let joints: Constraint[] = [], all = new ArrayBuffer(0), mine = viewSlots(all);
  return (raw) => {
    const { buffer, at, parents, meshes, shapes, joints: changed, holds, steps, count, ...rest } = raw as Batch;
    if (all.byteLength < count * SLOT_BYTES) {
      const had = mine;
      all = roomFor(all, count);
      mine = viewSlots(all);
      for (const key of Object.keys(mine) as (keyof Slots)[]) mine[key].set(had[key]);
    }
    if (parents) mine.parents.set(parents);
    const given = viewSlots(buffer);
    at.forEach((slot, k) => copySlot(given, k, mine, slot));
    store.adopt(mine, count, all.byteLength / SLOT_BYTES);
    /** The bodies that sleep, which a step only gives back if it wakes them. */
    const slept = new Uint8Array(count);
    for (let i = 0; i < count; i++) slept[i] = mine.rows[i * STRIDE + F_FLAGS] & FLAG_SLEEPING ? 1 : 0;
    Object.assign(store, rest);
    store.shapes.push(...shapes);
    for (const [index, entry] of meshes) {
      store.meshNames[index] = String(index);
      if (entry) store.meshes.set(String(index), entry);
      else store.meshes.delete(String(index));
    }
    joints = changed ?? joints;
    joints.forEach((joint, i) => {
      [joint.entityA, joint.entityB] = [0, 1].map(k => holds[i * HOLD + k] === -1 ? "" : String(holds[i * HOLD + k]));
      for (const id of [joint.entityA, joint.entityB]) if (id !== "") store.idToSlot.set(id, Number(id));
      takeHold(joint, holds, i);
    });
    const contacts: number[] = [];
    for (let step = 0; step < steps; step++) {
      for (const { slotA, slotB, nx, ny, nz, depth, trigger, at = [NaN, NaN, NaN], speed = 0, impulse = 0 } of physicsStep(store, config, FIXED_DT, joints)) {
        contacts.push(slotA, slotB, nx, ny, nz, depth, trigger ? 1 : 0, at[0], at[1], at[2], speed, impulse);
      }
    }
    const moved: number[] = [];
    for (let i = 0; i < count; i++) {
      const flags = mine.rows[i * STRIDE + F_FLAGS];
      if (flags & FLAG_PHYSICS && mine.motion[i * MOTION + M_INV_MASS] !== 0 && !(flags & FLAG_SLEEPING && slept[i])) moved.push(i);
    }
    const back = roomFor(buffer, moved.length), to = viewSlots(back);
    moved.forEach((slot, k) => {
      copySlot(mine, slot, to, k);
      to.parents[k] = mine.parents[slot];
    });
    const stepped: Stepped = { buffer: back, at: Int32Array.from(moved), holds: readHolds(joints, Number), contacts: new Float64Array(contacts) };
    return { data: stepped, transfer: [back, stepped.at.buffer, stepped.holds.buffer, stepped.contacts.buffer] };
  };
};
