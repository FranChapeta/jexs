import { test } from "node:test";
import assert from "node:assert/strict";
import { sizeSnapshot } from "../src/gl/snapshot.js";

test("a snapshot is the size of the canvas, or has its shape", () => {
  const canvas = { width: 1600, height: 900 };
  assert.deepEqual(sizeSnapshot(canvas), [1600, 900]);
  assert.deepEqual(sizeSnapshot(canvas, 3200), [3200, 1800]);
  assert.deepEqual(sizeSnapshot(canvas, undefined, 450), [800, 450]);
  assert.deepEqual(sizeSnapshot(canvas, 512, 512), [512, 512]);
  assert.deepEqual(sizeSnapshot(canvas, 1000), [1000, 563]);
  assert.deepEqual(sizeSnapshot({ width: 1000, height: 1 }, 10), [10, 1]);
});
