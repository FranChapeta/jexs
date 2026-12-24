import { test } from "node:test";
import assert from "node:assert/strict";
import { createResolver, coreNodes } from "../src/index.js";

// Two values read side by side can both fail: one at once, after another that
// fails later has started. The first failure is the step's, and the later one
// must not surface as an unhandled rejection, which ends a Node process (the
// test runner fails the test it happens in).
const resolve = createResolver(coreNodes());

const later = { $error: 404, message: { $if: { $sleep: 1 }, then: "later", else: "later" } };
const now = { $error: 500, message: "now" };

const templates: Record<string, unknown> = {
  "a list": { items: [later, now] },
  "an object": { a: later, b: now },
  "two operands": { $eq: [later, now] },
  "three operands": { $clamp: [1, later, now] },
  "an op's options": { $concat: ["x"], first: later, second: now },
  "an op's value and an option": { $join: later, separator: now },
  "an element's content": { $tag: "div", content: [later, now] },
  "an element's attributes": { $tag: "div", title: later, id: now },
  "a form's attributes": { $tag: "form", title: later, id: now },
  "an element's events and tag": { $tag: now, events: later },
  "$as and $bubble": { $concat: ["x"], $as: later, $bubble: now },
};

test("the value that fails later does fail, when it is alone", async () => {
  await assert.rejects(async () => resolve(later, {}), /later/);
});

for (const [name, template] of Object.entries(templates)) {
  test(`a value failing beside one that fails later is one failure: ${name}`, async () => {
    await assert.rejects(async () => resolve(template, {}), /now/);
    await new Promise(done => setTimeout(done, 30));
  });
}
