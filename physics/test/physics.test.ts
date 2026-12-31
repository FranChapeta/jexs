import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createResolver, coreNodes, childContext, runJobs, type Context, type WorkerLike, type TaskWorkerLike } from "@jexs/core";
import { detectCollision } from "../src/collision.js";
import { wakeAround } from "../src/sleep.js";
import { box as boxShape, car, collider, file, WHEELS } from "./models.js";
import { EntityNode, PhysicsNode, CollisionNode, JointNode, MeshNode, EntityStore, STRIDE, F_TX, F_TY, F_TZ, F_SX, F_QX, F_CR, F_FLAGS, MOTION, M_VX, M_VY, M_VZ, M_WX, M_WY, M_WZ, LOCAL, FLAG_SLEEPING, FLAG_VISIBLE, sortSlots, physicsStep, applyImpulse, wakeBody, physicsJob, buildMeshEntry, type PhysicsConfig, type Constraint } from "../src/index.js";

const physicsResolver = () =>
  createResolver([...coreNodes(), new EntityNode(), new PhysicsNode(), new CollisionNode(), new JointNode(), new MeshNode()]);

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

test("a ray passes through a light and a pivot, unless it is a body", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    const hits = async () =>
      (await r({ "$physicsRaycast": true, from: [0, 0.5, 0.5], dir: [1, 0, 0] }, context) as { id: string }[]).map(({ id }) => id);
    await r({ "$entityInit": "#game" }, context);
    await r({ "$entityAdd": "lamp", type: "light", translation: [2, 0, 0], scale: [1, 1, 1] }, context);
    await r({ "$entityAdd": "arm", type: "pivot", translation: [4, 0.5, 0.5] }, context);
    await r({ "$entityAdd": "wall", translation: [6, 0, 0], scale: [1, 1, 1] }, context);
    assert.deepEqual(await hits(), ["wall"]);
    await r({ "$entityUpdate": "arm", physics: true }, context);
    assert.deepEqual(await hits(), ["arm", "wall"]);
  } finally {
    r.destroy();
  }
});

test("an entity is hidden by what is nearer, with no bias, unless told", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    const read = (id: string) => Promise.all(["depthTest", "depthBias"].map(prop => r({ "$entityGet": id, prop }, context)));
    await r({ "$entityInit": "#game" }, context);
    await r({ "$entityAdd": "plain" }, context);
    await r({ "$entityAdd": "marker", depthTest: false, depthBias: -1 }, context);
    assert.deepEqual([await read("plain"), await read("marker")], [[true, 0], [false, -1]]);
    await r({ "$entityUpdate": "marker", depthTest: true, depthBias: 2 }, context);
    assert.deepEqual(await read("marker"), [true, 2]);
  } finally {
    r.destroy();
  }
});

test("an outline has what was left out filled in, and can be told apart from none", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    const outline = async (value?: unknown) => {
      if (value !== undefined) await r({ "$entityUpdate": "a", outline: value }, context);
      return r({ "$entityGet": "a", prop: "outline" }, context);
    };
    await r({ "$entityInit": "#game" }, context);
    await r({ "$entityAdd": "a", outline: { color: [1, 0.5, 0] } }, context);
    assert.deepEqual(await outline(), { color: [1, 0.5, 0, 1], width: 3, depthTest: true });
    assert.deepEqual(await outline({ width: 2, depthTest: false }), { color: [1, 1, 1, 1], width: 2, depthTest: false });
    assert.equal(await outline(false), false);
    assert.deepEqual(await outline(true), { color: [1, 1, 1, 1], width: 3, depthTest: true });
    assert.equal(await outline(null), null);
  } finally {
    r.destroy();
  }
});

test("null takes a look off an entity", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    const look = { texture: "wood", normalMap: "bumps", normalScale: 2, alphaCutoff: 0.5, doubleSided: true, shader: "waves", mesh: "tree" };
    const read = () => Promise.all(Object.keys(look).map(prop => r({ "$entityGet": "a", prop }, context)));
    await r({ "$entityInit": "#game" }, context);
    await r({ "$entityAdd": "a", ...look, castShadow: false }, context);
    assert.deepEqual(await read(), Object.values(look));
    const nothing = Object.fromEntries(Object.keys(look).map(prop => [prop, null]));
    await r({ "$entityUpdate": "a", ...nothing, castShadow: null }, context);
    const cleared = [null, null, 1, null, null, null, null];
    assert.deepEqual(await read(), cleared);
    await r({ "$entityAdd": "a", ...nothing, castShadow: null }, context);
    assert.deepEqual(await read(), cleared);
    assert.equal(EntityNode.getStore(context, undefined).meta[0]?.castShadow, undefined);
  } finally {
    r.destroy();
  }
});

test("a ray hits a turned box where it is turned to", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    const distances = async (from: number[], dir: number[]) =>
      (await r({ "$physicsRaycast": true, from, dir }, context) as { distance: number }[]).map(h => Math.round(h.distance * 1e4) / 1e4);
    await r({ "$entityInit": "#game" }, context);
    await r({ "$entityAdd": "wall", translation: [0, -2], scale: [400, 4], angle: 90 }, context);
    for (const y of [-180, 0, 180]) assert.deepEqual(await distances([0, y], [1, 0]), [198], `at ${y}`);
    assert.deepEqual(await distances([20, -100], [0, 1]), []);
    // Tilted, its top is met higher up the further along it.
    await r({ "$entityUpdate": "wall", translation: [-200, -200, -2], scale: [400, 400, 4], angle: 0, ry: 45 }, context);
    const [low, middle, high] = await Promise.all([100, 0, -100].map(x => distances([x, 0, 500], [0, 0, -1])));
    assert.ok(Math.abs(middle[0] - (500 - Math.SQRT2 * 2)) < 2e-4);
    assert.ok(Math.abs(low[0] - middle[0] - 100) < 2e-4 && Math.abs(middle[0] - high[0] - 100) < 2e-4);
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

test("castShadow is on, off or \"only\", and left for the renderer to choose when not given", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    await r({ "$entityInit": "#game" }, context);
    const store = EntityNode.getStore(context);
    const cast = () => store.meta[store.slot("a")]?.castShadow;
    await r({ "$entityAdd": "a" }, context);
    assert.equal(cast(), undefined);
    await r({ "$entityUpdate": "a", castShadow: false }, context);
    assert.equal(cast(), false);
    await r({ "$entityUpdate": "a", castShadow: "only" }, context);
    assert.equal(cast(), "only");
    await r({ "$entityAdd": "a", castShadow: "only" }, context);
    assert.equal(cast(), "only");
    await r({ "$entityAdd": "a", castShadow: true }, context);
    assert.equal(cast(), true);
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
});

test("a mesh's bounds are worked out from its positions when left out", () => {
  const { bounds } = buildMeshEntry({ positions: [0, -2, 0, 1, 0, 5, 0, 1, 0] });
  assert.deepEqual(bounds, { min: [0, -2, 0], max: [1, 1, 5] });
});

test("registering a mesh without positions says what is missing, unless its id is registered already", async () => {
  const r = createResolver([...coreNodes(), new EntityNode(), new MeshNode()]);
  try {
    const context: Context = {};
    await r({ "$entityInit": "#game" }, context);
    await assert.rejects(async () => r({ "$meshRegister": "rock", bounds: { min: [0, 0, 0], max: [1, 1, 1] } }, context), /A mesh needs `positions`/);
    assert.equal(await r({ "$meshRegister": "rock", positions: [0, 0, 0, 1, 0, 0, 0, 1, 0] }, context), "rock");
    assert.equal(await r({ "$meshRegister": "rock" }, context), "rock");
  } finally {
    r.destroy();
  }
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
    const at = async () => (await get("ship", "translation") as number[]).map(v => Math.round(v * 1e4) / 1e4 + 0);
    assert.deepEqual(await at(), [98, 50, 0]);
    await r({ "$entityUpdate": "ship", translation: [0, 0, 0] }, context);
    await step(1);
    assert.deepEqual(await at(), [2, 1, 0]);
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

test("entities are listed by group, by type and by both, whole or one property of each", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    const list = async (step: Record<string, unknown>) => (await r({ ...step, prop: "id" }, context) as string[]).sort();
    await r({ "$entityInit": "#game" }, context);
    await r({ "$entityAdd": "a", group: "enemies", type: "sphere", hp: 3 }, context);
    await r({ "$entityAdd": "b", group: "enemies", type: "light" }, context);
    await r({ "$entityAdd": "c", type: "light" }, context);
    assert.deepEqual(await list({ "$entityList": "enemies" }), ["a", "b"]);
    assert.deepEqual(await list({ "$entityList": true, type: "light" }), ["b", "c"]);
    assert.deepEqual(await list({ "$entityList": "enemies", type: "light" }), ["b"]);
    assert.deepEqual(await list({ "$entityList": true }), ["a", "b", "c"]);
    assert.deepEqual(await list({ "$entityList": "friends" }), []);
    assert.deepEqual(await r({ "$entityList": "enemies", type: "sphere", prop: "hp" }, context), [3]);
    assert.deepEqual(await r({ "$entityList": "enemies", type: "sphere" }, context), [await r({ "$entityGet": "a" }, context)]);

    await r({ "$entityUpdate": "a", group: "friends" }, context);
    assert.deepEqual(await list({ "$entityList": "enemies" }), ["b"]);
    assert.deepEqual(await list({ "$entityList": "friends" }), ["a"]);
    await r({ "$entityClear": true }, context);
    assert.deepEqual(await list({ "$entityList": true, type: "light" }), []);
  } finally {
    r.destroy();
  }
});

test("what is found by group and type is what going through all finds, whatever is added, removed, pooled or regrouped", () => {
  let seed = 5;
  const pick = (count: number) => (seed = (seed * 16807) % 2147483647) % count;
  const store = new EntityStore(), groups = ["a", "b", "c"], types = ["quad", "sphere", "light"] as const;
  const inOrder = (slots: Iterable<number>) => [...slots].sort((a, b) => a - b);
  for (let i = 0; i < 4000; i++) {
    const id = `e${pick(60)}`, slot = store.slot(id), what = pick(slot === -1 ? 1 : 5);
    if (what === 0 && slot === -1) {
      store.add(id, types[pick(3)], groups[pick(3)], [], undefined, {}, pick(2) === 0);
      if (pick(4) === 0) store.setParent(id, `e${pick(60)}`);
    } else if (what === 1) store.remove(id);
    else if (what === 2) store.poolRelease(id);
    else if (what === 3) {
      store.meta[slot]!.group = groups[pick(3)];
      store.repackCollision(slot);
    }
    if (pick(500) === 0) store.clear();

    const all = [...store.idToSlot.values()];
    assert.deepEqual(inOrder(store.findSlots()), inOrder(all));
    for (const group of [undefined, ...groups]) for (const type of [undefined, ...types]) {
      const expected = all.filter(at => (group ?? store.meta[at]!.group) === store.meta[at]!.group && (type ?? store.meta[at]!.type) === store.meta[at]!.type);
      assert.deepEqual(inOrder(store.findSlots(group, type)), inOrder(expected), `${group} ${type}, change ${i}`);
    }
  }
});

test("the nearest entity is found by where it is in the world, and along z when that is given", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    const nearest = async (step: Record<string, unknown>) => {
      const found = await r({ "$entityNearest": "e", x: 0, y: 0, ...step }, context) as { id: string; distance: number } | null;
      return found && [found.id, found.distance];
    };
    await r({ "$entityInit": "#game" }, context);
    await r({ "$entityAdd": "ship", type: "pivot", translation: [100, 0, 0] }, context);
    await r({ "$entityAdd": "gun", type: "pivot", group: "e", parent: "ship", translation: [1, 0, 0] }, context);
    await r({ "$entityAdd": "far", type: "pivot", group: "e", translation: [3, 4, 50] }, context);
    await r({ "$entityAdd": "near", type: "light", group: "e", translation: [-1, 5, -1], scale: [2, 2, 2] }, context);
    assert.deepEqual(await nearest({}), ["far", 5]);
    assert.deepEqual(await nearest({ z: 0 }), ["near", 6]);
    assert.deepEqual(await nearest({ x: 102 }), ["gun", 1]);
    assert.deepEqual(await nearest({ x: 100, "$entityNearest": true }), ["ship", 0]);
    assert.deepEqual(await nearest({ type: "light" }), ["near", 6]);
    assert.equal(await nearest({ type: "mesh" }), null);
  } finally {
    r.destroy();
  }
});

test("how near an entity is goes by its center, whatever it is, turned or attached", async () => {
  const { r, context, get } = await meshWorld();
  try {
    const add = (id: string, fields: object) => r({ "$entityAdd": id, ...fields }, context);
    await r({ "$meshRegister": "post", bounds: { min: [0, 0, 0], max: [2, 4, 2] }, positions: [0, 0, 0, 2, 4, 2, 2, 0, 0] }, context);
    await add("wide", { translation: [100, 0], scale: [100, 100] });
    await add("turned", { translation: [200, 0], scale: [40, 20], angle: 30 });
    await add("post", { type: "mesh", mesh: "post", translation: [10, 0, 0], scale: [1, 2, 1], angle: 90 });
    await add("unknown", { type: "mesh", mesh: "gone", translation: [7, 7, 7] });
    await add("arm", { type: "pivot", translation: [50, 0, 0] });
    await add("hand", { parent: "arm", scale: [10, 10] });
    await add("small", { translation: [109, 9], scale: [2, 2] });
    for (const [id, center] of Object.entries({ wide: [150, 50, 0], turned: [220, 10, 0], post: [6, 1, 1], unknown: [7, 7, 7], arm: [50, 0, 0], hand: [55, 5, 0] })) {
      assert.deepEqual((await get(id, "worldCenter") as number[]).map(Math.round), center, id);
    }

    // Its corner is farther from there than all of the small one
    const { id, distance } = await r({ "$entityNearest": true, x: 150, y: 50 }, context) as { id: string; distance: number };
    assert.deepEqual([id, distance], ["wide", 0]);
    assert.deepEqual(await r({ "$entityList": true, near: { "$entityGet": "small", prop: "worldCenter" }, prop: "id", limit: 3 }, context), ["small", "hand", "wide"]);
  } finally {
    r.destroy();
  }
});

test("entities are found by their properties, with values, ranges, lists and paths", async () => {
  const r = physicsResolver();
  try {
    const context: Context = { low: 5 };
    const find = async (where: unknown, more = {}) => (await r({ "$entityList": true, where, prop: "id", ...more }, context) as string[]).sort().join("");
    await r({ "$entityInit": "#game" }, context);
    await r({ "$entityAdd": "a", group: "e", hp: 5, name: "bob", stats: { armor: 1 }, tags: ["loot", "red"], opacity: 0.1 }, context);
    await r({ "$entityAdd": "b", group: "e", hp: 10, name: "ann", stats: { armor: 2 }, tags: ["red"], visible: false }, context);
    await r({ "$entityAdd": "c", hp: "10", boss: true, mask: ["e"], texture: "wood" }, context);

    assert.equal(await find({ hp: 10 }), "b");
    assert.equal(await find({ hp: { min: { "$var": "low" } } }), "ab");
    assert.equal(await find({ hp: { above: 5 } }), "b");
    assert.equal(await find({ hp: { max: 10 } }), "ab");
    assert.equal(await find({ hp: { min: 5, below: 10 } }), "a");
    assert.equal(await find({ name: { above: "ann" } }), "a");
    assert.equal(await find({ "stats.armor": 2 }), "b");
    assert.equal(await find({ "stats.armor": null }), "c");
    await r({ "$entityMove": "b", translation: [100, 7, 0] }, context);
    await r({ "$entityUpdate": "c", inv: [{ t: "axe", n: 2 }] }, context);
    assert.equal(await find({ "translation.0": { min: 100 } }), "b");
    assert.equal(await find({ "translation.0": 0, "translation.1": { below: 7 } }), "ac");
    assert.equal(await find({ "tags.1": "red" }), "a");
    assert.equal(await find({ "inv.0.t": "axe" }), "c");
    assert.equal(await find({ "translation.3": null }), "abc");
    assert.equal(await find({ tags: { has: "red" } }), "ab");
    assert.equal(await find({ tags: { has: "red" }, hp: { min: 1 }, "stats.armor": { max: 1 } }), "a");
    assert.equal(await find({ mask: { has: "e" } }), "c");
    assert.equal(await find({ boss: true }), "c");
    assert.equal(await find({ visible: false }), "b");
    assert.equal(await find({ texture: null }), "ab");
    assert.equal(await find({ opacity: 0.1 }), "a");
    assert.equal(await find({}), "abc");
    assert.equal(await find({ hp: { min: 1 } }, { "$entityList": "e", limit: 1 }).then(ids => ids.length), 1);

    await assert.rejects(async () => find({ hp: { "$var": "gone" } }), /`hp` is compared with a number, text, true, false or null, not undefined/);
    await assert.rejects(async () => find({ hp: { least: 1 } }), /a range of `min`, `max`, `above` and `below`, not `least`/);
    await assert.rejects(async () => find({ hp: { min: 1, above: 1 } }), /`min` or `above`, not both/);
    await assert.rejects(async () => find({ hp: { has: 1, min: 1 } }), /`has` alone/);
    await assert.rejects(async () => find({ hp: { min: true } }), /between numbers or text, not true/);
    await assert.rejects(async () => find({ "$var": "gone" }), /`where` is a query, \{ field: value \}, not undefined/);
  } finally {
    r.destroy();
  }
});

test("a number of a list is found by its own value, on an attached entity too", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    const find = async (where: unknown) => (await r({ "$entityList": true, where, prop: "id" }, context) as string[]).sort().join("");
    await r({ "$entityInit": "#game" }, context);
    await r({ "$entityAdd": "a", translation: [100.1, 0.2, -3.3], scale: [2, 3, 4], rotation: [0, 0, 0.6, 0.8], color: [0.1, 0.2, 0.3, 0.4], uv: [0.5, 0.6, 0.7, 0.8] }, context);
    await r({ "$entityAdd": "b", parent: "a", translation: [1.1, 5, 6] }, context);
    for (const prop of ["translation", "scale", "rotation", "color", "uv"]) {
      const values = await r({ "$entityGet": "a", prop }, context) as number[];
      for (const [k, value] of values.entries()) assert.match(await find({ [`${prop}.${k}`]: value }), /a/, `${prop}.${k}`);
      assert.equal(await find({ [`${prop}.${values.length}`]: null }), "ab");
    }
    assert.equal(await find({ "translation.0": 1.1 }), "b", "its own place, not that in the world");
    assert.equal(await find({ "translation.0": 100.1 }), "a");
    assert.equal(await find({ "color.3": 0.4 }), "a");
  } finally {
    r.destroy();
  }
});

test("a number is read with the 7 digits that 32 bits keep of it", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    await r({ "$entityInit": "#game" }, context);
    await r({ "$entityAdd": "a" }, context);
    const bits = new Uint32Array(1), number = new Float32Array(bits.buffer);
    const values = [0.1, -0.1, 1.5, 0.0000152587890625, 999999.95, 1234567.5, -9999999, 9999999.5, 123456792, 1e-6, 1e-7, 1e-30, 3e38, 0.00048828125, 2.0000005];
    // Numbers of every size and sign, by their bits
    for (let seed = 1; values.length < 3000;) {
      bits[0] = (seed = seed * 16807 % 2147483647) * 2;
      if (Number.isFinite(number[0])) values.push(number[0]);
      number[0] = (seed % 2000003 - 1000001) / 2 ** (seed % 25);
      values.push(number[0]);
    }
    for (const value of values) {
      await r({ "$entityMove": "a", translation: [value, 0, 0] }, context);
      assert.equal(await r({ "$entityGet": "a", prop: "tx" }, context), Number(Math.fround(value).toPrecision(7)), String(value));
    }
  } finally {
    r.destroy();
  }
});

test("entities near a point are listed from the nearest, as far as asked", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    const ids = (step: Record<string, unknown>) => r({ "$entityList": "e", prop: "id", ...step }, context);
    await r({ "$entityInit": "#game" }, context);
    await r({ "$entityAdd": "ship", type: "pivot", translation: [100, 0, 0] }, context);
    for (const [id, translation, more] of [["far", [0, 9, 0]], ["mid", [3, 4, 50], { hp: 1 }], ["near", [1, 0, 0]], ["gun", [2, 0, 0], { parent: "ship" }]] as const) {
      await r({ "$entityAdd": id, type: "pivot", group: "e", translation, hp: 0, ...more }, context);
    }
    assert.deepEqual(await ids({ near: [0, 0] }), ["near", "mid", "far", "gun"]);
    assert.deepEqual(await ids({ near: [0, 0], within: 5 }), ["near", "mid"]);
    assert.deepEqual(await ids({ near: [0, 0, 0], within: 9 }), ["near", "far"]);
    assert.deepEqual(await ids({ near: [0, 0], limit: 1 }), ["near"]);
    assert.deepEqual(await ids({ near: [0, 0], where: { hp: 0 }, limit: 2 }), ["near", "far"]);
    assert.deepEqual(await ids({ near: [102, 0], within: 0 }), ["gun"]);
    assert.deepEqual(await ids({ "$entityList": true, near: [99, 0], within: 1 }), ["ship"]);
    const [mid] = await r({ "$entityList": "e", near: [0, 0], where: { hp: 1 } }, context) as Record<string, unknown>[];
    assert.deepEqual([mid.id, mid.distance, mid.hp], ["mid", 5, 1]);

    const nearest = async (step: Record<string, unknown>) => (await r({ "$entityNearest": "e", x: 0, y: 0, ...step }, context) as { id: string } | null)?.id;
    assert.equal(await nearest({ where: { hp: 1 } }), "mid");
    assert.equal(await nearest({ within: 1 }), "near");
    assert.equal(await nearest({ within: 0.5 }), undefined);

    await assert.rejects(async () => ids({ within: 5 }), /`within` is how far from `near`, which it needs/);
    await assert.rejects(async () => ids({ near: { "$var": "gone" } }), /Expected a vector of 2 or 3 numbers/);
    await assert.rejects(async () => ids({ near: [0, 0], within: -1 }), /`within` is how far to look/);
    await assert.rejects(async () => ids({ limit: 0 }), /`limit` is how many to give at most/);
  } finally {
    r.destroy();
  }
});

test("an entity that was read is saved with its own fields, and the engine's stay as they are", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    const get = (id: string, prop: string) => r({ "$entityGet": id, prop }, context);
    await r({ "$entityInit": "#game" }, context);
    await r({ "$entityAdd": "h", group: "g", hp: 9, name: "Bess", mine: true }, context);
    await r({ "$setVars": { h: { "$entityGet": "h" } } }, context);
    await r({ "$setVars": { "h.hp": 4, "h.fed": 2, "h.mine": null, "h.translation": [9, 9, 9], "h.vx": 9 } }, context);
    assert.equal(await get("h", "hp"), 9);
    // It moves on after it was read
    await r({ "$entityUpdate": "h", translation: [5, 0, 0], vx: 3 }, context);
    await r({ "$entityUpdate": { "$var": "h" } }, context);
    for (const [prop, value] of Object.entries({ hp: 4, fed: 2, mine: null, name: "Bess", translation: [5, 0, 0], vx: 3 })) assert.deepEqual(await get("h", prop), value, prop);

    // What is given beside it counts over what is in it
    await r({ "$entityUpdate": { "$var": "h" }, hp: 7, translation: [6, 0, 0] }, context);
    assert.deepEqual([await get("h", "hp"), await get("h", "translation")], [7, [6, 0, 0]]);

    // How far away a search found it is no field of its own, unless it has one of that name
    await r({ "$entityUpdate": { "$entityList": "g", near: [0, 0] } }, context);
    assert.equal(await get("h", "distance"), null);
    await r({ "$entityUpdate": "h", distance: 1 }, context);
    await r({ "$setVars": { "h.distance": 2 } }, context);
    await r({ "$entityUpdate": { "$var": "h" } }, context);
    assert.equal(await get("h", "distance"), 2);

    await r({ "$setVars": { "h.visible": false } }, context);
    await assert.rejects(async () => r({ "$entityUpdate": { "$var": "h" } }, context), /give `visible` beside `\$entityUpdate`/);
    await assert.rejects(async () => r({ "$entityUpdate": { hp: 1 } }, context), /not an object without an `id`/);
    // One that is gone, or was never there
    await r({ "$entityRemove": "h" }, context);
    await r({ "$setVars": { h: { id: "h", hp: 1 } } }, context);
    for (const gone of [{ "$var": "h" }, { "$entityGet": "h" }, { "$var": "nothing" }, "h"]) assert.equal(await r({ "$entityUpdate": gone, hp: 1 }, context), null);
    assert.deepEqual(await r({ "$entityList": true }, context), []);
  } finally {
    r.destroy();
  }
});

test("several properties of entities are read as an object, whose own fields can be saved", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    await r({ "$entityInit": "#game" }, context);
    await r({ "$entityAdd": "a", type: "pivot", group: "g", translation: [3, 4, 0], hp: 5, name: "bob" }, context);
    await r({ "$entityAdd": "b", type: "pivot", group: "g", translation: [30, 40, 0], hp: 6 }, context);
    const prop = ["id", "hp", "name", "translation"];
    const a = { id: "a", hp: 5, name: "bob", translation: [3, 4, 0] }, b = { id: "b", hp: 6, name: null, translation: [30, 40, 0] };
    assert.deepEqual(await r({ "$entityGet": "a", prop }, context), a);
    assert.equal(await r({ "$entityGet": "gone", prop }, context), null);
    assert.deepEqual(await r({ "$entityList": "g", prop }, context), [a, b]);
    assert.deepEqual(await r({ "$entityList": "g", prop: [] }, context), [{}, {}]);

    // How far away it is only a search near a point knows
    const near = [0, 0], far = ["id", "distance"];
    assert.deepEqual(await r({ "$entityList": "g", near, prop: far }, context), [{ id: "a", distance: 5 }, { id: "b", distance: 50 }]);
    assert.deepEqual(await r({ "$entityList": "g", near, prop: "distance" }, context), [5, 50]);
    assert.deepEqual(await r({ "$entityList": "g", prop: "distance" }, context), [null, null]);
    assert.deepEqual(await r({ "$entityNearest": "g", x: 0, y: 0, prop: far }, context), { id: "a", distance: 5 });
    assert.equal(await r({ "$entityNearest": "g", x: 0, y: 0, prop: "id" }, context), "a");
    assert.equal(await r({ "$entityNearest": "none", x: 0, y: 0, prop: "id" }, context), null);

    await r({ "$setVars": { p: { "$entityGet": "a", prop: ["id", "hp", "worldX"] } } }, context);
    await r({ "$setVars": { "p.hp": 1 } }, context);
    await r({ "$entityUpdate": { "$var": "p" }, translation: [7, 0, 0] }, context);
    assert.deepEqual(await r({ "$entityGet": "a", prop: ["hp", "name", "worldX"] }, context), { hp: 1, name: "bob", worldX: 7 });
  } finally {
    r.destroy();
  }
});

test("an own field goes before a number of the same short name", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    await r({ "$entityInit": "#game" }, context);
    await r({ "$entityAdd": "a", translation: [3, 0, 0], v: 12, tx: 99 }, context);
    await r({ "$entityAdd": "b", translation: [4, 0, 0] }, context);
    assert.deepEqual(await r({ "$entityGet": "a", prop: ["v", "tx"] }, context), { v: 12, tx: 99 });
    assert.deepEqual(await r({ "$entityGet": "b", prop: ["v", "tx"] }, context), { v: 0, tx: 4 });
    assert.equal(await r({ "$entityGet": "a", prop: "v" }, context), 12);
    assert.deepEqual(await r({ "$entityList": true, where: { v: { above: 10 } }, prop: "id" }, context), ["a"]);
    assert.deepEqual(await r({ "$entityList": true, where: { tx: 4 }, prop: "id" }, context), ["b"]);
  } finally {
    r.destroy();
  }
});

test("an entity keeps many fields of its own, added at once and one by one", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {}, own: Record<string, unknown> = {};
    for (let k = 0; k < 40; k++) own[`f${k}`] = k;
    await r({ "$entityInit": "#game" }, context);
    await r({ "$entityAdd": "a", ...own }, context);
    await r({ "$entityAdd": "b" }, context);
    for (const [key, value] of Object.entries(own)) await r({ "$entityUpdate": "b", [key]: value }, context);
    await r({ "$entityAdd": "c" }, context);
    await r({ "$entityUpdate": { id: "c", ...own } }, context);
    for (const id of ["a", "b", "c"]) {
      const entity = await r({ "$entityGet": id }, context) as Record<string, unknown>;
      for (const [key, value] of Object.entries(own)) assert.equal(entity[key], value, `${key} of ${id}`);
    }
  } finally {
    r.destroy();
  }
});

test("several entities are updated, moved and removed at once, telling the renderer once", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    const all = (prop: string) => Promise.all(["a", "b", "c"].map(id => r({ "$entityGet": id, prop }, context)));
    await r({ "$entityInit": "#game" }, context);
    for (const id of ["a", "b", "c"]) await r({ "$entityAdd": id, group: id === "c" ? "other" : "g", hp: 1, scale: [2, 2] }, context);
    let told = 0;
    EntityNode.getStore(context, undefined).onChange = () => { told++; };

    await r({ "$entityUpdate": ["a", "gone", "c"], visible: false, hp: 5 }, context);
    assert.deepEqual([await all("visible"), await all("hp")], [[false, true, false], [5, 1, 5]]);
    await r({ "$entityUpdate": { "$entityList": "g", prop: "id" }, hp: 6 }, context);
    assert.deepEqual(await all("hp"), [6, 6, 5]);
    await r({ "$entityUpdate": { "$entityList": "g" }, hp: 7 }, context);
    assert.deepEqual(await all("hp"), [7, 7, 5]);
    await r({ "$entityMove": ["b", "gone", "c"], translation: [3, 4], angle: 90 }, context);
    assert.deepEqual([await all("translation"), await all("angle")], [[[0, 0, 0], [3, 4, 0], [3, 4, 0]], [0, 90, 90]]);
    assert.equal(told, 4);
    await r({ "$entityUpdate": [], hp: 0 }, context);
    await r({ "$entityMove": [], angle: 0 }, context);
    assert.equal(told, 4);

    await r({ "$entityRemove": ["a", "gone", "c"] }, context);
    assert.deepEqual(await r({ "$entityList": true, prop: "id" }, context), ["b"]);
    assert.equal(told, 5);
  } finally {
    r.destroy();
  }
});

test("only the groups of bodies count toward the 32 there can be", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    await r({ "$entityInit": "#game" }, context);
    for (let i = 0; i < 40; i++) await r({ "$entityAdd": `e${i}`, group: `g${i}`, mask: [`m${i}`] }, context);
    assert.deepEqual(await r({ "$entityList": "g39", prop: "id" }, context), ["e39"]);

    // One that becomes a body meets what its mask says
    await r({ "$physicsInit": true, gravity: [0, 0, 0], start: false }, context);
    await r({ "$entityUpdate": "e38", mask: ["g39"], physics: true }, context);
    await r({ "$entityUpdate": "e39", mask: ["g38"], physics: true }, context);
    assert.equal(await r({ "$physicsStep": true, dt: 0.01 }, context), 1);
    await assert.rejects(async () => {
      for (let i = 0; i < 38; i++) await r({ "$entityUpdate": `e${i}`, physics: true }, context);
    }, /exceeded 32 collision groups/);
  } finally {
    r.destroy();
  }
});

test("a body collides with everything unless it has a mask, and both have to allow it", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    await r({ "$entityInit": "#game" }, context);
    await r({ "$physicsInit": true, gravity: [0, 0, 0], start: false }, context);
    for (const id of ["a", "b"]) await r({ "$entityAdd": id, group: id, physics: true, trigger: true, scale: [10, 10] }, context);
    assert.equal(await r({ "$entityGet": "a", prop: "mask" }, context), null);
    for (const [a, b, contacts] of [
      [null, null, 1], [["b"], null, 1], [null, ["a"], 1], [["b"], ["a"], 1], [["b", "c"], ["a"], 1],
      [["b"], ["c"], 0], [["c"], ["a"], 0], [["a"], null, 0], [[], null, 0], [null, [], 0], [["b"], [], 0],
    ]) {
      await r({ "$entityUpdate": "a", mask: a }, context);
      await r({ "$entityUpdate": "b", mask: b }, context);
      for (const fixed of [false, true]) {
        await r({ "$entityUpdate": "b", fixed }, context);
        assert.equal(await r({ "$physicsStep": true, dt: 0.01 }, context), contacts, JSON.stringify({ a, b, fixed }));
      }
    }
  } finally {
    r.destroy();
  }
});

test("a worker goes by the masks of both bodies too, and by those given since", async (t) => {
  const walls = ["open", "shut", "none"], lane = (i: number) => ({ translation: [0, i * 100], vx: 300 });
  const { tick, both, store, other } = await threadedWorld(t, { gravity: [0, 0] }, [
    ...[undefined, ["shot"], ["others"]].map((mask, i) => box(walls[i], { fixed: true, group: "wall", ...(mask && { mask }), translation: [200, i * 100] })),
    ...walls.map((id, i) => box(`to-${id}`, { group: "shot", ...lane(i) })),
  ]);
  const x = (from: EntityStore, id: string) => from.rows[from.slot(id) * STRIDE + F_TX];
  for (let i = 0; i < 90; i++) await tick();
  assert.notEqual(store.disturbed, null, "a worker steps it");
  for (const from of [store, other]) {
    for (const id of ["to-open", "to-shut"]) assert.ok(x(from, id) < 200, `${id} is at ${x(from, id)}, past the wall`);
    assert.ok(x(from, "to-none") > 300, `it is at ${x(from, "to-none")}, stopped by a wall it isn't in the mask of`);
  }
  await both({ "$entityUpdate": "none", mask: null });
  await both({ "$entityUpdate": "to-none", ...lane(2) });
  for (let i = 0; i < 90; i++) await tick();
  for (const from of [store, other]) assert.ok(x(from, "to-none") < 200, `it is at ${x(from, "to-none")}, past the wall`);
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
  const { r, context, add, step, get } = await ccdWorld({ translation: [0, 0, 250], scale: [10, 10, 10], vz: -6000, restitution: 0 });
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
    assert.ok(Math.abs(Number(await get("bullet", "vx")) + 600) < 0.1);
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
      near(await get("bullet", "vx") as number, -120, "how fast it goes back", 1e-4);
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
    near(await get("bullet", "vx") as number, -120, "how fast it goes back", 1e-4);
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
    store.rows.set([0, 0, 0].map(() => random(-spread, spread)), slot * STRIDE);
    store.rows.set([0, 0, 0].map(() => random(4, 20)), slot * STRIDE + F_SX);
    store.rows.set(turn.map(n => n / length), slot * STRIDE + F_QX);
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
    const [x, y, z] = store.rows.subarray(at, at + 3);
    const moved = (by: number) => {
      store.rows.set([x + nx * by, y + ny * by, z + nz * by], at);
      return detectCollision(store, a, b, 0);
    };
    assert.equal(moved(depth + 1e-3), null, `${what} are apart`);
    assert.ok(moved(depth - 1e-2), `${what} still touch`);
    // No other way out is shorter
    for (let j = 0; j < 20; j++) {
      const way = [random(-1, 1), random(-1, 1), random(-1, 1)], by = depth * 0.99 / Math.hypot(...way);
      store.rows.set([x + way[0] * by, y + way[1] * by, z + way[2] * by], at);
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

test("a body added asleep stays where it is until something touches it or takes away what it lies on", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    const get = (id: string, prop: string) => r({ "$entityGet": id, prop }, context);
    const step = async (n: number) => { for (let i = 0; i < n; i++) await r({ "$physicsStep": true }, context); };
    await r({ "$entityInit": "#game" }, context);
    await r({ "$physicsInit": true, gravity: [0, -10, 0], damping: 0, start: false }, context);
    await r({ "$entityAdd": "shelf", type: "quad", translation: [0, 0, 0], scale: [10, 1, 1], physics: true, fixed: true }, context);
    // A little above it, where one that is awake would fall
    for (const [i, id] of ["hit", "left", "told"].entries()) await r({ "$entityAdd": id, type: "quad", translation: [i * 3, 1.005, 0], scale: [1, 1, 1], physics: true, asleep: true }, context);
    await step(60);
    for (const id of ["hit", "left", "told"]) assert.deepEqual([await get(id, "asleep"), await get(id, "ty")], [true, 1.005], id);

    await r({ "$entityUpdate": "told", asleep: false }, context);
    await r({ "$entityAdd": "ball", type: "sphere", translation: [-3, 1.1, 0], scale: [1, 1, 1], vx: 8, physics: true }, context);
    await step(40);
    assert.equal(await get("left", "asleep"), true);
    assert.equal(await get("told", "asleep"), false);
    assert.ok(Number(await get("told", "ty")) < 1.004);
    assert.ok(Number(await get("hit", "tx")) > 0.2);

    await r({ "$entityUpdate": "left", vx: 1, asleep: true }, context);
    await step(10);
    assert.deepEqual([await get("left", "asleep"), await get("left", "vx")], [true, 0]);
    await r({ "$entityRemove": "shelf" }, context);
    await step(10);
    assert.ok(Number(await get("left", "ty")) < 1);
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

test("a body carried by one that turns is as hard to turn as on its own", () => {
  /** What a push at its corner turns a small box by. */
  const strikeBox = (carried: boolean): number[] => {
    const store = new EntityStore();
    const add = (id: string, scale: number[]) => store.add(id, "quad", "all", ["all"], undefined, { translation: [0, 0, 0], scale, physics: true });
    add("wheel", [8, 2, 4]);
    add("box", carried ? [1 / 8, 1 / 2, 1 / 4] : [1, 1, 1]);
    if (carried) store.setParent("box", "wheel");
    store.motion[store.slot("wheel") * MOTION + M_WZ] = 3;
    const box = store.slot("box"), [x, y, z] = store.rows.subarray(box * STRIDE);
    applyImpulse(store, box, 0, 0, 1, [x + 1, y + 1, z + 0.5]);
    return [...store.motion.subarray(box * MOTION + M_WX, box * MOTION + M_WX + 3)];
  };
  const alone = strikeBox(false);
  assert.ok(Math.hypot(...alone) > 1);
  strikeBox(true).forEach((spin, k) => assert.ok(Math.abs(spin - alone[k]) < 1e-9, `${spin} and ${alone[k]} about axis ${k}`));
});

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

// Restarting or destroying a world keeps the shared worker warm for the next
// one; destroying the resolver lets it go.
test("a threaded world started again reuses the physics worker", async (t) => {
  const made: Array<{ terminated: boolean }> = [];
  const makeWorker = () => {
    const w = { terminated: false, onmessage: null, postMessage() {}, terminate() { w.terminated = true; } };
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

/** A physics worker that runs on this thread, in between what else it does. While `gate.shut` its answers wait. */
function makeLocalWorker(gate: { shut: boolean; held: (() => void)[]; sent?: unknown[] } = { shut: false, held: [] }): TaskWorkerLike {
  let receive: (message: unknown) => void = () => {};
  const worker: TaskWorkerLike = {
    onmessage: null,
    postMessage: (message, transfer) => { const data = structuredClone(message, { transfer }); gate.sent?.push(data); setImmediate(() => receive(data)); },
    terminate() {},
  };
  runJobs(physicsJob, (handler) => { receive = handler; }, (reply, transfer) => {
    const answer = (): void => worker.onmessage?.({ data: structuredClone(reply, { transfer }) });
    if (gate.shut) gate.held.push(answer);
    else answer();
  });
  return worker;
}

/** A world a worker steps, whose clock goes on by hand, a step at a `tick`, and the same one without a worker, `other`. */
async function threadedWorld(t: TestContext, init: object, entities: object[]) {
  const gate = { shut: false, held: [] as (() => void)[], sent: [] as unknown[] };
  const threaded = { r: createResolver([...coreNodes(), new EntityNode(), new PhysicsNode(() => makeLocalWorker(gate)), new CollisionNode(), new JointNode(), new MeshNode()]), context: {} as Context };
  const alone = { r: physicsResolver(), context: {} as Context };
  let now = 1000;
  const ticks = new Map<number, (time: number) => void>();
  let ids = 0;
  t.mock.method(globalThis, "setTimeout", (run: (time: number) => void) => { ticks.set(++ids, run); return ids; });
  t.mock.method(globalThis, "clearTimeout", (id: number) => { ticks.delete(id); });
  t.mock.method(Date, "now", () => now);
  const settle = async () => { for (let i = 0; i < 3; i++) await new Promise(done => setImmediate(done)); };
  const both = async (step: object) => { for (const { r, context } of [threaded, alone]) await r(step, context); };
  t.after(() => { threaded.r.destroy(); alone.r.destroy(); });
  for (const { r, context } of [threaded, alone]) await r({ "$entityInit": "#game", shared: r === threaded.r }, context);
  for (const e of entities) await both(e);
  await both({ "$physicsInit": true, ...init });
  /** Go on by a step's time. */
  const tick = () => wait(1000 / 60 + 1e-6);
  /** Go on by a frame of so many ms. */
  const wait = async (ms: number) => {
    now += ms;
    const due = [...ticks.values()];
    ticks.clear();
    for (const run of due) run(now);
    await settle();
  };
  const store = EntityNode.getStore(threaded.context, undefined);
  return { threaded, both, tick, wait, gate, store, other: EntityNode.getStore(alone.context, undefined) };
}

/** Wait until `check` is true, for two seconds at most. */
async function until(check: () => unknown, what: string): Promise<void> {
  for (const end = Date.now() + 2000; !(await check());) {
    assert.ok(Date.now() < end, what);
    await new Promise(done => setTimeout(done, 5));
  }
}

test("a threaded world runs its collision handlers, which can remove what they hit", async (t) => {
  const r = createResolver([...coreNodes(), new EntityNode(), new PhysicsNode(() => makeLocalWorker()), new CollisionNode()]);
  try {
    const context: Context = { hits: [] };
    await r({ "$entityInit": "#game", shared: true }, context);
    // Each bullet flies into a wall of its own, and the ones removed first move the others' slots
    for (let i = 0; i < 6; i++) {
      await r({ "$entityAdd": `bullet${i}`, group: "bullet", mask: ["wall"], physics: true, translation: [0, i * 100], scale: [10, 10], vx: 600 - i * 60 }, context);
      await r({ "$entityAdd": `wall${i}`, group: "wall", mask: ["bullet"], physics: true, fixed: true, translation: [40, i * 100], scale: [10, 10] }, context);
    }
    await r({ "$physicsInit": true, gravity: [0, 0] }, context);
    await r({ "$collisionOn": true, groups: ["bullet", "wall"], do: [
      { "$push": [{ "$var": "hits" }, { "$concat": [{ "$var": "collisionA" }, " ", { "$var": "collisionB" }] }] },
      { "$entityRemove": { "$var": "collisionA" } },
      { "$entityRemove": { "$var": "collisionB" } },
    ] }, context);
    const store = EntityNode.getStore(context, undefined);
    await until(() => store.count === 0, "every bullet and its wall are gone");
    assert.deepEqual([...new Set(context.hits as string[])].sort(), [0, 1, 2, 3, 4, 5].map(i => `bullet${i} wall${i}`));
  } finally {
    r.destroy();
  }
});

/** What a store has of a body that a step changes. */
const readBody = (store: EntityStore, id: string): number[] => {
  const slot = store.slot(id);
  const read = (field: number) => store.rows[slot * STRIDE + field];
  return [read(F_TX), read(F_TY), read(F_QX + 2), ...[M_VX, M_VY, M_WZ].map(field => store.motion[slot * MOTION + field]), read(F_FLAGS)];
};

const box = (id: string, more: object = {}) => ({ "$entityAdd": id, physics: true, scale: [40, 40], friction: 0.5, ...more });
const ground = box("ground", { fixed: true, translation: [-500, 100], scale: [1000, 40] });

test("a threaded world does what one on this thread does, when it does", async (t) => {
  const { tick, store, other } = await threadedWorld(t, { gravity: [0, 980] }, [
    ground, ...[0, 1, 2, 3].map(i => box(`box${i}`, { translation: [i * 15, 40 - i * 60], spinZ: 90 * i })),
  ]);
  const ids = ["box0", "box1", "box2", "box3"], read = (from: EntityStore) => ids.map(id => readBody(from, id));
  await tick();
  for (let i = 0; i < 150; i++) {
    await tick();
    assert.deepEqual(read(store), read(other), `after ${i + 2} steps`);
  }
});

test("a worker meets a fixed body where it was moved to since, and no longer where it was", async (t) => {
  const { tick, both, store, other } = await threadedWorld(t, { gravity: [0, 0] }, [
    box("wall", { fixed: true, translation: [300, 0] }), box("gate", { fixed: true, translation: [300, 200] }),
    box("stopped", { translation: [0, 200], vx: 300 }), box("free", { translation: [0, 0], vx: 300 }),
  ]);
  for (let i = 0; i < 10; i++) await tick();
  assert.notEqual(store.disturbed, null, "a worker steps it");
  await both({ "$entityUpdate": "wall", translation: [200, 200] });
  await both({ "$entityUpdate": "gate", trigger: true });
  for (let i = 0; i < 90; i++) await tick();
  for (const from of [store, other]) {
    const x = (id: string) => from.rows[from.slot(id) * STRIDE + F_TX];
    assert.ok(x("stopped") < 161, `it is at ${x("stopped")}, past the wall`);
    assert.ok(x("free") > 400, `it is at ${x("free")}, stopped by nothing`);
  }
});

test("a threaded world carries what is attached as one on this thread does", async (t) => {
  for (const drawn3d of [false, true]) {
    const { tick, threaded: { r, context }, store, other } = await threadedWorld(t, { gravity: [0, 980] }, [
      ground,
      // A body with a shield that is part of it, one with a mass of its own, and what is attached to that
      box("knight", { translation: [0, 0], spinZ: 200, vx: 120 }),
      box("shield", { parent: "knight", fixed: true, translation: [1, 0], scale: [1, 1] }),
      box("flail", { parent: "knight", mass: 0.2, translation: [-2, 0], scale: [0.5, 0.5], angle: 20 }),
      box("spike", { parent: "flail", fixed: true, translation: [0, 1], scale: [1, 0.5] }),
      // Bodies that hang from what isn't one, a pivot and one that is turned
      { "$entityAdd": "arm", type: "pivot", translation: [200, 0], angle: 30 },
      box("bell", { parent: "arm", translation: [10, 0], scale: [30, 30] }),
      { "$entityAdd": "frame", translation: [300, -40], scale: [2, 2], angle: -40 },
      box("picture", { parent: "frame", translation: [3, 0], scale: [15, 15] }),
      ...[0, 1, 2].map(i => box(`box${i}`, { translation: [60 + i * 45, 50 - i * 30] })),
    ]);
    store.drawn3d = other.drawn3d = drawn3d;
    await tick();
    for (let i = 0; i < 90; i++) {
      await tick();
      for (const id of other.idToSlot.keys()) assert.deepEqual(readBody(store, id), readBody(other, id), `${id} after ${i + 2} steps`);
      for (const id of ["shield", "spike", "bell"]) {
        assert.deepEqual(store.rows.slice(store.slot(id) * STRIDE, store.slot(id) * STRIDE + F_CR), other.rows.slice(other.slot(id) * STRIDE, other.slot(id) * STRIDE + F_CR), `where ${id} is`);
      }
    }
    assert.notEqual(store.disturbed, null, "a worker steps it");
    await r({ "$entityRemove": "knight" }, context);
    for (let i = 0; i < 3; i++) await tick();
    assert.deepEqual(["knight", "shield", "flail", "spike"].map(id => store.slot(id)), [-1, -1, -1, -1]);
    t.mock.restoreAll();
  }
});

test("a threaded world collides with meshes as one on this thread does, and is sent each once", async (t) => {
  // A bumpy ground of 8 by 8 squares, in the middle of a file that has more in it
  const file = new Float32Array(100_000), at = (x: number, y: number): number => y * 9 + x, indices: number[] = [];
  const positions = file.subarray(5000, 5000 + 81 * 3);
  for (let y = 0; y < 9; y++) for (let x = 0; x < 9; x++) positions.set([x, y, Math.sin(x * 2) * Math.cos(y * 1.5) * 0.4], at(x, y) * 3);
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) indices.push(at(x, y), at(x + 1, y), at(x, y + 1), at(x + 1, y), at(x + 1, y + 1), at(x, y + 1));
  // Four faces around a point that isn't the middle of its box
  const gem = { positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]), indices: new Uint16Array([0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3]) };
  const { tick, both, gate, store, other } = await threadedWorld(t, { gravity: [0, 0, -10] }, []);
  for (const from of [store, other]) {
    from.drawn3d = true;
    from.meshes.set("ground", buildMeshEntry({ positions, indices: new Uint32Array(indices) }));
    from.meshes.set("gem", buildMeshEntry(gem));
    from.meshes.set("picture", buildMeshEntry(gem));
  }
  const add = (id: string, x: number, y: number, z: number, more: object = {}) =>
    both({ "$entityAdd": id, type: "sphere", physics: true, translation: [x, y, z], scale: [0.6, 0.6, 0.6], ...more });
  await add("ground", 0, 0, 0, { type: "mesh", mesh: "ground", fixed: true, scale: [1, 1, 1] });
  await add("ball", 2, 2, 1.5, { vx: 2 });
  await add("fast", 5, 5, 6, { vz: -60 });
  await add("crate", 4, 3, 1.5, { type: "quad", rotation: [0.2, 0.1, 0, 0.97] });
  await add("gem", 6, 2, 1.5, { type: "mesh", mesh: "gem", scale: [1, 1, 1], spinX: 90 });
  await add("rock", 2, 5, 1.5, { mesh: "picture", scale: [0.8, 0.8, 0.8] });
  await add("cart", 6, 6, 1.5, { type: "quad" });
  await add("horn", 0, 0, 1, { type: "mesh", mesh: "gem", parent: "cart", fixed: true, scale: [0.5, 0.5, 0.5] });
  await both({ "$entityAdd": "sign", type: "mesh", mesh: "picture", parent: "cart" });
  const same = async (steps: number, when: string) => {
    for (let i = 0; i < steps; i++) {
      await tick();
      for (const id of other.idToSlot.keys()) {
        const read = (from: EntityStore) => [
          ...[F_TX, F_TY, F_TZ, F_QX, F_QX + 1, F_QX + 2, F_QX + 3].map(f => from.rows[from.slot(id) * STRIDE + f]),
          ...[M_WX, M_WY, M_WZ].map(f => from.motion[from.slot(id) * MOTION + f]),
        ];
        assert.deepEqual(read(store), read(other), `${id}, ${when}, step ${i}`);
      }
    }
  };
  await tick();
  await same(150, "as they fall");
  assert.notEqual(store.disturbed, null, "a worker steps it");
  assert.ok(store.rows[store.slot("ball") * STRIDE + F_TZ] > -1, "the ground holds them");
  assert.equal(store.meshes.get("ground")?.bvh, undefined, "this thread builds nothing to collide with");

  // One whose mesh is loaded only now, which is what isn't there until then
  await add("late", 4, 6, 3, { type: "mesh", mesh: "late" });
  await both({ "$entityUpdate": "sign", physics: true, fixed: true });
  await tick(); await tick();
  for (const from of [store, other]) from.meshes.set("late", buildMeshEntry(gem));

  const sent = gate.sent.flatMap(message => (message as { data?: { meshes?: [number, { positions: Float32Array }][] } }).data?.meshes ?? []);
  assert.deepEqual(sent.map(([, { positions }]) => positions.length), [81 * 3, 12, 0, 12], "each once, and the picture's triangles when it becomes a body");
  assert.ok(sent.every(([, { positions }]) => positions.byteLength === positions.buffer.byteLength), "without the file they are from");
  await tick(); await tick();
  const last = gate.sent.flatMap(message => (message as { data?: { meshes?: unknown[] } }).data?.meshes ?? []);
  assert.equal(last.length, 5, "and the one that came late");

  for (const from of [store, other]) from.meshes.delete("ground");
  // Where the ground was modeled there is a box of its scale now, which this one isn't over
  await add("last", 4, 4, 1.5);
  for (let i = 0; i < 90; i++) await tick();
  for (const from of [store, other]) assert.ok(from.rows[from.slot("last") * STRIDE + F_TZ] < -3, "nothing is there anymore");
  const gone = gate.sent.flatMap(message => (message as { data?: { meshes?: [number, unknown][] } }).data?.meshes ?? []).slice(5);
  assert.deepEqual(gone, [[store.meshIndex[store.slot("ground")], null]], "that it is gone, once");
});

test("a threaded world sends only what physics needs, and does what one on this thread does", async (t) => {
  const sign = (id: string, more: object = {}) => ({ "$entityAdd": id, translation: [0, 0], scale: [10, 10], ...more });
  const { tick, both, gate, store, other } = await threadedWorld(t, { gravity: [0, 300] }, [
    // Between things physics has nothing to do with: a pile, a shelf on a cart that isn't a body, and a lamp that hangs from a hook that isn't one
    sign("sky"), box("floor", { fixed: true, translation: [0, 100], scale: [400, 20] }),
    ...Array.from({ length: 6 }, (_, i) => [box(`crate${i}`, { translation: [100 + i, 80 - i * 21], scale: [20, 20] }), sign(`tree${i}`)]).flat(),
    sign("cart", { translation: [200, 50] }), box("shelf", { parent: "cart", fixed: true, translation: [0, 0], scale: [40, 5] }), sign("flag", { parent: "crate3" }),
    box("ball", { translation: [210, 20], scale: [8, 8] }),
    sign("hook", { translation: [300, 0] }), box("lamp", { translation: [330, 0], mask: [] }),
  ]);
  await both({ "$jointAdd": "rope", type: "distance", a: "hook", b: "lamp" });
  const same = async (steps: number, when: string) => {
    for (let i = 0; i < steps; i++) {
      await tick();
      for (const id of other.idToSlot.keys()) {
        const read = (from: EntityStore) => readBody(from, id);
        assert.deepEqual(read(store), read(other), `${id}, ${when}, step ${i}`);
      }
    }
  };
  const countSent = () => (gate.sent.at(-1) as { data: { count: number } }).data.count;
  await tick();
  await same(60, "as they fall");
  assert.equal(countSent(), 12, "10 bodies, the cart and the hook");

  await both({ "$entityRemove": "tree2" });
  await both({ "$entityUpdate": "sky", x: 5 });
  await both(sign("cloud"));
  await same(30, "with other scenery");
  assert.equal(countSent(), 12);

  // One that is no longer a body, and one that becomes one
  await both({ "$entityUpdate": "ball", physics: false });
  await tick(); await tick();
  assert.equal(countSent(), 11);
  await both({ "$entityUpdate": "tree0", physics: true, translation: [0, 0] });
  await tick(); await tick();
  assert.equal(countSent(), 12);
  assert.ok(store.motion[store.slot("tree0") * MOTION + M_VY] > 0, "it falls");
});

test("a threaded world holds joints as one on this thread does", async (t) => {
  const joint = (id: string, type: string, a: string, b: string, more: object = {}) => ({ "$jointAdd": id, type, a, b, ...more });
  const still = (id: string, x: number) => box(id, { fixed: true, mask: [], translation: [x, 0], scale: [10, 10] });
  const free = (id: string, x: number, y: number, more: object = {}) => box(id, { mask: [], translation: [x, y], scale: [20, 20], ...more });
  const { tick, both, store, other } = await threadedWorld(t, { gravity: [0, 980], damping: 0.02 }, [
    still("a", 0), ...[1, 2, 3].map(i => free(`link${i}`, i * 25, 0)),
    still("b", 200), free("weight", 200, 80), still("c", 300), free("door", 330, 0),
    still("d", 500), free("cart", 480, 40), free("hook", 1, 0, { parent: "cart", fixed: true, scale: [0.2, 0.2] }), free("load", 520, 60),
  ]);
  for (const j of [
    joint("r1", "distance", "a", "link1"), joint("r2", "ball", "link1", "link2"), joint("r3", "distance", "link2", "link3", { restLength: 30 }),
    joint("s", "spring", "b", "weight", { restLength: 40 }), joint("h", "hinge", "c", "door", { anchorA: [5, 5], anchorB: [-10, 10], minAngle: -20, maxAngle: 40 }),
    joint("t", "distance", "d", "cart"), joint("u", "ball", "hook", "load"),
  ]) await both(j);
  await tick();
  for (let i = 0; i < 120; i++) {
    await tick();
    for (const id of other.idToSlot.keys()) assert.deepEqual(readBody(store, id), readBody(other, id), `${id} after ${i + 2} steps`);
  }
  assert.notEqual(store.disturbed, null, "a worker steps it");
});

test("what falls asleep on a joint that is removed meanwhile falls", async (t) => {
  const { tick, both, threaded: { r, context }, gate, store } = await threadedWorld(t, { gravity: [0, 980] }, [
    box("hook", { fixed: true, mask: [] }), box("weight", { mask: [], translation: [0, 100] }), box("tail", { mask: [], translation: [0, 200] }),
  ]);
  await both({ "$jointAdd": "rope", type: "distance", a: "hook", b: "weight" });
  await both({ "$jointAdd": "end", type: "distance", a: "weight", b: "tail" });
  const asleep = (from: EntityStore) => (from.rows[from.slot("weight") * STRIDE + F_FLAGS] & FLAG_SLEEPING) !== 0;
  let left = 0;
  while (!asleep(store)) { assert.ok(left++ < 400, "it comes to rest"); await tick(); }
  await r({ "$entityUpdate": "weight", vy: 0 }, context);
  left = 0;
  while (!asleep(store)) { assert.ok(left++ < 400); await tick(); }
  await r({ "$entityUpdate": "weight", vy: 0 }, context);
  for (let i = 0; i < left - 2; i++) await tick();
  assert.equal(asleep(store), false);
  gate.shut = true;
  for (let i = 0; i < 3; i++) await tick();
  await r({ "$jointRemove": "rope" }, context);
  gate.shut = false;
  for (const answer of gate.held.splice(0)) answer();
  const at = readBody(store, "weight")[1];
  for (let i = 0; i < 30; i++) await tick();
  assert.ok(readBody(store, "weight")[1] > at + 50, "it falls");
  const gap = () => readBody(store, "tail")[1] - readBody(store, "weight")[1];
  about(gap(), 100, 1, "the other one still holds");
  await r({ "$entityUpdate": "tail", vy: 200 }, context);
  await r({ "$entityRemove": "weight" }, context);
  await tick(); await tick();
  await r({ "$entityAdd": "weight", physics: true, mask: [] }, context);
  const from = readBody(store, "tail")[1];
  for (let i = 0; i < 10; i++) await tick();
  assert.ok(readBody(store, "tail")[1] > from + 20, "it went with what it held, whatever has that id now");
});

test("a worker is only given what is awake or was changed", async (t) => {
  const walls = Array.from({ length: 200 }, (_, i) => ({ "$entityAdd": `wall${i}`, physics: true, fixed: true, translation: [i * 3, 0, 0], scale: [1, 1, 1] }));
  const { both, tick, gate, store, other } = await threadedWorld(t, { gravity: [0, -10, 0], hz: 60 }, [...walls, { "$entityAdd": "ball", type: "sphere", physics: true, translation: [30, 3, 0], scale: [1, 1, 1] }]);
  for (let i = 0; i < 10; i++) await tick();
  const counts = () => gate.sent.map(m => (m as { data?: { at?: Int32Array } }).data?.at?.length).filter(n => n !== undefined);
  assert.equal(counts()[0], 201, "all of them at first");
  gate.sent.length = 0;
  for (let i = 0; i < 10; i++) await tick();
  assert.ok(counts().length > 0 && counts().every(n => n === 1), `then the ball alone: ${counts()}`);

  // A wall that goes has another take its place there, and one that moves is met where it is now
  await both({ "$entityRemove": "wall3" });
  await both({ "$entityUpdate": "wall10", translation: [30, -2, 0] });
  for (let i = 0; i < 200; i++) await tick();
  const at = (s: typeof store) => s.rows[s.slot("ball") * STRIDE + 1];
  assert.ok(Math.abs(at(store) + 1) < 0.05, `it lies on the wall that was moved: ${at(store)}`);
  assert.ok(Math.abs(at(store) - at(other)) < 0.02);
  gate.sent.length = 0;
  for (let i = 0; i < 5; i++) await tick();
  assert.ok(counts().every(n => n === 0), `nothing once all is at rest: ${counts()}`);
});

test("what a worker steps is drawn on its way in every frame, however long the ones before took", async (t) => {
  const { tick, wait, store } = await threadedWorld(t, { gravity: [0, 0] }, [box("ball", { translation: [0, 0], vx: 60 })]);
  for (let i = 0; i < 5; i++) await tick();
  const x = () => store.readDrawn(store.slot("ball"), new Float64Array(7))[0], from = x();
  let was = from, all = 0;
  // In ms, as frames of a busy page come
  for (const took of [9, 31, 8, 8, 24, 7, 7, 7, 40, 6, 6, 6, 6, 18, 5, 5, 5, 33, 9, 9, 9, 9]) {
    await wait(took);
    all += took;
    // A frame may be longer than what the worker was asked for, which the ones after it make up for
    assert.ok(x() - was > 0.25, `${x() - was} in ${took} ms, after ${all}`);
    was = x();
  }
  assert.ok(Math.abs(was - from - all * 0.06) < 0.1, `${was - from} in ${all} ms`);
});

test("what isn't a body is drawn where it is put, and a body on its way there", async () => {
  const r = physicsResolver(), context = {} as Context;
  try {
    await r([{ "$entityInit": "#game" }, { "$entityAdd": "sky", translation: [0, 0, 0] }, { "$entityAdd": "lamp", parent: "sky", translation: [1, 0, 0] },
      { "$entityAdd": "lift", physics: true, fixed: true, translation: [0, 0, 0] }], context);
    const store = EntityNode.getStore(context, undefined), x = (id: string) => store.readDrawn(store.slot(id), new Float64Array(7))[0];
    store.snapshotPlaces();
    store.interpolationAlpha = 0.5;
    await r([{ "$entityMove": "sky", translation: [10, 0, 0] }, { "$entityMove": "lift", translation: [10, 0, 0] }], context);
    assert.deepEqual([x("sky"), x("lamp"), x("lift")], [10, 11, 5]);
    await r({ "$entityUpdate": "sky", translation: [20, 0, 0] }, context);
    assert.deepEqual([x("sky"), x("lamp")], [20, 21]);
  } finally { r.destroy(); }
});

test("what is changed while a worker steps stands, and the rest goes on", async (t) => {
  const { tick, threaded: { r, context }, gate, store } = await threadedWorld(t, { gravity: [0, 600] }, [
    box("a", { mask: [], translation: [0, 0] }), box("b", { mask: [], translation: [100, 0] }),
    box("c", { mask: [], translation: [200, 0] }), box("d", { mask: [], translation: [300, 0] }),
  ]);
  for (let i = 0; i < 5; i++) await tick();
  gate.shut = true;
  await tick();
  await tick();
  assert.equal(gate.held.length, 1);
  const fell = readBody(store, "d")[1];
  await r({ "$entityMove": "a", translation: [50, 7] }, context);
  await r({ "$entityUpdate": "b", vx: 60 }, context);
  await r({ "$entityRemove": "c" }, context);
  await r({ "$entityAdd": "c", physics: true, translation: [900, 0] }, context);
  assert.equal(store.count, 4, "it goes at once, as no step is run on this store");
  gate.shut = false;
  for (const answer of gate.held.splice(0)) answer();
  await tick();
  assert.deepEqual(readBody(store, "a").slice(0, 2), [50, 7]);
  assert.ok(readBody(store, "a")[4] > 0, "it falls as fast as it did");
  assert.equal(readBody(store, "b")[3], 60);
  assert.ok(readBody(store, "b")[1] > fell && readBody(store, "d")[1] > fell, "the others fell on");
  assert.deepEqual(readBody(store, "c").slice(0, 2), [900, 0], "the new one isn't what was removed");
  assert.equal(readBody(store, "d")[0], 300);
  await tick();
  about(readBody(store, "b")[0], 102, 1e-3, "it goes on at the speed it was given, for a step and the one the worker was late with");
});

test("a pile that falls asleep on what is removed meanwhile wakes and falls", async (t) => {
  const { tick, threaded: { r, context }, gate, store } = await threadedWorld(t, { gravity: [0, 980] }, [ground, box("low", { translation: [0, 60] }), box("high", { translation: [0, 20] })]);
  const asleep = () => (store.rows[store.slot("high") * STRIDE + F_FLAGS] & FLAG_SLEEPING) !== 0;
  // The step they fall asleep in, found on a world of their own
  let steps = 0;
  while (!asleep()) { assert.ok(steps++ < 400, "they come to rest"); await tick(); }
  await r({ "$entityUpdate": "low", vx: 0 }, context);
  assert.equal(asleep(), false, "touching one wakes the other");
  let left = 0;
  while (!asleep()) { assert.ok(left++ < 400); await tick(); }
  await r({ "$entityUpdate": "low", vx: 0 }, context);
  for (let i = 0; i < left - 2; i++) await tick();
  assert.equal(asleep(), false);
  gate.shut = true;
  await tick(); await tick(); await tick();
  await r({ "$entityRemove": "ground" }, context);
  gate.shut = false;
  for (const answer of gate.held.splice(0)) answer();
  const at = readBody(store, "high")[1];
  for (let i = 0; i < 30; i++) await tick();
  assert.ok(readBody(store, "high")[1] > at + 50, "it isn't left hanging");
});

test("a threaded world waits for a late worker, and goes on without one that fails", async (t) => {
  const { tick, threaded: { r, context }, gate, store } = await threadedWorld(t, { gravity: [0, 0] }, [box("a", { mask: [], vx: 60 })]);
  for (let i = 0; i < 5; i++) await tick();
  const x = () => readBody(store, "a")[0], from = x();
  gate.shut = true;
  for (let i = 0; i < 20; i++) await tick();
  assert.ok(x() <= from + 1.001);
  gate.shut = false;
  for (const answer of gate.held.splice(0)) answer();
  await tick();
  assert.ok(x() < from + 3.001, "it doesn't jump to where it would be");
  const late = x();
  for (let i = 0; i < 100; i++) await tick();
  assert.ok(x() > late + 104 && x() < late + 108, "it makes up for a tenth of a second, bit by bit");
  await r(box("pin", { fixed: true, mask: [] }), context);
  await r({ "$jointAdd": "rope", type: "distance", a: "pin", b: "a", restLength: 5 }, context);
  for (let i = 0; i < 60; i++) await tick();
  assert.ok(Math.hypot(...readBody(store, "a").slice(0, 2)) < 6, "the joint holds it");
});

test("physics steps on this thread once its worker can't run", async (t) => {
  t.mock.method(console, "error", () => {});
  const made: TaskWorkerLike[] = [];
  const r = createResolver([...coreNodes(), new EntityNode(), new PhysicsNode(() => {
    const w: TaskWorkerLike = { onmessage: null, postMessage() {}, terminate() {} };
    made.push(w);
    return w;
  })]);
  try {
    const context: Context = {};
    await r({ "$entityInit": "#game", shared: true }, context);
    await r({ "$entityAdd": "a", physics: true, vx: 100 }, context);
    await r({ "$physicsInit": true, gravity: [0, 0] }, context);
    const store = EntityNode.getStore(context, undefined);
    await new Promise(done => setTimeout(done, 60));
    assert.equal(store.rows[F_TX], 0);
    made[0].onerror?.(new Error("blocked"));
    await until(() => store.rows[F_TX] > 0, "it moves");
  } finally {
    r.destroy();
  }
});

test("an entity removed in a collision handler, and what is attached to it, is no longer listed there", async () => {
  const r = physicsResolver();
  try {
    const context: Context = { seen: [] };
    const coin = { group: "coin", type: "sphere", physics: true, fixed: true, trigger: true, scale: [10, 10] };
    await r({ "$entityInit": "#game" }, context);
    await r({ "$physicsInit": true, gravity: [0, 0], start: false }, context);
    await r({ "$entityAdd": "player", group: "player", physics: true, translation: [0, 0], scale: [10, 10], vx: 600 }, context);
    await r({ "$entityAdd": "near", ...coin, translation: [15, 0] }, context);
    await r({ "$entityAdd": "shine", group: "coin", parent: "near" }, context);
    await r({ "$entityAdd": "far", ...coin, translation: [900, 0] }, context);
    await r({ "$collisionOn": true, groups: ["player", "coin"], on: "start", do: [
      { "$entityRemove": { "$var": "collisionB" } },
      { "$push": [{ "$var": "seen" }, { "$entityList": "coin", prop: "id" }] },
      { "$push": [{ "$var": "seen" }, { "$entityNearest": "coin", x: 0, y: 0, prop: "id" }] },
    ] }, context);
    for (let i = 0; i < 5; i++) await r({ "$physicsStep": true }, context);
    assert.deepEqual(context.seen, [["far"], "far"]);
    assert.deepEqual(await r({ "$entityList": "coin", prop: "id" }, context), ["far"]);
  } finally {
    r.destroy();
  }
});

test("what is listed while removals wait is what is there after them", () => {
  const store = new EntityStore();
  for (const id of ["ship", "gun", "scope", "crate", "rope", "rock"]) store.add(id, "quad", "all", ["all"], undefined, {});
  store.setParent("gun", "ship");
  store.setParent("scope", "gun");
  const ids = (...by: string[]) => store.findSlots(...by).map(slot => store.meta[slot]!.id).sort();
  const listed = () => {
    const all = ids();
    assert.deepEqual(ids("all"), all);
    assert.deepEqual(ids("all", "quad"), all);
    return all;
  };

  store.deferringRemovals = true;
  store.remove("ship");
  assert.deepEqual(listed(), ["crate", "rock", "rope"]);
  store.setParent("gun", undefined);
  assert.deepEqual(listed(), ["crate", "gun", "rock", "rope", "scope"], "taken off what is removed");
  store.setParent("rope", "ship");
  store.remove("crate");
  store.repackCollision(store.slot("crate"));
  store.remove("scope");
  store.add("crate", "quad", "all", ["all"], undefined, {});
  const during = listed();
  assert.deepEqual(during, ["crate", "gun", "rock"]);
  store.flushRemovals();
  assert.deepEqual(listed(), during);
});

test("an entity added again before its removal is carried out stays", () => {
  const store = new EntityStore();
  const add = (id: string, x: number) => store.add(id, "quad", "all", ["all"], undefined, { translation: [x, 0, 0] });
  add("other", 1);
  add("player", 2);
  add("hat", 3);
  store.setParent("hat", "player");
  store.deferringRemovals = true;
  store.remove("player");
  add("player", 4);
  store.flushRemovals();
  assert.equal(store.count, 2);
  assert.equal(store.slot("hat"), -1);
  assert.equal(store.rows[store.slot("player") * STRIDE + F_TX], 4);
  assert.equal(store.rows[store.slot("other") * STRIDE + F_TX], 1);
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
  const asleep = () => (store.rows[ball * STRIDE + F_FLAGS] & FLAG_SLEEPING) !== 0;
  step(200);
  assert.ok(asleep(), "it rests");
  store.rows[pin * STRIDE + F_TY] = -50;
  store.place(pin);
  step(1);
  assert.ok(!asleep(), "it is pulled along");
  about(store.rows[ball * STRIDE + F_TY], 50, 0.01, "where it is pulled to");
});

// ─── Bodies that turn ────────────────────────────────────────────────────────

const RADIANS = Math.PI / 180;

/** A world stepped by hand, of bodies placed by their centers. */
function bodyWorld(gravity: PhysicsConfig["gravity"], { damping = 0, bounds = null, joints = [] }: { damping?: number; bounds?: PhysicsConfig["bounds"]; joints?: Constraint[] } = {}) {
  const store = new EntityStore(64);
  const add = (id: string, center: number[], scale: number[], { type = "quad", angle = 0, axis = [0, 0, 1], ...more }: Record<string, unknown> & { type?: "quad" | "circle" | "sphere"; angle?: number; axis?: number[] } = {}) => {
    const sin = Math.sin(angle * RADIANS / 2), [x, y, z = 0] = center, [w, h, d = 0] = scale;
    return store.add(id, type, "all", ["all"], undefined, {
      translation: [x - w / 2, y - h / 2, z - d / 2], scale: [w, h, d], rotation: [axis[0] * sin, axis[1] * sin, axis[2] * sin, Math.cos(angle * RADIANS / 2)],
      physics: true, restitution: 0, friction: 0.5, ...more,
    });
  };
  const at = (slot: number) => {
    const b = slot * STRIDE, d = store.rows, m = store.motion, v = slot * MOTION;
    return {
      x: d[b + F_TX] + d[b + F_SX] / 2, y: d[b + F_TY] + d[b + F_SX + 1] / 2, z: d[b + F_TZ] + d[b + F_SX + 2] / 2,
      vx: m[v + M_VX], vy: m[v + M_VY], vz: m[v + M_VZ],
      spin: [m[v + M_WX], m[v + M_WY], m[v + M_WZ]], angle: 2 * Math.atan2(d[b + F_QX + 2], d[b + F_QX + 3]) / RADIANS,
      asleep: (d[b + F_FLAGS] & FLAG_SLEEPING) !== 0,
    };
  };
  const step = (times: number, each?: () => void) => {
    for (let i = 0; i < times; i++) { physicsStep(store, { gravity, damping, bounds }, 1 / 60, joints); each?.(); }
  };
  return { store, add, at, step };
}

const DOWN: [number, number] = [0, 980], DOWN_3D: [number, number, number] = [0, 0, -9.8];

test("a box that lands on its corner falls over and comes to rest on a side", () => {
  for (const [angle, want] of [[30, 0], [50, 90]]) {
    const { add, at, step } = bodyWorld(DOWN, { damping: 0.01 });
    add("floor", [0, 100], [1000, 40], { fixed: true });
    const box = add("box", [0, 0], [40, 40], { angle });
    step(300);
    about(at(box).angle, want, 0.1, `turned by ${angle}, its angle`);
    about(at(box).y, 60, 0.05, `turned by ${angle}, where it lies`);
    assert.ok(at(box).asleep, "it rests");
  }
  const { add, at, step } = bodyWorld(DOWN_3D, { damping: 0.01 });
  add("floor", [0, 0, -0.5], [50, 50, 1], { fixed: true });
  const box = add("box", [0, 0, 3], [1, 1, 1], { angle: 40, axis: [0.6, 0.8, 0] });
  step(400);
  about(at(box).z, 0.5, 0.002, "in 3D, where it lies");
  assert.ok(at(box).asleep, "in 3D, it rests");
});

test("a ball rolls down a slope as fast as its shape lets it", () => {
  const sin = Math.sin(20 * RADIANS), cos = Math.cos(20 * RADIANS);
  const flat = bodyWorld(DOWN);
  flat.add("slope", [0, 0], [4000, 40], { fixed: true, angle: 20 });
  const disc = flat.add("disc", [sin * 40, -cos * 40], [40, 40], { type: "circle" });
  flat.step(60);
  const { vx, vy, spin } = flat.at(disc), want = 980 * sin * 2 / 3;
  about(Math.hypot(vx, vy), want, want / 100, "a disc's speed");
  about(spin[2] * 20, want, want / 100, "a disc's spin");

  const deep = bodyWorld(DOWN_3D);
  deep.add("slope", [0, 0, 0], [100, 100, 1], { fixed: true, angle: 20, axis: [0, 1, 0] });
  const ball = deep.add("ball", [sin, 0, cos], [1, 1, 1], { type: "sphere" });
  deep.step(60);
  const at = deep.at(ball), speed = 9.8 * sin * 5 / 7;
  about(Math.hypot(at.vx, at.vz), speed, speed / 100, "a ball's speed");
  about(Math.hypot(...at.spin) / 2, speed, speed / 100, "a ball's spin");
});

test("friction holds a box on a slope, or slows it as it slides", () => {
  const slope = (angle: number) => {
    const w = bodyWorld(DOWN);
    w.add("slope", [0, 0], [9000, 40], { fixed: true, angle });
    return { ...w, box: w.add("box", [Math.sin(angle * RADIANS) * 40, -Math.cos(angle * RADIANS) * 40], [40, 40], { angle }) };
  };
  const held = slope(20), { x, y } = held.at(held.box);
  held.step(300);
  about(Math.hypot(held.at(held.box).x - x, held.at(held.box).y - y), 0, 0.01, "how far it slid");

  const slides = slope(35);
  slides.step(60);
  const { vx, vy, angle } = slides.at(slides.box), want = 980 * (Math.sin(35 * RADIANS) - 0.5 * Math.cos(35 * RADIANS));
  about(Math.hypot(vx, vy), want, want / 50, "its speed");
  about(angle, 35, 0.1, "its angle");
});

test("a body hit off its center turns, and nothing is lost of how they moved and turned", () => {
  const { add, at, step } = bodyWorld([0, 0]);
  const a = add("a", [0, 0], [40, 40], { vx: 300, restitution: 0.5 }), b = add("b", [100, 25], [40, 40], { mass: 2, restitution: 0.5 });
  step(60);
  const p = at(a), q = at(b), inertia = 1600 / 6;
  about(p.vx + 2 * q.vx, 300, 0.01, "their momentum along x");
  about(p.vy + 2 * q.vy, 0, 0.01, "their momentum along y");
  const turning = (o: typeof p, mass: number) => mass * (o.x * o.vy - o.y * o.vx + inertia * o.spin[2]);
  about(turning(p, 1) + turning(q, 2), 0, 60, "their angular momentum"); // of 300 × 40
  assert.ok(Math.abs(p.spin[2]) > 1 && Math.abs(q.spin[2]) > 1, "both turn");
});

test("what a floor carries wakes with it, whole stacks and single bodies, and what rests elsewhere sleeps on", () => {
  const { store, add, at, step } = bodyWorld(DOWN, { damping: 0.01 });
  const floor = add("floor", [0, 100], [1000, 40], { fixed: true });
  add("other floor", [5000, 100], [1000, 40], { fixed: true });
  const carried = [add("low", [0, 60], [40, 40]), add("high", [0, 20], [40, 40]), add("alone", [200, 60], [40, 40]), add("alone too", [300, 60], [40, 40])];
  const elsewhere = [add("elsewhere low", [5000, 60], [40, 40]), add("elsewhere high", [5000, 20], [40, 40]), add("elsewhere alone", [5200, 60], [40, 40])];
  step(300);
  for (const slot of [...carried, ...elsewhere]) assert.ok(at(slot).asleep, `${store.meta[slot]?.id} rests`);
  wakeAround(store, floor);
  for (const slot of carried) assert.ok(!at(slot).asleep, `${store.meta[slot]?.id} wakes`);
  for (const slot of elsewhere) assert.ok(at(slot).asleep, `${store.meta[slot]?.id} sleeps on`);
});

test("a stack stands still, sleeps, and wakes together", () => {
  const { store, add, at, step } = bodyWorld(DOWN, { damping: 0.01 });
  add("floor", [0, 100], [1000, 40], { fixed: true });
  const boxes = Array.from({ length: 10 }, (_, i) => add("box" + i, [0, 60 - i * 40], [40, 40]));
  step(400);
  about(at(boxes[9]).y, -300, 0.05, "the top one's height");
  about(at(boxes[9]).x, 0, 1, "how far it leans");
  assert.ok(boxes.every(b => at(b).asleep), "all rest");
  wakeBody(store, boxes[0]);
  assert.ok(boxes.every(b => !at(b).asleep), "all are awake");
});

test("a heavy body lies on a light one without sinking into it", () => {
  const { add, at, step } = bodyWorld(DOWN, { damping: 0.01 });
  add("floor", [0, 100], [1000, 40], { fixed: true });
  add("light", [0, 60], [40, 40]);
  const heavy = add("heavy", [0, 20], [40, 40], { mass: 100 });
  step(300);
  about(at(heavy).y, 20, 0.2, "its height");
});

test("a plank falls off an edge only when its middle is past it", () => {
  for (const [x, falls] of [[90, false], [110, true]] as const) {
    const { add, at, step } = bodyWorld(DOWN, { damping: 0.01 });
    add("ledge", [0, 100], [200, 40], { fixed: true });
    const plank = add("plank", [x, 70], [100, 20]);
    step(60);
    assert.equal(at(plank).y > 100, falls, `at ${x}`);
    if (!falls) about(at(plank).angle, 0, 0.1, "its angle");
  }
});

test("a ball that loses nothing bounces back as high as it fell from", () => {
  const { add, at, step } = bodyWorld(DOWN);
  add("floor", [0, 520], [1000, 40], { fixed: true, restitution: 1 });
  const ball = add("ball", [0, 380], [40, 40], { type: "circle", restitution: 1 });
  step(400);
  let highest = Infinity;
  step(120, () => { highest = Math.min(highest, at(ball).y); });
  about(highest, 380, 1, "how high it gets");
});

test("a body that isn't round keeps its angular momentum as it tumbles", () => {
  const { add, at, step } = bodyWorld([0, 0, 0]);
  const brick = add("brick", [0, 0, 0], [1, 2, 3], { spinX: 5, spinY: 300, spinZ: 5 });
  const speed = () => Math.hypot(...at(brick).spin), start = speed();
  let least = Infinity, most = 0;
  step(3600, () => { least = Math.min(least, speed()); most = Math.max(most, speed()); });
  // About its middle axis it doesn't stay, but it never turns faster than its energy allows
  assert.ok(least > start * 0.9 && most < start * 3, `from ${start}, between ${least} and ${most}`);
  assert.ok(most > start * 1.1, "it tumbles");
});

test("a world with a gravity of x and y turns bodies only in its plane", () => {
  const w = bodyWorld([0, 9.8]);
  w.add("floor", [0, 5, 0], [50, 1, 50], { fixed: true });
  const box = w.add("box", [0, 0, 0], [1, 1, 1], { angle: 30, spinX: 100 });
  w.step(200);
  const { spin } = w.at(box), b = box * STRIDE + F_QX;
  assert.deepEqual([spin[0], spin[1], w.store.rows[b], w.store.rows[b + 1]], [0, 0, 0, 0]);
});

test("a character that drives itself, or has `fixedRotation`, stays upright", () => {
  const w = bodyWorld(DOWN, { damping: 0.01 });
  w.add("floor", [0, 100], [4000, 40], { fixed: true });
  w.add("wall", [300, 40], [40, 80], { fixed: true });
  const walker = w.add("walker", [0, 60], [40, 40], { moveX: 100 }), stiff = w.add("stiff", [-300, 0], [20, 80], { fixedRotation: true });
  w.add("ball", [-400, 0], [40, 40], { type: "circle", vx: 400 });
  w.step(60);
  about(w.at(walker).x, 100, 0.5, "how far it walked");
  w.step(240);
  about(w.at(walker).x, 260, 0.5, "where the wall stops it");
  assert.deepEqual([w.at(walker).angle, w.at(stiff).angle], [0, 0]);
  assert.ok(w.at(stiff).x > -300, "it is still pushed");
});

test("the world's bounds hold a body as a floor would, from where they start", () => {
  const w = bodyWorld(DOWN, { damping: 0.01, bounds: { x: 100, y: 50, w: 400, h: 200 } });
  const box = w.add("box", [300, 200], [40, 40], { angle: 30 }), thrown = w.add("thrown", [200, 100], [40, 40], { vx: -900, fixedRotation: true });
  let least = Infinity;
  w.step(300, () => { least = Math.min(least, w.at(thrown).x); });
  about(w.at(box).y, 230, 0.05, "where it lies");
  about(Math.sin(2 * w.at(box).angle * RADIANS), 0, 0.002, "how far it is from lying on a side");
  about(least, 120, 0.5, "the left end");
});

test("a rotation between two steps is drawn between them, unless it was only set", async () => {
  const { store, add, step } = bodyWorld([0, 0]);
  const spun = add("spun", [0, 0], [40, 40], { spinZ: 600 }), aimed = add("aimed", [300, 0], [40, 40]);
  step(1);
  store.rows.set([0, 0, Math.SQRT1_2, Math.SQRT1_2], aimed * STRIDE + F_QX);
  store.place(aimed);
  store.settle(aimed);
  store.interpolationAlpha = 0.5;
  const drawn = (slot: number) => {
    const [, , , , , z, w] = store.readDrawn(slot, new Float64Array(7));
    return 2 * Math.atan2(z, w) / RADIANS;
  };
  about(drawn(spun), 5, 1e-4, "halfway of the 10 degrees it turned");
  about(drawn(aimed), 90, 1e-4, "where it was aimed");
});

test("what is written as degrees a second is what a body turns by", async () => {
  const w = await jointWorld([0, 0], [{ "$entityAdd": "ball", spinZ: 90 }], []);
  try {
    await w.step(60);
    about(await w.get("ball", "angle"), 90, 0.01, "its angle after a second");
    about(await w.get("ball", "spinZ"), 90, 1e-9, "how fast it turns");
    await w.run({ "$entityUpdate": "ball", fixedRotation: true });
    await w.step(60);
    about(await w.get("ball", "angle"), 90, 0.01, "its angle once it is not to turn");
    assert.equal(await w.run({ "$entityGet": "ball", prop: "fixedRotation" }), true);
  } finally {
    w.destroy();
  }
});

test("a push at a point turns a body, and one without only moves it", async () => {
  const w = await jointWorld([0, 0], [{ "$entityAdd": "ball", scale: [60, 60] }], []);
  try {
    await w.run({ "$physicsApply": "ball", impulse: [0, 100] });
    about(await w.get("ball", "spinZ"), 0, 1e-9, "its spin from a push at its center");
    await w.run({ "$physicsApply": "ball", impulse: [0, 100], at: [50, 30] });
    about(await w.get("ball", "vy"), 200, 1e-6, "its speed");
    // 100 at 20 from the center, of a mass whose inertia is 60² / 6 (a square)
    about(await w.get("ball", "spinZ"), 100 * 20 / 600 / RADIANS, 1e-3, "its spin");
  } finally {
    w.destroy();
  }
});

test("what rested on a body falls when that is taken away or moved", async () => {
  const floor = { "$entityAdd": "floor", fixed: true, group: "all", mask: ["all"], scale: [400, 10] }, box = { "$entityAdd": "ball", translation: [0, -10], group: "all", mask: ["all"] };
  for (const change of [{ "$entityRemove": "floor" }, { "$entityUpdate": "floor", translation: [0, 300] }]) {
    const w = await jointWorld([0, 600], [floor, box], []);
    try {
      await w.step(200);
      about(await w.get("ball", "ty"), -10, 0.05, "where it rests");
      await w.run(change);
      await w.step(20);
      assert.ok(await w.get("ball", "ty") > 10, `it falls after ${Object.keys(change)[0]}`);
    } finally {
      w.destroy();
    }
  }
});

test("a bar hung by its end swings with its own inertia", async () => {
  const w = await jointWorld([0, 600], [{ "$entityAdd": "bar", scale: [100, 10], translation: [50, 0], damping: 0 }], [{ "$jointAdd": "j", type: "hinge", b: "bar", anchorB: [0, 5] }]);
  try {
    let most = 0, highest = 0;
    for (let i = 0; i < 600; i++) {
      await w.step(1);
      most = Math.max(most, Math.abs(await w.get("bar", "spinZ")));
      if (i > 300) highest = Math.max(highest, await w.get("bar", "angle"));
    }
    // Its energy: m g l / 2 = I w² / 2, with I = m (l² / 3 + h² / 12) about its end
    const want = Math.sqrt(600 * 100 / (100 ** 2 / 3 + 10 ** 2 / 12)) / RADIANS;
    about(most, want, want / 100, "its spin at the bottom");
    about(highest, 180, 4, "how far it swings");
  } finally {
    w.destroy();
  }
});

test("a hinge in 3D turns only about its axis, and a ball any way", async () => {
  const door = { "$entityAdd": "door", scale: [10, 1, 20], translation: [5, 0, 0], damping: 0 };
  const swing = async (joint: object) => {
    const w = await jointWorld([0, 0, -10], [door], [{ "$jointAdd": "j", b: "door", anchorB: [0, 0.5, 10], ...joint }]);
    try {
      await w.run({ "$physicsApply": "door", impulse: [0, 20, 0], at: [10, 0, 0] });
      let leans = 0, opens = 0;
      for (let i = 0; i < 300; i++) {
        await w.step(1);
        const rotation = await w.run({ "$entityGet": "door", prop: "rotation" });
        assert.ok(Array.isArray(rotation));
        leans = Math.max(leans, Math.hypot(rotation[0], rotation[1]));
        opens = Math.max(opens, Math.abs(2 * Math.atan2(rotation[2], rotation[3]) / RADIANS));
      }
      return { leans, opens };
    } finally {
      w.destroy();
    }
  };
  const hinge = await swing({ type: "hinge", axis: [0, 0, 1], minAngle: -100, maxAngle: 100 });
  about(hinge.leans, 0, 1e-3, "how far a door leans");
  assert.ok(hinge.opens > 60 && hinge.opens < 101, `a door opens to its limit, not ${hinge.opens}`);
  assert.ok((await swing({ type: "ball" })).leans > 0.2, "on a ball it falls down");
});

test("a body that tumbles on a ball neither flies off nor gets more to it, whether that holds it in depth or not", () => {
  for (const depth of [0, 1]) {
    for (const push of [2, 5, 10, 20]) {
      const joint: Constraint = { id: "j", type: "ball", entityA: "pin", entityB: "door", anchorB: [0, 0.5, 10], restLength: 0, stiffness: 0.5, damping: 0.1, minAngle: NaN, maxAngle: NaN };
      const { store, add, at, step } = bodyWorld([0, 0, -10], { joints: [joint] });
      add("pin", [5, 5, depth / 2], [10, 10, depth], { fixed: true, mask: [] });
      const door = add("door", [10, 0.5, 10], [10, 1, 20], { damping: 0, mask: [] }), start = at(door).z;
      applyImpulse(store, door, 0, push, 0, [10, 0, 0]);
      const spin = Math.hypot(...at(door).spin), what = `pushed by ${push} on a pin ${depth} deep`;
      step(600, () => {
        const now = at(door), across = Math.hypot(now.x - 5, now.y - 5);
        // About the axis it is easiest to turn about, the same energy is about twice as fast
        assert.ok(Math.hypot(...now.spin) < 2 * spin + 5, `${what}, it spins at ${now.spin}`);
        assert.ok(across < 12 && (depth === 0 || Math.abs(now.z - start) < 24), `${what}, it is at ${now.x}, ${now.y}, ${now.z}`);
      });
    }
  }
});

test("what a joint holds together collides only with `collide`", async () => {
  const gap = async (more: object) => {
    const both = { group: "all", mask: ["all"], scale: [40, 40] };
    const w = await jointWorld([0, 0], [{ "$entityAdd": "a", ...both }, { "$entityAdd": "ball", ...both, translation: [30, 0] }], [{ "$jointAdd": "j", a: "a", type: "spring", restLength: 30, ...more }]);
    try {
      await w.step(60);
      return await w.get("ball", "tx") - await w.get("a", "tx");
    } finally {
      w.destroy();
    }
  };
  about(await gap({}), 30, 0.01, "how far apart they are");
  assert.ok(await gap({ collide: true }) > 38, "they part");
});

test("joints that can't all be right never throw their bodies away", () => {
  let seed = 1;
  const random = (from: number, to: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return from + (to - from) * seed / 2147483648;
  };
  for (let round = 0; round < 24; round++) {
    const joints: Constraint[] = [], deep = round % 2 === 1;
    const { add, at, step } = bodyWorld(deep ? [0, 0, -600] : [0, 600], { joints });
    const bodies = Array.from({ length: 12 }, (_, i) => add("e" + i, [random(0, 200), random(0, 200), deep ? random(0, 200) : 0], [10, 10, deep ? 10 : 0], { mass: random(0.1, 20), fixed: i < 2 }));
    for (let i = 0; i < 16; i++) {
      const a = Math.floor(random(0, 12)), b = Math.floor(random(0, 12)), limit = i % 8 === 1 ? 20 : NaN;
      if (a === b) continue;
      joints.push({
        id: "j" + i, type: (["distance", "hinge", "spring", "ball"] as const)[i % 4], entityA: "e" + a, entityB: "e" + b,
        restLength: random(0, 150), stiffness: 0.5, damping: 0.1, minAngle: -limit, maxAngle: limit, anchorA: i % 2 ? [random(-20, 20), random(-20, 20), 0] : undefined,
      });
    }
    step(300);
    // Falling freely for all that time gives 3000
    for (const body of bodies) assert.ok(Math.hypot(at(body).vx, at(body).vy, at(body).vz) < 9000, `round ${round}`);
  }
});

test("bodies left as they are hold on a slope, don't bounce, and aren't slowed", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    const get = async (id: string, prop: string) => Number(await r({ "$entityGet": id, prop }, context));
    await r({ "$entityInit": "#game" }, context);
    await r({ "$physicsInit": true, gravity: [0, 980], start: false }, context);
    const add = (id: string, more: object) => r({ "$entityAdd": id, physics: true, scale: [40, 40], ...more }, context);
    await add("floor", { fixed: true, translation: [-500, 200], scale: [1000, 40] });
    await add("box", { translation: [0, 0] });
    await add("ball", { type: "circle", translation: [200, 0], restitution: 0.8 });
    await add("slope", { fixed: true, translation: [-2000, -2020], scale: [4000, 40], angle: 25 });
    const x = Math.sin(25 * RADIANS) * 40 - 20, y = -2000 - Math.cos(25 * RADIANS) * 40 - 20;
    await add("held", { translation: [x, y], angle: 25 });
    await add("flying", { translation: [0, -9000], vx: 100, group: "none" });
    let box = 0, ball = 0;
    for (let i = 0; i < 120; i++) {
      await r({ "$physicsStep": true }, context);
      box = Math.min(box, await get("box", "vy"));
      ball = Math.min(ball, await get("ball", "vy"));
    }
    about(box, 0, 1, "how fast a box gets up from the floor");
    // It falls 160, and the bouncier of the two counts
    about(ball, -0.8 * Math.sqrt(2 * 980 * 160), 10, "how fast a bouncy ball does");
    about(Math.hypot(await get("held", "tx") - x, await get("held", "ty") - y), 0, 0.05, "how far a box slid down the slope");
    about(await get("flying", "vx"), 100, 1e-9, "the speed of what touches nothing");
  } finally {
    r.destroy();
  }
});

// ─── Worlds of many bodies ───────────────────────────────────────────────────

/** Numbers from 0 to 1 that are the same in every run. */
function numbers(seed: number): () => number {
  return () => (seed = (seed * 1664525 + 1013904223) % 2 ** 32) / 2 ** 32;
}

test("all that touch are found, however big they and their world are", () => {
  for (const [size, dims] of [[0.01, 3], [1, 3], [1000, 3], [100, 2]]) {
    const { store, add, step } = bodyWorld([0, 0, 0]), next = numbers(5);
    const some = (range: number) => (next() - 0.5) * range * size;
    // Triggers touch without being moved by it
    for (let i = 0; i < 250; i++) {
      const long = i % 25 === 0 ? 12 : 1, scale = [1, 2, 3].map(() => long * size * (0.2 + next()));
      add(`body${i}`, [some(20), some(12), some(16)], dims === 2 ? scale.slice(0, 2) : scale, {
        type: (["quad", "circle", "sphere"] as const)[i % 3], angle: some(360) / size, axis: dims === 2 ? [0, 0, 1] : [0.6, 0, 0.8], trigger: true, fixed: i % 4 === 0,
      });
    }
    const want: string[] = [];
    for (let a = 0; a < store.count; a++) {
      for (let b = a + 1; b < store.count; b++) {
        if ((a % 4 === 0 && b % 4 === 0) || !detectCollision(store, a, b, 0)) continue;
        want.push(`${a} ${b}`);
      }
    }
    assert.ok(want.length > 100, `${want.length} touch`);
    // They are found again once they have fallen asleep
    for (const times of [1, 1, 120]) {
      step(times - 1);
      const found = physicsStep(store, { gravity: [0, 0, 0], damping: 0, bounds: null }, 1 / 60);
      const pairs = found.map(({ slotA, slotB }) => `${Math.min(slotA, slotB)} ${Math.max(slotA, slotB)}`);
      assert.deepEqual(pairs.sort(), want.slice().sort(), `at size ${size} in ${dims}D`);
    }
    assert.ok(store.rows[STRIDE + F_FLAGS] & FLAG_SLEEPING, "they fell asleep");
  }
});

test("a body that moves among sleeping ones hits the one in its way", () => {
  const { store, add, at, step } = bodyWorld([0, 0, 0]);
  const rows = Array.from({ length: 100 }, (_, i) => add(`box${i}`, [(i % 10) * 4, Math.floor(i / 10) * 4, 0], [1, 1, 1]));
  step(100);
  assert.ok(rows.every(slot => at(slot).asleep), "they sleep");
  add("ball", [-10, 12, 0], [1, 1, 1], { type: "sphere", vx: 20 });
  step(35);
  assert.deepEqual(rows.filter(slot => !at(slot).asleep), [rows[30]], "the one it hit is awake");
  // Put straight into one, which nothing but the store is told of
  const wall = add("wall", [100, 100, 0], [1, 1, 1], { fixed: true });
  step(2);
  store.rows.set([20 - 0.2, 20 - 0.5, -0.5], wall * STRIDE + F_TX);
  store.place(wall);
  step(1);
  assert.ok(!at(rows[55]).asleep, "the one the wall is in is awake");
});

test("a change to a fixed body among many is met in the next step", () => {
  const touching = (store: EntityStore) =>
    physicsStep(store, { gravity: [0, 0, 0], damping: 0, bounds: null }, 1 / 60).map(({ slotA, slotB }) => [slotA, slotB].map(slot => store.meta[slot]!.id).sort().join(" ")).sort();
  const { store, add, at, step } = bodyWorld([0, 0, 0]);
  // Rows of fixed bodies, and one that sleeps in the gap beside each
  for (let i = 0; i < 30; i++) add(`wall${i}`, [i * 10, 0, 0], [1, 1, 1], { fixed: true });
  for (let i = 0; i < 30; i++) add(`box${i}`, [i * 10 + 5, 0, 0], [1, 1, 1]);
  step(100);
  assert.ok(at(store.slot("box3")).asleep, "they sleep");
  assert.deepEqual(touching(store), []);

  // Written straight to the store, as a tween does
  const move = (id: string, x: number) => {
    store.rows[store.slot(id) * STRIDE + F_TX] += x;
    store.place(store.slot(id));
  };
  move("wall3", 5 - 0.1);
  assert.deepEqual(touching(store), ["box3 wall3"], "moved");
  move("wall3", 0.1 - 5);
  step(1);
  assert.deepEqual(touching(store), [], "moved back");

  // One that sleeps is carried along by what it is attached to, from the first step that moves
  const cart = add("cart", [35, 50, 0], [1, 1, 1]), rider = add("rider", [0, 0, 0], [1, 1, 1]);
  store.setParent("rider", "cart");
  store.locals.set([0, -40, 0], rider * LOCAL);
  store.place(rider);
  step(100);
  assert.ok(at(cart).asleep && at(rider).asleep);
  store.rows[cart * STRIDE + F_FLAGS] &= ~FLAG_SLEEPING;
  store.motion[cart * MOTION + M_VY] = -9.5 * 60;
  assert.deepEqual(touching(store), ["box3 rider"], "carried into another");
  store.remove("cart");
  step(1);

  add("new", [75, 0.9, 0], [1, 1, 1], { fixed: true, trigger: true });
  assert.deepEqual(touching(store), ["box7 new"], "added");
  assert.deepEqual(touching(store), ["box7 new"], "a trigger still, with neither moving");

  // The last entity takes the slot of the one that goes
  store.remove("wall0");
  store.remove("new");
  assert.deepEqual(touching(store), [], "removed");
  add("ball", [85, 1.5, 0], [1, 1, 1], { type: "sphere", vy: -60 });
  assert.deepEqual(touching(store), ["ball box8"], "what is there is met wherever its slot went");
});

test("what a pile does is its own, whatever else is in the world", () => {
  const build = (others: number) => {
    const { add, at, step } = bodyWorld(DOWN_3D, { damping: 0.01 });
    add("floor", [0, 0, -0.5], [400, 400, 1], { fixed: true });
    const pile = Array.from({ length: 6 }, (_, i) => add(`box${i}`, [i * 0.1, 0, 0.6 + i * 1.1], [1, 1, 1], { angle: i * 7 }));
    for (let i = 0; i < others; i++) add(`other${i}`, [20 + i * 0.05, 20, 0.2 + i * 0.4], [0.3, 0.3, 0.3], { type: i % 2 ? "sphere" : "quad" });
    step(90);
    return pile.map(slot => { const { x, y, z, spin } = at(slot); return [x, y, z, ...spin]; });
  };
  assert.deepEqual(build(8), build(0));
});

test("a text update keeps what it leaves out", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    await r({ "$entityInit": "#game" }, context);
    await r({ "$entityAdd": "score", type: "quad" }, context);
    const store = EntityNode.getStore(context, undefined), meta = store.meta[store.slot("score")]!;
    const update = async (text: unknown) => {
      await r({ "$entityUpdate": "score", text }, context);
      const { content, font, fill, msdf } = meta.text!;
      return [content, font, fill, msdf?.font];
    };
    assert.deepEqual(await update("1"), ["1", "16px sans-serif", "#ffffff", undefined]);
    assert.deepEqual(await update({ content: "2", font: "24px Arial", fill: "red" }), ["2", "24px Arial", "red", undefined]);
    assert.deepEqual(await update(3), ["3", "24px Arial", "red", undefined]);
    assert.deepEqual(await update({ fill: "blue" }), ["3", "24px Arial", "blue", undefined]);
    meta.text!.msdf = { font: "hud", size: 32 };
    assert.deepEqual(await update("4"), ["4", "24px Arial", "blue", "hud"]);
    assert.deepEqual(await update({ font: "12px Arial" }), ["4", "12px Arial", "blue", undefined]);
  } finally {
    r.destroy();
  }
});

test("slots are put in the order of a number they have, those with the same one staying as they are", () => {
  const numbers = [3, -1, 0, 1e-30, 3, -0.5, 1e9, 3, -1e9, 0.1], by = new Float32Array(numbers), slots = numbers.map((_, slot) => slot).reverse();
  const sort = (highest: boolean) => {
    const sorted = new Uint32Array([...slots, 99]);
    sortSlots(sorted, slots.length, by, highest);
    return [...sorted];
  };
  assert.deepEqual(sort(false), [...[...slots].sort((a, b) => by[a] - by[b]), 99]);
  assert.deepEqual(sort(true), [...[...slots].sort((a, b) => by[b] - by[a]), 99]);
});

test("what hasn't moved is drawn exactly where it is between two steps", () => {
  const store = new EntityStore();
  const still = store.add("still", "cube", "", [], undefined, { translation: [1.1, 2.3, 3.7], rotation: [0, 0.6, 0, 0.8] });
  const moving = store.add("moving", "cube", "", [], undefined, { translation: [0, 0, 0] });
  store.rows[moving * STRIDE + F_TX] = 10;
  for (const alpha of [0.1, 0.3, 0.7, 0.9]) {
    store.interpolationAlpha = alpha;
    const drawn = store.readDrawn(still, new Float64Array(7));
    assert.deepEqual([...drawn.subarray(0, 3)], [1.1, 2.3, 3.7].map(Math.fround));
    [0, 0.6, 0, 0.8].forEach((q, k) => assert.ok(Math.abs(drawn[3 + k] - q) < 1e-6));
    assert.ok(Math.abs(store.readDrawn(moving, drawn)[0] - 10 * alpha) < 1e-9);
  }
});

test("an entity says where it is drawn between two steps", () => {
  const resolver = createResolver([...coreNodes(), new EntityNode(), new PhysicsNode()]), context = {};
  resolver({ $entityInit: "world" }, context);
  resolver({ $entityAdd: "ball", type: "sphere", translation: [0, 2, 0], scale: [1, 1, 1] }, context);
  const store = EntityNode.getStore(context, undefined);
  store.rows[store.slot("ball") * STRIDE + F_TX] = 10;
  store.interpolationAlpha = 0.25;
  assert.deepEqual(resolver({ $entityGet: "ball", prop: "drawn" }, context), [2.5, 2, 0]);
  assert.equal(resolver({ $entityGet: "ball", prop: "worldX" }, context), 10);
});

test("a child is drawn where its parent is in each frame", () => {
  const store = new EntityStore();
  for (const [id, x] of [["other", 500], ["boat", 0], ["raft", 100], ["mast", 10], ["flag", 1]] as const) {
    store.add(id, "pivot", "", [], undefined, { translation: [x, 0, 0], scale: [1, 1, 1] });
  }
  store.setParent("mast", "boat");
  store.setParent("flag", "mast");
  const move = (id: string, x: number) => {
    const slot = store.slot(id);
    store.ownNumbers(slot)[store.ownBase(slot) + F_TX] = x;
    store.place(slot);
  };
  const drawn = (id: string) => store.readDrawn(store.slot(id), new Float64Array(7))[0];
  const drawnNext = (alpha = 1) => { store.interpolationAlpha = alpha; return drawn("flag"); };
  assert.equal(drawnNext(), 11);

  move("boat", 40);
  assert.equal(drawnNext(), 51, "moved with what carries its parent");
  assert.equal(drawnNext(0.25), 21, "a quarter of the way there");
  assert.equal(drawnNext(0.75), 41, "and three quarters");

  store.setParent("mast", "raft");
  assert.equal(drawn("flag"), 111, "attached to another in the middle of a frame");
  assert.equal(drawnNext(), 111);

  // The last entity takes the slot of the one that goes
  const slot = store.slot("flag");
  store.remove("other");
  assert.notEqual(store.slot("flag"), slot);
  assert.equal(drawn("flag"), 111);
  move("mast", 20);
  assert.equal(drawnNext(), 121, "in another slot");
  assert.equal(drawn("boat"), 40);
});

test("an entity is drawn while neither it nor one it is attached to is hidden", async () => {
  const r = physicsResolver();
  try {
    const context: Context = {};
    await r({ "$entityInit": "#game" }, context);
    const store = EntityNode.getStore(context, undefined);
    const drawn = () => ["boat", "lamp", "flame"].filter(id => store.rows[store.slot(id) * STRIDE + F_FLAGS] & FLAG_VISIBLE);
    const show = (id: string, visible: boolean) => r({ "$entityUpdate": id, visible }, context);
    await r({ "$entityAdd": "boat", type: "pivot" }, context);
    await r({ "$entityAdd": "lamp", type: "quad", parent: "boat" }, context);
    await r({ "$entityAdd": "flame", type: "quad", parent: "lamp", visible: false }, context);
    assert.deepEqual(drawn(), ["boat", "lamp"]);

    await show("boat", false);
    assert.deepEqual(drawn(), []);
    assert.equal(await r({ "$entityGet": "lamp", prop: "visible" }, context), true);
    await show("boat", true);
    assert.deepEqual(drawn(), ["boat", "lamp"], "the flame stays hidden");

    await show("lamp", false);
    await show("flame", true);
    assert.deepEqual(drawn(), ["boat"]);
    await show("lamp", true);
    assert.deepEqual(drawn(), ["boat", "lamp", "flame"]);

    await show("boat", false);
    await r({ "$entityUpdate": "lamp", parent: null }, context);
    assert.deepEqual(drawn(), ["lamp", "flame"]);
    await r({ "$entityUpdate": "lamp", parent: "boat" }, context);
    assert.deepEqual(drawn(), []);
  } finally {
    r.destroy();
  }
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

test("a threaded world walks, tells of contacts and drives joints as one without a worker does", async (t) => {
  const solid = { physics: true, fixed: true, group: "land", mask: ["who"] };
  const { tick, both, store, other, threaded } = await threadedWorld(t, { gravity: [0, -10, 0] }, [
    { "$entityAdd": "gone", ...solid, translation: [-20, 0, 0], scale: [1, 1, 1] },
    { "$entityAdd": "floor", ...solid, translation: [-50, -1, -50], scale: [100, 1, 100] },
    { "$entityAdd": "raft", ...solid, fixed: false, mass: 900, moveX: 1, moveY: 0, moveZ: 0, translation: [-2, 0, -2], scale: [4, 0.25, 4] },
    { "$entityAdd": "drawn", translation: [0, 0, 0], scale: [1, 1, 1] },
    { "$entityAdd": "who", type: "capsule", translation: [-0.3, 1, -0.9], scale: [0.6, 0.6, 1.8], rx: -90, physics: true, mass: 80, group: "who", mask: ["land"], stepHeight: 0.35, moveX: 0, moveZ: 0 },
    { "$entityAdd": "wheel", type: "cylinder", physics: true, mass: 20, group: "who", mask: [], translation: [10, 5, 0], scale: [1, 1, 0.3] },
    { "$jointAdd": "axle", type: "general", a: "wheel", limits: [{ linearAxes: [0, 1, 2], max: 0 }, { angularAxes: [0, 1], max: 0 }], drives: [{ type: "angular", axis: 2, velocityTarget: 90, maxForce: 50 }] },
  ]);
  const { r, context } = threaded, hits: unknown[] = context.hits = [];
  await r({ "$collisionOn": true, groups: ["who", "land"], on: "start", do: [{ "$push": [{ "$var": "hits" }, [{ "$var": "collisionB" }, { "$var": "collisionPoint" }, { "$var": "collisionSpeed" }, { "$var": "collisionImpulse" }]] }] }, context);
  for (let i = 0; i < 60; i++) await tick();
  await both({ "$entityRemove": "gone" });
  await both({ "$entityUpdate": "who", moveX: 1.5 });
  for (let i = 0; i < 60; i++) await tick();
  const on = (s: EntityStore) => s.meta[s.motion[s.slot("who") * MOTION + 21] - 1]?.id;
  assert.equal(on(store), "raft");
  assert.equal(on(other), "raft");
  for (const [id, at] of [["who", 0], ["who", 1], ["raft", 0], ["wheel", 6]] as const) {
    const [a, b] = [store, other].map(s => s.rows[s.slot(id) * STRIDE + at]);
    // The worker is a few steps behind, or took the change up a step later
    assert.ok(Math.abs(a - b) < 0.2, `${id} ${at}: ${a} and ${b}`);
  }
  const [[what, point, speed, impulse]] = hits as [string, number[], number, number][];
  assert.equal(what, "raft");
  assert.ok(point.length === 3 && speed > 1 && impulse > 80, `${point} at ${speed} by ${impulse}`);
});

test("a threaded world has the models, joints and water one on this thread has", async (t) => {
  const land = file([{ name: "land", mesh: 0, scale: [10, 1, 10], physics: { collider: { geometry: { mesh: 0 } } } }]), scene = (of: object, name: string) => new MeshNode().parseGLTF(of as Parameters<MeshNode["parseGLTF"]>[0], { name });
  const { tick, both, store, other } = await threadedWorld(t, { gravity: [0, -10, 0] }, [
    { "$meshRegister": "land", scene: await scene(land, "land") },
    { "$meshRegister": "car", scene: await scene(car(), "car") },
    { "$entityAdd": "land", mesh: "land", physics: true, fixed: true },
    { "$entityAdd": "car", mesh: "car", physics: true, translation: [0, 0.7, 0] },
    { "$entityAdd": "lake", type: "quad", physics: true, fixed: true, trigger: true, density: 1000, translation: [20, 0, -5], scale: [10, 3, 10] },
    { "$entityAdd": "float", type: "quad", physics: true, mass: 500, translation: [25, 3, 0], scale: [1, 1, 1] },
  ]);
  const at = (from: EntityStore, id: string) => [...from.rows.subarray(from.slot(id) * STRIDE, from.slot(id) * STRIDE + 3)];
  const alike = (what: string, by: number) => {
    for (const id of ["car", "float", ...WHEELS.map(([name]) => `car/wheel${name}`)]) at(store, id).forEach((v, k) => assert.ok(Math.abs(v - at(other, id)[k]) <= by, `${what}, ${id}: ${at(store, id)} and ${at(other, id)}`));
  };
  await tick();
  for (let i = 0; i < 90; i++) { await tick(); alike(`after ${i + 2} steps`, 1e-4); }
  assert.notEqual(store.disturbed, null, "a worker steps it");
  // One that comes later, with shapes the worker hasn't been sent
  await both({ "$meshRegister": "crate", scene: await scene(file([{ name: "crate", physics: collider(0) }], { shapes: [boxShape(0.8, 0.8, 0.8)] }), "crate") });
  await both({ "$entityAdd": "crate", mesh: "crate", physics: true, translation: [-6, 1, 0] });
  await both({ "$jointUpdate": ["car/axleBL", "car/axleBR"], drives: [{ type: "angular", axis: 0, velocityTarget: 1000, maxForce: 600 }] });
  for (let i = 0; i < 90; i++) await tick();
  // It takes up what it is told a step later or two
  alike("driving", 0.4);
  assert.ok(Math.abs(at(store, "car")[2]) > 1, "it drives");
  for (const from of [store, other]) assert.ok(Math.abs(at(from, "crate")[1] - 0.4) < 0.01, `the crate lies at ${at(from, "crate")}`);
});

test("a capsule lies on its side and stands on its end if it is held up", async () => {
  for (const [more, height] of [[{ rx: 90 }, 5], [{ fixedRotation: true }, 15]] as const) {
    const { r, step, get } = await floorWorld({ type: "capsule", scale: [10, 10, 30], translation: [20, 0, 20], ...more });
    try {
      await step(180);
      near(await get("bullet", "tz") + 15, height, "its middle");
      near(await get("bullet", "tx"), 20, "it doesn't roll");
    } finally {
      r.destroy();
    }
  }
});

test("a loop with a step in every frame has a body where it is at the end of each", async t => {
  const { wait, other } = await threadedWorld(t, { gravity: [0, 0], everyFrame: true }, [
    { "$entityAdd": "a", physics: true, translation: [0, 0], scale: [1, 1], vx: 100 },
    { "$entityAdd": "still", physics: true, translation: [0, 50], scale: [1, 1] },
  ]);
  // The first frame has no time of its own yet
  await wait(16);
  const x = () => other.rows[other.slot("a") * STRIDE + F_TX];
  let at = x(), steps = other.clock;
  for (const ms of [6, 9, 16, 5]) {
    await wait(ms);
    at += ms / 10;
    assert.ok(Math.abs(x() - at) < 1e-3, `${x()} after ${ms} ms, not ${at}`);
    assert.equal(other.interpolationAlpha, 1);
  }
  // One that takes long is gone through in several steps, and one that takes hardly any waits for the next
  await wait(50);
  assert.ok(Math.abs(x() - (at += 5)) < 1e-3);
  steps = other.clock;
  await wait(1);
  assert.equal(other.clock, steps);
  await wait(7);
  assert.ok(Math.abs(x() - (at += 0.8)) < 1e-3);
});

test("a body at rest falls asleep after as long at any rate", () => {
  for (const hz of [60, 82, 144, 164, 240, 480]) {
    const { store, add, at } = bodyWorld(DOWN_3D), box = add("box", [0, 0, 0.5], [1, 1, 1]);
    add("floor", [0, 0, -0.5], [10, 10, 1], { fixed: true });
    let steps = 0;
    while (!at(box).asleep && steps < hz * 5) {
      physicsStep(store, { gravity: DOWN_3D, damping: 0, bounds: null }, 1 / hz);
      steps++;
    }
    assert.ok(Math.abs(steps / hz - 1.5) < 0.05, `${steps / hz} s at ${hz} Hz`);
  }
});

test("a body that slows down for a moment only doesn't fall asleep at a high rate", () => {
  // Thrown up without a floor, it hangs still at the top
  for (const hz of [60, 240]) {
    const { store, add, at } = bodyWorld([0, 0, -0.05]), ball = add("ball", [0, 0, 0], [1, 1, 1], { type: "sphere", vz: 0.05 });
    for (let i = 0; i < hz * 3; i++) physicsStep(store, { gravity: [0, 0, -0.05], damping: 0, bounds: null }, 1 / hz);
    assert.ok(!at(ball).asleep && at(ball).vz < -0.05, `at ${hz} Hz`);
  }
});
