/**
 * Physics on a worker thread. The store stays this thread's: the worker is given a
 * copy of its bodies, steps that, and hands it back. It is one buffer that goes back
 * and forth, so nothing is copied on the way and no memory is shared. What physics has
 * nothing to do with stays here, however much of it there is.
 *
 * What is changed here while the worker steps stands, over what the worker made of
 * it. `WorkerWorld` is this thread's side, and `physicsJob` the worker's, which
 * `runJobs` of `@jexs/core` runs.
 */
import {
  EntityStore, STRIDE, LOCAL, F_TX, F_PX, F_PQX, F_QX, F_FLAGS, FLAG_PHYSICS, FLAG_SLEEPING, SHAPE_MESH,
  MOTION, M_VX, M_VY, M_VZ, M_WX, M_WY, M_WZ, M_ISLAND, M_STIR, M_INV_MASS, type EntityMeta,
} from "./EntityStore.js";
import { physicsStep, FIXED_DT, type PhysicsConfig, type Contact } from "./nodes/Physics.js";
import { wakeJoined, type Constraint } from "./constraints.js";
import type { MeshEntry, Triangles } from "./Mesh.js";
import { readTriangles } from "./collision.js";
import { wakeIslands, wakeNear } from "./sleep.js";
import { startJob, type TaskWorkerLike, type JobSetup } from "@jexs/core";

/** All physics worlds share one worker. */
const PHYSICS_WORKER_KEY = "physics";

const NO_TRIANGLES: Triangles = { positions: new Float32Array(0) };

/** The arrays of a store that go to the worker, side by side in one buffer. */
type Slots = Pick<EntityStore,
  "motion" | "rows" | "locals" | "parents" | "groupId" | "maskBits" | "meshIndex" | "sleepFrames" | "shapeType" | "touched">;

/** How many bytes all of them have for a slot. */
const SLOT_BYTES = (MOTION + 1) * 8 +(STRIDE + LOCAL + 4) * 4 + 2 + 1;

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
    sleepFrames: new Uint16Array(buffer, take(2), capacity),
    shapeType: new Uint8Array(buffer, take(1), capacity),
  };
}

/** Copy what a step reads of these slots of a store, one after another. `places` has where each slot goes, for what they are attached to. */
function copySlots(store: EntityStore, slots: number[], places: Int32Array, to: Slots): void {
  for (let i = 0, end = 0; i < slots.length; i = end) {
    // Those that are next to each other in both go at once
    for (end = i + 1; end < slots.length && slots[end] === slots[end - 1] + 1;) end++;
    const from = slots[i], many = end - i;
    copyRun(store.motion, from, to.motion, i, many, MOTION);
    copyRun(store.touched, from, to.touched, i, many);
    copyRun(store.rows, from, to.rows, i, many, STRIDE);
    copyRun(store.locals, from, to.locals, i, many, LOCAL);
    copyRun(store.groupId, from, to.groupId, i, many);
    copyRun(store.maskBits, from, to.maskBits, i, many);
    copyRun(store.meshIndex, from, to.meshIndex, i, many);
    copyRun(store.sleepFrames, from, to.sleepFrames, i, many);
    copyRun(store.shapeType, from, to.shapeType, i, many);
  }
  for (let i = 0; i < slots.length; i++) {
    const parent = store.parents[slots[i]];
    to.parents[i] = parent === -1 ? -1 : places[parent];
  }
}

/** Copy `many` slots of `each` numbers. */
function copyRun(from: Slots[keyof Slots], a: number, to: Slots[keyof Slots], b: number, many: number, each = 1): void {
  // For a few numbers, a view of them costs more than copying them
  if (many * each > 100) to.set(from.subarray(a * each, (a + many) * each), b * each);
  else for (let k = 0; k < many * each; k++) to[b * each + k] = from[a * each + k];
}

/** What the worker is given for a batch of steps. */
interface Batch {
  buffer: ArrayBuffer;
  /** The meshes the worker doesn't have yet, by the `meshIndex` of what uses them, and null for those that are gone. */
  meshes: [number, MeshEntry | null][];
  /** The joints, when they aren't those of the batch before, and what each holds. */
  joints: Constraint[] | null;
  holds: Float64Array<ArrayBuffer>;
  steps: number; count: number; width: number; height: number; drawn3d: boolean;
  /** Where the clock of the worker's store goes on from: between two whole numbers, for what it tells of not to be taken for what was told of here. */
  clock: number;
}
/** What it gives back: the same buffer, what the joints hold now, and the contacts of all the steps. */
interface Stepped { buffer: ArrayBuffer; holds: Float64Array<ArrayBuffer>; contacts: Float64Array<ArrayBuffer> }

/** Numbers a contact goes across as: slotA, slotB, nx, ny, nz, depth, trigger. */
const CONTACT = 7;

/** Numbers what a joint holds goes across as: the slots of its entities, its last pull and twist, NaN for none, and how far apart it was. */
const HOLD = 9;

function readHolds(joints: Constraint[], slotOf: (id: string) => number): Float64Array<ArrayBuffer> {
  const holds = new Float64Array(joints.length * HOLD).fill(NaN);
  joints.forEach(({ entityA, entityB, pull, twist, seen }, i) => {
    const at = i * HOLD;
    holds[at] = slotOf(entityA);
    holds[at + 1] = slotOf(entityB);
    if (pull) holds.set(pull, at + 2);
    if (twist) holds.set(twist, at + 5);
    if (seen !== undefined) holds[at + 8] = seen;
  });
  return holds;
}

/** Take what a joint holds, but for the slots. */
function takeHold(joint: Constraint, holds: Float64Array, i: number): void {
  const at = i * HOLD, seen = holds[at + 8];
  joint.pull = Number.isNaN(holds[at + 2]) ? undefined : [...holds.subarray(at + 2, at + 5)];
  joint.twist = Number.isNaN(holds[at + 5]) ? undefined : [...holds.subarray(at + 5, at + 8)];
  joint.seen = Number.isNaN(seen) ? undefined : seen;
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
  private stepped: Stepped | null = null;
  /**
   * The entities the worker has, by the slot each has there: the bodies, what they are attached to and what joints hold.
   * Each keeps its place, by which the worker knows what pressed on what in the step before.
   */
  private readonly entities: EntityMeta[] = [];
  /** The slots they have here, or -1, and what they were when the worker was given them. */
  private slots: number[] = [];
  private given = new Float64Array(0);
  /** The place on the worker of each slot here. */
  private places = new Int32Array(0);
  /** The joints the worker has. */
  private joints: Constraint[] = [];
  /** The meshes it has, by their `meshIndex`, with their ids and whether that is with their triangles. */
  private readonly meshes = new Map<number, { id: string; entry: MeshEntry; whole: boolean }>();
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
      if (store.slot(joints[i].entityA) === -1 || store.slot(joints[i].entityB) === -1) joints.splice(i, 1);
    }
    this.findPlaces(joints);
    const { slots, places } = this, count = slots.length;
    let room = 64;
    while (room < count) room *= 2;
    const bytes = room * SLOT_BYTES, buffer = this.spare.byteLength === bytes ? this.spare : new ArrayBuffer(bytes);
    copySlots(store, slots, places, viewSlots(buffer));
    if (this.given.length < count * KEPT) this.given = new Float64Array(room * KEPT);
    keepSlots(store, slots, this.given);
    this.steps = steps;
    store.disturbed = [];
    const isSame = joints.length === this.joints.length && joints.every((joint, i) => joint === this.joints[i]);
    if (!isSame) this.joints = joints.slice();
    const holds = readHolds(joints, id => places[store.slot(id)]);
    const batch: Batch = { buffer, meshes: this.readMeshes(), joints: isSame ? null : joints, holds, steps, count, width, height, drawn3d, clock: store.clock + 0.5 };
    this.job.run(batch, [buffer, holds.buffer]);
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
    }
    for (let slot = 0; slot < count; slot++) {
      const meta = store.meta[slot];
      if (places[slot] !== NO_PLACE || !meta) continue;
      places[slot] = entities.push(meta) - 1;
      slots.push(slot);
    }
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
      const index = store.meshIndex[slot], entry = store.findMesh(slot);
      if (!entry) continue;
      const whole = store.shapeType[slot] === SHAPE_MESH && (store.rows[slot * STRIDE + F_FLAGS] & FLAG_PHYSICS) !== 0, had = this.meshes.get(index);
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
    /** The groups that fell asleep with one that was changed or removed since, so they are not at rest. */
    const restless = new Set<number>();
    /** The bodies that are attached to another, by the slots they have on the worker. */
    const carried: number[] = [];
    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i], before = was[i * KEPT + K_FLAGS], asleep = now.rows[i * STRIDE + F_FLAGS] & FLAG_SLEEPING;
      // A step does nothing to one that is fixed, for which no flags were kept, or that slept through it
      if (!(before & FLAG_PHYSICS) || (asleep && before & FLAG_SLEEPING)) continue;
      const stands = slot !== -1 && (store.rows[slot * STRIDE + F_FLAGS] & FLAG_PHYSICS) !== 0 && takeBody(store, slot, was, now, i);
      if (stands && store.parents[slot] !== -1) carried.push(i);
      if (!stands && asleep) restless.add(now.motion[i * MOTION + M_ISLAND]);
    }
    // What carries them took them along to where they would have been without moving themselves
    for (const i of carried) for (const at of WAS) store.rows[slots[i] * STRIDE + at] = now.rows[i * STRIDE + at];
    store.touchMoved();
    restless.delete(0);
    if (restless.size > 0) wakeIslands(store, restless);
    for (const box of store.disturbed ?? []) wakeNear(store, box);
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
      contacts.push({ slotA, slotB, nx: c[at + 2], ny: c[at + 3], nz: c[at + 4], depth: c[at + 5], trigger: c[at + 6] !== 0, points: [] });
    }
    this.spare = stepped.buffer;
    this.stepped = store.disturbed = null;
    this.steps = 0;
    return contacts;
  }

  stop(idleMs: number): void {
    this.store.disturbed = null;
    this.job.stop(idleMs);
  }
}

/** Keep what `takeBody` compares of these slots. */
function keepSlots(store: EntityStore, slots: number[], given: Float64Array): void {
  const { rows, motion } = store;
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i], flags = rows[slot * STRIDE + F_FLAGS], v = slot * MOTION, k = i * KEPT;
    // Nothing is taken for what a step doesn't move
    if (!(flags & FLAG_PHYSICS) || motion[v + M_INV_MASS] === 0) { given[k + K_FLAGS] = 0; continue; }
    const own = store.ownNumbers(slot), b = store.ownBase(slot);
    for (let f = 0; f < 3; f++) given[k + f] = own[b + F_TX + f];
    for (let f = 0; f < SPEEDS.length; f++) given[k + K_SPEEDS + f] = motion[v + SPEEDS[f]];
    for (let q = 0; q < 4; q++) given[k + K_Q + q] = own[b + F_QX + q];
    given[k + K_FLAGS] = flags;
    given[k + K_REST] = store.sleepFrames[slot];
  }
}

/** The slot an entity has here now that had `slot`, or -1 if it is gone. */
function findEntity(store: EntityStore, meta: EntityMeta, slot: number): number {
  if (slot < store.count && store.meta[slot] === meta) return slot;
  const moved = store.slot(meta.id);
  return moved !== -1 && store.meta[moved] === meta ? moved : -1;
}

/**
 * Take what the steps made of the body that has slot `i` on the worker, but for what has been changed here since the worker
 * was given it. Gives whether nothing has.
 */
function takeBody(store: EntityStore, slot: number, was: Float64Array, now: Slots, i: number): boolean {
  const { rows, motion } = store, d = store.ownNumbers(slot), b = store.ownBase(slot), kept = i * KEPT, v = slot * MOTION, w = i * MOTION;
  const isRow = now.parents[i] === -1, own = isRow ? now.rows : now.locals, o = i * (isRow ? STRIDE : LOCAL);
  const row = slot * STRIDE, from = i * STRIDE;
  let stands = true, moved = false;
  for (let k = 0; k < 3; k++) {
    if (d[b + k] !== was[kept + k]) { stands = false; continue; }
    moved ||= d[b + k] !== own[o + k];
    d[b + k] = own[o + k];
    rows[row + F_PX + k] = now.rows[from + F_PX + k];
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
    rows[row + F_PQX + k] = now.rows[from + F_PQX + k];
  }

  // One that was woken here stays awake, and one that was changed only sleeps on if it did
  const flags = rows[row + F_FLAGS], asleep = now.rows[from + F_FLAGS] & FLAG_SLEEPING;
  if ((flags ^ was[kept + K_FLAGS]) & FLAG_SLEEPING || store.sleepFrames[slot] !== was[kept + K_REST]) stands = false;
  if (stands) {
    motion[v + M_STIR] = now.motion[w + M_STIR];
    store.sleepFrames[slot] = now.sleepFrames[i];
  }
  rows[row + F_FLAGS] = asleep && (stands || flags & FLAG_SLEEPING) ? flags | FLAG_SLEEPING : flags & ~FLAG_SLEEPING;
  motion[v + M_ISLAND] = now.motion[w + M_ISLAND];
  if (moved) {
    store.place(slot);
    store.carryBefore(slot);
  }
  return stands;
}

/** What the physics worker does for each world: keep a store for it, and step it over each buffer it is given. */
export const physicsJob: JobSetup = (data) => {
  const config = data as PhysicsConfig, store = new EntityStore(1);
  let joints: Constraint[] = [];
  return (raw) => {
    const { buffer, meshes, joints: changed, holds, steps, count, ...rest } = raw as Batch;
    store.adopt(viewSlots(buffer), count, buffer.byteLength / SLOT_BYTES);
    Object.assign(store, rest);
    for (const [index, entry] of meshes) {
      store.meshNames[index] = String(index);
      if (entry) store.meshes.set(String(index), entry);
      else store.meshes.delete(String(index));
    }
    joints = changed ?? joints;
    joints.forEach((joint, i) => {
      joint.entityA = String(holds[i * HOLD]);
      joint.entityB = String(holds[i * HOLD + 1]);
      for (const id of [joint.entityA, joint.entityB]) store.idToSlot.set(id, Number(id));
      takeHold(joint, holds, i);
    });
    const contacts: number[] = [];
    for (let step = 0; step < steps; step++) {
      for (const { slotA, slotB, nx, ny, nz, depth, trigger } of physicsStep(store, config, FIXED_DT, joints)) {
        contacts.push(slotA, slotB, nx, ny, nz, depth, trigger ? 1 : 0);
      }
    }
    const stepped: Stepped = { buffer, holds: readHolds(joints, Number), contacts: new Float64Array(contacts) };
    return { data: stepped, transfer: [buffer, stepped.holds.buffer, stepped.contacts.buffer] };
  };
};
