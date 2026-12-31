import { test } from "node:test";
import assert from "node:assert/strict";
import { MeshoptSimplifier } from "meshoptimizer/simplifier";
import { EntityStore, F_SY } from "@jexs/physics";
import { createScene } from "./scene.js";
import { findCapsuleEnd } from "../src/gl/geometry.js";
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
const gpu = (triangles: number) => ({ layout: { ibo: {} }, indexCount: triangles * 3 }) as GpuMesh;

test("the version that is picked is off by less than a pixel for every camera, and doesn't go back and forth", () => {
  // Off by 0.01, one pixel of 200 at 90 degrees is at a distance of 1
  const versions = makeVersions([gpu(900), gpu(300), gpu(100)], [0, 0.01, 0.1]);
  const store = new EntityStore(1), inst = { eyes: [], distanceScale: 1, levels: new Uint8Array(1), spheres: new Float32Array([0, 0, 0, 0]), store } as unknown as GlInstance;
  store.add("ball", "mesh", "", [], undefined, { scale: [1, 1, 1] });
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
  inst.distanceScale = 0.1;
  assert.equal(at(camera(1.3)), 2, "all is as if it were ten times as far");
  inst.distanceScale = 10;
  assert.equal(at(camera(9)), 0, "or as near");
  assert.equal(at(camera(14)), 1);
  inst.distanceScale = 1;
  store.rows[F_SY] = 20;
  assert.equal(at(camera(15)), 0, "20 times as tall, it is off by as much more");
  store.rows[F_SY] = 1;
  assert.equal(at(camera(100, { ortho: true, fov: 1 })), 0, "how far doesn't matter in ortho");
  assert.equal(at(camera(1, { ortho: true, fov: 100 })), 2);
});

test("a version that is given takes over nearer or further away by the scale of distances", () => {
  // For less than half of the view, which one of size 1 is from a distance of 1 on at 90 degrees
  const versions = makeVersions([gpu(900), gpu(300)], [0, 2], true);
  const pickedAt = (away: number, distanceScale: number) => {
    const inst = { eyes: [eyeOf(camera(away), 200)], distanceScale, levels: new Uint8Array(1), spheres: new Float32Array([0, 0, 0, 0.5]), store: new EntityStore(1) } as unknown as GlInstance;
    pickLevel(inst, 0, versions);
    return inst.levels[0];
  };
  assert.deepEqual([pickedAt(0.9, 1), pickedAt(1.1, 1)], [0, 1]);
  assert.deepEqual([pickedAt(0.45, 0.5), pickedAt(0.55, 0.5)], [0, 1]);
  assert.deepEqual([pickedAt(1.8, 2), pickedAt(2.2, 2)], [0, 1]);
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
  const drawn = () => versions.meshes.map(({ layout }) => layout.vao !== null);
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

test("a mesh is drawn as the ones given for how tall it is, which stay when it goes", async t => {
  const { run, frame, store } = await createScene(t, { perspective: true });
  const register = (id: string, size: number, more: object = {}) =>
    run({ $glRegisterMesh: id, positions: [-size, -size, 0, size, -size, 0, 0, size, 0], ...more });
  /** Whether a mesh was drawn, as only then it has a layout. */
  const wasDrawn = (id: string) => (store.meshes.get(id)?.gpu as GpuMesh).layout.vao !== null;
  // The one for the smallest is registered later, and the list is in no order
  await register("mid", 1.1);
  await register("oak", 1, { lod: [{ mesh: "flat", below: 0.1 }, { mesh: "mid", below: 0.5 }] });
  await run({ $entityAdd: "e", type: "mesh", mesh: "oak", translation: [0, 0, 0], scale: [1, 1, 1] });
  // The ball around it is 2 * sqrt(2) tall, and at 90 degrees the view is twice as tall as it is far
  const drawnAt = async (part: number) => {
    await run({ $glCamera: true, x: 0, y: 0, z: Math.SQRT2 / part, lookAt: [0, 0, 0], fov: 90, far: 5000 });
    const before = store.meshes.size, was = ["oak", "mid", "flat"].slice(0, before).map(wasDrawn);
    frame();
    return ["oak", "mid", "flat"].slice(0, before).findIndex((id, i) => wasDrawn(id) && !was[i]);
  };
  assert.equal(await drawnAt(0.6), 0);
  assert.equal(await drawnAt(0.4), 1);
  await register("flat", 0.9);
  assert.equal(await drawnAt(0.05), 2);

  // Nothing of the others goes with it, and those that go are left out
  await register("oak", 2);
  assert.ok(wasDrawn("mid") && wasDrawn("flat"));
  await register("oak", 1, { lod: [{ mesh: "mid", below: 0.5 }] });
  await run({ $meshRemove: "mid" });
  assert.equal((store.meshes.get("oak")?.gpu as GpuMesh).versions?.meshes.length, 1);
});

test("what takes the place of one with more versions of its mesh is drawn", async t => {
  const { run, frame } = await createScene(t, { perspective: true });
  const warned = t.mock.method(console, "warn", () => {});
  const register = (id: string, size: number, more: object = {}) =>
    run({ $glRegisterMesh: id, positions: [-size, -size, 0, size, -size, 0, 0, size, 0], ...more });
  await register("mid", 1.1);
  await register("flat", 0.9);
  await register("oak", 1, { lod: [{ mesh: "mid", below: 0.5 }, { mesh: "flat", below: 0.1 }] });
  await register("elm", 1.2, { lod: [{ mesh: "mid", below: 0.5 }] });
  await run({ $glCamera: true, x: 0, y: 0, z: 40, lookAt: [0, 0, 0], fov: 90, far: 5000 });
  await run({ $entityAdd: "a", type: "mesh", mesh: "oak", translation: [0, 0, 0], scale: [1, 1, 1] });
  frame();
  await run({ $entityRemove: "a" });
  await run({ $entityAdd: "b", type: "mesh", mesh: "elm", translation: [0, 0, 0], scale: [1, 1, 1] });
  frame();
  assert.deepEqual(warned.mock.calls.map(({ arguments: [said] }) => said), []);
});

test("an entity fades out toward the distance it is drawn to, and casts no shadow past it", async t => {
  const { run, frame, uploads } = await createScene(t, { perspective: true });
  await run({ $entityAdd: "sun", type: "light", directional: true, dirX: 0, dirY: -1, dirZ: 0, castShadow: true });
  for (const [id, x] of [["near", 0], ["far", 1]]) await run({ $entityAdd: id, type: "quad", translation: [x, 0, 0], scale: [1, 1, 1] });
  await run({ $entityUpdate: "far", drawDistance: 20 });
  assert.equal(await run({ $entityGet: "far", prop: "drawDistance" }), 20);
  /** How many cast a shadow, and how much is gone of each that is drawn, see `packCopy`. The scene is drawn after the shadows. */
  let turned = 0;
  const look = async (z: number, fov = 90) => {
    // For the shadows to be drawn again
    await run({ $entityUpdate: "sun", dirX: turned += 1e-3 });
    await run({ $glCamera: true, x: 1.5, y: 0.5, z: z + 0.5, lookAt: [1.5, 0.5, 0], fov, far: 500 });
    frame();
    const lists = (uploads.get("ARRAY_BUFFER") ?? []).filter(list => list instanceof Uint32Array), gone = [...lists.pop() ?? []].map(copy => (copy >>> 24) / 252);
    // Each camera has its own, and several parts of a shadow map may have the same entity
    return { shadows: new Set(lists[0]).size, gone: gone.sort() };
  };
  assert.deepEqual(await look(10), { shadows: 2, gone: [0, 0] });
  const { shadows, gone: [none, half] } = await look(19);
  assert.deepEqual([shadows, none], [2, 0]);
  assert.ok(Math.abs(half - 0.5) < 0.05, String(half));
  assert.deepEqual(await look(21), { shadows: 1, gone: [0] });
  assert.deepEqual(await look(21, 60), { shadows: 1, gone: [0] });
  assert.deepEqual(await look(35, 30), { shadows: 2, gone: [0, 0] }, "zoomed in");
  assert.deepEqual(await look(44, 30), { shadows: 1, gone: [0] });
  // One that looks from above and never goes by how far things are counts only while its picture is seen
  await run({ $glCamera: "map", x: 0, y: 50, z: 0.01, lookAt: [0, 0, 0], ortho: true, fov: 40, width: 16, height: 16 });
  assert.deepEqual((await look(21)).shadows, 1);
  await run({ $entityUpdate: "near", texture: "map" });
  assert.deepEqual((await look(21)).shadows, 2);
  await run({ $glCameraRemove: "map" });
  await run({ $glSettings: true, distanceScale: 1.5 });
  assert.deepEqual(await look(21), { shadows: 2, gone: [0, 0] });
  assert.deepEqual(await look(31), { shadows: 1, gone: [0] });
  await run({ $glSettings: true, distanceScale: { $var: "missing" } });
  assert.deepEqual(await look(21), { shadows: 2, gone: [0, 0] }, "it stays as it is");
  assert.equal(await run({ $entityGet: "far", prop: "drawDistance" }), 20);
  await run({ $entityUpdate: "far", drawDistance: null });
  assert.deepEqual(await look(22), { shadows: 2, gone: [0, 0] });
  // By its size, with a radius of 0.87, and then of 1.5
  await run({ $glSettings: true, distanceScale: 1 });
  await run({ $entityUpdate: "far", drawDistance: { times: 20, least: 5 } });
  assert.deepEqual([await look(12), await look(18)], [{ shadows: 2, gone: [0, 0] }, { shadows: 1, gone: [0] }]);
  await run({ $entityUpdate: "far", scale: [2, 2, 1] });
  assert.deepEqual([await look(24), await look(31)], [{ shadows: 2, gone: [0, 0] }, { shadows: 1, gone: [0] }]);
  await run({ $entityUpdate: "far", drawDistance: { times: 1, least: 20 } });
  assert.deepEqual([(await look(17)).shadows, (await look(21)).shadows], [2, 1]);
});

test("a capsule's round ends are as long as those it collides with, whatever size it is given", async t => {
  assert.deepEqual([findCapsuleEnd(1, 1, 2), findCapsuleEnd(1, 1, 4), findCapsuleEnd(1, 1, 0.5)], [25, 13, 50]);
  const { run, frame, uploads } = await createScene(t, { perspective: true });
  await run({ $glCamera: true, x: 0.5, y: 0.5, z: 8, lookAt: [0.5, 0.5, 0] });
  /** Whether vertices with a ring at this height, where a round end meets the side, were uploaded in the frame. */
  const hasRing = (height: number) => {
    frame();
    return [...uploads.values()].flat().some(list => list instanceof Float32Array && list.some((n, i) => i % 8 === 2 && n === Math.fround(height)));
  };
  await run({ $entityAdd: "a", type: "capsule", translation: [0, 0, 0], scale: [1, 1, 2] });
  assert.ok(hasRing(0.25));
  await run({ $entityUpdate: "a", scale: [1, 1, 4] });
  assert.ok(hasRing(0.13));
});
