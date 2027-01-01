import { test } from "node:test";
import assert from "node:assert/strict";
import { EntityStore, STRIDE, F_TX } from "@jexs/physics";
import { createCamera, lookThrough } from "../src/gl/cameras.js";
import type { GlCamera, GlInstance } from "../src/gl/types.js";
import { createScene } from "./scene.js";

/** As much of an instance as looking through a camera reads, with a canvas of 800 by 600. */
function createInstance(store: EntityStore, mode3d: boolean): GlInstance {
  return { store, mode3d, fit: "contain", pageWidth: 800, pageHeight: 600, cameras: new Map() } as unknown as GlInstance;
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
  store.snapshotPlaces();
  store.rows[slot * STRIDE + F_TX] += 10;
  store.touchMoved();
  store.interpolationAlpha = 0.5;

  const flat = named(false, { follow: "player" });
  lookThrough(createInstance(store, false), flat, target(200, 100));
  assert.deepEqual([flat.x, flat.y], [105 + 10 - 100, 50 + 10 - 50]);

  // However often it is looked through, it stays as far from what it follows as it was
  const solid = named(true, { follow: "player", x: 0, y: 0, z: 10 }), inst = createInstance(store, true);
  for (let i = 0; i < 3; i++) lookThrough(inst, solid, target(200, 100));
  assert.deepEqual([solid.x, solid.y, solid.z, ...solid.lookAt], [115, 60, 10, 115, 60, 0]);
});

test("followMode looks from the entity's eyes or from behind it, by yaw, pitch and which way is up", () => {
  const store = new EntityStore();
  store.add("player", "sphere", "", [], undefined, { translation: [9, 19, 29], scale: [2, 2, 2] });
  const look = (more: Partial<GlCamera>) => {
    const camera = named(true, { follow: "player", ...more });
    lookThrough(createInstance(store, true), camera, target(200, 100));
    const eye = [camera.x, camera.y, camera.z], round = (v: number) => Math.round(v * 100) / 100 + 0;
    const way = camera.lookAt.map((v, k) => v - eye[k]), length = Math.hypot(...way);
    return { from: eye.map((v, k) => round(v - [10, 20, 30][k])), way: way.map(v => round(v / length)) };
  };
  const zUp: Partial<GlCamera> = { up: [0, 0, 2] };

  assert.deepEqual(look({ followMode: "fps", followHeight: 1.5 }), { from: [0, 1.5, 0], way: [0, 0, -1] });
  assert.deepEqual(look({ followMode: "fps", yaw: 90 }).way, [1, 0, 0]);
  assert.deepEqual(look({ followMode: "fps", pitch: 30 }).way, [0, -0.5, -0.87]);
  assert.deepEqual(look({ followMode: "fps", followHeight: 1.5, ...zUp }), { from: [0, 0, 1.5], way: [0, 1, 0] });
  assert.deepEqual(look({ followMode: "fps", yaw: 90, ...zUp }).way, [1, 0, 0]);

  assert.deepEqual(look({ followMode: "tps" }), { from: [0, 4, 6.93], way: [0, -0.5, -0.87] });
  assert.deepEqual(look({ followMode: "tps", followDistance: 10, pitch: 0, yaw: 90, followHeight: 1 }), { from: [-10, 1, 0], way: [1, 0, 0] });
  assert.deepEqual(look({ followMode: "tps", ...zUp }), { from: [0, -6.93, 4], way: [0, 0.87, -0.5] });
  assert.deepEqual(look({ followMode: "tps", pitch: 90 }).from, [0, 8, 0.14], "short of straight down");
});

test("a camera is drawn only while something in view shows its picture", async t => {
  const { run, frame, calls } = await createScene(t, { perspective: true });
  await run({ $glCamera: true, x: 0, y: 0, z: 5, lookAt: [0, 0, 0] });
  await run({ $glCamera: "gate", x: 0, y: 0, z: 5, width: 16, height: 8 });
  for (const [i, texture] of ["gate", "wood"].entries()) await run({ $entityAdd: texture, type: "quad", translation: [i * 2, 0, 0], scale: [1, 1, 0], texture });
  /** Whether the picture of the camera is drawn in the next frame, after a change of what shows it. */
  const isDrawn = async (change: object) => {
    await run({ $entityUpdate: "gate", ...change });
    assert.equal(frame(), true);
    return calls.includes("blitFramebuffer");
  };
  assert.equal(await isDrawn({}), true);
  assert.equal(await isDrawn({ translation: [0, 50, 0] }), false);
  assert.equal(await isDrawn({ translation: [0, 0, 0] }), true);
  assert.equal(await isDrawn({ visible: false }), false);
});
