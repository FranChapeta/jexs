import { test } from "node:test";
import assert from "node:assert/strict";
import { sizeSnapshot } from "../src/gl/snapshot.js";
import { createScene } from "./scene.js";

test("a snapshot is the size of the canvas, or has its shape", () => {
  const canvas: [number, number] = [1600, 900];
  assert.deepEqual(sizeSnapshot(canvas), [1600, 900]);
  assert.deepEqual(sizeSnapshot(canvas, 3200), [3200, 1800]);
  assert.deepEqual(sizeSnapshot(canvas, undefined, 450), [800, 450]);
  assert.deepEqual(sizeSnapshot(canvas, 512, 512), [512, 512]);
  assert.deepEqual(sizeSnapshot(canvas, 1000), [1000, 563]);
  assert.deepEqual(sizeSnapshot([1000, 1], 10), [10, 1]);
});

/** What a canvas and its pixels are to a snapshot: `encodePicture` gives the pixels themselves as the file. */
function stubPictures(t: { after: (run: () => void) => void }): void {
  const before = Object.getOwnPropertyDescriptor(globalThis, "ImageData");
  class ImageData {
    constructor(readonly data: Uint8ClampedArray, readonly width: number, readonly height: number) {}
  }
  Object.defineProperty(globalThis, "ImageData", { value: ImageData, configurable: true });
  Object.assign(document, {
    createElement: () => {
      let image: unknown;
      return { getContext: () => ({ putImageData: (next: unknown) => { image = next; } }), toBlob: (done: (file: unknown) => void) => done(image) };
    },
  });
  t.after(() => { if (before) Object.defineProperty(globalThis, "ImageData", before); else Reflect.deleteProperty(globalThis, "ImageData"); });
}

test("a transparent snapshot has no sky", async t => {
  const { run, shaders } = await createScene(t, { perspective: true, skyTop: [0, 0, 1], skyBottom: [1, 1, 1] }, undefined, {
    fenceSync: () => ({}),
    clientWaitSync: () => "ALREADY_SIGNALED",
    getError: () => 0,
    getParameter: (name: unknown) => name === "MAX_VIEWPORT_DIMS" ? [4096, 4096] : 4096,
  });
  stubPictures(t);
  for (const transparent of [false, true]) {
    shaders.length = 0;
    await run({ $glSnapshot: true, width: 8, height: 4, transparent });
    assert.equal(shaders.some(source => source.includes("u_skyTop")), !transparent);
  }
});

test("a snapshot waits for the card without holding anything up, and keeps the buffers the canvas is drawn with", async t => {
  const card = { made: false }, waits: string[] = [];
  const { run, frame, calls } = await createScene(t, { perspective: true, bloom: { intensity: 1 } }, undefined, {
    fenceSync: () => ({}),
    clientWaitSync: () => card.made ? "ALREADY_SIGNALED" : "TIMEOUT_EXPIRED",
    getBufferSubData: (_target: unknown, _from: number, pixels: Uint8Array) => { pixels.fill(7); },
    getError: () => { waits.push("getError"); return 0; },
    getParameter: (name: unknown) => { if (name === "SAMPLES") waits.push(name); return name === "MAX_VIEWPORT_DIMS" ? [4096, 4096] : 4096; },
  });
  stubPictures(t);
  await run({ $entityAdd: "ball", type: "sphere", translation: [0, 0, -5], scale: [1, 1, 1] });
  frame();
  frame();
  assert.ok(!calls.includes("createFramebuffer"), "the canvas has its buffers");

  waits.length = 0;
  let file: { data: Uint8ClampedArray; width: number } | undefined;
  const taken = Promise.resolve(run({ $glSnapshot: true, width: 8, height: 4 })).then(found => { file = found; });
  await new Promise(done => setTimeout(done, 20));
  assert.equal(file, undefined);
  assert.deepEqual(waits, []);
  // The next frame is drawn meanwhile, into the buffers there were
  assert.equal(frame(), true);
  assert.ok(!calls.includes("createFramebuffer") && !calls.includes("createRenderbuffer"));

  card.made = true;
  await taken;
  assert.equal(file?.width, 8);
  assert.deepEqual([...new Set(file?.data)], [7]);
  assert.equal(file?.data.length, 8 * 4 * 4);
});
