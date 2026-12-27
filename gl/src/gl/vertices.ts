/** How the vertices of a mesh are kept on the card: as small as they can be without looking any different. */

import type { Geometry } from "./simplify.js";
import type { GpuMesh } from "./types.js";
import { MESH_STRIDE_BYTES, VERTEX_ATTRIBS } from "./shaders.js";

const [POSITION, NORMAL, UV] = ["a_position", "a_normal", "a_uv"].map(name => VERTEX_ATTRIBS.indexOf(name));

/** How far out of its picture a place may be and still count as in it, in parts of the picture. */
const ROUNDING = 1e-5;

/** The three parts of a normal of any length, in 10 bits each. */
function packNormal(x: number, y: number, z: number): number {
  const scale = 511 / (Math.sqrt(x * x + y * y + z * z) || 1);
  return (Math.round(x * scale) & 1023) | (Math.round(y * scale) & 1023) << 10 | (Math.round(z * scale) & 1023) << 20;
}

/**
 * The vertices of a mesh, each a position as it is, a normal in 4 bytes, and a place in its picture in 4 more, or
 * in 8 where some are out of the picture. `stride` is how many bytes each takes.
 */
export function packVertices({ positions, normals, uvs }: Geometry): { vertices: Float32Array; stride: number } {
  const count = positions.length / 3;
  const places = uvs?.length === count * 2 ? uvs : null, turns = normals?.length === count * 3 ? normals : null;
  const inPicture = !places || places.every(at => at >= -ROUNDING && at <= 1 + ROUNDING);
  const size = inPicture ? 5 : 6, vertices = new Float32Array(count * size);
  const words = new Uint32Array(vertices.buffer), shorts = new Uint16Array(vertices.buffer);
  for (let i = 0; i < count; i++) {
    const to = i * size, p = i * 3;
    for (let k = 0; k < 3; k++) vertices[to + k] = positions[p + k];
    words[to + 3] = turns ? packNormal(turns[p], turns[p + 1], turns[p + 2]) : packNormal(0, 1, 0);
    if (!places) continue;
    for (let k = 0; k < 2; k++) {
      const at = places[i * 2 + k];
      if (inPicture) shorts[(to + 4) * 2 + k] = Math.round(Math.min(Math.max(at, 0), 1) * 65535);
      else vertices[to + 4 + k] = at;
    }
  }
  return { vertices, stride: size * 4 };
}

/** Have the layout that is bound read the vertices of a mesh, or of a built-in shape when there is none, from a buffer. */
export function bindVertices(gl: WebGL2RenderingContext, buffer: WebGLBuffer | null, mesh: GpuMesh | null, withNormals: boolean): void {
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  const stride = mesh?.stride ?? MESH_STRIDE_BYTES;
  for (const at of withNormals ? [POSITION, NORMAL, UV] : [POSITION, UV]) gl.enableVertexAttribArray(at);
  gl.vertexAttribPointer(POSITION, 3, gl.FLOAT, false, stride, 0);
  if (withNormals) gl.vertexAttribPointer(NORMAL, mesh ? 4 : 3, mesh ? gl.INT_2_10_10_10_REV : gl.FLOAT, !!mesh, stride, 12);
  const isShort = stride === 20;
  gl.vertexAttribPointer(UV, 2, isShort ? gl.UNSIGNED_SHORT : gl.FLOAT, isShort, stride, mesh ? 16 : 24);
}
