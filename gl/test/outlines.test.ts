import { test } from "node:test";
import assert from "node:assert/strict";
import { EntityStore, type EntityMeta } from "@jexs/physics";
import { findOutlined } from "../src/gl/outlines.js";
import { createScene } from "./scene.js";

const line = (width: number) => ({ color: [1, 1, 1, 1], width, depthTest: true });

/** The ids of what is within each line, for entities given as `[id, parent, what else they have]`. */
function findIds(entities: [string, string | undefined, Partial<EntityMeta>][]): string[][] {
  const store = new EntityStore();
  for (const [id, parent, more] of entities) {
    const slot = store.add(id, "quad", "", [], undefined, {});
    Object.assign(store.meta[slot]!, more);
    if (parent) store.setParent(id, parent);
  }
  return findOutlined(store).map(({ slots }) => [...slots].map(slot => store.meta[slot]!.id).sort());
}

test("a line goes around all that is attached to an entity, but for what has its own or none", () => {
  assert.deepEqual(findIds([
    ["car", undefined, { type: "pivot", outline: line(3) }],
    ["body", "car", {}],
    ["wheel", "body", {}],
    ["lamp", "body", { outline: line(1) }],
    ["bulb", "lamp", {}],
    ["driver", "car", { outline: false }],
    ["hat", "driver", {}],
    ["road", undefined, {}],
  ]), [["body", "car", "wheel"], ["bulb", "lamp"]]);
});

test("a line on a pivot goes around what is attached to it, as soon as it is", async t => {
  const { run, frame, inst, store } = await createScene(t, { perspective: true });
  await run({ $glCamera: true, x: 0, y: 0, z: 20, lookAt: [0, 0, 0] });
  await run({ $entityAdd: "car", type: "pivot", translation: [0, 0, 0], scale: [1, 1, 1], outline: { color: [1, 0, 0, 1], width: 3 } });
  for (const id of ["body", "wheel"]) await run({ $entityAdd: id, type: "sphere", translation: [0, 0, 0], scale: [1, 1, 1] });
  const drawn = () => {
    frame();
    return inst.looks.findOutlines().outlined.map(({ slots }) => slots.map(slot => store.meta[slot]!.id).sort());
  };
  assert.deepEqual(drawn(), [["car"]]);
  await run({ $entityUpdate: "body", parent: "car" });
  assert.deepEqual(drawn(), [["body", "car"]]);
  await run({ $entityUpdate: "wheel", parent: "body" });
  assert.deepEqual(drawn(), [["body", "car", "wheel"]]);
  await run({ $entityUpdate: "body", parent: null });
  assert.deepEqual(drawn(), [["car"]]);
  await run({ $entityRemove: "car" });
  assert.deepEqual(drawn(), []);
});

test("entities share a line that looks the same, unless only some are drawn over the scene", () => {
  assert.deepEqual(findIds([
    ["a", undefined, { outline: line(3) }],
    ["b", undefined, { outline: line(3) }],
    ["wide", undefined, { outline: line(5) }],
    ["over", undefined, { outline: line(3), depthTest: false }],
    ["thin", undefined, { outline: line(0) }],
  ]), [["a", "b"], ["wide"], ["over"]]);
});
