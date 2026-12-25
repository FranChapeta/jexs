import { test } from "node:test";
import assert from "node:assert/strict";
import { EntityStore, STRIDE, F_TX, F_TZ } from "@jexs/physics";
import { EASINGS } from "../src/gl/easing.js";
import { cancelConflictingTweens, tickTweens } from "../src/gl/tweening.js";
import { GlNode } from "../src/nodes/GlNode.js";
import type { GlInstance } from "../src/gl/types.js";

function createScene() {
  const store = new EntityStore(), settled: string[] = [];
  const inst = { store, tweens: [], dirty: false } as unknown as GlInstance;
  const add = (id: string, x: number, z = 0) => store.add(id, "quad", "", [], undefined, { translation: [x, 0, z], scale: [1, 1, 1] });
  const tween = (id: string, field: number, start: number, end: number) => {
    inst.tweens.push({ id, fields: [field], starts: [start], ends: [end], duration: 1, elapsed: 0, easing: EASINGS.linear, done: () => { settled.push(id); } });
  };
  const x = (id: string) => store.data[store.slot(id) * STRIDE + F_TX];
  return { store, inst, settled, add, tween, x };
}

test("where a tweened entity and its children are in the world goes with it", () => {
  const { store, inst, add, tween } = createScene();
  add("cart", 0);
  add("wheel", 1);
  store.setParent("wheel", "cart");
  const place = () => ["cart", "wheel"].map(id => store.getWorldTransform(store.slot(id))[0]);
  assert.deepEqual(place(), [0, 1]);
  tween("cart", F_TX, 0, 10);
  tickTweens(inst, 0.5);
  assert.deepEqual(place(), [5, 6]);
});

test("a tween stays with its entity when others are removed, and ends when that is", () => {
  const { store, inst, settled, add, tween, x } = createScene();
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

test("a new tween takes over what it has in common with an older one of the same entity", () => {
  const { inst, settled, add, tween } = createScene();
  for (const id of ["a", "b"]) add(id, 0);
  for (const id of ["a", "b"]) tween(id, F_TX, 0, 10);
  cancelConflictingTweens(inst.tweens, "a", [F_TX]);
  assert.deepEqual([settled, inst.tweens.map(tw => tw.id)], [["a"], ["b"]]);
});

test("in 2D what is tweened in z is drawn over what it passes", () => {
  const { store, inst, add, tween } = createScene();
  add("card", 0, 0);
  add("table", 0, 1);
  store.sortByZ();
  tween("card", F_TZ, 0, 2);
  tickTweens(inst, 1);
  // The renderer sorts again only when it is marked
  assert.equal(store.zDirty, true);
  store.sortByZ();
  assert.deepEqual(store.order.map(slot => store.meta[slot]!.id), ["table", "card"]);
});

test("every easing the schema offers is there, and goes from 0 to 1", () => {
  const { easing } = GlNode.schema.glTween.siblings as unknown as { easing: { enum: string[] } };
  assert.deepEqual(easing.enum, Object.keys(EASINGS));
  for (const [name, ease] of Object.entries(EASINGS)) {
    assert.ok(Math.abs(ease(0)) < 1e-9 && Math.abs(ease(1) - 1) < 1e-9, name);
  }
});
