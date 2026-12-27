/**
 * What an entity gets from its mesh besides itself: the bones of a skeleton, or all that is in a file.
 * Each is an entity attached to it or to another of its parts, and is moved as any other.
 */

import { STRIDE, F_CR, F_OPACITY, DIRTY_VISUAL, type EntityMeta, type EntityStore } from "./EntityStore.js";
import type { Bounds, Part, Triangles } from "./Mesh.js";
import { readTriangles } from "./collision.js";
import { bendTriangles, findPosedBounds, placeAtRest } from "./skeleton.js";

/** The id of the entity that is a part of another. */
export const partId = (owner: string, part: string): string => `${owner}/${part}`;

/** The group of all parts, which no other entity is meant to be in. */
const PARTS = "parts";

/** What an entity looks like that its parts do too, by the name it is given with. */
const LOOKS = {
  texture: "textureName", normalMap: "normalMap", normalScale: "normalScale", alphaCutoff: "alphaCutoff", doubleSided: "doubleSided",
  shader: "shader", blend: "blend", emissive: "emissive", castShadow: "castShadow",
  depthTest: "depthTest", depthBias: "depthBias", drawDistance: "drawDistance", outline: "outline",
} as const satisfies Record<string, keyof EntityMeta>;

/** Have the parts of an entity that are drawn look as it does, in all or only in what has one of these names. */
export function passLooks(store: EntityStore, id: string, names?: string[]): void {
  const slot = store.slot(id), from = store.meta[slot], b = slot * STRIDE, d = store.data;
  if (!from?.model) return;
  const has = (name: string) => !names || names.includes(name);
  const looks = Object.fromEntries(Object.entries(LOOKS).filter(([name]) => has(name)).map(([, field]) => [field, from[field]]));
  for (const { name, mesh } of from.parts ?? []) {
    const at = store.slot(partId(id, name)), meta = store.meta[at];
    if (!mesh || !meta) continue;
    Object.assign(meta, looks);
    if (has("color")) d.copyWithin(at * STRIDE + F_CR, b + F_CR, b + F_CR + 4);
    if (has("opacity")) d[at * STRIDE + F_OPACITY] = d[b + F_OPACITY];
    meta.dirty |= DIRTY_VISUAL;
  }
}

/** Whether two lists have the same parts, whatever their meshes and places. */
const isAlike = (a: Part[], b: Part[]): boolean =>
  a.length === b.length && a.every(({ name, parent, mesh }, i) => name === b[i].name && parent === b[i].parent && !mesh === !b[i].mesh);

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
    part.meshId = mesh;
    part.skeleton = bends ? meta.skeleton ?? id : undefined;
    part.dirty |= DIRTY_VISUAL;
    store.repackCollision(slot);
  }
  if (isNew) passLooks(store, id);
  if (meta.animation) store.playing.add(meta);
}

function replaceParts(store: EntityStore, id: string, old: Part[], parts: Part[]): void {
  const held: [string, string][] = [], oldIds = new Set(old.map(({ name }) => partId(id, name)));
  for (const oldId of oldIds) {
    for (const child of store.meta[store.slot(oldId)]?.children.slice() ?? []) {
      if (oldIds.has(child)) continue;
      store.setParent(child, undefined);
      held.push([child, oldId]);
    }
  }
  for (const { name, parent } of old) if (parent === null) store.remove(partId(id, name));

  const ids = new Set(parts.map(({ name }) => partId(id, name)));
  for (const { name, parent, mesh, translation, rotation, scale } of parts) {
    const part = partId(id, name);
    store.remove(part);
    const slot = store.add(part, mesh ? "mesh" : "pivot", PARTS, [], undefined, { translation, rotation, scale });
    store.meta[slot]!.owner = id;
    store.setParent(part, parent === null ? id : partId(id, parent));
  }
  for (const [child, part] of held) store.setParent(child, ids.has(part) ? part : id);
  // Others may have been attached to them before they were there
  for (const other of store.meta) {
    if (other?.parent && ids.has(other.parent) && !store.meta[store.slot(other.parent)]?.children.includes(other.id)) store.setParent(other.id, other.parent);
  }
}

/** Have all that have a mesh get its parts. */
export function fitAllParts(store: EntityStore, mesh: string): void {
  const ids = store.meta.flatMap(meta => meta?.meshId === mesh && store.meta[store.slot(meta.id)] === meta ? meta.id : []);
  for (const id of ids) fitParts(store, id);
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
