import { test } from "node:test";
import assert from "node:assert/strict";
import { createResolver, coreNodes, type Context } from "@jexs/core";
import { CollisionNode, EntityNode, JointNode, MeshNode, PhysicsNode } from "../src/index.js";

/** A world that is stepped by hand, with gravity along y unless told otherwise. */
async function world(gravity: number[] = [0, -10, 0]) {
  const r = createResolver([...coreNodes(), new EntityNode(), new PhysicsNode(), new CollisionNode(), new JointNode(), new MeshNode()]);
  const context: Context = {};
  const run = (step: object) => r(step, context);
  await run({ "$entityInit": "#game" });
  await run({ "$physicsInit": true, start: false, gravity });
  return {
    r, run,
    steps: async (count: number, dt = 1 / 60) => { for (let i = 0; i < count; i++) await run({ "$physicsStep": true, dt }); },
    get: (id: string, prop: string) => run({ "$entityGet": id, prop }) as Promise<number>,
  };
}

const near = (got: number, wanted: number, by: number, what: string) => assert.ok(Math.abs(got - wanted) <= by, `${what}: ${got}, wanted ${wanted} within ${by}`);

const WHEELS = ["FL", "FR", "BL", "BR"], BACK = ["axleBL", "axleBR"], FRONT = ["axleFL", "axleFR"];

/** A car of 1200 on four wheels of 20, along x, on the ground at y = 0. */
async function addCar({ run }: Awaited<ReturnType<typeof world>>) {
  const add = (id: string, more: object) => run({ "$entityAdd": id, ...more });
  await add("car", { type: "quad", translation: [-2, 0.4, -0.8], scale: [4, 0.6, 1.6], physics: true, mass: 1200 });
  for (const [i, name] of WHEELS.entries()) {
    const x = i < 2 ? 1.3 : -1.3, z = i % 2 ? 0.95 : -0.95;
    await add(`wheel${name}`, { type: "cylinder", translation: [x - 0.35, 0, z - 0.11], scale: [0.7, 0.7, 0.22], physics: true, mass: 20, friction: 1 });
    // Both turned alike, their x along the axle
    await add(`hub${name}`, { type: "pivot", parent: `wheel${name}`, translation: [0.5, 0.5, 0.5], ry: -90 });
    await add(`arm${name}`, { type: "pivot", parent: "car", translation: [(x + 2) / 4, 0, (z + 0.8) / 1.6], ry: -90 });
    await run({
      "$jointAdd": `axle${name}`, type: "general", a: `arm${name}`, b: `hub${name}`,
      limits: [
        { linearAxes: [0, 2], max: 0 }, { linearAxes: [1], min: 0, max: 0, stiffness: 35000, damping: 3500 },
        { angularAxes: [2], min: 0, max: 0 }, { angularAxes: [1], min: 0, max: 0 },
      ],
      drives: [{ type: "angular", axis: 0, velocityTarget: 0, maxForce: 0 }],
    });
  }
}

const drive = (velocityTarget: number, maxForce: number) => ({ drives: [{ type: "angular", axis: 0, velocityTarget, maxForce }] });
const DEGREES = 180 / Math.PI;

test("a car on wheels stands still, and falls asleep", async () => {
  const w = await world();
  try {
    await w.run({ "$entityAdd": "ground", type: "quad", translation: [-500, -1, -500], scale: [1000, 1, 1000], physics: true, fixed: true });
    await addCar(w);
    for (const [when, dt] of [["in steps of a frame", 1 / 60], ["in long ones", 0.05]] as const) {
      await w.steps(Math.round(4 / dt), dt);
      near(await w.get("car", "worldX"), -2, 0.01, `${when}, where it was`);
      const [x, , z, turn] = await w.get("car", "rotation") as unknown as number[];
      near(Math.hypot(x, z), 0, 0.002, `${when}, it is level`);
      near(turn, 1, 0.001, `${when}, it looks ahead`);
      near(await w.get("car", "vy"), 0, 1e-9, `${when}, asleep`);
      await w.run({ "$physicsApply": "car", impulse: [0, 0.2, 0] });
    }
    // The springs give way by the weight they carry
    const [, y] = await w.get("car", "translation") as unknown as number[];
    near(y, 0.35 - 12000 / (4 * 35000), 0.02, "how low it stands");
  } finally {
    w.r.destroy();
  }
});

test("a motor at its wheels drives a car, a brake stops it, and it steers", async () => {
  const w = await world();
  try {
    await w.run({ "$entityAdd": "ground", type: "quad", translation: [-500, -1, -500], scale: [1000, 1, 1000], physics: true, fixed: true, friction: 1 });
    await addCar(w);
    await w.run({ "$jointUpdate": BACK, ...drive(-10 / 0.35 * DEGREES, 600) });
    await w.steps(60);
    // Twice 600 at a radius of 0.35, on a car of 1200 with wheels that have to be turned too
    near(await w.get("car", "vx"), 2.6, 0.3, "speeding up");
    await w.steps(360);
    near(await w.get("car", "vx"), 10, 0.2, "as fast as it is to go");
    near(await w.get("car", "worldZ"), -0.8, 0.2, "straight on");

    await w.run({ "$jointUpdate": [...BACK, ...FRONT], ...drive(0, 1500) });
    const from = await w.get("car", "worldX");
    await w.steps(180);
    near(await w.get("car", "vx"), 0, 0.01, "stopped");
    near(await w.get("car", "worldX") - from, 6, 1.5, "how far it took");

    await w.run({ "$jointUpdate": [...BACK, ...FRONT], ...drive(0, 0) });
    await w.run({ "$jointUpdate": BACK, ...drive(-4 / 0.35 * DEGREES, 600) });
    await w.run({ "$jointUpdate": FRONT, limits: [{ angularAxes: [1], min: 15, max: 15 }] });
    await w.steps(240);
    // A circle of the distance between its axles over the tangent of how far it steers
    near(Math.hypot(await w.get("car", "vx"), await w.get("car", "vz")) / Math.abs(await w.get("car", "spinY") / DEGREES), 2.6 / Math.tan(15 / DEGREES), 1.5, "the circle it goes round");
  } finally {
    w.r.destroy();
  }
});

test("a car shoved sideways is held by its tires", async () => {
  const w = await world();
  try {
    await w.run({ "$entityAdd": "ground", type: "quad", translation: [-500, -1, -500], scale: [1000, 1, 1000], physics: true, fixed: true, friction: 1 });
    await addCar(w);
    for (const id of ["car", ...WHEELS.map(n => `wheel${n}`)]) await w.run({ "$entityUpdate": id, vz: 4 });
    await w.steps(120);
    // v² / 2 g, for a friction of one
    near(await w.get("car", "worldZ"), -0.8 + 0.8, 0.25, "how far it slid");
  } finally {
    w.r.destroy();
  }
});

test("a drive goes to a place, and no harder than it may", async () => {
  const w = await world([0, 0, 0]);
  try {
    await w.run({ "$entityAdd": "rail", type: "pivot" });
    await w.run({ "$entityAdd": "lift", type: "quad", scale: [1, 1, 1], translation: [-0.5, -0.5, -0.5], physics: true, mass: 10 });
    await w.run({
      "$jointAdd": "motor", type: "general", a: "rail", b: "lift", limits: [{ linearAxes: [0, 2], max: 0 }, { angularAxes: [0, 1, 2], max: 0 }],
      drives: [{ type: "linear", axis: 1, positionTarget: 3, stiffness: 400, damping: 120 }],
    });
    await w.steps(240);
    near(await w.get("lift", "worldY"), 2.5, 0.01, "where it is driven to");
    await w.run({ "$jointUpdate": "motor", drives: [{ type: "linear", axis: 1, positionTarget: 1000, maxForce: 20 }] });
    await w.steps(60);
    near(await w.get("lift", "vy"), 2, 0.05, "20 of force on 10 for a second");
  } finally {
    w.r.destroy();
  }
});

test("a general joint keeps a door within its angles", async () => {
  const w = await world([0, 0, 0]);
  try {
    await w.run({ "$entityAdd": "frame", type: "pivot" });
    await w.run({ "$entityAdd": "leaf", type: "quad", translation: [0, -1, -0.05], scale: [1, 2, 0.1], physics: true, mass: 20 });
    await w.run({
      "$jointAdd": "hinge", type: "general", a: "frame", b: "leaf", anchorB: [0, 1, 0.05],
      limits: [{ linearAxes: [0, 1, 2], max: 0 }, { angularAxes: [0, 2], max: 0 }, { angularAxes: [1], min: 0, max: 110 }],
    });
    await w.run({ "$entityUpdate": "leaf", spinY: 200 });
    await w.steps(200);
    const [, qy, , qw] = await w.get("leaf", "rotation") as unknown as number[];
    near(2 * Math.atan2(qy, qw) * DEGREES, 110, 1, "stopped at its end");
    await w.run({ "$physicsApply": "leaf", impulse: [0, 0, 5], at: [-0.3, 0, -0.9] });
    await w.steps(10);
    assert.ok(Math.abs(await w.get("leaf", "worldY") + 1) < 1e-3, "it hangs where it hung");
  } finally {
    w.r.destroy();
  }
});

test("a joint with the world springs what stands on it upright", async () => {
  const w = await world();
  try {
    await w.run({ "$entityAdd": "ground", type: "quad", translation: [-50, -1, -50], scale: [100, 1, 100], physics: true, fixed: true });
    await w.run({ "$entityAdd": "board", type: "quad", translation: [-0.5, 0, -0.05], scale: [1, 1, 0.1], physics: true, mass: 20 });
    const tilt = async () => { const [x, , z] = await w.get("board", "rotation") as unknown as number[]; return Math.hypot(x, z); };
    await w.run({
      "$jointAdd": "up", type: "general", a: "board",
      limits: [{ angularAxes: [0], min: 0, max: 0, stiffness: 900, damping: 120 }, { angularAxes: [2], min: 0, max: 0, stiffness: 900, damping: 120 }],
    });
    await w.run({ "$physicsApply": "board", impulse: [0, 0, 1], at: [0, 1, 0] });
    await w.steps(180);
    assert.ok(await tilt() < 0.02, "it stands");
    await w.run({ "$jointRemove": "up" });
    await w.run({ "$physicsApply": "board", impulse: [0, 0, 1.5], at: [0, 1, 0] });
    await w.steps(180);
    assert.ok(await tilt() > 0.5, "without it, it fell over");
  } finally {
    w.r.destroy();
  }
});

test("a joint with the world as its first keeps a body upright, whichever way it turns", async () => {
  const w = await world();
  try {
    await w.run({ "$entityAdd": "ground", type: "quad", translation: [-50, -1, -50], scale: [100, 1, 100], physics: true, fixed: true, friction: 0 });
    // Thin from side to side and long along z, turned by 60 about y
    await w.run({ "$entityAdd": "board", type: "quad", translation: [-0.05, 0, -0.5], scale: [0.1, 1, 1], ry: 60, physics: true, mass: 20, friction: 0 });
    const read = async () => {
      const [x, y, z, q] = await w.get("board", "rotation") as unknown as number[];
      // Where its own y points, and how far its own z is turned from that of the world
      return { up: 1 - 2 * (x * x + z * z), way: Math.atan2(2 * (x * z + y * q), 1 - 2 * (x * x + y * y)) * DEGREES, lean: Math.asin(2 * (x * y + z * q)) * DEGREES };
    };
    await w.run({ "$jointAdd": "up", type: "general", b: "board", drives: [{ type: "angular", axis: 2, positionTarget: 0, stiffness: 2000, damping: 300 }] });
    await w.run({ "$physicsApply": "board", impulse: [2, 0, -3.46], at: [0, 1, 0] });
    await w.steps(180);
    const still = await read();
    assert.ok(still.up > 0.999, `it stands: ${still.up}`);
    await w.run({ "$entityUpdate": "board", spinY: 90 });
    await w.run({ "$jointUpdate": "up", drives: [{ type: "angular", axis: 2, positionTarget: 10 }] });
    await w.steps(60);
    const leant = await read();
    assert.ok(Math.abs(leant.way - still.way) > 45, `it is free to turn: from ${still.way} to ${leant.way}`);
    assert.ok(Math.abs(leant.lean - 10) < 4, `it leans: ${leant.lean}`);
    await assert.rejects(async () => w.run({ "$jointAdd": "none", type: "general" }), /needs an entity to hold/);
  } finally {
    w.r.destroy();
  }
});

test("a joint says what is wrong with it", async () => {
  const w = await world();
  try {
    await w.run({ "$entityAdd": "a" });
    await w.run({ "$entityAdd": "b" });
    const wrong = (more: object, message: RegExp) => assert.rejects(async () => w.run({ "$jointAdd": "j", type: "general", a: "a", b: "b", ...more }), message);
    await wrong({ limits: [{ max: 0 }] }, /either `linearAxes` or `angularAxes`/);
    await wrong({ limits: [{ linearAxes: [0], min: 2, max: 1 }] }, /`min` 2 above its `max` 1/);
    await wrong({ limits: [{ angularAxes: [1, 2], max: 30 }] }, /only hold them at 0/);
    await wrong({ limits: [{ linearAxes: [0], max: 1 }, { linearAxes: [0, 1], max: 0 }] }, /two limits for its linear 0 axis/);
    await wrong({ drives: [{ type: "linear", axis: 0 }, { type: "linear", axis: 0 }] }, /two drives/);
  } finally {
    w.r.destroy();
  }
});

test("with `remove` a limit or drive is taken from a joint", async () => {
  const w = await world();
  try {
    await w.run({ "$entityAdd": "a", type: "sphere", translation: [0, 5, 0], physics: true, fixed: true });
    await w.run({ "$entityAdd": "b", type: "sphere", translation: [2, 5, 0], physics: true });
    await w.run({ "$jointAdd": "j", type: "general", a: "a", b: "b", limits: [{ linearAxes: [0, 1, 2], max: 0 }] });
    await w.steps(30);
    near(await w.get("b", "worldY"), 5, 0.1, "held");
    await w.run({ "$jointUpdate": "j", limits: [{ linearAxes: [0, 1, 2], remove: true }] });
    await w.steps(30);
    assert.ok(await w.get("b", "worldY") < 4, "it falls");
  } finally {
    w.r.destroy();
  }
});
