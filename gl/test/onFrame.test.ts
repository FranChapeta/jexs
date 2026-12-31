import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { coreNodes, createResolver, Node, type Context } from "@jexs/core";
import { GlNode } from "../src/nodes/GlNode.js";
import type { GlInstance } from "../src/gl/types.js";
import { createScene } from "./scene.js";

/** Notes how much time each run is told has gone by, and gives what `answer` does. */
class ProbeNode extends Node {
  static schema = { probe: { markdownDescription: "Notes a run." }, scope: { markdownDescription: "Keeps the scope." } };
  deltas: unknown[] = [];
  context: Context = {};
  answer: () => unknown = () => null;
  probe(_value: unknown, _options: unknown, context: Context): unknown {
    this.deltas.push(context.glDelta);
    return this.answer();
  }
  scope(_value: unknown, _options: unknown, context: Context): null {
    this.context = context;
    return null;
  }
}

/** A scene with an `onFrame`, whose last run took `lastDuration` of the 8 ms it has. */
async function createLoop(t: TestContext, lastDuration: number) {
  const probe = new ProbeNode(), resolve = createResolver([...coreNodes(), probe]);
  t.after(() => resolve.destroy());
  await resolve({ $scope: null }, {});
  const inst = {
    onFrame: [{ $probe: null }], frameContext: probe.context, onFrameBudgetMs: 8, onFrameLastDuration: lastDuration,
    onFrameRunning: false, onFramePending: false, onFrameDeferred: false, destroyed: false,
  } as unknown as GlInstance;
  return { probe, inst, frame: (delta: number) => GlNode["dispatchOnFrame"](inst, 0, delta) };
}

/** Long enough for all microtasks, and too short for a timer that starts after it. */
const microtasks = async () => { for (let i = 0; i < 50; i++) await null; };

test("within its budget, onFrame runs in the frame itself", async t => {
  const { probe, frame } = await createLoop(t, 2);
  frame(1);
  assert.deepEqual(probe.deltas, [1]);
});

test("after a run over budget, the next leaves the browser a chance to paint and handle input", async t => {
  const { probe, frame } = await createLoop(t, 20);
  frame(1);
  await microtasks();
  assert.deepEqual(probe.deltas, []);
  await wait(20);
  assert.deepEqual(probe.deltas, [1]);
  // That one was quick, so the next doesn't wait
  frame(2);
  assert.deepEqual(probe.deltas, [1, 2]);
});

test("frames that go by while a run waits are made up for in that run", async t => {
  const { probe, frame } = await createLoop(t, 20);
  for (const delta of [1, 2, 4]) frame(delta);
  await wait(20);
  assert.deepEqual(probe.deltas, [7]);
});

test("a frame that comes during a slow run waits its turn too", async t => {
  const { probe, frame } = await createLoop(t, 0);
  let finish = (_: null) => {};
  probe.answer = () => new Promise<null>(done => { finish = done; });
  frame(1);
  frame(2);
  await wait(20);
  assert.deepEqual(probe.deltas, [1]);
  probe.answer = () => null;
  finish(null);
  await microtasks();
  assert.deepEqual(probe.deltas, [1]);
  await wait(20);
  assert.deepEqual(probe.deltas, [1, 2]);
});

test("a run that waits is dropped when its scene is destroyed", async t => {
  const { probe, inst, frame } = await createLoop(t, 20);
  frame(1);
  inst.destroyed = true;
  await wait(20);
  assert.deepEqual(probe.deltas, []);
});

test("a scene that onFrame destroys isn't drawn anymore", async t => {
  const { run, frame, draws, inst, isAsked } = await createScene(t, { perspective: true, onFrame: [{ $if: { $var: "over" }, then: { $glDestroy: true } }] });
  await run({ $entityAdd: "a", type: "sphere", translation: [0, 0, 0], scale: [1, 1, 1] });
  frame();
  assert.equal(draws.length, 1);
  await run({ $setVars: { over: true } });
  await run({ $entityMove: "a", translation: [1, 0, 0] });
  frame();
  assert.ok(inst.destroyed);
  assert.equal(draws.length, 0);
  assert.ok(!isAsked(), "nor is there another frame");
});

test("what onFrame moves is drawn in that frame", async t => {
  const { run, frame, store, inst } = await createScene(t, { perspective: true, onFrame: [{ $entityMove: "a", translation: [{ $var: "glTime" }, 0, 0] }] });
  await run({ $entityAdd: "a", type: "quad", translation: [0, 0, 0], scale: [1, 1, 1] });
  for (let i = 0; i < 3; i++) {
    const { clock } = store;
    assert.ok(frame());
    assert.ok(store.clock > clock, "it was moved");
    assert.equal(inst.drawnClock, store.clock, "and drawn after that");
  }
});
