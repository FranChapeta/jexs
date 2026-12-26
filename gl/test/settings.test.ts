import { test } from "node:test";
import assert from "node:assert/strict";
import { isObject } from "@jexs/core";
import { GlNode } from "../src/nodes/GlNode.js";
import { createScene } from "./scene.js";

test("settings stay as they are until they are given again", async t => {
  const { canvas, draws, run, frame } = await createScene(t, { perspective: true, renderScale: 0.5, ssao: { radius: 0.7 }, blur: 3 });
  await run({ $entityAdd: "box", type: "quad", translation: [0, 0, 0], scale: [1, 1, 1] });
  const look = () => {
    assert.ok(frame());
    return { width: canvas.width, ssao: draws.find(draw => draw.has("u_radius"))?.get("u_radius")?.[0], blurs: draws.filter(draw => draw.has("u_reads[0]") || draw.has("u_reads")).length };
  };
  const first = look();
  assert.equal(first.width, 50);
  assert.equal(first.ssao, 0.7);
  assert.ok(first.blurs > 0);
  await run({ $glCamera: true, x: 1 });
  assert.deepEqual(look(), first);
  await run({ $glSettings: true, fogFar: 40 });
  assert.deepEqual(look(), first);
  await run({ $glSettings: true, blur: 0, ssao: false });
  assert.deepEqual(look(), { width: 50, ssao: undefined, blurs: 0 });
});

test("a scene starts at its full resolution when none was saved", async t => {
  const { canvas } = await createScene(t, { renderScale: { $var: "saved.scale" }, resolution: { $var: "saved.lines" } });
  assert.equal(canvas.width, 100);
});

test("a camera stays as it is but for what is given", async t => {
  const { run, frame } = await createScene(t, { perspective: true });
  await run({ $entityAdd: "box", type: "quad", translation: [0, 0, 0], scale: [6, 9, 6] });
  await run({ $entityAdd: "ball", type: "sphere", translation: [6, 4, 0], scale: [8, 8, 8] });
  await run({ $glCamera: true, x: 1, y: 2, z: 9, zoom: 2, fov: 40, near: 1, far: 90, lookAt: [0, 1, 0], ortho: true });
  /** What is seen at 20 by 20 places. */
  const look = async () => {
    frame();
    const seen: unknown[] = [];
    for (let i = 0; i < 400; i++) seen.push(await run({ $glHit: true, x: i % 20 * 5 + 2, y: Math.floor(i / 20) * 5 + 2 }));
    return seen;
  };
  const first = await look();
  assert.deepEqual(new Set(first), new Set(["box", "ball", null]));
  await run({ $glCamera: true });
  await run({ $glCamera: true, x: 1 });
  await run({ $glCamera: true, y: { $var: "missing" }, fov: { $var: "missing" }, ortho: { $var: "missing" } });
  assert.deepEqual(await look(), first);
  for (const change of [{ x: 6 }, { y: 9 }, { fov: 20 }, { lookAt: [4, 1, 0] }, { ortho: false }]) {
    const before = await look();
    await run({ $glCamera: true, ...change });
    assert.notDeepEqual(await look(), before, JSON.stringify(change));
  }
});

/** The names of what has a default in a schema, however deep. */
function findDefaults(schema: unknown, name = ""): string[] {
  if (!isObject(schema)) return [];
  return [..."default" in schema ? [name] : [], ...Object.entries(schema).flatMap(([key, inner]) => findDefaults(inner, key))];
}

test("what changes a part of something has no defaults in its schema, which would set the rest back", () => {
  for (const op of ["glSettings", "glCamera"]) assert.deepEqual(findDefaults(GlNode.schema[op].siblings), [], op);
});
