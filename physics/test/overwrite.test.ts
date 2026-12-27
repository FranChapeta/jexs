import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createResolver, coreNodes, type Context } from "@jexs/core";
import { EntityNode, PhysicsNode, CollisionNode, JointNode, MeshNode, STRIDE, F_TX, F_TY, F_FLAGS, FLAG_SLEEPING } from "../src/index.js";

/** A world stepped by hand. */
async function createWorld(t: TestContext, gravity = [0, 0]) {
  const resolve = createResolver([...coreNodes(), new EntityNode(), new PhysicsNode(), new CollisionNode(), new JointNode(), new MeshNode()]);
  t.after(() => resolve.destroy());
  const context: Context = { ran: [] }, run = (step: object) => resolve(step, context);
  await run({ $entityInit: "#game" });
  await run({ $physicsInit: true, gravity, start: false });
  const store = EntityNode.getStore(context, undefined);
  return {
    context, run, store,
    step: async (times = 1) => { for (let i = 0; i < times; i++) await run({ $physicsStep: true }); },
    ids: () => [...store.idToSlot.keys()].sort(),
  };
}

const body = (id: string, more: object = {}) => ({ $entityAdd: id, physics: true, scale: [10, 10], translation: [0, 0], ...more });

test("an entity replaces the one with its id, and that one's children go", async t => {
  const { run, store, ids } = await createWorld(t);
  for (const step of [
    body("car", { hp: 3 }), body("wheel", { parent: "car" }), body("tree"),
    body("car", { translation: [50, 0] }),
  ]) await run(step);
  assert.deepEqual(ids(), ["car", "tree"]);
  assert.equal(store.count, 2);
  assert.equal(store.rows[store.slot("car") * STRIDE + F_TX], 50);
  assert.deepEqual(store.meta[store.slot("car")]?.custom, {});
  await run({ $entityRemove: "car" });
  assert.deepEqual(ids(), ["tree"]);
  assert.equal(store.count, 1);
});

test("a family that is replaced in a collision handler is whole after the step", async t => {
  const { run, store, step, ids } = await createWorld(t);
  for (const each of [body("a", { group: "a", mask: ["b"] }), body("wheel", { parent: "a", physics: false }), body("b", { group: "b", mask: ["a"], translation: [5, 0] })]) await run(each);
  await run({ $collisionOn: true, groups: ["a", "b"], do: [
    // Removed by hand first, as the ops had to be used without this
    { $entityRemove: "a" },
    { $entityRemove: "a" },
    body("a", { group: "none", translation: [90, 0] }),
    { $entityAdd: "wheel", parent: "a" },
  ] });
  await step();
  assert.deepEqual(ids(), ["a", "b", "wheel"]);
  assert.equal(store.count, 3);
  assert.equal(store.rows[store.slot("a") * STRIDE + F_TX], 90);
  assert.deepEqual(store.findChildren(store.slot("a")), [store.slot("wheel")]);
  assert.equal(store.meta[store.slot("wheel")]?.parent, "a");
});

const asleep = (store: ReturnType<typeof EntityNode.getStore>, id: string) => (store.rows[store.slot(id) * STRIDE + F_FLAGS] & FLAG_SLEEPING) !== 0;

test("what rests on an entity or a mesh that is replaced falls to the new one", async t => {
  const { run, store, step } = await createWorld(t, [0, 980]);
  const slab = (top: number) => ({
    $meshRegister: "slab",
    positions: [-100, top, -100, 100, top, -100, 100, top, 100, -100, top, 100, -100, 60, -100, 100, 60, -100, 100, 60, 100, -100, 60, 100],
    indices: [0, 1, 2, 0, 2, 3, 4, 6, 5, 4, 7, 6],
  });
  await run(slab(0));
  for (const each of [
    body("ground", { type: "mesh", mesh: "slab", fixed: true, scale: [1, 1, 1], translation: [0, 0, 0] }),
    body("floor", { fixed: true, translation: [500, 0], scale: [100, 10] }),
    body("onMesh", { translation: [-5, -11, -5], scale: [10, 10, 10] }),
    body("onFloor", { translation: [545, -10.5] }),
  ]) await run(each);
  const heights = () => ["onMesh", "onFloor"].map(id => store.rows[store.slot(id) * STRIDE + F_TY]);
  await step(200);
  assert.ok(asleep(store, "onMesh") && asleep(store, "onFloor"));
  const before = heights();

  await run(slab(0));
  await run({ $meshRegister: "slab" });
  assert.ok(asleep(store, "onMesh"), "the same mesh again changes nothing");

  await run(slab(40));
  await run(body("floor", { fixed: true, translation: [500, 40], scale: [100, 10] }));
  await step(200);
  for (const [i, y] of heights().entries()) assert.ok(Math.abs(y - before[i] - 40) < 1.5, `${y} after ${before[i]}`);
});

test("what rests on a mesh that is removed falls through where it was", async t => {
  const { run, store, step } = await createWorld(t, [0, 980]);
  await run({ $meshRegister: "slab", positions: [-100, 0, -100, 100, 0, -100, 100, 0, 100, -100, 0, 100, -100, 60, -100, 100, 60, -100, 100, 60, 100, -100, 60, 100], indices: [0, 1, 2, 0, 2, 3, 4, 6, 5, 4, 7, 6] });
  await run(body("ground", { type: "mesh", mesh: "slab", fixed: true, scale: [1, 1, 1], translation: [0, 0, 0] }));
  await run(body("crate", { translation: [-50, -11, -5], scale: [10, 10, 10] }));
  await step(200);
  assert.ok(asleep(store, "crate"));
  assert.equal(await run({ $meshRemove: "slab" }), null);
  assert.equal(await run({ $meshRemove: "slab" }), null);
  assert.equal(store.meshes.size, 0);
  assert.ok(!asleep(store, "crate"));
  await step(30);
  assert.ok(store.rows[store.slot("crate") * STRIDE + F_TY] > 20);
  assert.equal(store.meta[store.slot("ground")]?.meshId, "slab", "for a mesh that comes under the id later");
});

test("a handler replaces the one with its id for the same groups only", async t => {
  const { run, context, step } = await createWorld(t);
  for (const [i, group] of ["a", "b", "c"].entries()) await run(body(group, { group, mask: ["a", "b", "c"], trigger: true, translation: [i, 0] }));
  const on = (does: string, groups: string[], id?: string) => run({ $collisionOn: true, groups, ...(id ? { id } : {}), do: [{ $push: [{ $var: "ran" }, does] }] });
  const ran = async () => {
    context.ran = [];
    await step();
    return context.ran;
  };
  await on("old", ["a", "b"], "hit");
  await on("other groups", ["a", "c"], "hit");
  await on("turned around", ["b", "a"], "hit");
  const mine = [await on("no id", ["a", "b"]), await on("nor this", ["a", "b"])];
  assert.equal(new Set(mine).size, 2);
  await on("new", ["a", "b"], "hit");
  assert.deepEqual((await ran() as string[]).sort(), ["new", "no id", "nor this", "other groups", "turned around"]);

  // An id that was given isn't given again, nor one that is in use
  await run({ $collisionOff: mine[0] });
  const next = Number(String(mine[1]).slice(1)) + 1;
  await on("chosen", ["a", "b"], `h${next}`);
  const later = await on("later", ["a", "b"]);
  assert.ok(![...mine, `h${next}`].includes(later));
  await run({ $collisionOff: "hit" });
  assert.deepEqual((await ran() as string[]).sort(), ["chosen", "later", "nor this"]);
});
