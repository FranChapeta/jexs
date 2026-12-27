import { test } from "node:test";
import assert from "node:assert/strict";
import { getRoundedCubeVerts, SHAPE_3D, SHAPE_FLAT, shareVertices } from "../src/gl/geometry.js";
import { MESH_STRIDE } from "../src/gl/shaders.js";

test("the triangles of every shape go around counterclockwise as seen from where their normals point", () => {
  const shapes = { ...SHAPE_3D, rounded: getRoundedCubeVerts(0.1) };
  for (const [name, verts] of [...Object.entries(shapes), ...Object.entries(SHAPE_FLAT)]) {
    for (let at = 0; at < verts.length; at += 3 * MESH_STRIDE) {
      const [a, b, c] = [0, 1, 2].map(i => verts.subarray(at + i * MESH_STRIDE, at + i * MESH_STRIDE + 6));
      const [ux, uy, uz, vx, vy, vz] = [b, c].flatMap(p => [p[0] - a[0], p[1] - a[1], p[2] - a[2]]);
      const across = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
      const along = across.reduce((sum, v, i) => sum + v * (a[3 + i] + b[3 + i] + c[3 + i]), 0);
      // Those at the tip of a round shape are flat
      assert.ok(along > -1e-9, `${name}, triangle ${at / 3 / MESH_STRIDE}`);
    }
  }
});

test("a shape whose triangles share their vertices has the same triangles, and no vertex twice", () => {
  for (const [name, verts] of Object.entries({ ...SHAPE_3D, ...SHAPE_FLAT, rounded: getRoundedCubeVerts(0.1) })) {
    const { vertices, indices } = shareVertices(verts), read = (i: number) => vertices.subarray(i * MESH_STRIDE, (i + 1) * MESH_STRIDE);
    assert.equal(indices.length, verts.length / MESH_STRIDE, name);
    indices.forEach((index, i) => {
      const corner = verts.subarray(i * MESH_STRIDE, (i + 1) * MESH_STRIDE);
      assert.ok(read(index).every((v, k) => v === corner[k]), `${name}, corner ${i}`);
    });
    const count = vertices.length / MESH_STRIDE;
    assert.equal(new Set(Array.from({ length: count }, (_, i) => read(i).join())).size, count, name);
  }
});
