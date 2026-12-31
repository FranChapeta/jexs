import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createResolver, coreNodes } from "@jexs/core";
import { serverNodes } from "@jexs/server";
import { EntityNode, PhysicsNode, CollisionNode } from "@jexs/physics";
import AjvModule from "ajv/dist/2020.js";
import { buildGuide } from "../src/guide.js";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "jexs-guide-"));
const resolver = createResolver([...coreNodes(), ...serverNodes({ root })]);
after(async () => {
  resolver.destroy();
  await fs.rm(root, { recursive: true, force: true });
});
await fs.writeFile(path.join(root, "data.json"), JSON.stringify([{ id: 1 }, { id: 2 }]));

const ENVS = ["server", "client", "both", "electron"] as const;
const guide = buildGuide("both", true);
const schemaFile = (name: string) => JSON.parse(readFileSync(fileURLToPath(new URL(`../../.jexs/${name}`, import.meta.url)), "utf8"));

/** The guide's example whose text has `mark`, parsed. */
function example(mark: string): Record<string, unknown>[] {
  const block = [...guide.matchAll(/```json\n([\s\S]+?)```/g)].map(m => m[1]).find(source => source.includes(mark));
  assert.ok(block, mark);
  return JSON.parse(block);
}

/** Run a template of the guide's with the variables its pairs are written for. */
async function run(source: string): Promise<unknown> {
  const context = { name: "Ada", id: "7", zero: "0", card: { $tag: "h2", content: { $var: "title" } } };
  // As a client reads it: markup as text, and a missing value as undefined.
  const value = await resolver(JSON.parse(source), context);
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/** What each pair gives, by its title: the mistake's value, or the error it fails with, then the right one's. */
const EXPECTED: Array<[title: RegExp, wrong: unknown, right: unknown]> = [
  [/without its/, { concat: ["Hello, ", "Ada"] }, "Hello, Ada"],
  [/is one expression/, /An object holds one expression/, [1, 2]],
  [/name has no/, undefined, "Ada"],
  [/foreach/, 3, [2, 3]],
  [/gives the last one's value/, "<p>B</p>", "<div><h2>A</h2><p>B</p></div>"],
  [/ends only that array/, "late", "early"],
  [/wrapped in/, /must be an expression object/, [[1, 0], [2, 0]]],
  [/runs what it loads/, { id: 2 }, [{ id: 1 }, { id: 2 }]],
  [/no interpolation/, "<p>Hello, $name</p>", "<p>Hello, Ada</p>"],
  [/never markup/, "<p>Hi &lt;b&gt;Ada&lt;/b&gt;</p>", "<p>Hi <b>Ada</b></p>"],
  [/until `\$runVar`/, "<div></div>", "<div><h2>Hi</h2></div>"],
  [/not `null`/, false, true],
  [/stays there/, 0, 3],
  [/is text/, false, true],
  [/are false in/, "none", "given"],
];

test("each mistake in the guide does what it says, and its fix what was meant", async () => {
  const pairs = [...guide.matchAll(/^\*\*(.+?)\.\*\* .*\n\n- Wrong: `(.+)`\n- Right: `(.+)`$/gm)];
  // The last pair is about the browser, where there is no value to compare.
  assert.equal(pairs.length, EXPECTED.length + 1);
  for (const [i, [title, wrong, right]] of EXPECTED.entries()) {
    const pair = pairs[i];
    assert.match(pair[1], title);
    if (wrong instanceof RegExp) await assert.rejects(async () => run(pair[2]), wrong);
    else assert.deepEqual(await run(pair[2]), wrong, pair[1]);
    assert.deepEqual(await run(pair[3]), right, pair[1]);
  }
  const events = pairs[pairs.length - 1];
  assert.match(String(await run(events[2])), /onclick="save\(\)"/);
  assert.match(String(await run(events[3])), /data-jexs-events/);
});

test("every expression the guides name exists", () => {
  const schema = schemaFile("schema.json");
  const known = new Set([...Object.keys(schema.byKey), "as", "return", "catch", "then", "bubble"]);
  for (const env of ENVS) {
    // `$name` and `$do` are written as mistakes, and `$zip` as an op to add.
    const named = [...buildGuide(env, true).matchAll(/\$([a-zA-Z]\w*)/g)].map(m => m[1]).filter(op => !["name", "do", "zip"].includes(op));
    assert.deepEqual([...new Set(named)].filter(op => !known.has(op)), [], env);
  }
});

test("the guide's examples are valid", () => {
  const ajv = new AjvModule.default({ strict: false, allErrors: true });
  ajv.addSchema(schemaFile("combined.schema.json"), "jexs://combined");
  const valid = ajv.compile({ $ref: "jexs://combined#" });
  for (const mark of ["$directory", "$collisionOn", "manifest.json"]) assert.ok(valid(example(mark)), JSON.stringify(valid.errors, null, 2));
});

test("the server guide's first steps gather the routines", async () => {
  await fs.mkdir(path.join(root, "client", "cart"), { recursive: true });
  await fs.writeFile(path.join(root, "client", "cart", "add.json"), JSON.stringify([{ comment: "Adds." }, { $concat: ["added ", { $var: "id" }] }]));
  const steps = example("$directory").filter(step => !("$listen" in step));
  assert.equal(await resolver([...steps, { $runVar: "lib.add", params: { id: 7 } }], {}), "added 7");
});

test("the guide's build without a server writes the page, its routines and what is in public", async () => {
  const project = path.join(root, "static"), out = path.join(project, "dist", "browser");
  for (const [file, content] of [
    ["dist/browser/manifest.json", `{ "client": "client-7QX2ABCD.js" }`], ["public/icon.svg", "<svg/>"], ["public/img/big/logo.svg", "<svg/>"],
    ["src/client/start.json", `[{ "$var": "a" }]`], ["src/client/play/jump.json", `[{ "$var": "b" }]`],
  ]) {
    await fs.mkdir(path.dirname(path.join(project, file)), { recursive: true });
    await fs.writeFile(path.join(project, file), content);
  }
  const build = createResolver([...coreNodes(), ...serverNodes({ root: project })]);
  try {
    await build(example("manifest.json"), {});
  } finally {
    build.destroy();
  }
  const page = await fs.readFile(path.join(out, "index.html"), "utf8");
  assert.match(page, /^<!DOCTYPE html><html lang="en">.*<script type="module" src="\.\/client-7QX2ABCD\.js"><\/script><\/head><body data-jexs-events=/);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(out, "lib.json"), "utf8")), { start: [{ $var: "a" }], jump: [{ $var: "b" }] });
  for (const file of ["icon.svg", "img/big/logo.svg"]) assert.equal(await fs.readFile(path.join(out, file), "utf8"), "<svg/>");
});

test("the game guide's character lands, walks and collects, and falls with a mask that leaves the ground out", async () => {
  const game = createResolver([...coreNodes(), new EntityNode(), new PhysicsNode(), new CollisionNode()]);
  try {
    // Everything but what needs a canvas, on steps run here rather than by a timer.
    const steps = example("$collisionOn").filter(step => !("$glInit" in step || "$glCamera" in step))
      .map(step => ("$physicsInit" in step ? { ...step, start: false } : step));
    const play = (change: object) => game([
      { $entityInit: "world", width: 100, height: 100 },
      ...steps.map(step => (step.$entityAdd === "player" ? { ...step, ...change } : step)),
      { $entityUpdate: "player", moveX: 2 },
      { $foreach: { $range: [1, 120] }, do: { $physicsStep: true, dt: 1 / 60 } },
      { $fromEntries: [["coins", { $var: "coins" }], ["on", { $entityGet: "player", prop: "standsOn" }]] },
    ], {});
    assert.deepEqual(await play({}), { coins: 1, on: "ground" });
    assert.deepEqual(await play({ mask: ["coin"] }), { coins: 0, on: null });
  } finally {
    game.destroy();
  }
});
