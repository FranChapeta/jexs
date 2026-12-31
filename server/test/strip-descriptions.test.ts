import { test } from "node:test";
import assert from "node:assert/strict";
import { stripDescriptions } from "../src/stripDescriptions.js";

/** The value of an object literal once its documentation is stripped. */
const strip = async (literal: string): Promise<unknown> =>
  (await import(`data:text/javascript,${encodeURIComponent(stripDescriptions(`const T = "t"; export default ${literal};`))}`)).default;

test("documentation goes, wherever it is in the object", async () => {
  assert.deepEqual(await strip('{ description: "a", type: "string" }'), { type: "string" });
  assert.deepEqual(await strip('{ type: "string", markdownDescription: "a" + `b`, outputDescription: `${T}`, }'), { type: "string" });
  assert.deepEqual(await strip('{ /* it\'s */ description: "a \\"b\\", c", type: "string" }'), { type: "string" });
  assert.deepEqual(await strip('{ examples: ["{ \\"description\\": 1 }"], description: "a", }'), {});
  assert.deepEqual(await strip('{ siblings: { by: { type: "number", description: "a" } } }'), { siblings: { by: { type: "number" } } });
});

test("a key named `description` that is not text stays", async () => {
  assert.deepEqual(await strip('{ description: { type: "string", description: "a" } }'), { description: { type: "string" } });
  assert.deepEqual(await strip("{ description: T, examples: [1] }"), { description: "t", examples: [1] });
  assert.deepEqual(await strip('{ description: "a" + T }'), { description: "at" });
});

test("text that only looks like documentation stays", async () => {
  assert.deepEqual(await strip("{ code: 'description: \"a\", b' }"), { code: 'description: "a", b' });
});

test("an option with a pattern keeps its description, which is its error message", async () => {
  assert.deepEqual(await strip('{ pattern: "^a$", description: "Starts with a." }'), { pattern: "^a$", description: "Starts with a." });
});
