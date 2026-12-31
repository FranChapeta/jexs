import { test } from "node:test";
import assert from "node:assert/strict";
import { createResolver, coreNodes, type Context } from "@jexs/core";
import { CollisionNode, EntityNode, JointNode, MeshNode, PhysicsNode } from "../src/index.js";

async function world(extra: Context = {}) {
  const r = createResolver([...coreNodes(), new EntityNode(), new PhysicsNode(), new CollisionNode(), new JointNode(), new MeshNode()]);
  const context: Context = { log: [], ...extra };
  const run = (step: object) => r(step, context);
  await run({ "$entityInit": "#game" });
  await run({ "$physicsInit": true, start: false, gravity: [0, -10, 0] });
  await run({ "$entityAdd": "floor", type: "quad", translation: [-50, -1, -50], scale: [100, 1, 100], physics: true, fixed: true, group: "land", mask: ["ball"] });
  await run({ "$entityAdd": "ball", type: "sphere", translation: [0, 2, 0], scale: [1, 1, 1], physics: true, mass: 3, group: "ball", mask: ["land"] });
  return { r, run, context, log: context.log as unknown[], steps: async (count: number) => { for (let i = 0; i < count; i++) await run({ "$physicsStep": true }); } };
}
const log = (...what: unknown[]) => [{ "$push": [{ "$var": "log" }, what] }];
const v = (name: string) => ({ "$var": name });

test("a handler runs once as two begin to touch, and once when they no longer do", async () => {
  const w = await world();
  try {
    await w.run({ "$collisionOn": true, on: "start", groups: ["ball", "land"], do: log("start", v("collisionA"), v("collisionB")) });
    await w.run({ "$collisionOn": true, on: "end", groups: ["ball", "land"], do: log("end", v("collisionA")) });
    await w.steps(300);
    assert.deepEqual(w.log, [["start", "ball", "floor"]], "however long it lies there, asleep too");
    await w.run({ "$physicsApply": "ball", impulse: [0, 5, 0] });
    await w.steps(20);
    assert.deepEqual(w.log.slice(1), [["end", "ball"]], "in the air");
    await w.steps(120);
    assert.deepEqual(w.log.slice(2), [["start", "ball", "floor"]], "down again");
    await w.run({ "$entityRemove": "ball" });
    await w.steps(2);
    assert.deepEqual(w.log.slice(3), [["end", "ball"]], "what is gone touches nothing");
  } finally {
    w.r.destroy();
  }
});

test("a handler is told where two met, how fast and how hard", async () => {
  const w = await world();
  try {
    await w.run({ "$collisionOn": true, on: "start", groups: ["land", "ball"], do: log(v("collisionNy"), v("collisionPoint"), v("collisionSpeed"), v("collisionImpulse"), v("collisionPartA")) });
    await w.steps(120);
    const [[ny, [x, y, z], speed, impulse, part]] = w.log as [number, number[], number, number, unknown][];
    assert.equal(ny, 1, "from the floor to the ball");
    assert.ok(Math.abs(x - 0.5) < 1e-3 && Math.abs(y) < 0.1 && Math.abs(z - 0.5) < 1e-3, `at ${[x, y, z]}`);
    // Two metres down
    assert.ok(Math.abs(speed - Math.sqrt(40)) < 0.2, `at ${speed}`);
    assert.ok(Math.abs(impulse - 3 * Math.sqrt(40)) < 0.6, `by ${impulse}`);
    assert.equal(part, null);
  } finally {
    w.r.destroy();
  }
});

test("each time a handler runs in a scope of its own, within the one it was set up in", async () => {
  const w = await world();
  try {
    await w.run({ "$foreach": [7], item: "who", do: { "$collisionOn": true, on: "start", groups: ["ball", "land"], do: [
      { "$setVars": { mine: 1 } }, ...log(v("who")),
    ] } });
    await w.steps(60);
    assert.deepEqual(w.log, [[7]], "it sees what was there when it was set up");
    assert.equal(w.context.mine, undefined, "what it writes is its own");
    assert.equal(w.context.collisionA, undefined);
  } finally {
    w.r.destroy();
  }
});

test("a handler set up again with its id and groups takes the place of the old one", async () => {
  const w = await world();
  const on = (what: string) => w.run({ "$collisionOn": true, id: "h", on: "end", groups: ["ball", "land"], do: log(what) });
  try {
    await on("old");
    await w.steps(120);
    await on("new");
    await w.steps(2);
    await w.run({ "$entityRemove": "ball" });
    await w.steps(2);
    assert.deepEqual(w.log, [["new"]], "which is told of the end of what the old one saw begin");
  } finally {
    w.r.destroy();
  }
});

test("at most a second is simulated at once, however long the time given", async () => {
  const w = await world();
  try {
    await w.run({ "$entityAdd": "far", type: "sphere", translation: [20, 0, 0], physics: true });
    await w.run({ "$physicsStep": true, dt: 600 });
    const y = await w.run({ "$entityGet": "far", prop: "worldY" }) as number;
    assert.ok(y < -3 && y > -6, `fallen for a second: ${y}`);
  } finally {
    w.r.destroy();
  }
});
