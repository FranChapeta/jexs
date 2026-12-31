/**
 * How a body with a `stepHeight` goes over the ground: up what is no higher than that, down
 * it without leaving the ground, and along with whatever it stands on.
 *
 * What is below its `stepHeight` isn't in its way, so it collides without its lowest part, and
 * is held up by what is found under it instead. That is a contact like any other to the
 * solver, by which it weighs on what carries it.
 *
 * One whose model says how it collides walks on the lowest of its upright shapes, its foot here.
 */
import {
  EntityStore, STRIDE, F_FLAGS, FLAG_SLEEPING, FLAG_TRIGGER, MOTION, M_STEP, M_SLOPE, M_STAND, M_CARRY, M_WX, SHAPE_NONE,
} from "./EntityStore.js";
import type { Contact } from "./nodes/Physics.js";
import { findBody, isMovable, pushPlace, readVelocity, toWorld } from "./family.js";
import { eachShape, findCenter } from "./bodies.js";
import { rayBody, type BodyHit } from "./Raycast.js";
import { makeSolid, readSolid, type Solid } from "./shapes.js";

/** How much of what is left to the height of a step is gone in a second, as a power of e: most of it in a tenth of one. */
const CLIMB = 25;
/** How many steps of its fall a walker may go up with and still not be leaving the ground. */
const LEAVE_STEPS = 3;
/** How far from its middle a walker looks for a hold, of its half width, when there is none under that, and in how many places. */
const RIM = 0.7, RIM_RAYS = 8;
/** The most of its height a walker may step up. */
const MOST_STEP = 0.75;

const _up = new Float64Array(3);
/** Whether there is an up. */
let _hasUp = false;

/** Start a step: up is against gravity. Without any there is nothing to stand on. */
export function openWalkers([x, y, z = 0]: readonly number[]): void {
  const size = Math.sqrt(x * x + y * y + z * z);
  _hasUp = size > 0;
  if (!_hasUp) return;
  _up[0] = -x / size; _up[1] = -y / size; _up[2] = -z / size;
}

/** Which of a solid's axes runs up and down, or -1 when it isn't upright, or has no sides. */
function uprightAxis({ kind, axes, flat }: Solid): number {
  if (kind === "sphere" || kind === "cone" || kind === "ramp" || kind === "face") return -1;
  for (let k = 0; k < (flat ? 2 : 3); k++) {
    if (Math.abs(axes[k * 3] * _up[0] + axes[k * 3 + 1] * _up[1] + axes[k * 3 + 2] * _up[2]) > 0.999) return k;
  }
  return -1;
}

/** The body that walks on each foot, for those with a model, and the foot of each, as they were in the last step of a world. */
interface Feet { bodyOf: Map<number, number>; footOf: Map<number, number> }
const _feet = new WeakMap<EntityStore, Feet>();

/** Find what those walk on that have a model which says how they collide, as they stand now: one of `shapes`, which are what a step goes by. */
export function findFeet(store: EntityStore, shapes: readonly number[]): void {
  let feet = _feet.get(store);
  if (!feet) _feet.set(store, feet = { bodyOf: new Map(), footOf: new Map() });
  const { bodyOf, footOf } = feet;
  bodyOf.clear();
  footOf.clear();
  if (!_hasUp) return;
  const lowest = new Map<number, number>();
  for (const slot of shapes) {
    if (store.shapeType[slot] === SHAPE_NONE || !isGround(store, slot)) continue;
    const body = findBody(store, slot);
    if (!(store.motion[body * MOTION + M_STEP] > 0) || !store.isModelled(body) || !isMovable(store, body)) continue;
    const s = readSolid(store, slot, _solid), axis = uprightAxis(s);
    if (axis === -1) continue;
    const low = alongUp(s.center) - s.half[axis];
    if (low >= (lowest.get(body) ?? Infinity)) continue;
    lowest.set(body, low);
    footOf.set(body, slot);
  }
  for (const [body, foot] of footOf) bodyOf.set(foot, body);
}

/** What a body with a model walks on, going by the last step, or -1. */
export function findFoot(store: EntityStore, body: number): number {
  const foot = _feet.get(store)?.footOf.get(body) ?? -1;
  // Slots may have gone to others since
  return foot !== -1 && foot < store.count && store.shapeType[foot] !== SHAPE_NONE && findBody(store, foot) === body ? foot : -1;
}

/** The body that walks on a shape, or -1. */
function findWalker(store: EntityStore, slot: number): number {
  if (!_hasUp) return -1;
  if (store.isModelled(slot)) return _feet.get(store)?.bodyOf.get(slot) ?? -1;
  return store.motion[slot * MOTION + M_STEP] > 0 ? slot : -1;
}

/** How high a body steps on a shape, as large as that is and turned as it is, or 0. */
function readStep(store: EntityStore, body: number, s: Solid, axis: number): number {
  const step = store.motion[body * MOTION + M_STEP];
  return axis === -1 || !(step > 0) ? 0 : Math.min(step, 2 * s.half[axis] * MOST_STEP);
}

/** Whether a shape is one that a body walks on. */
export const isWalker = (store: EntityStore, slot: number): boolean => findWalker(store, slot) !== -1;

/** Take from the solid of a walker what is below its step, which nothing is in the way of. */
export function liftWalker(store: EntityStore, slot: number, s: Solid): Solid {
  const axis = uprightAxis(s), step = readStep(store, findWalker(store, slot), s, axis);
  if (step === 0) return s;
  s.half[axis] -= step / 2;
  for (let k = 0; k < 3; k++) s.center[k] += _up[k] * step / 2;
  return s;
}

/** Have the box around a walker, from `at` on, reach as far down as it may step in a step of the world. */
export function reachDown(store: EntityStore, slot: number, low: Float64Array, at: number): void {
  const step = store.motion[findWalker(store, slot) * MOTION + M_STEP];
  for (let k = 0; k < 3; k++) {
    if (_up[k] > 0) low[at + k] -= _up[k] * step;
    else low[at + k + 3] -= _up[k] * step;
  }
}

const _solid = makeSolid(), _v = new Float64Array(3), _of = new Float64Array(3), _spin = new Float64Array(3);
const _from = new Float64Array(3), _side = new Float64Array(3), _front = new Float64Array(3);
const _hit: BodyHit = { t: 0, nx: 0, ny: 0, nz: 0 };

const alongUp = (v: ArrayLike<number>): number => v[0] * _up[0] + v[1] * _up[1] + v[2] * _up[2];

/** Read into `out` how fast a body goes at a point of the world. */
function readSpeedAt(store: EntityStore, slot: number, point: ArrayLike<number>, out: Float64Array): void {
  readVelocity(store, slot, out);
  const body = findBody(store, slot);
  if (!isMovable(store, body)) return;
  for (let k = 0; k < 3; k++) _spin[k] = store.motion[body * MOTION + M_WX + k];
  if (_spin[0] === 0 && _spin[1] === 0 && _spin[2] === 0) return;
  const c = findCenter(store, body), x = point[0] - c[0], y = point[1] - c[1], z = point[2] - c[2];
  toWorldAxes(store, body, _spin);
  out[0] += _spin[1] * z - _spin[2] * y; out[1] += _spin[2] * x - _spin[0] * z; out[2] += _spin[0] * y - _spin[1] * x;
}

/** Turn a spin, which is in the axes of a body's parent, into the world's. */
function toWorldAxes(store: EntityStore, slot: number, v: Float64Array): void {
  if (store.parents[slot] === -1) return;
  const size = Math.hypot(...v);
  toWorld(store, slot, v);
  const now = Math.hypot(...v) || 1;
  for (let k = 0; k < 3; k++) v[k] *= size / now;
}

/** What a walker may stand on: what, how far below where it was looked from, which way it faces, and where. */
interface Ground { slot: number; t: number; normal: [number, number, number]; steep: boolean; point: [number, number, number] }

/** The nearest of `near` straight below `_from`, no farther than `far`. */
function findBelow(store: EntityStore, near: number[], far: number, limit: number, flat: boolean): Ground | null {
  let found: Ground | null = null;
  const [x, y] = _from;
  for (const slot of near) {
    if (!rayBody(store, slot, x, y, flat ? NaN : _from[2], -_up[0], -_up[1], -_up[2], found ? found.t : far, _hit)) continue;
    const { t, nx, ny, nz } = _hit, facing = nx * _up[0] + ny * _up[1] + nz * _up[2];
    // The inside of something is no ground
    if (facing <= 0) continue;
    found = { slot, t, normal: [nx, ny, nz], steep: facing < limit, point: [x - _up[0] * t, y - _up[1] * t, _from[2] - _up[2] * t] };
  }
  return found;
}

/** What is under a walker: below its middle, or if there is nothing to stand on there, the highest such around it. */
function findGround(store: EntityStore, s: Solid, axis: number, near: number[], from: number, far: number, limit: number): Ground | null {
  const look = (side: number, front: number): Ground | null => {
    for (let k = 0; k < 3; k++) _from[k] = s.center[k] + _up[k] * from + _side[k] * side + _front[k] * front;
    return findBelow(store, near, far, limit, s.flat);
  };
  const u = (axis + 1) % 3, w = (axis + 2) % 3;
  for (let k = 0; k < 3; k++) { _side[k] = s.axes[u * 3 + k] * s.half[u] * RIM; _front[k] = s.flat && w === 2 ? 0 : s.axes[w * 3 + k] * s.half[w] * RIM; }
  if (s.flat && u === 2) _side.fill(0);
  const middle = look(0, 0);
  if (middle && !middle.steep) return middle;
  let best: Ground | null = null;
  for (let i = 0; i < RIM_RAYS; i++) {
    const a = 2 * Math.PI * i / RIM_RAYS, found = look(Math.cos(a), Math.sin(a));
    if (found && !found.steep && (!best || found.t < best.t)) best = found;
  }
  return best ?? middle;
}

/**
 * Have the walkers that are awake stand on what is under them, once a step has moved them on.
 * `near` has what each may be over, by what it walks on. The contacts that hold them up are added to
 * `contacts`, and `moved` is called for each shape that was put elsewhere.
 */
export function standWalkers(store: EntityStore, near: Map<number, number[]>, gravity: number, dt: number, contacts: Contact[], moved: (slot: number) => void): void {
  const { motion } = store;
  for (const [slot, under] of near) {
    const body = findWalker(store, slot), m = body * MOTION, s = readSolid(store, slot, _solid), axis = uprightAxis(s), step = readStep(store, body, s, axis);
    const stood = motion[m + M_STAND] > 0;
    motion[m + M_STAND] = 0;
    if (step === 0) continue;
    readVelocity(store, body, _v);
    const half = s.half[axis], fall = Math.max(0, -alongUp(_v) * dt), from = step - half + fall;
    const limit = Math.cos(motion[m + M_SLOPE] * Math.PI / 180) - 1e-6;
    const ground = findGround(store, s, axis, under, from, step + fall + (stood ? step : 0) + 1e-3 * half, limit);
    if (!ground) continue;

    readSpeedAt(store, ground.slot, ground.point, _of);
    // How fast it rises over the ground, and how far the ground was over its feet before this step
    const rises = alongUp(_v) - alongUp(_of), { normal, point } = ground;
    if (rises > LEAVE_STEPS * gravity * dt) continue;
    const over = step + fall - ground.t, was = over + rises * dt;
    let [nx, ny, nz] = _up, depth = over;
    if (ground.steep) {
      if (over <= 0) continue;
      [nx, ny, nz] = normal;
      depth = over * (nx * _up[0] + ny * _up[1] + nz * _up[2]);
    } else {
      if (stood || was > 0) {
        // Along with the slope, and up or down to what else is left little by little
        let across = 0;
        for (let k = 0; k < 3; k++) across += (_v[k] - _of[k] - rises * _up[k]) * normal[k];
        const rise = stood ? -across / alongUp(normal) * dt : 0;
        const by = rise + (was - rise) * (1 - Math.exp(-CLIMB * dt));
        pushPlace(store, body, _up[0] * by, _up[1] * by, _up[2] * by);
        eachShape(store, body, moved, true);
        depth = Math.max(0, -rises * dt);
      } else if (over < 0) {
        continue;
      }
      motion[m + M_STAND] = ground.slot + 1;
      // A worker's store has no entities to remove
      const walker = store.meta[body];
      if (walker) store.stood.add(walker);
      const lift = alongUp(_of);
      for (let k = 0; k < 3; k++) motion[m + M_CARRY + k] = _of[k] - lift * _up[k];
    }
    contacts.push({
      slotA: slot, slotB: ground.slot, nx: -nx, ny: -ny, nz: -nz, depth, trigger: false,
      points: [{ x: point[0], y: point[1], z: point[2], nx: -nx, ny: -ny, nz: -nz, depth }],
    });
  }
}

/**
 * Have what a walker runs into push it aside and not up, unless it could stand there: its round end
 * would slide over the edge of what is higher than a step.
 */
export function pushAside(store: EntityStore, contact: Contact): void {
  for (const [slot, way] of [[contact.slotA, -1], [contact.slotB, 1]]) {
    const body = findWalker(store, slot);
    if (body === -1) continue;
    const limit = Math.cos(store.motion[body * MOTION + M_SLOPE] * Math.PI / 180) - 1e-6;
    for (const p of [contact, ...contact.points]) {
      const lift = way * (p.nx * _up[0] + p.ny * _up[1] + p.nz * _up[2]), aside = Math.sqrt(Math.max(0, 1 - lift * lift));
      if (lift <= 1e-6 || lift >= limit || aside < 0.1) continue;
      p.nx = (p.nx - way * lift * _up[0]) / aside; p.ny = (p.ny - way * lift * _up[1]) / aside; p.nz = (p.nz - way * lift * _up[2]) / aside;
      p.depth /= aside;
    }
  }
}

/** Whether a body may be stood on, going by what it is and not by who asks. */
export const isGround = (store: EntityStore, slot: number): boolean => (store.rows[slot * STRIDE + F_FLAGS] & FLAG_TRIGGER) === 0;

/** Whether a shape is what a body walks on that is to be looked after in this step. */
export function isWalking(store: EntityStore, slot: number): boolean {
  const body = findWalker(store, slot);
  return body !== -1 && isMovable(store, body) && isGround(store, slot) && (store.rows[body * STRIDE + F_FLAGS] & FLAG_SLEEPING) === 0;
}

