import { test } from "node:test";
import assert from "node:assert/strict";
import { EntityStore, STRIDE, registerMesh, type EntityType } from "../src/index.js";
import { F_QX, MOTION } from "../src/EntityStore.js";
import { detectCollision } from "../src/collision.js";

/** The same numbers in every run. */
function createRandom(seed: number): (low?: number, high?: number) => number {
  return (low = 0, high = 1) => low + (seed = seed * 16807 % 2147483647) / 2147483647 * (high - low);
}

const TYPES: EntityType[] = ["quad", "sphere", "capsule"];

/** A mesh by this name, that collides by its triangles. */
function addMesh(store: EntityStore, name: string, numerics: Parameters<EntityStore["add"]>[5]): void {
  const slot = store.add(name, "mesh", "", [], undefined, numerics);
  store.meta[slot]!.meshId = name;
  store.repackCollision(slot);
}

test("what is remembered of the room beside a mesh doesn't change how a body touches it", () => {
  const random = createRandom(11), positions: number[] = [];
  // Walls and floors with much between them
  for (let i = 0; i < 150; i++) {
    const at = [random(-10, 10), random(-10, 10), random(-10, 10)];
    for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) positions.push(at[k] + random(-2, 2));
  }
  const create = (): EntityStore => {
    const store = new EntityStore();
    registerMesh(store, "walls", { positions });
    addMesh(store, "walls", { translation: [1, 2, 3], scale: [1.5, 1, 1] });
    TYPES.forEach((type, i) => store.add(`body${i}`, type, "", [], undefined, { translation: [0, 0, 0], scale: [1, 1, i === 2 ? 2 : 1] }));
    return store;
  };
  const kept = create(), way = [1, 0, 0];
  assert.ok(kept.findTriangles(0), "it collides by its triangles");
  let touching = 0, free = 0;
  for (let step = 0; step < 6000; step++) {
    if (step % 50 === 0) for (let k = 0; k < 3; k++) way[k] = random(-0.15, 0.15);
    // The mesh itself moves and turns as well at times
    if (step % 700 === 0) {
      const turn = [random(-1, 1), random(-1, 1), random(-1, 1), random(-1, 1)], size = Math.hypot(...turn);
      kept.rows.set(turn.map(v => v / size), F_QX);
    }
    if (step % 1500 > 1200) kept.rows[0] += 0.01;
    const fresh = create();
    for (let slot = 1; slot <= TYPES.length; slot++) {
      const s = slot * STRIDE;
      for (let k = 0; k < 3; k++) {
        const to = kept.rows[s + k] + way[k] * slot;
        kept.rows[s + k] = Math.abs(to) > 12 ? -Math.sign(to) * 12 : to;
        kept.motion[slot * MOTION + k] = way[k] * slot * 60;
      }
    }
    fresh.rows.set(kept.rows.subarray(0, 4 * STRIDE));
    fresh.motion.set(kept.motion.subarray(0, 4 * MOTION));
    for (let slot = 1; slot <= TYPES.length; slot++) {
      const found = detectCollision(kept, 0, slot, 1 / 60), want = detectCollision(fresh, 0, slot, 1 / 60);
      assert.deepEqual(found, want, `${TYPES[slot - 1]} in step ${step}`);
      if (found) touching++; else free++;
    }
  }
  assert.ok(touching > 500 && free > 5000, `${touching} touch and ${free} don't`);
});

test("a body beside a mesh isn't let into what the mesh becomes", () => {
  const store = new EntityStore(), wall = (x: number) => ({ positions: [x, -5, -5, x, 5, -5, x, 0, 5] });
  registerMesh(store, "wall", wall(50));
  addMesh(store, "wall", { translation: [0, 0, 0], scale: [1, 1, 1] });
  store.add("ball", "sphere", "", [], undefined, { translation: [0, 0, 0], scale: [2, 2, 2] });
  for (let i = 0; i < 3; i++) assert.equal(detectCollision(store, 0, 1, 1 / 60), null);
  registerMesh(store, "wall", wall(0.5));
  assert.ok(detectCollision(store, 0, 1, 1 / 60));
});
