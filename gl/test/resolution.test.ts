import { test } from "node:test";
import assert from "node:assert/strict";
import { createScene } from "./scene.js";

test("a scene is drawn with fewer pixels while it runs, and everything stays where it is", async (t) => {
  const { canvas, store, run, frame, resize } = await createScene(t);
  const size = () => [canvas.width, canvas.height];
  await run({ $entityAdd: "box", type: "quad", translation: [60, 60, 0], scale: [20, 20] });
  frame();
  assert.deepEqual(size(), [100, 100]);

  await run({ $glSettings: true, renderScale: 0.5 });
  assert.deepEqual(size(), [100, 100], "the canvas is cleared only right before it is drawn");
  assert.ok(frame());
  assert.deepEqual(size(), [50, 50]);
  assert.deepEqual([store?.width, store?.height], [100, 100]);
  assert.equal(await run({ $glHit: true, x: 70, y: 70 }), "box");
  assert.equal(await run({ $glHit: true, x: 35, y: 35 }), null);

  resize(400, 200);
  frame();
  assert.deepEqual(size(), [200, 100]);
  assert.deepEqual([store?.width, store?.height], [400, 200]);
  assert.equal(await run({ $glHit: true, x: 70, y: 70 }), "box");

  resize(0, 0);
  await run({ $glSettings: true, renderScale: 0.25 });
  frame();
  assert.deepEqual(size(), [400, 200], "one that is hidden has the size it is to have on the page");
  resize(400, 200);
  frame();
  assert.deepEqual(size(), [100, 50]);
});

test("resolution is the most lines there are, of which renderScale is a share", async (t) => {
  const { canvas, run, frame } = await createScene(t, { width: 1600, height: 900, resolution: 450 });
  const sizeWith = async (settings: object) => {
    await run({ $glSettings: true, ...settings });
    frame();
    return [canvas.width, canvas.height];
  };
  assert.deepEqual([canvas.width, canvas.height], [800, 450]);
  assert.deepEqual(await sizeWith({ renderScale: 0.5 }), [400, 225]);
  assert.deepEqual(await sizeWith({ resolution: "720", renderScale: 1 }), [1280, 720], "as a select has it");
  assert.deepEqual(await sizeWith({ resolution: 2160 }), [1600, 900], "no more than the page has");
  assert.deepEqual(await sizeWith({ resolution: 0, renderScale: 9 }), [3200, 1800]);
  assert.deepEqual(await sizeWith({ renderScale: 0.01 }), [160, 90]);
  assert.deepEqual(await sizeWith({ renderScale: { $var: "saved.scale" } }), [160, 90], "one that was never saved changes nothing");
});

test("a canvas that CSS gives no size keeps the one it has on the page", async (t) => {
  const { canvas, run, frame } = await createScene(t);
  const style: Partial<CSSStyleDeclaration> = canvas.style;
  await run({ $glSettings: true, renderScale: 0.5 });
  frame();
  assert.deepEqual(style, {}, "one with a size in CSS is left alone");

  for (const [side, pixels] of [["clientWidth", "width"], ["clientHeight", "height"]] as const) {
    Object.defineProperty(canvas, side, { get: () => canvas[pixels] });
  }
  await run({ $glSettings: true, renderScale: 0.25 });
  frame();
  assert.deepEqual(style, { aspectRatio: "100 / 100", width: "100px" });
});

test("points are as big on the page at any resolution", async (t) => {
  const { draws, run, frame } = await createScene(t);
  await run({ $entityAdd: "dots", type: "points", vertices: [0, 0, 1, 1], scale: [50, 50] });
  const findSize = () => draws.find(draw => draw.has("u_pointSize"))?.get("u_pointSize");
  frame();
  assert.deepEqual(findSize(), [4]);
  await run({ $glSettings: true, renderScale: 0.5 });
  frame();
  assert.deepEqual(findSize(), [2]);
});
