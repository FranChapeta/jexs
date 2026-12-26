import { test } from "node:test";
import assert from "node:assert/strict";
import { MeshoptSimplifier } from "meshoptimizer/simplifier";
import { createScene } from "./scene.js";
import { eyeOf, makeVersions, pickLevel, settleVersions } from "../src/gl/levels.js";
import { makeLevels, type Geometry } from "../src/gl/simplify.js";
import type { GlCamera, GlInstance, GpuMesh } from "../src/gl/types.js";

/** A ball of `n` by `n` squares. */
function makeBall(n: number) {
  const positions: number[] = [], uvs: number[] = [], indices: number[] = [];
  for (let i = 0; i <= n; i++) {
    for (let j = 0; j <= n; j++) {
      const up = i / n * Math.PI, around = j === n ? 0 : j / n * 2 * Math.PI;
      positions.push(Math.sin(up) * Math.cos(around), Math.cos(up), Math.sin(up) * Math.sin(around));
      uvs.push(j / n, i / n);
      if (i === n || j === n) continue;
      const at = i * (n + 1) + j;
      indices.push(at, at + 1, at + n + 1, at + 1, at + n + 2, at + n + 1);
    }
  }
  return { positions: new Float32Array(positions), normals: new Float32Array(positions), uvs: new Float32Array(uvs), indices: new Uint16Array(indices) };
}

test("each version of a mesh has fewer triangles and is further from it", async () => {
  await MeshoptSimplifier.ready;
  const ball = makeBall(40), levels = makeLevels(MeshoptSimplifier, ball);
  assert.ok(levels.length >= 3);
  let last = { count: ball.indices.length, error: 0 };
  for (const { indices, error } of levels) {
    assert.ok(indices.length < last.count * 0.75 && indices.length % 3 === 0);
    assert.ok(error > last.error);
    // Between its vertices a triangle cuts into the ball by no more than it is said to be off
    for (let i = 0; i < indices.length; i += 3) {
      const middle = [0, 1, 2].map(k => [0, 1, 2].reduce((sum, j) => sum + ball.positions[indices[i + j] * 3 + k] / 3, 0));
      assert.ok(1 - Math.hypot(...middle) < error * 2 + 0.01, `${1 - Math.hypot(...middle)} is over ${error}`);
    }
    last = { count: indices.length, error };
  }
});

test("a mesh without indices is simplified as one with them, and one of few triangles or of many small parts isn't", async () => {
  await MeshoptSimplifier.ready;
  const ball = makeBall(40);
  const spread = (from: Float32Array, size: number) => Float32Array.from([...ball.indices].flatMap(i => [...from.subarray(i * size, i * size + size)]));
  const loose: Geometry = { positions: spread(ball.positions, 3), normals: spread(ball.normals, 3), uvs: spread(ball.uvs, 2) };
  assert.ok(makeLevels(MeshoptSimplifier, loose).length >= 3);
  assert.deepEqual(makeLevels(MeshoptSimplifier, makeBall(4)), []);

  // Blades of grass, two triangles each
  const blades = Array.from({ length: 2000 }, (_, i) => [i % 50, 0, Math.floor(i / 50)]);
  const positions = new Float32Array(blades.flatMap(([x, y, z]) => [x, y, z, x + 0.1, y, z, x + 0.1, y + 1, z, x, y + 1, z]));
  const indices = new Uint16Array(blades.flatMap((_, i) => [0, 1, 2, 0, 2, 3].map(k => i * 4 + k)));
  assert.deepEqual(makeLevels(MeshoptSimplifier, { positions, indices }), []);
});

const camera = (z: number, more: object = {}) => ({ x: 0, y: 0, z, shakeX: 0, shakeY: 0, near: 0.1, fov: 90, ortho: false, ...more }) as GlCamera;
const gpu = (triangles: number) => ({ ibo: {}, indexCount: triangles * 3 }) as GpuMesh;

test("the version that is picked is off by less than a pixel for every camera, and doesn't go back and forth", () => {
  // Off by 0.01, one pixel of 200 at 90 degrees is at a distance of 1
  const versions = makeVersions([gpu(900), gpu(300), gpu(100)], [0, 0.01, 0.1]);
  const inst = { eyes: [], levels: new Uint8Array(1), spheres: new Float32Array([0, 0, 0, 0]), models: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]) } as unknown as GlInstance;
  const at = (...eyes: GlCamera[]) => {
    inst.eyes = eyes.map(eye => eyeOf(eye, 200));
    pickLevel(inst, 0, versions);
    return inst.levels[0];
  };
  assert.equal(at(camera(0.9)), 0);
  assert.equal(at(camera(1.1)), 0, "not yet sure");
  assert.equal(at(camera(1.4)), 1);
  assert.equal(at(camera(1.1)), 1, "still right");
  assert.equal(at(camera(0.9)), 0);
  assert.equal(at(camera(100)), 2);
  assert.equal(at(camera(100), camera(1.1)), 1, "another camera is near");
  inst.models[5] = 20;
  assert.equal(at(camera(15)), 0, "20 times as tall, it is off by as much more");
  inst.models[5] = 1;
  assert.equal(at(camera(100, { ortho: true, fov: 1 })), 0, "how far doesn't matter in ortho");
  assert.equal(at(camera(1, { ortho: true, fov: 100 })), 2);
});

test("a version that a few use is drawn as the next finer one, but not one that all do", () => {
  const settle = (...copies: number[]) => {
    const versions = makeVersions([gpu(9000), gpu(3000), gpu(1000), gpu(300)], [0, 1, 2, 3]);
    versions.copies = [...copies];
    settleVersions(versions);
    assert.deepEqual(versions.copies, [0, 0, 0, 0], "ready for the next frame");
    return copies.map((many, level) => many > 0 ? versions.drawn[level] : -1);
  };
  assert.deepEqual(settle(0, 0, 0, 1), [-1, -1, -1, 3]);
  assert.deepEqual(settle(5, 0, 0, 1), [0, -1, -1, 0]);
  assert.deepEqual(settle(5, 0, 0, 2), [0, -1, -1, 3]);
  assert.deepEqual(settle(1, 0, 1, 0), [0, -1, 0, -1]);
  assert.deepEqual(settle(1, 1, 1, 1), [0, 1, 1, 1], "together they are worth it");
  assert.deepEqual(settle(1, 100, 1, 1), [0, 1, 1, 1]);
});

test("a mesh with lod is drawn simpler from afar, and all of its versions are freed with it", async t => {
  const { run, frame, calls, draws, store } = await createScene(t, { perspective: true });
  const { positions, normals, uvs, indices } = makeBall(40), ball = { $glRegisterMesh: "ball", positions, normals, uvs, indices };
  const gpuOf = (id: string) => store.meshes.get(id)?.gpu as GpuMesh | undefined;
  const until = async (is: () => boolean) => { for (let i = 0; i < 200 && !is(); i++) await new Promise(done => setTimeout(done, 5)); };
  await run({ ...ball, lod: true });
  await run({ ...ball, $glRegisterMesh: "plain" });
  await run({ $entityAdd: "e", type: "mesh", mesh: "ball", translation: [0, 0, 0], scale: [1, 1, 1] });
  await until(() => !!gpuOf("ball")?.versions);
  const versions = gpuOf("ball")?.versions;
  assert.ok(versions && versions.meshes.length > 3);
  assert.equal(gpuOf("plain")?.versions, undefined);

  // Only one that was drawn has a layout
  const drawn = () => versions.meshes.map(({ vaos }) => vaos.length > 0);
  await run({ $glCamera: true, x: 0, y: 0, z: 2, lookAt: [0, 0, 0], far: 5000 });
  frame();
  assert.deepEqual(drawn(), versions.meshes.map((_, i) => i === 0));
  await run({ $glCamera: true, z: 2000 });
  frame();
  assert.equal(draws.length, 1);
  assert.deepEqual(drawn(), versions.meshes.map((_, i, { length }) => i === 0 || i === length - 1));

  // The same again changes nothing, and without `lod` it is another one
  calls.length = 0;
  await run({ ...ball, lod: true });
  assert.deepEqual(calls, []);
  await run(ball);
  assert.equal(calls.filter(call => call === "deleteBuffer").length, 1 + versions.meshes.length);
  assert.equal(gpuOf("ball")?.versions, undefined);

  // One that is replaced before its versions are made doesn't get them
  await run({ ...ball, lod: true });
  const gone = gpuOf("ball");
  await run(ball);
  await run({ ...ball, $glRegisterMesh: "later", lod: true });
  await until(() => !!gpuOf("later")?.versions);
  assert.ok(gpuOf("later")?.versions);
  assert.equal(gone?.versions, undefined);
});
