import { test } from "node:test";
import assert from "node:assert/strict";
import { packVertices } from "../src/gl/vertices.js";

const positions = new Float32Array([1.1, -200.3, 0.007, 4, 5, 6]);

/** What the card makes of a normal in 10 bits a part. */
function readNormal(vertices: Float32Array, at: number): number[] {
  const word = new Uint32Array(vertices.buffer)[at];
  return [0, 10, 20].map(from => ((word >> from) << 22 >> 22) / 511);
}

test("a vertex keeps its position as it is, and its normal and place in the picture in 4 bytes each", () => {
  const { vertices, stride } = packVertices({ positions, normals: new Float32Array([0, 0, -1, 0.6, -0.8, 0]), uvs: new Float32Array([0, 1, 0.3, 0.7000001]) });
  assert.equal(stride, 20);
  assert.equal(vertices.byteLength, 40);
  assert.deepEqual([...vertices.subarray(0, 3), ...vertices.subarray(5, 8)], [...positions]);
  assert.deepEqual(readNormal(vertices, 3), [0, 0, -1]);
  readNormal(vertices, 8).forEach((x, i) => assert.ok(Math.abs(x - [0.6, -0.8, 0][i]) < 0.001));
  const places = [8, 9, 18, 19].map(at => new Uint16Array(vertices.buffer)[at] / 65535);
  [0, 1, 0.3, 0.7].forEach((at, i) => assert.ok(Math.abs(places[i] - at) < 1e-5));
});

test("places out of the picture are kept as they are, and rounding doesn't put one out of it", () => {
  const { vertices, stride } = packVertices({ positions, uvs: new Float32Array([-3.25, 0, 40.5, 1]) });
  assert.equal(stride, 24);
  assert.deepEqual([...vertices.subarray(4, 6), ...vertices.subarray(10, 12)], [-3.25, 0, 40.5, 1]);
  assert.equal(packVertices({ positions, uvs: new Float32Array([-1e-6, 0, 1.000001, 1]) }).stride, 20);
});

test("a normal of any length is one of 1, and a mesh without them has all point up", () => {
  assert.deepEqual(readNormal(packVertices({ positions, normals: new Float32Array([5, 0, 0, 0, 0, 0.1]) }).vertices, 3), [1, 0, 0]);
  assert.deepEqual(readNormal(packVertices({ positions }).vertices, 8), [0, 1, 0]);
});
