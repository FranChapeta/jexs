import { test } from "node:test";
import assert from "node:assert/strict";
import { EntityStore, STRIDE, F_TX, F_QX } from "@jexs/physics";
import { EASINGS } from "../src/gl/easing.js";
import { cancelConflictingTweens, tickTweens } from "../src/gl/tweening.js";
import { GlNode } from "../src/nodes/GlNode.js";
import type { GlInstance } from "../src/gl/types.js";
import { createScene } from "./scene.js";

function createTweens() {
  const store = new EntityStore(), settled: string[] = [];
  const inst = { store, tweens: [], dirty: false } as unknown as GlInstance;
  const add = (id: string, x: number, z = 0) => store.add(id, "quad", "", [], undefined, { translation: [x, 0, z], scale: [1, 1, 1] });
  const tween = (id: string, field: number, start: number, end: number) => {
    inst.tweens.push({ id, fields: [field], starts: [start], ends: [end], duration: 1, elapsed: 0, easing: EASINGS.linear, done: () => { settled.push(id); } });
  };
  const x = (id: string) => store.rows[store.slot(id) * STRIDE + F_TX];
  return { store, inst, settled, add, tween, x };
}

test("where a tweened entity and its children are in the world goes with it", () => {
  const { store, inst, add, tween, x } = createTweens();
  add("cart", 0);
  add("wheel", 1);
  store.setParent("wheel", "cart");
  const place = () => ["cart", "wheel"].map(x);
  assert.deepEqual(place(), [0, 1]);
  tween("cart", F_TX, 0, 10);
  tickTweens(inst, 0.5);
  assert.deepEqual(place(), [5, 6]);
});

test("a tween stays with its entity when others are removed, and ends when that is", () => {
  const { store, inst, settled, add, tween, x } = createTweens();
  for (const id of ["a", "b", "c"]) add(id, 0);
  tween("c", F_TX, 0, 10);
  // The last one takes the place of the one that goes
  store.remove("a");
  tickTweens(inst, 0.5);
  assert.deepEqual([x("b"), x("c")], [0, 5]);
  store.remove("c");
  assert.equal(tickTweens(inst, 0.1), true);
  assert.deepEqual([x("b"), settled, inst.tweens.length], [0, ["c"], 0]);
});

test("a turn goes the short way at an even speed, and keeps the size of what it turns", async t => {
  const { run, frame, store } = await createScene(t);
  const turned = () => {
    const [x, y, z, w] = store.rows.subarray(store.slot("door") * STRIDE + F_QX);
    assert.ok(Math.abs(Math.hypot(x, y, z, w) - 1) < 1e-6);
    return Math.round(2 * Math.atan2(y, w) * 180 / Math.PI);
  };
  await run({ $entityAdd: "door", type: "quad", ry: 0 });
  const tween = async (step: object, frames: number) => {
    void run({ $glTween: "door", duration: 0.16, easing: "linear", ...step });
    await new Promise(done => setImmediate(done));
    return Array.from({ length: frames }, () => { frame(); return turned(); });
  };
  const wide = await tween({ ry: 170 }, 12);
  assert.equal(wide.at(-1), 170);
  const steps = wide.slice(1, 9).map((angle, i) => angle - wide[i]);
  assert.ok(steps.every(step => step >= 16 && step <= 18), String(steps));
  // 170 to -170 is 20 degrees around the back
  const back = await tween({ rotation: [0, -2 * Math.sin(85 * Math.PI / 180), 0, 2 * Math.cos(85 * Math.PI / 180)] }, 12);
  assert.ok(back.every(angle => Math.abs((angle + 360) % 360) >= 170 && Math.abs((angle + 360) % 360) <= 190), String(back));
  // To where it is
  assert.deepEqual(new Set((await tween({ ry: -170 }, 5)).map(angle => (angle + 360) % 360)), new Set([190]));
});

test("a new tween takes over what it has in common with an older one of the same entity", () => {
  const { inst, settled, add, tween } = createTweens();
  for (const id of ["a", "b"]) add(id, 0);
  for (const id of ["a", "b"]) tween(id, F_TX, 0, 10);
  cancelConflictingTweens(inst.tweens, "a", [F_TX]);
  assert.deepEqual([settled, inst.tweens.map(tw => tw.id)], [["a"], ["b"]]);
});

test("in 2D what is moved or tweened in z is over what it passes, also to be hit", async t => {
  const { run, frame, store, inst } = await createScene(t), hit = () => run({ $glHit: true, x: 50, y: 50 });
  const drawn = () => [...inst.flatPass.order.subarray(0, store.count)].map(slot => store.meta[slot]!.id);
  for (const [id, z] of [["card", 0], ["table", 1]] as const) await run({ $entityAdd: id, type: "quad", translation: [0, 0, z], scale: [100, 100] });
  // Before any frame has drawn them
  assert.equal(await hit(), "table");
  void run({ $glTween: "card", tz: 2, duration: 0.05, easing: "linear" });
  await new Promise(done => setImmediate(done));
  for (let i = 0; i < 6; i++) frame();
  assert.deepEqual([drawn(), await hit()], [["table", "card"], "card"]);
  await run({ $entityUpdate: "table", translation: [0, 0, 3] });
  assert.equal(await hit(), "table");
  frame();
  assert.deepEqual(drawn(), ["card", "table"]);
});

test("every easing the schema offers is there, and goes from 0 to 1", () => {
  const { easing } = GlNode.schema.glTween.siblings as unknown as { easing: { enum: string[] } };
  assert.deepEqual(easing.enum, Object.keys(EASINGS));
  for (const [name, ease] of Object.entries(EASINGS)) {
    assert.ok(Math.abs(ease(0)) < 1e-9 && Math.abs(ease(1) - 1) < 1e-9, name);
  }
});
