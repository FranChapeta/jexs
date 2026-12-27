import { test } from "node:test";
import assert from "node:assert/strict";
import { EntityStore } from "@jexs/physics";
import { findCutoff, findUnseen, readModel, sortByDistance } from "../src/gl/entity3d.js";
import { createCamera } from "../src/gl/cameras.js";
import { setCameraMatrices } from "../src/gl/camera.js";
import { RowTable } from "../src/gl/rowTable.js";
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

test("in ortho a billboard faces the way the camera is turned, wherever it is", () => {
  const store = new EntityStore(), gl = new Proxy({}, { get: () => () => ({}) }) as WebGL2RenderingContext;
  const camera = { ...createCamera(true), x: 0, y: 60, z: 60, lookAt: [0, 0, 0] };
  const inst = { store, camera, gl, vpWidth: 800, vpHeight: 600, rowTable: new RowTable(gl) } as unknown as GlInstance;
  const slots = [0, 30].map((x, i) => {
    const slot = store.add(`b${i}`, "cube", "", [], undefined, { translation: [x, 0, 0], scale: [1, 1, 1] });
    store.meta[slot]!.billboard = true;
    store.touchLook(slot);
    return slot;
  });
  const model = new Float32Array(16);
  const facings = (ortho: boolean) => {
    inst.camera.ortho = ortho;
    setCameraMatrices(inst);
    inst.rowTable.face(inst);
    return slots.map(slot => {
      readModel(inst, slot, model, 0);
      return [8, 9, 10].map(i => Math.round(model[i] * 1000) / 1000);
    });
  };

  const [middle, side] = facings(false);
  assert.deepEqual(middle, [0, 0.707, 0.707]);
  assert.notDeepEqual(side, middle);
  assert.deepEqual(facings(true), [middle, middle]);
});

test("only the front of triangles is drawn, unless the entity or its mesh is double-sided or it is flat", () => {
  const store = new EntityStore(), inst = { store, gl: { FRONT: 1, BACK: 2 } } as unknown as GlInstance;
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
  const find = (id: string, mesh?: object) => findUnseen(inst, store.slot(id), store.meta[store.slot(id)]!, mesh as GpuMesh | undefined);
  assert.deepEqual(["box", "turned", "mirrored", "twice", "flat", "own", "both"].map(id => find(id)), [2, 2, 1, 2, 0, 0, 0]);
  // A mesh is as its material says, and an entity goes before it
  assert.deepEqual([find("flat", {}), find("box", { doubleSided: true }), find("one", { doubleSided: true }), find("both", {})], [2, 0, 2, 0]);
});

test("slots are put in the order of their distance, those as far as each other staying as they are", () => {
  const far = [3, -1, 0, 1e-30, 3, -0.5, 1e9, 3, -1e9, 0.1], distances = new Float32Array(far), slots = far.map((_, slot) => slot).reverse();
  const sort = (farthest: boolean) => {
    const sorted = new Uint32Array([...slots, 99]);
    sortByDistance(sorted, slots.length, distances, farthest);
    return [...sorted];
  };
  assert.deepEqual(sort(false), [...[...slots].sort((a, b) => distances[a] - distances[b]), 99]);
  assert.deepEqual(sort(true), [...[...slots].sort((a, b) => distances[b] - distances[a]), 99]);
});
