import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { coreNodes, createResolver } from "@jexs/core";
import { EntityNode, STRIDE, F_TX, F_U } from "@jexs/physics";
import { GlNode } from "../src/nodes/GlNode.js";

/** A WebGL that does nothing but note the names of its calls. */
function createGl(calls: string[]): object {
  const members: Record<string, unknown> = {
    getProgramParameter: (_program: unknown, name: unknown) => name === "LINK_STATUS" ? true : 0,
    getShaderParameter: () => true,
    getExtension: () => null,
    getParameter: () => 16,
    checkFramebufferStatus: () => "FRAMEBUFFER_COMPLETE",
    getUniformLocation: (_program: unknown, name: string) => ({ name }),
    getAttribLocation: () => 0,
  };
  return new Proxy(members, {
    get: (_, key) => {
      if (typeof key !== "string" || /^[A-Z]/.test(key)) return key;
      return (...args: unknown[]) => {
        calls.push(key);
        const answer = members[key];
        return typeof answer === "function" ? answer(...args) : key.startsWith("create") ? {} : undefined;
      };
    },
  });
}

/** A scene whose clock is moved by hand. `frame` runs the frame that was asked for, and gives whether the scene was drawn in it. */
async function createScene(t: TestContext, init: object = {}) {
  const calls: string[] = [], gl = createGl(calls);
  let now = 1000, next: ((time: number) => void) | null = null;
  class HTMLCanvasElement {
    clientWidth = 100; clientHeight = 100; width = 100; height = 100;
    getContext() { return gl; }
    addEventListener() {}
    removeEventListener() {}
  }
  const canvas = new HTMLCanvasElement(), before = { ...Object.getOwnPropertyDescriptors(globalThis) };
  const stubs: Record<string, unknown> = {
    HTMLCanvasElement,
    document: { querySelector: () => canvas, getElementById: () => canvas },
    window: { devicePixelRatio: 1 },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: (run: (time: number) => void) => { next = run; return 1; },
    cancelAnimationFrame: () => { next = null; },
  };
  for (const [name, value] of Object.entries(stubs)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  t.mock.method(performance, "now", () => now);

  const resolve = createResolver([...coreNodes(), new EntityNode(), new GlNode()]), context = {};
  await resolve({ $glInit: "#canvas", ...init }, context);
  t.after(async () => {
    await resolve({ $glDestroy: true }, context);
    resolve.destroy();
    for (const name of Object.keys(stubs)) {
      if (before[name]) Object.defineProperty(globalThis, name, before[name]);
      else Reflect.deleteProperty(globalThis, name);
    }
  });
  const store = EntityNode.getStore(context, undefined);
  return {
    store,
    run: (step: object) => resolve(step, context),
    wait: (ms: number) => { now += ms; },
    isAsked: () => next !== null,
    frame: () => {
      const run = next;
      next = null;
      calls.length = 0;
      run?.(now += 16);
      return calls.includes("clear");
    },
  };
}

const box = { $entityAdd: "box", type: "quad", translation: [10, 10, 0], scale: [10, 10] };

test("a physics step that moves nothing isn't drawn", async t => {
  const { store, run, frame } = await createScene(t);
  await run(box);
  assert.equal(frame(), true);
  store.onStep?.();
  assert.equal(frame(), false);
  store.data[store.slot("box") * STRIDE + F_TX] += 1;
  store.onStep?.();
  assert.equal(frame(), true);
  store.onStep?.();
  assert.equal(frame(), false);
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
  const shown = () => store.data[store.slot("box") * STRIDE + F_U];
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
  const x = store.data[store.slot("box") * STRIDE + F_TX];
  assert.ok(x > 10 && x < 40, `at ${x}`);
  // The particles live for 100 ms
  for (let i = 0; i < 4; i++) assert.equal(frame(), true);
});
