import { test } from "node:test";
import assert from "node:assert/strict";
import { EntityStore } from "@jexs/physics";
import { createScene } from "./scene.js";

/** In which of the frames of a screen something is done. */
function takeFrames(maxFps: number, hz: number, count: number): number[] {
  const store = new EntityStore(), taken: number[] = [];
  store.maxFps = maxFps;
  // A little early or late, as they are told
  for (let i = 0; i < count; i++) if (store.takesFrame(1000 + i * 1000 / hz + (i % 3 - 1) * 0.1)) taken.push(i);
  return taken;
}

test("a limit leaves out frames evenly, and none of a screen that is slower", () => {
  assert.deepEqual(takeFrames(90, 164, 9), [0, 2, 4, 6, 8]);
  assert.deepEqual(takeFrames(90, 60, 5), [0, 1, 2, 3, 4]);
  assert.deepEqual(takeFrames(60, 60, 5), [0, 1, 2, 3, 4]);
  assert.deepEqual(takeFrames(0, 164, 5), [0, 1, 2, 3, 4]);
});

test("all who ask about a frame are told the same", () => {
  const store = new EntityStore();
  store.maxFps = 60;
  for (const [time, isTaken] of [[1000, true], [1006, false], [1012, false], [1018, true]] as const) {
    for (let i = 0; i < 3; i++) assert.equal(store.takesFrame(time), isTaken, `at ${time}`);
  }
});

test("a scene with a limit is drawn in those frames, and told of all the time that went by", async t => {
  const { run, frame, isAsked } = await createScene(t, { perspective: true, maxFps: 40, onFrame: [{ $setVars: { times: { $concatArrays: [{ $coalesce: [{ $var: "times" }, []] }, [{ $var: "glDelta" }]] } }, $bubble: true }] });
  const drawn: boolean[] = [];
  // Each is 16 ms long
  for (let i = 0; i < 8; i++) {
    await run({ $entityAdd: `e${i}`, type: "quad", translation: [i, 0, 0], scale: [1, 1, 1] });
    drawn.push(frame());
    assert.ok(isAsked(), "it goes on");
  }
  const at = drawn.indexOf(true);
  assert.deepEqual(drawn.slice(at), drawn.slice(at).map((_, i) => i % 2 === 0));
  await run({ $glSettings: true, maxFps: 0 });
  assert.deepEqual([frame(), await run({ $entityMove: "e1", translation: [0, 1, 0] }), frame()].filter(v => v === true).length, 2);
});
