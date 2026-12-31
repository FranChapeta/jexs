/**
 * What an entity is in space, whatever its type and however it is turned: the solid
 * it is drawn as, where it is drawn. Collisions, sweeps and rays all read it here.
 *
 * A solid is known by its farthest point in a direction (`support`), which is all that
 * GJK needs to tell how far apart two of them are, and EPA how deep they overlap.
 */
import {
  EntityStore, STRIDE,
  F_SZ, F_QX, F_QY, F_QZ, F_QW,
  SHAPE_CIRCLE, SHAPE_RAMP, SHAPE_SPHERE, SHAPE_CONE, SHAPE_CAPSULE,
} from "./EntityStore.js";

/** The depth a flat entity has against one with depth. */
export const FLAT_DEPTH = 0.01;

/**
 * A solid's geometry, within its box and along its own axes:
 * - `cylinder` stands along z, and is a disc when flat
 * - `capsule` stands along z too, its ends round: as long as half its width, or as much of that as fits
 * - `cone` has its base at the bottom of z and its tip at the top
 * - `ramp` is as high as its box at the low end of y, down to nothing at the high end
 * - `triangle` lies flat, its tip at the low end of y and its base at the high end
 * - `face` is a triangle of a mesh, three points in space
 */
export type SolidKind = "box" | "cylinder" | "capsule" | "sphere" | "cone" | "ramp" | "triangle" | "face";

export interface Solid {
  kind: SolidKind;
  center: Float64Array;
  /** Half its size along each of its axes. */
  half: Float64Array;
  /** Its x, y and z axes, three numbers each. */
  axes: Float64Array;
  /** Whether the entity has no depth. */
  flat: boolean;
  /** The corners of a `face`, from its center. */
  corners: Float64Array;
}

export function makeSolid(kind: SolidKind = "box"): Solid {
  return {
    kind, flat: false,
    center: new Float64Array(3), half: new Float64Array(3),
    axes: new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]), corners: new Float64Array(9),
  };
}

/** Write the three numbers of `v` to `out`, from `at` on. For so few, `set` takes many times as long. */
export function put3(out: Float64Array, at: number, v: Float64Array): void {
  out[at] = v[0]; out[at + 1] = v[1]; out[at + 2] = v[2];
}

/** Write the axes a unit quaternion turns x, y and z to. */
function setAxes(m: Float64Array, qx: number, qy: number, qz: number, qw: number): void {
  // In 32 bits it is only about as long as 1, and the axes are to be exactly that
  const s = 2 / (qx * qx + qy * qy + qz * qz + qw * qw || 1), x2 = qx * s, y2 = qy * s, z2 = qz * s;
  const xx = qx * x2, xy = qx * y2, xz = qx * z2;
  const yy = qy * y2, yz = qy * z2, zz = qz * z2;
  const wx = qw * x2, wy = qw * y2, wz = qw * z2;
  m[0] = 1 - yy - zz; m[1] = xy + wz; m[2] = xz - wy;
  m[3] = xy - wz; m[4] = 1 - xx - zz; m[5] = yz + wx;
  m[6] = xz + wy; m[7] = yz - wx; m[8] = 1 - xx - yy;
}

/** Read into `out` the solid an entity is. A mesh is read as its box. */
export function readSolid(store: EntityStore, slot: number, out: Solid): Solid {
  const d = store.rows, b = slot * STRIDE;
  const shape = store.shapeType[slot], box = store.getSolidBox(slot), modelled = store.shapeIndex[slot] !== -1, thin = !modelled && box[5] === 0;
  // A solid shape stays one however thin a flat parent makes it
  out.flat = thin && (store.meshIndex[slot] !== -1 || store.ownNumbers(slot)[store.ownBase(slot) + F_SZ] === 0);
  for (let k = 0; k < 3; k++) {
    const size = box[k + 3];
    out.center[k] = box[k] + size / 2;
    out.half[k] = Math.abs(size) / 2;
  }
  setAxes(out.axes, d[b + F_QX], d[b + F_QY], d[b + F_QZ], d[b + F_QW]);
  if (modelled && store.shapes[store.shapeIndex[slot]].alongY) {
    // Its z axis is the y of its node, and its y the way back along z
    const { axes: m, half: h } = out, y = h[1];
    for (let k = 3; k < 6; k++) { const was = m[k]; m[k] = -m[k + 3]; m[k + 3] = was; }
    h[1] = h[2]; h[2] = y;
  }
  // One with no depth lies at the bottom of what it gets
  if (thin) {
    out.half[2] = FLAT_DEPTH / 2;
    for (let k = 0; k < 3; k++) out.center[k] += out.axes[6 + k] * FLAT_DEPTH / 2;
  }
  out.kind = readKind(shape, out.flat);
  return out;
}

/** The solid a shape is drawn as. */
export function readKind(shape: number, flat: boolean): SolidKind {
  switch (shape) {
    case SHAPE_CIRCLE: return "cylinder";
    case SHAPE_SPHERE: return flat ? "cylinder" : "sphere";
    case SHAPE_CAPSULE: return flat ? "cylinder" : "capsule";
    case SHAPE_CONE: return flat ? "triangle" : "cone";
    case SHAPE_RAMP: return flat ? "triangle" : "ramp";
    default: return "box";
  }
}

/** How long the round ends of a capsule of this half size are. */
export const endLength = (h: ArrayLike<number>): number => Math.min(Math.max(h[0], h[1]), h[2]);

// ─── Support ────────────────────────────────────────────────────────────────

/** Add to `out` `scale` times the solid's farthest point from its center toward (dx, dy, dz). */
export function addSupport(s: Solid, dx: number, dy: number, dz: number, scale: number, out: Float64Array): void {
  if (s.kind === "face") {
    const c = s.corners;
    let best = 0, most = -Infinity;
    for (let i = 0; i < 9; i += 3) {
      const along = c[i] * dx + c[i + 1] * dy + c[i + 2] * dz;
      if (along > most) { most = along; best = i; }
    }
    for (let k = 0; k < 3; k++) out[k] += c[best + k] * scale;
    return;
  }

  const m = s.axes, h = s.half, hx = h[0], hy = h[1], hz = h[2];
  const lx =m[0] * dx + m[1] * dy + m[2] * dz;
  const ly = m[3] * dx + m[4] * dy + m[5] * dz;
  const lz = m[6] * dx + m[7] * dy + m[8] * dz;
  let x = lx < 0 ? -hx : hx, y = ly < 0 ? -hy : hy, z = lz < 0 ? -hz : hz;

  switch (s.kind) {
    case "cylinder":
    case "cone": {
      const len = Math.sqrt(hx * hx * lx * lx + hy * hy * ly * ly);
      x = len > 0 ? hx * hx * lx / len : 0;
      y = len > 0 ? hy * hy * ly / len : 0;
      if (s.kind === "cone") {
        if (2 * hz * lz > len) x = y = 0;
        else z = -hz;
      }
      break;
    }
    case "capsule": {
      const end = endLength(h), len = Math.sqrt(hx * hx * lx * lx + hy * hy * ly * ly + end * end * lz * lz);
      x = len > 0 ? hx * hx * lx / len : 0;
      y = len > 0 ? hy * hy * ly / len : 0;
      z = (len > 0 ? end * end * lz / len : 0) + (lz < 0 ? end - hz : hz - end);
      break;
    }
    case "sphere": {
      const len = Math.sqrt(hx * hx * lx * lx + hy * hy * ly * ly + hz * hz * lz * lz);
      x = len > 0 ? hx * hx * lx / len : 0;
      y = len > 0 ? hy * hy * ly / len : 0;
      z = len > 0 ? hz * hz * lz / len : 0;
      break;
    }
    case "ramp":
      // Along the edge its top slopes down on, one end or the other
      if (lz <= 0 || hy * ly > hz * lz) z = -hz;
      else y = -hy;
      break;
    case "triangle":
      if (hx * Math.abs(lx) + 2 * hy * ly > 0) y = hy;
      else { x = 0; y = -hy; }
      break;
  }

  out[0] += (m[0] * x + m[3] * y + m[6] * z) * scale;
  out[1] += (m[1] * x + m[4] * y + m[7] * z) * scale;
  out[2] += (m[2] * x + m[5] * y + m[8] * z) * scale;
}

const _reach = new Float64Array(3);

const _boxes = makeSolid();

/** Write to `out`, from `at` on, the lowest x, y and z an entity takes up and then the highest. Returns whether it is flat. */
export function readBounds(store: EntityStore, slot: number, out: Float64Array, at = 0): boolean {
  return readSolidBounds(readSolid(store, slot, _boxes), out, at);
}

/** The same for a solid. */
export function readSolidBounds(s: Solid, out: Float64Array, at = 0): boolean {
  const m = s.axes, h = s.half;
  const upright = m[0] === 1 && m[4] === 1 && m[8] === 1;
  for (let k = 0; k < 3; k++) {
    let below: number, above: number;
    if (upright) {
      below = above = h[k]; // every shape fills its box
    } else if (s.kind === "box") {
      below = above = h[0] * Math.abs(m[k]) + h[1] * Math.abs(m[k + 3]) + h[2] * Math.abs(m[k + 6]);
    } else {
      const x = k === 0 ? 1 : 0, y = k === 1 ? 1 : 0, z = k === 2 ? 1 : 0;
      below = reachAlong(s, -x, -y, -z);
      above = reachAlong(s, x, y, z);
    }
    out[at + k] = s.center[k] - below;
    out[at + k + 3] = s.center[k] + above;
  }
  return s.flat;
}

/** How far the solid reaches from its center toward the unit vector (dx, dy, dz). */
export function reachAlong(s: Solid, dx: number, dy: number, dz: number): number {
  _reach[0] = _reach[1] = _reach[2] = 0;
  addSupport(s, dx, dy, dz, 1, _reach);
  return _reach[0] * dx + _reach[1] * dy + _reach[2] * dz;
}

// ─── The two solids being compared ──────────────────────────────────────────
// GJK and EPA look at the difference A - B, all the vectors from a point of B to one
// of A: the solids overlap when it holds the origin, and how deep the origin is in it
// is how deep they overlap. A solid that is round all over counts as its center, or a
// capsule as the line within it, and its radius is added after: a ball's distance is
// exact, with no curve to follow.

let _a: Solid, _b: Solid;
/** Set for solids as their outlines in the xy plane. */
let _plane = false;
let _pointA = false, _pointB = false;
/** Half the line a capsule counts as. */
let _lineA = 0, _lineB = 0;
const _offset = new Float64Array(3);
const _w = new Float64Array(3);

/** The radius of a solid that is round all over, or 0. */
function roundness(s: Solid): number {
  const h = s.half, hx = h[0], hy = h[1], hz = h[2];
  if (s.kind === "sphere") return hx === hy && hy === hz ? hx : 0;
  if (s.kind === "capsule") return hx === hy && hz >= hx && (!_plane || s.axes[8] === 1) ? hx : 0;
  return _plane && s.kind === "cylinder" && hx === hy && s.axes[8] === 1 ? hx : 0;
}

/** Half the line in the middle of a solid with this `roundness`: none for a ball. */
const readLine = (s: Solid, radius: number): number => radius > 0 && s.kind === "capsule" && !_plane ? s.half[2] - radius : 0;

/** Add to `_w` the farther end of the line in a capsule. */
function addLine(s: Solid, half: number, dx: number, dy: number, dz: number, sign: number): void {
  const m = s.axes, by = m[6] * dx + m[7] * dy + m[8] * dz < 0 ? -half * sign : half * sign;
  for (let k = 0; k < 3; k++) _w[k] += m[6 + k] * by;
}

/** Set `_w` to the farthest point of A - B toward (dx, dy, dz). */
function farthest(dx: number, dy: number, dz: number): void {
  put3(_w, 0, _offset);
  if (!_pointA) addSupport(_a, dx, dy, dz, 1, _w);
  else if (_lineA > 0) addLine(_a, _lineA, dx, dy, dz, 1);
  if (!_pointB) addSupport(_b, -dx, -dy, -dz, -1, _w);
  else if (_lineB > 0) addLine(_b, _lineB, -dx, -dy, -dz, -1);
  if (_plane) _w[2] = 0;
}

/** How two solids touch: the way from A to B, and how deep they overlap along it. */
export interface Touch { nx: number; ny: number; nz: number; depth: number }

const _touch: Touch = { nx: 0, ny: 0, nz: 0, depth: 0 };

function touch(nx: number, ny: number, nz: number, depth: number): Touch {
  _touch.nx = nx; _touch.ny = ny; _touch.nz = nz; _touch.depth = depth;
  return _touch;
}

/**
 * How two solids touch along the shortest way to part them, or null when they are
 * `near` or more apart. The depth of ones that don't touch is less than nothing.
 * `plane` compares their outlines in the xy plane, whatever their z. The result is
 * overwritten by the next call. With `known`, a way that parts them, it looks for a shorter one.
 */
export function touchSolids(a: Solid, b: Solid, plane: boolean, near = 0, known?: Touch): Touch | null {
  _a = a; _b = b; _plane = plane;
  const ra = roundness(a), rb = roundness(b), radius = ra + rb;
  _pointA = ra > 0; _pointB = rb > 0;
  _lineA = readLine(a, ra); _lineB = readLine(b, rb);
  for (let k = 0; k < 3; k++) _offset[k] = plane && k === 2 ? 0 : a.center[k] - b.center[k];

  const sides = !plane && hasSides(a) && hasSides(b);
  if (sides) {
    // What parts them says all but how far apart they are, corner to corner
    const { depth } = a.kind === "box" && b.kind === "box" ? partBoxes(near) : partSides(near);
    if (depth <= -near) return null;
    if (depth > 0) return _touch;
  } else if (_pointA && _pointB && _lineA + _lineB === 0) {
    const [x, y, z] = _offset, apart = Math.sqrt(x * x + y * y + z * z);
    if (apart >= radius + near) return null;
    if (apart > radius * 1e-10) return touch(-x / apart, -y / apart, -z / apart, radius - apart);
  }

  const ha = a.half, hb = b.half;
  const reachA = Math.max(ha[0], ha[1], plane ? 0 : ha[2]), reachB = Math.max(hb[0], hb[1], plane ? 0 : hb[2]);
  const eps = (reachA + reachB + Math.abs(_offset[0]) + Math.abs(_offset[1]) + Math.abs(_offset[2])) * 1e-10;
  const apart = gjk(radius + near, eps);
  if (apart < 0) return null;
  if (apart > 0) return touch(-_near[0] / apart, -_near[1] / apart, -_near[2] / apart, radius - apart);
  if (sides) return _touch;
  const tolerance = Math.min(reachA, reachB) * 1e-7;
  const deep = plane ? epaPlane(eps, tolerance) : epa(eps, tolerance, radius === 0 ? known : undefined);
  // Just apart, they may pass for overlapping: the depth is less than nothing then
  deep.depth += radius;
  return deep.depth > -near ? deep : null;
}

const _low = new Float64Array(3);

/**
 * Whether the shortest way to part a triangle from a solid whose center is `height` over it, and
 * which reaches `under` below it, is straight out of its front. It is when the solid's lowest
 * point and center are both over the triangle, several times that far from any side of it.
 */
export function restsOn(face: Solid, s: Solid, nx: number, ny: number, nz: number, height: number, under: number): boolean {
  if (height < under) return false;
  put3(_low, 0, s.center);
  addSupport(s, -nx, -ny, -nz, 1, _low);
  const dx = _low[0] - s.center[0], dy = _low[1] - s.center[1], dz = _low[2] - s.center[2], drop = height + under;
  if (dx * dx + dy * dy + dz * dz > 2 * drop * drop) return false;
  const c = face.corners, f = face.center, room = 2.5 * under;
  let round = 0;
  for (let i = 0; i < 9; i += 3) {
    const j = (i + 3) % 9, ex = c[j] - c[i], ey = c[j + 1] - c[i + 1], ez = c[j + 2] - c[i + 2];
    // Toward the inside, or away from it if its corners go round the other way
    const ix = ny * ez - nz * ey, iy = nz * ex - nx * ez, iz = nx * ey - ny * ex, len = Math.sqrt(ix * ix + iy * iy + iz * iz);
    round ||= Math.sign(-(c[i] * ix + c[i + 1] * iy + c[i + 2] * iz));
    for (const p of [_low, s.center]) {
      const x = p[0] - f[0] - c[i], y = p[1] - f[1] - c[i + 1], z = p[2] - f[2] - c[i + 2];
      if ((x * ix + y * iy + z * iz) * round < room * len) return false;
    }
  }
  return true;
}

// ─── GJK ────────────────────────────────────────────────────────────────────

/** Up to four points of A - B, whose hull has the point nearest to the origin found so far. */
const _simplex = new Float64Array(12);
let _count = 0;
/** That nearest point. */
const _near = new Float64Array(3);

const _best = new Float64Array(3), _last = new Float64Array(3);

/** Set `_near` to the origin's nearest point on the segment of two simplex points. Returns the ones it lies between, as bits. */
function nearestOnSegment(i: number, j: number): number {
  const s = _simplex, a = i * 3, b = j * 3;
  let along = 0, len2 = 0;
  for (let k = 0; k < 3; k++) {
    const e = s[b + k] - s[a + k];
    along -= s[a + k] * e;
    len2 += e * e;
  }
  const t = len2 > 0 ? Math.max(0, Math.min(1, along / len2)) : 0;
  for (let k = 0; k < 3; k++) _near[k] = s[a + k] + (s[b + k] - s[a + k]) * t;
  return t === 0 ? 1 << i : t === 1 ? 1 << j : 1 << i | 1 << j;
}

/** As `nearestOnSegment`, on the triangle of three simplex points. */
function nearestOnTriangle(i: number, j: number, l: number): number {
  const s = _simplex, a = i * 3, b = j * 3, c = l * 3;
  const ux = s[b] - s[a], uy = s[b + 1] - s[a + 1], uz = s[b + 2] - s[a + 2];
  const vx = s[c] - s[a], vy = s[c + 1] - s[a + 1], vz = s[c + 2] - s[a + 2];
  const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
  const n2 = nx * nx + ny * ny + nz * nz;
  let bits = 0, least = Infinity;
  if (n2 > 0) {
    // The origin's weights in the triangle, by the areas it makes with its sides
    const px = -s[a], py = -s[a + 1], pz = -s[a + 2];
    const wc = (nx * (uy * pz - uz * py) + ny * (uz * px - ux * pz) + nz * (ux * py - uy * px)) / n2;
    const wb = (nx * (py * vz - pz * vy) + ny * (pz * vx - px * vz) + nz * (px * vy - py * vx)) / n2;
    if (wb > 0 && wc > 0 && wb + wc < 1) {
      // A point of the triangle even when it is too thin for its plane to be known
      _best[0] = s[a] + ux * wb + vx * wc; _best[1] = s[a + 1] + uy * wb + vy * wc; _best[2] = s[a + 2] + uz * wb + vz * wc;
      bits = 1 << i | 1 << j | 1 << l;
      least = _best[0] * _best[0] + _best[1] * _best[1] + _best[2] * _best[2];
      if (n2 > 1e-12 * (ux * ux + uy * uy + uz * uz) * (vx * vx + vy * vy + vz * vz)) { put3(_near, 0, _best); return bits; }
    }
  }
  for (let side = 0; side < 3; side++) {
    const on = side === 0 ? nearestOnSegment(i, j) : side === 1 ? nearestOnSegment(j, l) : nearestOnSegment(l, i);
    const d2 = _near[0] * _near[0] + _near[1] * _near[1] + _near[2] * _near[2];
    if (d2 < least) { least = d2; bits = on; put3(_best, 0, _near); }
  }
  put3(_near, 0, _best);
  return bits;
}

const FACES = [[0, 1, 2, 3], [0, 3, 1, 2], [0, 2, 3, 1], [1, 3, 2, 0]] as const;
const _nearest = new Float64Array(3);

/** Set `_near` to the origin's nearest point in the simplex, and drop the points it doesn't lie between. */
function reduceSimplex(): void {
  const s = _simplex;
  let bits = 1;
  if (_count === 1) put3(_near, 0, s);
  else if (_count === 2) bits = nearestOnSegment(0, 1);
  else if (_count === 3) bits = nearestOnTriangle(0, 1, 2);
  else {
    let least = Infinity, enclosed = true;
    for (let f = 0; f < 4; f++) {
      const face = FACES[f], i = face[0], j = face[1], l = face[2];
      const a = i * 3, b = j * 3, c = l * 3, o = face[3] * 3;
      const ux = s[b] - s[a], uy = s[b + 1] - s[a + 1], uz = s[b + 2] - s[a + 2];
      const vx = s[c] - s[a], vy = s[c + 1] - s[a + 1], vz = s[c + 2] - s[a + 2];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const origin = -(s[a] * nx + s[a + 1] * ny + s[a + 2] * nz);
      const inside = (s[o] - s[a]) * nx + (s[o + 1] - s[a + 1]) * ny + (s[o + 2] - s[a + 2]) * nz;
      if (!(origin * inside > 0)) enclosed = false; // the origin is on the outer side of this face
      const on = nearestOnTriangle(i, j, l);
      const d2 = _near[0] * _near[0] + _near[1] * _near[1] + _near[2] * _near[2];
      if (d2 < least) { least = d2; bits = on; put3(_nearest, 0, _near); }
    }
    if (enclosed) { _near[0] = _near[1] = _near[2] = 0; return; }
    put3(_near, 0, _nearest);
  }
  let kept = 0;
  for (let i = 0; i < _count; i++) {
    if (!(bits & 1 << i)) continue;
    if (kept !== i) for (let k = 0; k < 3; k++) s[kept * 3 + k] = s[i * 3 + k];
    kept++;
  }
  _count = kept;
}

/**
 * How far apart the solids are, `_near` being the vector between them: 0 when they
 * overlap, -1 when they are at least `radius` apart.
 */
function gjk(radius: number, eps: number): number {
  farthest(-_offset[0], -_offset[1], -_offset[2]);
  put3(_simplex, 0, _w);
  put3(_near, 0, _w);
  _count = 1;
  for (let i = 0; i < 64; i++) {
    const near2 = _near[0] * _near[0] + _near[1] * _near[1] + _near[2] * _near[2];
    if (near2 <= eps * eps) return 0;
    farthest(-_near[0], -_near[1], -_near[2]);
    const along = _near[0] * _w[0] + _near[1] * _w[1] + _near[2] * _w[2];
    if (along > 0 && along * along >= radius * radius * near2) return -1;
    if (near2 - along <= 1e-10 * near2) break; // nothing of A - B is nearer
    put3(_last, 0, _near);
    put3(_simplex, _count++ * 3, _w);
    reduceSimplex();
    if (_count === 4) return 0;
    if (_plane && _count === 3) return 0;
    if (_near[0] * _near[0] + _near[1] * _near[1] + _near[2] * _near[2] >= near2) {
      put3(_near, 0, _last); // as near as rounding lets it get
      break;
    }
  }
  const dist = Math.sqrt(_near[0] * _near[0] + _near[1] * _near[1] + _near[2] * _near[2]);
  return dist >= radius ? -1 : dist;
}

// ─── EPA ────────────────────────────────────────────────────────────────────
// Grows a polytope inside A - B from the simplex GJK ended with, always past the face
// nearest to the origin, until that face is on the surface.

/** The most points EPA adds. */
const EPA_LIMIT = 96;
/** How much shorter than the known way out another has to be, of it. */
const KNOWN_SLACK = 1e-3;

const _hull: number[] = [];

interface Side { a: number; b: number; c: number; nx: number; ny: number; nz: number; dist: number }
let _sides: Side[] = [];

function addSide(a: number, b: number, c: number): void {
  const p = _hull, i = a * 3, j = b * 3, k = c * 3;
  const ux = p[j] - p[i], uy = p[j + 1] - p[i + 1], uz = p[j + 2] - p[i + 2];
  const vx = p[k] - p[i], vy = p[k + 1] - p[i + 1], vz = p[k + 2] - p[i + 2];
  let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
  const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
  // A side with no area keeps the polytope closed, and is never the nearest
  if (len === 0) { _sides.push({ a, b, c, nx: 0, ny: 0, nz: 0, dist: Infinity }); return; }
  nx /= len; ny /= len; nz /= len;
  _sides.push({ a, b, c, nx, ny, nz, dist: nx * p[i] + ny * p[i + 1] + nz * p[i + 2] });
}

/** The edges around the sides that are taken out, each as one number for the two points it goes from and to. */
const _rim: number[] = [];

/** Take in an edge of a side that is taken out. One that two of them share isn't on the rim. */
function addRim(from: number, to: number): void {
  const shared = _rim.indexOf(to << 10 | from);
  if (shared === -1) _rim.push(from << 10 | to);
  else _rim.splice(shared, 1);
}

function addRims(side: Side): void {
  addRim(side.a, side.b);
  addRim(side.b, side.c);
  addRim(side.c, side.a);
}

/** Whether `_w` is outside of a side. */
const isOutside = (side: Side, eps: number): boolean => side.nx * _w[0] + side.ny * _w[1] + side.nz * _w[2] > side.dist + eps;

/** Set the rim to that of a side and those `_w` is outside of that lie together with it. Returns the other sides. */
function takeOutFrom(nearest: Side, eps: number): Side[] {
  let kept = _sides.filter(side => side !== nearest), before: number;
  _rim.length = 0;
  addRims(nearest);
  do {
    before = kept.length;
    kept = kept.filter(side => {
      const { a, b, c } = side;
      if (!isOutside(side, eps) || !(_rim.includes(b << 10 | a) || _rim.includes(c << 10 | b) || _rim.includes(a << 10 | c))) return true;
      addRims(side);
      return false;
    });
  } while (kept.length < before);
  return kept;
}

/** Add to the simplex the first of `directions`' farthest points that `far` accepts, trying each both ways. */
function growSimplex(directions: readonly (readonly number[])[], far: () => boolean): boolean {
  for (const [x, y, z] of directions) {
    for (const sign of [1, -1]) {
      farthest(x * sign, y * sign, z * sign);
      if (!far()) continue;
      put3(_simplex, _count++ * 3, _w);
      return true;
    }
  }
  return false;
}

const WAYS = [[1, 0, 0], [0, 1, 0], [0, 0, 1]] as const;

/** `_w` is off the simplex's only point, off the line through its two, or off the plane through its three. */
function offSimplex(eps: number): boolean {
  const s = _simplex;
  const x = _w[0] - s[0], y = _w[1] - s[1], z = _w[2] - s[2];
  if (_count === 1) return x * x + y * y + z * z > eps * eps;
  const ux = s[3] - s[0], uy = s[4] - s[1], uz = s[5] - s[2];
  if (_count === 2) {
    const cx = y * uz - z * uy, cy = z * ux - x * uz, cz = x * uy - y * ux;
    return cx * cx + cy * cy + cz * cz > eps * eps * (ux * ux + uy * uy + uz * uz);
  }
  const [nx, ny, nz] = simplexNormal();
  const off = x * nx + y * ny + z * nz;
  return off * off > eps * eps * (nx * nx + ny * ny + nz * nz);
}

/** What the simplex's first three points turn about, unscaled. */
function simplexNormal(): [number, number, number] {
  const s = _simplex;
  const ux = s[3] - s[0], uy = s[4] - s[1], uz = s[5] - s[2];
  const vx = s[6] - s[0], vy = s[7] - s[1], vz = s[8] - s[2];
  return [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
}

/** Give the simplex, which has the origin on it, the points it lacks to enclose a space. False when A - B is flat. */
function encloseOrigin(eps: number): boolean {
  const s = _simplex, off = () => offSimplex(eps);
  if (_count === 1 && !growSimplex(WAYS, off)) return false;
  if (_count === 2) {
    const ux = s[3] - s[0], uy = s[4] - s[1], uz = s[5] - s[2];
    if (!growSimplex(_plane ? [[-uy, ux, 0]] : [[0, uz, -uy], [-uz, 0, ux], [uy, -ux, 0]], off)) return false;
  }
  if (_plane) return true;
  if (_count === 3) return growSimplex([simplexNormal()], off);
  return true;
}

function epa(eps: number, tolerance: number, known?: Touch): Touch {
  if (!encloseOrigin(eps)) {
    // A flat A - B: a mesh's triangle against a ball centered on it
    const [nx, ny, nz] = _count === 3 ? simplexNormal() : [0, 0, 1];
    const len = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
    return touch(nx / len, ny / len, nz / len, 0);
  }

  const s = _simplex, n = simplexNormal();
  const above = (s[9] - s[0]) * n[0] + (s[10] - s[1]) * n[1] + (s[11] - s[2]) * n[2] > 0;
  _hull.length = 0;
  for (let i = 0; i < 12; i++) _hull.push(s[i]);
  _sides.length = 0;
  for (const [a, b, c] of FACES) {
    if (above) addSide(a, c, b);
    else addSide(a, b, c);
  }

  if (known) touch(known.nx, known.ny, known.nz, known.depth);
  else touch(0, 0, 1, Infinity);
  for (let i = 0; i < EPA_LIMIT; i++) {
    let nearest = _sides[0];
    for (const side of _sides) if (side.dist < nearest.dist) nearest = side;
    const { nx, ny, nz, dist } = nearest;
    if (dist === Infinity || (known && _touch.depth - dist <= KNOWN_SLACK * known.depth + tolerance)) break;
    farthest(nx, ny, nz);
    const depth = nx * _w[0] + ny * _w[1] + nz * _w[2];
    if (depth < _touch.depth) touch(nx, ny, nz, depth);
    if (depth < dist - tolerance) { nearest.dist = Infinity; continue; } // too thin to have a side
    if (depth - dist <= tolerance) break;

    // Replace the sides the new point is outside of by ones from their rim to it
    let kept = _sides.filter(side => side !== nearest && !isOutside(side, eps));
    _rim.length = 0;
    for (const side of _sides) if (side === nearest || isOutside(side, eps)) addRims(side);
    // Ones that lie together have two more edges around them than they are at most. By rounding, others can seem outside too
    if (_rim.length > _sides.length - kept.length + 2) kept = takeOutFrom(nearest, eps);
    const added = _hull.length / 3;
    _hull.push(_w[0], _w[1], _w[2]);
    _sides = kept;
    for (const edge of _rim) addSide(edge >> 10, edge & 1023, added);
  }
  return _touch;
}

/** `epa` for outlines, whose A - B is an area. */
function epaPlane(eps: number, tolerance: number): Touch {
  if (!encloseOrigin(eps)) return touch(1, 0, 0, 0);
  const s = _simplex;
  const turn = (s[3] - s[0]) * (s[7] - s[1]) - (s[4] - s[1]) * (s[6] - s[0]);
  const outline: number[][] = (turn > 0 ? [0, 1, 2] : [0, 2, 1]).map(i => [s[i * 3], s[i * 3 + 1]]);

  touch(1, 0, 0, Infinity);
  for (let i = 0; i < EPA_LIMIT; i++) {
    let after = 0, nx = 1, ny = 0, dist = Infinity;
    for (let j = 0; j < outline.length; j++) {
      const [px, py] = outline[j], [qx, qy] = outline[(j + 1) % outline.length];
      const len = Math.hypot(qx - px, qy - py);
      if (len === 0) continue;
      const ex = (qy - py) / len, ey = (px - qx) / len, out = ex * px + ey * py;
      if (out < dist) { dist = out; nx = ex; ny = ey; after = j + 1; }
    }
    farthest(nx, ny, 0);
    const depth = nx * _w[0] + ny * _w[1];
    if (depth < _touch.depth) touch(nx, ny, 0, depth);
    if (depth - dist <= tolerance) break;
    outline.splice(after, 0, [_w[0], _w[1]]);
  }
  return _touch;
}

// ─── Boxes and triangles ────────────────────────────────────────────────────
// The shortest way out of what has flat sides is straight out of one of them, or across
// an edge of each. There are few enough of those to try them all.

/** How much shorter the way across two edges has to be than the one out of a side, which holds a solid better. */
const EDGE_GAIN = 1 - 1e-6;

const hasSides = (s: Solid): boolean => s.kind === "box" || s.kind === "face";

const _edgesA = new Float64Array(9), _edgesB = new Float64Array(9);
let _up = 0, _down = 0;

/** Write to `out` the three ways the edges of a box or a triangle run. */
function readEdges(s: Solid, out: Float64Array): void {
  if (s.kind === "box") { out.set(s.axes); return; }
  for (let i = 0; i < 9; i++) out[i] = s.corners[(i + 3) % 9] - s.corners[i];
}

/** Set `_up` to how far a box or a triangle reaches from its center toward a vector, and `_down` to how far the other way, in its lengths. */
function readReach(s: Solid, x: number, y: number, z: number): void {
  if (s.kind === "box") {
    const m = s.axes, h = s.half;
    _up = _down = h[0] * Math.abs(m[0] * x + m[1] * y + m[2] * z) + h[1] * Math.abs(m[3] * x + m[4] * y + m[5] * z) + h[2] * Math.abs(m[6] * x + m[7] * y + m[8] * z);
    return;
  }
  const c = s.corners, p = c[0] * x + c[1] * y + c[2] * z, q = c[3] * x + c[4] * y + c[5] * z, r = c[6] * x + c[7] * y + c[8] * z;
  _up = Math.max(p, q, r);
  _down = -Math.min(p, q, r);
}

/** Keep the way along (x, y, z), or against it, if two solids are parted sooner than by `gain` of the best one yet. `size2` is what its length squared would be if it weren't of two edges that run alike. */
function tryWay(x: number, y: number, z: number, size2: number, gain: number): void {
  const len2 = x * x + y * y + z * z;
  if (len2 <= 1e-12 * size2) return;
  const len = Math.sqrt(len2);
  x /= len; y /= len; z /= len;
  const off = _offset[0] * x + _offset[1] * y + _offset[2] * z;
  readReach(_a, x, y, z);
  const up = _up, down = _down;
  readReach(_b, x, y, z);
  const along = off + up + _down, against = _up + down - off;
  if (Math.min(along, against) >= _touch.depth * gain) return;
  if (along <= against) touch(x, y, z, along);
  else touch(-x, -y, -z, against);
}

/**
 * The shortest way to part two solids that are boxes or triangles. When they are apart,
 * its depth is less than nothing, by no more than they are; one that says they are `near`
 * or more apart is taken as soon as it is found.
 */
function partSides(near: number): Touch {
  touch(0, 0, 1, Infinity);
  const a = _edgesA, b = _edgesB;
  readEdges(_a, a);
  readEdges(_b, b);
  for (const [s, e] of [[_a, a], [_b, b]] as const) {
    if (s.kind === "box") {
      for (let i = 0; i < 9; i += 3) tryWay(e[i], e[i + 1], e[i + 2], 1, 1);
    } else {
      const size2 = (e[0] * e[0] + e[1] * e[1] + e[2] * e[2]) * (e[3] * e[3] + e[4] * e[4] + e[5] * e[5]);
      tryWay(e[1] * e[5] - e[2] * e[4], e[2] * e[3] - e[0] * e[5], e[0] * e[4] - e[1] * e[3], size2, 1);
    }
    if (_touch.depth <= -near) return _touch;
  }
  for (let i = 0; i < 9; i += 3) {
    if (_touch.depth <= -near) return _touch;
    for (let j = 0; j < 9; j += 3) {
      const size2 = (a[i] * a[i] + a[i + 1] * a[i + 1] + a[i + 2] * a[i + 2]) * (b[j] * b[j] + b[j + 1] * b[j + 1] + b[j + 2] * b[j + 2]);
      tryWay(a[i + 1] * b[j + 2] - a[i + 2] * b[j + 1], a[i + 2] * b[j] - a[i] * b[j + 2], a[i] * b[j + 1] - a[i + 1] * b[j], size2, EDGE_GAIN);
    }
  }
  return _touch;
}

/** How far A's center is from B's along each axis of A, how much those run along each axis of B, and how much either way. */
const _between = new Float64Array(3), _turn = new Float64Array(9), _alike = new Float64Array(9);

/** `partSides` for two boxes, whose reaches along all the ways to try come from how their axes lie to each other. */
function partBoxes(near: number): Touch {
  const { axes: a, half: ha } = _a, { axes: b, half: hb } = _b, t = _between, c = _turn, q = _alike;
  // The best way yet: a side of A (0 to 2) or of B (3 to 5), or across an edge of each (from 6 on)
  let best = Infinity, way = 0;
  for (let i = 0; i < 3; i++) {
    const x = a[i * 3], y = a[i * 3 + 1], z = a[i * 3 + 2];
    t[i] = _offset[0] * x + _offset[1] * y + _offset[2] * z;
    for (let j = 0; j < 3; j++) q[i * 3 + j] = Math.abs(c[i * 3 + j] = x * b[j * 3] + y * b[j * 3 + 1] + z * b[j * 3 + 2]);
    const depth = ha[i] + hb[0] * q[i * 3] + hb[1] * q[i * 3 + 1] + hb[2] * q[i * 3 + 2] - Math.abs(t[i]);
    if (depth < best) { best = depth; way = i; }
  }
  for (let j = 0; j < 3 && best > -near; j++) {
    const depth = hb[j] + ha[0] * q[j] + ha[1] * q[j + 3] + ha[2] * q[j + 6] - Math.abs(t[0] * c[j] + t[1] * c[j + 3] + t[2] * c[j + 6]);
    if (depth < best) { best = depth; way = 3 + j; }
  }
  for (let e = 0; e < 9 && best > -near; e++) {
    const j = e % 3, i = (e - j) / 3, i1 = (i + 1) % 3, i2 = (i + 2) % 3, j1 = (j + 1) % 3, j2 = (j + 2) % 3;
    const u = c[i1 * 3 + j], v = c[i2 * 3 + j], len2 = u * u + v * v;
    if (len2 <= 1e-12) continue; // they run alike
    const reach = ha[i1] * q[i2 * 3 + j] + ha[i2] * q[i1 * 3 + j] + hb[j1] * q[i * 3 + j2] + hb[j2] * q[i * 3 + j1];
    const depth = (reach - Math.abs(t[i2] * u - t[i1] * v)) / Math.sqrt(len2);
    if (depth < best * EDGE_GAIN) { best = depth; way = 6 + e; }
  }

  let x: number, y: number, z: number;
  if (way < 6) {
    const m = way < 3 ? a : b, k = way % 3 * 3;
    x = m[k]; y = m[k + 1]; z = m[k + 2];
  } else {
    const j = way % 3 * 3, i = way - 6 - way % 3;
    x = a[i + 1] * b[j + 2] - a[i + 2] * b[j + 1]; y = a[i + 2] * b[j] - a[i] * b[j + 2]; z = a[i] * b[j + 1] - a[i + 1] * b[j];
    const len = Math.sqrt(x * x + y * y + z * z);
    x /= len; y /= len; z /= len;
  }
  const from = _offset[0] * x + _offset[1] * y + _offset[2] * z > 0 ? -1 : 1;
  return touch(x * from, y * from, z * from, best);
}

// ─── Rays ───────────────────────────────────────────────────────────────────

/** How far outside a side a ray along it still counts as on it, of the solid's size. */
const RAY_SLACK = 1e-9;

/**
 * How far along a ray it meets a solid, or -1: 0 on is past its start, from inside it
 * is where the ray leaves, or with `outside` nothing. A distance is counted in lengths of (dx, dy, dz).
 */
export function raySolid(s: Solid, ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, outside = false): number {
  const m = s.axes, o = [0, 0, 0], d = [0, 0, 0];
  // Seen from the solid, half its size long each way
  for (let k = 0; k < 3; k++) {
    const x = m[k * 3], y = m[k * 3 + 1], z = m[k * 3 + 2], h = s.half[k] || 1e-6;
    o[k] = ((ox - s.center[0]) * x + (oy - s.center[1]) * y + (oz - s.center[2]) * z) / h;
    d[k] = (dx * x + dy * y + dz * z) / h;
  }

  const speed = Math.hypot(d[0], d[1], d[2]), flattest = 1e-12 * speed;
  let enter = -Infinity, leave = Infinity;
  /** Keep the part of the ray where `at + slope × t` is at most 0. */
  const below = (at: number, slope: number) => {
    if (Math.abs(slope) <= flattest) { if (at > RAY_SLACK) leave = -Infinity; }
    else if (slope > 0) leave = Math.min(leave, -at / slope);
    else enter = Math.max(enter, -at / slope);
  };
  /** Keep the part where `a t² + 2 b t + c` is at most 0. */
  const within = (a: number, b: number, c: number) => {
    if (Math.abs(a) <= flattest * speed) { below(c, 2 * b); return; }
    const root2 = b * b - a * c;
    if (root2 < 0) { if (a > 0) leave = -Infinity; return; }
    const root = Math.sqrt(root2), t0 = (-b - root) / a, t1 = (-b + root) / a;
    if (a > 0) { enter = Math.max(enter, t0); leave = Math.min(leave, t1); }
    // Steeper than a cone's side, it is in the cone on one side of both or the other: up is out
    else if (d[2] > 0) leave = Math.min(leave, t1);
    else enter = Math.max(enter, t0);
  };

  const [x, y, z] = o, [vx, vy, vz] = d;
  below(-z - 1, -vz);
  if (s.kind !== "ramp") below(z - 1, vz);
  switch (s.kind) {
    case "box":
      below(x - 1, vx); below(-x - 1, -vx);
      below(y - 1, vy); below(-y - 1, -vy);
      break;
    case "ramp":
      below(x - 1, vx); below(-x - 1, -vx);
      below(-y - 1, -vy); below(y + z, vy + vz);
      break;
    case "triangle":
      below(y - 1, vy);
      below(x - (y + 1) / 2, vx - vy / 2); below(-x - (y + 1) / 2, -vx - vy / 2);
      break;
    case "cylinder":
      within(vx * vx + vy * vy, x * vx + y * vy, x * x + y * y - 1);
      break;
    case "capsule": {
      // All of it that is in the straight part or either end, which are one piece
      const end = endLength(s.half) / (s.half[2] || 1e-6), line = 1 - end, ex = vx * vx + vy * vy, cross = x * vx + y * vy, out = x * x + y * y - 1;
      let first = Infinity, last = -Infinity;
      for (const at of [-line, line, 0]) {
        enter = -Infinity; leave = Infinity;
        if (at === 0 && line > 0) {
          below(-z - line, -vz); below(z - line, vz);
          within(ex, cross, out);
        } else {
          const cz = (z - at) / end, uz = vz / end;
          within(ex + uz * uz, cross + cz * uz, out + cz * cz);
        }
        // One it misses may have left both at the start of the line
        if (enter > leave || leave === -Infinity) continue;
        first = Math.min(first, enter); last = Math.max(last, leave);
      }
      enter = first; leave = last;
      break;
    }
    case "sphere":
      within(vx * vx + vy * vy + vz * vz, x * vx + y * vy + z * vz, x * x + y * y + z * z - 1);
      break;
    case "cone": {
      const r = (1 - z) / 2, vr = -vz / 2;
      within(vx * vx + vy * vy - vr * vr, x * vx + y * vy - r * vr, x * x + y * y - r * r);
      break;
    }
  }
  if (enter > leave || leave < 0) return -1;
  return enter >= 0 ? enter : outside ? -1 : leave;
}

/** Write to `out` which way the surface of a solid faces at a point on it: a unit vector of the world. */
export function readNormal(s: Solid, px: number, py: number, pz: number, out: Float64Array): void {
  const m = s.axes, h = s.half, hx = h[0] || 1e-6, hy = h[1] || 1e-6, hz = h[2] || 1e-6;
  const rx = px - s.center[0], ry = py - s.center[1], rz = pz - s.center[2];
  const x = (m[0] * rx + m[1] * ry + m[2] * rz) / hx, y = (m[3] * rx + m[4] * ry + m[5] * rz) / hy, z = (m[6] * rx + m[7] * ry + m[8] * rz) / hz;
  let nx = 0, ny = 0, nz = 0, most = -Infinity;
  /** The side a point is the farthest out of is the one it is on. */
  const side = (over: number, a: number, b: number, c: number) => { if (over > most) { most = over; nx = a; ny = b; nz = c; } };
  switch (s.kind) {
    case "sphere": nx = x / hx; ny = y / hy; nz = z / hz; break;
    case "capsule": {
      const end = endLength(h), line = hz - end, along = z * hz, past = Math.abs(along) > line ? along - Math.sign(along) * line : 0;
      nx = x / hx; ny = y / hy; nz = past / (end * end || 1);
      break;
    }
    case "cylinder":
      side(Math.sqrt(x * x + y * y) - 1, x / hx, y / hy, 0);
      side(Math.abs(z) - 1, 0, 0, z);
      break;
    case "cone":
      side(Math.sqrt(x * x + y * y) - (1 - z) / 2, x / hx, y / hy, (1 - z) / 4 / hz);
      side(-z - 1, 0, 0, -1);
      break;
    case "ramp":
      side(Math.abs(x) - 1, x, 0, 0); side(-y - 1, 0, -1, 0); side(-z - 1, 0, 0, -1); side((y + z) / 2, 0, 1 / hy, 1 / hz);
      break;
    case "triangle":
      side(Math.abs(z) - 1, 0, 0, z); side(y - 1, 0, 1, 0); side(Math.abs(x) - (y + 1) / 2, Math.sign(x) / hx, -0.5 / hy, 0);
      break;
    default:
      side(Math.abs(x) - 1, x, 0, 0); side(Math.abs(y) - 1, 0, y, 0); side(Math.abs(z) - 1, 0, 0, z);
  }
  const size = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
  nx /= size; ny /= size; nz /= size;
  for (let k = 0; k < 3; k++) out[k] = m[k] * nx + m[k + 3] * ny + m[k + 6] * nz;
}
