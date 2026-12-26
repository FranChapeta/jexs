import { test } from "node:test";
import assert from "node:assert/strict";
import { RECORD } from "../src/gl/flatBatch.js";
import { GlNode } from "../src/nodes/GlNode.js";
import { createScene } from "./scene.js";

test("shapes of every kind are drawn at once, but for a change of blend mode", async t => {
  const { run, frame, calls } = await createScene(t);
  const add = (id: string, type: string, more: object = {}) => run({ $entityAdd: id, type, translation: [10, 10, 0], scale: [20, 20], ...more });
  const draws = () => calls.filter(name => name === "drawArraysInstanced").length;
  for (const [i, type] of ["quad", "circle", "triangle", "quad", "circle"].entries()) await add(`e${i}`, type);
  frame();
  assert.equal(draws(), 1);
  await add("glow", "circle", { blend: "additive" });
  frame();
  assert.equal(draws(), 2);
});

test("a tilemap holds a record for each tile that isn't empty, where it is and with its part of the picture", () => {
  const frames: [number, number, number, number][] = [[0, 0, 0.5, 0.5], [0.5, 0, 0.5, 0.5], [0, 0.5, 0.5, 0.5]];
  const records = GlNode["buildTiles"]([[0, 1], [2, 0, 9]], 32, 16, frames);
  const tiles = Array.from({ length: records.length / RECORD }, (_, i) => [...records.subarray(i * RECORD, (i + 1) * RECORD)]);
  const tile = (x: number, y: number, uv: number[]) => [32, 0, 0, 16, x, y, 1, 1, 1, 1, ...uv, 1];
  // One that isn't in the atlas shows its first frame
  assert.deepEqual(tiles, [tile(32, 0, frames[1]), tile(0, 16, frames[2]), tile(64, 16, frames[0])]);
});
