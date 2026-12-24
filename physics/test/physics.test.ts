import { test } from "node:test";
import assert from "node:assert/strict";
import { createResolver, coreNodes, childContext, type Context } from "@jexs/core";
import { detectCollision } from "../src/collision.js";
import { EntityNode, PhysicsNode, CollisionNode, JointNode, MeshNode, EntityStore, STRIDE, F_TY, F_FLAGS, FLAG_SLEEPING, physicsStep, offloadWorld, buildMeshEntry, type PhysicsConfig, type Constraint } from "../src/index.js";

const physicsResolver = () =>
  createResolver([...coreNodes(), new EntityNode(), new PhysicsNode(), new CollisionNode(), new JointNode()]);

test("a raycast takes a point in space, not a vector of another length", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    await r({ "$entityInit": "#game" }, context);
    await assert.rejects(async () => r({ "$physicsRaycast": true, from: [0, 0, 0, 0], dir: [1, 0] }, context), /Expected a vector of 2 or 3 numbers, got one of 4/);
  } finally {
    r.destroy();
  }
});

test("a raycast takes array vectors and reports where it hit as one", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    await r({ "$entityInit": "#game" }, context);
    await r({ "$entityAdd": "wall", type: "quad", translation: [10, 0, 0], scale: [2, 2, 2] }, context);
    const hits = await r({ "$physicsRaycast": true, from: [0, 1, 1], dir: [1, 0, 0] }, context);
    assert.ok(Array.isArray(hits) && hits.length === 1);
    assert.deepEqual(hits[0].point, [10, 1, 1]);
  } finally {
    r.destroy();
  }
});

test("a ray hits a turned box where it is turned to", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    const distances = async (from: number[], dir: number[]) =>
      (await r({ "$physicsRaycast": true, from, dir }, context) as { distance: number }[]).map(h => Math.round(h.distance * 1e6) / 1e6);
    await r({ "$entityInit": "#game" }, context);
    await r({ "$entityAdd": "wall", translation: [0, -2], scale: [400, 4], angle: 90 }, context);
    for (const y of [-180, 0, 180]) assert.deepEqual(await distances([0, y], [1, 0]), [198], `at ${y}`);
    assert.deepEqual(await distances([20, -100], [0, 1]), []);
    // Tilted, its top is met higher up the further along it.
    await r({ "$entityUpdate": "wall", translation: [-200, -200, -2], scale: [400, 400, 4], angle: 0, ry: 45 }, context);
    const [low, middle, high] = await Promise.all([100, 0, -100].map(x => distances([x, 0, 500], [0, 0, -1])));
    assert.ok(Math.abs(middle[0] - (500 - Math.SQRT2 * 2)) < 1e-5);
    assert.ok(Math.abs(low[0] - middle[0] - 100) < 1e-5 && Math.abs(middle[0] - high[0] - 100) < 1e-5);
  } finally {
    r.destroy();
  }
});

// A 2D vector puts a new entity at z 0 and flat, and leaves an existing one's
// z and depth as they are.
// A page runs entityInit in one handler (a mount) and moves entities from
// others (key and click handlers), each a scope of its own under the page.
test("a store made in one handler's scope is found from another's", async () => {
  const r = physicsResolver();
  try {
    const page: Context = {};
    await r({ "$entityInit": "#game" }, childContext(page, {}));
    await r({ "$entityAdd": "player", translation: [5, 6, 0] }, childContext(page, {}));
    assert.equal(await r({ "$entityGet": "player", prop: "tx" }, childContext(page, {})), 5);
  } finally {
    r.destroy();
  }
});

test("with several stores an op names one with `store`, and with one it needs none", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    await assert.rejects(async () => r({ "$entityList": true }, context), /No entity store: entityInit or glInit makes one/);
    await r({ "$entityInit": "a" }, context);
    await r({ "$entityAdd": "p", translation: [1, 0, 0] }, context);
    await r({ "$entityInit": "b" }, context);
    await assert.rejects(async () => r({ "$entityList": true }, context), /There are 2 entity stores \(a, b\): name one with `store`/);
    await r({ "$entityAdd": "p", translation: [2, 0, 0], store: { "$var": "which" } }, { ...context, which: "b" });
    assert.equal(await r({ "$entityGet": "p", prop: "tx", store: "a" }, context), 1);
    assert.equal(await r({ "$entityGet": "p", prop: "tx", store: "b" }, context), 2);
    await assert.rejects(async () => r({ "$entityGet": "p", store: "c" }, context), /No entity store named "c"/);
    // `store` names the store; it is not kept on the entity.
    assert.equal((await r({ "$entityGet": "p", store: "b" }, context) as Record<string, unknown>).store, undefined);
  } finally {
    r.destroy();
  }
});

// z orders flat entities for drawing; it never keeps two of them from colliding.
test("a flat body lands on a flat static at another z", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    await r({ "$entityInit": "#game", width: 1600, height: 600 }, context);
    await r({ "$entityAdd": "floor", translation: [0, 570, 0], scale: [1600, 30], physics: true, mass: 0, group: "ground" }, context);
    await r({ "$entityAdd": "player", translation: [120, 410, 5], scale: [28, 38], physics: true, mass: 1, group: "player", mask: ["ground"] }, context);
    await r({ "$physicsInit": true, gravity: [0, 900], bounds: "canvas", start: false }, context);
    for (let i = 0; i < 120; i++) await r({ "$physicsStep": true }, context);
    assert.ok(Math.abs(Number(await r({ "$entityGet": "player", prop: "ty" }, context)) - 532) < 1);
  } finally {
    r.destroy();
  }
});

test("a 2D translation or scale leaves z as it is", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    const get = (prop: string) => r({ "$entityGet": "a", prop }, context);
    await r({ "$entityInit": "#game" }, context);
    await r({ "$entityAdd": "a", type: "quad", translation: [1, 2], scale: [3, 4] }, context);
    assert.deepEqual(await get("translation"), [1, 2, 0]);
    assert.deepEqual(await get("scale"), [3, 4, 0]);
    await r({ "$entityUpdate": "a", translation: [0, 0, 5], scale: [1, 1, 2] }, context);
    await r({ "$entityUpdate": "a", translation: [7, 8], scale: [9, 9] }, context);
    assert.deepEqual(await get("translation"), [7, 8, 5]);
    assert.deepEqual(await get("scale"), [9, 9, 2]);
    await r({ "$entityMove": "a", translation: [1, 1] }, context);
    assert.deepEqual(await get("translation"), [1, 1, 5]);
  } finally {
    r.destroy();
  }
});

test("an entity color given without alpha is opaque", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    await r({ "$entityInit": "#game" }, context);
    await r({ "$entityAdd": "a", type: "quad", color: [1, 0.5, 0] }, context);
    assert.deepEqual(await r({ "$entityGet": "a", prop: "color" }, context), [1, 0.5, 0, 1]);
    await r({ "$entityUpdate": "a", color: [0, 0, 1] }, context);
    assert.deepEqual(await r({ "$entityGet": "a", prop: "color" }, context), [0, 0, 1, 1]);
  } finally {
    r.destroy();
  }
});

test("a mesh written as arrays of numbers is held as the typed arrays GL uploads", () => {
  const bounds = { min: [0, 0, 0], max: [1, 1, 0] };
  const entry = buildMeshEntry({ bounds, positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], uvs: [0, 0, 1, 0, 0, 1], indices: [0, 1, 2] });
  assert.ok(entry?.positions instanceof Float32Array && entry.uvs instanceof Float32Array);
  assert.ok(entry.indices instanceof Uint16Array);
  assert.equal(entry.normals, undefined);
  assert.ok(buildMeshEntry({ bounds, positions: [0, 0, 0], indices: [0, 70000, 2] })?.indices instanceof Uint32Array);
  const parsed = new Float32Array([0, 0, 0]);
  assert.equal(buildMeshEntry({ bounds, positions: parsed })?.positions, parsed);
  assert.equal(buildMeshEntry({ bounds }), null);
});

/** A resolver with a store holding `cube`, a mesh 2 units across modeled around its origin. */
async function meshWorld() {
  const r = createResolver([...coreNodes(), new EntityNode(), new PhysicsNode(), new MeshNode()]);
  const context: Context = {};
  const positions = [0, 1, 2, 3, 4, 5, 6, 7].flatMap(i => [i & 1, i >> 1 & 1, i >> 2].map(n => n * 2 - 1));
  const faces = [[0, 4, 6, 2], [1, 3, 7, 5], [0, 1, 5, 4], [2, 6, 7, 3], [0, 2, 3, 1], [4, 5, 7, 6]];
  const indices = faces.flatMap(([a, b, c, d]) => [a, b, c, a, c, d]);
  await r({ "$entityInit": "#game", width: 100, height: 100 }, context);
  await r({ "$meshRegister": "cube", bounds: { min: [-1, -1, -1], max: [1, 1, 1] }, positions, indices }, context);
  const step = async (steps: number) => {
    for (let i = 0; i < steps; i++) await r({ "$physicsStep": true }, context);
  };
  return { r, context, step, get: (id: string, prop: string) => r({ "$entityGet": id, prop }, context) };
}

test("a mesh's scale multiplies the size it was modeled at", async () => {
  const { r, context, get } = await meshWorld();
  try {
    const add = (id: string, rest: object) => r({ "$entityAdd": id, type: "mesh", mesh: "cube", ...rest }, context);
    await add("plain", {});
    await add("tall", { scale: [1, 3] });
    assert.deepEqual(await get("plain", "scale"), [1, 1, 1]);
    assert.deepEqual(await get("tall", "scale"), [1, 3, 1]);
    await r({ "$entityRemove": "tall", pooled: true }, context);
    await add("reused", { pooled: true });
    assert.deepEqual(await get("reused", "scale"), [1, 1, 1]);
  } finally {
    r.destroy();
  }
});

test("a ray hits a mesh on the face it is drawn with, moved, scaled and turned", async () => {
  const { r, context } = await meshWorld();
  try {
    const hits = async (from: number[], dir: number[]) =>
      await r({ "$physicsRaycast": true, from, dir }, context) as { distance: number; point: number[] }[];
    await r({ "$entityAdd": "a", type: "mesh", mesh: "cube", translation: [10, 0, 0] }, context);
    assert.deepEqual((await hits([0, 0.3, 0.2], [1, 0, 0]))[0].point, [9, 0.3, 0.2]);
    assert.equal((await hits([0, 1.5, 0], [1, 0, 0])).length, 0);

    await r({ "$entityUpdate": "a", scale: [3, 1, 1] }, context);
    assert.ok(Math.abs((await hits([0, 0.3, 0.2], [1, 0, 0]))[0].distance - 7) < 1e-6);

    // Turned a quarter, its 6 units run along y.
    await r({ "$entityUpdate": "a", angle: 90 }, context);
    assert.ok(Math.abs((await hits([0, 2.5, 0.2], [1, 0, 0]))[0].distance - 9) < 1e-6);
  } finally {
    r.destroy();
  }
});

test("an entity's mesh can be changed", async () => {
  const { r, context, get } = await meshWorld();
  try {
    const distance = async () =>
      (await r({ "$physicsRaycast": true, from: [0, 0.2, 0.1], dir: [1, 0, 0] }, context) as { distance: number }[])[0]?.distance;
    // A wall facing the ray, 4 units nearer than the entity.
    await r({
      "$meshRegister": "wall", bounds: { min: [-4, -1, -1], max: [-4, 1, 1] },
      positions: [-4, -1, -1, -4, 1, -1, -4, 1, 1, -4, -1, 1], indices: [0, 1, 2, 0, 2, 3],
    }, context);
    await r({ "$entityAdd": "a", type: "mesh", mesh: "cube", translation: [10, 0, 0] }, context);
    assert.equal(await get("a", "mesh"), "cube");
    assert.equal(await distance(), 9);
    await r({ "$entityUpdate": "a", mesh: "wall" }, context);
    assert.equal(await get("a", "mesh"), "wall");
    assert.equal(await distance(), 6);

    // One added without a mesh collides as its mesh once it has one.
    await r({ "$entityRemove": "a" }, context);
    await r({ "$entityAdd": "b", type: "mesh", translation: [10, 0, 0], physics: true, mass: 0 }, context);
    await r({ "$entityUpdate": "b", mesh: "cube" }, context);
    await r({ "$entityAdd": "ship", translation: [8.5, -0.5, -0.5], physics: true }, context);
    await r({ "$physicsInit": true, gravity: [0, 0, 0], start: false }, context);
    assert.equal(await r({ "$physicsStep": true }, context), 1);
  } finally {
    r.destroy();
  }
});

test("a body lands on a mesh where the mesh is drawn", async () => {
  const { r, context, step, get } = await meshWorld();
  try {
    await r({ "$physicsInit": true, gravity: [0, 0, -10], start: false }, context);
    await r({ "$entityAdd": "ground", type: "mesh", mesh: "cube", scale: [5, 5, 1], physics: true, mass: 0 }, context);
    await r({ "$entityAdd": "box", type: "quad", translation: [3, 3, 3], scale: [1, 1, 1], physics: true, restitution: 0 }, context);
    await step(120);
    const z = Number(await get("box", "tz"));
    assert.ok(Math.abs(z - 1) < 0.05, `the ground's top is at 1, the box rests at ${z}`);
  } finally {
    r.destroy();
  }
});

test("two meshes meet at the boxes around them", async () => {
  const { r, context } = await meshWorld();
  try {
    const count = () => r({ "$physicsStep": true }, context);
    await r({ "$physicsInit": true, gravity: [0, 0, 0], start: false }, context);
    // 6 units along x, so it reaches from -3 to 3.
    await r({ "$entityAdd": "wall", type: "mesh", mesh: "cube", scale: [3, 1, 1], physics: true, mass: 0 }, context);
    await r({ "$entityAdd": "ship", type: "mesh", mesh: "cube", translation: [4.1, 0, 0], physics: true }, context);
    assert.equal(await count(), 0);
    await r({ "$entityMove": "ship", translation: [-3.9, 0, 0] }, context);
    assert.equal(await count(), 1);
    // Turned a quarter, those 6 units run along y.
    await r({ "$entityMove": "wall", angle: 90 }, context);
    await r({ "$entityMove": "ship", translation: [-3.9, 0, 0] }, context);
    assert.equal(await count(), 0);
    await r({ "$entityMove": "ship", translation: [0, -3.9, 0] }, context);
    assert.equal(await count(), 1);
  } finally {
    r.destroy();
  }
});

test("a mesh stays inside the world's bounds by its box", async () => {
  const { r, context, step, get } = await meshWorld();
  try {
    await r({ "$physicsInit": true, gravity: [0, 0, 0], bounds: "canvas", start: false }, context);
    await r({ "$entityAdd": "ship", type: "mesh", mesh: "cube", translation: [100, 50, 0], scale: [2, 1, 1], physics: true }, context);
    await step(1);
    assert.deepEqual(await get("ship", "translation"), [98, 50, 0]);
    await r({ "$entityUpdate": "ship", translation: [0, 0, 0] }, context);
    await step(1);
    assert.deepEqual(await get("ship", "translation"), [2, 1, 0]);
  } finally {
    r.destroy();
  }
});

test("an entity in a pooled slot has the flags it is added with, not the last one's", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    const get = (prop: string) => r({ "$entityGet": "b", prop }, context);
    await r({ "$entityInit": "#game" }, context);
    await r({ "$physicsInit": true, gravity: [0, 0], damping: 0, start: false }, context);
    await r({ "$entityAdd": "a", physics: true, trigger: true, ccd: true, fixed: true, pinned: true }, context);
    for (const flag of ["trigger", "ccd", "fixed", "pinned"]) assert.equal(await r({ "$entityGet": "a", prop: flag }, context), true);
    // At rest long enough to be put to sleep.
    for (let i = 0; i < 100; i++) await r({ "$physicsStep": true }, context);
    await r({ "$entityRemove": "a", pooled: true }, context);

    await r({ "$entityAdd": "b", pooled: true, physics: true, vx: 60 }, context);
    for (const flag of ["trigger", "ccd", "fixed", "pinned"]) assert.equal(await get(flag), false);
    await r({ "$physicsStep": true }, context);
    assert.equal(await get("tx"), 1);
  } finally {
    r.destroy();
  }
});

test("an entity in a pooled slot is the same as one in a new slot", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    const props = [
      "group", "mask", "vertices", "texture", "normalMap", "normalScale", "shader", "blend", "visible", "physics",
      "fixed", "pinned", "trigger", "ccd", "color", "uv", "translation", "scale", "rotation",
      "vx", "vy", "vz", "ax", "ay", "az", "mass", "invMass", "restitution", "friction", "damping", "moveX", "moveY", "opacity",
      "worldX", "worldY", "team",
    ];
    const read = async (id: string) => {
      const entity: Record<string, unknown> = {};
      for (const prop of props) entity[prop] = await r({ "$entityGet": id, prop }, context);
      return entity;
    };
    const fields = {
      group: "shots", mask: ["walls"], vertices: [0, 0, 1, 1], texture: "t", normalMap: "n", normalScale: 2,
      shader: "s", blend: "additive", visible: false, physics: true, fixed: true, pinned: true,
      trigger: true, ccd: true, color: [1, 0, 0, 0.5], uv: [0.1, 0.2, 0.3, 0.4], translation: [1, 2, 3],
      scale: [4, 5, 6], angle: 90, vx: 1, vy: 2, vz: 3, ax: 4, ay: 5, az: 6, mass: 7, restitution: 0.8, friction: 0.9,
      damping: 0.5, moveX: 1, moveY: 0, opacity: 0.5, parent: "ship", team: "red",
    };
    await r({ "$entityInit": "#game" }, context);
    await r({ "$entityAdd": "ship", translation: [100, 100] }, context);
    await r({ "$entityAdd": "all", ...fields }, context);
    await r({ "$entityAdd": "none" }, context);
    const all = await read("all"), none = await read("none");

    // Each reuses the slot of the one before it.
    await r({ "$entityRemove": "all", pooled: true }, context);
    await r({ "$entityAdd": "a", pooled: true }, context);
    assert.deepEqual(await read("a"), none);
    await r({ "$entityRemove": "a", pooled: true }, context);
    await r({ "$entityAdd": "b", pooled: true, ...fields }, context);
    assert.deepEqual(await read("b"), all);
    assert.equal(EntityNode.getStore(context, undefined).count, 3);
  } finally {
    r.destroy();
  }
});

test("releasing an entity to the pool takes its children with it and leaves its parent", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    const ids = async () => (await r({ "$entityList": true }, context) as { id: string }[]).map(e => e.id).sort();
    await r({ "$entityInit": "#game" }, context);
    await r({ "$entityAdd": "ship" }, context);
    await r({ "$entityAdd": "gun", parent: "ship" }, context);
    await r({ "$entityAdd": "tip", parent: "gun" }, context);
    await r({ "$entityRemove": "gun", pooled: true }, context);
    assert.deepEqual(await ids(), ["ship"]);

    await r({ "$entityAdd": "gun", pooled: true }, context);
    await r({ "$entityRemove": "ship" }, context);
    assert.deepEqual(await ids(), ["gun"]);
  } finally {
    r.destroy();
  }
});

test("a pooled slot is still reused after another entity is removed", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    const ids = async () => (await r({ "$entityList": true }, context) as { id: string }[]).map(e => e.id).sort();
    await r({ "$entityInit": "#game" }, context);
    await r({ "$entityAdd": "a" }, context);
    await r({ "$entityAdd": "b", translation: [7, 0] }, context);
    await r({ "$entityRemove": "b", pooled: true }, context);
    await r({ "$entityRemove": "a" }, context);
    assert.equal(await r({ "$entityGet": "b" }, context), null);

    await r({ "$entityAdd": "c", pooled: true, translation: [1, 0] }, context);
    await r({ "$entityAdd": "d", translation: [2, 0] }, context);
    assert.deepEqual(await ids(), ["c", "d"]);
    assert.equal(await r({ "$entityGet": "c", prop: "tx" }, context), 1);
    assert.equal(await r({ "$entityGet": "d", prop: "tx" }, context), 2);
  } finally {
    r.destroy();
  }
});

/** A world with a frictionless, undamped `bullet` that `ccd` applies to, 10 units across unless told otherwise. */
async function ccdWorld(bullet: object, gravity = [0, 0, 0]) {
  const r = physicsResolver();
  const context: Context = {};
  await r({ "$entityInit": "#game" }, context);
  await r({ "$physicsInit": true, gravity, damping: 0, start: false }, context);
  const add = (id: string, rest: object) => r({ "$entityAdd": id, physics: true, friction: 0, ...rest }, context);
  await add("bullet", { ccd: true, scale: [10, 10], restitution: 1, ...bullet });
  /** Step the world, returning how many contacts each step found. */
  const step = async (steps: number) => {
    const counts: unknown[] = [];
    for (let i = 0; i < steps; i++) counts.push(await r({ "$physicsStep": true }, context));
    return counts;
  };
  return { r, context, add, step, get: async (id: string, prop: string) => Number(await r({ "$entityGet": id, prop }, context)) };
}

// 6000 units a second is 100 a step, so each of these would pass its target between steps.
for (const [name, bodies] of [["a few bodies", 0], ["enough bodies for the grid", 30]] as const) {
  test(`a ccd body hits a thin wall and bounces off it, among ${name}`, async () => {
    const { r, context, add, step, get } = await ccdWorld({ vx: 6000, group: "bullet", mask: ["wall"] });
    try {
      await add("wall", { translation: [350, -50], scale: [5, 100], mass: 0, restitution: 1, group: "wall" });
      for (let i = 0; i < bodies; i++) await add(`far${i}`, { translation: [i * 20, 5000], scale: [10, 10], mass: 0 });
      await r({ "$setVars": { hits: [] } }, context);
      await r({ "$collisionOn": true, groups: ["bullet", "wall"], do: [{ "$push": [{ "$var": "hits" }, { "$var": "collisionNx" }] }] }, context);
      await step(3);
      assert.deepEqual(context.hits, []);
      await step(1);
      assert.deepEqual(context.hits, [1]);
      assert.ok(Math.abs(await get("bullet", "tx") - 340) < 1e-6, "left against the wall");
      assert.equal(await get("bullet", "vx"), -6000);
      await step(3);
      assert.deepEqual(context.hits, [1]);
      assert.ok(await get("bullet", "tx") < 41, "carried on back the way it came");
    } finally {
      r.destroy();
    }
  });
}

test("a ccd body hits a body coming at it, or moving away slower", async () => {
  for (const vx of [-300, -6000, 3000]) {
    const { r, add, step, get } = await ccdWorld({ vx: 6000 });
    try {
      await add("enemy", { translation: [112, 0], scale: [10, 10], vx, ccd: true, restitution: 1 });
      const counts = await step(4);
      assert.equal(counts.filter(Boolean).length, 1, `one contact with an enemy moving at ${vx}`);
      // Equal masses swap velocities.
      assert.ok(Math.abs(await get("enemy", "vx") - 6000) < 1e-6);
      assert.ok(Math.abs(await get("bullet", "vx") - vx) < 1e-6);
    } finally {
      r.destroy();
    }
  }
});

test("a ccd body goes through a trigger, which reports it", async () => {
  const { r, add, step, get } = await ccdWorld({ vx: 6000 });
  try {
    await add("gate", { translation: [140, -50], scale: [5, 100], mass: 0, trigger: true });
    // Behind a wall, so never reached.
    await add("wall", { translation: [350, -50], scale: [5, 100], mass: 0, restitution: 0 });
    await add("hidden", { translation: [365, -50], scale: [5, 100], mass: 0, trigger: true });
    assert.deepEqual(await step(3), [0, 1, 0]);
    assert.ok(Math.abs(await get("bullet", "tx") - 300) < 1e-6);
    assert.deepEqual(await step(1), [1]);
  } finally {
    r.destroy();
  }
});

test("a ccd body slides along the floor it rests on, across its seams and off its end", async () => {
  const { r, add, step, get } = await ccdWorld({ vx: 6000, translation: [0, 90], restitution: 0 }, [0, 980]);
  try {
    for (let i = 0; i < 5; i++) await add(`floor${i}`, { translation: [i * 100, 100], scale: [100, 20], mass: 0 });
    await step(4);
    assert.ok(Math.abs(await get("bullet", "tx") - 400) < 1e-6);
    assert.ok(Math.abs(await get("bullet", "ty") - 90) < 1e-6);
    await step(3);
    assert.ok(Math.abs(await get("bullet", "tx") - 700) < 1e-6);
    assert.ok(await get("bullet", "ty") > 90, "falls once past the end");
  } finally {
    r.destroy();
  }
});

test("a ccd body is stopped by a solid's shape, not by the box around it", async () => {
  const { r, add, step, get } = await ccdWorld({ type: "circle", vx: 6000, vy: 6000 });
  try {
    // On this diagonal the corners of the circles' boxes overlap; the circles don't.
    await add("ball", { type: "circle", translation: [153, 137], scale: [10, 10], mass: 0 });
    assert.deepEqual(await step(3), [0, 0, 0]);
    assert.ok(Math.abs(await get("bullet", "tx") - 300) < 1e-6);
  } finally {
    r.destroy();
  }
});

test("a ccd body in 3D falls onto a thin floor, and passes under what is above it", async () => {
  const { r, context, add, step, get } = await ccdWorld({ translation: [0, 0, 250], scale: [10, 10, 10], vz: -6000 });
  try {
    await add("floor", { translation: [-500, -500, 0], scale: [1000, 1000, 2], mass: 0, restitution: 0 });
    await step(4);
    assert.ok(Math.abs(await get("bullet", "tz") - 2) < 1e-6);
    await add("bridge", { translation: [150, -500, 50], scale: [5, 1000, 5], mass: 0 });
    await r({ "$entityUpdate": "bullet", vx: 6000 }, context);
    assert.deepEqual(await step(3), [0, 0, 0]);
    assert.ok(Math.abs(await get("bullet", "tx") - 300) < 1e-6);
  } finally {
    r.destroy();
  }
});

test("a ccd body hits a thin mesh", async () => {
  const { r, context, step, get } = await meshWorld();
  try {
    await r({ "$physicsInit": true, gravity: [0, 0, 0], damping: 0, start: false }, context);
    await r({ "$entityAdd": "wall", type: "mesh", mesh: "cube", translation: [35, 0, 0], scale: [0.1, 5, 5], physics: true, mass: 0, restitution: 1 }, context);
    await r({ "$entityAdd": "bullet", translation: [0, 0.3, 0.2], scale: [1, 1, 1], vx: 600, physics: true, ccd: true, restitution: 1 }, context);
    await step(4);
    assert.ok(Math.abs(await get("bullet", "tx") as number - 33.9) < 0.05);
    assert.equal(await get("bullet", "vx"), -600);
  } finally {
    r.destroy();
  }
});

// Lies along x until `angle: 90` stands it up about its middle, reaching 200 to each side.
const TURNED_WALL = { translation: [0, -2], scale: [400, 4], mass: 0, restitution: 1 };

test("a turned wall in 2D stops a body, whatever their z", async () => {
  for (const z of [0, 5]) {
    const { r, add, step, get } = await ccdWorld({ ccd: false, vx: 120 });
    try {
      await add("wall", { ...TURNED_WALL, translation: [0, -2, z], angle: 90 });
      assert.equal((await step(120)).filter(Boolean).length, 1);
      assert.equal(await get("bullet", "vx"), -120);
      assert.equal(await get("bullet", "tz"), 0);
    } finally {
      r.destroy();
    }
  }
});

test("the grid finds a turned wall all along it", async () => {
  const { r, add, step, get } = await ccdWorld({ ccd: false, vx: 120, translation: [0, 180] });
  try {
    await add("wall", { ...TURNED_WALL, angle: 90 });
    for (let i = 0; i < 30; i++) await add(`far${i}`, { translation: [i * 20, 5000], scale: [10, 10], mass: 0 });
    assert.equal((await step(120)).filter(Boolean).length, 1);
    assert.equal(await get("bullet", "vx"), -120);
  } finally {
    r.destroy();
  }
});

test("the grid finds a body's contact with a static mesh once", async () => {
  const { r, context } = await meshWorld();
  try {
    const add = (id: string, rest: object) => r({ "$entityAdd": id, physics: true, ...rest }, context);
    await r({ "$physicsInit": true, gravity: [0, 0, -10], start: false }, context);
    await add("floor", { type: "mesh", mesh: "cube", scale: [20, 20, 1], mass: 0 });
    await add("box", { translation: [3, 3, 0.99], scale: [1, 1, 1] });
    for (let i = 0; i < 30; i++) await add(`far${i}`, { translation: [i * 20, 5000], scale: [10, 10], mass: 0 });
    assert.equal(await r({ "$physicsStep": true }, context), 1);
  } finally {
    r.destroy();
  }
});

test("a ccd body hits a turned wall all along it", async () => {
  for (const y of [-180, 0, 100, 180]) {
    const { r, add, step, get } = await ccdWorld({ vx: 6000, translation: [0, y] });
    try {
      await add("wall", { ...TURNED_WALL, translation: [150, -2], angle: 90 });
      assert.equal((await step(5)).filter(Boolean).length, 1, `at ${y}`);
      assert.ok(Math.abs(await get("bullet", "vx") + 6000) < 1e-3);
    } finally {
      r.destroy();
    }
  }
  // Standing on its edge in 3D, where its unturned box lies flat well below the body.
  const { r, add, step, get } = await ccdWorld({ vx: 6000, translation: [0, 0, 150], scale: [10, 10, 10] });
  try {
    await add("wall", { translation: [150, -200, -2], scale: [400, 400, 4], ry: 90, mass: 0, restitution: 1 });
    assert.equal((await step(5)).filter(Boolean).length, 1);
    assert.ok(Math.abs(await get("bullet", "vx") + 6000) < 1e-3);
  } finally {
    r.destroy();
  }
});

test("a circle hits a turned wall all along it, and nothing where it would be unturned", async () => {
  for (const ccd of [false, true]) {
    for (const y of [-180, 0, 180]) {
      const { r, add, step, get } = await ccdWorld({ type: "circle", ccd, vx: ccd ? 6000 : 120, translation: [0, y] });
      try {
        await add("wall", { ...TURNED_WALL, translation: [-50, -2], angle: 90 });
        const counts = await step(ccd ? 5 : 120);
        assert.equal(counts.filter(Boolean).length, 1, `at ${y}, ccd ${ccd}`);
        assert.ok(await get("bullet", "vx") < 0);
        assert.ok(Math.abs(await get("bullet", "vy")) < 1e-3);
      } finally {
        r.destroy();
      }
    }
  }
  const { r, add, step } = await ccdWorld({ type: "circle", ccd: false, vy: 120, translation: [20, -100] });
  try {
    await add("wall", { ...TURNED_WALL, translation: [-50, -2], angle: 90 });
    assert.equal((await step(120)).filter(Boolean).length, 0);
  } finally {
    r.destroy();
  }
});

test("a circle bounces off a slope square to it", async () => {
  const flat = await ccdWorld({ type: "circle", ccd: false, vx: 120, translation: [-100, -5] });
  try {
    await flat.add("slope", { ...TURNED_WALL, translation: [-200, -2], angle: 45 });
    await flat.step(120);
    assert.ok(Math.abs(await flat.get("bullet", "vx")) < 1e-3);
    assert.ok(Math.abs(await flat.get("bullet", "vy") - 120) < 1e-3);
  } finally {
    flat.r.destroy();
  }
  // Tilted out of the xy plane, it pushes a circle up as well.
  const deep = await ccdWorld({ type: "circle", ccd: false, vz: -120, translation: [-5, -5, 100], scale: [10, 10, 10] });
  try {
    await deep.add("slope", { translation: [-200, -200, -2], scale: [400, 400, 4], ry: 45, mass: 0, restitution: 1 });
    await deep.step(120);
    assert.ok(Math.abs(await deep.get("bullet", "vz")) < 1e-3);
    assert.ok(Math.abs(await deep.get("bullet", "vx") - 120) < 1e-3);
  } finally {
    deep.r.destroy();
  }
});

// ─── Every shape as it is drawn ─────────────────────────────────────────────

/** A 3D world with a floor under z 0, falling toward it. */
const floorWorld = async (bullet: object) => {
  const world = await ccdWorld({ ccd: false, restitution: 0, scale: [10, 10, 10], ...bullet }, [0, 0, -100]);
  await world.add("floor", { translation: [-50, -50, -10], scale: [100, 100, 10], mass: 0 });
  return world;
};

const near = (got: number, want: number, what: string, by = 0.05) => assert.ok(Math.abs(got - want) < by, `${what}: ${got}, not ${want}`);

test("every shape lands on a floor and rests on it", async () => {
  for (const type of ["quad", "circle", "cylinder", "sphere", "cone", "triangle", "ramp"]) {
    const { r, step, get } = await floorWorld({ type, translation: [20, 0, 20] });
    try {
      await step(180);
      near(await get("bullet", "tz"), 0, type);
      near(await get("bullet", "tx"), 20, type);
    } finally {
      r.destroy();
    }
  }
});

test("a turned shape rests on the part of it that is lowest", async () => {
  // How high its center ends up: a box on its edge, a cylinder on its side, a cone on its tip and a ball as ever
  for (const [type, turn, height] of [
    ["quad", { rx: 45 }, 5 * Math.SQRT2], ["cylinder", { rx: 90 }, 5], ["cone", { rx: 180 }, 5], ["sphere", { rx: 45 }, 5],
  ] as const) {
    const { r, step, get } = await floorWorld({ type, ...turn, scale: [10, 10, 10], translation: [20, 0, 20] });
    try {
      await step(180);
      near(await get("bullet", "tz") + 5, height, type);
    } finally {
      r.destroy();
    }
  }
});

test("a ball goes past the corners of its box, and past a cone's side", async () => {
  // Flying along x at a height where the ball's or the cone's box would be hit
  for (const [type, y, z, contacts] of [["sphere", 8.5, 8.5, 0], ["sphere", 5, 0, 1], ["cone", 8, 8, 0], ["cone", 0, -4, 1]] as const) {
    const { r, add, step } = await ccdWorld({ type: "sphere", ccd: false, vx: 300, scale: [10, 10, 10], translation: [-100, y - 5, z - 5] });
    try {
      await add("target", { type, translation: [-5, -5, -5], scale: [10, 10, 10], mass: 0 });
      assert.equal((await step(60)).filter(Boolean).length > 0 ? 1 : 0, contacts, `${type} at ${y}, ${z}`);
    } finally {
      r.destroy();
    }
  }
});

test("a ramp turned a quarter rises the other way", async () => {
  // Full height at the low end of y; turned by 90 degrees, at the high end of x
  for (const [angle, translation] of [[0, [7, 5, 40]], [90, [19, 12, 40]]] as const) {
    const { r, add, step, get } = await floorWorld({ friction: 0, scale: [6, 6, 6], translation });
    try {
      await add("ramp", { type: "ramp", angle, translation: [0, 0, 0], scale: [30, 30, 30], mass: 0 });
      await step(45);
      const [x, y, z] = [await get("bullet", "tx"), await get("bullet", "ty"), await get("bullet", "tz")];
      // Its lower edge is on the slope
      near(z, angle === 0 ? 30 - y : x + 6, `at ${angle}`, 0.5);
    } finally {
      r.destroy();
    }
  }
});

test("shapes at any turn are parted along the shortest way, and no farther", async () => {
  const store = new EntityStore();
  const types = ["quad", "cylinder", "sphere", "cone", "ramp"] as const;
  let seed = 7;
  const random = (from: number, to: number) => {
    seed = seed * 16807 % 2147483647;
    return from + seed / 2147483647 * (to - from);
  };
  const place = (slot: number, spread: number) => {
    const turn = [random(-1, 1), random(-1, 1), random(-1, 1), random(-1, 1)], length = Math.hypot(...turn);
    store.data.set([
      ...[0, 0, 0].map(() => random(-spread, spread)), ...[0, 0, 0].map(() => random(4, 20)), ...turn.map(n => n / length),
    ], slot * STRIDE);
  };
  for (let slot = 0; slot < types.length * 2; slot++) store.add(`${slot}`, types[slot % 5], "", [], undefined, {});
  let touching = 0;
  for (let i = 0; i < 1000; i++) {
    const a = i % 5, b = 5 + Math.floor(i / 5) % 5;
    place(a, 7);
    place(b, 7);
    const contact = detectCollision(store, a, b, 0);
    if (!contact) continue;
    touching++;
    const { nx, ny, nz, depth } = contact, at = b * STRIDE, what = `${types[a]} and ${types[b - 5]}`;
    const [x, y, z] = store.data.subarray(at, at + 3);
    const moved = (by: number) => {
      store.data.set([x + nx * by, y + ny * by, z + nz * by], at);
      return detectCollision(store, a, b, 0);
    };
    assert.equal(moved(depth + 1e-3), null, `${what} are apart`);
    assert.ok(moved(depth - 1e-2), `${what} still touch`);
    // No other way out is shorter
    for (let j = 0; j < 20; j++) {
      const way = [random(-1, 1), random(-1, 1), random(-1, 1)], by = depth * 0.99 / Math.hypot(...way);
      store.data.set([x + way[0] * by, y + way[1] * by, z + way[2] * by], at);
      assert.ok(detectCollision(store, a, b, 0), `${what} have no shorter way out`);
    }
  }
  assert.ok(touching > 500);
});

test("a turned box rests on a mesh by its edge", async () => {
  const { r, context, step, get } = await meshWorld();
  try {
    await r({ "$physicsInit": true, gravity: [0, 0, -10], start: false }, context);
    await r({ "$entityAdd": "floor", type: "mesh", mesh: "cube", scale: [20, 20, 1], physics: true, mass: 0 }, context);
    await r({ "$entityAdd": "box", translation: [3, 3, 3], scale: [2, 2, 2], rx: 45, restitution: 0, physics: true }, context);
    await step(180);
    near(await get("box", "tz") as number + 1, 1 + Math.SQRT2, "its center");
  } finally {
    r.destroy();
  }
});

test("another shape drawn with a mesh collides where the mesh is", async () => {
  const { r, context, step, get } = await meshWorld();
  try {
    await r({ "$physicsInit": true, gravity: [0, 0, -10], start: false }, context);
    await r({ "$entityAdd": "floor", type: "mesh", mesh: "cube", scale: [20, 20, 1], physics: true, mass: 0 }, context);
    await r({ "$entityAdd": "ball", type: "sphere", mesh: "cube", translation: [3, 3, 5], scale: [2, 2, 2], restitution: 0, physics: true }, context);
    await step(240);
    near(await get("ball", "tz") as number, 3, "its center, where the mesh's is");
  } finally {
    r.destroy();
  }
});

test("a ray hits every shape on the outside it is drawn with", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    await r({ "$entityInit": "#game" }, context);
    const down = async (id: string, x: number, y: number) =>
      (await r({ "$physicsRaycast": true, from: [x, y, 100], dir: [0, 0, -1], mask: [id] }, context) as { point: number[] }[])[0]?.point[2];
    for (const type of ["sphere", "cylinder", "cone", "ramp"]) {
      await r({ "$entityAdd": type, type, group: type, translation: [-10, -10, -10], scale: [20, 20, 20] }, context);
    }
    near(await down("sphere", 6, 0), 8, "a ball");
    near(await down("cylinder", 6, 0), 10, "a cylinder");
    near(await down("cone", 5, 0), 0, "a cone");
    near(await down("ramp", 0, 5), -5, "a ramp");
    for (const type of ["sphere", "cylinder", "cone"]) assert.equal(await down(type, 9, 9), undefined, `the corner of a ${type}'s box`);
  } finally {
    r.destroy();
  }
});

test("a fixed body is moved by nothing, and has its mass back when it is no longer fixed", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    const get = (id: string, prop: string) => r({ "$entityGet": id, prop }, context);
    const step = async (n: number) => { for (let i = 0; i < n; i++) await r({ "$physicsStep": true }, context); };
    await r({ "$entityInit": "#game" }, context);
    await r({ "$physicsInit": true, gravity: [0, 600], damping: 0, start: false }, context);
    await r({ "$entityAdd": "floor", translation: [0, 100], scale: [400, 20], physics: true, fixed: true, mass: 2 }, context);
    await r({ "$entityAdd": "box", translation: [100, 0], scale: [20, 20], physics: true, mass: 50, vy: 200 }, context);
    await step(120);
    assert.equal(await get("floor", "ty"), 100);
    assert.ok(Math.abs(Number(await get("box", "ty")) - 80) < 1);

    // A new mass doesn't set it loose, and is the one it has from then on.
    await r({ "$entityUpdate": "floor", mass: 4 }, context);
    await step(10);
    assert.equal(await get("floor", "ty"), 100);
    assert.equal(await get("floor", "mass"), 4);
    await r({ "$entityUpdate": "floor", fixed: false }, context);
    await step(10);
    assert.equal(await get("floor", "invMass"), 0.25);
    assert.ok(Number(await get("floor", "ty")) > 105);
    const at = await get("floor", "ty");
    await r({ "$entityUpdate": "floor", fixed: true }, context);
    await step(10);
    assert.equal(await get("floor", "ty"), at);
  } finally {
    r.destroy();
  }
});

test("a body that fell asleep before it was fixed falls once it is set loose", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    await r({ "$entityInit": "#game" }, context);
    await r({ "$physicsInit": true, gravity: [0, 0], damping: 0, start: false }, context);
    await r({ "$entityAdd": "box", scale: [20, 20], physics: true, ay: 0 }, context);
    for (let i = 0; i < 100; i++) await r({ "$physicsStep": true }, context);
    await r({ "$entityUpdate": "box", fixed: true, ay: 600 }, context);
    await r({ "$physicsStep": true }, context);
    assert.equal(await r({ "$entityGet": "box", prop: "ty" }, context), 0);
    await r({ "$entityUpdate": "box", fixed: false }, context);
    for (let i = 0; i < 10; i++) await r({ "$physicsStep": true }, context);
    assert.ok(Number(await r({ "$entityGet": "box", prop: "ty" }, context)) > 5);
  } finally {
    r.destroy();
  }
});

test("a body that fell asleep moves again when it is told to", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    await r({ "$entityInit": "#game" }, context);
    await r({ "$physicsInit": true, gravity: [0, 0], damping: 0, start: false }, context);
    const changes: [Record<string, unknown>, string][] = [[{ vx: 60 }, "tx"], [{ ay: 600 }, "ty"], [{ moveX: 60 }, "tx"]];
    for (const i of changes.keys()) await r({ "$entityAdd": `body${i}`, translation: [0, i * 100], scale: [20, 20], physics: true }, context);
    for (let i = 0; i < 200; i++) await r({ "$physicsStep": true }, context);
    const where = () => Promise.all(changes.map(([, axis], i) => r({ "$entityGet": `body${i}`, prop: axis }, context)));
    const before = await where();
    for (const [i, [change]] of changes.entries()) await r({ "$entityUpdate": `body${i}`, ...change }, context);
    for (let i = 0; i < 10; i++) await r({ "$physicsStep": true }, context);
    const after = await where();
    for (const i of changes.keys()) assert.ok(Number(after[i]) - Number(before[i]) > 5, JSON.stringify(changes[i]));
  } finally {
    r.destroy();
  }
});

test("an entity is pinned with the one it is attached to", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    await r({ "$entityInit": "#game" }, context);
    await r({ "$entityAdd": "panel", pinned: true }, context);
    await r({ "$entityAdd": "row", parent: "panel" }, context);
    await r({ "$entityAdd": "label", parent: "row" }, context);
    await r({ "$entityAdd": "tree", fixed: true }, context);
    const store = EntityNode.getStore(context, undefined);
    const pinned = () => ["panel", "row", "label", "tree"].map(id => store.isPinned(store.slot(id)));
    assert.deepEqual(pinned(), [true, true, true, false]);
    await r({ "$entityUpdate": "panel", pinned: false }, context);
    assert.deepEqual(pinned(), [false, false, false, false]);
  } finally {
    r.destroy();
  }
});

// ─── Entities with a parent ─────────────────────────────────────────────────

test("a child is met where its parent puts it", async () => {
  const { r, context, add, step, get } = await ccdWorld({ ccd: false, vx: 120, translation: [0, 80] });
  try {
    await add("hub", { type: "pivot", physics: false, translation: [100, 0], angle: 90 });
    // Along x from the hub, so along y once turned: from (100, 60) to (100, 100)
    await add("wall", { parent: "hub", translation: [60, -2], scale: [40, 4], mass: 0, restitution: 1 });
    const [hit] = await r({ "$physicsRaycast": true, from: [50, 80], dir: [1, 0], mask: ["default"] }, context) as { id: string; distance: number }[];
    assert.equal(hit.id, "wall");
    near(hit.distance, 48, "the ray");
    assert.equal((await step(90)).filter(Boolean).length, 1);
    near(await get("bullet", "vx"), -120, "bounced");
  } finally {
    r.destroy();
  }
});

test("a child turns with its parent about the parent's center", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    const get = async (prop: string) => Number(await r({ "$entityGet": "hand", prop }, context));
    await r({ "$entityInit": "#game" }, context);
    await r({ "$entityAdd": "body", translation: [0, 0], scale: [10, 10] }, context);
    // Its center is at (17, 5): 12 to the right of the body's
    await r({ "$entityAdd": "hand", parent: "body", translation: [1.6, 0.4], scale: [2, 2] }, context);
    near(await get("worldX"), 16, "x");
    await r({ "$entityUpdate": "body", angle: 90 }, context);
    // Now 12 below it, at (5, 17)
    near(await get("worldX"), 4, "x");
    near(await get("worldY"), 16, "y");
  } finally {
    r.destroy();
  }
});

test("an immovable child is part of the body that carries it", async () => {
  const { r, add, step, get } = await ccdWorld({ ccd: false, vx: 60, restitution: 0 });
  try {
    // Held out from x 20 to 30, over its holder's own box too in part
    await add("shield", { parent: "bullet", translation: [0.5, 0], scale: [25, 10], mass: 0, restitution: 0 });
    await add("wall", { translation: [80, -50], scale: [5, 100], mass: 0 });
    assert.deepEqual([...new Set(await step(30))], [0], "they don't collide with each other");
    await step(90);
    near(await get("bullet", "tx"), 50, "the holder stops when the shield does");
  } finally {
    r.destroy();
  }
});

test("a flat body is stopped by a wall with depth, not slipped under it", async () => {
  for (const type of ["quad", "circle"]) {
    const { r, add, step, get } = await ccdWorld({ type, ccd: false, vx: 60, restitution: 0 });
    try {
      await add("wall", { translation: [50, -50, 0], scale: [5, 100, 20], mass: 0 });
      await step(120);
      near(await get("bullet", "tx"), 40, type);
      assert.equal(await get("bullet", "tz"), 0);
    } finally {
      r.destroy();
    }
  }
});

/** A world on `#game` with one falling body, its context, and a reader for the body's height. */
async function world(resolver: ReturnType<typeof physicsResolver>, start: boolean) {
  const context: Context = {};
  await resolver({ "$entityInit": "#game" }, context);
  await resolver({ "$physicsInit": true, gravity: [0, 980], start }, context);
  await resolver({ "$entityAdd": "ball", type: "quad", translation: [100, 100, 0], scale: [10, 10, 1], physics: true }, context);
  const y = async () => {
    const translation = await resolver({ "$entityGet": "ball", prop: "translation" }, context);
    return (translation as number[])[1];
  };
  return { context, y };
}

// A world belongs to the resolver that created it, so another resolver
// creating one on the same selector neither replaces nor steps it.
test("two resolvers keep separate worlds on the same selector", async () => {
  const a = physicsResolver();
  const b = physicsResolver();
  try {
    const inA = await world(a, false);
    await world(b, false);
    const before = await inA.y();
    await a({ "$physicsStep": true, dt: 0.1 }, inA.context);
    assert.ok(await inA.y() > before, "A's step moved A's body");
  } finally {
    a.destroy();
    b.destroy();
  }
});

// Every offloaded world in the realm shares one physics worker, so two worlds
// on one selector need separate jobs on it.
test("two offloaded worlds on one selector get separate jobs on the shared worker", (t) => {
  const store = () => new EntityStore(undefined, true);
  if (!store().getSharedBuffers()) return t.skip("growable SharedArrayBuffer is unavailable");
  const sent: Array<{ type: string; id?: string }> = [];
  const makeWorker = () => ({ postMessage: (msg: { type: string; id?: string }) => { sent.push(msg); }, terminate() {} });
  const config: PhysicsConfig = { gravity: [0, 980], damping: 0.01, bounds: null };

  const first = offloadWorld(makeWorker, "#game", store(), config);
  const second = offloadWorld(makeWorker, "#game", store(), config);
  const registered = sent.filter(m => m.type === "register").map(m => m.id);
  assert.equal(registered.length, 2);
  assert.notEqual(registered[0], registered[1]);

  first!.worker.stop();
  assert.deepEqual(sent.filter(m => m.type === "unregister").map(m => m.id), [registered[0]]);
  second!.worker.stop();
});

// Restarting or destroying a world keeps the shared worker warm for the next
// one; destroying the resolver lets it go.
test("a threaded world started again reuses the physics worker", async (t) => {
  if (!new EntityStore(undefined, true).getSharedBuffers()) return t.skip("growable SharedArrayBuffer is unavailable");
  const made: Array<{ terminated: boolean }> = [];
  const makeWorker = () => {
    const w = { terminated: false, postMessage() {}, terminate() { w.terminated = true; } };
    made.push(w);
    return w;
  };
  const r = createResolver([...coreNodes(), new EntityNode(), new PhysicsNode(makeWorker)]);
  const context: Context = {};
  await r({ "$entityInit": "#game", shared: true }, context);

  await r({ "$physicsInit": true, start: false }, context);
  await r({ "$physicsInit": true, start: false }, context);
  await r({ "$physicsDestroy": true }, context);
  await r({ "$physicsInit": true, start: false }, context);
  assert.equal(made.length, 1);
  assert.equal(made[0].terminated, false);

  r.destroy();
  assert.equal(made[0].terminated, true);
});

/** A world stepped by hand, with a fixed pin at the origin. Entities are moved by the physics, and don't collide, unless told otherwise. */
async function jointWorld(gravity: number[], entities: Record<string, unknown>[], joints: Record<string, unknown>[]) {
  const r = physicsResolver();
  const context: Context = {};
  await r({ "$entityInit": "#game" }, context);
  await r({ "$physicsInit": true, gravity, damping: 0, start: false }, context);
  for (const e of [{ "$entityAdd": "pin", fixed: true }, ...entities]) {
    await r({ type: "quad", physics: true, mask: [], translation: [0, 0], scale: [10, 10], ...e }, context);
  }
  for (const j of joints) await r({ a: "pin", b: "ball", type: "distance", ...j }, context);
  const run = (step: Record<string, unknown>) => r(step, context);
  return {
    run,
    get: async (id: string, prop: string) => Number(await run({ "$entityGet": id, prop })),
    step: async (times: number) => { for (let i = 0; i < times; i++) await run({ "$physicsStep": true }); },
    destroy: () => r.destroy(),
  };
}

const about = (value: number, want: number, off: number, what: string) =>
  assert.ok(Math.abs(value - want) <= off, `${what}: ${value}, not ${want}`);

test("a pendulum swings to the other side and back up, at its length", async () => {
  const w = await jointWorld([0, 600], [{ "$entityAdd": "ball", translation: [100, 0] }], [{ "$jointAdd": "rope", restLength: 100 }]);
  try {
    let left = 0, fast = 0, highest = Infinity;
    for (let i = 0; i < 600; i++) {
      await w.step(1);
      const x = await w.get("ball", "tx"), y = await w.get("ball", "ty");
      about(Math.hypot(x, y), 100, 0.01, "its length");
      left = Math.min(left, x);
      fast = Math.max(fast, Math.hypot(await w.get("ball", "vx"), await w.get("ball", "vy")));
      if (i > 400) highest = Math.min(highest, y);
    }
    about(left, -100, 1, "how far it swings");
    about(highest, 0, 3, "how high it gets after a while");
    about(fast, Math.sqrt(2 * 600 * 100), 5, "its top speed");
  } finally {
    w.destroy();
  }
});

test("a body that hangs still has no speed, and falls from there when it is cut", async () => {
  const w = await jointWorld([0, 600], [{ "$entityAdd": "ball", translation: [0, 100] }], [{ "$jointAdd": "rope", restLength: 100 }]);
  try {
    await w.step(60);
    about(await w.get("ball", "ty"), 100, 0.01, "where it hangs");
    about(await w.get("ball", "vy"), 0, 0.01, "its speed");
    await w.run({ "$jointRemove": "rope" });
    await w.step(1);
    about(await w.get("ball", "ty"), 100.17, 0.1, "where it is a step later");
  } finally {
    w.destroy();
  }
});

test("a long chain with a heavy end comes to rest at its length", async () => {
  const links = Array.from({ length: 20 }, (_, i) => i);
  const w = await jointWorld([0, 600],
    links.map(i => ({ "$entityAdd": "c" + i, translation: [0, (i + 1) * 20], mass: i === 19 ? 100 : 1 })),
    links.map(i => ({ "$jointAdd": "j" + i, a: i ? "c" + (i - 1) : "pin", b: "c" + i, restLength: 20 })));
  try {
    await w.run({ "$entityUpdate": "c19", vx: 100 });
    for (const i of links) await w.run({ "$entityUpdate": "c" + i, damping: 0.05 });
    await w.step(900);
    about(await w.get("c19", "ty"), 400, 0.5, "its end");
    about(await w.get("c19", "vy"), 0, 0.5, "the speed of its end");
  } finally {
    w.destroy();
  }
});

test("a joint holds its anchors where the entities are: turned, on a parent, and in depth", async () => {
  const hinge = { "$jointAdd": "j", type: "hinge" };
  const at = async (entities: Record<string, unknown>[], joint: Record<string, unknown>, gravity = [0, 0]) => {
    const w = await jointWorld(gravity, entities, [joint]);
    try {
      await w.step(5);
      return Promise.all(["tx", "ty", "tz"].map(async p => Math.round(await w.get("ball", p) * 10) / 10));
    } finally {
      w.destroy();
    }
  };
  // The right end of a bar that is turned down is below its middle
  const bar = { "$entityAdd": "bar", fixed: true, scale: [100, 10], angle: 90 };
  assert.deepEqual(await at([bar, { "$entityAdd": "ball", translation: [200, 200] }], { ...hinge, a: "bar", anchorA: [100, 5] }), [45, 50, 0]);

  const arm = { "$entityAdd": "arm", type: "pivot", translation: [300, 300], physics: false };
  const hand = { "$entityAdd": "hand", parent: "arm", physics: false };
  assert.deepEqual(await at([arm, hand, { "$entityAdd": "ball", translation: [200, 200] }], { ...hinge, a: "hand" }), [300, 300, 0]);

  const box = { "$entityAdd": "box", fixed: true, scale: [10, 10, 10] };
  const far = { "$entityAdd": "ball", translation: [0, 0, 200], scale: [10, 10, 10] };
  assert.deepEqual(await at([box, far], { "$jointAdd": "j", a: "box", restLength: 100 }, [0, 0, 0]), [0, 0, 100]);

  // Flat entities are held in the plane, and stay on the layer they are drawn on
  assert.deepEqual(await at([{ "$entityAdd": "ball", translation: [0, 200, 7] }], { "$jointAdd": "j", restLength: 100 }), [0, 100, 7]);
});

test("a joint without a length keeps its anchors as far apart as they are", async () => {
  const w = await jointWorld([0, 0], [{ "$entityAdd": "ball", translation: [0, 100] }], [{ "$jointAdd": "j", anchorA: [0, 40] }]);
  try {
    await w.step(5);
    about(await w.get("ball", "ty"), 100, 0.01, "where it was put");
  } finally {
    w.destroy();
  }
});

test("a hinge turns its body back to its limit", async () => {
  const w = await jointWorld([0, 0], [{ "$entityAdd": "ball", angle: 120 }], [{ "$jointAdd": "j", type: "hinge", minAngle: -30, maxAngle: 30 }]);
  try {
    await w.step(5);
    about(await w.get("ball", "angle"), 30, 0.01, "its angle");
    const rotation = await w.run({ "$entityGet": "ball", prop: "rotation" });
    assert.ok(Array.isArray(rotation));
    about(Math.hypot(...rotation), 1, 1e-4, "the size of its rotation");
  } finally {
    w.destroy();
  }
});

test("a joint wakes a sleeping body it has to move, and lets it sleep otherwise", () => {
  const store = new EntityStore(4);
  const add = (id: string, y: number, fixed: boolean) =>
    store.add(id, "quad", "all", [], undefined, { translation: [0, y, 0], scale: [10, 10, 0], physics: true, fixed });
  const pin = add("pin", 0, true), ball = add("ball", 100, false);
  const joint: Constraint = { id: "j", type: "distance", entityA: "pin", entityB: "ball", restLength: 100, stiffness: 0, damping: 0, minAngle: NaN, maxAngle: NaN };
  const step = (times: number) => {
    for (let i = 0; i < times; i++) physicsStep(store, { gravity: [0, 0], damping: 0, bounds: null }, 1 / 60, [joint]);
  };
  const asleep = () => (store.data[ball * STRIDE + F_FLAGS] & FLAG_SLEEPING) !== 0;
  step(200);
  assert.ok(asleep(), "it rests");
  store.data[pin * STRIDE + F_TY] = -50;
  store.invalidateWorldTransform(pin);
  step(1);
  assert.ok(!asleep(), "it is pulled along");
  about(store.data[ball * STRIDE + F_TY], 50, 0.01, "where it is pulled to");
});

test("destroying the resolver stops its worlds' loops", async () => {
  const r = physicsResolver();
  const { y } = await world(r, true);
  await new Promise(done => setTimeout(done, 60));
  const moving = await y();
  assert.ok(moving > 100, "the loop was running");

  r.destroy();
  const stopped = await y();
  await new Promise(done => setTimeout(done, 60));
  assert.equal(await y(), stopped);
});
