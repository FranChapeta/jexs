import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createResolver, coreNodes, type Context } from "@jexs/core";
import { CollisionNode, EntityNode, JointNode, MeshNode, PhysicsNode } from "../src/index.js";
import { findCenter, spinOn } from "../src/bodies.js";
import { F_TX, F_FLAGS, FLAG_HIDDEN, MOTION, M_FRICTION, M_MASS, M_WX, M_WY, M_WZ, SHAPE_NONE, STRIDE } from "../src/EntityStore.js";
import { box, car, collider, file, WHEELS } from "./models.js";

const DT = 1 / 60;

async function createWorld(t: TestContext, { gravity = [0, -10, 0], shared = false } = {}) {
  const r = createResolver([...coreNodes(), new EntityNode(), new PhysicsNode(), new CollisionNode(), new JointNode(), new MeshNode()]);
  const context: Context = { log: [] };
  t.after(() => r.destroy());
  const run = (step: object) => r(step, context);
  await run({ $entityInit: "#game", shared });
  await run({ $physicsInit: true, start: false, gravity });
  const store = () => EntityNode.getStore(context, undefined);
  return {
    run, store, log: context.log as unknown[],
    load: async (id: string, of: ReturnType<typeof file>, more: object = {}) => run({ $meshRegister: id, scene: await new MeshNode().parseGLTF(of, { name: id }), ...more }),
    floor: () => run({ $entityAdd: "floor", type: "quad", translation: [-500, -1, -500], scale: [1000, 1, 1000], physics: true, fixed: true, group: "land" }),
    steps: async (count: number, dt = DT) => { for (let i = 0; i < count; i++) await run({ $physicsStep: true, dt }); },
    at: (id: string) => { const s = store(), b = s.slot(id) * STRIDE + F_TX; return [...s.rows.subarray(b, b + 3)]; },
    get: (id: string, prop: string) => run({ $entityGet: id, prop }) as Promise<number>,
  };
}
const near = (got: number, want: number, by: number, what: string) => assert.ok(Math.abs(got - want) <= by, `${what}: ${got}, not ${want}`);
const all = (got: ArrayLike<number>, want: number[], by: number, what: string) => want.forEach((w, k) => near(got[k], w, by, `${what} [${k}]`));

test("an entity whose model has a box as its root collides as that box", async t => {
  const w = await createWorld(t);
  await w.floor();
  await w.load("can", file([{ name: "can", physics: { ...collider(0, { physicsMaterial: 0 }), motion: { mass: 3 } }, children: [1] }, { name: "look", mesh: 0 }],
    { shapes: [box(0.4, 0.6, 0.4)], physics: { physicsMaterials: [{ dynamicFriction: 0.2, restitution: 0.1 }] } }));
  await w.run({ $entityAdd: "a", mesh: "can", translation: [0, 2, 0], physics: true });
  await w.run({ $entityAdd: "b", mesh: "can", translation: [3, 2, 0], physics: true, mass: 7, friction: 0.9 });
  assert.deepEqual([await w.get("a", "mass"), await w.get("a", "friction"), await w.get("b", "mass"), await w.get("b", "friction")].map(n => +n.toFixed(4)), [3, 0.2, 7, 0.9]);
  const s = w.store(), held = (id: string) => s.motion[s.slot(`${id}/can`) * MOTION + M_FRICTION];
  assert.deepEqual([held("a"), held("b")], [0.2, 0.9], "what the entity says counts for more");
  await w.steps(200);
  // Its place is that of its root, in the middle of the box
  all(w.at("a"), [0, 0.3, 0], 0.005, "where it lies");
});

test("the parts of a model collide where they are, and it is one body with the mass of all of them", async t => {
  const w = await createWorld(t);
  // A hammer: a heavy head of 0.4 at the end of a handle as large as a fourth of it, so its middle is nearer the head
  await w.load("hammer", file([
    { name: "hammer", children: [1, 2] },
    { name: "head", translation: [1, 0, 0], physics: collider(0) },
    { name: "handle", translation: [0, 0, 0], physics: collider(1) },
  ], { shapes: [box(0.4, 0.4, 0.4), box(1.6, 0.1, 0.1)] }));
  await w.run({ $entityAdd: "a", mesh: "hammer", translation: [0, 3, 0], ry: 90, physics: true, mass: 2 });
  const s = w.store(), slot = s.slot("a");
  assert.equal(s.shapeType[slot], SHAPE_NONE);
  // Turned by 90 about y, its x runs along -z
  const x = 0.064 / (0.064 + 0.016);
  all(findCenter(s, slot), [0, 3, -x], 1e-5, "the middle of its mass");
  assert.ok(s.joints.length === 0);

  await w.floor();
  await w.steps(400);
  const lowest = Math.min(w.at("a/head")[1] - 0.2, w.at("a/handle")[1] - 0.05);
  assert.ok(lowest > -0.01 && lowest < 0.2, `it lies on the floor: ${lowest}`);
  near(w.at("a/head")[1], 0.2, 0.02, "the head lies flat");
  near(await w.get("a", "vy"), 0, 1e-6, "it is at rest");
});

test("a body of several boxes turns as the one box they make up", async t => {
  const w = await createWorld(t, { gravity: [0, 0, 0] });
  await w.load("two", file([{ name: "two", children: [1, 2] },
    { name: "left", translation: [-0.5, 0, 0], physics: collider(0) }, { name: "right", translation: [0.5, 0, 0], rotation: [0, 0, 1, 0], physics: collider(0) },
  ], { shapes: [box(1, 0.5, 0.25)] }));
  await w.load("one", file([{ name: "one", physics: collider(0) }], { shapes: [box(2, 0.5, 0.25)] }));
  for (const [id, z] of [["two", 0], ["one", 5]] as const) await w.run({ $entityAdd: id, mesh: id, translation: [0, 0, z], rx: 20, rz: 30, physics: true, mass: 2 });
  await w.run({ $entityAdd: "plain", type: "quad", translation: [-1, -0.25, 9.875], scale: [2, 0.5, 0.25], physics: true, mass: 2 });
  const s = w.store();
  for (const id of ["two", "one"]) {
    const { motion } = s, m = s.slot(id) * MOTION;
    motion.set([1, 5, 2], m + M_WX);
  }
  for (let i = 0; i < 120; i++) for (const id of ["two", "one"]) spinOn(s, s.slot(id), DT, false);
  const spin = (id: string) => [M_WX, M_WY, M_WZ].map(k => s.motion[s.slot(id) * MOTION + k]);
  all(spin("two"), spin("one"), 1e-4, "it tumbles alike");
  assert.ok(Math.hypot(...spin("one").map((v, k) => v - [1, 5, 2][k])) > 0.1, "and not about one axis");
  // A push off the middle
  for (const [id, z] of [["two", 0], ["one", 5]] as const) {
    await w.run({ $entityUpdate: id, translation: [0, 0, z], rotation: [0, 0, 0, 1], spinX: 0, spinY: 0, spinZ: 0 });
    await w.run({ $physicsApply: id, impulse: [0, 1, 0], at: [0.8, 0, z] });
  }
  await w.run({ $physicsApply: "plain", impulse: [0, 1, 0], at: [0.8, 0, 10] });
  assert.ok(Math.abs(spin("plain")[2]) > 0.1);
  all(spin("two"), spin("plain"), 1e-4, "a push turns it as a plain box");
  all(spin("one"), spin("plain"), 1e-4, "and the one box too");
});

test("cylinders, capsules, cones and spheres stand along y", async t => {
  const w = await createWorld(t);
  await w.floor();
  const shapes = [{ type: "cylinder", cylinder: { height: 1, radiusTop: 0.3, radiusBottom: 0.3 } }, { type: "capsule", capsule: { height: 0.6, radiusTop: 0.2, radiusBottom: 0.2 } },
    { type: "cylinder", cylinder: { height: 1, radiusTop: 0, radiusBottom: 0.4 } }, { type: "sphere", sphere: { radius: 0.35 } }];
  const heights = [0.5, 0.5, 0.5, 0.35];
  for (const i of shapes.keys()) {
    await w.load(`m${i}`, file([{ name: "m", physics: collider(i) }], { shapes }));
    await w.run({ $entityAdd: `e${i}`, mesh: `m${i}`, translation: [i * 3, 1, 0], physics: true, fixedRotation: true });
  }
  await w.steps(200);
  for (const [i, height] of heights.entries()) near(w.at(`e${i}`)[1], height, 0.01, JSON.stringify(shapes[i]));
});

test("a mesh as the collider lets through what its holes let through", async t => {
  const w = await createWorld(t);
  await w.load("house", file([{ name: "house", children: [1] }, { name: "floor", mesh: 0, physics: { collider: { geometry: { mesh: 0 } } } }]));
  await w.run({ $entityAdd: "house", mesh: "house", translation: [0, 1, 0], physics: true, fixed: true });
  for (const [id, x] of [["on", 0], ["off", 7]] as const) await w.run({ $entityAdd: id, type: "sphere", translation: [x, 2, 0], scale: [0.5, 0.5, 0.5], physics: true });
  await w.steps(120);
  near(w.at("on")[1], 1, 0.02, "on it");
  assert.ok(w.at("off")[1] < -5, "beside it");
});

test("a node with a trigger only tells, and filters say what collides with what", async t => {
  const w = await createWorld(t);
  await w.floor();
  await w.load("trap", file([{ name: "trap", children: [1] }, { name: "jaws", physics: { trigger: { geometry: { shape: 0 }, collisionFilter: 0 } } }],
    { shapes: [box(1, 1, 1)], physics: { collisionFilters: [{ collisionSystems: ["jaws"], collideWithSystems: ["foot"] }] } }));
  await w.run({ $entityAdd: "trap", mesh: "trap", translation: [0, 0.5, 0], physics: true, fixed: true });
  await w.run({ $collisionOn: true, groups: ["jaws", "foot"], on: "start", do: [{ $push: [{ $var: "log" }, [{ $var: "collisionA" }, { $var: "collisionB" }]] }] });
  await w.run({ $entityAdd: "foot", type: "sphere", group: "foot", mask: ["land"], translation: [-0.1, 3, -0.1], scale: [0.2, 0.2, 0.2], physics: true });
  await w.run({ $entityAdd: "stone", type: "sphere", group: "stone", mask: ["land"], translation: [0.2, 3, 0.2], scale: [0.2, 0.2, 0.2], physics: true });
  await w.steps(120);
  assert.equal(w.log.length, 1);
  assert.match(JSON.stringify(w.log[0]), /trap.*foot/);
  near(w.at("foot")[1], 0, 0.02, "it falls through to the floor");
});

test("what can't be taken in is said, by the name of the node", async () => {
  const fails = async (of: ReturnType<typeof file>, why: RegExp) => assert.rejects(async () => new MeshNode().parseGLTF(of, { name: "m" }), why);
  const shapes = [box(1, 1, 1), { type: "plane" }, { type: "capsule", capsule: { height: 1, radiusTop: 0.1, radiusBottom: 0.2 } }];
  await fails(file([{ name: "log", physics: { collider: { geometry: { mesh: 0, convexHull: true } } } }], { shapes }), /'log'.*convexHull/);
  await fails(file([{ name: "log", physics: collider(1) }], { shapes }), /'log'.*plane/);
  await fails(file([{ name: "log", physics: collider(2) }], { shapes }), /'log'.*both ends/);
  await fails(file([{ name: "log", physics: collider(7) }], { shapes }), /'log'.*doesn't have/);
  await fails(file([{ name: "log", physics: { ...collider(0), trigger: { geometry: { shape: 0 } } } }], { shapes }), /'log'.*both/);
  await fails(file([{ name: "log", physics: { motion: { gravityFactor: 0 } } }], { shapes }), /'log'.*gravityFactor/);
});

test("one node of a file is a model of its own, wherever it is in it", async t => {
  const w = await createWorld(t);
  const pack = file([
    { name: "can", translation: [5, 0, 0], physics: collider(0), children: [2] }, { name: "box", translation: [9, 0, 0], physics: collider(1), children: [3] },
    { name: "steel", mesh: 0 }, { name: "wood", mesh: 0, translation: [0, 1, 0] },
  ], { shapes: [box(1, 1, 1), box(2, 2, 2)], scene: [0, 1] });
  await w.load("box", pack, { node: "box" });
  await w.run({ $entityAdd: "a", mesh: "box", translation: [1, 0, 0], physics: true, fixed: true });
  all(w.at("a"), [1, 0, 0], 1e-6, "where it is put");
  all(w.at("a/wood"), [1, 1, 0], 1e-6, "its part");
  assert.equal(w.store().slot("a/steel"), -1);
  all(w.store().getSolidBox(w.store().slot("a")).subarray(3), [2, 2, 2], 1e-6, "its size");
  await assert.rejects(async () => w.load("x", pack, { node: "nothing" }), /no node 'nothing'.*'can', 'box'/);
});

test("a car whose file has its wheels on sprung joints stands, drives and stops", async t => {
  const w = await createWorld(t);
  await w.floor();
  await w.load("car", car());
  await w.run({ $entityAdd: "car", mesh: "car", translation: [0, 0.7, 0], physics: true });
  const s = w.store();
  assert.equal(s.joints.length, 4);
  assert.deepEqual(WHEELS.map(([name]) => s.motion[s.slot(`car/wheel${name}`) * MOTION + M_MASS]), [20, 20, 20, 20]);
  await w.steps(300);
  const [x, y, z] = w.at("car");
  near(x, 0, 0.01, "x"); near(z, 0, 0.01, "z");
  // Each spring holds a fourth of it
  near(y, 0.6 - 3000 / 35000, 0.02, "how high it stands");
  near(w.at("car/wheelFL")[1], 0.35, 0.02, "its wheels");
  near(await w.get("car", "vy"), 0, 1e-6, "at rest");

  const back = ["car/axleBL", "car/axleBR"];
  await w.run({ $jointUpdate: back, drives: [{ type: "angular", axis: 0, velocityTarget: 10 / 0.35 * 180 / Math.PI, maxForce: 800 }] });
  await w.steps(300);
  const fast = await w.get("car", "vz");
  assert.ok(Math.abs(fast) > 8 && Math.abs(fast) < 11, `it drives: ${fast}`);
  near(w.at("car/wheelFL")[2] - w.at("car")[2], 1.3, 0.05, "its wheels are with it");
  await w.run({ $jointUpdate: back, drives: [{ type: "angular", axis: 0, velocityTarget: 0, maxForce: 3000 }] });
  await w.steps(300);
  near(await w.get("car", "vz"), 0, 0.05, "it stops");
});

test("the wheels go with the car as it is put elsewhere, hidden and removed", async t => {
  const w = await createWorld(t);
  await w.load("car", car());
  await w.run({ $entityAdd: "car", mesh: "car", translation: [0, 5, 0], physics: true });
  const s = w.store();
  await w.run({ $entityUpdate: "car", translation: [10, 5, 0], ry: 90 });
  // Turned by 90 about y: what was along z is along x
  all(w.at("car/wheelFR"), [11.3, 4.75, -0.9], 1e-4, "its wheel");
  await w.run({ $entityMove: "car", translation: [20, 5, 0] });
  all(w.at("car/wheelFR"), [21.3, 4.75, -0.9], 1e-4, "moved");
  await w.run({ $entityUpdate: "car", visible: false });
  assert.ok(s.rows[s.slot("car/wheelFR") * STRIDE + F_FLAGS] & FLAG_HIDDEN);
  await w.run({ $entityUpdate: "car", visible: true });
  assert.ok(!(s.rows[s.slot("car/wheelFR") * STRIDE + F_FLAGS] & FLAG_HIDDEN));
  await w.run({ $entityAdd: "other", mesh: "car", translation: [0, 5, 0], physics: true });
  await w.run({ $entityRemove: "car" });
  assert.equal(s.slot("car/wheelFR"), -1);
  assert.equal(s.joints.length, 4);
  await w.run({ $entityRemove: "other" });
  assert.equal(s.count, 0);
  await w.steps(1);
  assert.equal(s.joints.length, 0);
});

/** Someone whose foot is a capsule 1.8 high, with a head above it for hits alone. */
const walker = () => file([{ name: "who", translation: [0, 0, 0], children: [1, 2] },
  { name: "foot", translation: [0, 0.9, 0], physics: collider(0) }, { name: "head", translation: [0, 1.7, 0], physics: collider(1, { collisionFilter: 0 }) }],
{ shapes: [{ type: "capsule", capsule: { height: 1.2, radiusTop: 0.3, radiusBottom: 0.3 } }, { type: "sphere", sphere: { radius: 0.15 } }],
  physics: { collisionFilters: [{ collisionSystems: ["heads"], collideWithSystems: ["shots"] }] } });

test("a model walks on the lowest of its upright shapes", async t => {
  const w = await createWorld(t);
  await w.floor();
  for (let i = 0; i < 5; i++) await w.run({ $entityAdd: `up${i}`, type: "quad", translation: [1 + i * 0.3, 0, -2], scale: [0.3, 0.2 * (i + 1), 4], physics: true, fixed: true });
  await w.run({ $entityAdd: "top", type: "quad", translation: [2.5, 0, -2], scale: [10, 1, 4], physics: true, fixed: true });
  await w.load("who", walker());
  await w.run({ $entityAdd: "who", mesh: "who", physics: true, mass: 80, fixedRotation: true, stepHeight: 0.35, moveX: 0, moveZ: 0 });
  await w.steps(60);
  near(w.at("who")[1], 0, 1e-3, "on the floor");
  assert.equal(await w.get("who", "standsOn"), "floor");
  await w.run({ $entityUpdate: "who", moveX: 3 });
  await w.steps(100);
  near(w.at("who")[1], 1, 0.02, "up the stairs");
  assert.ok(w.at("who")[0] > 3.5, "without being held up");
  assert.equal(await w.get("who", "standsOn"), "top");
});

test("a shot at a head says it was the head", async t => {
  const w = await createWorld(t, { gravity: [0, 0, 0] });
  await w.load("who", walker());
  await w.run({ $entityAdd: "who", mesh: "who", physics: true, fixed: true });
  await w.run({ $collisionOn: true, groups: ["heads", "shots"], on: "start", do: [{ $push: [{ $var: "log" }, { $var: "collisionPartA" }] }, { $push: [{ $var: "log" }, { $var: "collisionA" }] }] });
  await w.run({ $entityAdd: "shot", type: "sphere", group: "shots", mask: ["heads"], translation: [-2, 1.65, -0.05], scale: [0.1, 0.1, 0.1], physics: true, vx: 20 });
  await w.steps(20);
  assert.equal(w.log.length, 2);
  assert.match(JSON.stringify(w.log), /head/);
});

test("a ray meets a capsule on its side and on either end", async t => {
  const w = await createWorld(t, { gravity: [0, 0, 0] });
  await w.load("who", walker());
  await w.run({ $entityAdd: "who", mesh: "who", physics: true, fixed: true });
  const ray = (y: number) => w.run({ $physicsRaycast: true, from: [0, y, 3], dir: [0, 0, -1], bodies: true }) as Promise<{ part: string; distance: number }[]>;
  for (const [y, distance] of [[0.1, 3 - Math.sqrt(0.09 - 0.04)], [0.5, 2.7], [1.2, 2.7]]) {
    const [hit] = await ray(y);
    assert.equal(hit?.part, "foot", `at ${y}`);
    near(hit.distance, distance, 1e-4, `at ${y}`);
  }
  assert.deepEqual(await ray(1.9), []);
});

test("one that walks turns about what it stands on, wherever its limbs are", async t => {
  const w = await createWorld(t);
  await w.floor();
  await w.load("who", file([{ name: "who", translation: [0, 0, 0], children: [1, 2] }, { name: "foot", translation: [0, 0.9, 0], physics: collider(0) },
    { name: "arm", translation: [0.6, 1.3, 0], physics: collider(1, { collisionFilter: 0 }) }],
  { shapes: [{ type: "capsule", capsule: { height: 1.2, radiusTop: 0.3, radiusBottom: 0.3 } }, { type: "sphere", sphere: { radius: 0.3 } }],
    physics: { collisionFilters: [{ collisionSystems: ["limb"], collideWithSystems: ["blow"] }] } }));
  await w.run({ $entityAdd: "who", mesh: "who", physics: true, mass: 80, stepHeight: 0.35, moveX: 0, moveZ: 0, spinY: 90 });
  await w.steps(60);
  near(w.at("who")[0], 0, 1e-3, "it stays where it is along x");
  near(w.at("who")[2], 0, 1e-3, "and along z");
  all(w.at("who/arm"), [0, 1.3, -0.6], 0.02, "its arm goes round with it, though nothing can touch that");
  await w.run({ $collisionOn: true, groups: ["limb", "blow"], on: "start", do: [{ $push: [{ $var: "log" }, { $var: "collisionPartA" }] }] });
  await w.run({ $entityUpdate: "who", spinY: 0 });
  await w.run({ $entityAdd: "blow", type: "sphere", group: "blow", mask: ["limb"], translation: [-0.1, 1.2, -1.6], scale: [0.2, 0.2, 0.2], physics: true, vz: 6 });
  await w.steps(15);
  assert.equal(w.log.length, 1, "until there is something that can");
});

test("a door swings in a frame that is fixed, no farther than its hinge lets it", async t => {
  const w = await createWorld(t);
  await w.load("door", file([
    { name: "frame", children: [1, 2] },
    { name: "leaf", translation: [0.5, 1, 0], children: [3], physics: { ...collider(0), motion: { mass: 20 } } },
    { name: "hinge", translation: [0, 1, 0], physics: { joint: { connectedNode: 3, joint: 0 } } },
    { name: "edge", translation: [-0.5, 0, 0] },
  ], { shapes: [box(1, 2, 0.05)], physics: { physicsJoints: [{ limits: [{ linearAxes: [0, 1, 2], min: 0, max: 0 }, { angularAxes: [0, 2], min: 0, max: 0 }, { angularAxes: [1], min: 0, max: Math.PI / 2 }] }] } }));
  await w.run({ $entityAdd: "door", mesh: "door", physics: true, fixed: true });
  await w.steps(60);
  all(w.at("door/leaf"), [0.5, 1, 0], 0.01, "it hangs");
  await w.run({ $physicsApply: "door/leaf", impulse: [0, 0, -2], at: [1, 1, 0] });
  await w.steps(180);
  all(w.at("door/leaf"), [0, 1, -0.5], 0.03, "it is open");
  all(w.at("door"), [0, 0, 0], 0, "the frame");
});

test("the shapes of a model change with it", async t => {
  const w = await createWorld(t);
  await w.floor();
  for (const [id, size] of [["small", 1], ["big", 2]] as const) await w.load(id, file([{ name: "m", physics: collider(0) }], { shapes: [box(size, size, size)] }));
  await w.run({ $entityAdd: "a", mesh: "small", translation: [0, 2, 0], physics: true });
  await w.steps(120);
  near(w.at("a")[1], 0.5, 0.01, "small");
  await w.run({ $entityUpdate: "a", mesh: "big", translation: [0, 3, 0] });
  await w.steps(120);
  near(w.at("a")[1], 1, 0.01, "big");
});

test("what an entity says of its mass or friction counts even if it is what it would have had", async t => {
  const w = await createWorld(t);
  await w.load("car", car());
  await w.run({ $entityAdd: "a", mesh: "car", physics: true, mass: 1, friction: 0.6 });
  const s = w.store(), slot = s.slot("a");
  assert.equal(await w.get("a", "mass"), 1);
  assert.equal(await w.get("a", "friction"), 0.6);
  assert.equal(s.motion[slot * MOTION + M_FRICTION], 0.6);
});

test("giving an entity the mesh it has leaves the joints of its model as they were set", async t => {
  const w = await createWorld(t);
  await w.load("car", car());
  await w.run({ $entityAdd: "a", mesh: "car", physics: true });
  const target = () => w.store().joints.find(j => j.id === "a/axleFL")?.drives?.[0].velocityTarget;
  await w.run({ $jointUpdate: "a/axleFL", drives: [{ type: "angular", axis: 0, velocityTarget: 900, maxForce: 400 }] });
  const before = target(), count = w.store().joints.length;
  await w.run({ $entityUpdate: "a", mesh: "car" });
  assert.equal(target(), before);
  assert.equal(w.store().joints.length, count);
});

test("a model added asleep is asleep with all of its parts", async t => {
  const w = await createWorld(t);
  await w.load("car", car());
  await w.run({ $entityAdd: "a", mesh: "car", physics: true, asleep: true });
  for (const id of ["a", ...WHEELS.map(([name]) => `a/wheel${name}`)]) assert.equal(await w.get(id, "asleep"), true, id);
  await w.run({ $entityUpdate: "a", asleep: false });
  assert.equal(await w.get("a/wheelFL", "asleep"), false);
});

test("looks a mesh brings are read as those an entity is given", async t => {
  const w = await createWorld(t);
  const scene = await new MeshNode().parseGLTF(file([{ name: "a", children: [1] }, { name: "look", mesh: 0 }]), { name: "can" });
  for (const mesh of Object.values(scene.meshes)) mesh.looks = { outline: true, drawDistance: "50" };
  await w.run({ $meshRegister: "can", scene });
  await w.run({ $entityAdd: "a", mesh: "can" });
  const part = w.store().meta.find(m => m?.meshId && m.meshId !== "can")?.id ?? "";
  assert.equal(typeof await w.get(part, "outline"), "object");
  assert.equal(await w.get(part, "drawDistance"), 50);
});

test("a joint in a file with a range over several axes is refused", async t => {
  const w = await createWorld(t);
  const joint = file([
    { name: "a", children: [1], physics: { ...collider(0), motion: { mass: 1 } } },
    { name: "j", physics: { joint: { connectedNode: 0, joint: 0 } } },
  ], { shapes: [box(1, 1, 1)], physics: { physicsJoints: [{ limits: [{ angularAxes: [1, 2], max: 0.785 }] }] } });
  await assert.rejects(async () => w.load("j", joint), /has a `joint` that isn't supported/);
});
