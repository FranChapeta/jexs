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
  F_SZ,
  F_VX, F_VY, F_VZ, F_AX, F_AY, F_AZ,
  F_INV_MASS, F_RESTITUTION, F_DAMPING,
  F_MOVE_X, F_MOVE_Y, F_FLAGS,
  FLAG_PHYSICS, FLAG_SLEEPING, FLAG_CCD,
  SHAPE_MESH,
  type EntityMeta,
} from "../EntityStore.js";
import { raycastStore } from "../Raycast.js";
import { SPACE_DIMS, toVec } from "@jexs/core";
import { EntityNode, STORE_SIBLING } from "./EntityNode.js";
import { offloadWorld, readContacts, type WorldOffload } from "../sharedPhysics.js";
import type { WorkerLike } from "@jexs/core";
import { detectCollision, resolveCollision, wakeBody, isRotated, enclosingBox, readBoxAxes, usesMeshCollision, maskAllows } from "../collision.js";
import { solveConstraints, type Constraint, type ConstraintType } from "../constraints.js";
import { SpatialGrid } from "../SpatialGrid.js";
import type { JexsNodeSchema, JexsPropertySchema } from "@jexs/core";

// Re-export types and functions that the barrel (index.ts) needs from submodules
export { wakeBody } from "../collision.js";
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

// ─── Sleep thresholds ────────────────────────────────────────────────────────
/** Motion below this is considered "at rest". ~0.5 px/s squared velocity. */
const SLEEP_MOTION_THRESHOLD = 0.25;
/** Frames of low motion required before putting a body to sleep. */
const SLEEP_FRAMES_REQUIRED = 90; // ~1.5s at 60Hz
/** Low-pass filter bias for motion smoothing (0..1). Higher = more responsive. */
const MOTION_BIAS = 0.2;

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

const _pairSet = new Set<number>();
let _grid: SpatialGrid | null = null;
const DEFAULT_CELL_SIZE = 128;

// ─── CCD — Continuous Collision Detection ────────────────────────────────────

/** Where each physics body was when the step began, `[x, y, z]` per slot. */
let _stepStart = new Float64Array(0);

/** Contacts with triggers that a CCD body went through during the step. */
const _crossed: Contact[] = [];

const _boxA = new Float64Array(6);
const _moveA = new Float64Array(3), _moveB = new Float64Array(3);
// What firstImpact works with: the axes of the two boxes, and one box seen from the other
const _axesA = new Float32Array(9), _axesB = new Float32Array(9);
const _from = new Float64Array(3), _move = new Float64Array(3);

/** Read how far a body moved this step into `out`. */
function readStepMove(store: EntityStore, slot: number, out: Float64Array): void {
  const b = slot * STRIDE + F_TX, s = slot * 3;
  for (let k = 0; k < 3; k++) out[k] = store.data[b + k] - _stepStart[s + k];
}

/** Put a body where it was a fraction `t` of the way through its `move` this step. */
function placeInStep(store: EntityStore, slot: number, move: Float64Array, t: number): void {
  if (store.data[slot * STRIDE + F_INV_MASS] === 0) return;
  const b = slot * STRIDE + F_TX, s = slot * 3;
  for (let k = 0; k < 3; k++) store.data[b + k] = _stepStart[s + k] + move[k] * t;
  store.invalidateWorldTransform(slot);
}

/**
 * The first place in the step where `slot`, whose smallest dimension is `size`,
 * runs into `other`: how far through the step, and their contact there. Null when
 * it doesn't, or only at the end of the step, where the collision test sees it.
 * `_boxA` holds the box of `slot` when the step ended, `_moveA` how far it moved.
 *
 * The boxes only narrow down where to look, so what a body runs into is its
 * neighbor's real shape. A solid it slides along is passed over: a surface it
 * moves toward by less than CCD_MOTION_THRESHOLD of its size can't be tunneled
 * through, and stopping there would pin it to the floor it moves on.
 */
function firstImpact(store: EntityStore, slot: number, other: number, size: number): { t: number; contact: Contact } | null {
  const box = store.getBox(other);
  readStepMove(store, other, _moveB);
  // Two flat entities collide in 2D whatever their z, as zOverlap has it
  const dims = _boxA[5] === 0 && box[5] === 0 ? 2 : 3;

  // Where `other` is from `slot` as the step begins, and how much nearer it gets
  const round = (_boxA[3] + _boxA[4] + _boxA[5] + box[3] + box[4] + box[5]) / 2 + 0.01;
  let dist2 = 0;
  for (let k = 0; k < dims; k++) {
    _move[k] = _moveA[k] - _moveB[k];
    _from[k] = box[k] + (box[k + 3] || 0.01) / 2 - _boxA[k] - (_boxA[k + 3] || 0.01) / 2 + _move[k];
    dist2 += _move[k] * _move[k];
    // Most pairs are nowhere near each other, however they are turned
    if (Math.min(_from[k], _from[k] - _move[k]) > round || Math.max(_from[k], _from[k] - _move[k]) < -round) return null;
  }
  if (dist2 === 0) return null;

  // The fractions of the step between which their boxes overlap, along the axes of both
  readBoxAxes(store, slot, other, _axesA);
  readBoxAxes(store, other, slot, _axesB);
  let tIn = 0, tOut = Infinity;
  for (const axes of [_axesA, _axesB]) {
    for (let i = 0; i < 9; i += 3) {
      let from = 0, move = 0, reach = 0;
      for (let k = 0; k < dims; k++) {
        from += _from[k] * axes[i + k];
        move += _move[k] * axes[i + k];
      }
      for (let j = 0; j < 9; j += 3) {
        let alongA = 0, alongB = 0;
        for (let k = 0; k < dims; k++) {
          alongA += _axesA[j + k] * axes[i + k];
          alongB += _axesB[j + k] * axes[i + k];
        }
        reach += (Math.abs(alongA) * (_boxA[j / 3 + 3] || 0.01) + Math.abs(alongB) * (box[j / 3 + 3] || 0.01)) / 2;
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
    if (!(flags & FLAG_CCD) || (flags & FLAG_SLEEPING) || d[b + F_INV_MASS] === 0) continue;

    // Skip if displacement is small relative to entity size
    _boxA.set(store.getBox(slot));
    const size = Math.min(_boxA[3], _boxA[4], _boxA[5] || Infinity);
    readStepMove(store, slot, _moveA);
    if (Math.hypot(_moveA[0], _moveA[1], _moveA[2]) < CCD_MOTION_THRESHOLD * size) continue;

    let stopAt = 1, stopBy = -1;
    const triggers: { t: number; contact: Contact }[] = [];
    for (const slots of [dynamicSlots, staticSlots]) {
      for (let j = 0; j < slots.length; j++) {
        const other = slots[j];
        if (other === slot || !maskAllows(store, slot, other)) continue;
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
    const m = store.meta[bodySlot];
    if (m && m.worldTransform) m.worldTransform = null;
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
  const m = store.meta[bodySlot];
  if (m && m.worldTransform) m.worldTransform = null;
  return null;
}

export function physicsStep(store: EntityStore, config: PhysicsConfig, dt: number, constraints?: Constraint[]): Contact[] {
  const d = store.data;
  const gx = config.gravity[0], gy = config.gravity[1], gz = config.gravity[2] ?? 0;

  _dynamicSlots.length = 0;
  _staticSlots.length = 0;

  const _t0 = performance.now();

  if (_stepStart.length < store.count * 3) _stepStart = new Float64Array(store.count * 6);

  // 1. Integrate + collect physics slots in a single pass
  for (let i = 0; i < store.count; i++) {
    const b = i * STRIDE;
    const flags = d[b + F_FLAGS];
    if (!(flags & FLAG_PHYSICS)) continue;
    _stepStart[i * 3] = d[b + F_TX];
    _stepStart[i * 3 + 1] = d[b + F_TY];
    _stepStart[i * 3 + 2] = d[b + F_TZ];
    const invMass = d[b + F_INV_MASS];
    if (invMass === 0) { _staticSlots.push(i); continue; }

    // Skip sleeping bodies (still add to dynamic list for wake-on-collision)
    if (flags & FLAG_SLEEPING) {
      _dynamicSlots.push(i);
      continue;
    }

    _dynamicSlots.push(i);

    let vx = d[b + F_VX] + (gx + d[b + F_AX]) * dt;
    let vy = d[b + F_VY] + (gy + d[b + F_AY]) * dt;
    let vz = d[b + F_VZ] + (gz + d[b + F_AZ]) * dt;
    const damp = d[b + F_DAMPING] >= 0 ? d[b + F_DAMPING] : config.damping;
    const dampFactor = Math.pow(1 - damp, dt * REFERENCE_FPS);
    vx *= dampFactor;
    vy *= dampFactor;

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

    // Update motion for sleep detection (low-pass filtered velocity magnitude)
    const speed2 = vx * vx + vy * vy + vz * vz;
    store.motion[i] = MOTION_BIAS * speed2 + (1 - MOTION_BIAS) * store.motion[i];
    if (store.motion[i] < SLEEP_MOTION_THRESHOLD) {
      if (store.sleepFrames[i] < SLEEP_FRAMES_REQUIRED) store.sleepFrames[i]++;
      if (store.sleepFrames[i] >= SLEEP_FRAMES_REQUIRED) {
        // Put to sleep: zero velocity, set flag
        d[b + F_VX] = 0; d[b + F_VY] = 0; d[b + F_VZ] = 0;
        d[b + F_FLAGS] = flags | FLAG_SLEEPING;
      }
    } else {
      store.sleepFrames[i] = 0;
    }
  }

  const _t1 = performance.now();

  // 2. CCD pass: put fast-moving CCD entities back at what they ran into
  ccdPass(store, _dynamicSlots, _staticSlots);

  // 3. Collision detection — skip static-vs-static entirely
  _contacts.length = 0;
  let _maskSkips = 0, _zSkips = 0, _narrowTests = 0;

  // Build spatial grid for broadphase (dynamic + static entities)
  const totalPhysics = _dynamicSlots.length + _staticSlots.length;
  const useGrid = totalPhysics > GRID_ACTIVATION_THRESHOLD;
  if (useGrid) {
    if (!_grid) _grid = new SpatialGrid(DEFAULT_CELL_SIZE);
    _grid.clear();
    for (const slots of [_dynamicSlots, _staticSlots]) {
      for (let i = 0; i < slots.length; i++) {
        const box = enclosingBox(store, slots[i]);
        _grid.insert(slots[i], box[0], box[1], box[3], box[4]);
      }
    }
  }

  // Deduplicate pairs when using grid (a pair can be found from either side)
  const _pairsSeen = useGrid ? _pairSet : null;
  if (_pairsSeen) _pairsSeen.clear();

  // 3a. Dynamic vs dynamic
  if (useGrid) {
    for (let i = 0; i < _dynamicSlots.length; i++) {
      const sa = _dynamicSlots[i], box = enclosingBox(store, sa);
      const neighbors = _grid!.query(box[0], box[1], box[3], box[4], sa);
      for (let j = 0; j < neighbors.length; j++) {
        const sb = neighbors[j];
        if (d[sb * STRIDE + F_INV_MASS] === 0) continue; // skip statics in this pass
        // Deduplicate: only process pair once (lower slot first)
        const pairKey = sa < sb ? sa * 0x100000 + sb : sb * 0x100000 + sa;
        if (_pairsSeen!.has(pairKey)) continue;
        _pairsSeen!.add(pairKey);
        if (!maskAllows(store, sa, sb)) { _maskSkips++; continue; }
        _narrowTests++;
        const c = detectCollision(store, sa, sb, dt);
        if (c) _contacts.push(c);
      }
    }
  } else {
    for (let i = 0; i < _dynamicSlots.length; i++) {
      for (let j = i + 1; j < _dynamicSlots.length; j++) {
        const sa = _dynamicSlots[i], sb = _dynamicSlots[j];
        if (!maskAllows(store, sa, sb)) { _maskSkips++; continue; }
        _narrowTests++;
        const c = detectCollision(store, sa, sb, dt);
        if (c) _contacts.push(c);
      }
    }
  }

  // 3b. Dynamic vs static — early AABB broadphase on Z to skip irrelevant pairs
  if (useGrid) {
    for (let i = 0; i < _dynamicSlots.length; i++) {
      const sa = _dynamicSlots[i], box = enclosingBox(store, sa);
      const az = box[2], ad = box[5] || 0.01;
      const aTop = az + ad, aFlat = box[5] === 0;
      const neighbors = _grid!.query(box[0], box[1], box[3], box[4], sa);
      for (let j = 0; j < neighbors.length; j++) {
        const sb = neighbors[j];
        if (d[sb * STRIDE + F_INV_MASS] !== 0) continue; // skip dynamics in this pass
        if (store.shapeType[sb] === SHAPE_MESH) continue; // 3c tests every static mesh
        if (!maskAllows(store, sa, sb)) { _maskSkips++; continue; }
        const bb = sb * STRIDE;
        if (!isRotated(d, bb) && !(aFlat && d[bb + F_SZ] === 0)) {
          const bz = d[bb + F_TZ], bd = d[bb + F_SZ] || 0.01;
          if (az > bz + bd || bz > aTop) { _zSkips++; continue; }
        }
        _narrowTests++;
        const c = detectCollision(store, sa, sb, dt);
        if (c) _contacts.push(c);
      }
    }
  } else {
    for (let i = 0; i < _dynamicSlots.length; i++) {
      const sa = _dynamicSlots[i], box = enclosingBox(store, sa);
      const ma = store.meta[sa]!;
      const az = box[2], ad = box[5] || 0.01;
      const aTop = az + ad, aFlat = box[5] === 0;

      for (let j = 0; j < _staticSlots.length; j++) {
        const sb = _staticSlots[j];
        if (!maskAllows(store, sa, sb)) { _maskSkips++; continue; }

        // Quick Z-overlap pre-check before full collision test
        // Skip broadphase for rotated statics — their Z extent differs from raw d
        // Two flat entities collide in 2D whatever their z, as zOverlap has it
        const bb = sb * STRIDE;
        const meshB = store.shapeType[sb] === SHAPE_MESH;
        if (!meshB && !isRotated(d, bb) && !(aFlat && d[bb + F_SZ] === 0)) {
          const bz = d[bb + F_TZ], bd = d[bb + F_SZ] || 0.01;
          if (az > bz + bd || bz > aTop) { _zSkips++; continue; }
        }

        _narrowTests++;
        const c = meshB ? meshNarrowphase(store, sa, sb, ma, dt) : detectCollision(store, sa, sb, dt);
        if (c) _contacts.push(c);
      }
    }
  }

  // 3c. Dynamic vs every static mesh, past the grid: a fast body can end the step
  // beyond the cells of a mesh it went through
  if (useGrid) {
    for (let i = 0; i < _dynamicSlots.length; i++) {
      const sa = _dynamicSlots[i];
      const ma = store.meta[sa]!;
      for (let j = 0; j < _staticSlots.length; j++) {
        const sb = _staticSlots[j];
        if (store.shapeType[sb] !== SHAPE_MESH) continue;
        if (!maskAllows(store, sa, sb)) { _maskSkips++; continue; }
        _narrowTests++;
        const c = meshNarrowphase(store, sa, sb, ma, dt);
        if (c) _contacts.push(c);
      }
    }
  }

  // 3d. Triggers a CCD body went through and is no longer in
  for (const c of _crossed) {
    const found = _contacts.some(({ slotA, slotB }) =>
      (slotA === c.slotA && slotB === c.slotB) || (slotA === c.slotB && slotB === c.slotA));
    if (!found) _contacts.push(c);
  }

  const _t2 = performance.now();

  // 4. Resolve — skip triggers, apply impulses for solid contacts
  for (let i = 0; i < _contacts.length; i++) {
    if (!_contacts[i].trigger) resolveCollision(store, _contacts[i], config);
  }

  // 4b. Solve constraints (distance, spring, hinge)
  if (constraints && constraints.length > 0) {
    solveConstraints(store, constraints, dt);
  }

  const _t3 = performance.now();

  // Detailed step timing (accumulate for log in startLoop)
  _perfAccum.integrate += _t1 - _t0;
  _perfAccum.collide += _t2 - _t1;
  _perfAccum.resolve += _t3 - _t2;

  // 5. Bounds
  if (config.bounds) {
    const bx = 0, by = 0;
    let bw: number, bh: number;
    let bz = 0, bd = 0;
    if (config.bounds === "canvas") {
      bw = store.width; bh = store.height;
    } else {
      bw = config.bounds.w; bh = config.bounds.h;
      bz = config.bounds.z ?? 0; bd = config.bounds.d ?? 0;
    }
    for (let i = 0; i < _dynamicSlots.length; i++) {
      const slot = _dynamicSlots[i];
      const b = slot * STRIDE;
      const [x, y, z, w, h, ed] = store.getBox(slot);
      // From the box's corner back to the position it moves with.
      const ox = d[b + F_TX] - x, oy = d[b + F_TY] - y, oz = d[b + F_TZ] - z;
      const rest = d[b + F_RESTITUTION];
      if (x < bx)           { d[b + F_TX] = bx + ox;           d[b + F_VX] =  Math.abs(d[b + F_VX]) * rest; }
      if (y < by)           { d[b + F_TY] = by + oy;           d[b + F_VY] =  Math.abs(d[b + F_VY]) * rest; }
      if (x + w > bx + bw) { d[b + F_TX] = bx + bw - w + ox;  d[b + F_VX] = -Math.abs(d[b + F_VX]) * rest; }
      if (y + h > by + bh) { d[b + F_TY] = by + bh - h + oy;  d[b + F_VY] = -Math.abs(d[b + F_VY]) * rest; }
      if (bd > 0) {
        if (z < bz)            { d[b + F_TZ] = bz + oz;            d[b + F_VZ] =  Math.abs(d[b + F_VZ]) * rest; }
        if (z + ed > bz + bd)  { d[b + F_TZ] = bz + bd - ed + oz;  d[b + F_VZ] = -Math.abs(d[b + F_VZ]) * rest; }
      }
    }
  }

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

/** Apply an impulse to an entity by slot. Wakes sleeping bodies. */
export function applyImpulse(store: EntityStore, slot: number, ix: number, iy: number, iz?: number): void {
  const b = slot * STRIDE;
  const d = store.data;
  if (!(d[b + F_FLAGS] & FLAG_PHYSICS) || d[b + F_INV_MASS] === 0) return;
  wakeBody(store, slot);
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
          description: "Gravity vector `[gx, gy]` or `[gx, gy, gz]` (default `[0, 980]`).",
        },
        damping: {
          type: "number",
          description: "Linear velocity damping factor 0–1 (default `0.01`).",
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
      markdownDescription: "Applies an impulse to one entity by id, changing its velocity immediately. A no-op when the entity is not in the world.",
      examples: [
        "{ \"$physicsApply\": \"player\", \"impulse\": [0, -400, 0] }",
      ],
      siblings: {
        impulse: {
          $ref: "#/$defs/_point",
          description: "Impulse vector `[x, y, z]`. Omit `z` for 2D worlds.",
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
      damping: o.damping != null ? Number(o.damping) : 0.01,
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

  physicsApply(id: string, { impulse, store: name }: Readonly<Record<string, unknown>>, context: Context): unknown {
    const store = EntityNode.getStore(context, name);
    const slot = store.slot(id);
    if (slot === -1) return null;
    if (impulse) {
      const imp = impulse as number[];
      applyImpulse(store, slot, imp[0], imp[1], imp[2]);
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
      markdownDescription: "Registers a collision handler that runs `do` steps when entities from two groups collide.\r\n`collisionA`, `collisionB`, `collisionNx/Ny/Nz` are set in context during the steps.",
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
  description: "Rest length (default: current distance between entities).",
};

export class JointNode extends Node {
  static schema: JexsNodeSchema = {
    jointAdd: {
      type: "string",
      output: "string",
      markdownDescription: "Create a constraint between two entities.",
      examples: [
        "{ \"$jointAdd\": \"rope\", \"type\": \"spring\", \"a\": \"anchor\", \"b\": \"ball\", \"restLength\": 100 }",
      ],
      siblings: {
        type: {
          type: "string",
          enum: [
            "distance",
            "spring",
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
            hinge: {
              description: "Pins the two anchors together, optionally limiting the relative angle.",
              siblings: {
                minAngle: {
                  type: "number",
                  description: "Lower limit of B's angle relative to A, in degrees. Enforced only when `maxAngle` is set too.",
                },
                maxAngle: {
                  type: "number",
                  description: "Upper limit of B's angle relative to A, in degrees. Enforced only when `minAngle` is set too.",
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
        anchorA: {
          $ref: "#/$defs/_point",
          description: "Attachment point on A as an `[x, y]` offset from its position (default `[0, 0]`). Joints are 2D, so a `z` is ignored.",
        },
        anchorB: {
          $ref: "#/$defs/_point",
          description: "Attachment point on B as an `[x, y]` offset from its position (default `[0, 0]`). Joints are 2D, so a `z` is ignored.",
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

    let restLength: number;
    if (o.restLength != null) {
      restLength = Number(o.restLength);
    } else {
      const d = w.store.data;
      const ba = slotA * STRIDE, bb = slotB * STRIDE;
      const dx = d[bb + F_TX] - d[ba + F_TX];
      const dy = d[bb + F_TY] - d[ba + F_TY];
      restLength = Math.sqrt(dx * dx + dy * dy);
    }

    const constraint: Constraint = {
      id,
      type: o.type as ConstraintType,
      entityA,
      entityB,
      restLength,
      stiffness: o.stiffness != null ? Number(o.stiffness) : 0.5,
      damping: o.damping != null ? Number(o.damping) : 0.1,
      anchorA: (o.anchorA ?? [0, 0]) as [number, number],
      anchorB: (o.anchorB ?? [0, 0]) as [number, number],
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
    w.constraints = w.constraints.filter(c => c.id !== String(id));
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

/** Snapshot current positions into prevPositions for interpolation. */
function snapshotPositions(store: EntityStore): void {
  const d = store.data, p = store.prevPositions;
  for (let i = 0; i < store.count; i++) {
    const b = i * STRIDE, pb = i * 3;
    p[pb]     = d[b + F_TX];
    p[pb + 1] = d[b + F_TY];
    p[pb + 2] = d[b + F_TZ];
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
    // already ran `thread:"physics"` ones). Constraints aren't marshaled, so fall
    // back to the main-thread loop while any exist.
    if (world.offload && world.constraints.length === 0) {
      const want = Math.floor(world.accumulator / FIXED_DT);
      if (want > 0) {
        const off = world.offload;
        snapshotPositions(world.store); // pre-batch snapshot for render interpolation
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
        snapshotPositions(world.store);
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
