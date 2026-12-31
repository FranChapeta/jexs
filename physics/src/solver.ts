/**
 * What contacts and joints do to the bodies they hold.
 *
 * A step has moved every body as if it were alone. The solver finds the velocity and
 * spin each should have had to end it neither in another nor off its joints, all of them
 * together, and puts it where that would have taken it: one that rests on the floor is
 * back where it was, however many lie on top. Then it finds what they go on with: no
 * longer into each other, bouncing off, and slowed by friction.
 */
import { EntityStore, STRIDE, F_FLAGS, FLAG_SLEEPING, SHAPE_NONE, MOTION, M_AX, M_RESTITUTION, M_FRICTION, M_INV_MASS } from "./EntityStore.js";
import {
  bodies, BODY, B_V, B_INV, B_GRIP, B_TURN, B_X, B_REACH,
  clearSpeeds, isAwake, leastReach, openBodies, pairKey, placeBodies, slotAt, useBody, writeSpeeds,
} from "./bodies.js";
import type { Contact, PhysicsConfig } from "./nodes/Physics.js";
import { applySprings, holdJoints, keepJoints, loadJoints, pullJoints, recallGeneral, recallJoints, closeJoints, jointGroups, type Held } from "./constraints.js";
import { groupBodies, sharedGroup, openGroups, sleepAtRest, wakeBody } from "./sleep.js";
import { makeSolid, readBounds, readSolid } from "./shapes.js";
import { addEdgePoints, type ContactPoint } from "./manifold.js";
import { findBody, pushPlace } from "./family.js";
import { floatBodies } from "./floating.js";

/** How many times all contacts and joints are gone through, for a pile or a chain to agree, and then for how they part. */
const ITERATIONS = 12, PART_ITERATIONS = 8;
/** They agree once going through them moves none further than this, of its reach, in the step. */
const AGREED = 1e-5;
/** How much of an overlap is undone in a step. */
const PUSH_APART = 1;
/** How many steps of its fall a body may land with and still not bounce: it is only at rest. */
const LAND_STEPS = 2;
/** How far a point may have moved on a body, of its reach, to be the one it touched at in the last step. */
const SAME_POINT = 0.15;
/** How deep, of its reach, what doesn't move has to be in a sleeping body to wake it. */
const DISTURB = 0.01;

// ─── Contact points being solved ────────────────────────────────────────────
// A point is three rows, along the contact and across it both ways. A row is what a unit
// impulse along it does: which way it is, what turn it gives each body, and what comes of it.

const ROW = 26;
const R_D = 0, R_TA = 3, R_TB = 6, R_WA = 9, R_WB = 12, R_VA = 15, R_VB = 18;
/** The impulse that changes its speed by one, the impulse it was given, and the speed it is to have. */
const R_MASS = 21, R_SUM = 22, R_GOAL = 23;
/** Along the contact, how it speeds before the solve. Across it, how much of the push along it friction can take. */
const R_BEFORE = 24;
/** Along the contact, how deep it is now, and across it one way how deep it was before the step. */
const R_DEPTH = 25;

let _rows = new Float64Array(ROW * 3 * 64);
let _pairs = new Int32Array(2 * 64);
/** The speed each point bounces off with. */
let _bounce = new Float64Array(64);
let _count = 0;
let _plane = false;
/** The points of each pair, as where they start, and one row that pushes all of them alike. */
let _sets: number[] = [];
let _together = new Float64Array(ROW * 64);

/** What the points of two bodies were given in the last step: where it was from A, its friction and its push, by their slots. */
type Memory = Map<number, number[]>;
const _memories = new WeakMap<EntityStore, { points: Memory; dt: number }>();
/** The key of each point. */
let _keys: number[] = [];
const _arms: number[] = [];

function grow(): void {
  if ((_count + 1) * ROW * 3 <= _rows.length) return;
  const rows = new Float64Array(_rows.length * 2), pairs = new Int32Array(_pairs.length * 2), bounce = new Float64Array(_bounce.length * 2);
  rows.set(_rows); pairs.set(_pairs); bounce.set(_bounce);
  _rows = rows; _pairs = pairs; _bounce = bounce;
}

/** Write row `r`, along (x, y, z) at `ra` and `rb` from the bodies' centers. `across` is for friction, which a body that drives itself resists. */
function writeRow(r: number, a: number, b: number, x: number, y: number, z: number, ra: Float64Array, rb: Float64Array, across: boolean): void {
  const o = _rows;
  o[r + R_D] = x; o[r + R_D + 1] = y; o[r + R_D + 2] = z;
  const ease = writeSide(r + R_TA, r + R_WA, r + R_VA, a, x, y, z, ra, across) + writeSide(r + R_TB, r + R_WB, r + R_VB, b, x, y, z, rb, across);
  o[r + R_MASS] = ease > 0 ? 1 / ease : 0;
  o[r + R_SUM] = 0;
}

/** Write what a row does to one of its bodies: the turn it gives at `t`, and what comes of that at `w` and of the push at `v`. Returns how easily it gives way. */
function writeSide(t: number, w: number, v: number, body: number, x: number, y: number, z: number, arm: Float64Array, across: boolean): number {
  const o = _rows, B = bodies, i = body * BODY, m = i + B_TURN;
  const tx = arm[1] * z - arm[2] * y, ty = arm[2] * x - arm[0] * z, tz = arm[0] * y - arm[1] * x;
  const wx = B[m] * tx + B[m + 1] * ty + B[m + 2] * tz;
  const wy = B[m + 1] * tx + B[m + 3] * ty + B[m + 4] * tz;
  const wz = B[m + 2] * tx + B[m + 4] * ty + B[m + 5] * tz;
  const g = across ? i + B_GRIP : i + B_INV, step = across ? 1 : 0;
  const vx = B[g] * x, vy = B[g + step] * y, vz = B[g + step * 2] * z;
  o[t] = tx; o[t + 1] = ty; o[t + 2] = tz;
  o[w] = wx; o[w + 1] = wy; o[w + 2] = wz;
  o[v] = vx; o[v + 1] = vy; o[v + 2] = vz;
  return vx * x + vy * y + vz * z + wx * tx + wy * ty + wz * tz;
}

/** How fast B leaves A along a row. */
function readSpeed(r: number, a: number, b: number): number {
  const o = _rows, B = bodies, i = a * BODY + B_V, j = b * BODY + B_V;
  return o[r] * (B[j] - B[i]) + o[r + 1] * (B[j + 1] - B[i + 1]) + o[r + 2] * (B[j + 2] - B[i + 2])
    + o[r + R_TB] * B[j + 3] + o[r + R_TB + 1] * B[j + 4] + o[r + R_TB + 2] * B[j + 5]
    - o[r + R_TA] * B[i + 3] - o[r + R_TA + 1] * B[i + 4] - o[r + R_TA + 2] * B[i + 5];
}

/** Give two bodies an impulse along a row, A against it and B with it. */
function give(r: number, a: number, b: number, by: number): void {
  const o = _rows, B = bodies, i = a * BODY + B_V, j = b * BODY + B_V;
  o[r + R_SUM] += by;
  B[i] -= o[r + R_VA] * by; B[i + 1] -= o[r + R_VA + 1] * by; B[i + 2] -= o[r + R_VA + 2] * by;
  B[i + 3] -= o[r + R_WA] * by; B[i + 4] -= o[r + R_WA + 1] * by; B[i + 5] -= o[r + R_WA + 2] * by;
  B[j] += o[r + R_VB] * by; B[j + 1] += o[r + R_VB + 1] * by; B[j + 2] += o[r + R_VB + 2] * by;
  B[j + 3] += o[r + R_WB] * by; B[j + 4] += o[r + R_WB + 1] * by; B[j + 5] += o[r + R_WB + 2] * by;
}

/** All the bits an index in the rows or the bodies may have. Masking one by it changes nothing, but the engine then knows that it is small and whole, and adds to it with no checks. */
const INDEX = 0x3fffffff;

/** Where the first row of point `n` starts. */
const rowAt = (n: number): number => n * ROW * 3 & INDEX;

const _ra = new Float64Array(3), _rb = new Float64Array(3);

/** Take in a point two bodies touch at. `friction` is how much of the push between them it can take, `bounce` how much of the speed they
 * meet at they part with, if that is over `fall`, and `pull` how much faster they get into each other in a second. */
function addPoint(a: number, b: number, p: ContactPoint, friction: number, bounce: number, key: number, dt: number, fall: number, pull: number): void {
  grow();
  const n = _count++, r = rowAt(n), B = bodies, { nx, ny, nz } = p;
  _pairs[n * 2] = a; _pairs[n * 2 + 1] = b;
  _keys[n] = key;
  for (let k = 0; k < 3; k++) {
    const at = k === 0 ? p.x : k === 1 ? p.y : p.z;
    _ra[k] = at - B[a * BODY + B_X + k];
    _rb[k] = at - B[b * BODY + B_X + k];
  }
  _arms[n * 3] = _ra[0]; _arms[n * 3 + 1] = _ra[1]; _arms[n * 3 + 2] = _ra[2];

  // Across the contact, one way in the xy plane if there is one
  const flat = Math.sqrt(nx * nx + ny * ny), sx = flat > 0.1 ? -ny / flat : 0, sy = flat > 0.1 ? nx / flat : nz, sz = flat > 0.1 ? 0 : -ny;
  const len = Math.sqrt(sx * sx + sy * sy + sz * sz), tx = sx / len, ty = sy / len, tz = sz / len;
  writeRow(r, a, b, nx, ny, nz, _ra, _rb, false);
  writeRow(r + ROW, a, b, tx, ty, tz, _ra, _rb, true);
  writeRow(r + ROW * 2, a, b, ny * tz - nz * ty, nz * tx - nx * tz, nx * ty - ny * tx, _ra, _rb, true);
  // In the plane nothing slides along z
  if (_plane) _rows[r + ROW * 2 + R_MASS] = 0;
  const before = readSpeed(r, a, b);
  _rows[r + R_BEFORE] = before;
  _rows[r + R_DEPTH] = p.depth;
  // Up to where they touch, or no deeper than they already were
  const old = p.depth + before * dt;
  _rows[r + R_GOAL] = Math.min(old, 0) / dt;
  _rows[r + ROW + R_DEPTH] = Math.max(Math.min(old, p.depth), 0);
  _rows[r + ROW + R_BEFORE] = friction;
  // It bounces off with the speed it had when they met, not with what it fell faster since:
  // one that loses none gets back as high as it came from
  const kick = pull * dt / 2, met = (kick - before) ** 2 - 2 * pull * Math.max(p.depth, 0);
  _bounce[n] = before < -fall ? bounce * Math.max(0, Math.sqrt(Math.max(met, 0)) + kick) : 0;
}

/** Take in the points added since `from` as those of one pair. */
function closeSet(from: number): void {
  const count = _count - from;
  if (count < 2) return;
  const set = _sets.length, r = set * ROW, first = from * ROW * 3, a = _pairs[from * 2], b = _pairs[from * 2 + 1];
  _sets.push(from);
  if (_together.length < r + ROW) {
    const more = new Float64Array(_together.length * 2);
    more.set(_together);
    _together = more;
  }
  const o = _together;
  o.fill(0, r, r + ROW);
  for (let n = from; n < _count; n++) {
    const p = rowAt(n);
    // Points that face elsewhere, on another side of a mesh, don't push alike
    if (_rows[p] * _rows[first] + _rows[p + 1] * _rows[first + 1] + _rows[p + 2] * _rows[first + 2] < 0.999) { _sets.pop(); return; }
    for (let k = 0; k < R_MASS; k++) o[r + k] += _rows[p + k] / count;
  }
  let ease = 0;
  for (let k = 0; k < 3; k++) {
    ease += o[r + k] * (o[r + R_VA + k] + o[r + R_VB + k]) + o[r + R_TA + k] * o[r + R_WA + k] + o[r + R_TB + k] * o[r + R_WB + k];
  }
  o[r + R_MASS] = ease > 0 ? 1 / ease : 0;
  o[r + R_SUM] = a; o[r + R_GOAL] = b; o[r + R_BEFORE] = count;
}

/** The points of bodies that hold each other, and the pairs of them with more than one, as indexes in `_sets`. What they are given is nothing to others, so each group is solved on its own. */
interface Group { points: number[]; sets: number[]; /** How far its smallest body reaches. */ least: number; /** Whether joints hold any of them. */ jointed: boolean }

/** Part the points into groups. All that joints hold are one, as the joints are gone through together. */
function readGroups(joints: number): Group[] {
  const groups = new Map<number, Group>(), all: Group[] = [];
  if (joints > 0) {
    const held: Group = { points: [], sets: [], least: leastReach(), jointed: true };
    all.push(held);
    for (const id of jointGroups()) groups.set(id, held);
  }
  let set = 0;
  for (let n = 0; n < _count; n++) {
    const a = _pairs[n * 2], b = _pairs[n * 2 + 1], id = sharedGroup(a, b);
    let group = groups.get(id);
    if (!group) {
      groups.set(id, group = { points: [], sets: [], least: Infinity, jointed: false });
      all.push(group);
    }
    group.points.push(n);
    if (_sets[set] === n) group.sets.push(set++);
    for (const body of [a, b]) if (bodies[body * BODY + B_INV] > 0) group.least = Math.min(group.least, bodies[body * BODY + B_REACH]);
  }
  return all;
}

/** Push the points of every pair alike, by what they lack on average: what a body that lands flat needs, which one after the other they only near. */
function pushTogether(sets: number[]): void {
  const o = _together, B = bodies;
  for (const set of sets) {
    const r = set * ROW & INDEX, from = _sets[set], a = o[r + R_SUM], b = o[r + R_GOAL], count = o[r + R_BEFORE];
    const i = a * BODY + B_V & INDEX, j = b * BODY + B_V & INDEX, rows = _rows;
    // `readSpeed` written out, as the speeds of the two are the same for all their points
    const vx = B[j] - B[i], vy = B[j + 1] - B[i + 1], vz = B[j + 2] - B[i + 2];
    const ux = B[i + 3], uy = B[i + 4], uz = B[i + 5], wx = B[j + 3], wy = B[j + 4], wz = B[j + 5];
    let lack = 0, least = Infinity;
    for (let n = from; n < from + count; n++) {
      const p = rowAt(n), sum = rows[p + R_SUM];
      const off = rows[p + R_GOAL] - (rows[p] * vx + rows[p + 1] * vy + rows[p + 2] * vz
        + rows[p + R_TB] * wx + rows[p + R_TB + 1] * wy + rows[p + R_TB + 2] * wz
        - rows[p + R_TA] * ux - rows[p + R_TA + 1] * uy - rows[p + R_TA + 2] * uz);
      if (off <= 0 && sum === 0) { least = -1; break; }
      lack += off / count;
      if (sum < least) least = sum;
    }
    if (least < 0) continue;
    const by = Math.max(-least * count, lack * o[r + R_MASS]);
    for (let n = from; n < from + count; n++) _rows[rowAt(n) + R_SUM] += by / count;
    for (let k = 0; k < 3; k++) {
      B[i + k] -= o[r + R_VA + k] * by; B[i + 3 + k] -= o[r + R_WA + k] * by;
      B[j + k] += o[r + R_VB + k] * by; B[j + 3 + k] += o[r + R_WB + k] * by;
    }
  }
}

/**
 * Give every point what it was given in the last step, as far as that brings all that touch closer to right. It is
 * about what a pile at rest needs. It is never more than that: what two sides push against each other does next to
 * nothing, however much it is, so it would grow in every step.
 */
function recall(memory: { points: Memory; dt: number } | undefined, dt: number): void {
  if (!memory) return;
  const o = _rows, same = dt / memory.dt, given: number[] = [], lacks: number[] = [];
  const groups = new Map<number, { fits: number; does: number }>();
  for (let n = 0; n < _count; n++) {
    const r = rowAt(n);
    for (let k = 0; k < 3; k++) lacks.push((k === 0 ? o[r + R_GOAL] : 0) - readSpeed(r + k * ROW, _pairs[n * 2], _pairs[n * 2 + 1]));
  }
  for (let n = 0; n < _count; n++) {
    const old = memory.points.get(_keys[n]);
    if (!old) continue;
    const a = _pairs[n * 2], b = _pairs[n * 2 + 1], r = rowAt(n);
    const near = (SAME_POINT * Math.min(bodies[a * BODY + B_REACH] || Infinity, bodies[b * BODY + B_REACH] || Infinity)) ** 2;
    let least = near, at = -1;
    for (let i = 0; i < old.length; i += 7) {
      const off = (old[i] - _arms[n * 3]) ** 2 + (old[i + 1] - _arms[n * 3 + 1]) ** 2 + (old[i + 2] - _arms[n * 3 + 2]) ** 2;
      if (off < least) { least = off; at = i; }
    }
    if (at === -1) continue;
    give(r, a, b, old[at + 6] * same);
    for (let t = r + ROW; t < r + ROW * 3; t += ROW) {
      if (o[t + R_MASS] > 0) give(t, a, b, (o[t] * old[at + 3] + o[t + 1] * old[at + 4] + o[t + 2] * old[at + 5]) * same);
    }
    old[at] = Infinity; // no other point's
    given.push(n);
  }
  for (const n of given) {
    const a = _pairs[n * 2], b = _pairs[n * 2 + 1], group = sharedGroup(a, b);
    let sum = groups.get(group);
    if (!sum) groups.set(group, sum = { fits: 0, does: 0 });
    for (let k = 0; k < 3; k++) {
      const r = (n * 3 + k) * ROW, lack = lacks[n * 3 + k];
      sum.fits += o[r + R_SUM] * lack;
      sum.does += o[r + R_SUM] * (readSpeed(r, a, b) + lack - (k === 0 ? o[r + R_GOAL] : 0));
    }
  }
  for (const n of given) {
    const a = _pairs[n * 2], b = _pairs[n * 2 + 1], { fits, does } = groups.get(sharedGroup(a, b))!, by = (does > 0 ? Math.min(Math.max(fits / does, 0), 1) : 0) - 1;
    for (let k = 0; k < 3; k++) { const r = (n * 3 + k) * ROW; give(r, a, b, o[r + R_SUM] * by); }
  }
}

/** Keep what every point was given for the next step. */
function remember(store: EntityStore, dt: number): void {
  const points: Memory = new Map(), o = _rows;
  for (let n = 0; n < _count; n++) {
    const r = rowAt(n), push = o[r + R_SUM];
    if (push === 0) continue;
    let list = points.get(_keys[n]);
    if (!list) points.set(_keys[n], list = []);
    const s = o[r + ROW + R_SUM], t = o[r + ROW * 2 + R_SUM], u = r + ROW, w = r + ROW * 2;
    list.push(_arms[n * 3], _arms[n * 3 + 1], _arms[n * 3 + 2], o[u] * s + o[w] * t, o[u + 1] * s + o[w + 1] * t, o[u + 2] * s + o[w + 2] * t, push);
  }
  _memories.set(store, { points, dt });
}

/**
 * Go through every point of a group once: hold it by friction, and part it at least as fast as
 * its goal. There and back in turn, as a pile that is always gone through the same way leans.
 * Returns the most it changed the speed of any.
 *
 * Most of a step is spent here, so `readSpeed` and `give` are written out, on speeds that are
 * read from the bodies once and put back once: how fast A moves (a) and turns (u), and B (b, w).
 * With `slide` nothing is held by friction.
 */
function pushPoints({ points, sets }: Group, back: boolean, slide = false): number {
  const o = _rows, B = bodies;
  let most = 0;
  pushTogether(sets);
  for (let k = 0; k < points.length; k++) {
    const n = points[back ? points.length - 1 - k : k];
    const i = _pairs[n * 2] * BODY + B_V & INDEX, j = _pairs[n * 2 + 1] * BODY + B_V & INDEX;
    const r = rowAt(n), s = r + ROW, t = s + ROW;
    let ax = B[i], ay = B[i + 1], az = B[i + 2], ux = B[i + 3], uy = B[i + 4], uz = B[i + 5];
    let bx = B[j], by = B[j + 1], bz = B[j + 2], wx = B[j + 3], wy = B[j + 4], wz = B[j + 5];
    const grip = o[s + R_BEFORE] * o[r + R_SUM];
    const wasS = o[s + R_SUM], wasT = o[t + R_SUM];
    if (!slide && (grip > 0 || wasS !== 0 || wasT !== 0)) {
      const easyS = o[s + R_MASS], easyT = o[t + R_MASS];
      let toS = wasS - (o[s] * (bx - ax) + o[s + 1] * (by - ay) + o[s + 2] * (bz - az)
        + o[s + R_TB] * wx + o[s + R_TB + 1] * wy + o[s + R_TB + 2] * wz
        - o[s + R_TA] * ux - o[s + R_TA + 1] * uy - o[s + R_TA + 2] * uz) * easyS;
      let toT = easyT > 0 ? wasT - (o[t] * (bx - ax) + o[t + 1] * (by - ay) + o[t + 2] * (bz - az)
        + o[t + R_TB] * wx + o[t + R_TB + 1] * wy + o[t + R_TB + 2] * wz
        - o[t + R_TA] * ux - o[t + R_TA + 1] * uy - o[t + R_TA + 2] * uz) * easyT : 0;
      const size = Math.sqrt(toS * toS + toT * toT);
      if (size > grip) { toS *= grip / size; toT *= grip / size; }
      const giveS = toS - wasS;
      o[s + R_SUM] += giveS;
      ax -= o[s + R_VA] * giveS; ay -= o[s + R_VA + 1] * giveS; az -= o[s + R_VA + 2] * giveS;
      ux -= o[s + R_WA] * giveS; uy -= o[s + R_WA + 1] * giveS; uz -= o[s + R_WA + 2] * giveS;
      bx += o[s + R_VB] * giveS; by += o[s + R_VB + 1] * giveS; bz += o[s + R_VB + 2] * giveS;
      wx += o[s + R_WB] * giveS; wy += o[s + R_WB + 1] * giveS; wz += o[s + R_WB + 2] * giveS;
      if (Math.abs(giveS) > most * easyS && easyS > 0) most = Math.abs(giveS) / easyS;
      if (easyT > 0) {
        const giveT = toT - wasT;
        o[t + R_SUM] += giveT;
        ax -= o[t + R_VA] * giveT; ay -= o[t + R_VA + 1] * giveT; az -= o[t + R_VA + 2] * giveT;
        ux -= o[t + R_WA] * giveT; uy -= o[t + R_WA + 1] * giveT; uz -= o[t + R_WA + 2] * giveT;
        bx += o[t + R_VB] * giveT; by += o[t + R_VB + 1] * giveT; bz += o[t + R_VB + 2] * giveT;
        wx += o[t + R_WB] * giveT; wy += o[t + R_WB + 1] * giveT; wz += o[t + R_WB + 2] * giveT;
        if (Math.abs(giveT) > most * easyT) most = Math.abs(giveT) / easyT;
      }
    }
    const easy = o[r + R_MASS];
    const push = Math.max(-o[r + R_SUM], (o[r + R_GOAL] - (o[r] * (bx - ax) + o[r + 1] * (by - ay) + o[r + 2] * (bz - az)
      + o[r + R_TB] * wx + o[r + R_TB + 1] * wy + o[r + R_TB + 2] * wz
      - o[r + R_TA] * ux - o[r + R_TA + 1] * uy - o[r + R_TA + 2] * uz)) * easy);
    if (push !== 0) {
      o[r + R_SUM] += push;
      ax -= o[r + R_VA] * push; ay -= o[r + R_VA + 1] * push; az -= o[r + R_VA + 2] * push;
      ux -= o[r + R_WA] * push; uy -= o[r + R_WA + 1] * push; uz -= o[r + R_WA + 2] * push;
      bx += o[r + R_VB] * push; by += o[r + R_VB + 1] * push; bz += o[r + R_VB + 2] * push;
      wx += o[r + R_WB] * push; wy += o[r + R_WB + 1] * push; wz += o[r + R_WB + 2] * push;
      if (Math.abs(push) > most * easy && easy > 0) most = Math.abs(push) / easy;
    }
    B[i] = ax; B[i + 1] = ay; B[i + 2] = az; B[i + 3] = ux; B[i + 4] = uy; B[i + 5] = uz;
    B[j] = bx; B[j + 1] = by; B[j + 2] = bz; B[j + 3] = wx; B[j + 4] = wy; B[j + 5] = wz;
  }
  return most;
}

/** Set how fast every point is to part now that its bodies are where they end the step. */
function aimApart(dt: number): void {
  const o = _rows;
  for (let n = 0; n < _count; n++) {
    const r = rowAt(n);
    // One that isn't reached yet is free to close in: the step in which it is sees to it
    const apart = (readSpeed(r, _pairs[n * 2], _pairs[n * 2 + 1]) - o[r + R_BEFORE]) * dt - o[r + R_DEPTH];
    const open = o[r + R_SUM] === 0 && apart > 0;
    o[r + R_GOAL] = open ? -Infinity : _bounce[n];
  }
}

/** Part the bodies that were already in each other when the step began. It only moves them: an overlap is no speed to go on with. */
function pushApart(store: EntityStore, groups: Group[]): void {
  const o = _rows, deep = groups.filter(({ points }) => points.some(n => o[rowAt(n) + ROW + R_DEPTH] > 0));
  if (deep.length === 0) return;
  clearSpeeds();
  for (const group of deep) {
    for (const n of group.points) {
      const r = rowAt(n);
      o[r + R_SUM] = 0;
      o[r + R_GOAL] = o[r + ROW + R_DEPTH] * PUSH_APART;
    }
    for (let i = 0; i < PART_ITERATIONS; i++) {
      if (pushPoints(group, false, true) < AGREED * group.least) break;
    }
  }
  placeBodies(store, 1);
}

/** How much faster a body gets by itself in a second. The world, slot -1, doesn't. */
function ownPull({ motion: m }: EntityStore, slot: number): number {
  if (slot < 0) return 0;
  const v = slot * MOTION + M_AX;
  return Math.sqrt(m[v] * m[v] + m[v + 1] * m[v + 1] + m[v + 2] * m[v + 2]);
}

/** How much faster a body gets along a contact in a second, by gravity and by itself. */
function pullAlong(store: EntityStore, body: number, { nx, ny, nz }: ContactPoint, { gravity: [x, y, z = 0] }: PhysicsConfig): number {
  if (bodies[body * BODY + B_INV] === 0) return 0;
  const v = slotAt(body) * MOTION + M_AX, m = store.motion;
  return (x + m[v]) * nx + (y + m[v + 1]) * ny + (z + m[v + 2]) * nz;
}

// ─── The world's bounds ─────────────────────────────────────────────────────

const _solid = makeSolid(), _box = new Float64Array(6);
const _low = [0, 0, 0], _high = [0, 0, 0];
const _edge: ContactPoint[] = [];

/** Set where the world ends. Returns along how many axes it does. */
function readEnds(store: EntityStore, { bounds }: PhysicsConfig): number {
  if (!bounds) return 0;
  const { x = 0, y = 0, z = 0, w, h, d = 0 } = bounds === "canvas" ? { w: store.width, h: store.height } : bounds;
  _low[0] = x; _low[1] = y; _low[2] = z;
  _high[0] = x + w; _high[1] = y + h; _high[2] = z + d;
  return d > 0 ? 3 : 2;
}

/** How far a body is out past the near end of an axis, or else past the far one, less than nothing. */
function outside(k: number): number {
  const near = _low[k] - _box[k], far = _high[k] - _box[k + 3];
  return near > 0 ? near : far < 0 ? far : 0;
}

/** The body that a shape is kept in the world with, or -1 for one that isn't: it moves, or is of a model that does. */
function findKept(store: EntityStore, slot: number): number {
  if (store.shapeType[slot] === SHAPE_NONE) return -1;
  if (store.motion[slot * MOTION + M_INV_MASS] > 0) return slot;
  if (!store.isModelled(slot)) return -1;
  const body = findBody(store, slot);
  return body !== slot && store.isModelled(body) ? body : -1;
}

/** Take in the points where a body is against the ends of the world, as if they were walls of what it is made of. */
function addEnds(store: EntityStore, slots: number[], ends: number, dt: number, plane: boolean, fall: number, config: PhysicsConfig): void {
  const m = store.motion;
  for (const slot of slots) {
    const v = slot * MOTION, kept = findKept(store, slot);
    if (kept === -1 || store.rows[kept * STRIDE + F_FLAGS] & FLAG_SLEEPING) continue;
    const flat = readBounds(store, slot, _box);
    for (let k = 0; k < ends; k++) {
      const back = outside(k);
      if (back === 0) continue;
      const body = useBody(store, slot), way = -Math.sign(back);
      _edge.length = 0;
      addEdgePoints(readSolid(store, slot, _solid), k, way, way > 0 ? _high[k] : _low[k], plane && flat, _edge);
      const from = _count;
      for (const p of _edge) addPoint(body, 0, p, m[v + M_FRICTION], m[v + M_RESTITUTION], -(slot * 6 + k * 2 + (way > 0 ? 1 : 0)) - 1, dt, fall, pullAlong(store, body, p, config));
      closeSet(from);
      groupBodies(body, 0);
    }
  }
}

/** Put back in the world whatever others pushed out of it. */
function keepInside(store: EntityStore, slots: number[], ends: number): void {
  for (const slot of slots) {
    const kept = findKept(store, slot);
    if (kept === -1) continue;
    readBounds(store, slot, _box);
    for (let k = 0; k < ends; k++) {
      const by = outside(k);
      if (by === 0) continue;
      pushPlace(store, kept, k === 0 ? by : 0, k === 1 ? by : 0, k === 2 ? by : 0);
    }
  }
}

/** The contacts that were solved, with where their points start and end. */
const _solved: [Contact, number, number][] = [];

/** Note where two bodies touched, how fast they met and how hard they were pushed apart. */
function tellContact(contact: Contact, from: number, end: number): void {
  const at = [0, 0, 0], many = end - from;
  let speed = 0, impulse = 0;
  for (let n = from; n < end; n++) {
    const r = rowAt(n), a = _pairs[n * 2] * BODY + B_X;
    for (let k = 0; k < 3; k++) at[k] += (_arms[n * 3 + k] + bodies[a + k]) / many;
    speed = Math.max(speed, -_rows[r + R_BEFORE]);
    impulse += _rows[r + R_SUM];
  }
  contact.at = at; contact.speed = speed; contact.impulse = impulse;
}

// ─── The solve ──────────────────────────────────────────────────────────────

/**
 * Solve a step that has moved the bodies in `slots` for `dt`, by the contacts found where
 * it put them and the joints they are `held` by. With `plane` they turn only in the xy plane.
 * Contacts of bodies that were only near each other join the others if they were pressed together.
 */
export function solveStep(
  store: EntityStore, contacts: Contact[], nearby: Contact[], held: Held[], config: PhysicsConfig, dt: number, slots: number[], plane: boolean,
): void {
  const m = store.motion, gravity = Math.hypot(...config.gravity);
  openBodies(store, plane);
  openGroups(store);
  _count = 0;
  _plane = plane;
  _sets.length = 0;
  _solved.length = 0;
  const floats = floatBodies(store, contacts, config.gravity, dt);

  const starts: number[] = [], touching = contacts.length;
  for (let c = 0; c < touching + nearby.length; c++) {
    const { slotA, slotB, trigger, points, depth } = c < touching ? contacts[c] : nearby[c - touching];
    if (c >= touching) starts.push(_count);
    if (trigger) continue;
    const a = useBody(store, slotA), b = useBody(store, slotB);
    if (bodies[a * BODY + B_INV] + bodies[b * BODY + B_INV] === 0) continue;
    if (!isAwake(store, a) && !isAwake(store, b)) {
      // What rests is only touched, unless something was put into it
      const deep = DISTURB * Math.min(bodies[a * BODY + B_REACH] || Infinity, bodies[b * BODY + B_REACH] || Infinity);
      if (depth < deep) continue;
    }
    if (bodies[a * BODY + B_INV] > 0) wakeBody(store, slotAt(a));
    if (bodies[b * BODY + B_INV] > 0) wakeBody(store, slotAt(b));
    groupBodies(a, b);
    const i = slotA * MOTION, j = slotB * MOTION;
    const friction = Math.sqrt(m[i + M_FRICTION] * m[j + M_FRICTION]), bounce = Math.max(m[i + M_RESTITUTION], m[j + M_RESTITUTION]);
    const fall = LAND_STEPS * dt * (gravity + Math.max(ownPull(store, slotAt(a)), ownPull(store, slotAt(b))));
    const from = _count;
    for (const p of points) addPoint(a, b, p, friction, bounce, pairKey(slotA, slotB), dt, fall, pullAlong(store, a, p, config) - pullAlong(store, b, p, config));
    closeSet(from);
    if (_count > from) _solved.push([c < touching ? contacts[c] : nearby[c - touching], from, _count]);
  }
  const ends = readEnds(store, config);
  if (ends > 0) addEnds(store, slots, ends, dt, plane, LAND_STEPS * dt * gravity, config);
  const joints = loadJoints(store, held, dt), groups = readGroups(joints);

  if (groups.length > 0) {
    recallGeneral(dt);
    recall(_memories.get(store), dt);
    recallJoints(dt);
    for (const group of groups) {
      const agreed = AGREED * group.least / dt;
      for (let i = 0; i < ITERATIONS; i++) {
        const pulled = group.jointed ? pullJoints(dt) : 0;
        if (Math.max(pushPoints(group, i % 2 === 1), pulled) < agreed) break;
      }
    }
    placeBodies(store, dt);
    if (_count > 0) {
      aimApart(dt);
      holdJoints(dt);
    }
    applySprings(dt);
    for (const group of groups) {
      if (group.points.length === 0) continue;
      const agreed = AGREED * group.least / dt * 10;
      for (let i = 0; i < PART_ITERATIONS; i++) {
        const pulled = group.jointed ? keepJoints() : 0;
        if (Math.max(pushPoints(group, i % 2 === 1), pulled) < agreed) break;
      }
    }
    writeSpeeds(store);
  } else if (floats) {
    placeBodies(store, dt);
    writeSpeeds(store);
  }
  remember(store, dt);
  for (const [contact, from, end] of _solved) tellContact(contact, from, end);
  starts.push(_count);
  nearby.forEach((contact, c) => {
    let pressed = false;
    for (let n = starts[c]; n < starts[c + 1]; n++) pressed ||= _keys[n] === pairKey(contact.slotA, contact.slotB) && _rows[rowAt(n) + R_SUM] > 0;
    if (pressed) contacts.push(contact);
  });
  pushApart(store, groups);
  closeJoints(store, dt);

  if (ends > 0) keepInside(store, slots, ends);
  sleepAtRest(store, slots, dt);
}
