import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createResolver, coreNodes } from "@jexs/core";
import { installDom } from "./dom.js";
import { DomNode } from "../src/nodes/Dom.js";

// A handler shows text translated through `$translateText`; `$setProp` and
// `$setAttr` write what they are given.
const window = installDom();
const document = window.document;
const resolve = createResolver([...coreNodes(), new DomNode()]);
const $ = (selector: string) => document.querySelector(selector) as unknown as HTMLElement;
const dictionary = { "Saved": "Guardado", "Marker added at {0}": "Marcador añadido en {0}", "{0} is frozen": "{0} está congelada", "Delete": "Borrar", "{0} files": { one: "{0} archivo", other: "{0} archivos" } };
const es = { $translate: "es", dictionary };

beforeEach(() => {
  document.body.innerHTML = `<p id="status"></p>`;
});

test("$setProp and $setAttr show $translateText's text, a sentence and a branch included", async () => {
  await resolve([es,
    { $setProp: ["#status", "textContent", { $translateText: ["Marker added at ", { $var: "at" }] }] },
    { $setProp: ["#status", "title", { $if: { $var: "on" }, then: { $translateText: "Saved" }, else: { $translateText: "Delete" } }] },
    { $setAttr: ["#status", "aria-label", { $translateText: [{ $var: "name" }, " is frozen"] }] },
  ], { at: "2.1.1", on: false, name: "Bass" });
  assert.equal($("#status").textContent, "Marcador añadido en 2.1.1");
  assert.equal($("#status").title, "Borrar");
  assert.equal($("#status").getAttribute("aria-label"), "Bass está congelada");
});

test("$translateText takes a sentence's plural form by its first number", async () => {
  for (const [n, shown] of [[1, "1 archivo"], [4, "4 archivos"]] as const) {
    await resolve([es, { $setProp: ["#status", "textContent", { $translateText: [{ $var: "n" }, " files"] }] }], { n });
    assert.equal($("#status").textContent, shown);
  }
});

test("$setProp and $setAttr write their text as given", async () => {
  await resolve([es, { $setProp: ["#status", "textContent", "Saved"] }, { $setAttr: ["#status", "title", "Saved"] }], {});
  assert.equal($("#status").textContent, "Saved");
  assert.equal($("#status").getAttribute("title"), "Saved");
});
