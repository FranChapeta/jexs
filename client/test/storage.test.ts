import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createResolver, coreNodes } from "@jexs/core";
import "fake-indexeddb/auto";
import { installDom } from "./dom.js";
import { StorageNode } from "../src/nodes/Storage.js";

const window = installDom();
const resolve = createResolver([...coreNodes(), new StorageNode()]);
const run = (step: unknown) => resolve(step, {});

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
});

test("every value is kept as JSON, text too, and reads back as the type it was written as", async () => {
  assert.deepEqual(await run({ "$storageSet": "prefs", value: { theme: "dark", unset: undefined } }), { theme: "dark", unset: undefined });
  assert.equal(window.localStorage.getItem("prefs"), '{"theme":"dark"}', "a field left undefined is left out, as missing");
  assert.deepEqual(await run({ "$storageGet": "prefs" }), { theme: "dark" });

  for (const value of ["Ada", "123", "true", "null", '{"a":1}', 123, true, null, [1, "2"]]) {
    await resolve({ "$storageSet": "v", value: { $var: "value" } }, { value });
    assert.deepEqual(await run({ "$storageGet": "v" }), value, `${JSON.stringify(value)} back as it was`);
  }
  assert.equal(window.localStorage.getItem("v"), '[1,"2"]');
  await run({ "$storageSet": "name", value: "Ada" });
  assert.equal(window.localStorage.getItem("name"), '"Ada"', "text is JSON too, so text that looks like a number stays text");
  assert.equal(await run({ "$storageGet": "absent" }), undefined, "a missing key is missing, not null");
});

test("localStorage refuses what JSON can't hold, and a value Jexs didn't write", async () => {
  const refused = /can't be kept in localStorage, which keeps data: text, numbers, true and false, null, and lists and objects of them; a named `store` keeps Blobs, files and typed arrays/;
  for (const value of [new Blob(["x"]), new Map(), Float32Array.from([1]), new Date(0), Number.NaN, [1, undefined]]) {
    assert.throws(() => resolve({ "$storageSet": "k", value: { $var: "value" } }, { value }), refused, `refuses ${String(value)}`);
  }
  assert.throws(() => resolve({ "$storageSet": "k", value: { $var: "missing" } }, {}), /\$storageSet needs a `value`/);
  assert.equal(window.localStorage.getItem("k"), null, "nothing written");
  window.localStorage.setItem("raw", "plain text");
  assert.throws(() => run({ "$storageGet": "raw" }), /\$storageGet: the value under "raw" isn't JSON, so \$storageSet didn't write it/);
  assert.throws(() => run({ $storage: "entries" }), /\$storage: the value under "raw" isn't JSON/);
});

test("session: true uses sessionStorage", async () => {
  await run({ "$storageSet": "cart", value: [1, 2], session: true });
  assert.equal(window.localStorage.getItem("cart"), null);
  assert.deepEqual(await run({ "$storageGet": "cart", session: true }), [1, 2]);
});

test("keys lists the store, has finds an entry, and $storageDelete and delete empty it", async () => {
  await run({ "$storageSet": "a", value: 1 });
  await run({ "$storageSet": "b", value: null });
  assert.deepEqual((await run({ $storage: "keys" }) as string[]).sort(), ["a", "b"]);
  assert.equal(await run({ "$storageHas": "a" }), true);
  assert.equal(await run({ "$storageHas": "b" }), true, "a stored null is still an entry");
  assert.equal(await run({ "$storageDelete": "a" }), true);
  assert.equal(await run({ "$storageDelete": "a" }), false, "nothing left to delete");
  assert.equal(await run({ "$storageHas": "a" }), false);
  assert.deepEqual(await run({ $storage: "keys" }), ["b"]);
  assert.equal(await run({ $storage: "delete" }), null);
  assert.deepEqual(await run({ $storage: "keys" }), []);
});

test("set needs a value", () => {
  assert.throws(() => run({ "$storageSet": "only-key" }), /storageSet needs a `value`/);
});

test("an unknown bulk op is an error", () => {
  assert.throws(() => run({ $storage: "nope" }), /\$storage: its value must be one of "delete", "keys", "entries", "count", "usage", "persist", got "nope"/);
});

// ── Named stores ─────────────────────────────────────────────────────────────

// IndexedDB from `fake-indexeddb`, which implements it in memory as the
// browser does: versions and upgrades, indexes, key order and cursors.
let persists = 0;
Object.defineProperty(globalThis.navigator, "storage", {
  value: {
    persist: async () => { persists++; return true; },
    persisted: async () => persists > 0,
    estimate: async () => ({ usage: 1234, quota: 5_000_000 }),
  },
  configurable: true,
});

/** Another tab's view of store `name`'s database: its version and its indexes. */
function inspect(name: string): Promise<{ version: number; indexes: string[] }> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(`jexs:${name}`);
    req.onsuccess = () => {
      const db = req.result;
      const indexes = [...db.transaction("values").objectStore("values").indexNames];
      db.close();
      resolve({ version: db.version, indexes });
    };
    req.onerror = () => reject(req.error);
  });
}

test("a named store keeps values as they are, a Blob and a typed array included, apart from localStorage", async () => {
  const wav = new Blob(["RIFF"], { type: "audio/wav" });
  const peaks = Float32Array.from([0.5, -0.5]);
  await resolve({ "$storageSet": "take-1", value: { $var: "wav" }, store: "sounds" }, { wav });
  await resolve({ "$storageSet": "peaks", value: { $var: "peaks" }, store: "sounds" }, { peaks });
  const back = await run({ "$storageGet": "take-1", store: "sounds" });
  assert.ok(back instanceof Blob);
  assert.equal(await (back as Blob).text(), "RIFF");
  assert.deepEqual(await run({ "$storageGet": "peaks", store: "sounds" }), peaks);
  assert.equal(await run({ "$storageGet": "absent", store: "sounds" }), undefined, "a missing key is missing, not null");
  assert.equal(await run({ "$storageGet": "take-1", store: "projects" }), undefined, "each store has its own keys");
  assert.equal(window.localStorage.getItem("take-1"), null);
  assert.deepEqual(await inspect("sounds"), { version: 1, indexes: [] }, "a database of its own, with no index until a query needs one");
});

test("has, $storageDelete, keys and delete work on a named store", async () => {
  await run({ "$storageSet": "b", value: 2, store: "lists" });
  await run({ "$storageSet": "a", value: null, store: "lists" });
  assert.deepEqual(await run({ $storage: "keys", store: "lists" }), ["a", "b"]);
  assert.equal(await run({ "$storageHas": "a", store: "lists" }), true, "a stored null is still an entry");
  assert.equal(await run({ "$storageDelete": "a", store: "lists" }), true);
  assert.equal(await run({ "$storageDelete": "a", store: "lists" }), false, "nothing left to delete");
  assert.equal(await run({ "$storageHas": "a", store: "lists" }), false);
  assert.equal(await run({ $storage: "delete", store: "lists" }), null);
  assert.deepEqual(await run({ $storage: "keys", store: "lists" }), []);
});

test("keys and delete take a prefix, in a named store read as a range of its keys", async () => {
  for (const key of ["song-1/take-1", "song-1/take-2", "song-10/take-1", "song-1", "song-2/take-1"]) {
    await run({ "$storageSet": key, value: 1, store: "prefixed" });
  }
  assert.deepEqual(await run({ $storage: "keys", store: "prefixed", prefix: "song-1/" }), ["song-1/take-1", "song-1/take-2"], "the range ends before the next character, so song-10 is out");
  assert.deepEqual(await run({ $storage: "keys", store: "prefixed", prefix: "song-1" }), ["song-1", "song-1/take-1", "song-1/take-2", "song-10/take-1"]);
  assert.equal(await run({ $storage: "delete", store: "prefixed", prefix: "song-1/" }), null);
  assert.deepEqual(await run({ $storage: "keys", store: "prefixed" }), ["song-1", "song-10/take-1", "song-2/take-1"], "the others kept");
});

test("keys and delete take a prefix in localStorage too", async () => {
  for (const key of ["draft/a", "draft/b", "name"]) await run({ "$storageSet": key, value: 1 });
  assert.deepEqual((await run({ $storage: "keys", prefix: "draft/" }) as string[]).sort(), ["draft/a", "draft/b"]);
  await run({ $storage: "delete", prefix: "draft/" });
  assert.deepEqual(await run({ $storage: "keys" }), ["name"]);
  assert.throws(() => run({ $storage: "keys", prefix: [3] }), /\$storage: "prefix" expects a string, got an array/);
});

test("writes never ask the browser to keep the page's storage; persist asks, and gives its answer", async () => {
  await run({ "$storageSet": "x", value: 1, store: "asked" });
  assert.equal(persists, 0, "writing asks nothing, so no prompt comes unbidden");
  assert.deepEqual(await run({ $storage: "usage" }), { usage: 1234, quota: 5_000_000, persisted: false });
  assert.equal(await run({ $storage: "persist" }), true);
  assert.equal(persists, 1);
  assert.throws(() => run({ $storage: "persist", store: "asked" }), /`persist` is about the page's storage as a whole, which takes no `store`/);
});

test("a named store refuses session, a store that isn't a name, and a value it can't keep", async () => {
  assert.throws(() => run({ "$storageGet": "k", store: "s", session: true }), /`store` names a store kept for good, and `session` one kept for the tab/);
  assert.throws(() => run({ "$storageGet": "k", store: "" }), /`store` is a store's name, not ""/);
  await assert.rejects(async () => resolve({ "$storageSet": "k", value: { $var: "map" }, store: "bad" }, { map: new WeakMap() }), /\$storageSet: the "bad" store failed: a WeakMap can't be kept: a store keeps data, Blobs, files and typed arrays/);
});

// ── Queries ──────────────────────────────────────────────────────────────────

const sounds = [
  { key: "a/kick", value: { project: "a", kind: "file", saved: 5 } },
  { key: "a/take-1", value: { project: "a", kind: "take", saved: 10 } },
  { key: "a/take-2", value: { project: "a", kind: "take", saved: 30 } },
  { key: "b/take-1", value: { project: "b", kind: "take", saved: 20 } },
  { key: "loose", value: { kind: "take", saved: 40 } },
  { key: "blob", value: new Blob(["x"]) },
];

async function fill(store: string): Promise<void> {
  for (const s of sounds) await resolve({ "$storageSet": s.key, value: { $var: "v" }, store }, { v: s.value });
}

/** The values a query finds in `store`: its entries' values, as a template plucks them. */
const finder = (store: string) => (where: unknown, more: Record<string, unknown> = {}) =>
  resolve({ $pluck: [{ $storage: "entries", store, where: { $var: "where" }, ...more }, "value"] }, { where });

test("a query finds the values whose fields equal its own, one field or several", async () => {
  await fill("q-equal");
  const find = finder("q-equal");
  assert.deepEqual(await find({ project: "a" }), [sounds[0].value, sounds[1].value, sounds[2].value], "in the order of their keys, the field being equal");
  assert.deepEqual(await find({ project: "a", kind: "take" }), [sounds[1].value, sounds[2].value]);
  assert.deepEqual(await find({ kind: "take" }), [sounds[1].value, sounds[2].value, sounds[3].value, sounds[4].value], "one without `project` is found by a query on `kind` alone");
  assert.deepEqual(await find({ project: "c" }), [], "none found is an empty list");
  assert.equal(await run({ $storage: "count", store: "q-equal", where: { project: "a" } }), 3);
  assert.equal(await run({ $storage: "count", store: "q-equal", where: { project: "c" } }), 0);
  assert.equal(await run({ $storage: "count", store: "q-equal" }), 6, "a whole store counts too");
  assert.equal(await run({ $storage: "count", store: "q-equal", prefix: "a/" }), 3, "and a prefix");
  assert.deepEqual(await run({ $storage: "keys", store: "q-equal", where: { kind: "take", project: "a" } }), ["a/take-1", "a/take-2"]);
});

test("a range of one field finds the values within it, in its order, both ways, as many as asked", async () => {
  await fill("q-range");
  const find = finder("q-range");
  const saved = (list: unknown) => (list as { saved: number }[]).map(v => v.saved);
  assert.deepEqual(saved(await find({ saved: { min: 10, max: 30 } })), [10, 20, 30], "min and max take the bounds");
  assert.deepEqual(saved(await find({ saved: { above: 10, below: 30 } })), [20], "above and below leave them out");
  assert.deepEqual(saved(await find({ saved: { min: 20 } })), [20, 30, 40]);
  assert.deepEqual(saved(await find({ saved: { below: 20 } })), [5, 10]);
  assert.deepEqual(saved(await find({ saved: { min: 0 } }, { reverse: true, limit: 2 })), [40, 30], "the newest two");
  assert.deepEqual(saved(await find({ saved: { min: 0 } }, { limit: 2 })), [5, 10], "the oldest two");
  assert.deepEqual(saved(await find({ project: "a", saved: { above: 5 } })), [10, 30], "equal fields and a range together");
  assert.deepEqual(saved(await find({ project: "a", saved: { max: 100 } }, { reverse: true })), [30, 10, 5]);
  assert.deepEqual(saved(await find({ project: "a", saved: { above: 30 } })), [], "the range holds within the equal fields, not past them");
  assert.deepEqual(await run({ $storage: "keys", store: "q-range", where: { saved: { min: 0 } }, reverse: true, limit: 1 }), ["loose"]);
});

test("delete with a query deletes what it finds, and nothing else", async () => {
  await fill("q-delete");
  assert.equal(await run({ $storage: "delete", store: "q-delete", where: { project: "a" } }), null);
  assert.equal(await run({ $storage: "count", store: "q-delete", where: { project: "a" } }), 0);
  assert.deepEqual(await run({ $storage: "keys", store: "q-delete" }), ["b/take-1", "blob", "loose"]);
});

test("the first query of a shape adds its index, once, and other tabs let it", async () => {
  await fill("q-index");
  const find = finder("q-index");
  assert.deepEqual(await inspect("q-index"), { version: 1, indexes: [] });
  await find({ project: "a" });
  await find({ project: "b" });
  await run({ $storage: "count", store: "q-index", where: { project: "b" } });
  assert.deepEqual(await inspect("q-index"), { version: 2, indexes: ["project"] }, "one index for the shape, however often asked");
  await find({ saved: { min: 0 }, project: "a" });
  await find({ project: "a", kind: "take" });
  assert.deepEqual(await inspect("q-index"), { version: 4, indexes: ["kind,project", "project", "project,saved"] }, "equal fields by name, then the ranged one");

  // Another tab holds the database open, closing it when asked, as these ops'
  // own connections do, so a new index isn't kept waiting.
  const other = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open("jexs:q-index");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  let closedForUs = false;
  other.onversionchange = () => { closedForUs = true; other.close(); };
  assert.deepEqual(await find({ kind: "file" }), [sounds[0].value]);
  assert.ok(closedForUs);
});

test("another tab adding an index of its own first doesn't keep a query from adding its", async () => {
  await fill("q-race");
  await run({ "$storageGet": "a/kick", store: "q-race" });
  // Another tab takes version 2 with an index of its own, while this one's
  // connection is open on version 1.
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.open("jexs:q-race", 2);
    req.onupgradeneeded = () => req.transaction!.objectStore("values").createIndex("saved", "saved");
    req.onsuccess = () => { req.result.close(); resolve(); };
    req.onerror = () => reject(req.error);
  });
  assert.deepEqual(await run({ $storage: "keys", store: "q-race", where: { project: "b" } }), ["b/take-1"]);
  assert.deepEqual(await inspect("q-race"), { version: 3, indexes: ["project", "saved"] });
});

test("a query refuses what can't be looked up, and goes with a named store", async () => {
  await fill("q-bad");
  const query = (where: unknown, more: Record<string, unknown> = {}) => () => resolve({ $storage: "keys", store: "q-bad", where: { $var: "where" }, ...more }, { where });
  assert.throws(query({ done: true }), /`done` is looked up by a number, text, a date or a list of them, not true: true and false aren't kept in an index, so keep the field as 0 and 1, or as text/);
  assert.throws(query({ saved: { min: 1 }, project: { max: "b" } }), /a query takes a range of one field, not of `saved` and `project`/);
  assert.throws(query({ saved: { from: 1 } }), /`saved` takes a value, or a range of `min`, `max`, `above` and `below`, not `from`/);
  assert.throws(query({ saved: { min: 1, above: 2 } }), /`saved` takes `min` or `above`, not both/);
  assert.throws(query({ "my field": 1 }), /`my field` isn't a field to look up by/);
  assert.throws(query({}), /a query names a field to look up by/);
  assert.throws(query({ project: "a" }, { limit: 0 }), /`limit` is a whole number from 1, not 0/);
  assert.throws(query({ project: "a" }, { prefix: "a/" }), /a selection is `prefix` or `where`, not both/);
  assert.throws(query("project"), /\$storage: "where" expects an object, got "project"/);
  assert.throws(() => run({ $storage: "delete", store: "q-bad", reverse: true }), /`reverse` pages a list, which `delete` doesn't give/);
  assert.throws(() => run({ $storage: "count", store: "q-bad", limit: 1 }), /`limit` pages a list, which `count` doesn't give/);
  assert.throws(() => run({ $storage: "values", store: "q-bad" }), /\$storage: its value must be one of "delete", "keys", "entries", "count", "usage", "persist", got "values"/);
});

test("the keyed ops take a key, and point a query to $storage", () => {
  for (const op of ["$storageGet", "$storageHas", "$storageDelete"]) {
    assert.throws(() => run({ [op]: { project: "a" }, store: "q-bad" }), new RegExp(`\\${op}: its value expects a string or a number, got an object`));
  }
  assert.throws(() => run({ "$storageSet": { project: "a" }, value: 1, store: "q-bad" }), /\$storageSet: its value expects a string or a number, got an object/);
});

test("a key is text, or a number kept as its text; anything else throws rather than becoming text", async () => {
  run({ "$storageSet": 3, value: "three" });
  assert.equal(run({ "$storageGet": "3" }), "three", "3 and \"3\" are one key");
  await run({ "$storageSet": 3, value: "three", store: "keys-typed" });
  assert.equal(await run({ "$storageGet": "3", store: "keys-typed" }), "three");
  // A key is required: nothing (missing or null) is refused as one left out.
  for (const key of [undefined, null]) {
    for (const store of [undefined, "keys-typed"]) {
      assert.throws(() => resolve({ "$storageSet": { $var: "key" }, value: 1, store }, { key }), /\$storageSet needs its value/);
      assert.throws(() => resolve({ "$storageGet": { $var: "key" }, store }, { key }), /\$storageGet needs its value/);
    }
  }
  for (const store of [undefined, "keys-typed"]) {
    assert.throws(() => resolve({ "$storageSet": ["a", "b"], value: 1, store }, {}), /\$storageSet: its value expects a string or a number, got an array/);
  }
  for (const store of [undefined, "keys-typed"]) {
    assert.throws(() => run({ "$storageSet": NaN, value: 1, store }), /\$storageSet takes a key, text or a number, not NaN/);
  }
  assert.equal(window.localStorage.getItem("undefined"), null, "nothing written under \"undefined\"");
});

test("`has` finds the values whose field, a list, holds the item, alone in its query", async () => {
  const tagged = { s1: { tags: ["drums", "loop"] }, s2: { tags: ["drums", "drums"] }, s3: { tags: ["vocal"] }, s4: { tags: "drums" }, s5: { name: "x" } };
  for (const [key, value] of Object.entries(tagged)) await resolve({ "$storageSet": key, value: { $var: "v" }, store: "q-has" }, { v: value });
  const find = finder("q-has");
  assert.deepEqual(await find({ tags: { has: "drums" } }), [tagged.s1, tagged.s2, tagged.s4], "each once, a list holding it twice too, and a field that is the item itself");
  assert.deepEqual(await run({ $storage: "keys", store: "q-has", where: { tags: { has: "loop" } } }), ["s1"]);
  assert.equal(await run({ $storage: "count", store: "q-has", where: { tags: { has: "drums" } } }), 3);
  assert.deepEqual((await inspect("q-has")).indexes, ["tags[]"], "an index of each item, apart from one of the field as a whole");
  await run({ $storage: "delete", store: "q-has", where: { tags: { has: "vocal" } } });
  assert.equal(await run({ "$storageHas": "s3", store: "q-has" }), false);
  assert.throws(() => run({ $storage: "keys", store: "q-has", where: { tags: { has: "drums" }, name: "x" } }), /`has` looks in one field alone, not with `name`/);
  assert.throws(() => run({ $storage: "keys", store: "q-has", where: { tags: { has: "drums", min: "a" } } }), /`tags` takes `has` alone, not with a range/);
  assert.throws(() => run({ $storage: "keys", store: "q-has", where: { tags: { has: true } } }), /`tags` is looked up by a number, text, a date or a list of them, not true/);
});

test("entries page a list: each page starts after the last entry of the one before", async () => {
  for (let i = 1; i <= 7; i++) await run({ "$storageSet": `m${i}`, value: { chat: "a", sent: i * 10 }, store: "q-page" });
  await run({ "$storageSet": "x1", value: { chat: "b", sent: 5 }, store: "q-page" });
  const page = (more: Record<string, unknown>, after?: unknown) =>
    resolve({ $storage: "entries", store: "q-page", ...more, after: { $var: "after" } }, { after }) as Promise<{ key: string; value: { sent: number } }[]>;
  const keys = (entries: { key: string }[]) => entries.map(e => e.key);

  const newest = { where: { chat: "a", sent: { min: 0 } }, reverse: true, limit: 3 };
  const p1 = await page(newest);
  assert.deepEqual(keys(p1), ["m7", "m6", "m5"]);
  assert.deepEqual(p1[0], { key: "m7", value: { chat: "a", sent: 70 } }, "each entry its key and value");
  const p2 = await page(newest, p1.at(-1));
  assert.deepEqual(keys(p2), ["m4", "m3", "m2"]);
  const p3 = await page(newest, p2.at(-1));
  assert.deepEqual(keys(p3), ["m1"]);
  assert.deepEqual(await page(newest, p3.at(-1)), [], "past the last page, none");

  // Values equal in the index are in the order of their keys, which a page continues by.
  const byChat = { where: { chat: "a" }, limit: 2 };
  const q1 = await page(byChat);
  assert.deepEqual(keys(q1), ["m1", "m2"]);
  await run({ "$storageDelete": "m3", store: "q-page" });
  assert.deepEqual(keys(await page(byChat, q1.at(-1))), ["m4", "m5"], "a value gone since the page before is just not there");
  assert.deepEqual(keys(await page({ where: { chat: "a" }, limit: 2 }, { key: "m3", value: { chat: "a", sent: 30 } })), ["m4", "m5"], "nor is the entry itself, once deleted");

  // Without a query, in the order of the keys, a prefix's too.
  const k1 = await page({ prefix: "m", limit: 4 });
  assert.deepEqual(keys(k1), ["m1", "m2", "m4", "m5"]);
  assert.deepEqual(keys(await page({ prefix: "m", limit: 4 }, k1.at(-1))), ["m6", "m7"]);
  assert.deepEqual(keys(await page({ reverse: true, limit: 2 }, { key: "m6", value: null })), ["m5", "m4"]);
  assert.deepEqual(await run({ $storage: "keys", store: "q-page", prefix: "m", reverse: true, limit: 2 }), ["m7", "m6"], "keys page too, from the start");

  await assert.rejects(async () => page(newest, { key: "m7" }), /`after` is the last entry of the page before, `\{ key, value \}` as `entries` gave it/);
  assert.throws(() => run({ $storage: "keys", store: "q-page", after: { key: "m1", value: {} } }), /`after` takes the last entry of a page, which `entries` gives with its key/);
});

test("localStorage selects, orders and pages as a named store does, reading itself whole", async () => {
  const data: Record<string, unknown> = {
    "a/kick": { project: "a", kind: "file", saved: 5, tags: ["drums"] },
    "a/take-1": { project: "a", kind: "take", saved: 10, tags: ["vocal", "drums"] },
    "a/take-2": { project: "a", kind: "take", saved: 30 },
    "b/take-1": { project: "b", kind: "take", saved: 20, tags: "drums" },
    "loose": { kind: "take", saved: 40, done: true },
    "note": "text, not an object",
  };
  for (const [key, value] of Object.entries(data)) {
    await resolve({ "$storageSet": key, value: { $var: "v" } }, { v: value });
    await resolve({ "$storageSet": key, value: { $var: "v" }, store: "parity" }, { v: value });
  }
  const selections: Record<string, unknown>[] = [
    { $storage: "keys" },
    { $storage: "keys", prefix: "a/", reverse: true },
    { $storage: "keys", where: { project: "a" } },
    { $storage: "keys", where: { kind: "take", saved: { above: 10 } }, reverse: true, limit: 2 },
    { $storage: "keys", where: { tags: { has: "drums" } } },
    { $storage: "entries", where: { saved: { min: 0, max: 30 } }, limit: 2 },
    { $storage: "entries", where: { saved: { min: 0, max: 30 } }, limit: 2, after: { key: "a/take-1", value: data["a/take-1"] } },
    { $storage: "entries", limit: 2, after: { key: "a/take-2", value: null } },
    { $storage: "count", where: { kind: "take" } },
    { $storage: "count", prefix: "b/" },
  ];
  for (const step of selections) {
    const local = await run(step);
    const named = await run({ ...step, store: "parity" });
    assert.deepEqual(local, named, `${JSON.stringify(step)} gives the same from both`);
  }
  assert.deepEqual(await run({ $storage: "keys", where: { kind: "take", saved: { above: 10 } }, reverse: true, limit: 2 }), ["loose", "a/take-2"]);
  await run({ $storage: "delete", where: { project: "a" } });
  assert.deepEqual(await run({ $storage: "keys" }), ["b/take-1", "loose", "note"], "a query deletes just what it finds");
});

test("entries of localStorage are its keys with their values", async () => {
  await run({ "$storageSet": "draft/a", value: { n: 1 } });
  await run({ "$storageSet": "draft/b", value: "text" });
  const entries = await run({ $storage: "entries", prefix: "draft/" }) as { key: string }[];
  assert.deepEqual(entries.sort((a, b) => a.key.localeCompare(b.key)), [{ key: "draft/a", value: { n: 1 } }, { key: "draft/b", value: "text" }]);
});

test("usage says how much the page keeps, of how much it may, and whether it is kept for good", async () => {
  assert.deepEqual(await run({ $storage: "usage" }), { usage: 1234, quota: 5_000_000, persisted: true });
  assert.throws(() => run({ $storage: "usage", store: "sounds" }), /`usage` is about the page's storage as a whole, which takes no `store`/);
});
