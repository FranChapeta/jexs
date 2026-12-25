import { test } from "node:test";
import assert from "node:assert/strict";
import { EntityStore, type EntityMeta } from "@jexs/physics";
import { findOutlined } from "../src/gl/outlines.js";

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

test("entities share a line that looks the same, unless only some are drawn over the scene", () => {
  assert.deepEqual(findIds([
    ["a", undefined, { outline: line(3) }],
    ["b", undefined, { outline: line(3) }],
    ["wide", undefined, { outline: line(5) }],
    ["over", undefined, { outline: line(3), depthTest: false }],
    ["thin", undefined, { outline: line(0) }],
  ]), [["a", "b"], ["wide"], ["over"]]);
});
