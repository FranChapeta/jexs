/**
 * The physics step, the loop that runs it, and the nodes for both.
 *
 * Collision and constraint logic are in separate modules.
 * Works on both client (RAF) and server (setTimeout).
 */

import { Node, Context, getResolver, runSteps } from "@jexs/core";
import {
  EntityStore,
  STRIDE,
  F_SX, F_PX, F_FLAGS,
  MOTION, M_VX, M_VY, M_VZ, M_AX, M_AY, M_AZ, M_WX, M_INV_MASS, M_DAMPING, M_MOVE_X, M_MOVE_Y, M_MOVE_Z, M_CARRY, M_STEP,
  FLAG_PHYSICS, FLAG_SLEEPING, FLAG_CCD, FLAG_TRIGGER,
  SHAPE_MESH, SHAPE_NONE,
} from "../EntityStore.js";
import { playAnimations } from "../animate.js";
import { raycastStore } from "../Raycast.js";
import { overlapBodies, raycastBodies, solidsOf } from "../bodyTree.js";
import { SPACE_DIMS, toVec } from "@jexs/core";
import { EntityNode, STORE_SIBLING } from "./EntityNode.js";
import { WorkerWorld } from "../workerPhysics.js";
import type { TaskWorkerLike } from "@jexs/core";
import { detectCollision } from "../collision.js";
import { findMass, forgetMasses, pairKey, spinOn, strike } from "../bodies.js";
import type { ContactPoint } from "../manifold.js";
import { solveStep } from "../solver.js";
import { wakeBody } from "../sleep.js";
import { makeSolid, readSolid, type Solid } from "../shapes.js";
import { findBody, isFamily, pushPlace, toOwn } from "../family.js";
import { findHeld, findJoined, openJoints, readGap, turnAxis, wakeJoined, type Constraint, type ConstraintType } from "../constraints.js";
import { findFeet, isGround, isWalking, openWalkers, pushAside, standWalkers } from "../walkers.js";
import { openNeighbors, readFirst, readSecond, type Neighbors } from "../neighbors.js";
import { canMeet, openCensus } from "../census.js";
import { CONTACT_WHENS, ContactWatch, type ContactWhen } from "../contacts.js";
import { changeAxes, type JointDrive, type JointLimit } from "../jointRows.js";
import type { JexsNodeSchema, JexsPropertySchema } from "@jexs/core";

// Re-export types and functions that the barrel (index.ts) needs from submodules
export { wakeBody } from "../sleep.js";
export { type Constraint, type ConstraintType } from "../constraints.js";
export { type JointDrive, type JointLimit } from "../jointRows.js";

// ─── Contact ─────────────────────────────────────────────────────────────────

export interface Contact {
  slotA: number;
  slotB: number;
  nx: number;
  ny: number;
  nz: number;
  depth: number;
  /** True if either entity is a trigger volume (overlap only, no impulse). */
  trigger: boolean;
  /** Where they touch. None for a trigger. */
  points: ContactPoint[];
  /** The middle of that, how fast they met there, and how hard they were pushed apart. Known once the step is solved. */
  at?: number[];
  speed?: number;
  impulse?: number;
}

// ─── World config ────────────────────────────────────────────────────────────

export interface PhysicsConfig {
  gravity: [number, number] | [number, number, number];
  damping: number;
  bounds: { x: number; y: number; w: number; h: number; z?: number; d?: number } | "canvas" | null;
}

/** Fixed timestep (seconds). Physics always steps at this rate. */
export const FIXED_DT = 1 / 60;
/** Maximum accumulated time before we start dropping frames (prevents spiral of death). */
const MAX_ACCUMULATOR = 0.1;
/** The shortest step (seconds) that is worth one, for a loop with one in every frame. */
const LEAST_DT = 1 / 500;
/** The most time one `$physicsStep` simulates. */
const MAX_STEP_TIME = 1;
/** How much faster a world goes until it is no longer behind: too little to be seen. */
const CATCH_UP = 0.1;

// ─── CCD thresholds ─────────────────────────────────────────────────────────
/** CCD activates when displacement exceeds this fraction of the entity's smallest dimension. */
const CCD_MOTION_THRESHOLD = 0.5;

/** Reference frame rate for frame-rate-independent damping. */
const REFERENCE_FPS = 60;

/** How far into a surface CCD leaves a body, as a fraction of its smallest dimension:
 *  enough for the collision test to see the contact and which side it is on. */
const CCD_PENETRATION = 0.1;

/** Most places along a step CCD tests one pair at. */
const CCD_SUBSTEP_LIMIT = 64;

interface PhysicsWorld {
  config: PhysicsConfig;
  store: EntityStore;
  /** The collision handlers, and what they were told of. */
  watch: ContactWatch;
  /** How many ids were made for handlers that came without one. */
  handlerIds: number;
  loopId: number | null;
  lastTime: number;
  accumulator: number;
  /** How far the world is behind, in seconds, for having waited for its worker. */
  behind: number;
  context: Context;
  paused: boolean;
  /** Fixed tick interval in ms (1000/hz) when `hz` was set on physicsInit; null
   *  = use the default scheduler (RAF on client, ~16ms timer on server). Physics
   *  still steps at FIXED_DT internally — this is only how often the loop fires. */
  tickMs: number | null;
  /** Whether a frame is a step as long as it, rather than what goes by between two steps. */
  everyFrame: boolean;
  /** What steps the world on a worker, or null when this thread does. */
  offload: WorkerWorld | null;
}

/** How long the shared physics worker stays alive after its last world stops,
 *  so a world started again soon (a restart, the next level) skips spawning it. */
const WORKER_IDLE_MS = 10_000;

/** Stop a world's step loop and its off-thread job. `idleMs` keeps the physics
 *  worker warm that long if this was its last world. */
function stopWorld(w: PhysicsWorld, idleMs: number): void {
  if (w.loopId != null) cancelFrame(w.loopId, w.tickMs);
  w.loopId = null;
  w.offload?.stop(idleMs);
}

// ─── Loop driver (auto-detects RAF vs setTimeout) ────────────────────────────

const hasRAF = typeof requestAnimationFrame !== "undefined";

/** Schedule the next tick. `delayMs` (from a world's fixed `hz` cadence, already
 *  drift-compensated by the caller) forces a fixed-rate timer; null uses RAF on
 *  the client / a ~16ms timer on the server. A fixed rate is timer-based even on
 *  the client (so an authoritative loop runs at e.g. 30Hz regardless of refresh). */
function scheduleFrame(fn: (time: number) => void, delayMs: number | null): number {
  if (delayMs !== null) return setTimeout(() => fn(Date.now()), Math.max(0, delayMs)) as unknown as number;
  if (hasRAF) return requestAnimationFrame(fn);
  return setTimeout(() => fn(Date.now()), 16) as unknown as number;
}

function cancelFrame(id: number, tickMs: number | null): void {
  if (tickMs === null && hasRAF) cancelAnimationFrame(id);
  else clearTimeout(id);
}

// ─── CCD — Continuous Collision Detection ────────────────────────────────────

/** Contacts with triggers that a CCD body went through during the step. */
const _crossed: Contact[] = [];

const _moveA = new Float64Array(3), _moveB = new Float64Array(3);
// What firstImpact works with: the two solids, and one seen from the other
const _solidA = makeSolid(), _solidB = makeSolid();
const _from = new Float64Array(3), _move = new Float64Array(3);

const _pull = new Float64Array(3);

/** Read how far the body that `slot` is of moved in the world this step into `out`. */
function readStepMove(store: EntityStore, slot: number, out: Float64Array): void {
  const { rows } = store, b = findBody(store, slot) * STRIDE;
  for (let k = 0; k < 3; k++) out[k] = rows[b + k] - rows[b + F_PX + k];
}

/** Put a body where it was a fraction `t` of the way through its `move` this step. */
function placeInStep(store: EntityStore, slot: number, move: Float64Array, t: number): void {
  const { rows } = store, body = findBody(store, slot), b = body * STRIDE;
  if (store.motion[body * MOTION + M_INV_MASS] === 0) return;
  const [x, y, z] = [0, 1, 2].map(k => rows[b + F_PX + k] + move[k] * t - rows[b + k]);
  pushPlace(store, body, x, y, z);
}

/**
 * The first place in the step where `slot`, whose smallest dimension is `size`,
 * runs into `other`: how far through the step, and their contact there. Null when
 * it doesn't, or only at the end of the step, where the collision test sees it.
 * `_solidA` holds what `slot` is when the step ended, `_moveA` how far it moved.
 *
 * Their boxes only narrow down where to look, so what a body runs into is its
 * neighbor's real shape. A solid it slides along is passed over: a surface it
 * moves toward by less than CCD_MOTION_THRESHOLD of its size can't be tunneled
 * through, and stopping there would pin it to the floor it moves on.
 */
function firstImpact(store: EntityStore, slot: number, other: number, size: number): { t: number; contact: Contact } | null {
  const { axes: axesA, half: halfA, center: centerA } = _solidA;
  const { axes: axesB, half: halfB, center: centerB } = readSolid(store, other, _solidB);
  readStepMove(store, other, _moveB);
  // Two flat entities collide in 2D whatever their z
  const dims = _solidA.flat && _solidB.flat ? 2 : 3;

  // Where `other` is from `slot` as the step begins, and how much nearer it gets
  const round = halfA[0] + halfA[1] + halfA[2] + halfB[0] + halfB[1] + halfB[2];
  let dist2 = 0;
  for (let k = 0; k < dims; k++) {
    _move[k] = _moveA[k] - _moveB[k];
    _from[k] = centerB[k] - centerA[k] + _move[k];
    dist2 += _move[k] * _move[k];
    // Most pairs are nowhere near each other, however they are turned
    if (Math.min(_from[k], _from[k] - _move[k]) > round || Math.max(_from[k], _from[k] - _move[k]) < -round) return null;
  }
  if (dist2 === 0) return null;

  // The fractions of the step between which their boxes overlap, along the axes of both
  let tIn = 0, tOut = Infinity;
  for (const axes of [axesA, axesB]) {
    for (let i = 0; i < 9; i += 3) {
      let from = 0, move = 0, reach = 0;
      for (let k = 0; k < dims; k++) {
        from += _from[k] * axes[i + k];
        move += _move[k] * axes[i + k];
      }
      for (let j = 0; j < 9; j += 3) {
        let alongA = 0, alongB = 0;
        for (let k = 0; k < dims; k++) {
          alongA += axesA[j + k] * axes[i + k];
          alongB += axesB[j + k] * axes[i + k];
        }
        reach += Math.abs(alongA) * halfA[j / 3] + Math.abs(alongB) * halfB[j / 3];
      }
      if (reach === 0) continue; // the z axis of flat entities
      if (move === 0) {
        if (Math.abs(from) >= reach) return null;
        continue;
      }
      tIn = Math.max(tIn, (from - Math.sign(move) * reach) / move);
      tOut = Math.min(tOut, (from + Math.sign(move) * reach) / move);
      if (tIn >= tOut || tIn >= 1) return null;
    }
  }

  const dist = Math.sqrt(dist2), threshold = CCD_MOTION_THRESHOLD * size;
  const start = Math.min(tIn + CCD_PENETRATION * size / dist, (tIn + tOut) / 2);
  const end = Math.min(tOut, 1);
  const stride = Math.max(threshold / dist, (end - start) / CCD_SUBSTEP_LIMIT);

  let hit: { t: number; contact: Contact } | null = null;
  for (let t = start; t < end && !hit; t += stride) {
    placeInStep(store, slot, _moveA, t);
    placeInStep(store, other, _moveB, t);
    const contact = detectCollision(store, slot, other, 0);
    if (!contact) continue;
    const toward = (_moveA[0] - _moveB[0]) * contact.nx
                 + (_moveA[1] - _moveB[1]) * contact.ny
                 + (_moveA[2] - _moveB[2]) * contact.nz;
    if (contact.trigger || toward > threshold) hit = { t, contact };
  }
  placeInStep(store, slot, _moveA, 1);
  placeInStep(store, other, _moveB, 1);
  return hit;
}

/**
 * CCD pass: a FLAG_CCD body that moved more than CCD_MOTION_THRESHOLD of its size
 * is put back where it first ran into a solid, along with what it ran into, for the
 * collision test to find them touching. Triggers it went through on the way don't
 * stop it, and are collected in `_crossed`.
 */
function ccdPass(store: EntityStore, dynamicSlots: number[], neighbors: Neighbors, pairs: Float64Array): void {
  const d = store.rows;
  _crossed.length = 0;

  /** What each CCD body may run into. */
  const others = new Map<number, number[]>();
  for (const slot of dynamicSlots) if (d[slot * STRIDE + F_FLAGS] & FLAG_CCD) others.set(slot, []);
  if (others.size === 0) return;
  for (const key of pairs) {
    const sa = readFirst(key), sb = readSecond(key);
    others.get(sa)?.push(sb);
    others.get(sb)?.push(sa);
  }

  for (let i = 0; i < dynamicSlots.length; i++) {
    const slot = dynamicSlots[i];
    const b = slot * STRIDE;
    const flags = d[b + F_FLAGS];
    if (store.shapeType[slot] === SHAPE_NONE) continue;

    // Only process CCD-enabled, non-sleeping dynamic bodies
    if (!(flags & FLAG_CCD) || (flags & FLAG_SLEEPING) || !_moves[slot]) continue;

    // Skip if displacement is small relative to entity size
    const { half, flat } = readSolid(store, slot, _solidA);
    const size = 2 * Math.min(half[0], half[1], flat ? Infinity : half[2]);
    readStepMove(store, slot, _moveA);
    if (Math.hypot(_moveA[0], _moveA[1], _moveA[2]) < CCD_MOTION_THRESHOLD * size) continue;

    let stopAt = 1, stopBy = -1;
    const triggers: { t: number; contact: Contact }[] = [];
    for (const other of others.get(slot) ?? []) {
      if (isFamily(store, slot, other)) continue;
      const hit = firstImpact(store, slot, other, size);
      if (!hit) continue;
      if (hit.contact.trigger) triggers.push(hit);
      else if (hit.t < stopAt) { stopAt = hit.t; stopBy = other; }
    }

    if (stopBy !== -1) {
      for (const stopped of [slot, stopBy]) {
        readStepMove(store, stopped, _moveA);
        placeInStep(store, stopped, _moveA, stopAt);
        neighbors.readBounds(stopped);
      }
    }
    for (const { t, contact } of triggers) if (t <= stopAt) _crossed.push(contact);
  }
}

// ─── Pure physics step ───────────────────────────────────────────────────────

/**
 * Run one physics step. Returns contacts detected this frame.
 * Caller is responsible for firing collision handlers and rendering.
 */
// Preallocated scratch arrays — reused every frame to avoid GC pressure
const _dynamicSlots: number[] = [];
/** Bodies that nothing moves, found so in this step. */
const _resting: number[] = [];
let _contacts: Contact[] = [];

/** Hard cap on sub-step subdivisions per pair per frame. Protects against pathological cases. */
const MESH_SUBSTEP_LIMIT = 8;

/**
 * Dynamic-vs-mesh narrowphase wrapper. When the dynamic body's per-step displacement
 * exceeds half the smallest triangle edge (in world units), the body is stepped along
 * its trajectory in N slices and `detectCollision` is invoked at each slice — first
 * contact wins. This catches tunneling for fast-moving bodies without a full swept-BVH
 * implementation. For slow-moving bodies (the common case) it costs one extra branch.
 */
function meshNarrowphase(
  store: EntityStore, sa: number, sb: number, dt: number,
): Contact | null {
  const again = sa === _narrowed;
  _narrowed = -1;
  const meshSlot = store.shapeType[sa] === SHAPE_MESH ? sa : sb;
  const bodySlot = meshSlot === sa ? sb : sa;

  const minEdge = store.findTriangles(meshSlot)?.minTriEdge ?? 0;
  if (minEdge <= 0) return detectCollision(store, sa, sb, dt);

  // Mesh world scale — convert minTriEdge from local to world units.
  const d = store.rows, s = meshSlot * STRIDE + F_SX;
  const meshScaleMin = Math.min(Math.abs(d[s]), Math.abs(d[s + 1]), Math.abs(d[s + 2])) || 1;
  const featureWorld = minEdge * meshScaleMin;

  if (!again) {
    readStepMove(store, bodySlot, _moveA);
    _far2 = _moveA[0] * _moveA[0] + _moveA[1] * _moveA[1] + _moveA[2] * _moveA[2];
    const { half } = readSolid(store, bodySlot, _solidA);
    _least = Math.min(half[0], half[1], half[2] || Infinity);
  }
  const dist2 = _far2;
  // Nor does a body skip over anything on a way shorter than itself, however small the triangles
  const threshold = Math.max(featureWorld, _least) * 0.5;
  if (dist2 <= threshold * threshold) {
    // A trigger is told of all of a body that walks, and others of less
    if (bodySlot === sa && !(d[sa * STRIDE + F_FLAGS] & FLAG_TRIGGER || d[sb * STRIDE + F_FLAGS] & FLAG_TRIGGER)) _narrowed = sa;
    return detectCollision(store, sa, sb, dt, 0, again && _narrowed === sa);
  }

  // Need sub-stepping.
  if (again) readStepMove(store, bodySlot, _moveA);
  const steps = Math.min(Math.ceil(Math.sqrt(dist2) / threshold), MESH_SUBSTEP_LIMIT);
  for (let k = 1; k <= steps; k++) {
    placeInStep(store, bodySlot, _moveA, k / steps);
    const c = detectCollision(store, sa, sb, dt / steps);
    if (c) {
      // Body stays at the sub-step where contact first appeared; the resolution
      // pass will then push it out along the contact normal.
      return c;
    }
  }
  return null;
}

/** The body that `meshNarrowphase` last had beside a mesh, if it is still as it was then: how far it goes in the step, squared, and its smallest half. */
let _narrowed = -1, _far2 = 0, _least = 0;

/** Which bodies move, by themselves or with one that carries them: see `Census`. */
let _moves = new Uint8Array(0);

/** Pairs that are only near each other, which the solver keeps from closing in. */
let _nearby: Contact[] = [];

/** The bodies a joint holds that don't collide with each other, both ways round. */
const _joined = new Set<number>();

/** The contacts that hold up what walks, by `pairKey` of it and what it stands on. */
const _stands = new Map<number, Contact>();

/** Whether two bodies are held by a joint, or belong together, so don't collide. */
const isBound = (store: EntityStore, sa: number, sb: number): boolean =>
  isFamily(store, sa, sb) || (_joined.size > 0 && _joined.has(pairKey(findBody(store, sa), findBody(store, sb))));

/** What may be under each body that walks. */
function findUnder(store: EntityStore, pairs: Float64Array): Map<number, number[]> {
  const under = new Map<number, number[]>();
  for (const slot of _dynamicSlots) if (isWalking(store, slot)) under.set(slot, []);
  if (under.size === 0) return under;
  const add = (walker: number, other: number): void => {
    const list = under.get(walker);
    if (list && isGround(store, other) && !isBound(store, walker, other)) list.push(other);
  };
  for (let i = 0; i < pairs.length; i++) {
    const sa = readFirst(pairs[i]), sb = readSecond(pairs[i]);
    add(sa, sb);
    add(sb, sa);
  }
  return under;
}

/** Add the contact between two bodies, if they have one, to `_contacts`. */
function testPair(store: EntityStore, neighbors: Neighbors, sa: number, sb: number, dt: number): void {
  if (isBound(store, sa, sb)) return;
  let c: Contact | null;
  if (store.shapeType[sb] === SHAPE_MESH && !_moves[sb]) {
    c = meshNarrowphase(store, sa, sb, dt);
  } else {
    const near = neighbors.readNear(sa, sb);
    c = near < 0 ? null : detectCollision(store, sa, sb, dt, near);
  }
  if (!c) return;
  if (!c.trigger) pushAside(store, c);
  const stand = _stands.size > 0 ? _stands.get(pairKey(sa, sb)) ?? _stands.get(pairKey(sb, sa)) : undefined;
  if (stand && !c.trigger) {
    // It is one contact, whatever else of a walker touches what it stands on
    const way = stand.slotA === sa ? 1 : -1;
    for (const p of c.points) stand.points.push({ ...p, nx: p.nx * way, ny: p.ny * way, nz: p.nz * way });
    return;
  }
  if (c.depth > 0) _contacts.push(c);
  else if (!c.trigger) _nearby.push(c);
}

export function physicsStep(store: EntityStore, config: PhysicsConfig, dt: number, constraints: Constraint[] = store.joints): Contact[] {
  const { rows, motion, parents } = store;
  const gx = config.gravity[0], gy = config.gravity[1], gz = config.gravity[2] ?? 0;

  _dynamicSlots.length = 0;
  store.snapshotPlaces();
  openWalkers(config.gravity);
  forgetMasses();

  const held = openJoints(store, constraints);
  _joined.clear();
  for (const [a, b] of findJoined(store, held)) _joined.add(pairKey(a, b)).add(pairKey(b, a));
  // Under a gravity of x and y alone, the world is flat: nothing turns out of its plane
  const plane = config.gravity.length < 3;

  // 1. Collect the bodies, and what they carry that something may touch: a part no other may collide with is only taken along
  const census = openCensus(store), { awake } = census, [groups, masks] = census.readGroups(), isKept = config.bounds != null;
  _moves = census.moves;
  _resting.length = 0;
  store.openCarried();
  for (let n = 0; n < awake.length; n++) {
    const i = awake[n];
    if (motion[i * MOTION + M_INV_MASS] === 0) {
      if (findBody(store, i) === i) { _resting.push(i); continue; }
      if (!isKept && !canMeet(store, i, groups, masks)) continue;
    }
    _moves[i] = 1;
    _dynamicSlots.push(i);
    store.needCarried(i);
  }
  census.rest(_resting);
  const isSame = census.findMet(groups, masks);
  for (const slot of findHeld(held)) store.needCarried(slot);
  findFeet(store, _dynamicSlots);

  // 2. Move them. How the mass of each lies is known before any is moved
  for (const i of _dynamicSlots) if (motion[i * MOTION + M_INV_MASS] !== 0 && !(rows[i * STRIDE + F_FLAGS] & FLAG_SLEEPING)) findMass(store, i);
  for (const i of _dynamicSlots) {
    const flags = rows[i * STRIDE + F_FLAGS], m = i * MOTION;
    // What sleeps, or is carried by another
    if (motion[m + M_INV_MASS] === 0 || flags & FLAG_SLEEPING) continue;

    _pull[0] = gx; _pull[1] = gy; _pull[2] = gz;
    toOwn(store, i, _pull);
    let vx = motion[m + M_VX] + (_pull[0] + motion[m + M_AX]) * dt;
    let vy = motion[m + M_VY] + (_pull[1] + motion[m + M_AY]) * dt;
    let vz = motion[m + M_VZ] + (_pull[2] + motion[m + M_AZ]) * dt;
    const damp = motion[m + M_DAMPING] >= 0 ? motion[m + M_DAMPING] : config.damping;
    const dampFactor = damp === 0 ? 1 : Math.pow(1 - damp, dt * REFERENCE_FPS);
    vx *= dampFactor;
    vy *= dampFactor;
    vz *= dampFactor;

    const mx = motion[m + M_MOVE_X], my = motion[m + M_MOVE_Y], mz = motion[m + M_MOVE_Z];
    // What walks is taken along by what it stands on, or last stood on
    const carried = motion[m + M_STEP] > 0;
    if (mx === mx) vx = carried ? mx + motion[m + M_CARRY] : mx;
    if (my === my) vy = carried ? my + motion[m + M_CARRY + 1] : my;
    if (mz === mz) vz = carried ? mz + motion[m + M_CARRY + 2] : mz;

    motion[m + M_VX] = vx;
    motion[m + M_VY] = vy;
    motion[m + M_VZ] = vz;
    const own = parents[i] === -1 ? rows : store.locals, b = store.ownBase(i);
    own[b] += vx * dt;
    own[b + 1] += vy * dt;
    own[b + 2] += vz * dt;
    store.carry(i);

    for (let k = 0; k < 3; k++) motion[m + M_WX + k] *= plane && k < 2 ? 0 : dampFactor;
    spinOn(store, i, dt, plane);
  }

  // 3. Find which bodies may touch on their way through the step
  const neighbors = openNeighbors(store);
  neighbors.takeStill(census.met, isSame);
  for (const slot of _dynamicSlots) {
    readStepMove(store, slot, _moveA);
    if (store.shapeType[slot] !== SHAPE_NONE) neighbors.read(slot, findBody(store, slot), _moveA);
  }
  const pairs = neighbors.findPairs(_moves);

  // 4. CCD pass: put fast-moving CCD entities back at what they ran into
  ccdPass(store, _dynamicSlots, neighbors, pairs);

  // 5. Collision detection, static meshes last: a body may be put back on its way through one
  _contacts.length = 0;
  _nearby.length = 0;
  _stands.clear();
  const under = findUnder(store, pairs);
  if (under.size > 0) {
    standWalkers(store, under, Math.hypot(gx, gy, gz), dt, _contacts, slot => neighbors.readBounds(slot));
    for (const c of _contacts) _stands.set(pairKey(c.slotA, c.slotB), c);
  }
  _narrowed = -1;
  for (const meshes of [false, true]) {
    for (let i = 0; i < pairs.length; i++) {
      const sa = readFirst(pairs[i]), sb = readSecond(pairs[i]);
      if ((store.shapeType[sb] === SHAPE_MESH && !_moves[sb]) === meshes) testPair(store, neighbors, sa, sb, dt);
    }
  }

  // 5b. Triggers a CCD body went through and is no longer in
  for (const c of _crossed) {
    const found = _contacts.some(({ slotA, slotB }) =>
      (slotA === c.slotA && slotB === c.slotB) || (slotA === c.slotB && slotB === c.slotA));
    if (!found) _contacts.push(c);
  }

  // 6. What the contacts, the world's bounds and the joints do to the bodies
  solveStep(store, _contacts, _nearby, held, config, dt, _dynamicSlots, plane);

  store.endCarried(_dynamicSlots);
  return _contacts;
}

/** Apply an impulse to an entity by slot, at a point of the world to turn it too. Wakes sleeping bodies. */
export function applyImpulse(store: EntityStore, slot: number, ix: number, iy: number, iz?: number, at?: ArrayLike<number>, plane = false): void {
  const { motion } = store, v = slot * MOTION;
  if (!(store.rows[slot * STRIDE + F_FLAGS] & FLAG_PHYSICS) || motion[v + M_INV_MASS] === 0) return;
  wakeBody(store, slot);
  if (at) {
    strike(store, slot, ix, iy, iz ?? 0, at, plane);
    return;
  }
  motion[v + M_VX] += ix;
  motion[v + M_VY] += iy;
  if (iz) motion[v + M_VZ] += iz;
}

// ─── PhysicsNode ─────────────────────────────────────────────────────────────

export class PhysicsNode extends Node {
  /**
   * Optional env worker constructor. The env packages pass their worker factory:
   * `new PhysicsNode(() => new Worker(...))`. When present, a `shared:true`
   * store's `physicsInit` registers its world as a job on the (lazily created,
   * shared) physics worker and steps off-thread; otherwise it steps main-thread.
   */
  private readonly makeWorker: (() => TaskWorkerLike) | null;

  /** This resolver's worlds, by the store each simulates. An instance field, so
   *  another resolver's world never replaces them; `dispose` stops their loops. */
  private readonly worlds = new Map<EntityStore, PhysicsWorld>();

  constructor(makeWorker: (() => TaskWorkerLike) | null = null) {
    super();
    this.makeWorker = makeWorker;
  }

  /** The world simulating the store a step names in `store`, from the resolver's
   *  own PhysicsNode. Static, since every method on a Node registers as an op. */
  static world(context: Context, store: unknown): PhysicsWorld | undefined {
    const node = getResolver(context).getNode("physicsInit");
    return node instanceof PhysicsNode ? node.worlds.get(EntityNode.getStore(context, store)) : undefined;
  }

  dispose(): void {
    for (const w of this.worlds.values()) stopWorld(w, 0);
    this.worlds.clear();
  }

  static schemaDefs = {
    _rayHit: {
      type: "object",
      description: "An entity a ray hit, as `$physicsRaycast` and `$glRaycast` return it.",
      properties: {
        id: { type: "string", description: "The entity's id." },
        slot: { type: "number", description: "The entity's slot in the store." },
        distance: { type: "number", description: "How far along the ray it was hit." },
        point: { $ref: "#/$defs/_point", description: "Where the ray hit it, `[x, y, z]`." },
        part: { type: "string", description: "Which part of the entity it hit, by its name in it, such as `head`. Left out when it hit the entity itself." },
        normal: { $ref: "#/$defs/_point", description: "Which way what it hit faces there, of length 1. Only of `bodies`." },
      },
    },
    _overlap: {
      type: "object",
      description: "An entity whose body is at a place, as `$physicsOverlap` returns it.",
      properties: {
        id: { type: "string", description: "The entity's id." },
        slot: { type: "number", description: "The entity's slot in the store." },
        part: { type: "string", description: "Which part of the entity it is, by its name in it. Left out when it is the entity itself." },
        depth: { type: "number", description: "How deep the two are in each other." },
      },
    },
  };

  static schema: JexsNodeSchema = {
      physicsInit: {
      type: "boolean",
      output: "null",
      markdownDescription: "Initializes the physics simulation loop for an entity store.\nMust be called after `entityInit` or `glInit`. Restarts any existing loop.",
      examples: [
        "{ \"$physicsInit\": true, \"gravity\": [0, 980], \"damping\": 0.01 }",
      ],
      siblings: {
        gravity: {
          type: "array",
          items: {
            type: "number",
          },
          description: "Gravity vector `[gx, gy]` or `[gx, gy, gz]` (default `[0, 980]`). With `[gx, gy]` the world is 2D: a body turns only in the xy plane.",
        },
        damping: {
          type: "number",
          description: "How much of its velocity and spin a body loses, from 0 to 1 (default `0`: none).",
        },
        bounds: {
          type: ["object", "string", "null"],
          enum: ["canvas"],
          description: "World boundary object `{x, y, w, h}` or `\"canvas\"`, or `null` for unbounded.",
        },
        start: {
          type: "boolean",
          description: "Auto-start the simulation loop (default `true`). Set `false` to create the world without a loop and drive it yourself with `physicsStep` (e.g. a server authoritative tick), which avoids double-stepping.",
        },
        hz: {
          type: "number",
          description: "Loop tick rate in Hz (e.g. `30`). The loop fires at this fixed rate via a timer instead of RAF (client) / the default ~60Hz timer (server). Physics still steps at the fixed timestep internally; this only sets how often the loop runs, e.g. for a server authoritative tick.",
        },
        everyFrame: {
          type: "boolean",
          description: "Take one step in every frame, as long as the frame (default `false`: steps of 1/60 second, and what is drawn is on its way between the last two). What moves is then drawn where it is, not up to a step behind, as whoever steers it in a game feels at once. A frame over 1/60 second is gone through in several steps of the same length. How a thing moves then differs a little from run to run, so leave it out where it has to come out the same each time. A store that a worker steps does without it.",
        },
      },
    },
    physicsStep: {
      type: "boolean",
      output: "null",
      markdownDescription: "Moves the world on by `dt` without a loop, as the tick of a server does. A `dt` over 1/60 is gone through in several steps of the same length, none of them longer than that. No more than a second is simulated at once: time beyond that is dropped.",
      siblings: {
        dt: {
          type: "number",
          description: "How much time passes, in seconds (default `1/60`).",
        },
      },
    },
    physicsPause: {
      type: "boolean",
      output: "null",
      markdownDescription: "Pauses the world's simulation loop, leaving every entity where it is. Resume with `physicsResume`.",
      examples: [
        "{ \"$physicsPause\": true }",
      ],
    },
    physicsResume: {
      type: "boolean",
      output: "null",
      markdownDescription: "Resumes a world paused by `physicsPause`. The elapsed-time accumulator is reset, so the pause does not replay as one huge step.",
      examples: [
        "{ \"$physicsResume\": true }",
      ],
    },
    physicsDestroy: {
      type: "boolean",
      output: "null",
      markdownDescription: "Tears the world down: stops the loop and drops the world. A threaded world's physics worker, when no other world uses it, stays alive for 10 seconds so a world started in that time reuses it. A no-op when no world exists.",
      examples: [
        "{ \"$physicsDestroy\": true }",
      ],
    },
    physicsApply: {
      type: "string",
      output: "null",
      markdownDescription: "Applies an impulse to one entity by id, changing its velocity immediately, and its spin when it is hit off its center. A no-op when the entity is not in the world.",
      examples: [
        "{ \"$physicsApply\": \"player\", \"impulse\": [0, -400, 0] }",
      ],
      siblings: {
        impulse: {
          $ref: "#/$defs/_point",
          description: "Impulse vector `[x, y, z]`, as the change of speed it gives, whatever the mass. Omit `z` for 2D worlds.",
        },
        at: {
          $ref: "#/$defs/_point",
          description: "Where in the world to apply it, which turns the entity too unless that is in line with its center (default: its center).",
        },
      },
    },
    physicsRaycast: {
      type: "boolean",
      output: { type: "array", items: { $ref: "#/$defs/_rayHit" } },
      markdownDescription: "Casts a ray through the world and returns every entity it hits, nearest first. It passes through a `light` or a `pivot`, unless it is a body with `physics`. Works on both client and server.\n\nWithout `bodies` it hits what is drawn, a mesh as it is bent. With it, it hits what collides: the shapes bodies have, hidden ones too, which are found much faster among many. It then isn't hit by a body it begins in.",
      outputDescription: "An array of hits ordered by distance, empty when nothing is hit.",
      examples: [
        "{ \"$physicsRaycast\": true, \"from\": [0, 0], \"dir\": [1, 0], \"mask\": [\"enemy\"] }",
        "{ \"$physicsRaycast\": true, \"from\": [0, 1.6, 0], \"dir\": [0, 0, -1], \"bodies\": true, \"far\": 40, \"limit\": 1 }",
      ],
      siblings: {
        from: {
          $ref: "#/$defs/_point",
          required: true,
          description: "Ray origin `[x, y, z]`. `z` defaults to 0.",
        },
        dir: {
          $ref: "#/$defs/_point",
          required: true,
          description: "Ray direction `[x, y, z]`. `z` defaults to 0.",
        },
        mask: {
          type: "array",
          items: { type: "string" },
          description: "Only hit entities in these collision groups. Omit to hit every entity, but of `bodies` no `trigger`: one is only hit if its group is named. A part that its model has in a group of its own is hit by that one.",
        },
        bodies: { type: "boolean", description: "Hit the bodies, as what they collide as, and not what is drawn (default `false`)." },
        far: { type: "number", description: "How far it goes, counted in lengths of `dir` as `distance` is (default: without end)." },
        limit: { type: "number", description: "How many hits it gives at most, the nearest ones (default: all). A ray for `bodies` with a `limit` of 1 costs the least." },
      },
    },
    physicsOverlap: {
      type: ["boolean", "string"],
      output: { type: "array", items: { $ref: "#/$defs/_overlap" } },
      markdownDescription: "Gives every entity whose body is at a place, the deepest in it first: in a box of a `size`, in a ball of a `radius`, or at a point. With the id of an entity instead of `true` it gives what that one's body is in, wherever that is, but for itself and what it is attached to.\n\nThe inside of triangles is no place in a body: only their surface is.",
      outputDescription: "An array of what is there, empty when nothing is.",
      examples: [
        "{ \"$physicsOverlap\": true, \"at\": [4, 1, 2], \"radius\": 3, \"mask\": [\"walker\"] }",
        "{ \"$physicsOverlap\": \"crate\" }",
      ],
      siblings: {
        at: { $ref: "#/$defs/_point", description: "The middle of the place, `[x, y, z]`, or `[x, y]` in a flat world." },
        size: { $ref: "#/$defs/_point", description: "The size of a box around it." },
        radius: { type: "number", description: "The radius of a ball around it." },
        mask: { type: "array", items: { type: "string" }, description: "Only give entities in these collision groups. Omit for all but a `trigger`: one is only given if its group is named." },
      },
    },
  };

  static commonSiblings: Record<string, JexsPropertySchema> = { store: STORE_SIBLING };

  physicsInit(_value: unknown, o: Readonly<Record<string, unknown>>, context: Context): unknown {
    const makeWorker = this.makeWorker;
    const store = EntityNode.getStore(context, o.store);
    const prev = this.worlds.get(store);
    if (prev) stopWorld(prev, WORKER_IDLE_MS);

    const config: PhysicsConfig = {
      gravity: o.gravity ? o.gravity as [number, number] : [0, 980],
      damping: o.damping != null ? Number(o.damping) : 0,
      bounds: o.bounds ? o.bounds as PhysicsConfig["bounds"] : null,
    };

    const world: PhysicsWorld = {
      config,
      store,
      watch: new ContactWatch(),
      handlerIds: 0,
      loopId: null,
      lastTime: 0,
      accumulator: 0,
      behind: 0,
      context,
      paused: false,
      // Fixed tick rate (ms) when `hz` is given; null = default scheduler.
      tickMs: o.hz != null && Number(o.hz) > 0 ? 1000 / Number(o.hz) : null,
      everyFrame: o.everyFrame === true,
      offload: null,
    };
    if (makeWorker && store.threaded) world.offload = new WorkerWorld(makeWorker, store, config, () => { world.offload = null; });

    // Those of models are there for as long as what has them
    store.joints = store.joints.filter(({ owner }) => owner !== undefined);
    this.worlds.set(store, world);
    // `start: false` creates the world without the auto-loop, so the author
    // drives it with `physicsStep` (e.g. a server authoritative tick), with no
    // double-stepping.
    if (o.start !== false) startLoop(world);
    return null;
  }

  physicsPause(_value: unknown, { store }: Readonly<Record<string, unknown>>, context: Context): unknown {
    const w = PhysicsNode.world(context, store);
    if (w) w.paused = true;
    return null;
  }

  physicsResume(_value: unknown, { store }: Readonly<Record<string, unknown>>, context: Context): unknown {
    const w = PhysicsNode.world(context, store);
    if (w) { w.paused = false; w.lastTime = 0; }
    return null;
  }

  physicsDestroy(_value: unknown, { store: name }: Readonly<Record<string, unknown>>, context: Context): unknown {
    const store = EntityNode.getStore(context, name);
    const w = this.worlds.get(store);
    if (w) stopWorld(w, WORKER_IDLE_MS);
    this.worlds.delete(store);
    return null;
  }

  physicsApply(id: string, { impulse, at, store: name }: Readonly<Record<string, unknown>>, context: Context): unknown {
    const store = EntityNode.getStore(context, name);
    const slot = store.slot(id);
    if (slot === -1) return null;
    if (impulse) {
      const imp = impulse as number[];
      const plane = (this.worlds.get(store)?.config.gravity.length ?? imp.length) < 3;
      applyImpulse(store, slot, imp[0], imp[1], imp[2], at != null ? toVec(at, SPACE_DIMS) : undefined, plane);
    }
    return null;
  }

  physicsStep(_value: unknown, { dt, store }: Readonly<Record<string, unknown>>, context: Context): unknown {
    const world = this.worlds.get(EntityNode.getStore(context, store));
    if (!world) return null;
    const time = dt != null ? Number(dt) : 1 / 60;
    if (!world.store.onStep) playAnimations(world.store, time);
    // As many as it takes for none to be longer than the loop's, of no more time than is worth making up
    const simulated = Math.min(time, MAX_STEP_TIME), steps = Math.ceil(simulated / FIXED_DT - 1e-6) || 1;
    let count = 0;
    // A loop, which only goes on by itself after handlers that take time
    const run = (left: number): number | Promise<number> => {
      for (; left > 0; left--) {
        const contacts = physicsStep(world.store, world.config, simulated / steps, world.store.joints);
        // Read now: `contacts` is a shared scratch array that another world's step
        // may refill before async handlers finish.
        count += contacts.length;
        world.store.deferringRemovals = true;
        const fired = world.watch.fire(world.store, contacts);
        if (fired instanceof Promise) {
          const rest = left - 1;
          return fired.then(() => {
            world.store.flushRemovals();
            return run(rest);
          });
        }
        world.store.flushRemovals();
      }
      world.store.onStep?.();
      return count;
    };
    return run(steps);
  }

  physicsRaycast(_value: unknown, { from: fromRaw, dir: dirRaw, mask, bodies, far: farRaw, limit: limitRaw, store: storeRaw }: Readonly<Record<string, unknown>>, context: Context): unknown {
    const from = toVec(fromRaw, SPACE_DIMS), dir = toVec(dirRaw, SPACE_DIMS), store = EntityNode.getStore(context, storeRaw);
    const groups = mask ? new Set(mask as string[]) : null, far = farRaw == null ? Infinity : Number(farRaw), limit = limitRaw == null ? Infinity : Number(limitRaw);
    // Without a z a ray goes through a flat world, whatever the depth of what is in it
    if (bodies) return raycastBodies(store, from[0], from[1], from[2] ?? NaN, dir[0], dir[1], dir[2] ?? 0, groups, far, limit);
    const hits = raycastStore(store, from[0], from[1], from[2] ?? 0, dir[0], dir[1], dir[2] ?? 0, groups);
    return hits.filter(({ distance }, i) => i < limit && distance <= far);
  }

  physicsOverlap(value: unknown, { at: atRaw, size: sizeRaw, radius, mask, store: storeRaw }: Readonly<Record<string, unknown>>, context: Context): unknown {
    const store = EntityNode.getStore(context, storeRaw), groups = mask ? new Set(mask as string[]) : null;
    if (typeof value === "string") {
      const slot = store.slot(value);
      return slot === -1 ? [] : overlapBodies(store, solidsOf(store, slot), groups, other => other === slot || isFamily(store, slot, other));
    }
    if (atRaw == null) throw new Error("$physicsOverlap needs the place to look `at`, or the id of an entity");
    const at = toVec(atRaw, SPACE_DIMS), solid: Solid = makeSolid(radius == null ? "box" : at.length < 3 ? "cylinder" : "sphere");
    const size = sizeRaw == null ? [] : toVec(sizeRaw, SPACE_DIMS), across = radius == null ? 0 : 2 * Number(radius);
    solid.flat = at.length < 3;
    // A point is a box so small that nothing is in it by less
    for (let k = 0; k < 3; k++) { solid.center[k] = at[k] ?? 0; solid.half[k] = (size[k] || across || 1e-6) / 2; }
    return overlapBodies(store, [solid], groups);
  }
}

// ─── CollisionNode ───────────────────────────────────────────────────────────

export class CollisionNode extends Node {
  static schema: JexsNodeSchema = {
    collisionOn: {
      type: "boolean",
      output: "string",
      markdownDescription: "Registers a collision handler that runs `do` steps when entities from two groups collide.\nEach time runs in a scope of its own, within the one the handler was set up in, so a write that is to stay takes `\"$bubble\": true`. It holds `collisionA` and `collisionB`, the ids of the two, and of what parted them:\n- `collisionNx`, `collisionNy`, `collisionNz`: the way from A to B.\n- `collisionPoint`: where they touch, `[x, y, z]`, or `null` for a trigger.\n- `collisionSpeed`: how fast they met there. `collisionImpulse`: how hard they were pushed apart, their mass times the speed it changed.\n- `collisionPartA`, `collisionPartB`: which part of a model it was, by its name in it, or `null`. A part counts as in the group of its entity, unless it is in one that is named itself.\n\nAt the `end` only the two ids are known.",
      examples: [
        "{ \"$collisionOn\": true, \"groups\": [\"player\", \"enemy\"], \"do\": [{ \"$var\": \"collisionA\" }] }",
      ],
      siblings: {
        groups: {
          tuple: 2,
          prefixItems: [
            { type: "string", description: "First collision group name (`groupA`)." },
            { type: "string", description: "Second collision group name (`groupB`)." },
          ],
          description: "Two-element array of group names: `[groupA, groupB]`.",
        },
        on: {
          type: "string",
          enum: [...CONTACT_WHENS],
          default: "stay",
          description: "When it runs: `start` once as two begin to touch, `stay` in every step they do (the default), or `end` once they no longer do. Two that are removed no longer touch.",
        },
        id: {
          type: "string",
          description: "The handler's id, one of its own if omitted. A handler with the same id and `groups` is replaced. Handlers for different groups can share an id, and `$collisionOff` removes them together.",
        },
        do: {
          steps: true,
          required: true,
          description: "Steps to run on collision. An array runs as a sequence; a single expression is run on its own.",
        },
      },
    },
    collisionOff: {
      type: "string",
      output: "null",
      markdownDescription: "Removes the collision handlers that `collisionOn` registered under this `id`. Unknown ids are a no-op.",
      examples: [
        "{ \"$collisionOff\": \"playerHitsEnemy\" }",
      ],
    },
  };

  static commonSiblings: Record<string, JexsPropertySchema> = { store: STORE_SIBLING };

  collisionOn(_value: unknown, o: Readonly<Record<string, unknown>>, context: Context): unknown {
    const w = PhysicsNode.world(context, o.store);
    if (!w) return null;
    const groups: [string, string] = Array.isArray(o.groups)
      ? [String(o.groups[0]), String(o.groups[1])]
      : ["", ""];
    const { watch } = w, { handlers } = watch;
    let id = o.id != null ? String(o.id) : "";
    while (o.id == null && (!id || handlers.some(h => h.id === id))) id = `h${w.handlerIds++}`;
    watch.put({ id, groups, on: (o.on ?? "stay") as ContactWhen, do: o.do, context });
    return id;
  }

  collisionOff(id: string, { store }: Readonly<Record<string, unknown>>, context: Context): unknown {
    const w = PhysicsNode.world(context, store);
    if (!w) return null;
    w.watch.drop(h => h.id === id);
    return null;
  }
}

// ─── JointNode ───────────────────────────────────────────────────────────────

/** The separation a distance or spring joint holds; a hinge pins it to zero. */
const REST_LENGTH: JexsPropertySchema = {
  type: "number",
  description: "How far apart it holds the anchors (default: as far as they are when it is added).",
};

/** What pulls a joint back, as a spring: of the standard's joints, whose names these are. */
const SPRING = {
  stiffness: { type: "number", description: "How hard it pulls, in force for each unit, or for an angle in turning force for each radian." },
  damping: { type: "number", description: "How much it slows that, in force for each unit a second, or for an angle for each radian a second." },
} as const satisfies Record<string, JexsPropertySchema>;

const AXES = (what: string): JexsPropertySchema => ({ type: "array", items: { type: "number", enum: [0, 1, 2] }, description: `${what}: 0 for x, 1 for y and 2 for z.` });

const LIMITS: JexsPropertySchema = {
  type: "array",
  description: "What keeps B within a range from A. Each has `linearAxes` or `angularAxes`, and any axis without one is free. Leave out `min` or `max` for no end that way.",
  items: {
    type: "object",
    properties: {
      linearAxes: AXES("The axes it can't move along"),
      angularAxes: AXES("The axes it can't turn about"),
      min: { type: "number", description: "The least it may be off A along or about the axis, in degrees for an angle." },
      max: { type: "number", description: "The most it may be off A. Over several axes at once it can only be 0, which holds them." },
      stiffness: { ...SPRING.stiffness, description: `Lets it go past its range, and pulls it back (default: it can't). ${SPRING.stiffness.description}` },
      damping: SPRING.damping,
      remove: { type: "boolean", description: "With `$jointUpdate`, take away the limit of these axes." },
    },
  },
};

const DRIVES: JexsPropertySchema = {
  type: "array",
  description: "What moves or turns B from A: a motor, a brake or a spring.",
  items: {
    type: "object",
    properties: {
      type: { type: "string", enum: ["linear", "angular"], description: "Whether it moves B along the axis or turns it about it." },
      axis: { type: "number", enum: [0, 1, 2], description: "The axis: 0 for x, 1 for y and 2 for z." },
      velocityTarget: { type: "number", description: "The speed it drives B to (default `0`), in degrees a second for an angle. Without `stiffness` and `damping` it does so as hard as `maxForce` allows, so that `0` is a brake." },
      positionTarget: { type: "number", description: "The place or the angle in degrees it drives B to with its `stiffness` (default `0`)." },
      maxForce: { type: "number", description: "The most force it has, or turning force for an angle (default: any)." },
      ...SPRING,
      mode: { type: "string", enum: ["force", "acceleration"], description: "`acceleration` has `stiffness` and `damping` grow with the mass they move (default `\"force\"`)." },
      remove: { type: "boolean", description: "With `$jointUpdate`, take away the drive of this type and axis." },
    },
  },
};

export class JointNode extends Node {
  static schema: JexsNodeSchema = {
    jointAdd: {
      type: "string",
      output: "string",
      markdownDescription: "Joins two entities. A joint moves the ones with `physics: true` that aren't `fixed`, and one that is part of a parent moves its parent. With a flat entity it holds them in the plane, otherwise in depth too.",
      examples: [
        "{ \"$jointAdd\": \"rope\", \"type\": \"spring\", \"a\": \"anchor\", \"b\": \"ball\", \"restLength\": 100 }",
      ],
      siblings: {
        type: {
          type: "string",
          enum: [
            "distance",
            "spring",
            "ball",
            "hinge",
            "general",
          ],
          default: "distance",
          description: "Constraint type (default `\"distance\"`).",
          variants: {
            distance: {
              description: "Holds the two anchors at `restLength` apart.",
              siblings: { restLength: REST_LENGTH },
            },
            spring: {
              description: "Pulls the anchors toward `restLength` with a damped spring force.",
              siblings: {
                restLength: REST_LENGTH,
                stiffness: {
                  type: "number",
                  description: "Constraint stiffness 0–1 (default `0.5`).",
                },
                damping: {
                  type: "number",
                  description: "Constraint damping 0–1 (default `0.1`).",
                },
              },
            },
            ball: {
              description: "Pins the two anchors together, leaving the entities to turn any way.",
            },
            hinge: {
              description: "Pins the two anchors together and lets the entities turn from each other only about `axis`, as a door does, optionally within limits.",
              siblings: {
                axis: {
                  $ref: "#/$defs/_point",
                  description: "What it turns about, as a direction in the world when it is added (default `[0, 0, 1]`: in the xy plane). It turns with the entities.",
                },
                minAngle: {
                  type: "number",
                  description: "Lower limit of B's angle relative to A about `axis`, in degrees. Enforced only when `maxAngle` is set too.",
                },
                maxAngle: {
                  type: "number",
                  description: "Upper limit of B's angle relative to A about `axis`, in degrees. Enforced only when `minAngle` is set too.",
                },
              },
            },
            general: {
              description: "Says for each axis how B may move and turn from A, by `limits` and `drives` as the joints of a glTF file have them. The axes are A's own, and without either B is free. The two are turned alike when no angle is off. Leave out `a` or `b` to join the other to the world, the anchor of the one left out being a place in it. Without `a` the axes are those of the world.",
              siblings: { limits: LIMITS, drives: DRIVES },
            },
          },
        },
        a: {
          type: "string",
          description: "ID of first entity. A `general` joint without one joins B to the world.",
        },
        b: {
          type: "string",
          description: "ID of second entity. A `general` joint without one joins A to the world.",
        },
        collide: {
          type: "boolean",
          description: "Whether the two entities still collide with each other (default `false`).",
        },
        anchorA: {
          $ref: "#/$defs/_point",
          description: "Attachment point on A, as an offset from its position before it is turned (default: its center). It turns with A.",
        },
        anchorB: {
          $ref: "#/$defs/_point",
          description: "Attachment point on B, as an offset from its position before it is turned (default: its center). It turns with B.",
        },
      },
    },
    jointUpdate: {
      type: ["string", "array"],
      output: "null",
      markdownDescription: "Changes a joint, or each of a list, while it holds: a motor's speed, a spring, a range. What isn't given stays. Of a `general` one a limit is changed by its axes and a drive by its `type` and `axis`, one it doesn't have is added, and one with `\"remove\": true` is taken away, which frees its axes.",
      examples: [
        "{ \"$jointUpdate\": [\"axleL\", \"axleR\"], \"drives\": [{ \"type\": \"angular\", \"axis\": 0, \"velocityTarget\": 900, \"maxForce\": 400 }] }",
      ],
      siblings: {
        limits: LIMITS,
        drives: DRIVES,
        restLength: REST_LENGTH,
        stiffness: { type: "number", description: "The stiffness of a `spring`, 0–1." },
        damping: { type: "number", description: "The damping of a `spring`, 0–1." },
        minAngle: { type: "number", description: "Lower limit of a `hinge`, in degrees." },
        maxAngle: { type: "number", description: "Upper limit of a `hinge`, in degrees." },
        collide: { type: "boolean", description: "Whether the two entities collide with each other." },
      },
    },
    jointRemove: {
      output: "null",
      markdownDescription: "Remove a constraint by ID. { \"$jointRemove\": \"myJoint\" }",
    },
  };

  static commonSiblings: Record<string, JexsPropertySchema> = { store: STORE_SIBLING };

  jointAdd(id: string, o: Readonly<Record<string, unknown>>, context: Context): unknown {
    const w = PhysicsNode.world(context, o.store);
    if (!w) return null;
    const isGeneral = o.type === "general", [entityA, entityB] = [o.a, o.b].map(id => isGeneral && id == null ? "" : String(id));
    const slotA = w.store.slot(entityA);
    const slotB = w.store.slot(entityB);
    if (entityA === "" && entityB === "") throw new Error("A joint needs an entity to hold: give `a`, `b` or both");
    if ((slotA === -1 && entityA !== "") || (slotB === -1 && entityB !== "")) return null;

    const anchorA = o.anchorA != null ? toVec(o.anchorA, SPACE_DIMS) : undefined;
    const anchorB = o.anchorB != null ? toVec(o.anchorB, SPACE_DIMS) : undefined;
    const { store } = w;
    const axis = o.axis != null ? toVec(o.axis, SPACE_DIMS) : [0, 0, 1], length = Math.hypot(...axis);
    if (length === 0) throw new Error("A hinge needs an `axis` that points somewhere, got [0, 0, 0]");
    const unit = axis.map(v => v / length);
    const shared = { id, entityA, entityB, anchorA, anchorB, collide: o.collide === true };
    const constraint: Constraint = isGeneral ? {
      ...shared, type: "general", restLength: 0, stiffness: 0, damping: 0, minAngle: NaN, maxAngle: NaN,
      ...changeAxes({}, o.limits as JointLimit[] | undefined, o.drives as JointDrive[] | undefined),
    } : {
      ...shared,
      type: o.type as ConstraintType,
      restLength: o.restLength != null ? Number(o.restLength) : Math.hypot(...readGap(store, slotA, slotB, { anchorA, anchorB })),
      stiffness: o.stiffness != null ? Number(o.stiffness) : 0.5,
      damping: o.damping != null ? Number(o.damping) : 0.1,
      axisA: turnAxis(store, slotA, unit, true),
      axisB: turnAxis(store, slotB, unit, true),
      minAngle: o.minAngle != null ? Number(o.minAngle) : NaN,
      maxAngle: o.maxAngle != null ? Number(o.maxAngle) : NaN,
    };

    const idx = w.store.joints.findIndex(c => c.id === id);
    if (idx !== -1) w.store.joints[idx] = constraint;
    else w.store.joints.push(constraint);

    return id;
  }

  jointUpdate(ids: string | string[], o: Readonly<Record<string, unknown>>, context: Context): unknown {
    const w = PhysicsNode.world(context, o.store);
    if (!w) return null;
    for (const id of [ids].flat()) {
      const at = w.store.joints.findIndex(c => c.id === id), joint = w.store.joints[at];
      if (!joint) continue;
      // Another object, for a worker to see that it changed
      const next = { ...joint };
      for (const key of ["restLength", "stiffness", "damping", "minAngle", "maxAngle"] as const) if (o[key] != null) next[key] = Number(o[key]);
      if (o.collide != null) next.collide = o.collide === true;
      if (joint.type === "general") Object.assign(next, changeAxes(joint, o.limits as JointLimit[] | undefined, o.drives as JointDrive[] | undefined));
      w.store.joints[at] = next;
      wakeJoined(w.store, next);
    }
    return null;
  }

  jointRemove(id: unknown, { store }: Readonly<Record<string, unknown>>, context: Context): unknown {
    const w = PhysicsNode.world(context, store);
    if (!w) return null;
    const gone = w.store.joints.find(c => c.id === String(id));
    if (!gone) return null;
    w.store.joints = w.store.joints.filter(c => c !== gone);
    wakeJoined(w.store, gone);
    return null;
  }
}

// ─── Simulation loop ─────────────────────────────────────────────────────────

function startLoop(world: PhysicsWorld): void {
  // For a fixed `hz` cadence, schedule against a moving TARGET timestamp (advanced
  // by tickMs each tick) and sleep only `target - now`, so per-tick work + timer
  // jitter don't accumulate — the average rate holds. A flat setTimeout(tickMs)
  // would drift slow (work time leaks into every period).
  let nextAt = world.tickMs !== null ? Date.now() + world.tickMs : 0;
  const tick = async (time: number) => {
    let delay: number | null = null;
    if (world.tickMs !== null) {
      delay = nextAt - Date.now();
      nextAt += world.tickMs;
    }
    world.loopId = scheduleFrame(tick, delay);
    if (world.paused) { world.lastTime = world.accumulator = world.behind = 0; return; }
    if (world.tickMs === null && !world.store.takesFrame(time)) return;

    const frameDt = world.lastTime
      ? Math.min((time - world.lastTime) / 1000, MAX_ACCUMULATOR)
      : FIXED_DT;
    world.lastTime = time;
    world.accumulator += frameDt;
    // A renderer plays them as it draws
    if (!world.store.onStep) playAnimations(world.store, frameDt);

    const off = world.offload;
    if (off && off.steps > 0) {
      const time = off.span * FIXED_DT, sooner = Math.min(world.behind, frameDt * CATCH_UP);
      world.accumulator += sooner;
      world.behind -= sooner;
      if (!off.isDone()) {
        // The world waits for a worker that is late, and makes up for it bit by bit
        const late = Math.max(0, world.accumulator - time);
        world.accumulator -= late;
        world.behind = Math.min(world.behind + late, MAX_ACCUMULATOR);
      } else if (world.accumulator >= time) {
        world.accumulator -= time;
        const contacts = off.take(world.store.joints);
        world.store.deferringRemovals = true;
        const fired = world.watch.fire(world.store, contacts);
        if (fired) void fired.finally(() => world.store.flushRemovals());
        else world.store.flushRemovals();
      }
    }

    if (world.loopId === null || (off && off.steps > 0)) {
      // A handler ended the world, or the worker's steps aren't due
    } else if (off) {
      // It is given the steps after those that are drawn now, as many as the next frame is to get into if it takes as long
      off.give(Math.max(1, Math.floor((world.accumulator + frameDt) / FIXED_DT - off.span + 1e-6) + 1), world.store.joints);
    } else {
      // Fixed timestep: run as many FIXED_DT steps as accumulated time allows.
      // Skip the microtask hop when collision handlers ran sync — await on undefined
      // still queues a microtask, which adds up across many fixed steps per frame.
      const { everyFrame, accumulator } = world, dt = everyFrame ? accumulator / Math.ceil(accumulator / FIXED_DT - 1e-6) : FIXED_DT;
      while (world.accumulator >= (everyFrame ? Math.max(dt * 0.999, LEAST_DT) : FIXED_DT)) {
        const contacts = physicsStep(world.store, world.config, dt, world.store.joints);
        world.store.deferringRemovals = true;
        const fired = world.watch.fire(world.store, contacts);
        if (fired) await fired;
        world.accumulator -= dt;
      }
      world.store.flushRemovals();
    }

    // How far what is drawn is on its way through the last step, or through all of those a worker did at once
    world.store.interpolationAlpha = world.everyFrame && !off ? 1 : Math.min(world.accumulator / (FIXED_DT * (world.offload?.span ?? 1)), 1);

    world.store.onStep?.();
  };
  world.loopId = scheduleFrame(tick, world.tickMs);
}

