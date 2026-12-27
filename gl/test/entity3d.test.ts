import { test } from "node:test";
import assert from "node:assert/strict";
import { EntityStore, STRIDE, F_TX, F_SX, F_QX, F_WZ, F_FLAGS, FLAG_VISIBLE } from "@jexs/physics";
import { BoneTable } from "../src/gl/boneTable.js";
import { findCutoff, findUnseen, placeModels } from "../src/gl/entity3d.js";
import type { GlInstance, GpuMesh } from "../src/gl/types.js";

test("an entity is cut out as it says, or else as its mesh's material does", () => {
  const store = new EntityStore();
  const [plain, own, pictured] = ["plain", "own", "pictured"].map(id => store.meta[store.add(id, "quad", "", [], undefined, { translation: [0, 0, 0], scale: [1, 1, 1] })]!);
  own.alphaCutoff = 0.3;
  pictured.textureName = "leaves";
  const mesh = (alphaCutoff?: number) => ({ alphaCutoff }) as GpuMesh;
  assert.deepEqual([undefined, mesh(), mesh(0), mesh(0.5)].map(m => findCutoff(plain, m)), [undefined, undefined, 0, 0.5]);
  assert.equal(findCutoff(own, mesh(0.5)), 0.3);
  // A solid material makes its own picture solid, not another
  assert.deepEqual([mesh(0), mesh(0.5)].map(m => findCutoff(pictured, m)), [undefined, 0.5]);
});

/** As much of an instance as placing entities reads. */
function createInstance(store: EntityStore, camera: { x: number; y: number }): GlInstance {
  return {
    store, vpWidth: 800, vpHeight: 600,
    camera: { ...camera, z: 60, shakeX: 0, shakeY: 0, fov: 60, near: 0.1, far: 1000, lookAt: [0, 0, 0], up: [0, 1, 0] },
    models: new Float32Array(0), spheres: new Float32Array(0), distances: new Float32Array(0),
    placed: new Float64Array(0), placedBounds: [], bones: new BoneTable({} as WebGL2RenderingContext),
  } as unknown as GlInstance;
}

test("what an instance has placed before is where a new one places it, whatever changed", () => {
  // The same numbers every time (mulberry32)
  let seed = 7;
  const random = () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = (count: number) => Math.floor(random() * count);
  const between = (from: number, to: number) => from + random() * (to - from);

  const store = new EntityStore();
  const camera = { x: 0, y: 0 };
  const kept = createInstance(store, camera);
  let added = 0;
  const add = () => store.add(`e${added++}`, (["cube", "sphere", "pivot"] as const)[pick(3)], "", [], undefined, {
    translation: [between(-40, 40), between(-40, 40), between(-40, 40)], scale: [between(1, 5), between(1, 5), between(1, 5)],
  }, true);
  for (let i = 0; i < 40; i++) add();

  const changes: ((slot: number) => void)[] = [
    (slot) => { store.data[slot * STRIDE + F_TX + pick(3)] = between(-40, 40); },
    (slot) => { store.data[slot * STRIDE + F_SX + pick(3)] = between(0, 5); },
    (slot) => {
      const angle = between(0, 3);
      store.data.set([0, Math.sin(angle), 0, Math.cos(angle)], slot * STRIDE + F_QX);
    },
    (slot) => { store.data[slot * STRIDE + F_WZ] = pick(2); },
    (slot) => { store.data[slot * STRIDE + F_FLAGS] ^= FLAG_VISIBLE; },
    (slot) => { store.meta[slot]!.billboard = !store.meta[slot]!.billboard; },
    (slot) => { store.meta[slot]!.vertices = pick(2) ? [0, 0, 1, 0, 1, 1] : undefined; },
    (slot) => { store.meta[slot]!.castShadow = pick(2) ? "only" : undefined; },
    (slot) => { store.meta[slot]!.meshId = pick(2) ? `m${pick(3)}` : undefined; },
    // A mesh is registered late, or again with other bounds
    () => { store.meshes.set(`m${pick(3)}`, { bounds: { min: [0, 0, 0], max: [between(1, 3), 1, 1] }, positions: new Float32Array(9) }); },
    // Entities attached to nothing, to what is attached to nothing
    (slot) => {
      const meta = store.meta[slot]!, parent = store.meta[pick(store.count)]!;
      if (meta.parent) store.setParent(meta.id, undefined);
      else if (meta !== parent && !parent.parent && meta.children.length === 0) store.setParent(meta.id, parent.id);
    },
    (slot) => { store.remove(store.meta[slot]!.id); },
    (slot) => { store.poolRelease(store.meta[slot]!.id); },
    () => { add(); add(); add(); },
    () => { store.interpolationAlpha = random(); },
    () => { store.prevPositions.set(store.data.subarray(F_TX, F_TX + 3)); },
    () => { kept.camera.x = camera.x = between(-20, 20); },
    () => { kept.camera.y = camera.y = between(-20, 20); },
  ];

  for (let frame = 0; frame < 3000; frame++) {
    for (let i = pick(4); i > 0; i--) {
      const slot = pick(store.count);
      if (store.idToSlot.has(store.meta[slot]!.id)) changes[pick(changes.length)](slot);
    }
    for (let slot = 0; slot < store.count; slot++) store.invalidateWorldTransform(slot);
    store.computeRenderPositions();
    placeModels(kept);
    const fresh = createInstance(store, camera);
    placeModels(fresh);
    for (let slot = 0; slot < store.count; slot++) {
      const where = `slot ${slot} in frame ${frame}`;
      assert.equal(kept.distances[slot], fresh.distances[slot], where);
      assert.equal(kept.spheres[slot * 4 + 3], fresh.spheres[slot * 4 + 3], where);
      // Nothing reads where one is that isn't drawn
      if (fresh.spheres[slot * 4 + 3] === -Infinity) continue;
      assert.deepEqual(kept.spheres.slice(slot * 4, slot * 4 + 4), fresh.spheres.slice(slot * 4, slot * 4 + 4), where);
      assert.deepEqual(kept.models.slice(slot * 16, slot * 16 + 16), fresh.models.slice(slot * 16, slot * 16 + 16), where);
    }
  }
});

test("in ortho a billboard faces the way the camera is turned, wherever it is", () => {
  const store = new EntityStore();
  const inst = createInstance(store, { x: 0, y: 60 });
  const slots = [[0, 0, 0], [30, 0, 0]].map(([x, y, z], i) => {
    const slot = store.add(`b${i}`, "cube", "", [], undefined, { translation: [x, y, z], scale: [1, 1, 1] });
    store.meta[slot]!.billboard = true;
    return slot;
  });
  store.computeRenderPositions();
  const facings = () => slots.map(slot => [8, 9, 10].map(i => Math.round(inst.models[slot * 16 + i] * 1000) / 1000));

  placeModels(inst);
  const [middle, side] = facings();
  assert.deepEqual(middle, [0, 0.707, 0.707]);
  assert.notDeepEqual(side, middle);

  inst.camera.ortho = true;
  placeModels(inst);
  assert.deepEqual(facings(), [middle, middle]);
});

test("an entity that hasn't moved isn't placed again", () => {
  const store = new EntityStore();
  const inst = createInstance(store, { x: 0, y: 0 });
  const still = store.add("still", "cube", "", [], undefined, { translation: [1.1, 2.3, 3.7], scale: [1, 1, 1] });
  const moving = store.add("moving", "cube", "", [], undefined, { translation: [1, 2, 3], scale: [1, 1, 1] });
  store.computeRenderPositions();
  placeModels(inst);

  // A mark that placing an entity writes over
  inst.models[still * 16 + 12] = inst.models[moving * 16 + 12] = 99;
  store.interpolationAlpha = 0.3;
  store.data[moving * STRIDE + F_TX] = 5;
  store.computeRenderPositions();
  placeModels(inst);
  assert.equal(inst.models[still * 16 + 12], 99);
  assert.notEqual(inst.models[moving * 16 + 12], 99);
});

test("only the front of triangles is drawn, unless the entity or its mesh is double-sided or it is flat", () => {
  const store = new EntityStore(), inst = createInstance(store, { x: 0, y: 0 });
  Object.assign(inst, { gl: { FRONT: 1, BACK: 2 } });
  const add = (id: string, scale: number[], more: object = {}, rotation?: number[]) => {
    Object.assign(store.meta[store.add(id, "quad", "", [], undefined, { translation: [0, 0, 0], scale, rotation })]!, more);
  };
  add("box", [1, 2, 3]);
  add("turned", [1, 2, 3], {}, [20, 130, -70]);
  add("mirrored", [-1, 2, 3]);
  add("twice", [-1, -2, 3], {}, [20, 130, -70]);
  add("flat", [1, 1, 0]);
  add("own", [1, 1, 1], { vertices: [0, 0, 1, 0, 0, 1] });
  add("both", [1, 1, 1], { doubleSided: true });
  add("one", [1, 1, 1], { doubleSided: false });
  placeModels(inst);
  const find = (id: string, mesh?: object) => findUnseen(inst, store.slot(id), store.meta[store.slot(id)]!, mesh as GpuMesh | undefined);
  assert.deepEqual(["box", "turned", "mirrored", "twice", "flat", "own", "both"].map(id => find(id)), [2, 2, 1, 2, 0, 0, 0]);
  // A mesh is as its material says, and an entity goes before it
  assert.deepEqual([find("flat", {}), find("box", { doubleSided: true }), find("one", { doubleSided: true }), find("both", {})], [2, 0, 2, 0]);
});
