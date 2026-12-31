/**
 * A joint that is described axis by axis: what of the six ways two frames can move and turn
 * from each other is limited, sprung or driven. The rest is free.
 *
 * The frames are the axes of its entities. A moves along its own axes, and is turned to B
 * about its y, then about z, then about B's x: so a wheel steers about y and spins about x.
 * Each limit and each drive is a row the solver goes through as it does contacts.
 */
import { bodies, BODY, B_INV, B_TURN, B_V, B_W, B_X } from "./bodies.js";

/** Keeps the entities within a range along or about some axes: 0 for x, 1 for y and 2 for z. */
export interface JointLimit {
  linearAxes?: number[];
  angularAxes?: number[];
  /** The least and the most, in degrees for an angle. Without one there is no end that way. */
  min?: number;
  max?: number;
  /** How hard it pulls back past its ends, and how much it slows that. Stiff if left out. */
  stiffness?: number;
  damping?: number;
}

/** Pushes the entities along or about one axis, to a place, a speed or both. */
export interface JointDrive {
  type: "linear" | "angular";
  axis: number;
  /** `acceleration` has the force grow with what it moves. */
  mode?: "force" | "acceleration";
  maxForce?: number;
  positionTarget?: number;
  velocityTarget?: number;
  /** Without either, it holds its speed as hard as `maxForce` lets it. */
  stiffness?: number;
  damping?: number;
}

/** What of a joint is needed here. */
export interface AxisJoint {
  limits?: JointLimit[];
  drives?: JointDrive[];
  /** What each of its rows was given in the last step, per second. */
  given?: number[];
}

/** A joint has at most this many rows: the lower and the upper end and the drive of each of its six axes. */
export const JOINT_ROWS = 18;
const LOW = 0, HIGH = 1, DRIVE = 2;
const DEGREE = Math.PI / 180;

/** What a row holds: the way it pushes, the turns that gives each body, and what comes of those. */
const ROW = 27;
const A_WAY = 0, A_TA = 3, A_TB = 6, A_WA = 9, A_WB = 12;
/** The impulse that changes its speed by one, what it was given, and the least and the most it may be. */
const A_MASS = 15, A_SUM = 16, A_LEAST = 17, A_MOST = 18;
/** The speed it is to have, how soft it is, and how far off it was and is. */
const A_GOAL = 19, A_SOFT = 20, A_AT = 21;
const A_A = 22, A_B = 23, A_KEY = 24, A_LINEAR = 25, A_JOINT = 26;

let _rows = new Float64Array(ROW * JOINT_ROWS * 4);
let _count = 0;
let _joints: AxisJoint[] = [];

/** How the frames of a joint are placed in the world: where its anchors are, and its axes one after the other. */
export interface Frames { at: number[]; to: number[]; axesA: number[]; axesB: number[] }

const dot3 = (a: ArrayLike<number>, i: number, b: ArrayLike<number>, j: number): number => a[i] * b[j] + a[i + 1] * b[j + 1] + a[i + 2] * b[j + 2];

/** The way each of the six axes points, and how far along or about it B is from A. */
export interface Place { ways: Float64Array; at: Float64Array }
export const makePlace = (): Place => ({ ways: new Float64Array(18), at: new Float64Array(6) });

/** Read how B is placed from A. */
export function readPlace({ at, to, axesA: a, axesB: b }: Frames, out: Place): Place {
  const w = out.ways, gap = [to[0] - at[0], to[1] - at[1], to[2] - at[2]];
  for (let k = 0; k < 3; k++) {
    for (let i = 0; i < 3; i++) w[k * 3 + i] = a[k * 3 + i];
    out.at[k] = dot3(a, k * 3, gap, 0);
  }
  // About B's x, A's y, and what is across both
  const up = Math.max(-1, Math.min(1, dot3(b, 0, a, 3)));
  let zx = b[1] * a[5] - b[2] * a[4], zy = b[2] * a[3] - b[0] * a[5], zz = b[0] * a[4] - b[1] * a[3];
  const len = Math.sqrt(zx * zx + zy * zy + zz * zz);
  // Straight up, turning about y and about x is the same
  if (len < 1e-6) { zx = a[6]; zy = a[7]; zz = a[8]; } else { zx /= len; zy /= len; zz /= len; }
  for (let i = 0; i < 3; i++) { w[9 + i] = b[i]; w[12 + i] = a[3 + i]; }
  w[15] = zx; w[16] = zy; w[17] = zz;
  // y of the frame once it is turned about y and z
  const yx = zy * b[2] - zz * b[1], yy = zz * b[0] - zx * b[2], yz = zx * b[1] - zy * b[0];
  out.at[3] = Math.atan2(b[3] * zx + b[4] * zy + b[5] * zz, b[3] * yx + b[4] * yy + b[5] * yz);
  out.at[4] = Math.atan2(zx * a[0] + zy * a[1] + zz * a[2], zx * a[6] + zy * a[7] + zz * a[8]);
  out.at[5] = Math.asin(up);
  return out;
}

/** Forget the rows of the last step. */
export function openRows(): void {
  _count = 0;
  _joints = [];
}

/** What an angular impulse along the row's turn at `t` turns `body` by, written at `w`. Returns how easily that gives way. */
function writeTurn(r: number, t: number, w: number, body: number): number {
  const o = _rows, B = bodies, m = body * BODY + B_TURN, x = o[r + t], y = o[r + t + 1], z = o[r + t + 2];
  const wx = B[m] * x + B[m + 1] * y + B[m + 2] * z, wy = B[m + 1] * x + B[m + 3] * y + B[m + 4] * z, wz = B[m + 2] * x + B[m + 4] * y + B[m + 5] * z;
  o[r + w] = wx; o[r + w + 1] = wy; o[r + w + 2] = wz;
  return wx * x + wy * y + wz * z;
}

/** Add a row along axis `axis` of a joint. Returns where it starts. */
function addRow(joint: number, axis: number, kind: number, a: number, b: number, place: Place, to: number[]): number {
  if ((_count + 1) * ROW > _rows.length) {
    const more = new Float64Array(_rows.length * 2);
    more.set(_rows);
    _rows = more;
  }
  const o = _rows, B = bodies, r = _count++ * ROW, x = place.ways[axis * 3], y = place.ways[axis * 3 + 1], z = place.ways[axis * 3 + 2];
  o.fill(0, r, r + ROW);
  o[r] = x; o[r + 1] = y; o[r + 2] = z;
  let ease = 0;
  if (axis < 3) {
    // Both are pushed where B is held, as the axis turns with A
    for (const [body, t] of [[a, A_TA], [b, A_TB]]) {
      const i = body * BODY + B_X, rx = to[0] - B[i], ry = to[1] - B[i + 1], rz = to[2] - B[i + 2];
      o[r + t] = ry * z - rz * y; o[r + t + 1] = rz * x - rx * z; o[r + t + 2] = rx * y - ry * x;
    }
    ease = B[a * BODY + B_INV] + B[b * BODY + B_INV];
    o[r + A_LINEAR] = 1;
  } else {
    for (const t of [A_TA, A_TB]) { o[r + t] = x; o[r + t + 1] = y; o[r + t + 2] = z; }
  }
  ease += writeTurn(r, A_TA, A_WA, a) + writeTurn(r, A_TB, A_WB, b);
  o[r + A_MASS] = ease > 0 ? 1 / ease : 0;
  o[r + A_LEAST] = -Infinity; o[r + A_MOST] = Infinity;
  o[r + A_AT] = place.at[axis];
  o[r + A_A] = a; o[r + A_B] = b; o[r + A_KEY] = axis * 3 + kind; o[r + A_JOINT] = joint;
  return r;
}

/** How fast B leaves A along a row. */
function rowSpeed(r: number): number {
  const o = _rows, B = bodies, i = o[r + A_A] * BODY, j = o[r + A_B] * BODY;
  let speed = dot3(o, r + A_TB, B, j + B_W) - dot3(o, r + A_TA, B, i + B_W);
  if (o[r + A_LINEAR]) speed += dot3(o, r, B, j + B_V) - dot3(o, r, B, i + B_V);
  return speed;
}

/** Give the bodies of a row an impulse along it. */
function giveRow(r: number, by: number): void {
  if (by === 0) return;
  const o = _rows, B = bodies, i = o[r + A_A] * BODY, j = o[r + A_B] * BODY;
  o[r + A_SUM] += by;
  if (o[r + A_LINEAR]) {
    const ia = B[i + B_INV] * by, ib = B[j + B_INV] * by;
    for (let k = 0; k < 3; k++) { B[i + B_V + k] -= o[r + k] * ia; B[j + B_V + k] += o[r + k] * ib; }
  }
  for (let k = 0; k < 3; k++) { B[i + B_W + k] -= o[r + A_WA + k] * by; B[j + B_W + k] += o[r + A_WB + k] * by; }
}

/** The axes a limit is for, of the six. */
const readAxes = ({ linearAxes, angularAxes }: JointLimit): number[] => linearAxes ?? angularAxes?.map(k => k + 3) ?? [];

/** Its least: over several axes it is for how far off they are together, which is never less than nothing. */
const readLeast = (limit: JointLimit): number => limit.min ?? (readAxes(limit).length > 1 ? 0 : -Infinity);

/** The short way round from one angle to another. */
const turnTo = (from: number, to: number): number => to - from - 2 * Math.PI * Math.round((to - from) / (2 * Math.PI));

/** Have a row pull as a spring does by the end of the step: `stiffness` for how far past `target` it is, `damping` for how much faster than `speed` it goes. */
function soften(r: number, off: number, speed: number, stiffness: number, damping: number, dt: number): void {
  const o = _rows, soft = dt * (damping + dt * stiffness);
  if (soft === 0) { o[r + A_MASS] = 0; return; }
  // Its impulse is what it is short of `goal`, times `soft`
  o[r + A_SOFT] = 1 / soft;
  o[r + A_GOAL] = (dt * damping * speed - dt * stiffness * (off - rowSpeed(r) * dt)) / soft;
  o[r + A_MASS] = 1 / (1 / o[r + A_MASS] + 1 / soft);
}

/**
 * Take in the rows of a joint between two bodies of the solver. `before` is how B was placed
 * from A before the step, `now` how the step put it.
 */
export function addJointRows(joint: AxisJoint, a: number, b: number, before: Place, now: Place, to: number[], dt: number): void {
  const at = _joints.push(joint) - 1;
  const scale = (axis: number) => axis < 3 ? 1 : DEGREE;
  // An angle goes on from where it was, so that it can't jump from one end to the other
  for (let k = 3; k < 6; k++) now.at[k] = before.at[k] + turnTo(before.at[k], now.at[k]);

  for (const limit of joint.limits ?? []) {
    const { max = Infinity, stiffness, damping = 0 } = limit, min = readLeast(limit);
    for (const axis of readAxes(limit)) {
      const low = min * scale(axis), high = max * scale(axis), is = now.at[axis], was = before.at[axis];
      const isSoft = stiffness !== undefined && stiffness < Infinity;
      for (const kind of low === high ? [LOW] : [LOW, HIGH]) {
        const end = kind === LOW ? low : high;
        if (!Number.isFinite(end)) continue;
        // Far within its range it needs no row
        const past = kind === LOW ? is < end : is > end;
        if (low !== high && !past) continue;
        const r = addRow(at, axis, kind, a, b, now, to);
        if (_rows[r + A_MASS] === 0) continue;
        if (low !== high) _rows[r + (kind === LOW ? A_LEAST : A_MOST)] = 0;
        if (isSoft) soften(r, is - end, 0, stiffness, damping, dt);
        else {
          // Up to its end, or no farther past it than it was: `repairRows` sees to the rest
          const aim = low === high ? was : kind === LOW ? Math.min(was, end) : Math.max(was, end);
          _rows[r + A_GOAL] = rowSpeed(r) + (aim - is) / dt;
        }
      }
    }
  }
  for (const { type, axis: k, mode, maxForce = Infinity, positionTarget = 0, velocityTarget = 0, stiffness, damping } of joint.drives ?? []) {
    const axis = type === "angular" ? k + 3 : k, r = addRow(at, axis, DRIVE, a, b, now, to), mass = _rows[r + A_MASS];
    if (mass === 0) continue;
    const target = positionTarget * scale(axis), by = mode === "acceleration" ? mass : 1;
    const off = axis < 3 ? now.at[axis] - target : turnTo(target, now.at[axis]);
    if (stiffness === undefined && damping === undefined) _rows[r + A_GOAL] = velocityTarget * scale(axis);
    else soften(r, off, velocityTarget * scale(axis), (stiffness ?? 0) * by, (damping ?? 0) * by, dt);
    _rows[r + A_MOST] = maxForce * dt;
    _rows[r + A_LEAST] = -maxForce * dt;
  }
}

/** Give every row what it was given in the last step, which is about what it needs in this one. */
export function recallRows(dt: number): void {
  for (let r = 0; r < _count * ROW; r += ROW) {
    const by = _joints[_rows[r + A_JOINT]].given?.[_rows[r + A_KEY]];
    if (by) giveRow(r, Math.max(_rows[r + A_LEAST], Math.min(_rows[r + A_MOST], by * dt)));
  }
}

/** The rows of one joint: where they start, how many, and what a unit impulse along each does to the speed of every other. */
interface Block { from: number; count: number; matrix: Float64Array }
let _blocks: Block[] = [];

/** What an impulse along row `s` changes the speed of row `r` by, which are of the same joint. */
function crossRows(r: number, s: number): number {
  const o = _rows, turned = dot3(o, r + A_TA, o, s + A_WA) + dot3(o, r + A_TB, o, s + A_WB);
  if (!o[r + A_LINEAR] || !o[s + A_LINEAR]) return turned;
  return turned + dot3(o, r, o, s) * (bodies[o[r + A_A] * BODY + B_INV] + bodies[o[r + A_B] * BODY + B_INV]);
}

/** Put the rows of each joint together, once all are taken in. Those that can't do anything are left out. */
export function closeRows(): void {
  _blocks = [];
  let kept = 0;
  for (let n = 0; n < _count; n++) {
    if (_rows[n * ROW + A_MASS] === 0) continue;
    if (kept !== n) _rows.copyWithin(kept * ROW, n * ROW, (n + 1) * ROW);
    kept++;
  }
  _count = kept;
  for (let from = 0, end = 0; from < _count; from = end) {
    for (end = from + 1; end < _count && _rows[end * ROW + A_JOINT] === _rows[from * ROW + A_JOINT];) end++;
    const count = end - from, matrix = new Float64Array(count * count);
    for (let i = 0; i < count; i++) {
      for (let k = 0; k <= i; k++) matrix[i * count + k] = matrix[k * count + i] = crossRows((from + i) * ROW, (from + k) * ROW);
      const own = matrix[i * count + i];
      // Two that want the same share it
      matrix[i * count + i] = own * (1 + 1e-9) + _rows[(from + i) * ROW + A_SOFT];
    }
    _blocks.push({ from, count, matrix });
  }
}

const _left = new Float64Array(JOINT_ROWS * JOINT_ROWS), _want = new Float64Array(JOINT_ROWS), _by = new Float64Array(JOINT_ROWS), _free = new Uint8Array(JOINT_ROWS);

/** Find the impulses `_by` that give the rows that are free the speeds `_want`. */
function solveFree({ count, matrix }: Block): void {
  const m = _left, x = _by;
  for (let i = 0; i < count; i++) {
    x[i] = _want[i];
    for (let k = 0; k < count; k++) m[i * count + k] = matrix[i * count + k];
  }
  // The matrix is the same across its diagonal and never less than nothing, so no row has to be chosen
  for (let i = 0; i < count; i++) {
    if (!_free[i]) continue;
    for (let j = i + 1; j < count; j++) {
      if (!_free[j]) continue;
      const by = m[j * count + i] / m[i * count + i];
      if (by === 0) continue;
      for (let k = i; k < count; k++) m[j * count + k] -= by * m[i * count + k];
      x[j] -= by * x[i];
    }
  }
  for (let i = count - 1; i >= 0; i--) {
    if (!_free[i]) { x[i] = 0; continue; }
    for (let k = i + 1; k < count; k++) if (_free[k]) x[i] -= m[i * count + k] * x[k];
    x[i] /= m[i * count + i];
  }
}

/** Solve all of a joint's rows at once. One that would give more than it may gives that, and the others are solved around it. Returns the most it changed the speed of any. */
function pullBlock(block: Block): number {
  const { from, count, matrix } = block, o = _rows;
  for (let i = 0; i < count; i++) {
    const r = (from + i) * ROW;
    _want[i] = o[r + A_GOAL] - rowSpeed(r) - o[r + A_SUM] * o[r + A_SOFT];
    _free[i] = 1;
  }
  let most = 0;
  for (let round = 0; round <= count; round++) {
    solveFree(block);
    let isBound = false;
    for (let i = 0; i < count; i++) {
      if (!_free[i]) continue;
      const r = (from + i) * ROW, sum = o[r + A_SUM], next = Math.max(o[r + A_LEAST], Math.min(o[r + A_MOST], sum + _by[i]));
      if (next === sum + _by[i]) continue;
      isBound = true;
      _free[i] = 0;
      const by = next - sum;
      giveRow(r, by);
      most = Math.max(most, Math.abs(by) / o[r + A_MASS]);
      for (let k = 0; k < count; k++) _want[k] -= matrix[k * count + i] * by;
    }
    if (isBound) continue;
    for (let i = 0; i < count; i++) {
      if (!_free[i]) continue;
      const r = (from + i) * ROW;
      giveRow(r, _by[i]);
      most = Math.max(most, Math.abs(_by[i]) / o[r + A_MASS]);
    }
    break;
  }
  return most;
}

/** Go through every joint once. Returns the most it changed the speed of any row. */
export function pullRows(back: boolean): number {
  let most = 0;
  for (let n = 0; n < _blocks.length; n++) most = Math.max(most, pullBlock(_blocks[back ? _blocks.length - 1 - n : n]));
  return most;
}

/** Note how fast every stiff row was solved to be, for it to go on with. */
export function holdRows(): void {
  const o = _rows;
  for (let r = 0; r < _count * ROW; r += ROW) {
    if (o[r + A_SOFT] > 0 || o[r + A_MASS] === 0 || o[r + A_KEY] % 3 === DRIVE) continue;
    const isLock = o[r + A_LEAST] < 0 && o[r + A_MOST] > 0;
    if (isLock || o[r + A_SUM] !== 0) o[r + A_GOAL] = rowSpeed(r);
    else o[r + A_LEAST] = o[r + A_MOST] = 0;
  }
}

/** Keep what every row was given for the next step. */
export function rememberRows(dt: number): void {
  for (const joint of _joints) joint.given = new Array(JOINT_ROWS).fill(0);
  for (let r = 0; r < _count * ROW; r += ROW) _joints[_rows[r + A_JOINT]].given![_rows[r + A_KEY]] = _rows[r + A_SUM] / dt;
}

/** Take in the stiff limits of a joint anew, to move its bodies by what they are off. Returns the most that is. */
export function addRepairRows(joint: AxisJoint, a: number, b: number, now: Place, to: number[]): number {
  const at = _joints.push(joint) - 1;
  let most = 0;
  for (const limit of joint.limits ?? []) {
    const { max = Infinity, stiffness = Infinity } = limit, min = readLeast(limit);
    if (stiffness < Infinity) continue;
    for (const axis of readAxes(limit)) {
      const by = axis < 3 ? 1 : DEGREE, is = now.at[axis], off = is < min * by ? min * by - is : is > max * by ? max * by - is : 0;
      if (off === 0 && min !== max) continue;
      const r = addRow(at, axis, LOW, a, b, now, to);
      _rows[r + A_GOAL] = off;
      most = Math.max(most, Math.abs(off));
    }
  }
  return most;
}

/** Say what is wrong with the limits and drives of a joint, if anything is. */
export function checkAxes(limits: JointLimit[], drives: JointDrive[]): void {
  const isAxis = (k: unknown) => k === 0 || k === 1 || k === 2, taken = new Set<string>();
  for (const { linearAxes, angularAxes, min, max } of limits) {
    if (!linearAxes === !angularAxes) throw new Error("A joint's limit needs either `linearAxes` or `angularAxes`");
    const axes = linearAxes ?? angularAxes!;
    if (!axes.every(isAxis)) throw new Error(`A joint's limit has axes 0, 1 and 2, got ${JSON.stringify(axes)}`);
    if (min !== undefined && max !== undefined && min > max) throw new Error(`A joint's limit has its \`min\` ${min} above its \`max\` ${max}`);
    // A round range over several axes at once is something else than one for each
    if (axes.length > 1 && !(max === 0 && (min ?? 0) === 0)) throw new Error("A joint's limit over several axes can only hold them at 0: give each axis its own `min` and `max`");
    for (const k of axes) {
      const key = `${linearAxes ? "linear" : "angular"} ${k}`;
      if (taken.has(key)) throw new Error(`A joint has two limits for its ${key} axis`);
      taken.add(key);
    }
  }
  taken.clear();
  for (const { type, axis } of drives) {
    if (type !== "linear" && type !== "angular") throw new Error(`A joint's drive is "linear" or "angular", got ${JSON.stringify(type)}`);
    if (!isAxis(axis)) throw new Error(`A joint's drive has an axis 0, 1 or 2, got ${JSON.stringify(axis)}`);
    if (taken.has(`${type} ${axis}`)) throw new Error(`A joint has two drives for its ${type} axis ${axis}`);
    taken.add(`${type} ${axis}`);
  }
}

const limitKey = ({ linearAxes, angularAxes }: JointLimit): string => `${linearAxes ? "linear" : "angular"} ${linearAxes ?? angularAxes}`;
const driveKey = ({ type, axis }: JointDrive): string => `${type} ${axis}`;

/** A limit or a drive as it is changed, which may say to take it away. */
type Change<T> = T & { remove?: boolean };

/** `old` with each of `given` put over the one with its key or after them, or with that one gone. */
function merge<T extends object>(old: T[] = [], given: Change<T>[] = [], key: (of: T) => string): T[] {
  const all = new Map(old.map(of => [key(of), of]));
  for (const { remove, ...of } of given) {
    const change = of as unknown as T, at = key(change);
    if (remove === true) all.delete(at);
    else all.set(at, { ...all.get(at), ...change });
  }
  return [...all.values()];
}

/** The limits and drives of a joint once those that are given are changed: a limit by its axes and a drive by its type and axis. */
export function changeAxes(joint: AxisJoint, limits: Change<JointLimit>[] = [], drives: Change<JointDrive>[] = []): Pick<AxisJoint, "limits" | "drives"> {
  const stays = ({ remove }: { remove?: boolean }) => remove !== true;
  checkAxes(limits.filter(stays), drives.filter(stays));
  const next = { limits: merge(joint.limits, limits, limitKey), drives: merge(joint.drives, drives, driveKey) };
  checkAxes(next.limits, next.drives);
  return next;
}
