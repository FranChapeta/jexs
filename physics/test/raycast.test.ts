import { test } from "node:test";
import assert from "node:assert/strict";
import { EntityStore, STRIDE, rayEntity, raycastBvh, buildBvh, computeBounds, rayTriangle, registerMesh, releaseMesh, type EntityType } from "../src/index.js";
import { makeSolid, raySolid, readSolid } from "../src/shapes.js";
import { worldToMeshLocal } from "../src/collision.js";

/** The same numbers in every run. */
function createRandom(seed: number): (low?: number, high?: number) => number {
  return (low = 0, high = 1) => low + (seed = seed * 16807 % 2147483647) / 2147483647 * (high - low);
}

type Vec = [number, number, number];

/** Triangles strewn within -2 and 2 of a mesh's origin, and off to one side of it. */
function strew(random: ReturnType<typeof createRandom>, triangles: number): Float32Array {
  const out: number[] = [];
  for (let i = 0; i < triangles; i++) {
    const at = [random(-1, 2), random(-1.5, 1.5), random(-2, 0)];
    for (let corner = 0; corner < 3; corner++) for (const k of [0, 1, 2]) out.push(at[k] + random(-0.4, 0.4));
  }
  return new Float32Array(out);
}

const nearest = (positions: Float32Array, o: Vec, d: Vec): number => {
  let best = Infinity;
  for (let i = 0; i < positions.length; i += 9) {
    const [a, b, c, e, f, g, h, k, l] = positions.subarray(i, i + 9), t = rayTriangle(...o, ...d, a, b, c, e, f, g, h, k, l);
    if (t >= 0 && t < best) best = t;
  }
  return best;
};

test("a ray through a mesh's tree meets the same triangle first as one tried against all of them", () => {
  const random = createRandom(3), positions = strew(random, 400), bvh = buildBvh(positions, null), out = { t: 0 };
  let hits = 0;
  for (let i = 0; i < 2000; i++) {
    const o: Vec = [random(-4, 4), random(-4, 4), random(-4, 4)], at = [random(-1, 1), random(-1, 1), random(-1, 1)];
    const d: Vec = [at[0] - o[0], at[1] - o[1], at[2] - o[2]];
    // Along an axis too, where a direction has zeros
    if (i % 4 === 0) d[i / 4 % 3] = 0;
    if (i % 8 === 0) d[(i / 4 + 1) % 3] = 0;
    const hit = raycastBvh(bvh, positions, null, ...o, ...d, Infinity, out);
    assert.equal(hit < 0 ? Infinity : out.t, nearest(positions, o, d));
    if (hit >= 0) hits++;
  }
  assert.ok(hits > 300, `${hits} hits`);
});

test("a ray meets an entity where it meets its shape, however that is turned, sized, attached and far away", () => {
  const random = createRandom(11), store = new EntityStore(), positions = strew(random, 60);
  store.meshes.set("strewn", { id: "strewn", positions, bounds: computeBounds(positions) });
  const types: EntityType[] = ["quad", "circle", "triangle", "sphere", "cylinder", "capsule", "cone", "ramp", "mesh"];
  for (let i = 0; i < 160; i++) {
    const type = types[i % types.length], turn = [random(-1, 1), random(-1, 1), random(-1, 1), random(-1, 1)], size = Math.hypot(...turn);
    const [qx, qy, qz, qw] = turn.map(v => v / size);
    // Some are flat, tiny, or long, and some have a side under 0
    const side = () => (i % 11 === 0 ? 0.01 : 1) * random(0.2, i % 7 === 0 ? 20 : 3) * (type !== "mesh" && random() < 0.1 ? -1 : 1);
    store.add(`e${i}`, type, "", [], undefined, {
      translation: [random(-20, 20), random(-20, 20), random(-20, 20)],
      scale: [side(), side(), i % 5 === 0 && type !== "mesh" ? 0 : side()], rotation: [qx, qy, qz, qw],
    });
    const slot = store.slot(`e${i}`), meta = store.meta[slot];
    if (meta && type === "mesh") {
      meta.meshId = "strewn";
      store.repackCollision(slot);
    }
    if (i % 6 === 5) store.setParent(`e${i}`, `e${i - 3}`);
  }

  const solid = makeSolid();
  let hits = 0;
  for (let i = 0; i < 1500; i++) {
    const from = i % 3 === 0 ? 1e6 : 30, d: Vec = [random(-1, 1), random(-1, 1), random(-1, 1)];
    const o: Vec = [random(-20, 20), random(-20, 20), random(-20, 20)];
    for (const k of [0, 1, 2]) o[k] -= d[k] * from;
    for (let slot = 0; slot < store.count; slot++) {
      const met = rayEntity(store, slot, ...o, ...d);
      let expected = -1;
      if (store.meta[slot]?.meshId) {
        const [tx, ty, tz, , qx, qy, qz, qw, sx, sy, sz] = store.rows.subarray(slot * STRIDE);
        const toMesh = (v: Vec, x: number, y: number, z: number): Vec => {
          const out = new Float64Array(3);
          worldToMeshLocal(out, ...v, x, y, z, sx, sy, sz, -qx, -qy, -qz, qw);
          return [out[0], out[1], out[2]];
        };
        const t = nearest(positions, toMesh(o, tx, ty, tz), toMesh(d, 0, 0, 0));
        if (t < Infinity) expected = t;
      } else {
        expected = raySolid(readSolid(store, slot, solid), ...o, ...d);
      }
      assert.equal(met, expected, `${store.meta[slot]?.type} ${slot}, ray ${i}`);
      if (met >= 0) hits++;
    }
  }
  assert.ok(hits > 1000, `${hits} hits`);
});

test("a mesh whose renderer is gone has nothing to be hit", () => {
  const store = new EntityStore(), entry = registerMesh(store, "m", { positions: [0, 0, 0, 1, 0, 0, 0, 1, 0] });
  releaseMesh(entry, () => null);
  const slot = store.add("e", "mesh" as EntityType, "", [], undefined, { translation: [0, 0, 0], scale: [1, 1, 1] });
  store.meta[slot]!.meshId = "m";
  store.repackCollision(slot);
  assert.equal(rayEntity(store, slot, 0.2, 0.2, 5, 0, 0, -1), -1);
});

test("a mesh that was let go of is told from others, wherever its numbers are in a file", () => {
  const store = new EntityStore(), positions = [0, 0, 0, 1, 0, 0, 0, 1, 0];
  const entry = registerMesh(store, "m", { positions, indices: [0, 1, 2] });
  releaseMesh(entry, () => null);
  const shifted = new Uint16Array(new Uint16Array([9, 0, 1, 2]).buffer, 2, 3);
  assert.equal(registerMesh(store, "m", { positions, indices: shifted }), entry);
  for (const other of [{ positions: positions.with(8, 0.5), indices: [0, 1, 2] }, { positions, indices: [0, 2, 1] }, { positions }, { positions, indices: new Uint32Array([0, 1, 2]) }]) {
    const next = registerMesh(Object.assign(new EntityStore(), { meshes: new Map([["m", entry]]) }), "m", other);
    assert.notEqual(next, entry, JSON.stringify(other));
  }
});
