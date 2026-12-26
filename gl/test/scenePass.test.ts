import { test } from "node:test";
import assert from "node:assert/strict";
import { createScene } from "./scene.js";

const mesh = (id: string, roughnessFactor?: number) => ({
  $glRegisterMesh: id,
  positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
  normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
  bounds: { min: [0, 0, 0], max: [1, 1, 1] },
  ...(roughnessFactor === undefined ? {} : { material: { roughnessFactor } }),
});

test("each look is drawn with its own surface in every frame, and its vertices are laid out once", async t => {
  const { run, frame, calls, draws } = await createScene(t, { perspective: true });
  for (const step of [
    { $glCamera: true, x: 0, y: 0, z: 20, lookAt: [0, 0, 0] },
    mesh("smooth", 0.25), mesh("rough", 0.75), mesh("plain"),
    // Two of the rough one, and a line, which is drawn on its own
    ...["smooth", "rough", "plain", "rough"].map((name, i) => ({ $entityAdd: `e${i}`, type: "mesh", mesh: name, translation: [i, 0, -i], scale: [1, 1, 1] })),
    { $entityAdd: "line", type: "line", vertices: [0, 0, 1, 1], translation: [0, 0, 0], scale: [1, 1, 1] },
  ]) await run(step);
  const surfaces = () => draws.map(given => given.get("u_surface")?.[0]).filter(surface => typeof surface === "number");

  frame();
  const first = surfaces();
  assert.equal(first.length, 4);
  for (const roughness of [0.25, 0.75]) assert.equal(first.filter(surface => surface === roughness).length, 1);
  assert.ok(calls.includes("vertexAttribDivisor"));
  // The plain one and the line have the surface of the scene
  assert.equal(new Set(first).size, 3);

  for (let i = 1; i < 4; i++) {
    await run({ $glCamera: true, x: i / 10 });
    frame();
    assert.deepEqual(surfaces(), first);
    assert.ok(!calls.includes("vertexAttribDivisor"));
  }
});
