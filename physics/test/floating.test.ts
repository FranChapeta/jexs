import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createResolver, coreNodes, type Context } from "@jexs/core";
import { EntityNode, PhysicsNode } from "../src/index.js";
import { FLAG_SLEEPING, F_FLAGS, STRIDE } from "../src/EntityStore.js";

/** A lake of 100 by 100 around the middle, 20 deep, whose surface is at 0. */
async function createLake(t: TestContext, gravity = [0, -10, 0], lake: object = { translation: [-50, -20, -50], scale: [100, 20, 100] }) {
  const r = createResolver([...coreNodes(), new EntityNode(), new PhysicsNode()]), context: Context = {};
  t.after(() => r.destroy());
  const run = (step: object) => r(step, context);
  await run({ $entityInit: true });
  await run({ $physicsInit: true, start: false, gravity });
  await run({ $entityAdd: "lake", type: "quad", physics: true, fixed: true, trigger: true, density: 1000, group: "water", mask: ["things"], ...lake });
  const store = EntityNode.getStore(context, undefined);
  return {
    run, store,
    add: (id: string, more: object) => run({ $entityAdd: id, type: "quad", physics: true, group: "things", mask: ["things"], ...more }),
    get: (id: string, prop: string) => run({ $entityGet: id, prop }) as Promise<number>,
    steps: async (count: number, dt = 1 / 60) => { for (let i = 0; i < count; i++) await run({ $physicsStep: true, dt }); },
    asleep: (id: string) => (store.rows[store.slot(id) * STRIDE + F_FLAGS] & FLAG_SLEEPING) !== 0,
  };
}
const near = (got: number, want: number, by: number, what: string) => assert.ok(Math.abs(got - want) <= by, `${what}: ${got}, not ${want}`);
const middle = async (w: Awaited<ReturnType<typeof createLake>>, id: string) => (await w.get(id, "worldCenter") as unknown as number[])[1];

test("what is lighter than water floats as deep in it as it is heavy, and falls asleep", async t => {
  const w = await createLake(t);
  // Boxes of a cubic meter, a fourth, a half and nine tenths as heavy as water
  for (const [i, mass] of [250, 500, 900].entries()) await w.add(`box${i}`, { translation: [i * 5, 1, 0], scale: [2, 0.5, 1], mass });
  await w.add("ball", { type: "sphere", translation: [-6, 0.5, 0], scale: [1, 1, 1], mass: 1000 * Math.PI / 12 });
  await w.steps(1200);
  for (const [i, mass] of [250, 500, 900].entries()) near(await middle(w, `box${i}`), 0.25 - mass / 1000 * 0.5, 0.01, `the box of ${mass}`);
  near(await middle(w, "ball"), 0, 0.03, "a ball half as heavy is in it by half");
  for (const id of ["box0", "box1", "box2", "ball"]) assert.ok(w.asleep(id), `${id} is at rest`);
  await w.run({ $physicsApply: "box1", impulse: [0, 1, 0] });
  await w.steps(5);
  assert.ok(!w.asleep("box1"));
});

test("what is heavier sinks, no faster than the water lets it", async t => {
  const w = await createLake(t);
  await w.add("stone", { translation: [0, 0.5, 0], scale: [0.5, 0.5, 0.5], mass: 300 });
  await w.add("air", { translation: [80, 0.5, 0], scale: [0.5, 0.5, 0.5], mass: 300 });
  await w.steps(120);
  // Its weight less that of the water, against half of 1000 × its side × its speed squared
  near(await w.get("stone", "vy"), -Math.sqrt((3000 - 1250) / (500 * 0.25)), 0.4, "its speed");
  near(await w.get("air", "vy"), -20, 0.4, "beside the lake it falls");
});

test("a boat rights itself, and glides farther along than across", async t => {
  const w = await createLake(t);
  const boat = { scale: [0.9, 0.4, 4.5], mass: 150 };
  await w.add("leans", { translation: [-10, 0, 0], ...boat, rz: 30 });
  await w.add("along", { translation: [0, -0.05, 0], ...boat, vz: 3 });
  await w.add("across", { translation: [10, -0.05, 0], ...boat, vx: 3 });
  await w.steps(120);
  const along = await w.get("along", "vz"), across = await w.get("across", "vx");
  assert.ok(along > 1.2 && across < 0.6, `along ${along}, across ${across}`);
  await w.steps(400);
  const [, , z] = await w.get("leans", "rotation") as unknown as number[];
  near(z, 0, 0.01, "it is upright");
});

test("it floats the same in long steps, and one thing on another", async t => {
  const w = await createLake(t);
  await w.add("raft", { translation: [-1.5, 0, -1.5], scale: [3, 0.3, 3], mass: 900 });
  await w.add("crate", { translation: [-0.25, 0.4, -0.25], scale: [0.5, 0.5, 0.5], mass: 90 });
  await w.steps(300, 0.05);
  near(await middle(w, "raft"), 0.15 - 990 / 9000, 0.01, "the raft carries it");
  near(await middle(w, "crate"), 0.55 - 990 / 9000, 0.02, "and it stays on it");
});

test("a leaf stays on the water", async t => {
  const w = await createLake(t);
  await w.add("leaf", { translation: [0, 0.2, 0], scale: [0.2, 0.004, 0.2], mass: 0.01 });
  await w.steps(300);
  let most = 0;
  for (let i = 0; i < 60; i++) { await w.steps(1); most = Math.max(most, Math.abs(await middle(w, "leaf"))); }
  assert.ok(most < 0.01, `it is ${most} off the surface`);
});

test("one that is driven goes on as it is told, and things float in a flat world", async t => {
  const w = await createLake(t);
  await w.add("swimmer", { translation: [0, -0.5, 0], scale: [0.5, 0.5, 0.5], mass: 100, moveX: 2, moveZ: 0 });
  await w.steps(60);
  near(await w.get("swimmer", "vx"), 2, 1e-6, "its speed");

  const flat = await createLake(t, [0, 980], { translation: [0, 300], scale: [800, 300] });
  await flat.run({ $entityUpdate: "lake", density: 0.001 });
  await flat.add("box", { translation: [100, 250], scale: [40, 40], mass: 0.8 });
  await flat.steps(900);
  // In it by half: 0.8 of the 1.6 it would weigh as water
  near(await flat.get("box", "worldY"), 280, 0.5, "it floats");
});
