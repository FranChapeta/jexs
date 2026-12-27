import { test } from "node:test";
import assert from "node:assert/strict";
import { createScene } from "./scene.js";

const sky = { skyTop: [0, 0, 1], skyBottom: [1, 1, 1] };
const ball = (id: string, more: object = {}) => ({ $entityAdd: id, type: "sphere", translation: [0, 0, 0], scale: [1, 1, 1], ...more });

/** What each draw of a frame was of, in order. */
const nameDraws = (shaders: string[]) => shaders.map(source => source.includes("u_skyTop") ? "sky" : "entity").join(" ");

test("the sky is drawn after what hides it, where nothing is", async t => {
  const depth = { func: "LESS", writes: true }, skies: object[] = [];
  const { run, frame, shaders } = await createScene(t, { perspective: true, ...sky }, undefined, {
    depthFunc: (func: string) => { depth.func = func; },
    depthMask: (writes: boolean) => { depth.writes = writes; },
    // The entities are drawn as copies
    drawArrays: () => { skies.push({ ...depth }); },
  });
  await run({ $glCamera: true, x: 0, y: 0, z: 20, lookAt: [0, 0, 0] });
  frame();
  assert.equal(nameDraws(shaders), "sky", "an empty scene has one");

  await run(ball("solid"));
  frame();
  assert.equal(nameDraws(shaders), "entity sky");
  await run(ball("glass", { color: [1, 1, 1, 0.5] }));
  frame();
  assert.equal(nameDraws(shaders), "entity sky entity", "what is see-through shows it");
  assert.deepEqual(skies, Array(3).fill({ func: "LEQUAL", writes: false }));
  assert.deepEqual(depth, { func: "LESS", writes: true });
});

test("the sky is drawn before what it may be seen through", async t => {
  const { run, frame, shaders } = await createScene(t, { perspective: true, ...sky });
  await run({ $glCamera: true, x: 0, y: 0, z: 20, lookAt: [0, 0, 0] });
  await run({ $glCamera: "view", x: 0, y: 0, z: 20, lookAt: [0, 0, 0], width: 16, height: 16 });
  await run({ $glShader: "leaf", vert: "void main() {}", frag: "void main() {}" });
  const last = async (step: object) => {
    await run(step);
    frame();
    // What the other camera sees is drawn before it
    return nameDraws(shaders).split(" ").slice(-2).join(" ");
  };
  assert.equal(await last(ball("e")), "entity sky");
  assert.equal(await last({ $entityUpdate: "e", shader: "leaf" }), "sky entity");
  assert.equal(await last({ $entityUpdate: "e", shader: null }), "entity sky");
  // It isn't known whether this picture is solid
  assert.equal(await last({ $entityUpdate: "e", texture: "view" }), "sky entity");
  assert.equal(await last({ $entityUpdate: "e", alphaCutoff: 0 }), "entity sky");
});
