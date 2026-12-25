import { test } from "node:test";
import assert from "node:assert/strict";
import { EntityStore, STRIDE, F_CR, F_FLAGS } from "@jexs/physics";
import { collectLights, createLights, LIGHT_STRIDE } from "../src/gl/lightCells.js";
import { CELL_COUNT } from "../src/gl/shaders.js";
import type { GlInstance } from "../src/gl/types.js";

type Vec = [number, number, number];

/** As much of an instance as collecting its lights reads. */
function createInstance(store: EntityStore, eye: Vec = [0, 0, 0], lookAt: Vec = [0, 0, -1], ortho = false): GlInstance {
  return {
    store, ortho, vpWidth: 1600, vpHeight: 900,
    camera: { x: eye[0], y: eye[1], z: eye[2], shakeX: 0, shakeY: 0, fov: ortho ? 30 : 60, near: 0.1, far: 500, lookAt, up: [0, 1, 0] },
    lightsDirty: true, lightSlots: [], lights: createLights(),
  } as unknown as GlInstance;
}

function addLight(store: EntityStore, id: string, translation: Vec, radius = 5, more: { color?: number; coneAngle?: number; dir?: Vec } = {}): void {
  store.add(id, "light", "", [], undefined, { translation, scale: [0, 0, 0] }, true);
  const slot = store.slot(id), [dirX, dirY, dirZ] = more.dir ?? [0, 0, -1];
  Object.assign(store.meta[slot]!, { radius, coneAngle: more.coneAngle, dirX, dirY, dirZ });
  if (more.color !== undefined) store.data.fill(more.color, slot * STRIDE + F_CR, slot * STRIDE + F_CR + 3);
}

function collect(inst: GlInstance): GlInstance["lights"] {
  inst.store.computeRenderPositions(-1);
  collectLights(inst);
  return inst.lights;
}

/** The lights listed for the cell of a point in view, found as the shader does: `across` and `up` go from 0 to 1. */
function readCell({ cells, slices: [scale, offset, ortho] }: GlInstance["lights"], across: number, up: number, depth: number): number[] {
  const slice = Math.fround(Math.fround(ortho > 0.5 ? depth : Math.log(depth)) * Math.fround(scale)) + Math.fround(offset);
  if (!(slice >= 0 && slice < 24)) return [];
  const head = cells[(Math.floor(slice) * 9 + Math.floor(up * 9)) * 16 + Math.floor(across * 16)], first = head >>> 9;
  return Array.from({ length: head & 511 }, (_, i) => (cells[CELL_COUNT + ((first + i) >> 2)] >>> ((first + i) % 4 * 8)) & 255);
}

/** The same numbers every time (mulberry32). */
function createRandom(seed: number): (from: number, to: number) => number {
  return (from, to) => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return from + ((t ^ (t >>> 14)) >>> 0) / 4294967296 * (to - from);
  };
}

test("a light's cone is given in degrees, and one without a cone shines every way", () => {
  const store = new EntityStore();
  addLight(store, "lamp", [0, 0, -5], 5, { coneAngle: 30, dir: [0, 0, -2] });
  addLight(store, "bulb", [0, 0, -5]);
  const { data, count } = collect(createInstance(store));
  assert.equal(count, 2);
  assert.ok(Math.abs(data[7] - Math.sqrt(3) / 2) < 1e-6);
  assert.deepEqual([...data.subarray(8, 11)], [0, 0, -1]);
  assert.equal(data[LIGHT_STRIDE + 7], -2);
});

test("every light that reaches a point in view is listed for the cell the point is in", () => {
  const random = createRandom(7), point = (size: number): Vec => [random(-size, size), random(-size, size), random(-size, size)];
  let reached = 0, listed = 0;
  for (let i = 0; i < 200; i++) {
    const store = new EntityStore(), ortho = i % 4 === 0, eye = point(40), lookAt = point(40);
    const inst = createInstance(store, eye, lookAt, ortho);
    for (let j = 0; j < 40; j++) {
      addLight(store, `light${j}`, point(60), random(1, j % 10 === 0 ? 200 : 15), { coneAngle: j % 3 === 0 ? random(1, 200) : 0, dir: point(1) });
    }
    const lights = collect(inst);
    const ahead = lookAt.map((v, k) => v - eye[k]), length = Math.hypot(...ahead);
    const [fx, fy, fz] = ahead.map(v => v / length), flat = Math.hypot(fx, fz);
    const right = [-fz / flat, 0, fx / flat], top = [-fx * fy / flat, flat, -fz * fy / flat];

    for (let j = 0; j < 200; j++) {
      const depth = random(0.1, j % 2 ? 150 : 20), half = ortho ? 15 : depth * Math.tan(Math.PI / 6);
      const across = random(0, 1), up = random(0, 1);
      const seen = eye.map((v, k) => v + [fx, fy, fz][k] * depth + right[k] * (across * 2 - 1) * half * 16 / 9 + top[k] * (up * 2 - 1) * half);
      const cell = readCell(lights, across, up, depth);
      assert.equal(new Set(cell).size, cell.length);
      listed += cell.length;
      for (let light = 0; light < lights.count; light++) {
        const [x, y, z, radius, , , , cosine, dx, dy, dz] = lights.data.subarray(light * LIGHT_STRIDE);
        const to = [seen[0] - x, seen[1] - y, seen[2] - z], away = Math.hypot(...to);
        // Too little of a light is left at its very edge to be seen
        if (away > radius * 0.999 || (to[0] * dx + to[1] * dy + to[2] * dz) / away < cosine) continue;
        reached++;
        assert.ok(cell.includes(light), `view ${i}: light ${light} is missing at ${seen}`);
      }
    }
  }
  assert.ok(reached > 10000);
  // Not many more are listed than what reaches a pixel
  assert.ok(listed < reached * 3, `${listed} listed for ${reached}`);
});

test("many small lights along a road are all on, with few for any one pixel", () => {
  const store = new EntityStore();
  for (let i = 0; i < 200; i++) addLight(store, `lamp${i}`, [i % 2 ? 4 : -4, 0, -2 - i], 4);
  const lights = collect(createInstance(store, [0, 5, 6], [0, 0, -20]));
  assert.equal(lights.count, 200);
  const on = new Set<number>();
  let most = 0;
  for (let depth = 1; depth < 220; depth += 0.5) {
    for (let cell = 0; cell < 144; cell++) {
      const listed = readCell(lights, (cell % 16 + 0.5) / 16, (Math.floor(cell / 16) + 0.5) / 9, depth);
      for (const light of listed) on.add(light);
      if (depth < 20) most = Math.max(most, listed.length);
    }
  }
  assert.equal(on.size, 200);
  assert.ok(most <= 16, `${most} in one cell`);
});

test("a light that is black, hidden or reaches nothing in view is left out", () => {
  const store = new EntityStore();
  addLight(store, "behind", [0, 0, 6]);
  // It would reach the view if it didn't point away from it
  addLight(store, "away", [0, 0, 6], 20, { coneAngle: 20, dir: [0, 0, 1] });
  addLight(store, "black", [0, 0, -5], 5, { color: 0 });
  addLight(store, "hidden", [0, 0, -5]);
  store.data[store.slot("hidden") * STRIDE + F_FLAGS] = 0;
  const inst = createInstance(store);
  assert.equal(collect(inst).count, 0);
  assert.deepEqual(readCell(inst.lights, 0.5, 0.5, 5), []);

  // Behind the camera, and reaching past it
  addLight(store, "near", [0, 0, 4]);
  inst.lightsDirty = true;
  assert.equal(collect(inst).count, 1);
  assert.deepEqual(readCell(inst.lights, 0.5, 0.5, 0.5), [0]);
  assert.deepEqual(readCell(inst.lights, 0.5, 0.5, 5), []);
});

test("past 256 lights, those that light the most of the view are on", () => {
  for (const ortho of [false, true]) {
    const store = new EntityStore();
    // From the farthest to the nearest, then one that is far and reaches farther than any
    for (let i = 300; i > 0; i--) addLight(store, `lamp${i}`, [0, 0, -i], ortho ? 10 - i / 100 : 5);
    addLight(store, "sun", [0, 0, -400], 600);
    const lights = collect(createInstance(store, undefined, undefined, ortho));
    assert.equal(lights.count, 256);
    const places = Array.from({ length: 256 }, (_, i) => -lights.data[i * LIGHT_STRIDE + 2]).sort((a, b) => a - b);
    assert.deepEqual(places, [...Array.from({ length: 255 }, (_, i) => i + 1), 400]);
    // All of them reaching everywhere fits too
    for (let i = 0; i < 301; i++) store.meta[i]!.radius = 5000;
    const inst = createInstance(store, undefined, undefined, ortho);
    assert.equal(readCell(collect(inst), 0.9, 0.1, 300).length, 256);
  }
});
