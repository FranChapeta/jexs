import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createResolver, coreNodes, type Context } from "@jexs/core";
import { EntityNode, MeshNode, PhysicsNode } from "../src/index.js";
import { EntityStore, STRIDE, F_FLAGS, FLAG_PHYSICS, FLAG_TRIGGER, type EntityType } from "../src/EntityStore.js";
import { overlapBodies, raycastBodies } from "../src/bodyTree.js";
import { rayBody, type BodyHit } from "../src/Raycast.js";
import { makeSolid, readSolid, touchSolids } from "../src/shapes.js";

let seed = 3;
const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const between = (low: number, high: number) => low + random() * (high - low);
const KINDS: EntityType[] = ["quad", "sphere", "cylinder", "cone", "ramp", "capsule"];

function put(store: EntityStore, id: string, more: object = {}): void {
  const q = [between(-1, 1), between(-1, 1), between(-1, 1), between(-1, 1)], size = Math.hypot(...q);
  store.add(id, KINDS[Math.floor(random() * KINDS.length)], random() < 0.3 ? "b" : "a", [], undefined, {
    translation: [between(-40, 40), between(-10, 10), between(-40, 40)], scale: [between(0.2, 4), between(0.2, 4), between(0.2, 4)],
    rotation: q.map(v => v / size) as [number, number, number, number], physics: true, fixed: true, ...more,
  });
}

/** What going through all bodies finds. */
function rayAll(store: EntityStore, ray: number[], groups: Set<string> | null, far: number): [string, number][] {
  const out: BodyHit = { t: 0, nx: 0, ny: 0, nz: 0 }, [ox, oy, oz, dx, dy, dz] = ray, found: [string, number][] = [];
  for (let slot = 0; slot < store.count; slot++) {
    const meta = store.meta[slot]!, flags = store.rows[slot * STRIDE + F_FLAGS];
    if (!(flags & FLAG_PHYSICS) || (groups ? !groups.has(meta.group) : flags & FLAG_TRIGGER)) continue;
    if (rayBody(store, slot, ox, oy, oz, dx, dy, dz, far, out)) found.push([meta.id, out.t]);
  }
  return found.sort((a, b) => a[1] - b[1]);
}

test("the tree finds what going through all bodies does, while they come, go and move", () => {
  const store = new EntityStore();
  let next = 0, hits = 0, overlaps = 0;
  for (let i = 0; i < 400; i++) put(store, `e${next++}`);
  for (let round = 0; round < 80; round++) {
    for (let i = 0; i < 25; i++) {
      const slot = Math.floor(random() * store.count), id = store.meta[slot]!.id, what = random();
      if (what < 0.2) store.remove(id);
      else if (what < 0.4) put(store, `e${next++}`, { trigger: random() < 0.3 });
      else if (what < 0.5) { store.rows[slot * STRIDE + F_FLAGS] ^= FLAG_PHYSICS; store.repackCollision(slot); }
      else if (what < 0.6) { store.meta[slot]!.group = random() < 0.5 ? "a" : random() < 0.5 ? "b" : "c"; store.repackCollision(slot); store.touch(slot); }
      else { store.rows[slot * STRIDE] += between(-30, 30); store.place(slot); }
    }
    // A crowd of new ones makes the tree anew
    if (round % 20 === 19) for (let i = 0; i < 200; i++) put(store, `e${next++}`);
    // In some rounds only one group is asked for, and what moves in the others waits
    const only = [null, "a", "b", null, "c"][round % 5];
    for (let i = 0; i < 25; i++) {
      const ray = [between(-60, 60), between(-10, 10), between(-60, 60), between(-1, 1), between(-0.2, 0.2), between(-1, 1)];
      const groups = only ? new Set([only]) : i % 3 === 0 ? new Set(["b"]) : null, far = i % 2 ? Infinity : 30, want = rayAll(store, ray, groups, far);
      const cast = (limit?: number) => raycastBodies(store, ray[0], ray[1], ray[2], ray[3], ray[4], ray[5], groups, far, limit).map(({ id, distance }) => [id, distance]);
      assert.deepEqual(cast(), want);
      assert.deepEqual(cast(1), want.slice(0, 1));
      assert.deepEqual(cast(3), want.slice(0, 3));
      hits += want.length;

      const solid = makeSolid(i % 2 ? "sphere" : "box"), other = makeSolid();
      solid.center.set([between(-40, 40), between(-10, 10), between(-40, 40)]);
      solid.half.fill(between(0.1, 6));
      const there = store.meta.slice(0, store.count).flatMap((meta, slot) => {
        const flags = store.rows[slot * STRIDE + F_FLAGS];
        if (!meta || !(flags & FLAG_PHYSICS) || (only ? meta.group !== only : flags & FLAG_TRIGGER)) return [];
        return (touchSolids(solid, readSolid(store, slot, other), false)?.depth ?? 0) > 0 ? [meta.id] : [];
      });
      assert.deepEqual(overlapBodies(store, [solid], only ? new Set([only]) : null).map(({ id }) => id).sort(), there.sort());
      overlaps += there.length;
    }
  }
  assert.ok(hits > 200 && overlaps > 1000, `${hits} hits, ${overlaps} overlaps`);
});

async function createWorld(t: TestContext) {
  const r = createResolver([...coreNodes(), new EntityNode(), new MeshNode(), new PhysicsNode()]), context: Context = {};
  t.after(() => r.destroy());
  const run = (step: object) => r(step, context);
  await run({ $entityInit: true });
  return { run, add: (id: string, more: object) => run({ $entityAdd: id, type: "quad", physics: true, fixed: true, ...more }) };
}
type Hit = { id: string; distance: number; part?: string; normal?: number[]; point: number[]; depth: number };

test("a ray for bodies hits hidden ones, and triggers only by their group", async t => {
  const { run, add } = await createWorld(t);
  await add("trap", { translation: [2, -1, -1], scale: [1, 2, 2], group: "traps", trigger: true });
  await add("wall", { translation: [5, -1, -1], scale: [1, 2, 2], group: "walls", visible: false });
  await run({ $entityAdd: "picture", type: "quad", translation: [1, -1, -1], scale: [0.5, 2, 2] });
  const ids = async (more: object) => (await run({ $physicsRaycast: true, from: [0, 0, 0], dir: [1, 0, 0], ...more }) as Hit[]).map(({ id }) => id);
  assert.deepEqual(await ids({}), ["picture", "trap"]);
  assert.deepEqual(await ids({ limit: 1 }), ["picture"]);
  assert.deepEqual(await ids({ far: 1.5 }), ["picture"]);
  assert.deepEqual(await ids({ bodies: true }), ["wall"]);
  assert.deepEqual(await ids({ bodies: true, far: 4 }), []);
  assert.deepEqual(await ids({ bodies: true, mask: ["traps", "walls"] }), ["trap", "wall"]);
  const [hit] = await run({ $physicsRaycast: true, from: [0, 0, 0], dir: [2, 0, 0], bodies: true }) as Hit[];
  assert.deepEqual([hit.distance, hit.point, hit.normal!.map(n => n + 0)], [2.5, [5, 0, 0], [-1, 0, 0]]);
});

test("a flat world has rays and places without a depth", async t => {
  const { run, add } = await createWorld(t);
  await add("box", { translation: [100, 100, 3], scale: [40, 40], z: 3 });
  const hits = await run({ $physicsRaycast: true, from: [0, 120], dir: [1, 0], bodies: true }) as Hit[];
  assert.deepEqual(hits.map(({ id, distance }) => [id, distance]), [["box", 100]]);
  assert.ok(hits[0].point.every(Number.isFinite), String(hits[0].point));
  const ids = async (more: object) => (await run({ $physicsOverlap: true, ...more }) as Hit[]).map(({ id }) => id);
  assert.deepEqual(await ids({ at: [120, 120] }), ["box"]);
  assert.deepEqual(await ids({ at: [150, 120], radius: 5 }), []);
  assert.deepEqual(await ids({ at: [150, 120], radius: 15 }), ["box"]);
  assert.deepEqual(await ids({ at: [150, 120], size: [30, 1] }), ["box"]);
});

test("what is at a place, or in an entity's body, is given with how deep it is", async t => {
  const { run, add } = await createWorld(t);
  await add("a", { translation: [0, 0, 0], scale: [2, 2, 2] });
  await add("b", { translation: [1.5, 0, 0], scale: [2, 2, 2] });
  await add("lid", { translation: [0, 1.9, 0], scale: [2, 1, 2], group: "lids" });
  await add("far", { translation: [9, 0, 0], scale: [2, 2, 2] });
  const near = async (step: object) => (await run(step) as Hit[]).map(({ id, depth }) => [id, +depth.toFixed(3)]);
  assert.deepEqual(await near({ $physicsOverlap: "a" }), [["b", 0.5], ["lid", 0.1]]);
  assert.deepEqual(await near({ $physicsOverlap: "a", mask: ["lids"] }), [["lid", 0.1]]);
  assert.deepEqual(await near({ $physicsOverlap: true, at: [10, 3, 1], radius: 1.5 }), [["far", 0.5]]);
  assert.deepEqual(await near({ $physicsOverlap: "nobody" }), []);
  await assert.rejects(async () => run({ $physicsOverlap: true }), /needs the place/);
  // The surface of triangles
  await run({ $meshRegister: "floor", positions: [-5, 0, -5, -5, 0, 5, 5, 0, 5, -5, 0, -5, 5, 0, 5, 5, 0, -5] });
  await run({ $entityAdd: "floor", type: "mesh", mesh: "floor", translation: [0, -20, 0], physics: true, fixed: true });
  assert.deepEqual(await near({ $physicsOverlap: true, at: [1, -19.8, 0], radius: 0.5 }), [["floor", 0.3]]);
  assert.deepEqual(await near({ $physicsOverlap: true, at: [1, -19.4, 0], radius: 0.5 }), []);
});
