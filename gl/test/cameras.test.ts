import { test } from "node:test";
import assert from "node:assert/strict";
import { EntityStore, STRIDE, F_FLAGS, F_TX, F_TY, FLAG_VISIBLE } from "@jexs/physics";
import { createCamera, findShown, lookThrough } from "../src/gl/cameras.js";
import type { GlCamera, GlInstance } from "../src/gl/types.js";

/** As much of an instance as looking through a camera reads, with a canvas of 800 by 600. */
function createInstance(store: EntityStore, mode3d: boolean, more: Partial<GlInstance> = {}): GlInstance {
  return {
    store, mode3d, fit: "contain", canvas: { width: 800, height: 600 }, cameras: new Map(),
    models: new Float32Array(0), spheres: new Float32Array(0), distances: new Float32Array(0),
    placed: new Float64Array(0), placedBounds: [], ...more,
  } as unknown as GlInstance;
}

const target = (width: number, height: number) => ({ fbo: null, width, height, transparent: false, effects: true });

const named = (mode3d: boolean, more: Partial<GlCamera>): GlCamera => ({ ...createCamera(mode3d), size: [200, 100], ...more });

test("a camera's view fits what it is drawn to, by the size of the canvas or of its picture", () => {
  const inst = createInstance(new EntityStore(), false);
  const view = () => [inst.vpOffsetX, inst.vpOffsetY, inst.vpWidth, inst.vpHeight];

  lookThrough(inst, createCamera(false), target(800, 800));
  assert.deepEqual(view(), [0, 100, 800, 600]);
  lookThrough(inst, named(false, {}), target(400, 400));
  assert.deepEqual(view(), [0, 100, 400, 200]);

  // A 3D scene fills any shape
  const inst3d = createInstance(new EntityStore(), true);
  lookThrough(inst3d, createCamera(true), target(800, 800));
  assert.deepEqual([inst3d.vpWidth, inst3d.vpHeight], [800, 800]);
});

test("a camera with a name follows an entity where it is drawn, not where the physics has it", () => {
  const store = new EntityStore();
  const slot = store.add("player", "quad", "", [], undefined, { translation: [100, 50, 0], scale: [20, 20, 0] });
  store.computeRenderPositions();
  store.data[slot * STRIDE + F_TX] += 10;
  store.interpolationAlpha = 0.5;
  store.prevPositions.set([100, 50, 0], slot * 3);
  store.computeRenderPositions();
  assert.equal(store.renderPos[slot * 3], 105);

  const flat = named(false, { follow: "player" });
  lookThrough(createInstance(store, false), flat, target(200, 100));
  assert.deepEqual([flat.x, flat.y], [105 + 10 - 100, 50 + 10 - 50]);

  // However often it is looked through, it stays as far from what it follows as it was
  const solid = named(true, { follow: "player", x: 0, y: 0, z: 10 }), inst = createInstance(store, true);
  for (let i = 0; i < 3; i++) lookThrough(inst, solid, target(200, 100));
  assert.deepEqual([solid.x, solid.y, solid.z, ...solid.lookAt], [115, 60, 10, 115, 60, 0]);
});

test("a camera is drawn only while something in view shows its picture", () => {
  const store = new EntityStore();
  const [slot] = ["screen", "other"].map((id, i) => {
    const at = store.add(id, "quad", "", [], undefined, { translation: [i * 2, 0, 0], scale: [1, 1, 0] });
    store.meta[at]!.textureName = i === 0 ? "gate" : "wood";
    return at;
  });
  const inst = createInstance(store, true, { cameras: new Map([["gate", named(true, {})]]) });
  const look = () => {
    store.computeRenderPositions();
    lookThrough(inst, createCamera(true), target(800, 600));
    return findShown(inst);
  };
  assert.deepEqual(look(), ["gate"]);

  store.data[slot * STRIDE + F_TY] = 50;
  assert.deepEqual(look(), []);
  store.data[slot * STRIDE + F_TY] = 0;
  store.data[slot * STRIDE + F_FLAGS] &= ~FLAG_VISIBLE;
  assert.deepEqual(look(), []);
});
