import { test } from "node:test";
import assert from "node:assert/strict";
import { createScene } from "./scene.js";

test("the depth passes lay out a shape's vertices once, and go on from there while everything moves", async t => {
  const { run, frame, calls, draws } = await createScene(t, { perspective: true });
  for (const step of [
    { $glSettings: true, ssao: { radius: 7 } },
    { $glCamera: true, x: 0, y: 5, z: 20, lookAt: [0, 0, 0] },
    { $entityAdd: "sun", type: "light", directional: true, dirX: -0.4, dirY: -1, dirZ: -0.3, castShadow: true },
    ...["quad", "sphere", "cone"].map((type, i) => ({ $entityAdd: type, type, translation: [i * 2 - 2, 0, 0], scale: [1, 1, 1] })),
  ]) await run(step);
  frame();
  // It is worked out from the depth, then blurred along rows and along columns
  assert.equal(draws.filter(given => given.get("u_radius")?.[0] === 7).length, 1);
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
  const { run, frame, calls, shaders } = await createScene(t, { perspective: true, ssao: { radius: 7 } });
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

test("what is so far away that the radius is only some pixels there isn't in the depth", async t => {
  const { run, frame, draws, shaders } = await createScene(t, { perspective: true, ssao: true });
  await run({ $glCamera: true, x: 0, y: 0, z: 0, lookAt: [0, 0, -1], fov: 60 });
  await run({ $entityAdd: "box", type: "sphere", translation: [0, 0, -3], scale: [1, 1, 1] });
  const countDepths = async (step: object) => {
    await run(step);
    frame();
    return shaders.filter(source => source.includes("u_viewProjection")).length;
  };
  const move = (z: number, size = 1) => ({ $entityUpdate: "box", translation: [-size / 2, -size / 2, z], scale: [size, size, size] });
  assert.equal(await countDepths(move(-3)), 1);
  // Half a unit is 6 of the 50 pixels its pictures are tall at 3.6 away
  const [reach] = draws.flatMap(given => given.get("u_reach") ?? []) as number[];
  assert.ok(Math.abs(reach - 3.608) < 0.01);
  assert.equal(await countDepths(move(-8)), 0);
  // By its nearest point, not its middle
  assert.equal(await countDepths(move(-14, 10)), 1);
  assert.equal(await countDepths(move(-8)), 0);
  // It is larger zoomed in, or with a larger radius
  assert.equal(await countDepths({ $glCamera: true, fov: 20 }), 1);
  assert.equal(await countDepths({ $glCamera: true, fov: 60 }), 0);
  assert.equal(await countDepths({ $glSettings: true, ssao: { radius: 2 } }), 1);
  await run({ $glSettings: true, ssao: true });
  assert.equal(await countDepths({ $glCamera: true, ortho: true, fov: 20 }), 1);
});
