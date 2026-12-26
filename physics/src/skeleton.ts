/**
 * What meshes with a skeleton look like as they bend.
 *
 * An entity has the bones as parts, see `fitParts`. Its pose is where they are; a mesh of its own or
 * of another entity that follows them is bent by that: each vertex goes with its bones, by how much
 * it follows each.
 */

import { STRIDE, F_TX, F_SX, F_QX, type EntityMeta, type EntityStore } from "./EntityStore.js";
import type { Bone, Bounds, EntrySkin, MeshEntry, Triangles } from "./Mesh.js";
import { readTriangles } from "./collision.js";
import { partId } from "./parts.js";

/** Where the bones of an entity are. */
export interface Pose {
  /** Another number each time that changes, and never that of another pose. */
  version: number;
  /** For each bone, what takes a point from it to the entity: three rows of four numbers. */
  matrices: Float32Array;
}

interface KnownPose extends Pose {
  bones: Bone[];
  drawn: boolean;
  /** The place in the list of the one each is on, or -1. */
  parents: number[];
  ids: string[];
  /** The entity each is, or null if there is none, and its slot. */
  metas: (EntityMeta | null)[];
  slots: number[];
  /** What each has of a transform, 10 numbers. */
  locals: Float64Array;
}

/** The poses of entities, by the one that has the bones. */
const _poses = new WeakMap<EntityMeta, KnownPose[]>();
let _version = 0;

function makePose(owner: string, bones: Bone[], drawn: boolean): KnownPose {
  const places = new Map(bones.map(({ name }, i) => [name, i]));
  return {
    version: 0, matrices: new Float32Array(bones.length * 12), bones, drawn,
    parents: bones.map(({ parent }) => parent === null ? -1 : places.get(parent) ?? -1),
    ids: bones.map(({ name }) => partId(owner, name)),
    metas: bones.map(() => null), slots: bones.map(() => -1),
    locals: new Float64Array(bones.length * 10).fill(NaN),
  };
}

/**
 * The pose for these bones of what an entity follows: itself, or the one its `skeleton` names. A bone that has
 * no entity is at rest on the one it is on. With `drawn` it is as it is drawn in this frame, between two steps.
 */
export function findPose(store: EntityStore, slot: number, bones: Bone[], drawn: boolean): Pose | null {
  const meta = store.meta[slot];
  if (!meta) return null;
  const owner = meta.skeleton === undefined ? meta : store.meta[store.slot(meta.skeleton)] ?? meta;
  let poses = _poses.get(owner);
  if (!poses) _poses.set(owner, poses = []);
  let pose = poses.find(known => known.bones === bones && known.drawn === drawn);
  if (!pose) poses.push(pose = makePose(owner.id, bones, drawn));

  const { data, renderPos, renderRot } = store, { ids, metas, slots, locals } = pose;
  let changed = false;
  const set = (at: number, value: number) => {
    if (locals[at] === value) return;
    locals[at] = value;
    changed = true;
  };
  for (let i = 0; i < bones.length; i++) {
    const at = i * 10;
    // Its slot is another's when something else is removed
    if (metas[i] === null || store.meta[slots[i]] !== metas[i]) {
      slots[i] = store.slot(ids[i]);
      metas[i] = store.meta[slots[i]] ?? null;
    }
    if (metas[i] === null) {
      const { translation, rotation, scale } = bones[i];
      for (let k = 0; k < 3; k++) {
        set(at + k, translation[k]);
        set(at + 7 + k, scale[k]);
      }
      for (let k = 0; k < 4; k++) set(at + 3 + k, rotation[k]);
      continue;
    }
    const s = slots[i], b = s * STRIDE;
    for (let k = 0; k < 3; k++) {
      set(at + k, drawn ? renderPos[s * 3 + k] : data[b + F_TX + k]);
      set(at + 7 + k, data[b + F_SX + k]);
    }
    for (let k = 0; k < 4; k++) set(at + 3 + k, drawn ? renderRot[s * 4 + k] : data[b + F_QX + k]);
  }
  if (changed) {
    placeBones(pose);
    pose.version = ++_version;
  }
  return pose;
}

/** Where bones are when nothing has moved them. */
export function placeAtRest(bones: Bone[]): Pose {
  const pose = makePose("", bones, false);
  bones.forEach(({ translation, rotation, scale }, i) => pose.locals.set([...translation, ...rotation, ...scale], i * 10));
  placeBones(pose);
  return pose;
}

/** Work out where each bone is from what it has of a transform and the one it is on. */
function placeBones({ parents, locals: l, matrices: m }: KnownPose): void {
  for (let i = 0; i < parents.length; i++) {
    const at = i * 10, x = l[at + 3], y = l[at + 4], z = l[at + 5], w = l[at + 6], sx = l[at + 7], sy = l[at + 8], sz = l[at + 9];
    const r00 = (1 - 2 * (y * y + z * z)) * sx, r01 = 2 * (x * y - w * z) * sy, r02 = 2 * (x * z + w * y) * sz;
    const r10 = 2 * (x * y + w * z) * sx, r11 = (1 - 2 * (x * x + z * z)) * sy, r12 = 2 * (y * z - w * x) * sz;
    const r20 = 2 * (x * z - w * y) * sx, r21 = 2 * (y * z + w * x) * sy, r22 = (1 - 2 * (x * x + y * y)) * sz;
    const tx = l[at], ty = l[at + 1], tz = l[at + 2], p = parents[i] * 12;
    for (let row = 0; row < 3; row++) {
      const a = p < 0 ? +(row === 0) : m[p + row * 4], b = p < 0 ? +(row === 1) : m[p + row * 4 + 1];
      const c = p < 0 ? +(row === 2) : m[p + row * 4 + 2], d = p < 0 ? 0 : m[p + row * 4 + 3], o = i * 12 + row * 4;
      m[o] = a * r00 + b * r10 + c * r20;
      m[o + 1] = a * r01 + b * r11 + c * r21;
      m[o + 2] = a * r02 + b * r12 + c * r22;
      m[o + 3] = a * tx + b * ty + c * tz + d;
    }
  }
}

/** Write what takes a vertex of a mesh with each bone, from where the mesh has it to where the bone does: three rows of four numbers for each. */
export function bendMatrices({ matrices: m }: Pose, { inverseBind: v }: EntrySkin, out: Float32Array, at = 0): void {
  for (let i = 0; i < m.length; i += 12) {
    const b = i / 12 * 16;
    for (let row = i; row < i + 12; row += 4) {
      for (let column = 0; column < 4; column++) {
        const c = b + column * 4;
        out[at++] = m[row] * v[c] + m[row + 1] * v[c + 1] + m[row + 2] * v[c + 2] + (column === 3 ? m[row + 3] : 0);
      }
    }
  }
}

/** For each bone, the box around the vertices that follow it, as the bone sees them: its lowest corner and its highest. One that none do has none, with the lowest over the highest. */
export function makeBoxes(positions: Float32Array, { bones, inverseBind: v, indices, weights }: Pick<EntrySkin, "bones" | "inverseBind"> & { indices: Uint16Array; weights: Float32Array }): Float32Array {
  const boxes = new Float32Array(bones.length * 6);
  for (let i = 0; i < boxes.length; i++) boxes[i] = i % 6 < 3 ? Infinity : -Infinity;
  for (let i = 0; i < indices.length; i++) {
    if (!(weights[i] > 0)) continue;
    const p = (i >> 2) * 3, b = indices[i] * 16, box = indices[i] * 6;
    for (let k = 0; k < 3; k++) {
      const at = v[b + k] * positions[p] + v[b + 4 + k] * positions[p + 1] + v[b + 8 + k] * positions[p + 2] + v[b + 12 + k];
      boxes[box + k] = Math.min(boxes[box + k], at);
      boxes[box + 3 + k] = Math.max(boxes[box + 3 + k], at);
    }
  }
  return boxes;
}

/** A box around a mesh in a pose. Each vertex is somewhere between where its bones have it, so within the boxes of those. */
export function findPosedBounds({ matrices: m }: Pose, { boxes }: Pick<EntrySkin, "boxes">): Bounds {
  const min: Bounds["min"] = [Infinity, Infinity, Infinity], max: Bounds["max"] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0, b = 0; b < boxes.length; i += 12, b += 6) {
    if (boxes[b] > boxes[b + 3]) continue;
    const hx = (boxes[b + 3] - boxes[b]) / 2, hy = (boxes[b + 4] - boxes[b + 1]) / 2, hz = (boxes[b + 5] - boxes[b + 2]) / 2;
    const cx = boxes[b] + hx, cy = boxes[b + 1] + hy, cz = boxes[b + 2] + hz;
    for (let k = 0; k < 3; k++) {
      const r = i + k * 4, middle = m[r] * cx + m[r + 1] * cy + m[r + 2] * cz + m[r + 3];
      const half = Math.abs(m[r]) * hx + Math.abs(m[r + 1]) * hy + Math.abs(m[r + 2]) * hz;
      min[k] = Math.min(min[k], middle - half);
      max[k] = Math.max(max[k], middle + half);
    }
  }
  return { min, max };
}

/** The triangles of a mesh as it is bent in a pose. */
export function bendTriangles(entry: MeshEntry, skin: EntrySkin, pose: Pose): Triangles {
  // Kept once they were read back from a renderer
  const from = skin.triangles ?? (entry.positions ? { positions: entry.positions, indices: entry.indices, follows: skin.follows } : skin.triangles = readTriangles(entry));
  const { positions, indices, follows } = from;
  if (!follows) return from;
  const bend = new Float32Array(pose.matrices.length), out = new Float32Array(positions.length);
  bendMatrices(pose, skin, bend);
  for (let i = 0; i < follows.indices.length; i++) {
    const weight = follows.weights[i], p = (i >> 2) * 3, b = follows.indices[i] * 12;
    if (weight === 0) continue;
    for (let k = 0; k < 3; k++) {
      const r = b + k * 4;
      out[p + k] += weight * (bend[r] * positions[p] + bend[r + 1] * positions[p + 1] + bend[r + 2] * positions[p + 2] + bend[r + 3]);
    }
  }
  return { positions: out, indices };
}
