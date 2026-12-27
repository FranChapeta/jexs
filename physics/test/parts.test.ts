import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { coreNodes, createResolver } from "@jexs/core";
import { EntityNode } from "../src/nodes/EntityNode.js";
import { CollisionNode, PhysicsNode } from "../src/nodes/Physics.js";
import { MeshNode } from "../src/nodes/MeshNode.js";
import { findBvh } from "../src/collision.js";
import { F_CR, F_SX, F_TX, F_TY, F_TZ, STRIDE } from "../src/EntityStore.js";

const still = { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] };
const square = (size: number) => ({ positions: [0, 0, 0, size, 0, 0, size, size, 0, 0, size, 0], indices: [0, 1, 2, 0, 2, 3] });

/** A boat with a motor three to its right, twice the size it was made in. */
const boat = (meshes: object = { "file/hull/0": square(1), "file/motor/0": square(1) }) => ({
  meshes,
  nodes: [
    { id: "file", parent: null, type: "pivot", ...still, mesh: null },
    { id: "file/hull", parent: "file", type: "mesh", ...still, mesh: "file/hull/0" },
    { id: "file/motor", parent: "file/hull", type: "mesh", ...still, translation: [3, 0, 0], scale: [2, 2, 2], mesh: "file/motor/0" },
  ],
});

function createWorld(t: TestContext) {
  const resolve = createResolver([...coreNodes(), new EntityNode(), new MeshNode(), new PhysicsNode(), new CollisionNode()]), context = {};
  t.after(() => resolve.destroy());
  return {
    run: async (...steps: object[]) => {
      let last: unknown;
      for (const step of steps) last = await resolve(step, context);
      return last;
    },
    store: () => EntityNode.getStore(context, undefined),
  };
}

test("an entity with the mesh of a whole file has all of it, whichever was there first", async t => {
  const { run, store } = createWorld(t);
  await run({ $entityInit: true }, { $entityAdd: "a", mesh: "boat", translation: [0, 5, 0] }, { $meshRegister: "boat", scene: boat() }, { $entityAdd: "b", mesh: "boat" });
  const s = store();
  assert.deepEqual([...s.meshes.keys()].sort(), ["boat", "boat/hull/0", "boat/motor/0"]);
  assert.deepEqual(s.meshes.get("boat")?.bounds, { min: [0, 0, 0], max: [5, 2, 0] });
  assert.equal(s.count, 6);
  assert.deepEqual([F_TX, F_TY, F_TZ, F_SX].map(f => s.rows[s.slot("a/motor") * STRIDE + f]), [3, 5, 0, 2]);
  assert.equal(s.meta[s.slot("b/motor")]?.meshId, "boat/motor/0");
  await run({ $entityRemove: "a" });
  assert.equal(s.count, 3);
});

test("the parts of an entity look as it does, but for what is set on one of them since", async t => {
  const { run, store } = createWorld(t);
  await run({ $entityInit: true }, { $meshRegister: "boat", scene: boat() }, { $entityAdd: "a", mesh: "boat", color: [1, 0, 0, 1], castShadow: false });
  const s = store(), red = (id: string) => s.rows[s.slot(id) * STRIDE + F_CR], shadow = (id: string) => s.meta[s.slot(id)]?.castShadow;
  assert.deepEqual([red("a/hull"), red("a/motor"), shadow("a/motor")], [1, 1, false]);
  await run({ $entityUpdate: "a/motor", color: [0.5, 0, 0, 1] }, { $entityUpdate: "a", castShadow: true });
  assert.deepEqual([red("a/hull"), red("a/motor"), shadow("a/hull"), shadow("a/motor")], [1, 0.5, true, true]);
});

test("a ray that hits a part hits the entity, once and by its group", async t => {
  const { run } = createWorld(t);
  await run({ $entityInit: true }, { $meshRegister: "boat", scene: boat() }, { $entityAdd: "a", mesh: "boat", group: "boats" }, { $entityUpdate: "a/motor", translation: [0, 0, 2] });
  const hits = async (more: object = {}) => {
    const found = await run({ $physicsRaycast: true, from: [0.5, 0.25, 5], dir: [0, 0, -1], ...more });
    assert.ok(Array.isArray(found));
    return found.map(({ id, distance }) => [id, distance]);
  };
  assert.deepEqual(await hits(), [["a", 3]]);
  assert.deepEqual(await hits({ mask: ["boats"] }), [["a", 3]]);
  assert.deepEqual(await hits({ mask: ["others"] }), []);
});

test("a whole file collides as one body, by the triangles of all of it", async t => {
  const { run, store } = createWorld(t);
  const flat = (size: number) => ({ positions: [0, 0, 0, size, 0, 0, size, 0, size, 0, 0, size], indices: [0, 2, 1, 0, 3, 2] });
  await run({ $entityInit: true }, { $physicsInit: true, gravity: [0, -10, 0], start: false }, { $meshRegister: "boat", scene: boat({ "file/hull/0": flat(1), "file/motor/0": flat(1) }) },
    { $entityAdd: "deck", type: "mesh", mesh: "boat", physics: true, fixed: true },
    { $entityAdd: "ball", type: "sphere", translation: [3.75, 1, 0.75], scale: [0.5, 0.5, 0.5], physics: true });
  const entry = store().meshes.get("boat");
  assert.ok(entry);
  assert.deepEqual(Array.from(findBvh(entry).positions.slice(12, 18)), [3, 0, 0, 5, 0, 0]);
  for (let i = 0; i < 120; i++) await run({ $physicsStep: true, dt: 1 / 60 });
  const y = store().rows[store().slot("ball") * STRIDE + F_TY];
  assert.ok(Math.abs(y) < 0.1, `the ball is at ${y}`);
});

test("a file registered again replaces what changed, and goes with all of its meshes", async t => {
  const { run, store } = createWorld(t);
  await run({ $entityInit: true }, { $meshRegister: "boat", scene: boat() }, { $entityAdd: "a", mesh: "boat" }, { $entityUpdate: "a/motor", translation: [9, 0, 0] });
  const s = store(), before = s.meshes.get("boat");
  await run({ $meshRegister: "boat", scene: boat() });
  assert.equal(s.meshes.get("boat"), before);

  await run({ $meshRegister: "boat", scene: boat({ "file/hull/0": square(1), "file/motor/0": square(0.5) }) });
  assert.notEqual(s.meshes.get("boat"), before);
  assert.equal(s.rows[s.slot("a/motor") * STRIDE], 9);

  const { meshes, nodes } = boat({ "file/hull/0": square(1) });
  await run({ $meshRegister: "boat", scene: { meshes, nodes: nodes.slice(0, 2) } });
  assert.deepEqual([...s.meshes.keys()].sort(), ["boat", "boat/hull/0"]);
  assert.equal(s.count, 2);
  await run({ $meshRemove: "boat" });
  assert.equal(s.meshes.size, 0);
  await assert.rejects(async () => run({ $meshRegister: "x", scene: {} }), /scene/);
});
