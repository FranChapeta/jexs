import { test } from "node:test";
import assert from "node:assert/strict";
import { STRIDE, F_TX, F_U, type EntityStore } from "@jexs/physics";
import { createScene } from "./scene.js";

const box = { $entityAdd: "box", type: "quad", translation: [10, 10, 0], scale: [10, 10] };

/** Do what a physics step does that moves the box. */
function step(store: EntityStore): void {
  store.snapshotPlaces();
  store.rows[store.slot("box") * STRIDE + F_TX] += 1;
  store.touchMoved();
  store.onStep?.();
}

test("a physics step that moves nothing isn't drawn", async t => {
  const { store, run, frame } = await createScene(t);
  await run(box);
  assert.equal(frame(), true);
  store.onStep?.();
  assert.equal(frame(), false);
  step(store);
  assert.equal(frame(), true);
  store.onStep?.();
  assert.equal(frame(), false);
});

test("a scene is drawn in every frame physics moves something in, and is left alone once it stops", async t => {
  const { store, run, frame, isAsked } = await createScene(t);
  await run(box);
  frame();
  store.onStep?.();
  for (let i = 0; i < 5; i++) {
    // Physics takes its turn in a frame before the scene does
    step(store);
    assert.equal(frame(), true);
    assert.equal(isAsked(), true, "the next frame is asked for before physics steps in it");
  }
  assert.equal(frame(), false);
  assert.equal(isAsked(), false);
});

test("what is removed during a step is gone from the scene after it", async t => {
  const { store, run, frame } = await createScene(t);
  await run(box);
  frame();
  store.deferringRemovals = true;
  await run({ $entityRemove: "box" });
  assert.equal(frame(), true);
  assert.equal(store.count, 1);
  store.flushRemovals();
  store.onStep?.();
  assert.equal(frame(), true);
  assert.equal(store.count, 0);
});

test("a frame animation goes on by itself in a scene at rest, from its first frame, until it ends", async t => {
  const { store, run, wait, frame, isAsked } = await createScene(t);
  await run(box);
  frame();
  wait(10_000);
  await run({ $glAnimate: "box", frames: [[0, 0, 0.5, 1], [0.5, 0, 0.5, 1]], fps: 20, loop: false });
  const shown = () => store.rows[store.slot("box") * STRIDE + F_U];
  frame();
  assert.equal(shown(), 0);
  let frames = 1;
  while (isAsked() && frames < 100) { frame(); frames++; }
  assert.equal(shown(), 0.5);
  // Two frames of 50 ms, in steps of 16 ms
  assert.ok(frames >= 6 && frames <= 9, `${frames} frames`);
});

test("a shader that reads the time keeps its scene drawn, in 2D and 3D", async t => {
  for (const init of [{}, { perspective: true }]) {
    await t.test(JSON.stringify(init), async t => {
      const { run, frame } = await createScene(t, init);
      await run({ $glShader: "wave", vert: "void main() {}", frag: "void main() {}" });
      if ("perspective" in init) await run({ $glCamera: true, x: 0, y: 0, z: 100, lookAt: [0, 0, 0] });
      await run({ ...box, translation: [0, 0, 0], shader: "wave" });
      for (let i = 0; i < 5; i++) assert.equal(frame(), true);
      await run({ $entityRemove: "box" });
      frame();
      assert.equal(frame(), false);
    });
  }
});

test("a tween and a burst of particles start when they are asked for in a scene at rest", async t => {
  const { store, run, wait, frame } = await createScene(t, { perspective: true });
  await run(box);
  frame();
  wait(10_000);
  void run({ $glTween: "box", tx: 110, duration: 0.16, easing: "linear" });
  await run({ $glParticle: true, x: 0, y: 0, z: 0, count: 5, life: 0.1 });
  frame();
  const x = store.rows[store.slot("box") * STRIDE + F_TX];
  assert.ok(x > 10 && x < 40, `at ${x}`);
  // The particles live for 100 ms
  for (let i = 0; i < 4; i++) assert.equal(frame(), true);
});

test("a scene made shared steps its physics on a worker", async t => {
  const { store } = await createScene(t, { shared: true });
  assert.equal(store.threaded, true);
});
