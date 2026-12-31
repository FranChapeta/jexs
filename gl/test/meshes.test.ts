import { test } from "node:test";
import assert from "node:assert/strict";
import { registerMesh } from "@jexs/physics";
import { createScene } from "./scene.js";

const mesh = (size: number, more: object = {}) => ({
  $glRegisterMesh: "rock",
  positions: [0, 0, 0, size, 0, 0, 0, size, 0],
  indices: [0, 1, 2],
  ...more,
});

test("a mesh replaces the one with its id, and what that had on the card is freed", async t => {
  const { run, frame, calls, draws, store } = await createScene(t, { perspective: true });
  for (const step of [
    { $glCamera: true, x: 0, y: 0, z: 20, lookAt: [0, 0, 0] }, mesh(1),
    { $entityAdd: "e", type: "mesh", mesh: "rock", translation: [0, 0, 0], scale: [1, 1, 1] },
  ]) await run(step);
  frame();
  const count = (name: string) => calls.filter(call => call === name).length;

  calls.length = 0;
  await run(mesh(1));
  await run({ $glRegisterMesh: "rock" });
  assert.deepEqual(calls, [], "the same mesh isn't uploaded again");

  await run(mesh(2));
  assert.equal(count("createBuffer"), 2);
  assert.equal(count("deleteBuffer"), 2);
  assert.ok(count("deleteVertexArray") > 0, "a layout would keep its buffers");
  assert.ok(frame());
  assert.equal(draws.length, 1);

  // As the physics op does it, on a mesh that is drawn
  calls.length = 0;
  registerMesh(store, "rock", mesh(3));
  assert.equal(count("deleteBuffer"), 2);
  assert.ok(frame());
  assert.equal(draws.length, 1);
});

test("a mesh that is removed is freed on the card, and what still has it says so once", async t => {
  const { run, frame, calls, draws } = await createScene(t, { perspective: true });
  const warned = t.mock.method(console, "warn", () => {});
  await run({ $glCamera: true, x: 0, y: 0, z: 20, lookAt: [0, 0, 0] });
  await run(mesh(1));
  for (const id of ["a", "b"]) await run({ $entityAdd: id, type: "mesh", mesh: "rock", translation: [0, 0, 0], scale: [1, 1, 1] });
  frame();
  assert.equal(draws.length, 1);

  calls.length = 0;
  await run({ $meshRemove: "rock" });
  assert.equal(calls.filter(call => call === "deleteBuffer").length, 2);
  assert.ok(!calls.includes("createBuffer"));
  for (let i = 0; i < 3; i++) {
    await run({ $entityUpdate: "a", opacity: 1 - i / 10 });
    assert.ok(frame());
    assert.equal(draws.length, 0);
  }
  assert.deepEqual(warned.mock.calls.map(call => call.arguments), [["[GL] 'a' isn't drawn: no mesh 'rock' (register it with $glRegisterMesh)"]]);

  await run(mesh(1));
  await run({ $entityUpdate: "a", opacity: 1 });
  frame();
  assert.equal(draws.length, 1);
});

test("a picture that only a replaced mesh had is freed, and not one that others have or that was parsed again", async t => {
  const { run, calls } = await createScene(t, { perspective: true });
  t.mock.method(globalThis, "fetch", async () => { throw new Error("no pictures are fetched"); });
  Object.defineProperty(globalThis, "createImageBitmap", { value: async () => ({ width: 1, height: 1, close() {} }), configurable: true });
  t.after(() => Reflect.deleteProperty(globalThis, "createImageBitmap"));
  const settle = () => new Promise(done => setTimeout(done, 5));
  const picture = (...bytes: number[]) => new Blob([new Uint8Array(bytes)], { type: "image/png" });
  const looks = (normalUri: Blob) => ({ uvs: [0, 0, 1, 0, 0, 1], material: { normalUri } });
  const freed = () => calls.filter(call => call === "deleteTexture").length;
  const made = () => calls.filter(call => call === "createTexture").length, before = made();
  const first = picture(1), second = picture(1, 2);
  await run(mesh(1, looks(first)));
  await run({ ...mesh(1, looks(second)), $glRegisterMesh: "other" });
  while (made() < before + 2) await settle();

  calls.length = 0;
  await run(mesh(1, looks(picture(1))));
  assert.deepEqual(calls, []);
  await run(mesh(1, looks(second)));
  assert.equal(freed(), 1);
  await run(mesh(1));
  assert.equal(freed(), 1, "the other mesh has it");

  // Replaced while its picture is on its way
  await run(mesh(1, looks(picture(1, 2, 3))));
  await run(mesh(2));
  calls.length = 0;
  await settle();
  assert.ok(!calls.includes("createTexture"));
});

test("a mesh is only kept on the card, and comes back from there once for what goes by its triangles", async t => {
  const reads: number[] = [];
  const { run, frame, calls, store } = await createScene(t, { perspective: true }, undefined, {
    getBufferSubData: (_target: unknown, _from: number, to: Float32Array | Uint16Array) => {
      reads.push(to.length);
      if (to instanceof Float32Array) [0, 0, 0, 1, 0, 0, 0, 1, 0].forEach((x, i) => { to[Math.floor(i / 3) * 5 + i % 3] = x; });
      else to.set([0, 1, 2]);
    },
  });
  await run(mesh(1));
  await new Promise(done => setTimeout(done));
  const rock = store.meshes.get("rock");
  assert.deepEqual([rock?.positions, rock?.indices], [undefined, undefined]);
  await run({ $entityAdd: "e", type: "mesh", mesh: "rock", translation: [0, 0, 0], scale: [1, 1, 1] });
  frame();
  assert.deepEqual(reads, []);

  const hits = () => run({ $glRaycast: true, from: [0.2, 0.2, 5], dir: [0, 0, -1] });
  const [hit] = await hits() as { distance: number }[];
  assert.ok(Math.abs(hit.distance - 5) < 1e-6);
  assert.deepEqual(reads, [15, 3]);
  await hits();
  assert.equal(reads.length, 2);

  // What it was is still known
  calls.length = 0;
  await run(mesh(1));
  assert.deepEqual(calls, []);
  await run(mesh(1, { normals: [0, 0, 1, 0, 0, 1, 0, 0, 1] }));
  assert.ok(calls.includes("bufferData"));
});

test("a mesh that bodies collide as keeps its triangles, and one that is only that isn't put on the card", async t => {
  const reads: number[] = [], { run, store, calls, frame, draws } = await createScene(t, { perspective: true }, undefined, { getBufferSubData: () => { reads.push(1); } });
  await run(mesh(1));
  await run({ $entityAdd: "e", type: "mesh", mesh: "rock", physics: true, fixed: true, translation: [0, 0, 0], scale: [1, 1, 1] });
  await new Promise(done => setTimeout(done));
  const rock = store.meshes.get("rock");
  assert.equal(rock?.positions?.length, 9);
  assert.equal(rock?.normals, undefined);
  assert.equal((await run({ $glRaycast: true, from: [0.2, 0.2, 5], dir: [0, 0, -1] }) as unknown[]).length, 1);
  assert.deepEqual(reads, []);
  // It is still known by all it had
  calls.length = 0;
  await run(mesh(1));
  assert.deepEqual(calls, []);

  const at = { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] }, shape = { positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] };
  const nodes = [{ id: "f", parent: null, ...at }, { id: "f/hut", name: "hut", parent: "f", ...at, mesh: "f/walls", collider: { shape: "mesh", mesh: "f/simple" } }];
  await run({ $glRegisterMesh: "hut", scene: { meshes: { "f/walls": shape, "f/simple": { ...shape, positions: [0, 0, 0, 2, 0, 0, 0, 2, 0] } }, nodes }, node: "hut" });
  const hut = store.meshes.get("hut"), [simple] = hut?.meshes?.values() ?? [];
  assert.ok(hut?.gpu);
  assert.equal(simple.gpu, undefined);
  assert.equal(simple.positions?.length, 9);
  frame();
  assert.equal(simple.gpu, undefined, "it stays off the card while nothing is drawn with it");

  // Until something is
  const warned = t.mock.method(console, "warn", () => {});
  await run({ $entityAdd: "c", type: "mesh", mesh: "hut/simple", translation: [0, 0, 0], scale: [1, 1, 1] });
  frame();
  assert.ok(simple.gpu);
  assert.ok(draws.length > 0);
  assert.equal(warned.mock.callCount(), 0);
  // It is still collided with
  await new Promise(done => setTimeout(done));
  assert.equal(simple.positions?.length, 9);
});

test("a mesh that others only collide as may be what another is drawn as where it is small", async t => {
  const { run, store } = await createScene(t, { perspective: true });
  const at = { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] }, shape = { positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] };
  const nodes = [{ id: "f", parent: null, ...at }, { id: "f/hut", name: "hut", parent: "f", ...at, mesh: "f/walls", collider: { shape: "mesh", mesh: "f/simple" } }];
  await run({ $glRegisterMesh: "hut", scene: { meshes: { "f/walls": shape, "f/simple": { ...shape, positions: [0, 0, 0, 2, 0, 0, 0, 2, 0] } }, nodes }, node: "hut" });
  await run({ $glRegisterMesh: "far", ...shape, positions: [0, 0, 0, 3, 0, 0, 0, 3, 0], lod: [{ mesh: "hut/simple", below: 0.1 }] });
  assert.ok(store.meshes.get("hut/simple")?.gpu);
});
