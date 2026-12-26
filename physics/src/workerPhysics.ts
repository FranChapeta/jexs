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
  EntityStore, STRIDE, F_TX, F_TY, F_TZ, F_QX, F_VX, F_VY, F_VZ, F_WX, F_WY, F_WZ, F_FLAGS, F_ISLAND, F_INV_MASS,
  FLAG_PHYSICS, FLAG_SLEEPING, SHAPE_MESH, type EntityMeta,
} from "./EntityStore.js";
import { physicsStep, snapshotPlaces, FIXED_DT, type PhysicsConfig, type Contact } from "./nodes/Physics.js";
import { wakeJoined, type Constraint } from "./constraints.js";
import { findParent } from "./family.js";
import type { MeshEntry, Triangles } from "./Mesh.js";
import { readTriangles } from "./collision.js";
import { wakeIslands, wakeNear } from "./sleep.js";
import { startJob, type TaskWorkerLike, type JobSetup } from "@jexs/core";

/** All physics worlds share one worker. */
const PHYSICS_WORKER_KEY = "physics";

const NO_TRIANGLES: Triangles = { positions: new Float32Array(0) };

/** The arrays of a store that go to the worker, side by side in one buffer. */
type Slots = Pick<EntityStore,
  "data" | "prevPositions" | "prevRotations" | "motion" | "groupId" | "maskBits" | "meshIndex" | "sleepFrames" | "shapeType">;

/** How many bytes all of them have for a slot. */
const SLOT_BYTES = (STRIDE + 3 + 4 + 1) * 8 + 3 * 4 + 2 + 1;

function viewSlots(buffer: ArrayBuffer): Slots {
  const capacity = buffer.byteLength / SLOT_BYTES;
  let end = 0;
  // Those of larger numbers come first, so each begins where its numbers may
  const take = (bytes: number): number => (end += capacity * bytes) - capacity * bytes;
  return {
    data: new Float64Array(buffer, take(STRIDE * 8), capacity * STRIDE),
    prevPositions: new Float64Array(buffer, take(3 * 8), capacity * 3),
    prevRotations: new Float64Array(buffer, take(4 * 8), capacity * 4),
    motion: new Float64Array(buffer, take(8), capacity),
    groupId: new Int32Array(buffer, take(4), capacity),
    maskBits: new Int32Array(buffer, take(4), capacity),
    meshIndex: new Int32Array(buffer, take(4), capacity),
    sleepFrames: new Uint16Array(buffer, take(2), capacity),
    shapeType: new Uint8Array(buffer, take(1), capacity),
  };
}

/** Copy what a step reads of these slots of a store, one after another. */
function copySlots(store: EntityStore, slots: number[], to: Slots): void {
  for (let i = 0, end = 0; i < slots.length; i = end) {
    // Those that are next to each other in both go at once
    for (end = i + 1; end < slots.length && slots[end] === slots[end - 1] + 1;) end++;
    const from = slots[i], many = end - i;
    copyRun(store.data, from, to.data, i, many, STRIDE);
    copyRun(store.motion, from, to.motion, i, many);
    copyRun(store.groupId, from, to.groupId, i, many);
    copyRun(store.maskBits, from, to.maskBits, i, many);
    copyRun(store.meshIndex, from, to.meshIndex, i, many);
    copyRun(store.sleepFrames, from, to.sleepFrames, i, many);
    copyRun(store.shapeType, from, to.shapeType, i, many);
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
  links: number[];
  /** The meshes the worker doesn't have yet, by the `meshIndex` of what uses them, and null for those that are gone. */
  meshes: [number, MeshEntry | null][];
  /** The joints, when they aren't those of the batch before, and what each holds. */
  joints: Constraint[] | null;
  holds: Float64Array<ArrayBuffer>;
  steps: number; count: number; width: number; height: number; drawn3d: boolean;
}
/** What it gives back: the same buffer, what the joints hold now, and the contacts of all the steps. */
interface Stepped { buffer: ArrayBuffer; holds: Float64Array<ArrayBuffer>; contacts: Float64Array<ArrayBuffer> }

/** Numbers a contact goes across as: slotA, slotB, nx, ny, nz, depth, trigger. */
const CONTACT = 7;

/** Numbers a link goes across as: the slots of an entity and its parent, or -1, and whether it is a pivot. */
const LINK = 3;

const isMeshBody = (store: EntityStore, slot: number): boolean =>
  store.meshIndex[slot] !== -1 && (store.data[slot * STRIDE + F_FLAGS] & FLAG_PHYSICS) !== 0;

/** Who is attached to whom among these slots, with the entities of the joints and the bodies with a mesh: what the worker has to know more of than its numbers. */
function readLinks(store: EntityStore, slots: number[], joints: Constraint[]): number[] {
  const links: number[] = [];
  const add = (slot: number, parent: number): void => { links.push(slot, parent, Number(store.meta[slot]?.type === "pivot")); };
  for (const slot of slots) {
    const parent = findParent(store, slot);
    if (parent === -1) {
      if (isMeshBody(store, slot)) add(slot, -1);
      continue;
    }
    add(slot, parent);
    if (findParent(store, parent) === -1) add(parent, -1);
  }
  for (const { entityA, entityB } of joints) {
    for (const slot of [store.slot(entityA), store.slot(entityB)]) if (findParent(store, slot) === -1) add(slot, -1);
  }
  return links;
}

/** Attach the entities of the worker's store, which has a `meta` only for those in `links`. */
function attach(store: EntityStore, links: number[]): void {
  store.meta = links.length > 0 ? new Array(store.count).fill(null) : [];
  for (let at = 0; at < links.length; at += LINK) {
    const slot = links[at], id = String(slot), mesh = store.meshIndex[slot];
    store.idToSlot.set(id, slot);
    store.meta[slot] ??= {
      id, type: links[at + 2] ? "pivot" : "quad", meshId: mesh === -1 ? undefined : String(mesh), group: "", mask: [], dirty: 0, parent: undefined, children: [],
      worldTransform: null, drawnTransform: null, drawnFrame: -1, custom: {},
    };
  }
  for (let at = 0; at < links.length; at += LINK) {
    const child = store.meta[links[at]], parent = store.meta[links[at + 1]];
    if (!child || !parent) continue;
    child.parent = parent.id;
    parent.children.push(child.id);
  }
}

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

/** What a step changes of a body in its own fields, but for its rotation, which is one: all four numbers of it. */
const STEPPED = [F_TX, F_TY, F_TZ, F_VX, F_VY, F_VZ, F_WX, F_WY, F_WZ];
/** Numbers kept of what the worker was given for a slot: those fields, the rotation, the flags and how long it was at rest. */
const KEPT = STEPPED.length + 6, K_Q = STEPPED.length, K_FLAGS = K_Q + 4, K_REST = K_Q + 5;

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
    copySlots(store, slots, viewSlots(buffer));
    if (this.given.length < count * KEPT) this.given = new Float64Array(room * KEPT);
    keepSlots(store, slots, this.given);
    this.steps = steps;
    store.disturbed = [];
    const isSame = joints.length === this.joints.length && joints.every((joint, i) => joint === this.joints[i]);
    if (!isSame) this.joints = joints.slice();
    const holds = readHolds(joints, id => places[store.slot(id)]);
    const links = readLinks(store, slots, joints), meshes = this.readMeshes(links);
    for (let at = 0; at < links.length; at += LINK) {
      links[at] = places[links[at]];
      if (links[at + 1] !== -1) links[at + 1] = places[links[at + 1]];
    }
    const batch: Batch = { buffer, links, meshes, joints: isSame ? null : joints, holds, steps, count, width, height, drawn3d };
    this.job.run(batch, [buffer, holds.buffer]);
  }

  /** Take in which entities the worker is to have now. The last takes the place of one that goes, as in a store, and new ones come after. */
  private findPlaces(joints: Constraint[]): void {
    const { store, entities, slots } = this, { data, count } = store;
    if (this.places.length < count) this.places = new Int32Array(store.capacity);
    const places = this.places.fill(LEFT_OUT);
    const add = (slot: number): void => {
      for (let i = slot; i !== -1 && places[i] === LEFT_OUT; i = findParent(store, i)) places[i] = NO_PLACE;
    };
    for (let slot = 0; slot < count; slot++) if (data[slot * STRIDE + F_FLAGS] & FLAG_PHYSICS) add(slot);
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

  /** What the worker is to be given of the meshes in `links`: the box of each, and its triangles if a body collides as them. And which it has that are gone. */
  private readMeshes(links: number[]): Batch["meshes"] {
    const { store } = this, meshes: Batch["meshes"] = [];
    for (const [index, { id }] of this.meshes) {
      if (store.meshes.has(id)) continue;
      this.meshes.delete(index);
      meshes.push([index, null]);
    }
    for (let at = 0; at < links.length; at += LINK) {
      const slot = links[at], index = store.meshIndex[slot], id = store.meta[slot]?.meshId ?? "", entry = store.meshes.get(id);
      if (!entry) continue;
      const whole = store.shapeType[slot] === SHAPE_MESH && isMeshBody(store, slot), had = this.meshes.get(index);
      if (had?.entry === entry && (had.whole || !whole)) continue;
      this.meshes.set(index, { id, entry, whole });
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
    snapshotPlaces(store);
    /** The groups that fell asleep with one that was changed or removed since, so they are not at rest. */
    const restless = new Set<number>();
    for (let i = 0; i < slots.length; i++) {
      const from = i * STRIDE, slot = slots[i], before = was[i * KEPT + K_FLAGS], asleep = now.data[from + F_FLAGS] & FLAG_SLEEPING;
      // A step does nothing to one that is fixed, for which no flags were kept, or that slept through it
      if (!(before & FLAG_PHYSICS) || (asleep && before & FLAG_SLEEPING)) continue;
      const stands = slot !== -1 && (store.data[slot * STRIDE + F_FLAGS] & FLAG_PHYSICS) !== 0 && takeBody(store, slot, was, now, i);
      if (!stands && asleep) restless.add(now.data[from + F_ISLAND]);
    }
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
  const d = store.data;
  for (let i = 0; i < slots.length; i++) {
    const b = slots[i] * STRIDE, k = i * KEPT;
    // Nothing is taken for what a step doesn't move
    if (!(d[b + F_FLAGS] & FLAG_PHYSICS) || d[b + F_INV_MASS] === 0) { given[k + K_FLAGS] = 0; continue; }
    for (let f = 0; f < STEPPED.length; f++) given[k + f] = d[b + STEPPED[f]];
    for (let q = 0; q < 4; q++) given[k + K_Q + q] = d[b + F_QX + q];
    given[k + K_FLAGS] = d[b + F_FLAGS];
    given[k + K_REST] = store.sleepFrames[slots[i]];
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
  const d = store.data, b = slot * STRIDE, from = i * STRIDE, kept = i * KEPT;
  let stands = true, moved = false;
  for (let f = 0; f < STEPPED.length; f++) {
    const field = STEPPED[f], value = now.data[from + field];
    if (d[b + field] !== was[kept + f]) { stands = false; continue; }
    if (field <= F_TZ) {
      moved ||= d[b + field] !== value;
      store.prevPositions[slot * 3 + field] = now.prevPositions[i * 3 + field];
    }
    d[b + field] = value;
  }

  let turned = false;
  for (let k = 0; k < 4; k++) turned ||= d[b + F_QX + k] !== was[kept + K_Q + k];
  if (turned) stands = false;
  for (let k = 0; k < 4 && !turned; k++) {
    moved ||= d[b + F_QX + k] !== now.data[from + F_QX + k];
    d[b + F_QX + k] = now.data[from + F_QX + k];
    store.prevRotations[slot * 4 + k] = now.prevRotations[i * 4 + k];
  }

  // One that was woken here stays awake, and one that was changed only sleeps on if it did
  const flags = d[b + F_FLAGS], asleep = now.data[from + F_FLAGS] & FLAG_SLEEPING;
  if ((flags ^ was[kept + K_FLAGS]) & FLAG_SLEEPING || store.sleepFrames[slot] !== was[kept + K_REST]) stands = false;
  if (stands) {
    store.motion[slot] = now.motion[i];
    store.sleepFrames[slot] = now.sleepFrames[i];
  }
  d[b + F_FLAGS] = asleep && (stands || flags & FLAG_SLEEPING) ? flags | FLAG_SLEEPING : flags & ~FLAG_SLEEPING;
  d[b + F_ISLAND] = now.data[from + F_ISLAND];
  const meta = store.meta[slot];
  if (moved && meta && (meta.worldTransform || meta.children.length > 0)) store.invalidateWorldTransform(slot);
  return stands;
}

/** What the physics worker does for each world: keep a store for it, and step it over each buffer it is given. */
export const physicsJob: JobSetup = (data) => {
  const config = data as PhysicsConfig, store = new EntityStore(1);
  let joints: Constraint[] = [];
  return (raw) => {
    const { buffer, links, meshes, joints: changed, holds, steps, ...rest } = raw as Batch;
    Object.assign(store, viewSlots(buffer), rest, { capacity: buffer.byteLength / SLOT_BYTES });
    attach(store, links);
    for (const [index, entry] of meshes) {
      if (entry) store.meshes.set(String(index), entry);
      else store.meshes.delete(String(index));
    }
    joints = changed ?? joints;
    joints.forEach((joint, i) => {
      joint.entityA = String(holds[i * HOLD]);
      joint.entityB = String(holds[i * HOLD + 1]);
      takeHold(joint, holds, i);
    });
    const contacts: number[] = [];
    for (let step = 0; step < steps; step++) {
      snapshotPlaces(store);
      for (const { slotA, slotB, nx, ny, nz, depth, trigger } of physicsStep(store, config, FIXED_DT, joints)) {
        contacts.push(slotA, slotB, nx, ny, nz, depth, trigger ? 1 : 0);
      }
    }
    const stepped: Stepped = { buffer, holds: readHolds(joints, Number), contacts: new Float64Array(contacts) };
    return { data: stepped, transfer: [buffer, stepped.holds.buffer, stepped.contacts.buffer] };
  };
};
