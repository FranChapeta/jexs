import { test } from "node:test";
import assert from "node:assert/strict";
import { EntityStore } from "../src/index.js";
import { makeSolid, reachAlong, readSolid, touchSolids, type Solid } from "../src/shapes.js";

/** The same numbers in every run. */
function createRandom(seed: number): (low?: number, high?: number) => number {
  return (low = 0, high = 1) => low + (seed = seed * 16807 % 2147483647) / 2147483647 * (high - low);
}
type Random = ReturnType<typeof createRandom>;

/** A unit vector, of 3 numbers or of 4. */
function pickUnit(random: Random, count: number): number[] {
  const out = Array.from({ length: count }, () => random(-1, 1)), size = Math.hypot(...out);
  return out.map(v => v / size);
}

/** A box, a ball or a capsule, some turned by nothing or a right angle, some flat, some long. */
function pickSolid(random: Random, type: "quad" | "sphere" | "capsule", spread: number): Solid {
  const store = new EntityStore(), turned = random();
  const [qx, qy, qz, qw] = turned < 0.2 ? [0, 0, 0, 1] : turned < 0.4 ? [Math.SQRT1_2, 0, 0, Math.SQRT1_2] : pickUnit(random, 4);
  const w = random(0.5, 2), side = () => type === "sphere" ? w : random(0.5, random() < 0.1 ? 10 : 2);
  const long = type === "capsule" ? w * random(1, 4) : 0;
  store.add("solid", type, "", [], undefined, {
    translation: [random(-spread, spread), random(-spread, spread), random(-spread, spread)],
    scale: long ? [w, w, long] : [side(), side(), type === "quad" && random() < 0.1 ? 0 : side()], rotation: [qx, qy, qz, qw],
  });
  return readSolid(store, 0, makeSolid());
}

function pickTriangle(random: Random, spread: number): Solid {
  const face = makeSolid("face");
  for (let k = 0; k < 3; k++) face.center[k] = random(-spread, spread);
  // Around their middle, as a mesh's are
  for (let i = 0; i < 6; i++) face.corners[i] = random(-1.5, 1.5);
  for (let k = 0; k < 3; k++) face.corners[6 + k] = -face.corners[k] - face.corners[3 + k];
  return face;
}

/** How deep A and B overlap along a unit vector, or less than nothing when there is a gap along it. */
function overlapAlong(a: Solid, b: Solid, x: number, y: number, z: number): number {
  const [cx, cy, cz] = a.center.map((v, k) => v - b.center[k]);
  return cx * x + cy * y + cz * z + reachAlong(a, x, y, z) + reachAlong(b, -x, -y, -z);
}

const pairs: Record<string, (random: Random) => [Solid, Solid]> = {
  "two boxes": random => [pickSolid(random, "quad", 1), pickSolid(random, "quad", 1)],
  "a triangle and a box": random => [pickTriangle(random, 0.8), pickSolid(random, "quad", 0.8)],
  "a box and a ball": random => [pickSolid(random, "quad", 1), pickSolid(random, "sphere", 1)],
  "a capsule and a box": random => [pickSolid(random, "capsule", 1), pickSolid(random, "quad", 1)],
  "a triangle and a capsule": random => [pickTriangle(random, 0.8), pickSolid(random, "capsule", 0.8)],
  "a capsule and a ball": random => [pickSolid(random, "capsule", 1), pickSolid(random, "sphere", 1)],
  "two capsules": random => [pickSolid(random, "capsule", 1), pickSolid(random, "capsule", 1)],
  "two balls": random => [pickSolid(random, "sphere", 1), pickSolid(random, "sphere", 1)],
};

for (const [name, pick] of Object.entries(pairs)) {
  test(`${name} are parted the shortest way there is, and none that are apart touch`, () => {
    const random = createRandom(5);
    let overlapping = 0, apart = 0;
    for (let i = 0; i < 1500; i++) {
      const [a, b] = pick(random), found = touchSolids(a, b, false, 100);
      assert.ok(found);
      const { nx, ny, nz, depth } = found, at = `pair ${i}, ${depth} deep`;
      assert.ok(Math.abs(Math.hypot(nx, ny, nz) - 1) < 1e-9, at);
      assert.ok(Math.abs(overlapAlong(a, b, nx, ny, nz) - depth) < 1e-6, `${at}: it is as deep along its own way`);
      // Any other way is as long or longer: all round it, and close to it
      for (let k = 0; k < 60; k++) {
        const by = k % 2 ? 1 : 0.02, [x, y, z] = pickUnit(random, 3);
        const w = k % 2 ? [x, y, z] : [nx + x * by, ny + y * by, nz + z * by], size = Math.hypot(...w);
        assert.ok(overlapAlong(a, b, w[0] / size, w[1] / size, w[2] / size) > depth - 1e-6, `${at}: ${w}`);
      }

      // Asked only for those that are nearer, it says the same of them and nothing of the rest
      if (Math.abs(depth) < 1e-6) continue;
      if (depth > 0) overlapping++;
      else apart++;
      for (const near of [0, 0.05, 0.5]) {
        const nearer = touchSolids(a, b, false, near);
        assert.equal(nearer !== null, depth > -near, `${at}, within ${near}`);
        if (nearer) assert.ok(Math.abs(nearer.depth - depth) < 1e-6, at);
      }
    }
    assert.ok(overlapping > 200 && apart > 100, `${overlapping} overlap and ${apart} don't`);
  });
}

test("a wheel standing on wide ground is told apart from it in few rounds, whichever way it is turned", () => {
  const random = createRandom(9), wheel = makeSolid("cylinder"), ground = makeSolid("box");
  ground.half.set([2000, 0.5, 2000]);
  ground.axes.set([1, 0, 0, 0, 1, 0, 0, 0, 1]);
  wheel.half.set([0.347, 0.347, 0.044]);
  let slowest = 0;
  for (let n = 0; n < 4000; n++) {
    const yaw = random(0, Math.PI * 2), spin = random(0, Math.PI * 2), lean = random(-1e-6, 1e-6), deep = random(0, 1e-3);
    const c = Math.cos(yaw), s = Math.sin(yaw), across = [c, lean, -s], along = [s, 0, c], up = [-lean * c, 1, lean * s];
    for (let k = 0; k < 3; k++) {
      wheel.axes[k] = up[k] * Math.cos(spin) + along[k] * Math.sin(spin);
      wheel.axes[3 + k] = along[k] * Math.cos(spin) - up[k] * Math.sin(spin);
      wheel.axes[6 + k] = across[k];
    }
    wheel.center.set([random(-900, 900), 0.847 - deep, random(-900, 900)]);
    const started = performance.now(), found = touchSolids(wheel, ground, false);
    slowest = Math.max(slowest, performance.now() - started);
    assert.ok(found && Math.abs(found.depth - deep) < 1e-5 && found.ny < -0.999, `${n}: ${JSON.stringify(found)} for ${deep}`);
  }
  assert.ok(slowest < 200, `one took ${slowest} ms`);
});
