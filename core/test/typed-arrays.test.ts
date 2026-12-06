import { test } from "node:test";
import assert from "node:assert/strict";
import { createResolver, coreNodes } from "../src/index.js";

const resolve = createResolver(coreNodes());

// A typed array, such as a clip's samples, is a list of numbers to the ops that
// read numbers, read where it is rather than copied into an array first.

const samples = Float32Array.from([0.5, -0.25, 1, -0.75]);

test("min, max, add and avg read a typed array's numbers", () => {
  const ctx = { samples };
  assert.equal(resolve({ $min: { $var: "samples" } }, ctx), -0.75);
  assert.equal(resolve({ $max: { $var: "samples" } }, ctx), 1);
  assert.equal(resolve({ $add: { $var: "samples" } }, ctx), 0.5);
  assert.equal(resolve({ $avg: { $var: "samples" } }, ctx), 0.125);
  assert.equal(resolve({ $min: new Float32Array(0) }, {}), undefined);
});

test("count, first, last and index read it, and slice gives a typed copy of a part", () => {
  const ctx = { samples };
  assert.equal(resolve({ $count: { $var: "samples" } }, ctx), 4);
  assert.equal(resolve({ $first: { $var: "samples" } }, ctx), 0.5);
  assert.equal(resolve({ $last: { $var: "samples" } }, ctx), -0.75);
  assert.equal(resolve({ $index: [{ $var: "samples" }, -2] }, ctx), 1);
  const part = resolve({ $slice: [{ $var: "samples" }, 1, 3] }, ctx) as Float32Array;
  assert.ok(part instanceof Float32Array);
  assert.deepEqual([...part], [-0.25, 1]);
  part[0] = 9;
  assert.equal(samples[1], -0.25, "a copy, so the source is untouched");

  const bytes = Buffer.from([1, 2, 3, 4]);
  const head = resolve({ $slice: [{ $var: "bytes" }, 0, 2] }, { bytes }) as Uint8Array;
  head[0] = 9;
  assert.equal(bytes[0], 1, "a Buffer's part is copied too, though its own slice is a view");
});

test("the iterators and the other list ops take it as its numbers", () => {
  const ctx = { samples };
  assert.deepEqual(resolve({ $map: { $var: "samples" }, item: "s", do: { $multiply: [{ $var: "s" }, 2] } }, ctx), [1, -0.5, 2, -1.5]);
  assert.equal(resolve({ $includes: [{ $var: "samples" }, 1] }, ctx), true);
  assert.equal(resolve({ $join: { $var: "samples" }, separator: " " }, ctx), "0.5 -0.25 1 -0.75");
  assert.equal(resolve({ $if: new Float32Array(0), then: "some", else: "none" }, {}), "none", "an empty one is falsy, as an empty array is");
});

test("vector ops read typed arrays and make typed ones, of floats", () => {
  const a = Float32Array.from([1, 2, 3]);
  const b = Float32Array.from([4, 5, 6]);
  assert.equal(resolve({ $vectorDot: [{ $var: "a" }, { $var: "b" }] }, { a, b }), 32);
  const scaled = resolve({ $vectorScale: [{ $var: "a" }, 0.5] }, { a });
  assert.ok(scaled instanceof Float32Array);
  assert.deepEqual([...(scaled as Float32Array)], [0.5, 1, 1.5]);
  assert.ok(resolve({ $vectorAdd: [{ $var: "a" }, { $var: "b" }] }, { a, b }) instanceof Float32Array);

  const pcm = Int16Array.from([3, -5]);
  const halved = resolve({ $vectorScale: [{ $var: "pcm" }, 0.5] }, { pcm });
  assert.ok(halved instanceof Float64Array, "whole-number samples scale into floats, not rounded");
  assert.deepEqual([...(halved as Float64Array)], [1.5, -2.5]);
  assert.ok(Array.isArray(resolve({ $vectorScale: [[1, 2], 2] }, {})), "arrays still make arrays");
});

test("sort, reverse, shuffle and move reorder a typed array in place, or a typed copy with clone", () => {
  const nums = Float32Array.from([3, 1, 4, 2]);
  const ctx = { nums };
  const sorted = resolve({ $sort: { $var: "nums" }, clone: true }, ctx);
  assert.ok(sorted instanceof Float32Array);
  assert.deepEqual([...(sorted as Float32Array)], [1, 2, 3, 4]);
  assert.deepEqual([...nums], [3, 1, 4, 2], "a copy, the source as it was");

  assert.equal(resolve({ $sort: { $var: "nums" }, order: "desc" }, ctx), nums, "the array itself");
  assert.deepEqual([...nums], [4, 3, 2, 1]);
  resolve({ $reverse: { $var: "nums" } }, ctx);
  assert.deepEqual([...nums], [1, 2, 3, 4]);
  resolve({ $move: [{ $var: "nums" }, 0, 2] }, ctx);
  assert.deepEqual([...nums], [2, 3, 1, 4], "moved later, the numbers between shift back");
  resolve({ $move: [{ $var: "nums" }, 3, 0] }, ctx);
  assert.deepEqual([...nums], [4, 2, 3, 1], "moved earlier, the numbers between shift on");
  resolve({ $shuffle: { $var: "nums" } }, ctx);
  assert.deepEqual([...nums].sort(), [1, 2, 3, 4], "shuffled, the same numbers");
});

test("ops that lengthen or shorten an array refuse a typed one, and change a copy with clone", () => {
  const ctx = { samples };
  for (const step of [
    { $push: [{ $var: "samples" }, 1] },
    { $insert: [{ $var: "samples" }, 0, 1] },
    { $pop: { $var: "samples" } },
    { $remove: [{ $var: "samples" }, 0] },
    { $unique: { $var: "samples" } },
  ]) {
    assert.throws(() => resolve(step, ctx), /a typed array \(such as a clip's samples\) has a fixed length; pass `clone: true` to change a copy/);
  }
  assert.deepEqual(resolve({ $push: [{ $var: "samples" }, 2], clone: true }, ctx), [0.5, -0.25, 1, -0.75, 2]);
  assert.equal(resolve({ $pop: { $var: "samples" }, clone: true }, ctx), -0.75);
  assert.equal(resolve({ $remove: [{ $var: "samples" }, 1], clone: true }, ctx), -0.25);
  assert.deepEqual([...samples], [0.5, -0.25, 1, -0.75], "the source is as it was");
});
