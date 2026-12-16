import { test } from "node:test";
import assert from "node:assert/strict";
import { ELEMENT_MARKUP, createResolver, coreNodes, type ElementMarkup } from "../src/index.js";

// What a host adds to the elements it serves: core renders it and knows nothing of what it is.
const resolve = createResolver(coreNodes());
const render = async (expr: unknown, markup?: ElementMarkup) => String(await resolve(expr, markup ? { [ELEMENT_MARKUP]: markup } : {}));

test("the host's markup goes right after an element's opening tag, ahead of its content", async () => {
  const markup: ElementMarkup = new Map([["head", () => '<script src="/app.js"></script>']]);
  assert.equal(
    await render({ $tag: "html", content: [{ $tag: "head", content: { $tag: "title", content: "T" } }, { $tag: "body" }] }, markup),
    '<!DOCTYPE html><html><head><script src="/app.js"></script><title>T</title></head><body></body></html>',
  );
});

test("the host reads an element's attributes as they render, a form's method as it is sent", async () => {
  const seen: unknown[] = [];
  const markup: ElementMarkup = new Map([["form", (attr: (name: string) => unknown) => { seen.push(attr("method"), attr("action"), attr("missing")); return ""; }]]);
  await resolve({ $tag: "form", method: { $var: "verb" }, action: "/save", content: [] }, { verb: "PUT", [ELEMENT_MARKUP]: markup });
  assert.deepEqual(seen, ["post", "/save?_method=PUT", undefined]);
});

test("without a host, an element is rendered as written", async () => {
  assert.equal(await render({ $tag: "head", content: { $tag: "title", content: "T" } }), "<head><title>T</title></head>");
});
