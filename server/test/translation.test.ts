import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createResolver, coreNodes } from "@jexs/core";
import { serverNodes } from "../src/index.js";

// `$translate`'s dictionary from a database table: the language's rows, as an
// object from each text to its translation.
const resolve = createResolver([...coreNodes(), ...serverNodes()], { context: {} });
const dir = await fs.mkdtemp(path.join(os.tmpdir(), "jexs-translation-"));
// `$tag` returns HTML; the tests read its markup.
const render = async (expr: unknown, vars: Record<string, unknown>) => String(await resolve(expr, vars));
const write = (sql: string) => resolve({ $database: "raw", connection: "words", sql }, {});

before(async () => {
  await resolve({ $database: "connect", connection: "words", type: "sqlite", filename: path.join(dir, "words.db") }, {});
  await write("CREATE TABLE t (src TEXT, lang TEXT, out TEXT)");
  await write("INSERT INTO t VALUES ('Hello, {0}', 'es', 'Hola, {0}'), ('Bye', 'es', 'Adiós'), ('Bye', 'fr', 'Au revoir'), ('{0} of {1}', 'es', '{1}: {0}'), ('Read the {0} first', 'es', 'Lee primero la {0}'), ('guide', 'es', 'guía'), ('__proto__', 'es', 'proto')");
});

after(async () => {
  await resolve({ $database: "close", connection: "words" }, {});
  resolve.destroy();
  await fs.rm(dir, { recursive: true, force: true });
});

const translate = (lang: string) => ({
  $translate: lang,
  dictionary: { $fromEntries: { $querySelect: "t", connection: "words", columns: { key: "src", value: "out" }, where: { lang } } },
});

test("a table's rows for the language are its dictionary", async () => {
  const html = await render([
    translate("es"),
    { $tag: "div", content: [{ $tag: "p", content: ["Hello, ", { $var: "name" }] }, { $tag: "b", content: "Bye" }, { $tag: "i", content: "Unknown" }] },
  ], { name: "Ada" });
  assert.equal(html, "<div><p>Hola, Ada</p><b>Adiós</b><i>Unknown</i></div>");
  assert.equal(await render([translate("fr"), { $tag: "b", content: "Bye" }], {}), "<b>Au revoir</b>");
});

test("a sentence from the table reorders its items", async () => {
  const html = await render([
    translate("es"),
    { $tag: "div", content: [
      { $tag: "p", content: [{ $var: "page" }, " of ", { $var: "pages" }] },
      { $tag: "p", content: ["Read the ", { $tag: "a", href: "/g", content: "guide" }, " first"] },
    ] },
  ], { page: 2, pages: 5 });
  assert.equal(html, '<div><p>5: 2</p><p>Lee primero la <a href="/g">guía</a></p></div>');
});

test("a text such as __proto__ is a text like any other", async () => {
  assert.equal(await render([translate("es"), { $tag: "b", content: "__proto__" }], {}), "<b>proto</b>");
});
