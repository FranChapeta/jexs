import { test } from "node:test";
import assert from "node:assert/strict";
import { PassTimer } from "../src/gl/passTimer.js";

/** A card that takes a millisecond for each thing drawn, and tells of a query once `done` is set. */
function createCard(tells = true) {
  let running: { ms: number } | null = null;
  const card = { done: false, disjoint: false, made: 0 };
  const gl = {
    QUERY_RESULT: 1, QUERY_RESULT_AVAILABLE: 2,
    getExtension: () => tells ? { TIME_ELAPSED_EXT: 3, GPU_DISJOINT_EXT: 4 } : null,
    getParameter: () => card.disjoint,
    createQuery: () => (card.made++, { ms: 0 }),
    deleteQuery: () => {},
    beginQuery: (_: number, query: { ms: number }) => {
      assert.equal(running, null, "one query at a time");
      query.ms = 0;
      running = query;
    },
    endQuery: () => {
      assert.ok(running);
      running = null;
    },
    getQueryParameter: (query: { ms: number }, what: number) => what === 2 ? card.done : query.ms * 1e6,
  };
  const timer = new PassTimer(gl as unknown as WebGL2RenderingContext);
  const draw = (ms: number) => { if (running) running.ms += ms; };
  return { card, timer, draw };
}

test("the time of each pass is that of all its parts, in the middle one of the frames that are done", () => {
  const { card, timer, draw } = createCard();
  const frame = (shadows: number) => timer.measure(() => {
    timer.start("Scene"); draw(1);
    timer.start("Shadows"); draw(shadows);
    timer.start("Scene"); draw(2);
    timer.start("Scene"); draw(1);
  });
  for (const shadows of [3, 90, 2]) frame(shadows);
  timer.collect();
  assert.equal(timer.describe(), "GPU: ...");
  card.done = true;
  timer.collect();
  const shown = "GPU: 7.00 ms\n  Shadows: 3.00\n  Scene: 4.00";
  assert.equal(timer.describe(), shown);
  // With nothing drawn since, it stays
  assert.equal(timer.describe(), shown);
  frame(2);
  timer.collect();
  assert.equal(timer.describe(), "GPU: 6.00 ms\n  Shadows: 2.00\n  Scene: 4.00");
  assert.equal(card.made, 9);
});

test("times that something got in between of aren't shown, and what isn't a frame isn't measured", () => {
  const { card, timer, draw } = createCard();
  timer.start("Scene");
  draw(5);
  assert.equal(card.made, 0);
  timer.measure(() => { timer.start("Scene"); draw(5); });
  card.done = card.disjoint = true;
  timer.collect();
  card.disjoint = false;
  timer.collect();
  assert.equal(timer.describe(), "GPU: ...");
});

test("a card that is behind isn't asked about more and more frames", () => {
  const { card, timer } = createCard();
  for (let i = 0; i < 50; i++) timer.measure(() => timer.start("Scene"));
  assert.equal(card.made, 8);
});

test("a browser that doesn't tell the times says so", () => {
  const { card, timer } = createCard(false);
  timer.measure(() => timer.start("Scene"));
  timer.collect();
  assert.equal(timer.describe(), "GPU: not told by this browser");
  assert.equal(card.made, 0);
});
