/**
 * The joints between entities: a distance to keep, a spring, or a hinge.
 *
 * Each step a joint undoes what the step did to it, in place and in speed, and then puts
 * right what was off before. What it holds is where its entities are in the world, so it
 * turns with them and moves the body that carries them.
 */

import {
  EntityStore, STRIDE, F_TX, F_VX, F_INV_MASS, F_FLAGS, F_QX, F_QY, F_QZ, F_QW,
  FLAG_PHYSICS, FLAG_SLEEPING,
} from "./EntityStore.js";
import type { Vec } from "@jexs/core";
import { wakeBody } from "./collision.js";
import { findBody, findParent, push, readVelocity } from "./family.js";
import { rotateVecByQuat } from "./quat.js";

// ─── Types ──────────────────────────────────────────────────────────────────

export type ConstraintType = "distance" | "spring" | "hinge";

export interface Constraint {
  id: string;
  type: ConstraintType;
  entityA: string;
  entityB: string;
  restLength: number;
  stiffness: number;
  damping: number;
  /** Where it holds each entity, from the corner its translation puts, before it is turned. Its center if left out. */
  anchorA?: Vec;
  anchorB?: Vec;
  /** For hinge: min angle (degrees). NaN = unconstrained. */
  minAngle: number;
  /** For hinge: max angle (degrees). NaN = unconstrained. */
  maxAngle: number;
  /** What it was pulled by in the last step, per second squared, which is about what it needs in the next. */
  pull?: number[];
}

/** A joint as it is within one step: the bodies it moves, what its anchors are apart, and what they were before the step. */
interface Held {
  joint: Constraint;
  bodyA: number; bodyB: number;
  invA: number; invB: number;
  gap: number[];
  before: number[];
  speed: number[];
  pull: number[];
}

// ─── Solver ─────────────────────────────────────────────────────────────────

/** How many times the joints are gone through in a step, for those of a chain to agree. */
const ITERATIONS = 12;
/** How fast a joint that turns lets go of what it was last pulled by, which only fits one that hangs still. */
const LET_GO = 60;
/** What a spring pulls with, for each unit it is stretched and of its stiffness. */
const SPRING_PULL = 4;
/** A change too small to wake a body for. */
const STILL = 1e-3;

let _shift = new Float64Array(0);
let _boost = new Float64Array(0);
const _va = new Float64Array(3), _vb = new Float64Array(3);

/** What the anchors of a joint are apart, from A to B: in the plane if either entity is flat. */
export function readGap(store: EntityStore, slotA: number, slotB: number, { anchorA, anchorB }: Pick<Constraint, "anchorA" | "anchorB">): number[] {
  const ends = [[slotA, anchorA], [slotB, anchorB]] as const;
  let flat = false;
  const [a, b] = ends.map(([slot, anchor]) => {
    const [x, y, z, w, h, depth, qx, qy, qz, qw] = store.getWorldTransform(slot);
    const size = [w, h, depth], inPlace = store.turnsInPlace(slot) ? 0.5 : 0;
    if (depth === 0) flat = true;
    const [ox, oy, oz] = size.map((s, k) => (anchor?.[k] ?? s * inPlace) - s * inPlace);
    const [rx, ry, rz] = rotateVecByQuat(ox, oy, oz, qx, qy, qz, qw);
    return [x + w * inPlace + rx, y + h * inPlace + ry, z + depth * inPlace + rz];
  });
  return [b[0] - a[0], b[1] - a[1], flat ? 0 : b[2] - a[2]];
}

/** Turn a body by an angle about the z axis of the world, in radians. */
function turn(store: EntityStore, slot: number, angle: number): void {
  const d = store.data, b = slot * STRIDE, parent = findParent(store, slot);
  let axis: [number, number, number] = [0, 0, 1];
  if (parent !== -1) {
    const [, , , , , , px, py, pz, pw] = store.getWorldTransform(parent);
    axis = rotateVecByQuat(0, 0, 1, -px, -py, -pz, pw);
  }
  const s = Math.sin(angle / 2), w = Math.cos(angle / 2), [x, y, z] = [axis[0] * s, axis[1] * s, axis[2] * s];
  const qx = d[b + F_QX], qy = d[b + F_QY], qz = d[b + F_QZ], qw = d[b + F_QW];
  d[b + F_QX] = w * qx + x * qw + y * qz - z * qy;
  d[b + F_QY] = w * qy - x * qz + y * qw + z * qx;
  d[b + F_QZ] = w * qz + x * qy - y * qx + z * qw;
  d[b + F_QW] = w * qw - x * qx - y * qy - z * qz;
  store.invalidateWorldTransform(slot);
  wakeBody(store, slot);
}

/** Turn the bodies of a hinge back to within its limits, the lighter one more. */
function limitAngle(store: EntityStore, slotA: number, slotB: number, { joint, bodyA, bodyB, invA, invB }: Held): void {
  const { minAngle, maxAngle } = joint;
  if (Number.isNaN(minAngle) || Number.isNaN(maxAngle)) return;
  const [a, b] = [slotA, slotB].map(slot => {
    const wt = store.getWorldTransform(slot);
    return 2 * Math.atan2(wt[8], wt[9]) * 180 / Math.PI;
  });
  const angle = b - a - 360 * Math.round((b - a) / 360);
  const past = angle < minAngle ? angle - minAngle : angle > maxAngle ? angle - maxAngle : 0;
  if (past === 0) return;
  const share = past * Math.PI / 180 / (invA + invB);
  if (invA > 0) turn(store, bodyA, share * invA);
  if (invB > 0) turn(store, bodyB, -share * invB);
}

/** Hold the entities of every joint together. Joints whose entity is gone are dropped. */
export function solveConstraints(store: EntityStore, constraints: Constraint[], dt: number): void {
  const d = store.data, held: Held[] = [];
  if (_shift.length < store.count * 3) {
    _shift = new Float64Array(store.count * 6);
    _boost = new Float64Array(store.count * 6);
  }

  for (let i = constraints.length - 1; i >= 0; i--) {
    const joint = constraints[i], slotA = store.slot(joint.entityA), slotB = store.slot(joint.entityB);
    if (slotA === -1 || slotB === -1) {
      constraints.splice(i, 1);
      continue;
    }
    const bodyA = findBody(store, slotA), bodyB = findBody(store, slotB);
    const [invA, invB] = [bodyA, bodyB].map(body => d[body * STRIDE + F_FLAGS] & FLAG_PHYSICS ? d[body * STRIDE + F_INV_MASS] : 0);
    if (bodyA === bodyB || invA + invB === 0) continue;
    const h: Held = { joint, bodyA, bodyB, invA, invB, gap: [], before: [], speed: [], pull: [0, 0, 0] };
    if (joint.type === "hinge") limitAngle(store, slotA, slotB, h);
    h.gap = readGap(store, slotA, slotB, joint);
    readVelocity(store, slotA, _va);
    readVelocity(store, slotB, _vb);
    h.speed = h.gap.map((_, k) => _vb[k] - _va[k]);
    if (h.gap[2] === 0) h.speed[2] = 0;
    h.before = h.gap.map((g, k) => g - h.speed[k] * dt);
    for (const body of [bodyA, bodyB]) {
      _shift.fill(0, body * 3, body * 3 + 3);
      _boost.fill(0, body * 3, body * 3 + 3);
    }
    held.push(h);
  }

  // What the anchors are apart with what the bodies were moved so far, and moving them on by `by`
  const now = ({ gap, bodyA, bodyB }: Held) => gap.map((g, k) => g + _shift[bodyB * 3 + k] - _shift[bodyA * 3 + k]);
  const part = (change: Float64Array, { bodyA, bodyB, invA, invB }: Held, way: number[], by: number) => {
    for (let k = 0; k < 3; k++) {
      change[bodyA * 3 + k] -= way[k] * by * invA / (invA + invB);
      change[bodyB * 3 + k] += way[k] * by * invB / (invA + invB);
    }
  };

  const rigid = held.filter(h => h.joint.type !== "spring");
  // Undo what the step did. A distance is kept by a pull the way the anchors were before
  // it, which is what lets a pendulum swing on without gaining or losing any height
  const pull = (h: Held, way: number[], by: number) => {
    part(_shift, h, way, by);
    for (let k = 0; k < 3; k++) h.pull[k] += way[k] * by;
  };
  for (const h of rigid) {
    const { type, pull: last } = h.joint, length = Math.hypot(...h.before);
    if (!last) continue;
    if (type === "hinge") {
      pull(h, last, dt * dt);
    } else if (length > 1e-6) {
      const along = (v: number[]) => v.reduce((t, x, k) => t + x * h.before[k], 0) / length;
      const turned = Math.max(0, along(h.gap) / (Math.hypot(...h.gap) || 1));
      pull(h, h.before, along(last) / length * dt * dt * turned ** LET_GO);
    }
  }
  // There and back, so that what one end of a chain needs reaches the other
  for (let i = 0; i < ITERATIONS; i++) {
    for (const h of rigid.reverse()) {
      const gap = now(h), length = Math.hypot(...h.before);
      if (h.joint.type === "hinge") {
        pull(h, gap.map((g, k) => h.before[k] - g), 1);
      } else if (length > 1e-6) {
        const along = gap.reduce((t, g, k) => t + g * h.before[k], 0) / length;
        const room = along * along - gap.reduce((t, g) => t + g * g, 0) + length * length;
        // Past a quarter turn in one step, straight at each other is all that is left
        if (along > 0 && room > 0) pull(h, h.before, (Math.sqrt(room) - along) / length);
        else pull(h, gap, length / (Math.hypot(...gap) || 1) - 1);
      }
    }
  }
  for (const { joint, bodyA, bodyB, pull } of rigid) {
    joint.pull = pull.map(p => p / (dt * dt));
    for (const b of [bodyA * 3, bodyB * 3]) for (let k = b; k < b + 3; k++) _boost[k] = _shift[k] / dt;
  }

  // Then repair what was off before: a joint just made, or a pin that was put elsewhere
  for (let i = 0; i < ITERATIONS; i++) {
    for (const h of rigid.reverse()) {
      const gap = now(h), length = Math.hypot(...gap);
      if (length > 1e-6) part(_shift, h, gap, (h.joint.type === "hinge" ? 0 : h.joint.restLength / length) - 1);
    }
  }

  for (const h of held) {
    const { type, restLength, stiffness, damping } = h.joint, length = Math.hypot(...h.gap);
    if (type !== "spring" || length < 1e-6) continue;
    const parting = h.gap.reduce((t, g, k) => t + g * h.speed[k], 0) / length;
    const pull = (stiffness * (length - restLength) + damping * parting) * SPRING_PULL * dt * (h.invA + h.invB);
    part(_boost, h, h.gap, -pull / length);
  }

  for (const body of new Set(held.flatMap(h => [h.bodyA, h.bodyB]))) {
    const b = body * 3, moved = Math.hypot(_shift[b], _shift[b + 1], _shift[b + 2]) + Math.hypot(_boost[b], _boost[b + 1], _boost[b + 2]);
    if (moved === 0 || (moved < STILL && d[body * STRIDE + F_FLAGS] & FLAG_SLEEPING)) continue;
    push(store, body, F_TX, _shift[b], _shift[b + 1], _shift[b + 2]);
    push(store, body, F_VX, _boost[b], _boost[b + 1], _boost[b + 2]);
    store.invalidateWorldTransform(body);
    wakeBody(store, body);
  }
}
