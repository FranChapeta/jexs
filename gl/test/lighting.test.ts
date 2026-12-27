import { test } from "node:test";
import assert from "node:assert/strict";
import { PICTURE_UNITS, SCENE_LAYOUT } from "../src/gl/lighting.js";
import { FRAG_3D_SRC, SCENE_FIELDS, VERT_3D_SRC, bend, drawMany } from "../src/gl/shaders.js";
import { createScene } from "./scene.js";

test("no two kinds of picture are read from one texture unit, which would keep everything from being drawn", () => {
  const many = drawMany(bend(VERT_3D_SRC), FRAG_3D_SRC, true);
  const pictures = [...(many.vert + many.frag).matchAll(/uniform (?:\w+ )?\w*sampler\w+ (\w+);/g)].map(([, name]) => name);
  // That of letters is for what is flat, which may be drawn over the scene
  pictures.push("u_letters");
  assert.deepEqual(pictures.sort(), Object.keys(PICTURE_UNITS).sort());
  assert.equal(new Set(Object.values(PICTURE_UNITS)).size, pictures.length);
});

test("the scene's fields are where std140 has them, none over another", () => {
  const { starts, size } = SCENE_LAYOUT;
  let end = 0;
  for (const [name, type] of Object.entries(SCENE_FIELDS)) {
    const [kind, count] = type.replace("]", "").split("["), length = { mat4: 16, vec4: 4, vec3: 3, float: 1, int: 1 }[kind];
    assert.ok(length, type);
    if (length > 1 || count) assert.equal(starts[name] % 4, 0, name);
    assert.ok(starts[name] >= end && starts[name] < end + 4, name);
    end = starts[name] + (count ? Math.max(length, 4) * Number(count) : length);
  }
  assert.ok(size >= end && size % 4 === 0);
  // What every WebGL2 has room for
  assert.ok(size * 4 <= 16384);
});

test("the view, the lights and the fog are uploaded once in a frame, for all programs", async t => {
  const { run, frame, uploads } = await createScene(t, {
    perspective: true, ambient: 0.5, ambientColor: [1, 1, 0], fogColor: [0, 1, 0], fogNear: 10, fogFar: 40,
  });
  for (const step of [
    { $glCamera: true, x: 1, y: 2, z: 20, lookAt: [1, 2, 0] },
    { $entityAdd: "sun", type: "light", directional: true, dirX: 0, dirY: -1, dirZ: 0 },
    { $entityAdd: "moon", type: "light", directional: true, dirX: 1, dirY: 0, dirZ: 0, color: [0, 0, 0.5, 1] },
    { $entityAdd: "cube", type: "quad", translation: [0, 0, 0], scale: [1, 1, 1] },
    { $entityAdd: "line", type: "line", vertices: [0, 0, 1, 1], translation: [0, 0, 0], scale: [1, 1, 1] },
  ]) await run(step);
  frame();
  const blocks = uploads.get("UNIFORM_BUFFER") ?? [];
  assert.equal(blocks.length, 2);
  // Where the camera is, for what faces it, and which way is up
  const [copies, data] = blocks, ints = new Int32Array(data.buffer), { starts } = SCENE_LAYOUT;
  const read = (name: string, count: number) => [...data.subarray(starts[name], starts[name] + count)];
  assert.deepEqual([...copies], [1, 2, 20, 0, 0, 1, 0, 0]);
  assert.equal(data.length, SCENE_LAYOUT.size);
  assert.deepEqual(read("u_eyePos", 3), [1, 2, 20]);
  assert.equal(ints[starts.u_suns], 2);
  // The second light starts a whole four after the first
  assert.deepEqual([...read("u_sunDirs", 3), ...read("u_sunDirs", 7).slice(4)].map(v => v + 0), [0, -1, 0, 1, 0, 0]);
  assert.deepEqual(read("u_fogColor", 5), [0, 1, 0, 10, 40]);
  const [red, green, blue] = read("u_ambientColor", 3);
  assert.ok(Math.abs(red - 0.2140) < 1e-3 && red === green && blue === 0);
  assert.equal(read("u_shadowEnabled", 1)[0], 0);
});
