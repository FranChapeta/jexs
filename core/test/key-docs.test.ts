import { test } from "node:test";
import assert from "node:assert/strict";
import { Node, coreNodes } from "../src/index.js";
import type { JexsNodeSchema } from "../src/schema.js";
import { buildPackageSchema } from "../src/schema-gen.js";

/** The described keys of `$listTrees`, by the path each is written at. */
function keysOf(method: JexsNodeSchema[string], defs: Record<string, Record<string, unknown>> = {}): Record<string, string> {
  class TreesNode extends Node {
    static schemaDefs = defs;
    static schema: JexsNodeSchema = { listTrees: method };
  }
  const { keyDocs } = buildPackageSchema([TreesNode], "trees");
  return Object.fromEntries((keyDocs?.listTrees ?? []).map(({ path, description }) => [path, description]));
}

test("the keys inside a sibling are listed by where they are written", () => {
  assert.deepEqual(keysOf({
    type: "string",
    siblings: {
      soil: { type: "object", description: "The soil.", properties: { depth: { type: "number", description: "How deep." } } },
      birds: { type: "array", items: { type: "object", properties: { name: { type: "string", description: "Its name." } } } },
    },
  }), { "soil.depth": "How deep.", "birds[].name": "Its name." });
});

test("a key of the value itself starts with the expression", () => {
  assert.deepEqual(keysOf({ type: "object", properties: { kind: { type: "string", description: "Oak or pine." } } }), { "$listTrees.kind": "Oak or pine." });
});

test("a shape that holds itself is listed once", () => {
  const branch = { type: "object", properties: { side: { type: "string", description: "Left or right." }, branches: { type: "array", description: "Its own.", items: { $ref: "#/$defs/_branch" } } } };
  assert.deepEqual(keysOf({ siblings: { trunk: { $ref: "#/$defs/_branch" } } }, { _branch: branch }), { "trunk.side": "Left or right.", "trunk.branches": "Its own." });
});

test("a page's events are among the keys of $tag, their options listed once", () => {
  const keys = buildPackageSchema(coreNodes(), "core").keyDocs?.tag ?? [];
  const paths = keys.map(({ path }) => path);
  assert.match(keys.find(({ path }) => path === "events.keydown")?.description ?? "", /key/i);
  assert.ok(paths.includes("events.*.preventDefault"));
  assert.ok(!paths.includes("events.keydown.preventDefault"));
});
