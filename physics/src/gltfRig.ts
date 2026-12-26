/** What a glTF file says about movement: the skeletons its meshes follow, and its animations. */

import { isObject } from "@jexs/core";
import type { Bone, MeshAnimation, MeshSkin } from "./Mesh.js";

type Json = Record<string, unknown>;

/** Reads an accessor of the file by its index. */
export interface AccessorReader {
  /** The numbers as they are stored. */
  raw(accessor: number): ArrayLike<number>;
  /** The same as what they stand for: whole numbers that are parts of one, as fractions. */
  floats(accessor: number): Float32Array;
}

export interface Transform {
  translation: [number, number, number];
  rotation: [number, number, number, number];
  scale: [number, number, number];
}

const list = (value: unknown): Json[] => Array.isArray(value) ? value : [];

/** Decompose a glTF column-major 4x4 matrix into translation, quaternion, scale. */
function decomposeMatrix(m: number[]): Transform {
  const tx = m[12], ty = m[13], tz = m[14];
  const sx = Math.hypot(m[0], m[1], m[2]);
  const sy = Math.hypot(m[4], m[5], m[6]);
  const sz = Math.hypot(m[8], m[9], m[10]);
  const det = m[0] * (m[5] * m[10] - m[6] * m[9])
            - m[1] * (m[4] * m[10] - m[6] * m[8])
            + m[2] * (m[4] * m[9]  - m[5] * m[8]);
  const sxSigned = det < 0 ? -sx : sx;

  const r00 = m[0] / sxSigned, r01 = m[4] / sy, r02 = m[8]  / sz;
  const r10 = m[1] / sxSigned, r11 = m[5] / sy, r12 = m[9]  / sz;
  const r20 = m[2] / sxSigned, r21 = m[6] / sy, r22 = m[10] / sz;

  // Rotation matrix → quaternion
  const trace = r00 + r11 + r22;
  let qx = 0, qy = 0, qz = 0, qw = 1;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    qw = 0.25 / s;
    qx = (r21 - r12) * s;
    qy = (r02 - r20) * s;
    qz = (r10 - r01) * s;
  } else if (r00 > r11 && r00 > r22) {
    const s = 2 * Math.sqrt(1 + r00 - r11 - r22);
    qw = (r21 - r12) / s;
    qx = 0.25 * s;
    qy = (r01 + r10) / s;
    qz = (r02 + r20) / s;
  } else if (r11 > r22) {
    const s = 2 * Math.sqrt(1 + r11 - r00 - r22);
    qw = (r02 - r20) / s;
    qx = (r01 + r10) / s;
    qy = 0.25 * s;
    qz = (r12 + r21) / s;
  } else {
    const s = 2 * Math.sqrt(1 + r22 - r00 - r11);
    qw = (r10 - r01) / s;
    qx = (r02 + r20) / s;
    qy = (r12 + r21) / s;
    qz = 0.25 * s;
  }

  return {
    translation: [tx, ty, tz],
    rotation: [qx, qy, qz, qw],
    scale: [sxSigned, sy, sz],
  };
}

/** A node's place relative to its parent, which it has as a matrix or in parts. */
export function readTransform({ matrix, translation: t, rotation: r, scale: s }: Json): Transform {
  if (Array.isArray(matrix) && matrix.length === 16) return decomposeMatrix(matrix);
  return {
    translation: Array.isArray(t) && t.length === 3 ? [t[0], t[1], t[2]] : [0, 0, 0],
    rotation: Array.isArray(r) && r.length === 4 ? [r[0], r[1], r[2], r[3]] : [0, 0, 0, 1],
    scale: Array.isArray(s) && s.length === 3 ? [s[0], s[1], s[2]] : [1, 1, 1],
  };
}

/** This name, or with a number after it when it is taken. */
function makeUnique(name: string, taken: Set<string>): string {
  let unique = name;
  for (let i = 1; taken.has(unique); i++) unique = `${name}_${i}`;
  taken.add(unique);
  return unique;
}

/** What each node is called as a bone, by its index. Bones come first, so that one is called the same in a file without the other nodes. */
function nameNodes(nodes: Json[], skins: Json[]): string[] {
  const names: string[] = [], taken = new Set<string>();
  const joints = skins.flatMap(skin => skin.joints as number[]);
  for (const i of [...joints, ...nodes.keys()]) names[i] ??= makeUnique(String(nodes[i].name || `node_${i}`), taken);
  return names;
}

export interface Skeleton {
  bones: Bone[];
  /** Which bone a node is, by the node's index. */
  boneIndex: Map<number, number>;
}

/**
 * The skeleton of each skin, by the skin's index. Skins that share bones, as those of
 * a body and its clothes, share a skeleton. It has the nodes above its bones as well,
 * since they place it.
 */
function buildSkeletons(nodes: Json[], skins: Json[], names: string[]): Skeleton[] {
  const parents: number[] = [];
  nodes.forEach((node, i) => { for (const child of (node.children ?? []) as number[]) parents[child] = i; });

  let groups: { skins: number[]; joints: Set<number>; nodes: Set<number> }[] = [];
  skins.forEach((skin, index) => {
    const joints = new Set(skin.joints as number[]), above = new Set(joints);
    for (const joint of joints) {
      for (let i = parents[joint]; i !== undefined && !above.has(i); i = parents[i]) above.add(i);
    }
    const group = { skins: [index], joints, nodes: above };
    groups = groups.filter(other => {
      if (![...other.joints].some(i => group.nodes.has(i)) && ![...group.joints].some(i => other.nodes.has(i))) return true;
      group.skins.push(...other.skins);
      other.joints.forEach(i => group.joints.add(i));
      other.nodes.forEach(i => group.nodes.add(i));
      return false;
    });
    groups.push(group);
  });

  const skeletons: Skeleton[] = [];
  for (const group of groups) {
    const boneIndex = new Map<number, number>(), bones: Bone[] = [];
    const add = (node: number): void => {
      if (boneIndex.has(node)) return;
      const parent = parents[node];
      if (parent !== undefined) add(parent);
      boneIndex.set(node, bones.length);
      bones.push({ name: names[node], parent: parent === undefined ? null : names[parent], ...readTransform(nodes[node]) });
    };
    [...group.nodes].sort((a, b) => a - b).forEach(add);
    const skeleton = { bones, boneIndex };
    for (const skin of group.skins) skeletons[skin] = skeleton;
  }
  return skeletons;
}

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

/** The matrices that take a mesh to where each bone has it, 16 numbers for each. */
function readInverseBind(skin: Json, { bones, boneIndex }: Skeleton, read: AccessorReader): Float32Array {
  const out = new Float32Array(bones.length * 16);
  for (let i = 0; i < out.length; i += 16) out.set(IDENTITY, i);
  if (skin.inverseBindMatrices != null) {
    const matrices = read.floats(skin.inverseBindMatrices as number);
    (skin.joints as number[]).forEach((node, i) => out.set(matrices.subarray(i * 16, i * 16 + 16), boneIndex.get(node)! * 16));
  }
  return out;
}

/** Which bones each vertex follows and how much: the four it follows the most, adding up to 1. */
function readWeights(attributes: Record<string, number>, joints: Uint16Array, read: AccessorReader): Pick<MeshSkin, "indices" | "weights"> {
  const sets: { from: ArrayLike<number>; by: Float32Array }[] = [];
  for (let i = 0; attributes[`JOINTS_${i}`] != null && attributes[`WEIGHTS_${i}`] != null; i++) {
    sets.push({ from: read.raw(attributes[`JOINTS_${i}`]), by: read.floats(attributes[`WEIGHTS_${i}`]) });
  }
  const length = sets[0].by.length, indices = new Uint16Array(length), weights = new Float32Array(length);
  const most = [0, 0, 0, 0], bones = [0, 0, 0, 0];
  for (let at = 0; at < length; at += 4) {
    most.fill(0);
    bones.fill(0);
    for (const { from, by } of sets) {
      for (let i = at; i < at + 4; i++) {
        const least = most.indexOf(Math.min(...most));
        if (!(by[i] > most[least])) continue;
        most[least] = by[i];
        bones[least] = joints[from[i]];
      }
    }
    const sum = most[0] + most[1] + most[2] + most[3];
    // One that follows none is left to the first
    if (!sum) { most[0] = 1; bones[0] = joints[0]; }
    for (let i = 0; i < 4; i++) {
      weights[at + i] = most[i] / (sum || 1);
      indices[at + i] = bones[i];
    }
  }
  return { indices, weights };
}

const PATHS = ["translation", "rotation", "scale"] as const;
const INTERPOLATIONS = ["LINEAR", "STEP", "CUBICSPLINE"] as const;

function readAnimations(json: Json, names: string[], read: AccessorReader): Record<string, MeshAnimation> {
  // Many tracks have the same times. Copied, so that an animation doesn't hold on to the whole file
  const copies = new Map<number, Float32Array>();
  const copy = (accessor: number): Float32Array => {
    const known = copies.get(accessor) ?? read.floats(accessor).slice();
    copies.set(accessor, known);
    return known;
  };

  const out: Record<string, MeshAnimation> = {}, taken = new Set<string>();
  list(json.animations).forEach((animation, index) => {
    const samplers = list(animation.samplers), tracks: MeshAnimation["tracks"] = [];
    for (const { sampler, target } of list(animation.channels)) {
      const { node, path } = isObject(target) ? target : {};
      const kind = PATHS.find(p => p === path);
      if (!kind || typeof node !== "number") continue;
      const { input, output, interpolation } = samplers[sampler as number];
      tracks.push({
        bone: names[node],
        path: kind,
        interpolation: INTERPOLATIONS.find(i => i === interpolation) ?? "LINEAR",
        times: copy(input as number),
        values: copy(output as number),
      });
    }
    const duration = tracks.reduce((longest, { times }) => Math.max(longest, times[times.length - 1] ?? 0), 0);
    out[makeUnique(String(animation.name || `animation_${index}`), taken)] = { duration, tracks };
  });
  return out;
}

/** What a glTF file has of skeletons and animations. */
export function readRig(json: Json, read: AccessorReader): {
  animations: Record<string, MeshAnimation>;
  /** What each node is called as a bone. */
  names: string[];
  /** The skeleton of each skin. */
  skeletons: Skeleton[];
  /** The skins that nodes have a mesh with, undefined among them for a node without. */
  findSkins(mesh: number): (number | undefined)[];
  /** A skin for the vertices with these attributes. */
  readSkin(skin: number | undefined, attributes: Record<string, number>): MeshSkin | undefined;
} {
  const nodes = list(json.nodes), skins = list(json.skins);
  const names = nameNodes(nodes, skins), skeletons = buildSkeletons(nodes, skins, names);
  const inverseBinds: Float32Array[] = [];

  return {
    animations: readAnimations(json, names, read), names, skeletons,
    findSkins(mesh) {
      const found = new Set(nodes.flatMap(node => node.mesh === mesh ? [typeof node.skin === "number" ? node.skin : undefined] : []));
      return found.size > 0 ? [...found] : [undefined];
    },
    readSkin(index, attributes) {
      if (index === undefined || attributes.JOINTS_0 == null || attributes.WEIGHTS_0 == null) return undefined;
      const skin = skins[index], skeleton = skeletons[index];
      return {
        bones: skeleton.bones,
        inverseBind: inverseBinds[index] ??= readInverseBind(skin, skeleton, read),
        ...readWeights(attributes, Uint16Array.from(skin.joints as number[], node => skeleton.boneIndex.get(node)!), read),
      };
    },
  };
}
