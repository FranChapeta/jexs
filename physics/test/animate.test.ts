import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { coreNodes, createResolver } from "@jexs/core";
import { EntityNode } from "../src/nodes/EntityNode.js";
import { CollisionNode, PhysicsNode } from "../src/nodes/Physics.js";
import { MeshNode } from "../src/nodes/MeshNode.js";
import { STRIDE } from "../src/EntityStore.js";
import { playAnimations } from "../src/animate.js";

const still = { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] };
const HALF = Math.SQRT1_2;

/** Something with an arm, a head and a mesh, which can be moved along x, y and by turning. */
const robot = {
  meshes: { "r/arm/0": { positions: [0, 0, 0, 1, 0, 0, 0, 1, 0] } },
  nodes: [
    { id: "r", parent: null, type: "pivot", ...still, mesh: null },
    { id: "r/arm", parent: "r", type: "mesh", ...still, translation: [0, 1, 0], mesh: "r/arm/0" },
    { id: "r/head", parent: "r", type: "pivot", ...still, mesh: null },
  ],
  animations: {
    go: { duration: 2, tracks: [{ bone: "arm", path: "translation", interpolation: "LINEAR", times: [0, 2], values: [0, 1, 0, 4, 1, 0] }] },
    turn: { duration: 1, tracks: [{ bone: "arm", path: "rotation", interpolation: "LINEAR", times: [0, 1], values: [0, 0, 0, 1, 0, 0, -HALF, -HALF] }] },
    up: { duration: 1, tracks: [{ bone: "arm", path: "translation", interpolation: "STEP", times: [0, 0.5], values: [0, 5, 0, 0, 9, 0] }] },
  },
};

async function createRobot(t: TestContext, ...steps: object[]) {
  const resolve = createResolver([...coreNodes(), new EntityNode(), new MeshNode(), new PhysicsNode(), new CollisionNode()]), context: Record<string, unknown> = { ended: [] };
  t.after(() => resolve.destroy());
  const run = async (...all: object[]) => {
    let last: unknown;
    for (const step of all) last = await resolve(step, context);
    return last;
  };
  await run({ $entityInit: true }, { $meshRegister: "robot", scene: robot }, { $entityAdd: "a", mesh: "robot" }, ...steps);
  const store = EntityNode.getStore(context, undefined);
  const near = (id: string, prop: string, wanted: number[]) => run({ $entityGet: id, prop }).then(got => {
    assert.ok(Array.isArray(got));
    wanted.forEach((value, i) => assert.ok(Math.abs(got[i] - value) < 1e-6, `${prop} is ${got}, not ${wanted}`));
  });
  return { run, store, context, near, play: (animation: unknown) => run({ $entityUpdate: "a", animation }), tick: (dt: number) => playAnimations(store, dt) };
}

test("an animation moves what it has tracks for, once or again and again, and leaves the rest alone", async t => {
  const { play, tick, near, run, store } = await createRobot(t);
  await run({ $entityUpdate: "a/head", translation: [7, 7, 7] });
  await play({ name: "go" });
  tick(5);
  await near("a/arm", "translation", [0, 1, 0]);
  tick(0.5);
  await near("a/arm", "translation", [1, 1, 0]);
  await near("a/head", "translation", [7, 7, 7]);
  assert.equal(store.rows[store.slot("a/arm") * STRIDE], 1);
  assert.deepEqual(await run({ $entityGet: "a", prop: "animation" }), { name: "go", loop: false, speed: 1, offset: 0.5, ended: false });
  tick(9);
  await near("a/arm", "translation", [4, 1, 0]);
  assert.equal(store.playing.size, 0);

  await play({ name: "go", loop: true, offset: 1.5 });
  tick(1);
  await near("a/arm", "translation", [1, 1, 0]);
});

test("the one that plays goes on when named again, and one that ended plays again", async t => {
  const { play, tick, near } = await createRobot(t);
  await play({ name: "go" });
  tick(0);
  tick(1);
  await play({ name: "go" });
  tick(0.5);
  await near("a/arm", "translation", [3, 1, 0]);
  await play({ speed: 0 });
  tick(1);
  await near("a/arm", "translation", [3, 1, 0]);
  await play({ speed: -1 });
  tick(1);
  await near("a/arm", "translation", [1, 1, 0]);
  tick(5);
  await play({ name: "go" });
  tick(0);
  tick(0.5);
  await near("a/arm", "translation", [1, 1, 0]);
  await play({ name: "go", offset: 0 });
  tick(0);
  await near("a/arm", "translation", [0, 1, 0]);
});

test("one fades into another from the pose it is in, and what only the first moved goes back to rest", async t => {
  const { play, tick, near, run } = await createRobot(t);
  await play({ name: "go", offset: 2 });
  tick(0);
  await play({ name: "turn", fade: 1 });
  tick(0.1);
  await near("a/arm", "translation", [4, 1, 0]);
  tick(0.5);
  await near("a/arm", "translation", [2, 1, 0]);
  // Halfway to where the other is by now, a quarter of a turn's half
  await near("a/arm", "rotation", [0, 0, Math.sin(Math.PI / 16), Math.cos(Math.PI / 16)]);
  tick(0.5);
  await near("a/arm", "translation", [0, 1, 0]);
  await near("a/arm", "rotation", [0, 0, HALF, HALF]);
  // It is no longer moved, so it can be by a step
  await run({ $entityUpdate: "a/arm", translation: [8, 8, 8] });
  await play({ name: "turn" });
  tick(0.1);
  await near("a/arm", "translation", [8, 8, 8]);
  await play(null);
  tick(0);
  await near("a/arm", "rotation", [0, 0, 0, 1]);
  assert.equal(await run({ $entityGet: "a", prop: "animation" }), null);
});

test("values that are not even go all at once or along a curve", async t => {
  const curve = { bone: "arm", path: "translation", interpolation: "CUBICSPLINE", times: [0, 2], values: [0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 4, 0, 0, 0, 0, 0] };
  const { play, tick, near, run } = await createRobot(t);
  await play({ name: "up", offset: 0.4 });
  tick(0);
  await near("a/arm", "translation", [0, 5, 0]);
  tick(0.2);
  await near("a/arm", "translation", [0, 9, 0]);

  // Another file's, given alone, takes their place
  await run({ $meshRegister: "robot", animations: { up: { tracks: [curve] } } });
  await play({ name: "up", offset: 1 });
  tick(0);
  // Halfway between 0 and 4, and up by an eighth of the slope of 1 over the 2 seconds
  await near("a/arm", "translation", [2.25, 0, 0]);
  await assert.rejects(async () => run({ $meshRegister: "robot", animations: { bad: { tracks: [{ ...curve, values: [1] }] } } }), /too few/);
});

test("the steps of `onEnd` run once at the end, and may have another play", async t => {
  const { play, tick, near, context, run } = await createRobot(t);
  const note = (text: string) => ({ $push: [{ $var: "ended" }, text] });
  await play({ name: "turn", onEnd: [note("turn"), { $entityUpdate: "a", animation: { name: "go", loop: true, onEnd: [note("never")] } }] });
  assert.deepEqual(context.ended, []);
  tick(0);
  tick(1);
  assert.deepEqual(context.ended, ["turn"]);
  tick(0);
  tick(2.5);
  assert.deepEqual(context.ended, ["turn"]);
  await near("a/arm", "translation", [1, 1, 0]);
  await play({ name: "turn", onEnd: [note("replaced")] });
  tick(0);
  await play({ name: { $concat: ["g", "o"] } });
  tick(9);
  assert.deepEqual(context.ended, ["turn"]);
  assert.equal((await run({ $entityGet: "a", prop: "animation" }) as { name: string }).name, "go");
});

test("several entities are told to play an animation at once, and each ends its own", async t => {
  const { run, near, tick, context, store } = await createRobot(t, { $entityAdd: "b", mesh: "robot" }, { $entityAdd: "c", mesh: "robot" });
  await run({ $entityUpdate: ["a", "gone", "b"], animation: { name: { $concat: ["g", "o"] }, onEnd: [{ $push: [{ $var: "ended" }, "go"] }] } });
  assert.equal(store.playing.size, 2);
  tick(0);
  tick(1);
  await near("a/arm", "translation", [2, 1, 0]);
  await near("b/arm", "translation", [2, 1, 0]);
  await near("c/arm", "translation", [0, 1, 0]);
  await run({ $entityUpdate: "b", animation: null });
  tick(5);
  assert.deepEqual(context.ended, ["go"]);
});

test("an animation set before the mesh is there starts with it, and a world steps it when nothing draws", async t => {
  const { run, near, store } = await createRobot(t, { $meshRemove: "robot" }, { $physicsInit: true, start: false }, { $entityAdd: "b", mesh: "robot", animation: { name: "go" } });
  await run({ $physicsStep: true, dt: 0.5 });
  assert.equal(store.playing.size, 0);
  await run({ $meshRegister: "robot", scene: robot }, { $physicsStep: true, dt: 0.5 }, { $physicsStep: true, dt: 0.5 });
  await near("b/arm", "translation", [1, 1, 0]);

  // Time goes by for what is hidden, which is where it should be once it is seen
  await run({ $entityUpdate: "b", visible: false }, { $physicsStep: true, dt: 9 });
  await near("b/arm", "translation", [1, 1, 0]);
  assert.equal(store.playing.size, 0);
  await run({ $entityUpdate: "b", visible: true }, { $physicsStep: true, dt: 0 });
  await near("b/arm", "translation", [4, 1, 0]);
  await run({ $entityUpdate: "b", animation: { name: "go", loop: true } }, { $entityRemove: "b" });
  assert.equal(store.playing.size, 0);
});

test("one that is hard to see is moved less often, but is as far along, and is there at its end", async t => {
  const { store, run, near } = await createRobot(t), tick = (dt: number) => playAnimations(store, dt, () => 0.25);
  await run({ $entityUpdate: "a", animation: { name: "go", offset: 0 } });
  tick(0.0625);
  let moves = 0;
  for (let i = 0; i < 16; i++) if (tick(0.0625)) moves++;
  assert.ok(moves >= 4 && moves <= 5, `${moves} moves in a second`);
  assert.equal((await run({ $entityGet: "a", prop: "animation" }) as { offset: number }).offset, 1.0625);
  // A frame longer than that always moves it
  tick(0.5);
  await near("a/arm", "translation", [3.125, 1, 0]);
  for (let i = 0; i < 16; i++) tick(0.0625);
  await near("a/arm", "translation", [4, 1, 0]);
  assert.equal(store.playing.size, 0);
});
