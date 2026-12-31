import { test } from "node:test";
import assert from "node:assert/strict";
import { createResolver, coreNodes, type Context } from "@jexs/core";
import { CollisionNode, EntityNode, JointNode, MeshNode, PhysicsNode } from "../src/index.js";

const DT = 1 / 60;

/** A world with a floor whose top is at 0, and someone 1.8 tall on it at x and z 0, who steps 0.35 up. */
async function world(who: object = {}, gravity = [0, -10, 0]) {
  const r = createResolver([...coreNodes(), new EntityNode(), new PhysicsNode(), new CollisionNode(), new JointNode(), new MeshNode()]);
  const context: Context = { log: [] };
  const run = (step: object) => r(step, context);
  await run({ $entityInit: "#game" });
  await run({ $physicsInit: true, start: false, gravity });
  const solid = (id: string, x: number, y: number, z: number, w: number, h: number, d: number, more: object = {}) =>
    run({ $entityAdd: id, translation: [x, y, z], scale: [w, h, d], physics: true, fixed: true, group: "land", mask: ["who"], ...more });
  await solid("floor", -50, -1, -50, 100, 1, 100);
  // A capsule runs along z, so it is turned up
  await run({ $entityAdd: "who", type: "capsule", translation: [-0.3, 0.6, -0.9], scale: [0.6, 0.6, 1.8], rx: -90, physics: true, mass: 80,
    group: "who", mask: ["land"], stepHeight: 0.35, moveX: 0, moveZ: 0, ...who });
  const get = (prop: string, id = "who") => run({ $entityGet: id, prop }) as Promise<number>;
  return {
    r, run, solid, get, log: context.log as unknown[],
    /** How high its feet are, and where along x its middle is. */
    feet: async () => (await run({ $entityGet: "who", prop: "worldCenter" }) as number[])[1] - 0.9,
    x: async () => (await run({ $entityGet: "who", prop: "worldCenter" }) as number[])[0],
    steps: async (count: number, each?: (i: number) => Promise<void>) => {
      for (let i = 0; i < count; i++) { await run({ $physicsStep: true, dt: DT }); await each?.(i); }
    },
  };
}
const near = (got: number, want: number, by: number, what: string) => assert.ok(Math.abs(got - want) <= by, `${what}: ${got}, not ${want}`);

test("it stands on the ground, weighs on it, and falls asleep there", async () => {
  const w = await world();
  try {
    await w.run({ $collisionOn: true, groups: ["who", "land"], on: "stay", do: [{ $push: [{ $var: "log" }, { $var: "collisionImpulse" }] }] });
    await w.steps(100, async () => near(await w.feet(), 0, 1e-4, "its feet"));
    assert.equal(await w.get("standsOn"), "floor");
    near(w.log[50] as number, 80 * 10 * DT, 0.01, "what it weighs in a step");
    const calm = w.log.length;
    await w.steps(100);
    assert.ok(w.log.length < calm + 50, "asleep, it is no longer told of");
    assert.equal(await w.get("standsOn"), "floor");
  } finally { w.r.destroy(); }
});

test("it goes up stairs and down them without leaving the ground, and not up what is too high", async () => {
  const w = await world();
  try {
    for (let i = 0; i < 10; i++) await w.solid(`up${i}`, 2 + i * 0.3, 0, -2, 0.3, 0.2 * (i + 1), 4);
    await w.solid("top", 5, 0, -2, 3, 2, 4);
    for (let i = 0; i < 10; i++) await w.solid(`down${i}`, 8 + i * 0.3, 0, -2, 0.3, 0.2 * (9 - i) + 0.01, 4);
    await w.solid("wall", 14, 0, -2, 1, 0.5, 4);
    await w.run({ $entityUpdate: "who", moveX: 3 });
    let most = 0, before = await w.feet();
    await w.steps(330, async i => {
      const feet = await w.feet();
      assert.ok(await w.get("standsOn") !== null, `in the air at step ${i}, x ${await w.x()}`);
      assert.ok(Math.abs(feet - before) < 0.12, `it goes from ${before} to ${feet} at once`);
      most = Math.max(most, feet);
      before = feet;
    });
    near(most, 2, 0.01, "the top");
    const x = await w.x();
    assert.ok(x > 13.69 && x < 13.75, `it stops at the wall, over which its round end reaches a little: ${x}`);
    near(await w.feet(), 0, 0.01, "at its foot");
  } finally { w.r.destroy(); }
});

test("it goes up a slope as fast as on flat ground, at its height, and is not let up a steep one", async () => {
  const w = await world();
  try {
    // Land that rises by 30 degrees from x 2 on, is flat from 6 on, and rises by 60 from 10 on
    const slope = Math.tan(Math.PI / 6), top = 4 * slope, steep = Math.tan(Math.PI / 3);
    const line = [[-5, 0], [2, 0], [6, top], [10, top], [14, top + 4 * steep]], positions: number[] = [];
    for (let i = 1; i < line.length; i++) {
      const [[ax, ay], [bx, by]] = [line[i - 1], line[i]];
      positions.push(ax, ay, -5, ax, ay, 5, bx, by, 5, ax, ay, -5, bx, by, 5, bx, by, -5);
    }
    await w.run({ $entityRemove: "floor" });
    await w.run({ $meshRegister: "land", positions });
    await w.run({ $entityAdd: "land", type: "mesh", mesh: "land", physics: true, fixed: true, group: "land", mask: ["who"] });
    await w.run({ $entityUpdate: "who", moveX: 3 });
    await w.steps(180, async i => {
      const x = await w.x(), want = x < 2 ? 0 : x < 6 ? (x - 2) * slope : top;
      near(x, 3 * (i + 1) * DT, 1e-3, "how far it is");
      near(await w.feet(), want, 0.03, `its feet at ${x}`);
    });
    await w.steps(240);
    const x = await w.x();
    assert.ok(x > 9.8 && x < 10.4, `held at the foot of the steep slope: ${x}`);
    near(await w.feet(), top, 0.05, "and not up it");
  } finally { w.r.destroy(); }
});

test("it jumps, and is told how hard it lands", async () => {
  const w = await world();
  try {
    await w.steps(10);
    await w.run({ $collisionOn: true, groups: ["who", "land"], on: "start", do: [{ $push: [{ $var: "log" }, { $var: "collisionSpeed" }] }] });
    await w.run({ $physicsApply: "who", impulse: [0, 5, 0] });
    let most = 0;
    await w.steps(30, async () => { most = Math.max(most, await w.feet()); assert.equal(await w.get("standsOn"), null); });
    near(most, 1.25, 0.06, "how high it gets");
    await w.steps(60);
    near(await w.feet(), 0, 1e-3, "down again");
    near(w.log[w.log.length - 1] as number, 5, 0.3, "how fast it lands");
  } finally { w.r.destroy(); }
});

test("it goes along with what it stands on, turning too, and walks on it as on the ground", async () => {
  const w = await world();
  try {
    // A raft with no mass to speak of being moved: its speed is held
    await w.solid("raft", 5, 2, -2, 4, 0.5, 4, { fixed: false, mass: 5000, moveX: 2, moveZ: 0, ay: 10 });
    await w.run({ $entityMove: "who", translation: [6.7, 3.1, -0.9] });
    await w.steps(60);
    assert.equal(await w.get("standsOn"), "raft");
    near(await w.get("vx"), 2, 0.01, "carried along");
    const apart = await w.x() - await w.get("worldX", "raft");
    await w.run({ $entityUpdate: "who", moveX: 1 });
    await w.steps(60);
    near(await w.x() - await w.get("worldX", "raft") - apart, 1, 0.05, "a metre along it in a second");
    // Off it, it keeps what it had
    await w.run({ $physicsApply: "who", impulse: [0, 4, 0] });
    await w.steps(10);
    near(await w.get("vx"), 3, 0.05, "in the air");
  } finally { w.r.destroy(); }
});

test("it stands on an edge its middle is past, and steps over what is low while a trigger there is told of it", async () => {
  const w = await world({ translation: [-0.3, 1.6, -0.9] });
  try {
    await w.solid("ledge", -3, 0, -2, 2.9, 1, 4);
    await w.steps(30);
    near(await w.feet(), 1, 1e-3, "on the ledge that ends 0.1 before its middle");
    await w.solid("trap", 3, 0, -1, 0.3, 0.1, 2, { trigger: true });
    await w.solid("log", 5, 0, -2, 0.1, 0.2, 4);
    await w.run({ $collisionOn: true, groups: ["who", "land"], on: "start", do: [{ $push: [{ $var: "log" }, { $var: "collisionB" }] }] });
    await w.run({ $entityUpdate: "who", moveX: 3 });
    await w.steps(140);
    assert.ok(w.log.includes("trap"), `told of ${w.log}`);
    assert.ok(await w.x() > 6, "past the log");
  } finally { w.r.destroy(); }
});

test("it walks in a flat world too, where down is up", async () => {
  const w = await world({ type: "quad", translation: [0, -40], scale: [20, 40], rotation: [0, 0, 0, 1], stepHeight: 10, moveZ: null }, [0, 600]);
  try {
    await w.run({ $entityUpdate: "floor", translation: [-500, 0], scale: [1000, 20, 0] });
    for (let i = 0; i < 5; i++) await w.solid(`up${i}`, 60 + i * 20, -8 * (i + 1), 0, 20, 8 * (i + 1), 0);
    await w.solid("top", 160, -40, 0, 400, 40, 0);
    await w.run({ $entityUpdate: "who", moveX: 100 });
    await w.steps(150);
    near(await w.get("ty"), -80, 0.2, "on top of the stairs");
    near(await w.get("tx"), 250, 1, "without being held up");
    assert.equal(await w.get("standsOn"), "top");
  } finally { w.r.destroy(); }
});

test("what stands on a body that goes stands on nothing, and one that takes its slot isn't it", async () => {
  const w = await world();
  try {
    await w.steps(5);
    await w.solid("other", 20, 0, 0, 1, 1, 1);
    await w.solid("last", 24, 0, 0, 1, 1, 1);
    await w.run({ $entityRemove: "floor" });
    assert.equal(await w.get("standsOn"), null);
    await w.steps(30);
    assert.ok(await w.feet() < -1, "it falls");
  } finally { w.r.destroy(); }
});

test("squeezed between solids it is in, it isn't flung away", async () => {
  // Two of 250 random piles of boxes, which once did
  for (const start of [1906723173, 1393261106]) {
    let seed = start;
    const pick = (a: number, b: number) => a + (b - a) * (seed = (seed * 16807) % 2147483647) / 2147483647;
    const w = await world({ mass: 70, stepHeight: 0.42, maxSlope: 50, moveX: null, moveZ: null }, [0, -12.5, 0]);
    try {
      for (let i = 0; i < 5; i++) {
        await w.run({ $entityAdd: `box${i}`, translation: [pick(-1.2, 0.4), 0, pick(-1.2, 0.4)], scale: [pick(0.05, 1.4), pick(0.4, 2.2), pick(0.05, 1.4)], ry: pick(-30, 30), physics: true, fixed: true, group: "land", mask: ["who"] });
      }
      await w.steps(150, async i => {
        const { vx, vy, vz } = await w.run({ $entityGet: "who", prop: ["vx", "vy", "vz"] }) as Record<string, number>;
        assert.ok(Math.hypot(vx, vy, vz) < 10, `step ${i}: ${vx}, ${vy}, ${vz}`);
        if (i % 6 === 5) await w.run({ $entityUpdate: "who", moveX: pick(-1, 1), moveZ: pick(-1, 1), spinY: pick(-90, 90) });
      });
    } finally { w.r.destroy(); }
  }
});

test("with `fixedRotation` nothing it bumps into tips it over, and it turns by the spin it is given", async () => {
  const w = await world({ moveX: null, moveZ: null, rx: undefined, rotation: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2], fixedRotation: true, spinY: 90 });
  try {
    await w.solid("low", 0.1, 0, -0.5, 1, 0.8, 1);
    await w.steps(60);
    const [x, y, z, q] = await w.run({ $entityGet: "who", prop: "rotation" }) as number[];
    // Which way its top is
    near(2 * (y * z - x * q), 1, 1e-6, "how upright it is");
    near(Math.abs(Math.atan2(y, x)) * 2 * 180 / Math.PI % 180, 90, 0.1, "how far it turned");
  } finally { w.r.destroy(); }
});
