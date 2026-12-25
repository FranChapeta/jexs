import { test } from "node:test";
import assert from "node:assert/strict";
import { findBlurReads } from "../src/gl/postProcess.js";

/** What the blur's shader makes of a line, 20 steps to each side of its middle, where the card mixes what is on both sides of a read. */
function blurLine(line: number[], reads: Float32Array): number {
  const read = (at: number) => {
    const low = Math.floor(at), part = at - low;
    return line[20 + low] * (1 - part) + line[20 + low + 1] * part;
  };
  let sum = line[20] * reads[1];
  for (let i = 2; i < 10 && reads[i + 1] > 0; i += 2) sum += (read(reads[i]) + read(-reads[i])) * reads[i + 1];
  return sum;
}

test("a blur weighs each step as a Gaussian does, up to where it reaches", () => {
  for (const reach of [4, 8]) {
    for (const radius of [0.3, 1, 2.5, 4, 40]) {
      const weights = Array.from({ length: 41 }, (_, i) => Math.abs(i - 20) > reach ? 0 : Math.exp(-0.5 * ((i - 20) / radius) ** 2));
      const total = weights.reduce((a, b) => a + b), reads = findBlurReads(radius, reach);
      weights.forEach((weight, i) => {
        const line = weights.map((_, k) => k === i ? 1 : 0);
        assert.ok(Math.abs(blurLine(line, reads) - weight / total) < 1e-6, `radius ${radius}, reach ${reach}, step ${i - 20}`);
      });
    }
  }
});

test("a blur of no radius leaves a picture as it is", () => {
  assert.deepEqual([...findBlurReads(0, 8)], [0, 1, 0, 0, 0, 0, 0, 0, 0, 0]);
});
