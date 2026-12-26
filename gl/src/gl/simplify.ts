/** Simpler versions of a mesh, for where it is too small on the screen for the difference to be seen. */

import type { MeshoptSimplifier } from "meshoptimizer/simplifier";

export interface Geometry {
  positions: Float32Array;
  normals?: Float32Array;
  uvs?: Float32Array;
  indices?: Uint16Array | Uint32Array;
}

/** A version of a mesh: triangles between some of its vertices. */
export interface Level {
  indices: Uint16Array | Uint32Array;
  /** How far it is from the mesh, in the units of its positions. */
  error: number;
}

/** Under this many triangles a mesh costs next to nothing. */
const FEW = 64;

/** What part of the triangles of the one before it each version is to have, or else, if that loses too much, and how many there are at the most. */
const PARTS = [1 / 3, 1 / 2], MOST = 4;

/** One that saves less than this part isn't worth changing to. */
const WORTH = 0.25;

/** How far a version may be from the mesh, as a part of its size. */
const FARTHEST = 0.1;

/** How much of its surface a version has to keep. A tree keeps its shape as its leaves go one by one, but gets bald. */
const SURFACE = 0.8;

/** How much a normal that is off counts, to a place that is. */
const NORMAL_WEIGHT = 0.5;

/** Make the simpler versions of a mesh, each with fewer triangles than the one before it. */
export function makeLevels(simplifier: typeof MeshoptSimplifier, { positions, normals, uvs, indices }: Geometry): Level[] {
  const count = positions.length / 3;
  let from: Uint32Array = indices ? Uint32Array.from(indices) : Uint32Array.from({ length: count }, (_, i) => i);
  if (from.length < FEW * 3) return [];

  const attributes = new Float32Array(count * 5);
  for (let i = 0; i < count; i++) {
    for (let k = 0; k < 3; k++) attributes[i * 5 + k] = normals?.[i * 3 + k] ?? 0;
    for (let k = 0; k < 2; k++) attributes[i * 5 + 3 + k] = uvs?.[i * 2 + k] ?? 0;
  }
  if (!indices) from = joinVertices(positions, attributes);

  const size = simplifier.getScale(positions, 3), surface = measure(from, positions, 3, 0);
  const picture = uvs ? measure(from, attributes, 5, 3) : 0;
  // A picture that slides over the surface counts as far as it does
  const uvWeight = picture > 0 && size > 0 ? Math.min(10, Math.sqrt(surface / picture) / size) : 1;
  const weights = [NORMAL_WEIGHT, NORMAL_WEIGHT, NORMAL_WEIGHT, uvWeight, uvWeight];

  const levels: Level[] = [];
  let error = 0;
  const makeNext = (): boolean => PARTS.some(part => {
    const target = Math.floor(from.length / 3 * part) * 3;
    // Permissive, as a mesh with hard edges has no two triangles that share a vertex
    const [found, off] = simplifier.simplifyWithAttributes(from, positions, 3, attributes, 5, weights, null, target, FARTHEST, ["Permissive"]);
    if (found.length > from.length * (1 - WORTH) || measure(found, positions, 3, 0) < surface * SURFACE) return false;
    error += off * size;
    levels.push({ indices: count > 0xffff ? found : new Uint16Array(found), error });
    from = found;
    return true;
  });
  while (levels.length < MOST && makeNext());
  return levels;
}

/** The area of all triangles together, in space or, from the 2 numbers `at` a place on, in their picture. */
function measure(indices: Uint32Array, data: Float32Array, stride: number, at: number): number {
  let area = 0;
  const flat = at > 0;
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i] * stride + at, b = indices[i + 1] * stride + at, c = indices[i + 2] * stride + at;
    const ux = data[b] - data[a], uy = data[b + 1] - data[a + 1], uz = flat ? 0 : data[b + 2] - data[a + 2];
    const vx = data[c] - data[a], vy = data[c + 1] - data[a + 1], vz = flat ? 0 : data[c + 2] - data[a + 2];
    area += Math.sqrt((uy * vz - uz * vy) ** 2 + (uz * vx - ux * vz) ** 2 + (ux * vy - uy * vx) ** 2) / 2;
  }
  return area;
}

/** Indices for vertices that are written out for each triangle: those that are the same get the place of the first of them. */
function joinVertices(positions: Float32Array, attributes: Float32Array): Uint32Array {
  const count = positions.length / 3, room = 2 ** Math.ceil(Math.log2(count * 2)), table = new Int32Array(room).fill(-1);
  const places = new Uint32Array(positions.buffer, positions.byteOffset, positions.length);
  const isSame = (a: number, b: number) => {
    for (let k = 0; k < 3; k++) if (positions[a * 3 + k] !== positions[b * 3 + k]) return false;
    for (let k = 0; k < 5; k++) if (attributes[a * 5 + k] !== attributes[b * 5 + k]) return false;
    return true;
  };
  return Uint32Array.from({ length: count }, (_, i) => {
    let hash = 0;
    for (let k = 0; k < 3; k++) hash = Math.imul(hash ^ places[i * 3 + k], 0x5bd1e995) ^ (hash >>> 15);
    let at = (hash ^ (hash >>> 13)) & (room - 1);
    while (table[at] !== -1 && !isSame(table[at], i)) at = (at + 1) & (room - 1);
    return table[at] === -1 ? table[at] = i : table[at];
  });
}
