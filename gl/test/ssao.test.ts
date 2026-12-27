import { test } from "node:test";
import assert from "node:assert/strict";
import { createScene } from "./scene.js";

test("the depth passes lay out a shape's vertices once, and go on from there while everything moves", async t => {
  const { run, frame, calls, draws } = await createScene(t, { perspective: true });
  for (const step of [
    { $glSettings: true, ssao: { radius: 0.7 } },
    { $glCamera: true, x: 0, y: 5, z: 20, lookAt: [0, 0, 0] },
    { $entityAdd: "sun", type: "light", directional: true, dirX: -0.4, dirY: -1, dirZ: -0.3, castShadow: true },
    ...["quad", "sphere", "cone"].map((type, i) => ({ $entityAdd: type, type, translation: [i * 2 - 2, 0, 0], scale: [1, 1, 1] })),
  ]) await run(step);
  frame();
  // It is worked out from the depth, then blurred along rows and along columns
  assert.equal(draws.filter(given => given.get("u_radius")?.[0] === 0.7).length, 1);
  assert.deepEqual(draws.flatMap(given => given.has("u_step") ? [given.get("u_step")] : []), [[1, 0], [0, 1]]);
  assert.ok(calls.includes("vertexAttribDivisor"));
  const { length } = draws;

  for (let i = 1; i < 4; i++) {
    await run({ $entityUpdate: "cone", translation: [2, i / 10, 0] });
    frame();
    assert.equal(draws.length, length);
    assert.ok(!calls.includes("vertexAttribDivisor") && !calls.includes("createTexture"));
  }
  await run({ $glSettings: true, ssao: false });
  frame();
  assert.ok(!draws.some(given => given.has("u_step")));
});

test("what is see-through isn't in the depth, and is drawn without occlusion", async t => {
  const { run, frame, calls, shaders } = await createScene(t, { perspective: true, ssao: true });
  await run({ $glCamera: true, x: 0, y: 5, z: 20, lookAt: [0, 0, 0] });
  await run({ $entityAdd: "wall", type: "quad", translation: [0, 0, 0], scale: [1, 1, 1] });
  await run({ $entityAdd: "pane", type: "sphere", translation: [0, 0, 3], scale: [1, 1, 1] });
  const look = () => {
    frame();
    return { depths: shaders.filter(source => source.includes("u_viewProjection")).length, cleared: calls.includes("bufferSubData") };
  };
  assert.deepEqual(look(), { depths: 2, cleared: false });
  await run({ $entityUpdate: "pane", opacity: 0.5 });
  assert.deepEqual(look(), { depths: 1, cleared: true });
});
