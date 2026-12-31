/**
 * What a trigger with a `density`, as a lake, does to the bodies in it: it carries them by as much of it as they
 * take the place of, slows them by the side they turn to it, and calms their bobbing.
 *
 * A solid is taken as blocks, each in it from its bottom up to where the surface is, so what goes in deeper is
 * carried by more, little by little, and what leans is righted by the side that is in deeper.
 */
import { EntityStore, MOTION, M_DENSITY } from "./EntityStore.js";
import type { Contact } from "./nodes/Physics.js";
import {
  bodies, BODY, B_GRIP, B_INV, B_TURN, B_V, B_W, B_X, isAwake, pushAt, readVolume, useBody,
} from "./bodies.js";
import { readVelocity } from "./family.js";
import { rayBody, type BodyHit } from "./Raycast.js";
import { groupBodies } from "./sleep.js";
import { makeSolid, readBounds, readSolid, type Solid } from "./shapes.js";

/** How many blocks a solid is taken as along each of its axes. */
const BLOCKS = 3;
/** How much of what a body has to push away as it goes a side holds up, 1 for all of it. */
const DRAG = 1;
/** How much of its speed a body loses in a second that has its own mass of it to push away: by the waves it makes at the surface going up and down, by turning, and by going along. */
const CALM_UP = 3, CALM_TURN = 1.5, CALM_ALONG = 0.2;

const _solid = makeSolid(), _box = new Float64Array(6), _hit: BodyHit = { t: 0, nx: 0, ny: 0, nz: 0 };
const _flow = new Float64Array(3), _arm = new Float64Array(3), _low = new Float64Array(3);

/** How much is in it of a solid: the volume and its middle, how large the surface is that it cuts, and what part of all it could cut that is. */
interface Sunk { volume: number; of: number; middle: number[]; surface: number; cut: number }

/** Whether a point is in a solid that is 1 long each way from its center. */
function isIn(kind: Solid["kind"], x: number, y: number, z: number): boolean {
  switch (kind) {
    case "sphere": return x * x + y * y + z * z <= 1;
    case "cylinder": case "capsule": return x * x + y * y <= 1;
    case "cone": return Math.hypot(x, y) <= (1 - z) / 2 + 1 / BLOCKS;
    case "ramp": return y + z <= 1e-9;
    case "triangle": return Math.abs(x) <= (y + 1) / 2;
    default: return true;
  }
}

/** How far along the unit vector (x, y, z) from the origin `trigger` is met on the straight line through a point, coming from the farther end of it, or NaN. */
function findSurface(store: EntityStore, trigger: number, p: ArrayLike<number>, x: number, y: number, z: number, flat: boolean): number {
  let end = 0;
  for (let k = 0; k < 3; k++) { const way = k === 0 ? x : k === 1 ? y : z; if (way !== 0) end += way * (way > 0 ? _box[k + 3] : _box[k]); }
  const from = end - (p[0] * x + p[1] * y + p[2] * z) + 1;
  return rayBody(store, trigger, p[0] + x * from, p[1] + y * from, flat ? NaN : p[2] + z * from, -x, -y, -z, Infinity, _hit) ? end + 1 - _hit.t : NaN;
}

function findSunk(store: EntityStore, trigger: number, s: Solid, up: number[]): Sunk {
  const { half: h, axes: m, center: c } = s, layers = s.flat ? 1 : BLOCKS, sunk: Sunk = { volume: 0, of: 0, middle: [0, 0, 0], surface: 0, cut: 0 };
  readBounds(store, trigger, _box);
  let tall = 0;
  for (let k = 0; k < (s.flat ? 2 : 3); k++) tall += Math.abs(m[k * 3] * up[0] + m[k * 3 + 1] * up[1] + m[k * 3 + 2] * up[2]) * h[k] / BLOCKS;
  const step = (i: number, count: number) => count === 1 ? 0 : (2 * i + 1) / count - 1;
  let count = 0;
  for (let i = 0; i < BLOCKS; i++) for (let j = 0; j < BLOCKS; j++) for (let l = 0; l < layers; l++) {
    const x = step(i, BLOCKS), y = step(j, BLOCKS), z = step(l, layers);
    if (!isIn(s.kind, x, y, z)) continue;
    count++;
    for (let k = 0; k < 3; k++) _low[k] = c[k] + m[k] * h[0] * x + m[k + 3] * h[1] * y + m[k + 6] * h[2] * z;
    const top = findSurface(store, trigger, _low, up[0], up[1], up[2], s.flat);
    if (top !== top) continue;
    const bottom = -findSurface(store, trigger, _low, -up[0], -up[1], -up[2], s.flat), at = _low[0] * up[0] + _low[1] * up[1] + _low[2] * up[2];
    const low = Math.max(at - tall, bottom === bottom ? bottom : -Infinity), high = Math.min(at + tall, top), share = (high - low) / (2 * tall);
    if (!(share > 0)) continue;
    sunk.volume += share;
    for (let k = 0; k < 3; k++) sunk.middle[k] += share * (_low[k] + up[k] * ((low + high) / 2 - at));
    if (top < at + tall) sunk.surface++;
  }
  // One without depth takes up what it covers
  const depth = h[2];
  if (s.flat) h[2] = 0.5;
  sunk.of = readVolume(s);
  h[2] = depth;
  for (let k = 0; k < 3; k++) sunk.middle[k] /= sunk.volume || 1;
  sunk.volume *= sunk.of / count;
  sunk.cut = Math.min(1, sunk.surface * BLOCKS / count);
  sunk.surface *= sunk.of / count / (2 * tall);
  return sunk;
}

/** How easily a body is moved along a unit vector, pushed `_arm` from its center. */
function easeAt(body: number, x: number, y: number, z: number): number {
  const o = bodies, t = body * BODY + B_TURN, [rx, ry, rz] = _arm;
  const a = ry * z - rz * y, b = rz * x - rx * z, c = rx * y - ry * x;
  return o[body * BODY + B_INV] + a * (o[t] * a + o[t + 1] * b + o[t + 2] * c) + b * (o[t + 1] * a + o[t + 3] * b + o[t + 4] * c) + c * (o[t + 2] * a + o[t + 4] * b + o[t + 5] * c);
}

/** How fast a body goes along a unit vector where `_arm` is, against what it is in. */
function speedAt(body: number, x: number, y: number, z: number): number {
  const v = body * BODY + B_V, w = body * BODY + B_W, o = bodies, [rx, ry, rz] = _arm;
  return (o[v] + o[w + 1] * rz - o[w + 2] * ry - _flow[0]) * x + (o[v + 1] + o[w + 2] * rx - o[w] * rz - _flow[1]) * y + (o[v + 2] + o[w] * ry - o[w + 1] * rx - _flow[2]) * z;
}

/** Push the bodies of a step that are in something with a `density`, under this gravity. Returns whether any was. */
export function floatBodies(store: EntityStore, contacts: Contact[], [gx, gy, gz = 0]: readonly number[], dt: number): boolean {
  const g = Math.hypot(gx, gy, gz), up = g > 0 ? [-gx / g, -gy / g, -gz / g] : [0, 1, 0];
  let any = false;
  for (const { slotA, slotB, trigger } of contacts) {
    if (!trigger) continue;
    for (const [water, slot] of [[slotA, slotB], [slotB, slotA]]) {
      const density = store.motion[water * MOTION + M_DENSITY];
      if (!(density > 0) || store.motion[slot * MOTION + M_DENSITY] > 0) continue;
      const body = useBody(store, slot);
      if (body === 0 || !isAwake(store, body)) continue;
      const s = readSolid(store, slot, _solid), sunk = findSunk(store, water, s, up);
      if (sunk.volume === 0) continue;
      any = true;
      readVelocity(store, water, _flow);
      // It rests on it
      groupBodies(body, useBody(store, water));
      floatOne(body, s, sunk, density, g, up, dt);
    }
  }
  return any;
}

function floatOne(body: number, s: Solid, { volume, of, middle, surface, cut }: Sunk, density: number, g: number, up: number[], dt: number): void {
  const o = bodies, i = body * BODY, inv = o[i + B_INV], { half: h, axes: m } = s, thick = s.flat ? 0.5 : h[2];
  for (let k = 0; k < 3; k++) _arm[k] = middle[k] - o[i + B_X + k];
  const share = volume / of, own = density * volume * inv;
  const push = (x: number, y: number, z: number, by: number) => pushAt(body, x, y, z, _arm, by);

  // Up, as a spring that is as stiff as the surface it cuts is large, solved for the speed it ends with: a leaf would jump out otherwise
  if (g > 0) {
    const ease = easeAt(body, up[0], up[1], up[2]), rise = speedAt(body, up[0], up[1], up[2]), stiff = density * g * surface * dt * dt * ease, calmed = CALM_UP * cut * own * dt;
    push(up[0], up[1], up[2], (density * g * volume * dt - (stiff + calmed) / ease * rise) / (1 + stiff + calmed));
  }

  // Against the way it goes, by each pair of its sides. One that is driven along an axis goes on as it is told to
  const goes = (x: number, y: number, z: number) => x * x * o[i + B_GRIP] + y * y * o[i + B_GRIP + 1] + z * z * o[i + B_GRIP + 2] > 0.999 * inv;
  const size = [h[0], h[1], thick];
  for (let k = 0; k < (s.flat ? 2 : 3); k++) {
    const x = m[k * 3], y = m[k * 3 + 1], z = m[k * 3 + 2], speed = speedAt(body, x, y, z), ease = easeAt(body, x, y, z);
    const side = 4 * size[(k + 1) % 3] * size[(k + 2) % 3] * share;
    const slowed = DRAG / 2 * density * side * Math.abs(speed) * dt * ease + CALM_ALONG * own * dt;
    if (goes(x, y, z)) push(x, y, z, -speed / ease * slowed / (1 + slowed));
  }
  for (let k = s.flat ? 2 : 0; k < 3; k++) {
    const x = m[k * 3], y = m[k * 3 + 1], z = m[k * 3 + 2], t = i + B_TURN, a = size[(k + 1) % 3], b = size[(k + 2) % 3];
    const ease = x * (o[t] * x + 2 * o[t + 1] * y + 2 * o[t + 2] * z) + y * (o[t + 3] * y + 2 * o[t + 4] * z) + z * o[t + 5] * z;
    if (!(ease > 0)) continue;
    const spin = o[i + B_W] * x + o[i + B_W + 1] * y + o[i + B_W + 2] * z;
    const slowed = DRAG / 2 * density * share * size[k] * (a ** 4 + b ** 4) * Math.abs(spin) * dt * ease + CALM_TURN * own * dt, by = -spin * slowed / (1 + slowed);
    o[i + B_W] += x * by; o[i + B_W + 1] += y * by; o[i + B_W + 2] += z * by;
  }
}
