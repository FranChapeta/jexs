/**
 * Physics engine + PhysicsNode + CollisionNode.
 *
 * Core step, loop management, and Node wrappers for JMS integration.
 * Collision and constraint logic are in separate modules.
 * Works on both client (RAF) and server (setTimeout).
 */

import { Node, Context, getResolver, runSteps } from "@jexs/core";
import {
  EntityStore,
  STRIDE,
  F_TX, F_TY, F_TZ,
  F_QX, F_VX, F_VY, F_VZ, F_AX, F_AY, F_AZ, F_WX,
  F_INV_MASS, F_DAMPING,
  F_MOVE_X, F_MOVE_Y, F_FLAGS,
  FLAG_PHYSICS, FLAG_SLEEPING, FLAG_CCD, FLAG_FIXED_ROTATION,
  SHAPE_MESH,
  type EntityMeta,
} from "../EntityStore.js";
import { raycastStore } from "../Raycast.js";
import { SPACE_DIMS, toVec } from "@jexs/core";
import { EntityNode, STORE_SIBLING } from "./EntityNode.js";
import { offloadWorld, readContacts, type WorldOffload } from "../sharedPhysics.js";
import type { WorkerLike } from "@jexs/core";
import { detectCollision, usesMeshCollision, maskAllows } from "../collision.js";
import { pairKey, spinOn, strike } from "../bodies.js";
import type { ContactPoint } from "../manifold.js";
import { solveStep } from "../solver.js";
import { wakeBody } from "../sleep.js";
import { makeSolid, readBounds, readSolid } from "../shapes.js";
import { findBody, findParent, isFamily, toOwn, toWorld } from "../family.js";
import { openJoints, readGap, turnAxis, type Constraint, type ConstraintType } from "../constraints.js";
import { SpatialGrid } from "../SpatialGrid.js";
import type { JexsNodeSchema, JexsPropertySchema } from "@jexs/core";

// Re-export types and functions that the barrel (index.ts) needs from submodules
export { wakeBody } from "../sleep.js";
export { type Constraint, type ConstraintType } from "../constraints.js";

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
}

// ─── World config ────────────────────────────────────────────────────────────

export interface PhysicsConfig {
  gravity: [number, number] | [number, number, number];
  damping: number;
  bounds: { x: number; y: number; w: number; h: number; z?: number; d?: number } | "canvas" | null;
}

interface CollisionHandler {
  id: string;
  groups: [string, string];
  do: unknown;
  /**
   * Where the `do` steps run when physics is threaded off the main thread:
   * - "physics" (default): in the physics worker's resolver, against the
   *   worker-local context. Safe only when `do` touches the EntityStore and
   *   worker-local state — no DOM, no network, no client/server context the
   *   owning thread also reads.
   * - "main": the contact is posted to the owning thread (client RAF / server
   *   request) and `do` runs there against the real context. Use this whenever
   *   the handler mutates state the other thread reads.
   * Ignored when physics runs on the main thread (everything is "main").
   */
  thread: "physics" | "main";
}

/** Fixed timestep (seconds). Physics always steps at this rate. */
export const FIXED_DT = 1 / 60;
/** Maximum accumulated time before we start dropping frames (prevents spiral of death). */
const MAX_ACCUMULATOR = 0.1;

// ─── CCD thresholds ─────────────────────────────────────────────────────────
/** CCD activates when displacement exceeds this fraction of the entity's smallest dimension. */
const CCD_MOTION_THRESHOLD = 0.5;

/** Reference frame rate for frame-rate-independent damping. */
const REFERENCE_FPS = 60;

/** Minimum entity count before spatial grid broadphase activates (below this, brute-force is cheaper). */
const GRID_ACTIVATION_THRESHOLD = 20;

/** How far into a surface CCD leaves a body, as a fraction of its smallest dimension:
 *  enough for the collision test to see the contact and which side it is on. */
const CCD_PENETRATION = 0.1;

/** Most places along a step CCD tests one pair at. */
const CCD_SUBSTEP_LIMIT = 64;

// Constraint and ConstraintType re-exported from constraints module

interface PhysicsWorld {
  config: PhysicsConfig;
  store: EntityStore;
  handlers: CollisionHandler[];
  constraints: Constraint[];
  loopId: number | null;
  lastTime: number;
  accumulator: number;
  context: Context;
  paused: boolean;
  /** Fixed tick interval in ms (1000/hz) when `hz` was set on physicsInit; null
   *  = use the default scheduler (RAF on client, ~16ms timer on server). Physics
   *  still steps at FIXED_DT internally — this is only how often the loop fires. */
  tickMs: number | null;
  /** Off-thread handle when the world steps on the shared worker; null = main
   *  thread. Holds core's stepper + the two physics-owned shared views (live
   *  entity count + marshaled contacts) the tick reads/writes directly. */
  offload: WorldOffload | null;
}


/** How long the shared physics worker stays alive after its last world stops,
 *  so a world started again soon (a restart, the next level) skips spawning it. */
const WORKER_IDLE_MS = 10_000;

/** Stop a world's step loop and its off-thread job. `idleMs` keeps the physics
 *  worker warm that long if this was its last world. */
function stopWorld(w: PhysicsWorld, idleMs: number): void {
  if (w.loopId != null) cancelFrame(w.loopId, w.tickMs);
  w.offload?.worker.stop(idleMs);
}

/** Enable verbose physics logging (timing + collision stats). */
export let _physicsDebug = false;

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

let _grid: SpatialGrid | null = null;
const DEFAULT_CELL_SIZE = 128;

// ─── CCD — Continuous Collision Detection ────────────────────────────────────

/** Where each physics body was when the step began, `[x, y, z]` per slot. */
let _stepStart = new Float64Array(0);

/** Contacts with triggers that a CCD body went through during the step. */
const _crossed: Contact[] = [];

const _moveA = new Float64Array(3), _moveB = new Float64Array(3);
// What firstImpact works with: the two solids, and one seen from the other
const _solidA = makeSolid(), _solidB = makeSolid();
const _from = new Float64Array(3), _move = new Float64Array(3);

const _part = new Float64Array(3);

/** Read how far an entity moved in the world this step into `out`, with what carries it. */
function readStepMove(store: EntityStore, slot: number, out: Float64Array): void {
  out.fill(0);
  for (let i = slot; i !== -1; i = findParent(store, i)) {
    const b = i * STRIDE;
    if (!(store.data[b + F_FLAGS] & FLAG_PHYSICS)) continue;
    for (let k = 0; k < 3; k++) _part[k] = store.data[b + F_TX + k] - _stepStart[i * 3 + k];
    toWorld(store, i, _part);
    for (let k = 0; k < 3; k++) out[k] += _part[k];
  }
}

/** Put a body where it was a fraction `t` of the way through its `move` this step. */
function placeInStep(store: EntityStore, slot: number, move: Float64Array, t: number): void {
  const body = findBody(store, slot);
  if (store.data[body * STRIDE + F_INV_MASS] === 0) return;
  const b = body * STRIDE + F_TX, s = body * 3;
  _part.set(move);
  toOwn(store, body, _part);
  for (let k = 0; k < 3; k++) store.data[b + k] = _stepStart[s + k] + _part[k] * t;
  store.invalidateWorldTransform(body);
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
function ccdPass(store: EntityStore, dynamicSlots: number[], staticSlots: number[]): void {
  const d = store.data;
  _crossed.length = 0;

  for (let i = 0; i < dynamicSlots.length; i++) {
    const slot = dynamicSlots[i];
    const b = slot * STRIDE;
    const flags = d[b + F_FLAGS];

    // Only process CCD-enabled, non-sleeping dynamic bodies
    if (!(flags & FLAG_CCD) || (flags & FLAG_SLEEPING) || !_moves[slot]) continue;

    // Skip if displacement is small relative to entity size
    const { half, flat } = readSolid(store, slot, _solidA);
    const size = 2 * Math.min(half[0], half[1], flat ? Infinity : half[2]);
    readStepMove(store, slot, _moveA);
    if (Math.hypot(_moveA[0], _moveA[1], _moveA[2]) < CCD_MOTION_THRESHOLD * size) continue;

    let stopAt = 1, stopBy = -1;
    const triggers: { t: number; contact: Contact }[] = [];
    for (const slots of [dynamicSlots, staticSlots]) {
      for (let j = 0; j < slots.length; j++) {
        const other = slots[j];
        if (other === slot || !maskAllows(store, slot, other) || isFamily(store, slot, other)) continue;
        const hit = firstImpact(store, slot, other, size);
        if (!hit) continue;
        if (hit.contact.trigger) triggers.push(hit);
        else if (hit.t < stopAt) { stopAt = hit.t; stopBy = other; }
      }
    }

    if (stopBy !== -1) {
      for (const stopped of [slot, stopBy]) {
        readStepMove(store, stopped, _moveA);
        placeInStep(store, stopped, _moveA, stopAt);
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
let _dynamicSlots: number[] = [];
let _staticSlots: number[] = [];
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
  store: EntityStore, sa: number, sb: number,
  ma: EntityMeta, dt: number,
): Contact | null {
  const d = store.data;
  const meshSlot = usesMeshCollision(ma) ? sa : sb;
  const bodySlot = meshSlot === sa ? sb : sa;
  const ba = bodySlot * STRIDE;

  const meshId = store.meta[meshSlot]!.meshId!;
  const entry = store.meshes.get(meshId);
  const minEdge = entry?.minTriEdge ?? 0;
  if (!entry || minEdge <= 0) return detectCollision(store, sa, sb, dt);

  // Mesh world scale — convert minTriEdge from local to world units.
  const wt = store.getWorldTransform(meshSlot);
  const meshScaleMin = Math.min(Math.abs(wt[3]), Math.abs(wt[4]), Math.abs(wt[5])) || 1;
  const featureWorld = minEdge * meshScaleMin;

  const pb = bodySlot * 3;
  const prevX = _stepStart[pb];
  const prevY = _stepStart[pb + 1];
  const prevZ = _stepStart[pb + 2];
  const curX = d[ba + F_TX];
  const curY = d[ba + F_TY];
  const curZ = d[ba + F_TZ];
  const dx = curX - prevX, dy = curY - prevY, dz = curZ - prevZ;
  const dist2 = dx * dx + dy * dy + dz * dz;
  const threshold = featureWorld * 0.5;
  if (dist2 <= threshold * threshold) {
    return detectCollision(store, sa, sb, dt);
  }

  // Need sub-stepping.
  const steps = Math.min(Math.ceil(Math.sqrt(dist2) / threshold), MESH_SUBSTEP_LIMIT);
  for (let k = 1; k <= steps; k++) {
    const t = k / steps;
    d[ba + F_TX] = prevX + dx * t;
    d[ba + F_TY] = prevY + dy * t;
    d[ba + F_TZ] = prevZ + dz * t;
    // Invalidate body's world-transform cache — it depends on local position.
    store.invalidateWorldTransform(bodySlot);
    const c = detectCollision(store, sa, sb, dt / steps);
    if (c) {
      // Body stays at the sub-step where contact first appeared; the resolution
      // pass will then push it out along the contact normal.
      return c;
    }
  }
  // No contact at any slice — restore final position.
  d[ba + F_TX] = curX;
  d[ba + F_TY] = curY;
  d[ba + F_TZ] = curZ;
  store.invalidateWorldTransform(bodySlot);
  return null;
}

/** Which bodies move, by themselves or with one that carries them. */
let _moves = new Uint8Array(0);

/** What each physics body takes up: its lowest x, y and z, then its highest. */
let _bounds = new Float64Array(0);
/** Which of them are flat. */
let _flat = new Uint8Array(0);

/** How far apart, of the smaller one's size, two bodies are still held apart: ones that lie on each other touch by nothing. */
const NEAR = 0.01;

/** Pairs that are only near each other, which the solver keeps from closing in. */
let _nearby: Contact[] = [];

/** The longest side of what a body takes up. */
function longestSide(slot: number): number {
  const b = slot * 6;
  return Math.max(_bounds[b + 3] - _bounds[b], _bounds[b + 4] - _bounds[b + 1], _bounds[b + 5] - _bounds[b + 2]);
}

/** Whether two bodies are less than `near` apart, by their bounds. */
function boundsMeet(sa: number, sb: number, near: number): boolean {
  const a = sa * 6, b = sb * 6;
  // Two flat entities collide in 2D whatever their z
  const dims = _flat[sa] && _flat[sb] ? 2 : 3;
  for (let k = 0; k < dims; k++) {
    if (_bounds[a + k] >= _bounds[b + k + 3] + near || _bounds[b + k] >= _bounds[a + k + 3] + near) return false;
  }
  return true;
}

/** The bodies a joint holds that don't collide with each other, both ways round. */
const _joined = new Set<number>();

/** Add the contact between two bodies, if they have one, to `_contacts`. */
function testPair(store: EntityStore, sa: number, sb: number, dt: number): void {
  if (!maskAllows(store, sa, sb) || isFamily(store, sa, sb)) return;
  if (_joined.size > 0 && _joined.has(pairKey(findBody(store, sa), findBody(store, sb)))) return;
  let c: Contact | null;
  if (store.shapeType[sb] === SHAPE_MESH && !_moves[sb]) {
    c = meshNarrowphase(store, sa, sb, store.meta[sa]!, dt);
    if (c) readBounds(store, sa, _bounds, sa * 6); // it may have been put back along its way
  } else {
    const near = NEAR * Math.min(longestSide(sa), longestSide(sb));
    c = boundsMeet(sa, sb, near) ? detectCollision(store, sa, sb, dt, near) : null;
  }
  if (!c) return;
  if (c.depth > 0) _contacts.push(c);
  else if (!c.trigger) _nearby.push(c);
}

export function physicsStep(store: EntityStore, config: PhysicsConfig, dt: number, constraints?: Constraint[]): Contact[] {
  const d = store.data;
  const gx = config.gravity[0], gy = config.gravity[1], gz = config.gravity[2] ?? 0;

  _dynamicSlots.length = 0;
  _staticSlots.length = 0;

  const _t0 = performance.now();

  if (_stepStart.length < store.count * 3) {
    _stepStart = new Float64Array(store.count * 6);
    _moves = new Uint8Array(store.count * 2);
  }

  const held = constraints && constraints.length > 0 ? openJoints(store, constraints) : [];
  _joined.clear();
  for (const { joint, slotA, slotB } of held) {
    if (joint.collide) continue;
    const a = findBody(store, slotA), b = findBody(store, slotB);
    _joined.add(pairKey(a, b)).add(pairKey(b, a));
  }
  // Under a gravity of x and y alone, the world is flat: nothing turns out of its plane
  const plane = config.gravity.length < 3;

  // 1. Integrate + collect physics slots in a single pass
  for (let i = 0; i < store.count; i++) {
    const b = i * STRIDE;
    const flags = d[b + F_FLAGS];
    if (!(flags & FLAG_PHYSICS)) continue;
    _stepStart[i * 3] = d[b + F_TX];
    _stepStart[i * 3 + 1] = d[b + F_TY];
    _stepStart[i * 3 + 2] = d[b + F_TZ];
    const invMass = d[b + F_INV_MASS];
    if (invMass === 0) {
      const body = findBody(store, i);
      _moves[i] = body !== i ? 1 : 0;
      (body !== i ? _dynamicSlots : _staticSlots).push(i);
      continue;
    }
    _moves[i] = 1;

    // Skip sleeping bodies (still add to dynamic list for wake-on-collision)
    if (flags & FLAG_SLEEPING) {
      _dynamicSlots.push(i);
      continue;
    }

    _dynamicSlots.push(i);

    _part[0] = gx; _part[1] = gy; _part[2] = gz;
    toOwn(store, i, _part);
    let vx = d[b + F_VX] + (_part[0] + d[b + F_AX]) * dt;
    let vy = d[b + F_VY] + (_part[1] + d[b + F_AY]) * dt;
    let vz = d[b + F_VZ] + (_part[2] + d[b + F_AZ]) * dt;
    const damp = d[b + F_DAMPING] >= 0 ? d[b + F_DAMPING] : config.damping;
    const dampFactor = Math.pow(1 - damp, dt * REFERENCE_FPS);
    vx *= dampFactor;
    vy *= dampFactor;
    vz *= dampFactor;

    const mx = d[b + F_MOVE_X], my = d[b + F_MOVE_Y];
    if (mx === mx) vx = mx;
    if (my === my) vy = my;

    d[b + F_VX] = vx;
    d[b + F_VY] = vy;
    d[b + F_VZ] = vz;
    d[b + F_TX] += vx * dt;
    d[b + F_TY] += vy * dt;
    d[b + F_TZ] += vz * dt;

    // Invalidate cached worldTransform (position changed, children need recompute)
    const meta_i = store.meta[i];
    if (meta_i && meta_i.worldTransform) {
      store.invalidateWorldTransform(i);
    }

    if (flags & FLAG_FIXED_ROTATION) {
      d.fill(0, b + F_WX, b + F_WX + 3);
    } else {
      for (let k = 0; k < 3; k++) d[b + F_WX + k] *= plane && k < 2 ? 0 : dampFactor;
      spinOn(store, i, dt, plane);
    }
  }

  const _t1 = performance.now();

  // 2. CCD pass: put fast-moving CCD entities back at what they ran into
  ccdPass(store, _dynamicSlots, _staticSlots);

  // 3. Collision detection — skip static-vs-static entirely
  _contacts.length = 0;
  _nearby.length = 0;

  if (_flat.length < store.count) {
    _bounds = new Float64Array(store.count * 12);
    _flat = new Uint8Array(store.count * 2);
  }
  for (const slots of [_dynamicSlots, _staticSlots]) {
    for (const slot of slots) _flat[slot] = readBounds(store, slot, _bounds, slot * 6) ? 1 : 0;
  }

  // A spatial grid finds what is near each body in a world of many
  const useGrid = _dynamicSlots.length + _staticSlots.length > GRID_ACTIVATION_THRESHOLD;
  if (useGrid) {
    _grid ??= new SpatialGrid(DEFAULT_CELL_SIZE);
    _grid.clear();
    for (const slots of [_dynamicSlots, _staticSlots]) {
      for (let i = 0; i < slots.length; i++) {
        const b = slots[i] * 6;
        _grid.insert(slots[i], _bounds[b], _bounds[b + 1], _bounds[b + 3] - _bounds[b], _bounds[b + 4] - _bounds[b + 1]);
      }
    }
  }

  // Dynamic bodies against each other, each pair once, and then against static ones
  for (const statics of [false, true]) {
    for (let i = 0; i < _dynamicSlots.length; i++) {
      const sa = _dynamicSlots[i], b = sa * 6;
      const near = useGrid
        ? _grid!.query(_bounds[b], _bounds[b + 1], _bounds[b + 3] - _bounds[b], _bounds[b + 4] - _bounds[b + 1], sa)
        : statics ? _staticSlots : _dynamicSlots;
      for (let j = 0; j < near.length; j++) {
        const sb = near[j];
        if ((_moves[sb] === 0) !== statics) continue;
        if (statics ? useGrid && store.shapeType[sb] === SHAPE_MESH : sb <= sa) continue;
        testPair(store, sa, sb, dt);
      }
      // Every static mesh, past the grid: a fast body can end the step beyond the
      // cells of a mesh it went through
      if (!statics || !useGrid) continue;
      for (let j = 0; j < _staticSlots.length; j++) {
        if (store.shapeType[_staticSlots[j]] === SHAPE_MESH) testPair(store, sa, _staticSlots[j], dt);
      }
    }
  }

  // 3b. Triggers a CCD body went through and is no longer in
  for (const c of _crossed) {
    const found = _contacts.some(({ slotA, slotB }) =>
      (slotA === c.slotA && slotB === c.slotB) || (slotA === c.slotB && slotB === c.slotA));
    if (!found) _contacts.push(c);
  }

  const _t2 = performance.now();

  // 4. What the contacts, the world's bounds and the joints do to the bodies
  solveStep(store, _contacts, _nearby, held, config, dt, _dynamicSlots, plane);

  const _t3 = performance.now();

  // Detailed step timing (accumulate for log in startLoop)
  _perfAccum.integrate += _t1 - _t0;
  _perfAccum.collide += _t2 - _t1;
  _perfAccum.resolve += _t3 - _t2;

  // Invalidate cached world transforms for entities with children
  // (physics moved parent positions, children need recomputed world transforms)
  // and for bodies whose own was cached before their contacts moved them
  for (let i = 0; i < store.count; i++) {
    const meta = store.meta[i];
    if (meta && (meta.children.length > 0 || (meta.worldTransform && d[i * STRIDE + F_INV_MASS] > 0))) {
      store.invalidateWorldTransform(i);
    }
  }

  return _contacts;
}

/** Whether any body has a parent or a mesh, which only the thread that owns the store knows of. */
function needsMeta(store: EntityStore): boolean {
  for (let i = 0; i < store.count; i++) {
    if (!(store.data[i * STRIDE + F_FLAGS] & FLAG_PHYSICS)) continue;
    if (store.meshIndex[i] !== -1 || store.meta[i]?.parent) return true;
  }
  return false;
}

/** Apply an impulse to an entity by slot, at a point of the world to turn it too. Wakes sleeping bodies. */
export function applyImpulse(store: EntityStore, slot: number, ix: number, iy: number, iz?: number, at?: ArrayLike<number>, plane = false): void {
  const b = slot * STRIDE;
  const d = store.data;
  if (!(d[b + F_FLAGS] & FLAG_PHYSICS) || d[b + F_INV_MASS] === 0) return;
  wakeBody(store, slot);
  if (at) {
    strike(store, slot, ix, iy, iz ?? 0, at, plane);
    return;
  }
  d[b + F_VX] += ix;
  d[b + F_VY] += iy;
  if (iz) d[b + F_VZ] += iz;
}

// wakeBody imported from ./collision.ts

// ─── PhysicsNode — JMS integration ──────────────────────────────────────────

export class PhysicsNode extends Node {
  /**
   * Optional env worker constructor. The env packages pass their worker factory:
   * `new PhysicsNode(() => new Worker(...))`. When present, a `shared:true`
   * store's `physicsInit` registers its world as a job on the (lazily created,
   * shared) physics worker and steps off-thread; otherwise it steps main-thread.
   */
  private readonly makeWorker: (() => WorkerLike) | null;

  /** This resolver's worlds, by the store each simulates. An instance field, so
   *  another resolver's world never replaces them; `dispose` stops their loops. */
  private readonly worlds = new Map<EntityStore, PhysicsWorld>();

  constructor(makeWorker: (() => WorkerLike) | null = null) {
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
      },
    },
    physicsStep: {
      type: "boolean",
      output: "null",
      markdownDescription: "Run a single physics step without managing a loop.\nFor use inside a tick loop for server-side authoritative simulation.",
      siblings: {
        dt: {
          type: "number",
          description: "Delta time in seconds (default `1/60`).",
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
          description: "Impulse vector `[x, y, z]`. Omit `z` for 2D worlds.",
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
      markdownDescription: "Casts a ray through the world and returns every entity it hits, nearest first. Works on both client and server.",
      outputDescription: "An array of hits ordered by distance, empty when nothing is hit.",
      examples: [
        "{ \"$physicsRaycast\": true, \"from\": [0, 0], \"dir\": [1, 0], \"mask\": [\"enemy\"] }",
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
          description: "Only hit entities in these collision groups. Omit to hit every entity.",
        },
      },
    },
  };

  static commonSiblings: Record<string, JexsPropertySchema> = { store: STORE_SIBLING };


  physicsInit(_value: unknown, o: Readonly<Record<string, unknown>>, context: Context): unknown {
    // Off-thread when the node has an env worker factory AND the store is shared;
    // else null and the world steps on this thread.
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
      handlers: [],
      constraints: [],
      loopId: null,
      lastTime: 0,
      accumulator: 0,
      context,
      paused: false,
      // Fixed tick rate (ms) when `hz` is given; null = default scheduler.
      tickMs: o.hz != null && Number(o.hz) > 0 ? 1000 / Number(o.hz) : null,
      // Off-thread stepping when the node has an env worker factory and the
      // store is shared; registers this world as a job. Else main-thread.
      offload: makeWorker && store.shared ? offloadWorld(makeWorker, store.name, store, config) : null,
    };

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
    const contacts = physicsStep(world.store, world.config, dt != null ? Number(dt) : 1 / 60, world.constraints);
    // Read now: `contacts` is a shared scratch array that another world's step
    // may refill before async handlers finish.
    const count = contacts.length;
    world.store.deferringRemovals = true;
    const fired = fireCollisionHandlers(world, contacts);
    const finish = (): number => {
      world.store.flushRemovals();
      world.store.onStep?.();
      return count;
    };
    return fired instanceof Promise ? fired.then(finish) : finish();
  }

  physicsRaycast(_value: unknown, { from: fromRaw, dir: dirRaw, mask, store }: Readonly<Record<string, unknown>>, context: Context): unknown {
    const from = toVec(fromRaw, SPACE_DIMS), dir = toVec(dirRaw, SPACE_DIMS);
    return raycastStore(
      EntityNode.getStore(context, store),
      from[0], from[1], from[2] ?? 0,
      dir[0], dir[1], dir[2] ?? 0,
      mask ? new Set(mask as string[]) : null,
    );
  }
}

// ─── CollisionNode ───────────────────────────────────────────────────────────

export class CollisionNode extends Node {
  static schema: JexsNodeSchema = {
    collisionOn: {
      type: "boolean",
      output: "string",
      markdownDescription: "Registers a collision handler that runs `do` steps when entities from two groups collide.\n`collisionA`, `collisionB`, `collisionNx/Ny/Nz` are set in context during the steps.",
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
        id: {
          type: "string",
          description: "Optional handler ID (auto-generated if omitted).",
        },
        do: {
          steps: true,
          required: true,
          description: "Steps to run on collision. An array runs as a sequence; a single expression is run on its own.",
        },
        thread: {
          enum: ["physics", "main"],
          description: "Where `do` runs when physics is threaded. `physics` (default) runs it in the physics worker; use `main` when the steps mutate client/server context, DOM, or network state the owning thread reads.",
        },
      },
    },
    collisionOff: {
      type: "string",
      output: "null",
      markdownDescription: "Removes a collision handler by the `id` that `collisionOn` registered it under. Unknown ids are a no-op.",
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
    const id = o.id != null ? String(o.id) : `h${w.handlers.length}`;
    w.handlers.push({ id, groups, do: o.do, thread: o.thread === "main" ? "main" : "physics" });
    return id;
  }

  collisionOff(id: string, { store }: Readonly<Record<string, unknown>>, context: Context): unknown {
    const w = PhysicsNode.world(context, store);
    if (!w) return null;
    w.handlers = w.handlers.filter(h => h.id !== id);
    return null;
  }
}

// ─── JointNode — constraint management via JMS templates ─────────────────────

/** The separation a distance or spring joint holds; a hinge pins it to zero. */
const REST_LENGTH: JexsPropertySchema = {
  type: "number",
  description: "How far apart it holds the anchors (default: as far as they are when it is added).",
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
          },
        },
        a: {
          type: "string",
          description: "ID of first entity.",
        },
        b: {
          type: "string",
          description: "ID of second entity.",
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
    jointRemove: {
      output: "null",
      markdownDescription: "Remove a constraint by ID. { \"$jointRemove\": \"myJoint\" }",
    },
  };

  static commonSiblings: Record<string, JexsPropertySchema> = { store: STORE_SIBLING };


  jointAdd(id: string, o: Readonly<Record<string, unknown>>, context: Context): unknown {
    const w = PhysicsNode.world(context, o.store);
    if (!w) return null;
    const entityA = String(o.a);
    const entityB = String(o.b);
    const slotA = w.store.slot(entityA);
    const slotB = w.store.slot(entityB);
    if (slotA === -1 || slotB === -1) return null;

    const anchorA = o.anchorA != null ? toVec(o.anchorA, SPACE_DIMS) : undefined;
    const anchorB = o.anchorB != null ? toVec(o.anchorB, SPACE_DIMS) : undefined;
    const { store } = w;
    const axis = o.axis != null ? toVec(o.axis, SPACE_DIMS) : [0, 0, 1], length = Math.hypot(...axis);
    if (length === 0) throw new Error("A hinge needs an `axis` that points somewhere, got [0, 0, 0]");
    const unit = axis.map(v => v / length);
    const constraint: Constraint = {
      id,
      type: o.type as ConstraintType,
      entityA,
      entityB,
      restLength: o.restLength != null ? Number(o.restLength) : Math.hypot(...readGap(store, slotA, slotB, { anchorA, anchorB })),
      stiffness: o.stiffness != null ? Number(o.stiffness) : 0.5,
      damping: o.damping != null ? Number(o.damping) : 0.1,
      anchorA,
      anchorB,
      axisA: turnAxis(store, slotA, unit, true),
      axisB: turnAxis(store, slotB, unit, true),
      collide: o.collide === true,
      minAngle: o.minAngle != null ? Number(o.minAngle) : NaN,
      maxAngle: o.maxAngle != null ? Number(o.maxAngle) : NaN,
    };

    const idx = w.constraints.findIndex(c => c.id === id);
    if (idx !== -1) w.constraints[idx] = constraint;
    else w.constraints.push(constraint);

    return id;
  }

  jointRemove(id: unknown, { store }: Readonly<Record<string, unknown>>, context: Context): unknown {
    const w = PhysicsNode.world(context, store);
    if (!w) return null;
    const gone = w.constraints.find(c => c.id === String(id));
    if (!gone) return null;
    w.constraints = w.constraints.filter(c => c !== gone);
    for (const entity of [gone.entityA, gone.entityB]) {
      const slot = w.store.slot(entity);
      if (slot !== -1) wakeBody(w.store, findBody(w.store, slot));
    }
    return null;
  }
}

// ─── Collision handler dispatch ──────────────────────────────────────────────

function fireCollisionHandlers(world: PhysicsWorld, contacts: Contact[], onlyMain = false): void | Promise<void> {
  // Sync-fast-path: walk all contacts/handlers inline; only return a Promise chain
  // when a handler actually returns one. Sequential ordering is preserved on the
  // async path so `world.context.collisionX` is not clobbered between handlers.
  // `onlyMain`: skip `thread:"physics"` handlers (they already ran on the worker)
  // — used by the off-thread path, where `contacts` are only the marshaled ones.
  let chain: Promise<unknown> | null = null;
  for (const { slotA, slotB, nx, ny, nz } of contacts) {
    const ma = world.store.meta[slotA]!, mb = world.store.meta[slotB]!;
    for (const h of world.handlers) {
      if (Array.isArray(h.do) && h.do.length === 0) continue;
      if (onlyMain && h.thread !== "main") continue;
      const [g1, g2] = h.groups;
      let ca: string, cb: string, cnx: number, cny: number, cnz: number;
      if (ma.group === g1 && mb.group === g2) {
        ca = ma.id; cb = mb.id; cnx = nx; cny = ny; cnz = nz;
      } else if (ma.group === g2 && mb.group === g1) {
        ca = mb.id; cb = ma.id; cnx = -nx; cny = -ny; cnz = -nz;
      } else continue;

      const run = (): unknown => {
        world.context.collisionA = ca;
        world.context.collisionB = cb;
        world.context.collisionNx = cnx;
        world.context.collisionNy = cny;
        world.context.collisionNz = cnz;
        return runSteps(h.do, world.context);
      };

      if (chain) {
        chain = chain.then(run);
      } else {
        const r = run();
        if (r instanceof Promise) chain = r;
      }
    }
  }
  return chain ? chain.then(() => undefined) : undefined;
}

// ─── Simulation loop ─────────────────────────────────────────────────────────

// ─── Performance tracing ──────────────────────────────────────────────────────

let _perfFrameCount = 0;
let _perfAccum = { integrate: 0, collide: 0, resolve: 0, handlers: 0, onStep: 0, total: 0 };
let _perfLastLog = 0;

/** Snapshot where every entity is and how it is turned, for interpolation. */
function snapshotPlaces(store: EntityStore): void {
  const d = store.data, p = store.prevPositions, r = store.prevRotations;
  for (let i = 0; i < store.count; i++) {
    const b = i * STRIDE, pb = i * 3;
    p[pb]     = d[b + F_TX];
    p[pb + 1] = d[b + F_TY];
    p[pb + 2] = d[b + F_TZ];
    for (let k = 0; k < 4; k++) r[i * 4 + k] = d[b + F_QX + k];
  }
}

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
    if (world.paused) { world.lastTime = 0; world.accumulator = 0; return; }

    const frameDt = world.lastTime
      ? Math.min((time - world.lastTime) / 1000, MAX_ACCUMULATOR)
      : FIXED_DT;
    world.lastTime = time;
    world.accumulator += frameDt;

    const t0 = performance.now();
    let contacts: Contact[] = [];
    let steps = 0;

    // Off-thread path: batch all accumulated steps to the host's worker, then run
    // only the `thread:"main"` handlers on the marshaled contacts (the worker
    // already ran `thread:"physics"` ones). Constraints, parents and meshes aren't
    // marshaled, so fall back to the main-thread loop while any exist.
    if (world.offload && world.constraints.length === 0 && !needsMeta(world.store)) {
      const want = Math.floor(world.accumulator / FIXED_DT);
      if (want > 0) {
        const off = world.offload;
        snapshotPlaces(world.store); // pre-batch snapshot for render interpolation
        world.store.deferringRemovals = true;
        Atomics.store(off.countView, 0, world.store.count); // sync live entity count
        const { committed } = off.worker.step(want);
        // committed>0 launched a fresh batch; the contacts buffer now holds the
        // PREVIOUS batch's results (pipelined one behind) — read the main-thread ones.
        if (committed > 0) contacts = readContacts(off.contactsView);
        steps = committed;
        const fired = fireCollisionHandlers(world, contacts, true);
        if (fired) await fired;
        world.accumulator -= steps * FIXED_DT; // only the steps actually committed
        world.store.flushRemovals();
      }
    } else {
      // Fixed timestep: run as many FIXED_DT steps as accumulated time allows.
      // Skip the microtask hop when collision handlers ran sync — await on undefined
      // still queues a microtask, which adds up across many fixed steps per frame.
      while (world.accumulator >= FIXED_DT) {
        snapshotPlaces(world.store);
        contacts = physicsStep(world.store, world.config, FIXED_DT, world.constraints);
        world.store.deferringRemovals = true;
        const fired = fireCollisionHandlers(world, contacts);
        if (fired) await fired;
        world.accumulator -= FIXED_DT;
        steps++;
      }
      world.store.flushRemovals();
    }

    // Interpolation alpha: how far into the next fixed step we are
    world.store.interpolationAlpha = world.accumulator / FIXED_DT;

    const t1 = performance.now();
    world.store.onStep?.();
    const t2 = performance.now();

    _perfAccum.total += t1 - t0;
    _perfAccum.onStep += t2 - t1;
    _perfFrameCount++;

    if (_physicsDebug && time - _perfLastLog > 2000) {
      const n = _perfFrameCount || 1;
      console.log(
        `[Physics] ${_perfFrameCount} frames/2s | total: ${(_perfAccum.total/n).toFixed(2)}ms | ` +
        `integrate: ${(_perfAccum.integrate/n).toFixed(3)}ms | ` +
        `collide: ${(_perfAccum.collide/n).toFixed(3)}ms | resolve: ${(_perfAccum.resolve/n).toFixed(3)}ms | ` +
        `onStep: ${(_perfAccum.onStep/n).toFixed(2)}ms | ` +
        `entities: ${world.store.count} | contacts: ${contacts.length} | steps/frame: ${steps}`
      );
      _perfAccum = { integrate: 0, collide: 0, resolve: 0, handlers: 0, onStep: 0, total: 0 };
      _perfFrameCount = 0;
      _perfLastLog = time;
    }
  };
  world.loopId = scheduleFrame(tick, world.tickMs);
}


// Collision detection, resolution, and wakeBody imported from ./collision.ts
// Constraint solving imported from ./constraints.ts
// SpatialGrid imported from ./SpatialGrid.ts
