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

/** The parts that the shaders of the copies drawn in the last frame have, once each. */
const drawnParts = (shaders: string[]): string[] => [...new Set(shaders.filter(source => source.includes("a_extra"))
  .map(source => [...source.matchAll(/#define (HOLES|LIGHT_SHADOWS)\b/g)].map(([, part]) => part).join(" ")))].sort();

const ball = (id: string, more: object = {}) => ({ $entityAdd: id, type: "sphere", translation: [0, 0, 0], scale: [1, 1, 1], ...more });

test("copies are drawn by a program without what they don't need, once it is made", async t => {
  const progress = { made: false }, { run, frame, shaders, calls } = await createScene(t, { perspective: true }, progress);
  let moved = 0;
  const next = async (step: object = { $glCamera: true, x: moved += 0.1 }) => { await run(step); frame(); return drawnParts(shaders); };
  await run({ $glCamera: true, x: 0, y: 0, z: 20, lookAt: [0, 0, 0] });
  await run({ $glCamera: "view", x: 0, y: 0, z: 20, lookAt: [0, 0, 0], width: 16, height: 16 });

  assert.deepEqual(await next(ball("plain")), ["HOLES LIGHT_SHADOWS"]);
  assert.ok(calls.includes("linkProgram"));
  assert.deepEqual(await next(), ["HOLES LIGHT_SHADOWS"]);
  assert.ok(!calls.includes("linkProgram"), "it is asked for once");
  progress.made = true;
  assert.deepEqual(await next(), [""]);

  // A picture that is made solid has no holes, and one that isn't known to be solid may have some
  await next(ball("solid", { texture: "view", alphaCutoff: 0 }));
  assert.deepEqual(await next(), [""]);
  await next(ball("screen", { texture: "view" }));
  assert.deepEqual(await next(), ["", "HOLES"]);
  await run({ $entityRemove: "screen" });
  assert.deepEqual(await next(), [""]);
  await next(ball("glass", { color: [1, 1, 1, 0.5] }));
  assert.deepEqual(await next(), ["", "HOLES"]);

  // A light that casts shadows
  await next({ $entityAdd: "lamp", type: "light", translation: [0, 5, 0], radius: 20, coneAngle: 60, dirX: 0, dirY: -1, dirZ: 0, castShadow: true });
  assert.deepEqual(await next(), ["HOLES LIGHT_SHADOWS", "LIGHT_SHADOWS"]);
});

test("a custom shader is freed when another is made under its name", async t => {
  const { run, calls } = await createScene(t, { mode3d: true });
  const shader = { $glShader: "leaf", vert: "void main() {}", frag: "void main() {}" };
  await run(shader);
  assert.ok(!calls.includes("deleteProgram"));
  await run(shader);
  assert.equal(calls.filter(call => call === "deleteProgram").length, 1);
});

test("where a program can't be asked whether it is made, no other is", async t => {
  const { run, frame, shaders, calls } = await createScene(t, { perspective: true });
  await run({ $glCamera: true, x: 0, y: 0, z: 20, lookAt: [0, 0, 0] });
  await run(ball("plain"));
  frame();
  assert.deepEqual(drawnParts(shaders), ["HOLES LIGHT_SHADOWS"]);
  assert.ok(!calls.includes("linkProgram"));
});

test("the back of triangles is left out where it isn't seen, and nothing after the scene is", async t => {
  const sides: unknown[] = [];
  let side: unknown = "none";
  const { run, frame } = await createScene(t, { perspective: true, ssao: true }, undefined, {
    enable: (cap: unknown) => { if (cap === "CULL_FACE") side = "BACK"; },
    disable: (cap: unknown) => { if (cap === "CULL_FACE") side = "none"; },
    cullFace: (which: unknown) => { side = which === 1 ? "FRONT" : "BACK"; },
    drawArraysInstanced: () => { sides.push(side); },
    drawArrays: () => { sides.push(side); },
  });
  const next = async (...steps: object[]) => {
    for (const step of steps) await run(step);
    sides.length = 0;
    frame();
    return sides.join(" ");
  };
  await run({ $glCamera: true, x: 0, y: 0, z: 3, lookAt: [0, 0, 0] });
  // Once for the occlusion, which is then worked out by drawing a rectangle a few times, and once for the scene
  const once = await next(ball("a"));
  assert.match(once, /^BACK( none)+ BACK$/);
  assert.equal(await next(ball("a", { scale: [-1, 1, 1] })), once.replaceAll("BACK", "FRONT"));
  assert.equal(await next({ $entityUpdate: "a", doubleSided: true }), once.replaceAll("BACK", "none"));
  assert.equal(await next({ $entityUpdate: "a", doubleSided: null }), once.replaceAll("BACK", "FRONT"));
});
