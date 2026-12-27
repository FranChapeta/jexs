import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { packFollows, unpackFollows } from "../src/gl/boneTable.js";
import { createScene } from "./scene.js";

const REST = { rotation: [0, 0, 0, 1], scale: [1, 1, 1] };

/** A strip two tall with a bone at its foot and one halfway up, which the vertices at the top follow. */
const strip = {
  $glRegisterMesh: "strip",
  positions: [0, 0, 0, 1, 0, 0, 0, 2, 0],
  indices: [0, 1, 2],
  skin: {
    bones: [{ name: "hip", parent: null, translation: [0, 0, 0], ...REST }, { name: "chest", parent: "hip", translation: [0, 1, 0], ...REST }],
    inverseBind: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -1, 0, 1],
    indices: [0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0],
    weights: [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0],
  },
};
const person = (id: string, x: number, more: object = {}) => ({ $entityAdd: id, type: "mesh", mesh: "strip", translation: [x, 0, 0], ...more });

/** A scene that keeps the bones that are uploaded, by row of the texture and place in it. */
async function createPeople(t: TestContext, init: object = {}) {
  const bones: Float32Array[] = [];
  const scene = await createScene(t, { perspective: true, ...init }, undefined, {
    texSubImage2D: (...args: unknown[]) => {
      const [, , , , , , , , data, from] = args;
      if (data instanceof Float32Array && data !== scene.store.rows) bones.push(data.slice(Number(from), Number(from) + 48));
    },
  });
  await scene.run({ $glCamera: true, x: 0, y: 0, z: 20, lookAt: [0, 0, 0] });
  await scene.run(strip);
  return { ...scene, bones };
}

test("meshes in different poses are drawn at once, and only bones that moved are uploaded", async t => {
  const { run, frame, draws, shaders, bones } = await createPeople(t);
  for (const id of ["anna", "ben"]) await run(person(id, id === "anna" ? 0 : 2));
  await run({ $entityUpdate: "ben/chest", angle: 90 });
  frame();
  assert.equal(draws.length, 1);
  assert.match(shaders[0], /in vec3 still_a_position/);
  assert.equal(bones.length, 1);
  const chest = (person: number) => [...bones[0].subarray(person * 24 + 12, person * 24 + 24)].map(x => Math.round(x * 1e5) / 1e5 + 0);
  assert.deepEqual(chest(0), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);
  // Turned about where the bone is
  assert.deepEqual(chest(1), [0, -1, 0, 1, 1, 0, 0, 1, 0, 0, 1, 0]);

  bones.length = 0;
  await run({ $entityUpdate: "anna", color: [1, 0, 0, 1] });
  assert.ok(frame());
  assert.equal(bones.length, 0);
  await run({ $entityUpdate: "anna/hip", angle: 10 });
  assert.ok(frame());
  assert.equal(bones.length, 1);
});

test("an entity with the mesh of a whole file is drawn as its parts, which bend with its bones", async t => {
  const { run, frame, draws, bones } = await createPeople(t);
  const { $glRegisterMesh: _, ...mesh } = strip, { bones: [hip, chest] } = strip.skin, still = { translation: [0, 0, 0], ...REST };
  await run({
    $glRegisterMesh: "file",
    scene: {
      meshes: { "f/body/0": mesh, "f/hat/0": { positions: mesh.positions } },
      nodes: [
        { id: "f", parent: null, type: "pivot", ...still, mesh: null },
        { id: "f/hip", type: "pivot", ...hip, parent: "f", mesh: null },
        { id: "f/chest", type: "pivot", ...chest, parent: "f/hip", mesh: null },
        { id: "f/hat", parent: "f/chest", type: "mesh", ...still, mesh: "f/hat/0" },
        { id: "f/body", parent: "f", type: "mesh", ...still, mesh: "f/body/0", skeleton: "f" },
      ],
    },
  });
  await run({ $entityAdd: "anna", mesh: "file" });
  frame();
  assert.equal(draws.length, 2);
  bones.length = 0;
  await run({ $entityUpdate: "anna/chest", angle: 90 });
  assert.ok(frame());
  assert.equal(bones.length, 1);
});

test("a scene is drawn for as long as an animation plays in it", async t => {
  const { run, frame, bones } = await createPeople(t);
  await run({ $glRegisterMesh: "strip", animations: { nod: { tracks: [{ bone: "chest", path: "translation", interpolation: "LINEAR", times: [0, 1], values: [0, 1, 0, 0, 2, 0] }] } } });
  await run(person("anna", 0, { animation: { name: "nod" } }));
  // The chest goes up by what it moves from where the mesh has it
  let drawn = 0;
  while (frame() && drawn < 500) drawn++;
  assert.ok(drawn > 10 && drawn < 500, `drawn ${drawn} times`);
  assert.equal(bones.at(-1)?.[19], 1);
  assert.equal(new Set(bones.map(pose => pose[19])).size, bones.length);
});

test("a custom shader bends a mesh too, by a program made once", async t => {
  const { run, frame, shaders, calls } = await createPeople(t);
  await run({
    $glShader: "plain",
    vert: "in vec3 a_position; uniform mat4 u_projection, u_view, u_model; void main() { gl_Position = u_projection * u_view * u_model * vec4(a_position, 1.0); }",
    frag: "out vec4 color; void main() { color = vec4(1.0); }",
  });
  await run(person("anna", 0, { shader: "plain" }));
  frame();
  assert.match(shaders[0], /in vec3 still_a_position; vec3 a_position;/);
  await run({ $entityUpdate: "anna/chest", angle: 45 });
  frame();
  assert.ok(!calls.includes("linkProgram"));
  assert.equal(shaders.length, 1);
});

test("a shadow is drawn again when a bone moves, and not when nothing does", async t => {
  const { run, frame, shaders } = await createPeople(t);
  await run({ $entityAdd: "sun", type: "light", directional: true, dirX: 0, dirY: -1, dirZ: -1, castShadow: true });
  await run(person("anna", 0));
  const shadows = () => { assert.ok(frame()); return shaders.filter(source => !source.includes("u_glow;")).length; };
  assert.ok(shadows() > 0);
  await run({ $entityUpdate: "anna", color: [0, 0, 1, 1] });
  shadows();
  await run({ $entityUpdate: "anna", color: [1, 0, 0, 1] });
  assert.equal(shadows(), 0);
  await run({ $entityUpdate: "anna/chest", angle: 45 });
  assert.ok(shadows() > 0);
});

test("a mesh is out of sight by where its bones have it", async t => {
  const { run, frame, draws } = await createPeople(t);
  await run(person("anna", 500));
  frame();
  assert.equal(draws.length, 0);
  await run({ $entityUpdate: "anna/hip", translation: [-500, 0, 0] });
  frame();
  assert.equal(draws.length, 1);
});

test("the weights of a vertex on the card are all of it, and come back as they were", () => {
  const indices = new Uint16Array([3, 1, 0, 0, 5, 6, 7, 300]), weights = new Float32Array([1 / 3, 2 / 3, 0, 0, 0.25, 0.25, 0.25, 0.25]);
  const packed = packFollows({ indices, weights });
  for (const from of [4, 12]) assert.equal(packed.subarray(from, from + 4).reduce((sum, weight) => sum + weight), 65535);
  const back = unpackFollows(packed);
  assert.deepEqual(back.indices, indices);
  back.weights.forEach((weight, i) => assert.ok(Math.abs(weight - weights[i]) < 1e-4));
});
