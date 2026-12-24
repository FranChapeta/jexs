import { test } from "node:test";
import assert from "node:assert/strict";
import { createResolver, coreNodes } from "../src/index.js";

const resolve = createResolver(coreNodes());

// ── Mutating family — these edit the array referenced by the first argument in
// place (so `{ $var: "x" }` mutates context.x directly), and return per the docs.

test("push: mutates the referenced array in place and returns it", () => {
  const ctx = { items: [1, 2] };
  const out = resolve({ $push: [{ $var: "items" }, 3] }, ctx);
  assert.deepEqual(ctx.items, [1, 2, 3]);      // context array mutated
  assert.equal(out, ctx.items);                // returns the same reference
});

test("push: a target that is missing or null is refused, not made a new array", () => {
  assert.throws(() => resolve({ $push: [{ $var: "missing" }, "x"] }, {}), /\$push: operand 1 expects an array, got nothing/);
  assert.throws(() => resolve({ $push: [null, "x"] }, {}), /\$push: operand 1 expects an array, got null/);
});

test("unshift: prepends in place", () => {
  const ctx = { items: [2, 3] };
  resolve({ $unshift: [{ $var: "items" }, 1] }, ctx);
  assert.deepEqual(ctx.items, [1, 2, 3]);
});

test("pop / shift: remove and return the end element in place", () => {
  const ctx = { items: [1, 2, 3] };
  assert.equal(resolve({ $pop: { $var: "items" } }, ctx), 3);
  assert.deepEqual(ctx.items, [1, 2]);
  assert.equal(resolve({ $shift: { $var: "items" } }, ctx), 1);
  assert.deepEqual(ctx.items, [2]);
});

test("remove: removes by index in place and returns the removed element", () => {
  const ctx = { items: ["a", "b", "c"] };
  assert.equal(resolve({ $remove: [{ $var: "items" }, 1] }, ctx), "b");
  assert.deepEqual(ctx.items, ["a", "c"]);
  assert.equal(resolve({ $remove: [{ $var: "items" }, 5] }, ctx), undefined); // out of range
  assert.deepEqual(ctx.items, ["a", "c"]);
});

test("insert: inserts at a clamped index in place", () => {
  const ctx = { items: ["a", "c"] };
  resolve({ $insert: [{ $var: "items" }, 1, "b"] }, ctx);
  assert.deepEqual(ctx.items, ["a", "b", "c"]);
  resolve({ $insert: [{ $var: "items" }, 99, "d"] }, ctx); // clamps to end
  assert.deepEqual(ctx.items, ["a", "b", "c", "d"]);
});

test("move: relocates an element in place", () => {
  const ctx = { items: ["a", "b", "c", "d"] };
  resolve({ $move: [{ $var: "items" }, 2, 0] }, ctx); // move "c" to front
  assert.deepEqual(ctx.items, ["c", "a", "b", "d"]);
  resolve({ $move: [{ $var: "items" }, 9, 0] }, ctx); // from out of range: no-op
  assert.deepEqual(ctx.items, ["c", "a", "b", "d"]);
});

// ── Reordering verbs now mutate the source by default too ──

test("sort / reverse mutate the referenced array in place", () => {
  const ctx = { nums: [3, 1, 2] };
  const out = resolve({ $sort: { $var: "nums" } }, ctx);
  assert.deepEqual(ctx.nums, [1, 2, 3]);
  assert.equal(out, ctx.nums);                 // same reference
  resolve({ $sort: { $var: "nums" }, order: "desc" }, ctx);
  assert.deepEqual(ctx.nums, [3, 2, 1]);
  resolve({ $reverse: { $var: "nums" } }, ctx);
  assert.deepEqual(ctx.nums, [1, 2, 3]);
});

test("sortBy: sorts objects by a dot-path, in the `order` given", () => {
  const people = () => [{ n: { first: "b" }, age: 30 }, { n: { first: "c" }, age: 20 }, { n: { first: "a" }, age: 25 }];
  assert.deepEqual((resolve({ $sortBy: [people(), "n.first"] }, {}) as Array<{ age: number }>).map(p => p.age), [25, 30, 20]);
  assert.deepEqual((resolve({ $sortBy: [people(), "age"], order: "desc" }, {}) as Array<{ age: number }>).map(p => p.age), [30, 25, 20]);
});

test("an order other than asc or desc throws", () => {
  assert.throws(() => resolve({ $sort: [2, 1], order: "down" }, {}), /\$sort: "order" must be one of "asc", "desc", got "down"/);
});

test("includes: tests an array for a value", () => {
  assert.equal(resolve({ $includes: [["a", "b"], "b"] }, {}), true);
  assert.equal(resolve({ $includes: [[1, 2], "2"] }, {}), false, "strict equality");
});

test("indexOf finds the first index of a value, an object only as itself", () => {
  assert.equal(resolve({ $indexOf: [["a", "b", "b"], "b"] }, {}), 1);
  assert.equal(resolve({ $indexOf: [[1, 2], "2"] }, {}), -1, "strict equality");
  const item = { id: 2 };
  const ctx = { items: [{ id: 1 }, item], item };
  assert.equal(resolve({ $indexOf: [{ $var: "items" }, { $var: "item" }] }, ctx), 1);
  assert.equal(resolve({ $indexOf: [{ $var: "items" }, { $var: "item" }] }, { items: [{ id: 2 }], item }), -1, "an equal copy is not the same object");
});

test("unique / flatten rewrite the source array in place", () => {
  const ua = { xs: [1, 2, 2, 3, 1] };
  resolve({ $unique: { $var: "xs" } }, ua);
  assert.deepEqual(ua.xs, [1, 2, 3]);
  const fa = { xs: [1, [2, [3]]] };
  resolve({ $flatten: { $var: "xs" } }, fa);
  assert.deepEqual(fa.xs, [1, 2, 3]);
});

test("unique / flatten take a list longer than a call takes arguments", () => {
  const long = Array.from({ length: 300_000 }, (_, i) => i);
  const ctx = { xs: [...long, 0], nested: [long.slice(0, 7), long.slice(7)] };
  assert.equal(resolve({ $unique: { $var: "xs" } }, ctx), ctx.xs);
  assert.deepEqual(ctx.xs, long);
  assert.equal(resolve({ $flatten: { $var: "nested" } }, ctx), ctx.nested);
  assert.deepEqual(ctx.nested, long);
});

// ── clone: true opts out of mutation, returning a copy ──

test("clone: reordering verbs return a copy, leaving the source untouched", () => {
  const ctx = { nums: [3, 1, 2] };
  const sorted = resolve({ $sort: { $var: "nums" }, clone: true }, ctx);
  assert.deepEqual(sorted, [1, 2, 3]);
  assert.deepEqual(ctx.nums, [3, 1, 2]);       // source preserved
  assert.notEqual(sorted, ctx.nums);           // distinct array
});

test("clone: mutators apply the edit to a copy", () => {
  const ctx = { items: [1, 2] };
  const pushed = resolve({ $push: [{ $var: "items" }, 3], clone: true }, ctx);
  assert.deepEqual(pushed, [1, 2, 3]);
  assert.deepEqual(ctx.items, [1, 2]);         // source unchanged
});

test("clone: pop/remove peek without removing from the source", () => {
  const ctx = { items: ["a", "b", "c"] };
  assert.equal(resolve({ $pop: { $var: "items" }, clone: true }, ctx), "c");
  assert.equal(resolve({ $remove: [{ $var: "items" }, 0], clone: true }, ctx), "a");
  assert.deepEqual(ctx.items, ["a", "b", "c"]); // nothing removed
});

// ── listFormat — Intl.ListFormat over an array input (explicit locale) ──

test("listFormat: joins with a locale-aware conjunction by default", () => {
  assert.equal(resolve({ $listFormat: ["a", "b", "c"], locale: "en-US" }, {}), "a, b, and c");
  assert.equal(resolve({ $listFormat: ["a"], locale: "en-US" }, {}), "a");
});

test("listFormat: disjunction type", () => {
  assert.equal(resolve({ $listFormat: ["a", "b"], locale: "en-US", type: "disjunction" }, {}), "a or b");
});

test("listFormat: coerces non-string elements to strings", () => {
  assert.equal(resolve({ $listFormat: [1, 2, 3], locale: "en-US" }, {}), "1, 2, and 3");
});

test("listFormat: resolves a nested-expression array", () => {
  assert.equal(resolve({ $listFormat: { $var: "tags" }, locale: "en-US" }, { tags: ["x", "y"] }), "x and y");
});

// ── shuffle — Fisher-Yates in place, seedable for reproducibility ──

const asc = (a: number, b: number) => a - b;

test("shuffle: mutates in place and returns a permutation", () => {
  resolve({ $randomSeed: 1 }, {});
  const ctx = { items: [1, 2, 3, 4, 5] };
  const out = resolve({ $shuffle: { $var: "items" } }, ctx);
  assert.equal(out, ctx.items);                                  // same reference (in place)
  assert.deepEqual([...(out as number[])].sort(asc), [1, 2, 3, 4, 5]); // still all elements
});

test("shuffle: clone leaves the source unchanged", () => {
  resolve({ $randomSeed: 1 }, {});
  const ctx = { items: [1, 2, 3, 4, 5] };
  const out = resolve({ $shuffle: { $var: "items" }, clone: true }, ctx);
  assert.notEqual(out, ctx.items);
  assert.deepEqual(ctx.items, [1, 2, 3, 4, 5]);                  // source untouched
  assert.deepEqual([...(out as number[])].sort(asc), [1, 2, 3, 4, 5]);
});

test("shuffle: seeded runs reproduce the same order", () => {
  resolve({ $randomSeed: 7 }, {});
  const a = resolve({ $shuffle: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] }, {});
  resolve({ $randomSeed: 7 }, {});
  const b = resolve({ $shuffle: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] }, {});
  assert.deepEqual(a, b);
  resolve({ $randomSeed: null }, {});                             // reset so later tests are unaffected
});

test("shuffle: empty and single-element arrays are stable", () => {
  assert.deepEqual(resolve({ $shuffle: [] }, {}), []);
  assert.deepEqual(resolve({ $shuffle: [42] }, {}), [42]);
});

test("count counts an array, and points elsewhere for a string or an object", () => {
  assert.equal(resolve({ $count: { $var: "xs" } }, { xs: [1, 2, 3] }), 3);
  assert.throws(() => resolve({ $count: "abc" }, {}), /count takes an array: use `length` for a string/);
  assert.equal(resolve({ $count: { $keys: { $var: "o" } } }, { o: { a: 1, b: 2 } }), 2);
});

test("index reads from the start, or from the end when negative", () => {
  const xs = ["a", "b", "c"];
  assert.equal(resolve({ $index: [xs, 0] }, {}), "a");
  assert.equal(resolve({ $index: [xs, -1] }, {}), "c");
  assert.equal(resolve({ $index: [xs, -3] }, {}), "a");
  assert.equal(resolve({ $index: [xs, 3] }, {}), undefined);
  assert.equal(resolve({ $index: [xs, -4] }, {}), undefined);
});

test("flatten flattens all the way, or `depth` levels, so depth 1 concatenates arrays", () => {
  assert.deepEqual(resolve({ $flatten: [[1, [2, [3]]]] }, {}), [1, 2, 3]);
  assert.deepEqual(resolve({ $flatten: [{ $var: "a" }, { $var: "b" }], depth: 1 }, { a: [1, [2]], b: [3] }), [1, [2], 3]);
  assert.throws(() => resolve({ $flatten: [[1]], depth: -1 }, {}), /flatten depth must be a number of levels/);
});
