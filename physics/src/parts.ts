/**
 * What an entity gets from its mesh besides itself: the bones of a skeleton, or all that is in a file.
 * Each is an entity attached to it or to another of its parts, and is moved as any other.
 */

import {
  STRIDE, LOCAL, F_CR, F_OPACITY, F_TX, F_QX, F_FLAGS, FLAG_CCD, FLAG_FIXED, FLAG_HIDDEN, FLAG_PHYSICS, FLAG_TRIGGER,
  MOTION, M_VX, M_WX, M_MASS, M_FRICTION, M_RESTITUTION, M_DAMPING, GIVEN, type EntityMeta, type EntityStore,
} from "./EntityStore.js";
import { LOOKS, readColor } from "./looks.js";
import type { Bounds, MeshEntry, Part, Triangles } from "./Mesh.js";
import { rotateVecByQuat } from "./quat.js";
import { restBody, wakeBody } from "./sleep.js";
import { readTriangles } from "./collision.js";
import { bendTriangles, findPosedBounds, placeAtRest } from "./skeleton.js";

/** The id of the entity that is a part of another. */
export const partId = (owner: string, part: string): string => `${owner}/${part}`;

/** The group of all parts, which no other entity is meant to be in. */
const PARTS = "parts";

/** What a mesh says of how it looks as a part, by the fields of what is drawn. */
function readLooks({ looks }: MeshEntry): Partial<EntityMeta> {
  return Object.fromEntries(Object.entries(LOOKS).flatMap(([name, { field, read }]) => looks?.[name] === undefined ? [] : [[field, read(looks[name])]]));
}

/** Have a part have the color and opacity its mesh says, if it does. */
function takeColor(store: EntityStore, slot: number, { looks }: MeshEntry): void {
  if (looks?.color != null) store.rows.set(readColor(looks.color), slot * STRIDE + F_CR);
  if (looks?.opacity != null) store.rows[slot * STRIDE + F_OPACITY] = Number(looks.opacity);
}

/** Have the parts of an entity that are drawn look as it does, in all or only in what has one of these names, but for what their own mesh says. */
export function passLooks(store: EntityStore, id: string, names?: string[]): void {
  const slot = store.slot(id), from = store.meta[slot], b = slot * STRIDE, d = store.rows;
  if (!from?.model) return;
  const has = (name: string) => !names || names.includes(name);
  if (names && !names.some(name => name in LOOKS || name === "color" || name === "opacity")) return;
  const looks = Object.fromEntries(Object.entries(LOOKS).filter(([name]) => has(name)).map(([, { field }]) => [field, from[field]]));
  for (const { name, mesh } of from.parts ?? []) {
    const at = store.slot(partId(id, name)), meta = store.meta[at];
    if (!mesh || !meta) continue;
    const entry = store.meshes.get(mesh), own = entry?.looks ? readLooks(entry) : {};
    // What its mesh says is passed on too only with what is, as it may have been changed since
    Object.assign(meta, looks, Object.fromEntries(Object.entries(own).filter(([field]) => field in looks)));
    if (has("color")) d.copyWithin(at * STRIDE + F_CR, b + F_CR, b + F_CR + 4);
    if (has("opacity")) d[at * STRIDE + F_OPACITY] = d[b + F_OPACITY];
    if (entry && (has("color") || has("opacity"))) takeColor(store, at, entry);
    store.touchLook(at);
  }
}

/** Whether two lists have the same parts, whatever their meshes and places. */
const isAlike = (a: Part[], b: Part[]): boolean =>
  a.length === b.length && a.every(({ name, parent, mesh, motion }, i) => name === b[i].name && parent === b[i].parent && !mesh === !b[i].mesh && !motion === !b[i].motion);

/** What the bodies of a model have of the entity it is, by the name it is given with. */
const FLAGS: Record<string, number> = { physics: FLAG_PHYSICS, fixed: FLAG_FIXED, trigger: FLAG_TRIGGER, ccd: FLAG_CCD };
/** What a body has that its model says, unless the entity does: what it is without either. */
const PLAIN = [["mass", M_MASS, 1], ["friction", M_FRICTION, 0.6], ["restitution", M_RESTITUTION, 0]] as const;

/** Have the bodies among the parts of an entity be as it is, in all or only in what has one of these names, which then counts for more than what the model says. */
export function passBody(store: EntityStore, id: string, names?: string[]): void {
  const slot = store.slot(id), of = store.meta[slot];
  if (!of?.motion || of.owner !== undefined) return;
  const has = (name: string) => !names || names.includes(name), { rows, motion } = store, b = slot * STRIDE + F_FLAGS, v = slot * MOTION;
  if (names && !["group", "mask", "visible", "damping", "friction", "restitution", ...Object.keys(FLAGS)].some(has)) return;
  for (const { name, collider, motion: own } of of.parts ?? []) {
    const part = store.slot(partId(id, name));
    if (part === -1 || (!collider && !own)) continue;
    const flags = part * STRIDE + F_FLAGS, w = part * MOTION;
    for (const [field, flag] of Object.entries(FLAGS)) {
      if (!has(field)) continue;
      // What doesn't move by itself is of the body that carries it, and what does goes on doing so when that is fixed, as a door in its frame
      const isOn = flag === FLAG_FIXED ? !own || own.fixed === true : (rows[b] & flag) !== 0 || (flag === FLAG_TRIGGER && collider?.trigger === true);
      rows[flags] = isOn ? rows[flags] | flag : rows[flags] & ~flag;
    }
    if (names ? has("friction") : collider?.friction === undefined) motion[w + M_FRICTION] = motion[v + M_FRICTION];
    if (names ? has("restitution") : collider?.restitution === undefined) motion[w + M_RESTITUTION] = motion[v + M_RESTITUTION];
    if (own && has("damping")) motion[w + M_DAMPING] = motion[v + M_DAMPING];
    if (own && has("visible")) {
      rows[flags] = rows[b] & FLAG_HIDDEN ? rows[flags] | FLAG_HIDDEN : rows[flags] & ~FLAG_HIDDEN;
      store.updateVisible(part);
    }
    store.repackMass(part);
    store.repackCollision(part);
  }
}

/** Have an entity and its parts be the bodies its model says. `isRemade` is for parts that are not those from before. */
function fitBody(store: EntityStore, id: string, { body }: MeshEntry, parts: Part[], isRemade: boolean): void {
  const slot = store.slot(id), meta = store.meta[slot], { motion: m } = store;
  if (!meta || !body) return;
  // What it has of this model stays, as it may have been changed since
  if (meta.fitted === body && !isRemade) return;
  const isNew = meta.motion === undefined, was = meta.fitted?.joints;
  meta.fitted = body;
  meta.collider = body.collider;
  meta.motion = body.motion ?? {};
  const roots = parts.filter(({ parent }) => parent === null), root = body.collider ?? (roots.length === 1 ? roots[0].collider : undefined);
  const said = { mass: body.motion?.mass, friction: root?.friction, restitution: root?.restitution };
  // What the entity was given itself counts for all of it
  const given = PLAIN.filter(([name]) => meta.given & GIVEN[name]).map(([name]) => name);
  for (const [name, at, plain] of PLAIN) if (!(meta.given & GIVEN[name])) m[slot * MOTION + at] = said[name] ?? plain;
  const start = (at: number, of: NonNullable<Part["motion"]>) => {
    if (of.velocity) m.set(of.velocity, at * MOTION + M_VX);
    if (of.spin) m.set(of.spin.map(w => w * Math.PI / 180), at * MOTION + M_WX);
  };
  if (isNew) {
    if (body.motion?.fixed) store.rows[slot * STRIDE + F_FLAGS] |= FLAG_FIXED;
    if (body.collider?.trigger) store.rows[slot * STRIDE + F_FLAGS] |= FLAG_TRIGGER;
    start(slot, body.motion ?? {});
  }
  store.repackMass(slot);
  store.repackCollision(slot);

  for (const { name, collider, motion } of parts) {
    const at = store.slot(partId(id, name)), part = store.meta[at];
    if (!part) continue;
    part.collider = collider;
    part.motion = motion;
    if (collider?.friction !== undefined) m[at * MOTION + M_FRICTION] = collider.friction;
    if (collider?.restitution !== undefined) m[at * MOTION + M_RESTITUTION] = collider.restitution;
    if (!motion) continue;
    if (motion.mass !== undefined) m[at * MOTION + M_MASS] = motion.mass;
    if (isNew) start(at, motion);
  }
  passBody(store, id);
  if (given.length > 0) passBody(store, id, given);

  // The same joints stay as they are, a motor at the speed it was set to
  if (was && JSON.stringify(was) === JSON.stringify(body.joints)) return;
  store.joints = store.joints.filter(({ owner }) => owner !== id);
  for (const { from, to, limits, drives, collide } of body.joints) {
    const entityA = from === null ? id : partId(id, from), entityB = to === null ? id : partId(id, to);
    store.joints.push({
      id: entityA, owner: id, type: "general", entityA, entityB, limits, drives, collide, anchorA: [0, 0, 0], anchorB: [0, 0, 0],
      restLength: 0, stiffness: 0, damping: 0, minAngle: NaN, maxAngle: NaN,
    });
  }
}

/** The slots of the parts of an entity that move by themselves. */
function findLoose(store: EntityStore, id: string): number[] {
  const meta = store.meta[store.slot(id)];
  return (meta?.parts ?? []).filter(({ motion }) => motion).map(({ name }) => store.slot(partId(id, name))).filter(slot => slot !== -1);
}

/** Put an entity to rest or wake it, and with it the parts of it that move by themselves. */
export function setAsleep(store: EntityStore, id: string, isAsleep: boolean): void {
  for (const slot of [store.slot(id), ...findLoose(store, id)]) (isAsleep ? restBody : wakeBody)(store, slot);
}

/** Have the parts of an entity that move by themselves go along with it as it is put elsewhere by `put`. */
export function carryLoose(store: EntityStore, id: string, put: () => void): void {
  const loose = findLoose(store, id);
  if (loose.length === 0) { put(); return; }
  const b = store.slot(id) * STRIDE, d = store.rows, [x, y, z] = d.subarray(b + F_TX, b + F_TX + 3), [qx, qy, qz, qw] = d.subarray(b + F_QX, b + F_QX + 4);
  put();
  const [nx, ny, nz] = d.subarray(b + F_TX, b + F_TX + 3), [mx, my, mz, mw] = d.subarray(b + F_QX, b + F_QX + 4);
  for (const slot of loose) {
    const own = store.ownNumbers(slot), o = store.ownBase(slot);
    const from = rotateVecByQuat(own[o + F_TX] - x, own[o + F_TX + 1] - y, own[o + F_TX + 2] - z, -qx, -qy, -qz, qw);
    const at = rotateVecByQuat(...from, mx, my, mz, mw);
    own[o + F_TX] = nx + at[0]; own[o + F_TX + 1] = ny + at[1]; own[o + F_TX + 2] = nz + at[2];
    own.set(multiply([mx, my, mz, mw], multiply([-qx, -qy, -qz, qw], [...own.subarray(o + F_QX, o + F_QX + 4)])), o + F_QX);
    wakeBody(store, slot);
    store.place(slot);
    store.settle(slot);
  }
}

/** The rotation of turning by b and then by a. */
const multiply = ([ax, ay, az, aw]: number[], [bx, by, bz, bw]: number[]): number[] => [
  aw * bx + ax * bw + ay * bz - az * by, aw * by - ax * bz + ay * bw + az * bx, aw * bz + ax * by - ay * bx + az * bw, aw * bw - ax * bx - ay * by - az * bz,
];

/** Have an entity's parts be those of its mesh. What is attached to a part stays on the one of that name. */
export function fitParts(store: EntityStore, id: string): void {
  const meta = store.meta[store.slot(id)];
  if (!meta) return;
  const entry = meta.meshId ? store.meshes.get(meta.meshId) : undefined;
  // It keeps them while its mesh is replaced
  if (meta.meshId && !entry) return;
  const old = meta.parts ?? [], parts: Part[] = entry?.parts ?? (meta.skeleton === undefined ? entry?.skin?.bones : undefined) ?? [];
  meta.parts = parts.length > 0 ? parts : undefined;
  meta.model = entry?.parts !== undefined;
  const isNew = !isAlike(old, parts);
  if (isNew) replaceParts(store, id, old, parts);

  for (const { name, mesh, bends } of parts) {
    const slot = store.slot(partId(id, name)), part = store.meta[slot];
    if (!mesh || !part) continue;
    // It looks as its new mesh says
    const said = isNew || part.meshId === mesh ? undefined : store.meshes.get(mesh);
    if (said?.looks) {
      Object.assign(part, readLooks(said));
      takeColor(store, slot, said);
      store.touchLook(slot);
    }
    part.meshId = mesh;
    part.skeleton = bends ? meta.skeleton ?? id : undefined;
    store.repackCollision(slot);
  }
  if (entry?.body) fitBody(store, id, entry, parts, isNew);
  else if (meta.motion && meta.owner === undefined) {
    // It had a model that said how it collides
    meta.collider = meta.motion = meta.fitted = undefined;
    store.joints = store.joints.filter(({ owner }) => owner !== id);
    store.repackCollision(store.slot(id));
  }
  if (isNew) passLooks(store, id);
  if (meta.animation) store.playing.add(meta);
}

function replaceParts(store: EntityStore, id: string, old: Part[], parts: Part[]): void {
  const held: [string, string][] = [], oldIds = new Set(old.map(({ name }) => partId(id, name)));
  for (const oldId of oldIds) {
    const slot = store.slot(oldId);
    for (const child of slot === -1 ? [] : store.findChildren(slot).map(at => store.meta[at]!.id)) {
      if (oldIds.has(child)) continue;
      store.setParent(child, undefined);
      held.push([child, oldId]);
    }
  }
  for (const { name, parent, motion } of old) if (parent === null || motion) store.remove(partId(id, name));

  const ids = new Set(parts.map(({ name }) => partId(id, name)));
  for (const { name, parent, mesh, translation, rotation, scale } of parts) {
    const part = partId(id, name);
    store.remove(part);
    const slot = store.add(part, mesh ? "mesh" : "pivot", PARTS, [], undefined, { translation, rotation, scale });
    store.meta[slot]!.owner = id;
    store.setParent(part, parent === null ? id : partId(id, parent));
  }
  // One that moves by itself is where it is on the others, but isn't attached to them
  for (const { name, motion } of parts) {
    if (!motion) continue;
    const slot = store.slot(partId(id, name));
    store.locals.set(store.rows.subarray(slot * STRIDE, slot * STRIDE + LOCAL), slot * LOCAL);
    store.setParent(partId(id, name), undefined);
  }
  for (const [child, part] of held) store.setParent(child, ids.has(part) ? part : id);
}

/** Have all that have a mesh be drawn as it is now, and get its parts. */
export function fitAllParts(store: EntityStore, mesh: string): void {
  // Gathered before any changes, as getting parts adds entities. A mesh may be registered while thousands are there
  const ids: string[] = [];
  for (let slot = 0; slot < store.count; slot++) {
    const meta = store.meta[slot];
    if (meta?.meshId === mesh && store.slot(meta.id) === slot) ids.push(meta.id);
  }
  for (const id of ids) {
    store.touchLook(store.slot(id));
    fitParts(store, id);
  }
}

/** The box around parts as they were made. */
export function measureParts(store: EntityStore, parts: Part[]): Bounds {
  const boxes = new Float32Array(parts.length * 6), all: Bounds[] = [];
  parts.forEach(({ mesh, bends }, i) => {
    const entry = mesh ? store.meshes.get(mesh) : undefined;
    boxes.set(entry && !bends ? [...entry.bounds.min, ...entry.bounds.max] : [1, 1, 1, -1, -1, -1], i * 6);
    if (bends && entry?.skin) all.push(findPosedBounds(placeAtRest(entry.skin.bones), entry.skin));
  });
  all.push(findPosedBounds(placeAtRest(parts), { boxes }));
  const around = (pick: (...of: number[]) => number, side: keyof Bounds): Bounds["min"] => {
    const [x, y, z] = [0, 1, 2].map(k => pick(...all.map(bounds => bounds[side][k])));
    return Number.isFinite(x) ? [x, y, z] : [0, 0, 0];
  };
  return { min: around(Math.min, "min"), max: around(Math.max, "max") };
}

/** The triangles of parts as they were made, as those of one mesh. */
export function mergeParts(store: EntityStore, parts: Part[]): Triangles {
  const { matrices: m } = placeAtRest(parts), pieces: Triangles[] = [];
  parts.forEach(({ mesh, bends }, part) => {
    const entry = mesh ? store.meshes.get(mesh) : undefined;
    if (!entry) return;
    if (bends && entry.skin) {
      pieces.push(bendTriangles(entry, entry.skin, placeAtRest(entry.skin.bones)));
      return;
    }
    const { positions: p, indices } = readTriangles(entry), positions = new Float32Array(p.length);
    for (let i = 0; i < p.length; i++) {
      const v = i - i % 3, r = part * 12 + i % 3 * 4;
      positions[i] = m[r] * p[v] + m[r + 1] * p[v + 1] + m[r + 2] * p[v + 2] + m[r + 3];
    }
    pieces.push({ positions, indices });
  });

  const positions = new Float32Array(pieces.reduce((sum, piece) => sum + piece.positions.length, 0));
  const indices = new Uint32Array(pieces.reduce((sum, piece) => sum + (piece.indices?.length ?? piece.positions.length / 3), 0));
  let corner = 0, at = 0;
  for (const { positions: from, indices: order } of pieces) {
    positions.set(from, corner * 3);
    for (let i = 0; i < (order?.length ?? from.length / 3); i++) indices[at++] = corner + (order ? order[i] : i);
    corner += from.length / 3;
  }
  return { positions, indices };
}
