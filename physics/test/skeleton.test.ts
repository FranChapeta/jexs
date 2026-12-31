import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { coreNodes, createResolver } from "@jexs/core";
import { EntityNode } from "../src/nodes/EntityNode.js";
import { CollisionNode, PhysicsNode } from "../src/nodes/Physics.js";
import { MeshNode } from "../src/nodes/MeshNode.js";
import { STRIDE } from "../src/EntityStore.js";
import { bendMatrices, findPose, findPosedBounds } from "../src/skeleton.js";

const REST = { rotation: [0, 0, 0, 1], scale: [1, 1, 1] };
const QUARTER = { angle: 90 };

/** A strip two tall with a bone at its foot and one halfway up. The vertices at the top follow the second, and the last one both. */
const strip = (more: object = {}) => ({
  $meshRegister: "strip",
  positions: [0, 0, 0, 1, 0, 0, 0, 2, 0, 1, 2, 0, 0, 1.5, 0],
  indices: [0, 1, 2, 1, 3, 2, 2, 3, 4],
  skin: {
    bones: [{ name: "hip", parent: null, translation: [0, 0, 0], ...REST }, { name: "chest", parent: "hip", translation: [0, 1, 0], ...REST }],
    inverseBind: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -1, 0, 1],
    indices: [0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0],
    weights: [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0.5, 0.5, 0, 0],
  },
  ...more,
});

function createWorld(t: TestContext) {
  const resolve = createResolver([...coreNodes(), new EntityNode(), new MeshNode(), new PhysicsNode(), new CollisionNode()]), context = {};
  t.after(() => resolve.destroy());
  return {
    run: async (...steps: object[]) => {
      let last: unknown;
      for (const step of steps) last = await resolve(step, context);
      return last;
    },
    store: () => EntityNode.getStore(context, undefined),
  };
}

const person = (id: string, more: object = {}) => ({ $entityAdd: id, type: "mesh", mesh: "strip", translation: [0, 0, 0], ...more });
const near = (got: ArrayLike<number>, wanted: number[]) => {
  assert.equal(got.length, wanted.length);
  wanted.forEach((value, i) => assert.ok(Math.abs(got[i] - value) < 1e-5, `${Array.from(got)} is not ${wanted}`));
};

test("an entity has the bones of its mesh, and each vertex goes with those it follows", async t => {
  const { run, store } = createWorld(t);
  await run({ $entityInit: true }, strip(), person("anna"));
  const s = store(), skin = s.meshes.get("strip")?.skin, slot = s.slot("anna");
  assert.ok(skin);
  assert.equal(s.meta[s.slot("anna/chest")]?.parent, "anna/hip");

  const place = (x: number, y: number, bone: number) => {
    const pose = findPose(s, slot, skin.bones), m = new Float32Array(24);
    assert.ok(pose);
    bendMatrices(pose, skin, m);
    return [m[bone * 12] * x + m[bone * 12 + 1] * y + m[bone * 12 + 3], m[bone * 12 + 4] * x + m[bone * 12 + 5] * y + m[bone * 12 + 7]];
  };
  near(place(0, 1.5, 1), [0, 1.5]);
  const still = findPose(s, slot, skin.bones)?.version;
  assert.equal(findPose(s, slot, skin.bones)?.version, still);

  await run({ $entityUpdate: "anna/chest", ...QUARTER });
  near(place(0, 1.5, 1), [-0.5, 1]);
  near(place(0, 1.5, 0), [0, 1.5]);
  const pose = findPose(s, slot, skin.bones);
  assert.ok(pose);
  assert.notEqual(pose.version, still);
  // The foot is where it was, and the top lies to the left
  const { min, max } = findPosedBounds(pose, skin);
  assert.ok(min[0] <= -1 + 1e-5 && min[1] <= 1e-5 && max[0] >= 1 - 1e-5 && max[1] >= 2 - 1e-5, `from ${min} to ${max}`);
});

test("a pose is what it would be if it was worked out anew, whatever moves, comes and goes", async t => {
  const { run, store } = createWorld(t);
  await run({ $entityInit: true }, ...["a", "b", "c", "d"].map(id => ({ $entityAdd: id, type: "pivot", translation: [0, 0, 0] })), strip(), person("anna"), person("ben"));
  const s = store(), skin = s.meshes.get("strip")?.skin;
  assert.ok(skin);
  const versions = new Set<number>();
  const check = (step: string) => {
    for (const id of ["anna", "ben"]) {
      if (s.slot(id) < 0) continue;
      // Other bones that are the same have a pose of their own
      const pose = findPose(s, s.slot(id), skin.bones), anew = findPose(s, s.slot(id), skin.bones.slice());
      assert.ok(pose && anew);
      assert.deepEqual(pose.matrices, anew.matrices, `${id} after ${step}`);
      versions.add(pose.version);
    }
  };
  check("nothing");
  for (const step of [
    { $entityUpdate: "anna/chest", ...QUARTER },
    // The last ones take the slots of those that go
    { $entityRemove: "a" }, { $entityUpdate: "ben/hip", translation: [1, 2, 3] }, { $entityRemove: "b" },
    { $entityUpdate: "ben", translation: [4, 0, 0] }, { $entityRemove: "anna/chest" }, { $entityUpdate: "ben/chest", ...QUARTER },
    { $entityAdd: "anna/chest", type: "pivot", parent: "anna/hip", translation: [0, 3, 0] }, { $entityRemove: "c" },
    { $entityUpdate: "anna/chest", scale: [2, 2, 2] }, { $entityRemove: "anna" }, { $entityUpdate: "ben/chest", translation: [0, 1, 1] },
  ]) {
    await run(step);
    check(JSON.stringify(step));
  }
  assert.ok(versions.size > 7);
});

test("a ray meets a mesh as it is bent", async t => {
  const { run } = createWorld(t);
  await run({ $entityInit: true }, strip(), person("anna"));
  const hits = async (x: number, y: number) => {
    const found = await run({ $physicsRaycast: true, from: [x, y, 5], dir: [0, 0, -1] });
    assert.ok(Array.isArray(found));
    return found.length;
  };
  assert.equal(await hits(0.6, 1.9), 1);
  assert.equal(await hits(-0.7, 1.5), 0);
  await run({ $entityUpdate: "anna/chest", ...QUARTER });
  assert.equal(await hits(0.6, 1.95), 0);
  assert.equal(await hits(-0.7, 1.5), 1);
});

test("what is held by a bone goes with it, whichever was there first, and stays when the mesh is replaced", async t => {
  const { run, store } = createWorld(t);
  await run({ $entityInit: true },
    { $entityAdd: "sword", type: "pivot", translation: [0, 1, 0], parent: "anna/chest" },
    strip(), person("anna", { translation: [5, 0, 0] }), { $entityUpdate: "anna/chest", ...QUARTER });
  const place = () => store().rows.subarray(store().slot("sword") * STRIDE).subarray(0, 3);
  near(place(), [4, 1, 0]);

  // The same bones in another shape, which are left as they are
  await run(strip({ positions: [0, 0, 0, 3, 0, 0, 0, 2, 0, 3, 2, 0, 0, 1.5, 0] }));
  near(place(), [4, 1, 0]);
  assert.equal(store().meta[store().slot("sword")]?.parent, "anna/chest");

  // Without that bone it is on the entity itself
  await run({ $entityUpdate: "anna", mesh: null });
  assert.equal(store().slot("anna/chest") >= 0, false);
  assert.equal(store().meta[store().slot("sword")]?.parent, "anna");
  await run({ $entityUpdate: "sword", parent: null });
  assert.equal(store().meta[store().slot("sword")]?.parent, undefined);
});

test("clothes follow the bones of the one who wears them, and have none", async t => {
  const { run, store } = createWorld(t);
  await run({ $entityInit: true }, strip(), person("anna"), strip({ $meshRegister: "coat", positions: [0, 0, 0, 2, 0, 0, 0, 2, 0, 2, 2, 0, 0, 1.5, 0] }),
    { $entityAdd: "coat", type: "mesh", mesh: "coat", skeleton: "anna", parent: "anna", translation: [0, 0, 0] });
  const s = store(), skin = s.meshes.get("coat")?.skin;
  assert.ok(skin);
  assert.equal((s.slot("coat/hip") >= 0), false);
  const version = () => findPose(s, s.slot("coat"), skin.bones)?.version, before = version();
  await run({ $entityUpdate: "anna/chest", ...QUARTER });
  assert.notEqual(version(), before);
  await run({ $entityUpdate: "coat", skeleton: null });
  assert.ok((s.slot("coat/hip") >= 0));
});

test("removing an entity removes its bones, and a skin that doesn't fit its mesh is refused", async t => {
  const { run, store } = createWorld(t);
  await run({ $entityInit: true }, strip(), person("anna"), { $entityRemove: "anna" });
  assert.equal(store().slot("anna/hip") >= 0, false);
  const { skin } = strip();
  await assert.rejects(async () => run(strip({ skin: { ...skin, weights: [1, 0, 0, 0] } })), /skin|weights/);
});
