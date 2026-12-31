/**
 * Where two solids touch. How deep they overlap says how to part them; what they do to
 * each other's spin depends on where: a box that lies on its side is held up along it,
 * and one that lands on a corner tips over. Each solid gives the face, side or point it
 * meets the other with, and they touch where the two cover each other.
 */
import { addSupport, endLength, put3, type Solid, type Touch } from "./shapes.js";

/** A place two solids touch: the way from A to B there, and how deep they overlap. Less than nothing is how far apart. */
export interface ContactPoint { x: number; y: number; z: number; nx: number; ny: number; nz: number; depth: number }

/** The most points two solids are held by: enough for one to lie flat. */
const MOST = 4;
/** How far apart, of the smaller solid's size, two sides still count as touching. */
const NEAR = 0.04;
/** How much a capsule may point toward what it lies on. */
const LYING = 0.3;
/** The corners a round face is given. */
const ROUND = 8;

let _fa = new Float64Array(ROUND * 3), _fb = new Float64Array(ROUND * 3);
let _clip = new Float64Array(ROUND * 12), _next = new Float64Array(ROUND * 12);
const _far = new Float64Array(3);

/** Write to `out` as point `i` one of the solid's own, in the world. */
function own(s: Solid, out: Float64Array, i: number, x: number, y: number, z: number): void {
  const m = s.axes;
  for (let k = 0; k < 3; k++) out[i * 3 + k] = s.center[k] + m[k] * x + m[k + 3] * y + m[k + 6] * z;
}

/** Write to `out` the corners of the face, side or point a solid has the most toward (dx, dy, dz). Returns how many. */
function readFace(s: Solid, dx: number, dy: number, dz: number, out: Float64Array): number {
  if (s.kind === "face") {
    for (let i = 0; i < 9; i++) out[i] = s.corners[i] + s.center[i % 3];
    return 3;
  }
  const m = s.axes, h = s.half, hx = h[0], hy = h[1], hz = h[2];
  const lx = m[0] * dx + m[1] * dy + m[2] * dz;
  const ly = m[3] * dx + m[4] * dy + m[5] * dz;
  const lz = m[6] * dx + m[7] * dy + m[8] * dz;
  const z = lz < 0 ? -hz : hz;

  switch (s.kind) {
    case "sphere":
      put3(out, 0, s.center);
      addSupport(s, dx, dy, dz, 1, out);
      return 1;
    case "capsule": {
      const line = hz - endLength(h);
      put3(out, 0, s.center);
      addSupport(s, dx, dy, dz, 1, out);
      // It lies on all its length unless it is well off flat
      if (line === 0 || Math.abs(lz) > LYING) return 1;
      for (let k = 0; k < 3; k++) out[k + 3] = out[k] - m[k + 6] * line * (lz < 0 ? -2 : 2);
      return 2;
    }
    case "cylinder":
    case "cone": {
      const cone = s.kind === "cone", around = Math.sqrt(lx * lx + ly * ly);
      const r = Math.max(hx, hy), slope = Math.sqrt(4 * hz * hz + r * r) || 1;
      const side = cone ? (2 * hz * around + r * lz) / slope : around;
      // Its corners start from its lowest point, so it stands and rolls on that one
      const turn = around > 1e-9 ? Math.atan2(hy * ly, hx * lx) : 0;
      if ((cone ? -lz : Math.abs(lz)) > side) {
        for (let i = 0; i < ROUND; i++) {
          const a = turn + i * 2 * Math.PI / ROUND;
          own(s, out, i, hx * Math.cos(a), hy * Math.sin(a), cone ? -hz : z);
        }
        return ROUND;
      }
      const x = hx * Math.cos(turn), y = hy * Math.sin(turn);
      own(s, out, 0, x, y, -hz);
      if (cone) own(s, out, 1, 0, 0, hz);
      else own(s, out, 1, x, y, hz);
      return 2;
    }
    case "ramp": {
      const slope = Math.hypot(hy, hz) || 1, up = (hz * ly + hy * lz) / slope;
      const most = Math.max(Math.abs(lx), -ly, -lz, up);
      if (most === up) {
        own(s, out, 0, -hx, -hy, hz); own(s, out, 1, hx, -hy, hz); own(s, out, 2, hx, hy, -hz); own(s, out, 3, -hx, hy, -hz);
        return 4;
      }
      if (most === -lz) break;
      if (most === -ly) {
        own(s, out, 0, -hx, -hy, -hz); own(s, out, 1, hx, -hy, -hz); own(s, out, 2, hx, -hy, hz); own(s, out, 3, -hx, -hy, hz);
        return 4;
      }
      const x = lx < 0 ? -hx : hx;
      own(s, out, 0, x, -hy, -hz); own(s, out, 1, x, hy, -hz); own(s, out, 2, x, -hy, hz);
      return 3;
    }
    case "triangle": {
      const slope = Math.sqrt(4 * hy * hy + hx * hx) || 1, side = (2 * hy * Math.abs(lx) - hx * ly) / slope;
      if (Math.abs(lz) >= Math.max(side, ly)) {
        own(s, out, 0, 0, -hy, z); own(s, out, 1, hx, hy, z); own(s, out, 2, -hx, hy, z);
        return 3;
      }
      const x = lx < 0 ? -hx : hx, from = ly > side ? -x : 0, y = ly > side ? hy : -hy;
      own(s, out, 0, from, y, -hz); own(s, out, 1, x, hy, -hz); own(s, out, 2, x, hy, hz); own(s, out, 3, from, y, hz);
      return 4;
    }
  }

  // The side of a box, or the bottom of a ramp
  const ax = Math.abs(lx), ay = Math.abs(ly), az = Math.abs(lz);
  if (s.kind === "ramp" || (az >= ax && az >= ay)) {
    own(s, out, 0, -hx, -hy, z); own(s, out, 1, hx, -hy, z); own(s, out, 2, hx, hy, z); own(s, out, 3, -hx, hy, z);
  } else if (ax >= ay) {
    const x = lx < 0 ? -hx : hx;
    own(s, out, 0, x, -hy, -hz); own(s, out, 1, x, hy, -hz); own(s, out, 2, x, hy, hz); own(s, out, 3, x, -hy, hz);
  } else {
    const y = ly < 0 ? -hy : hy;
    own(s, out, 0, -hx, y, -hz); own(s, out, 1, hx, y, -hz); own(s, out, 2, hx, y, hz); own(s, out, 3, -hx, y, hz);
  }
  return 4;
}

const _corners = new Float64Array(24);

/** As `readFace`, for the outline a solid has in the xy plane: a side of two corners, or a point. */
function readEdge(s: Solid, dx: number, dy: number, out: Float64Array): number {
  put3(_far, 0, s.center);
  addSupport(s, dx, dy, 0, 1, _far);
  put3(out, 0, _far);
  if (s.kind === "sphere" || s.kind === "cylinder" || s.kind === "capsule" || s.kind === "cone") return 1;
  const h = s.half, hx = h[0], hy = h[1], hz = h[2];
  let count = 0;
  for (const z of [-hz, hz]) {
    if (s.kind === "triangle") {
      own(s, _corners, count++, 0, -hy, z); own(s, _corners, count++, hx, hy, z); own(s, _corners, count++, -hx, hy, z);
      continue;
    }
    for (const y of s.kind === "ramp" && z > 0 ? [-hy] : [-hy, hy]) {
      own(s, _corners, count++, -hx, y, z); own(s, _corners, count++, hx, y, z);
    }
  }
  // The corner that falls back the least from the farthest one is along the same side
  const size = hx + hy + hz;
  let least = Infinity;
  for (let i = 0; i < count * 3; i += 3) {
    const x = _corners[i] - _far[0], y = _corners[i + 1] - _far[1];
    const along = Math.abs(y * dx - x * dy), back = -(x * dx + y * dy);
    if (along < 1e-6 * size) continue;
    const fall = back / along - 1e-9 * along / size;
    if (fall < least) { least = fall; out[3] = _corners[i]; out[4] = _corners[i + 1]; out[5] = _corners[i + 2]; }
  }
  return least === Infinity ? 1 : 2;
}

let _out: ContactPoint[] = [];
let _touch: Touch;

const add = (x: number, y: number, z: number, depth: number): void => {
  const { nx, ny, nz } = _touch;
  _out.push({ x, y, z, nx, ny, nz, depth: Math.min(depth, _touch.depth) });
};

/** Add the point of a solid that is farthest into the other, `way` being 1 for A and -1 for B. */
function addFarthest(s: Solid, way: number, plane: boolean): void {
  const { nx, ny, nz, depth } = _touch, half = way * depth / 2;
  put3(_far, 0, s.center);
  addSupport(s, nx * way, ny * way, plane ? 0 : nz * way, 1, _far);
  add(_far[0] - nx * half, _far[1] - ny * half, _far[2] - nz * half, depth);
}

/** Add to `out` where A and B touch, which they do as `touch` says. `plane` compares their outlines in the xy plane. */
export function addPoints(a: Solid, b: Solid, touch: Touch, plane: boolean, out: ContactPoint[]): void {
  _out = out; _touch = touch;
  const from = out.length, { nx, ny, nz } = touch;
  const reachA = Math.max(a.half[0], a.half[1], plane ? 0 : a.half[2]) || Infinity;
  const reachB = Math.max(b.half[0], b.half[1], plane ? 0 : b.half[2]) || Infinity;
  const near = -NEAR * Math.min(reachA, reachB);

  if (plane) {
    const na = readEdge(a, nx, ny, _fa), nb = readEdge(b, -nx, -ny, _fb);
    if (na === 1) { addFarthest(a, 1, true); return; }
    if (nb === 1) { addFarthest(b, -1, true); return; }
    overlapSides(-ny, nx, 0, near);
  } else {
    const na = readFace(a, nx, ny, nz, _fa), nb = readFace(b, -nx, -ny, -nz, _fb);
    if (na === 1) { addFarthest(a, 1, false); return; }
    if (nb === 1) { addFarthest(b, -1, false); return; }
    if (nb > 2) overlapFaces(_fa, na, _fb, nb, 1, near);
    else if (na > 2) overlapFaces(_fb, nb, _fa, na, -1, near);
    else crossSides(near);
  }
  if (out.length === from) addFarthest(reachA < reachB ? a : b, reachA < reachB ? 1 : -1, plane);
  else thin(out, from);
}

/** Where two sides cover each other along the unit vector (tx, ty, tz). */
function overlapSides(tx: number, ty: number, tz: number, near: number): void {
  const { nx, ny, nz } = _touch, a = _fa, b = _fb;
  const along = (f: Float64Array, i: number) => f[i] * tx + f[i + 1] * ty + f[i + 2] * tz;
  const height = (f: Float64Array, i: number) => f[i] * nx + f[i + 1] * ny + f[i + 2] * nz;
  const a0 = along(a, 0), a1 = along(a, 3), b0 = along(b, 0), b1 = along(b, 3);
  const low = Math.max(Math.min(a0, a1), Math.min(b0, b1)), high = Math.min(Math.max(a0, a1), Math.max(b0, b1));
  if (high < low || a0 === a1 || b0 === b1) return;
  for (const t of high > low ? [low, high] : [low]) {
    const pa = (t - a0) / (a1 - a0), pb = (t - b0) / (b1 - b0);
    const ha = height(a, 0) + (height(a, 3) - height(a, 0)) * pa, hb = height(b, 0) + (height(b, 3) - height(b, 0)) * pb;
    if (ha - hb < near) continue;
    const back = (ha - hb) / 2;
    add(a[0] + (a[3] - a[0]) * pa - nx * back, a[1] + (a[4] - a[1]) * pa - ny * back, a[2] + (a[5] - a[2]) * pa - nz * back, ha - hb);
  }
}

/** As `overlapSides` for two sides in space, which cross at a point unless they lie the same way. */
function crossSides(near: number): void {
  const { nx, ny, nz, depth } = _touch, a = _fa, b = _fb;
  const flat = (f: Float64Array) => {
    const x = f[3] - f[0], y = f[4] - f[1], z = f[5] - f[2], up = x * nx + y * ny + z * nz;
    return [x - up * nx, y - up * ny, z - up * nz];
  };
  const u = flat(a), v = flat(b), lu = Math.hypot(...u), lv = Math.hypot(...v);
  if (lu === 0 || lv === 0) return;
  const cross = (p: number[], q: number[]) => (p[1] * q[2] - p[2] * q[1]) * nx + (p[2] * q[0] - p[0] * q[2]) * ny + (p[0] * q[1] - p[1] * q[0]) * nz;
  const turn = cross(u, v);
  if (Math.abs(turn) < 0.05 * lu * lv) { overlapSides(u[0] / lu, u[1] / lu, u[2] / lu, near); return; }
  const t = Math.max(0, Math.min(1, cross([b[0] - a[0], b[1] - a[1], b[2] - a[2]], v) / turn));
  const half = depth / 2;
  add(a[0] + (a[3] - a[0]) * t - nx * half, a[1] + (a[4] - a[1]) * t - ny * half, a[2] + (a[5] - a[2]) * t - nz * half, depth);
}

/** The part of `face`, of A when `way` is 1 and B when -1, that covers the other's `onto`, which has an area. */
function overlapFaces(face: Float64Array, count: number, onto: Float64Array, sides: number, way: number, near: number): void {
  const { nx, ny, nz } = _touch;
  // The way the other face looks, from its corners all round
  let fx = 0, fy = 0, fz = 0;
  for (let i = 1; i + 1 < sides; i++) {
    const p = i * 3, q = p + 3;
    const ux = onto[p] - onto[0], uy = onto[p + 1] - onto[1], uz = onto[p + 2] - onto[2];
    const vx = onto[q] - onto[0], vy = onto[q + 1] - onto[1], vz = onto[q + 2] - onto[2];
    fx += uy * vz - uz * vy; fy += uz * vx - ux * vz; fz += ux * vy - uy * vx;
  }
  const len = Math.sqrt(fx * fx + fy * fy + fz * fz), facing = fx * nx + fy * ny + fz * nz;
  if (len === 0 || Math.abs(facing) < 0.05 * len) return; // seen from its edge
  const round = Math.sign(facing);

  _clip.set(face.subarray(0, count * 3));
  for (let i = 0; i < sides && count > 0; i++) {
    const p = i * 3, q = ((i + 1) % sides) * 3;
    const ex = (onto[q] - onto[p]) * round, ey = (onto[q + 1] - onto[p + 1]) * round, ez = (onto[q + 2] - onto[p + 2]) * round;
    // Inside is to the left of the side, seen against the normal
    const sx = ny * ez - nz * ey, sy = nz * ex - nx * ez, sz = nx * ey - ny * ex;
    const inside = (j: number) => (_clip[j] - onto[p]) * sx + (_clip[j + 1] - onto[p + 1]) * sy + (_clip[j + 2] - onto[p + 2]) * sz;
    let kept = 0;
    for (let j = 0; j < count; j++) {
      const c = j * 3, n = ((j + 1) % count) * 3, here = inside(c), there = inside(n);
      if (here >= 0) { _next[kept] = _clip[c]; _next[kept + 1] = _clip[c + 1]; _next[kept + 2] = _clip[c + 2]; kept += 3; }
      if ((here > 0 && there < 0) || (here < 0 && there > 0)) {
        if (count === 2 && j === 1) continue; // a side is no loop
        const t = here / (here - there);
        for (let k = 0; k < 3; k++) _next[kept + k] = _clip[c + k] + (_clip[n + k] - _clip[c + k]) * t;
        kept += 3;
      }
    }
    count = kept / 3;
    [_clip, _next] = [_next, _clip];
  }

  for (let j = 0; j < count * 3; j += 3) {
    const x = _clip[j], y = _clip[j + 1], z = _clip[j + 2];
    const depth = way * ((x - onto[0]) * fx + (y - onto[1]) * fy + (z - onto[2]) * fz) / facing;
    if (depth < near) continue;
    const back = way * depth / 2;
    add(x - nx * back, y - ny * back, z - nz * back, depth);
  }
}

/** Keep of the points from `from` on the few that hold as much as all: the deepest one, and those that reach farthest around it. */
export function thin(points: ContactPoint[], from: number): void {
  if (points.length - from <= MOST) return;
  const all = points.splice(from), { nx, ny, nz } = all[0];
  const take = (worth: (p: ContactPoint) => number): ContactPoint => {
    let best = 0, most = -Infinity;
    for (let i = 0; i < all.length; i++) {
      const w = worth(all[i]);
      if (w > most) { most = w; best = i; }
    }
    const [taken] = all.splice(best, 1);
    points.push(taken);
    return taken;
  };
  const a = take(p => p.depth);
  const b = take(p => (p.x - a.x) ** 2 + (p.y - a.y) ** 2 + (p.z - a.z) ** 2);
  const ux = b.x - a.x, uy = b.y - a.y, uz = b.z - a.z;
  const side = (p: ContactPoint) => {
    const x = p.x - a.x, y = p.y - a.y, z = p.z - a.z;
    return (uy * z - uz * y) * nx + (uz * x - ux * z) * ny + (ux * y - uy * x) * nz;
  };
  const c = take(p => Math.abs(side(p))), other = -Math.sign(side(c));
  take(p => side(p) * other);
}

/** Add where a solid reaches past `end` along axis `k` of the world, its high end when `way` is 1 and its low one when -1. */
export function addEdgePoints(s: Solid, k: number, way: number, end: number, plane: boolean, out: ContactPoint[]): void {
  const nx = k === 0 ? way : 0, ny = k === 1 ? way : 0, nz = k === 2 ? way : 0;
  const count = plane ? readEdge(s, nx, ny, _fa) : readFace(s, nx, ny, nz, _fa);
  const near = -NEAR * Math.max(s.half[0], s.half[1], plane ? 0 : s.half[2]), from = out.length;
  for (let i = 0; i < count * 3; i += 3) {
    const depth = way * (_fa[i + k] - end);
    if (depth >= near) out.push({ x: _fa[i], y: _fa[i + 1], z: _fa[i + 2], nx, ny, nz, depth });
  }
  thin(out, from);
}
