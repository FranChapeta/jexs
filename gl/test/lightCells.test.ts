import { test } from "node:test";
import assert from "node:assert/strict";
import { EntityStore, STRIDE, F_CR, F_FLAGS, F_QW, F_QZ, F_TX, FLAG_VISIBLE, type EntityMeta } from "@jexs/physics";
import { collectLights, createLights } from "../src/gl/lightCells.js";
import { CELL_COUNT, LIGHT_STRIDE, TILES_SIZE } from "../src/gl/shaders.js";
import type { GlInstance } from "../src/gl/types.js";

type Vec = [number, number, number];

/** As much of an instance as collecting its lights reads. */
function createInstance(store: EntityStore, eye: Vec = [0, 0, 0], lookAt: Vec = [0, 0, -1], ortho = false): GlInstance {
  return {
    store, vpWidth: 1600, vpHeight: 900,
    camera: { x: eye[0], y: eye[1], z: eye[2], shakeX: 0, shakeY: 0, ortho, fov: ortho ? 30 : 60, near: 0.1, far: 500, lookAt, up: [0, 1, 0] },
    lightsDirty: true, lightSlots: [], lights: createLights(),
  } as unknown as GlInstance;
}

function addLight(store: EntityStore, id: string, translation: Vec, radius = 5, more: { color?: number; coneAngle?: number; dir?: Vec; castShadow?: boolean } = {}): void {
  store.add(id, "light", "", [], undefined, { translation, scale: [0, 0, 0] }, true);
  const slot = store.slot(id), [dirX, dirY, dirZ] = more.dir ?? [0, 0, -1];
  Object.assign(store.meta[slot]!, { radius, coneAngle: more.coneAngle, dirX, dirY, dirZ, castShadow: more.castShadow });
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

test("a directional light is on wherever it is, and shines the way it is turned", () => {
  const store = new EntityStore(), inst = createInstance(store);
  const addSun = (id: string, color: number, more: Partial<EntityMeta> = {}) => {
    addLight(store, id, [0, 0, 500], 1, { color });
    Object.assign(store.meta[store.slot(id)]!, { directional: true, ...more });
    inst.lightsDirty = true;
  };
  // Without any, shaders that read a direction still have one
  assert.equal(collect(inst).suns, 0);
  assert.deepEqual([...inst.lights.sunDirs.subarray(0, 3)], [0, -1, 0]);
  assert.equal(inst.shadow, null);

  addSun("fill", 0.9, { dirX: 3, dirY: 0, dirZ: 4 });
  addSun("sun", 0.5, { dirX: 0, dirY: -1, dirZ: 0, castShadow: true, shadow: { far: 40 } });
  const { suns, sunDirs, sunColors, count } = collect(inst);
  // The one with shadows comes first, though it isn't the brightest
  assert.deepEqual([suns, count], [2, 0]);
  assert.deepEqual([...sunDirs.subarray(0, 6)], [0, -1, 0, 0.6, 0, 0.8].map(Math.fround));
  assert.ok(sunColors[0] < sunColors[3]);
  assert.deepEqual(inst.shadow, { resolution: 1024, bias: 0.001, softness: 2, far: 40 });

  // Turned a quarter around z, down is to the right
  const at = store.slot("sun") * STRIDE;
  store.data[at + F_QZ] = store.data[at + F_QW] = Math.SQRT1_2;
  collect(inst);
  assert.ok(Math.hypot(sunDirs[0] - 1, sunDirs[1], sunDirs[2]) < 1e-6);

  // Hidden or black, it is off, and its shadows with it
  store.data[at + F_FLAGS] = 0;
  assert.deepEqual([collect(inst).suns, inst.shadow], [1, null]);
  addSun("black", 0, { castShadow: true });
  assert.deepEqual([collect(inst).suns, inst.shadow], [1, null]);

  // No more than 8, the brightest
  for (let i = 0; i < 10; i++) addSun(`star${i}`, 0.1 + i * 0.05);
  assert.equal(collect(inst).suns, 8);
  assert.ok(Array.from({ length: 7 }, (_, i) => sunColors[i * 3] >= sunColors[i * 3 + 3]).every(Boolean));
});

test("a spot light that casts shadows has a tile that shows all its cone reaches", () => {
  const random = createRandom(3);
  const aims: Vec[] = [[0, -1, 0], [0, 1, 0], [0.05, -1, 0], [1, 0, 0], [0, 0, -1], [-1, -1, 1]];
  aims.forEach((dir, i) => {
    for (const coneAngle of [2, 20, 45, 75]) {
      const store = new EntityStore();
      addLight(store, "lamp", [i, 2, -10], 20, { coneAngle, dir, castShadow: true });
      const { data, shadows } = collect(createInstance(store));
      assert.deepEqual(shadows.used, [0]);
      assert.equal(data[11], 1);
      const [left, bottom, size, pixel] = shadows.tiles;
      assert.deepEqual([left, bottom, size], [0, 0, 0.5]);

      const [x, y, z, , , , , cosine, dx, dy, dz] = data;
      for (let j = 0; j < 100; j++) {
        // Somewhere on the edge of the cone: turned from its middle to a side at right angles to it
        const any: Vec = [random(-1, 1), random(-1, 1), random(-1, 1)], along = any[0] * dx + any[1] * dy + any[2] * dz;
        const side = [any[0] - dx * along, any[1] - dy * along, any[2] - dz * along], length = Math.hypot(...side);
        const away = random(0.1, 19.9), sine = Math.sqrt(1 - cosine * cosine);
        const [px, py, pz] = [dx, dy, dz].map((v, k) => [x, y, z][k] + (v * cosine + side[k] / length * sine) * away);
        const [cx, cy, cz, cw] = [0, 1, 2, 3].map(k => shadows.views[k] * px + shadows.views[k + 4] * py + shadows.views[k + 8] * pz + shadows.views[k + 12]);
        // On the tile, with 4 of its pixels left around, and in front of its far end
        const pixels = TILES_SIZE * size, out = Math.hypot(cx / cw, cy / cw) * pixels / 2;
        assert.ok(Math.abs(out - (pixels / 2 - 4)) < 0.1, `${out} for ${coneAngle} toward ${dir}`);
        assert.ok(cw > 0 && Math.abs(cz) < cw);
      }
      assert.ok(Math.abs(pixel * (TILES_SIZE * size / 2 - 4) - Math.tan(coneAngle * Math.PI / 180)) < 1e-4);
    }
  });
});

test("a light that stays as it was keeps its tile, whichever others come, go or matter more", () => {
  const store = new EntityStore(), spots: Vec[] = [[-6, 0, -20], [0, 0, -20], [6, 0, -20], [2, 0, -24]];
  const cast = { coneAngle: 30, castShadow: true };
  spots.forEach((at, i) => addLight(store, `lamp${i}`, at, 5, cast));
  const inst = createInstance(store);
  /** The tile of each light by its id, once each is found to show its own light in its middle. */
  const place = () => {
    const { data, count, shadows } = collect(inst), tiles = new Map<string, number>();
    for (let i = 0; i < count; i++) {
      const [x, y, z, , , , , , dx, dy, dz, tile] = data.subarray(i * LIGHT_STRIDE), view = shadows.views.subarray((tile - 1) * 16);
      const [cx, cy, , cw] = [0, 1, 2, 3].map(k => view[k] * (x + dx) + view[k + 4] * (y + dy) + view[k + 8] * (z + dz) + view[k + 12]);
      assert.ok(Math.abs(cx) < 1e-4 && Math.abs(cy) < 1e-4 && Math.abs(cw - 1) < 1e-4, `tile ${tile} shows another light`);
      const slot = inst.lightSlots.find(s => store.data[s * STRIDE + F_TX] === x && store.data[s * STRIDE + F_TX + 2] === z)!;
      tiles.set(store.meta[slot]!.id, tile);
    }
    assert.equal(new Set(tiles.values()).size, count);
    return tiles;
  };

  const first = place();
  Object.assign(inst.camera, { x: -6, lookAt: [-6, 0, -1] });
  assert.deepEqual([...place()].sort(), [...first].sort(), "as the camera moves");
  store.data[store.slot("lamp0") * STRIDE + F_FLAGS] ^= FLAG_VISIBLE;
  store.data[store.slot("lamp3") * STRIDE + F_TX] = 3;
  const then = place();
  assert.deepEqual([then.get("lamp1"), then.get("lamp2")], [first.get("lamp1"), first.get("lamp2")], "as one goes and another moves");
});

test("up to 16 lights cast shadows, those that light the most of the view first", () => {
  const store = new EntityStore();
  const cast = { coneAngle: 40, castShadow: true };
  for (let i = 20; i > 0; i--) addLight(store, `lamp${i}`, [0, 0, -i * 10], 5, cast);
  addLight(store, "wide", [0, 0, -3], 5, { ...cast, coneAngle: 76 });
  addLight(store, "bulb", [0, 0, -3], 5, { castShadow: true });
  addLight(store, "plain", [0, 0, -3], 5, { coneAngle: 40 });
  const inst = createInstance(store), lights = collect(inst);
  assert.equal(lights.count, 23);
  assert.equal(lights.shadows.used.length, 16);
  const tiles = Array.from({ length: 23 }, (_, i) => [-lights.data[i * LIGHT_STRIDE + 2], lights.data[i * LIGHT_STRIDE + 11]]);
  assert.deepEqual(tiles.filter(([, tile]) => tile > 0).sort((a, b) => a[1] - b[1]), Array.from({ length: 16 }, (_, i) => [(i + 1) * 10, i + 1]));
  // Each in a place of its own
  assert.equal(new Set(Array.from({ length: 16 }, (_, i) => lights.shadows.tiles.slice(i * 4, i * 4 + 2).join())).size, 16);

  // Once none cast any, no tile is left
  for (const meta of store.meta) if (meta) meta.castShadow = false;
  assert.equal(collect(inst).shadows.used.length, 0);
  assert.ok(Array.from({ length: 23 }, (_, i) => lights.data[i * LIGHT_STRIDE + 11]).every(tile => tile === 0));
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
