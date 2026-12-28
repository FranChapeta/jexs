import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createScene } from "./scene.js";
import { CELL, CoverMap, NOTHING, encodeDistance, type CoverView } from "../src/gl/coverMap.js";
import { mat4LookAt, mat4Multiply, mat4Ortho, mat4Perspective } from "../src/gl/math.js";

type Point = [number, number, number];

interface Eye { at: Point; to: Point; fov: number; ortho?: boolean }

/** How much wider the picture is than what the camera shows, and how many pixels it has each way. */
const AROUND = 1.2, SIZE = 480, NEAR = 0.1;

const LOW = [0, 0, 0], HIGH = [1, 1, 1];

const place = ([x, y, z]: Point, [w, h, d]: Point) => new Float32Array([w, 0, 0, 0, 0, h, 0, 0, 0, 0, d, 0, x, y, z, 1]);

const look = ({ at, to }: Eye) => mat4LookAt(at, to, [0, 1, 0]).slice();

/** What `ask` would have been given by the card: how far the nearest of some boxes is in each pixel, found with a ray through it. */
function takePicture(eye: Eye, boxes: [Point, Point][]): CoverMap {
  const { at, fov, ortho = false } = eye, view = look(eye);
  const project = (ortho ? mat4Ortho(-fov / 2, fov / 2, -fov / 2, fov / 2, NEAR, 100) : mat4Perspective(fov, 1, NEAR, 100)).slice();
  project[0] /= AROUND; project[5] /= AROUND;
  const axis = (row: number) => [0, 1, 2].map(k => view[row + k * 4]), [right, up, back] = [0, 1, 2].map(axis);
  const cols = SIZE / CELL, cells = new Uint8Array(cols * cols * 4);
  for (let cell = 0; cell < cols * cols; cell++) {
    let near = Infinity, far = 0;
    for (let i = 0; i < CELL * CELL; i++) {
      const x = (((cell % cols) * CELL + i % CELL + 0.5) / SIZE * 2 - 1) / project[0];
      const y = ((Math.floor(cell / cols) * CELL + Math.floor(i / CELL) + 0.5) / SIZE * 2 - 1) / project[5];
      const from = at.map((a, k) => a + (ortho ? right[k] * x + up[k] * y : 0)), way = back.map((b, k) => (ortho ? 0 : right[k] * x + up[k] * y) - b);
      let found = Infinity;
      for (const [low, size] of boxes) {
        let enter = NEAR, leave = Infinity;
        for (let k = 0; k < 3; k++) {
          const a = (low[k] - from[k]) / way[k], b = (low[k] + size[k] - from[k]) / way[k];
          enter = Math.max(enter, Math.min(a, b));
          leave = Math.min(leave, Math.max(a, b));
        }
        if (enter <= leave) found = Math.min(found, enter);
      }
      if (ortho) found += 1 - NEAR;
      near = Math.min(near, found);
      far = Math.max(far, found);
    }
    const [a, b] = [near, far].map((d, i) => d === Infinity ? NOTHING : Math.round(encodeDistance(d)) + (i ? 2 : -2));
    cells.set([a >> 8, a & 255, b >> 8, b & 255], cell * 4);
  }
  const given: CoverView = {
    matrix: mat4Multiply(project, view).slice(), back: [view[2], view[6], view[10], view[14]],
    eye: at, ortho, near: NEAR, width: SIZE, height: SIZE, pixels: project[5] * SIZE / 2,
  };
  return new CoverMap(given, cells);
}

/** Whether a box is hidden in a picture, for a camera that is now at `now`. */
function hides(map: CoverMap, now: Eye, low: Point, size: Point): boolean {
  const view = look(now), half = now.ortho ? now.fov / 2 : Math.tan(now.fov * Math.PI / 360);
  const axis = (row: number, by: number) => [0, 1, 2].map(k => view[row + k * 4] * by);
  const margin = map.findMargin(now.at, axis(0, half), axis(1, half), axis(2, -1));
  return margin !== null && map.hides(place(low, size), 0, LOW, HIGH, Math.hypot(...now.at.map((x, k) => x - map.view.eye[k])), margin);
}

const ahead: Eye = { at: [0, 0, 0], to: [0, 0, -1], fov: 90 };
/** A wall 10 away, and a room with a doorway in it. */
const wall: [Point, Point] = [[-30, -30, -10.5], [60, 60, 0.5]];
const doorway: [Point, Point][] = [[[-30, -30, -10.5], [29.5, 60, 0.5]], [[0.5, -30, -10.5], [29.5, 60, 0.5]]];

test("what is behind a wall is hidden, and what is before it, in it or around it isn't", () => {
  const map = takePicture(ahead, [wall]);
  assert.equal(hides(map, ahead, [0, 0, -20], [1, 1, 1]), true);
  assert.equal(hides(map, ahead, [0, 0, -5], [1, 1, 1]), false);
  assert.equal(hides(map, ahead, [0, 0, -11], [1, 1, 2]), false);
  // The wall itself
  assert.equal(hides(map, ahead, ...wall), false);
  // One that reaches behind the camera
  assert.equal(hides(map, ahead, [0, 0, -20], [1, 1, 30]), false);
  const small = takePicture(ahead, [[[-3, -3, -10.5], [6, 6, 0.5]]]);
  assert.equal(hides(small, ahead, [-0.5, -0.5, -20], [1, 1, 1]), true);
  assert.equal(hides(small, ahead, [5, -0.5, -20], [3, 1, 1]), false);
});

test("what is seen through a doorway or a gap of two pixels isn't hidden", () => {
  const map = takePicture(ahead, doorway);
  assert.equal(hides(map, ahead, [-0.5, 0, -20], [1, 1, 1]), false);
  assert.equal(hides(map, ahead, [6, 0, -20], [1, 1, 1]), true);
  // It has only an edge in it
  assert.equal(hides(map, ahead, [0.9, 0, -20], [3, 1, 1]), false);
  const gap = 0.1, thin = takePicture(ahead, [[[-30, -30, -10.5], [30, 60, 0.5]], [[gap, -30, -10.5], [30, 60, 0.5]]]);
  assert.equal(hides(thin, ahead, [-4, -4, -20], [8, 8, 1]), false);
});

test("a picture from elsewhere hides only what no shift since can have uncovered", () => {
  const map = takePicture(ahead, doorway), beside: Point = [2, 0, -20], size: Point = [0.5, 0.5, 0.5];
  assert.equal(hides(map, ahead, beside, size), true);
  assert.equal(hides(map, { ...ahead, at: [-0.02, 0, 0], to: [-0.02, 0, -1] }, beside, size), true);
  // From here it is seen through the doorway
  assert.equal(hides(map, { ...ahead, at: [-1.5, 0, 0], to: [-1.5, 0, -1] }, beside, size), false);
  // Past the wall
  const behind: Eye = { ...ahead, at: [0, 0, -12], to: [0, 0, -13] };
  assert.equal(hides(takePicture(ahead, [wall]), behind, [0, 0, -20], [1, 1, 1]), false);
});

test("nothing is hidden by mistake from wherever the camera goes along a wall with a doorway", () => {
  let hidden = 0;
  for (let i = 0; i < 40; i++) {
    const x = -4 + i * 0.2, map = takePicture({ ...ahead, at: [x, 0, 0], to: [x, 0, -1] }, doorway);
    const now: Eye = { ...ahead, at: [x + 0.1, 0, -0.1], to: [x + 0.3, 0, -1.1] };
    for (let j = 0; j < 40; j++) {
      const left = -14 + j * 0.7, away = 20, far = away + now.at[2];
      if (!hides(map, now, [left, 0, -away - 1], [0.5, 0.5, 1])) continue;
      hidden++;
      // Where the ways from the camera to its two sides go through the wall, at its front and at its back
      const [a, b] = [left, left + 0.5].map(side => [10, 10.5].map(z => now.at[0] + (side - now.at[0]) * (z + now.at[2]) / far));
      const opens = Math.max(-0.5, Math.min(...a)) < Math.min(0.5, Math.max(...b)) && Math.max(a[0], a[1]) < 0.5 && Math.min(b[0], b[1]) > -0.5;
      assert.equal(opens, false, `${left} is seen from ${now.at[0]}`);
    }
  }
  assert.ok(hidden > 200, `only ${hidden} were hidden`);
});

test("a camera that turned sees beyond the picture, where nothing is known to be hidden", () => {
  const map = takePicture(ahead, [wall]), edge: Point = [30, 0, -21], size: Point = [2, 1, 1];
  // It sticks out of the picture, but not into what the camera shows
  assert.equal(hides(map, ahead, [23, 0, -21], [8, 1, 1]), true);
  assert.equal(hides(map, { ...ahead, to: [0.03, 0, -1] }, [23, 0, -21], [8, 1, 1]), true);
  assert.equal(hides(map, { ...ahead, to: [0.5, 0, -1] }, [23, 0, -21], [8, 1, 1]), false);
  assert.equal(hides(map, { ...ahead, to: [0.5, 0, -1] }, edge, size), false);
  // What is within it is still known
  assert.equal(hides(map, { ...ahead, to: [0.5, 0, -1] }, [0, 0, -20], [1, 1, 1]), true);
});

test("in ortho, moving aside uncovers nothing, and looking another way anything", () => {
  const flat: Eye = { at: [0, 0, 0], to: [0, 0, -1], fov: 20, ortho: true }, map = takePicture(flat, doorway);
  assert.equal(hides(map, flat, [3, 0, -20], [1, 1, 1]), true);
  assert.equal(hides(map, flat, [0, 0, -20], [1, 1, 1]), false);
  assert.equal(hides(map, { ...flat, at: [0.5, 0, 0], to: [0.5, 0, -1] }, [3, 0, -20], [1, 1, 1]), true);
  // Right beside the doorway
  assert.equal(hides(map, { ...flat, at: [4, 0, 0], to: [4, 0, -1] }, [0.9, 0, -20], [1, 1, 1]), true);
  assert.equal(hides(map, { ...flat, to: [0.2, 0, -1] }, [3, 0, -20], [1, 1, 1]), false);
  assert.equal(hides(map, { ...flat, at: [0, 0, -11], to: [0, 0, -12] }, [3, 0, -20], [1, 1, 1]), false);
});

/**
 * A scene with a wall and a mesh of 200,000 triangles behind it, seen by a card that says something is `distance`
 * away everywhere, once it has `made` the picture.
 */
async function createWall(t: TestContext, init: object = {}) {
  const corners = 600_000, card = { distance: 5, made: true, pictures: 0, drawn: false, wait: () => {} };
  const scene = await createScene(t, { perspective: true, cameraZ: 0, ...init }, undefined, {
    drawElementsInstanced: (_mode: number, count: number) => { card.drawn ||= count === corners; },
    fenceSync: () => { card.pictures++; return {}; },
    clientWaitSync: () => card.made ? "ALREADY_SIGNALED" : "TIMEOUT_EXPIRED",
    getBufferSubData: (_target: unknown, _from: number, cells: Uint8Array) => {
      card.wait();
      const code = Math.round(encodeDistance(card.distance));
      for (let i = 0; i < cells.length; i += 2) cells.set([code >> 8, code & 255], i);
    },
  });
  await scene.run({ $glCamera: true, x: 0, y: 0, z: 0, lookAt: [0, 0, -1] });
  await scene.run({ $glRegisterMesh: "big", positions: [0, 0, 0, 1, 0, 0, 0, 1, 1], normals: [0, 0, 1, 0, 0, 1, 0, 0, 1], indices: new Uint16Array(corners) });
  await scene.run({ $entityAdd: "wall", type: "quad", translation: [-20, -20, -5], scale: [40, 40, 0.1] });
  await scene.run({ $entityAdd: "big", type: "mesh", mesh: "big", translation: [0, 0, -20], scale: [1, 1, 1] });
  /** Whether the mesh is drawn in the next frame, which is asked for whether or not anything changed. */
  const isDrawn = () => {
    scene.store.onChange?.();
    card.drawn = false;
    scene.frame();
    return card.drawn;
  };
  return { ...scene, card, isDrawn };
}

test("what is behind a wall isn't drawn once the card has told, and is again when the wall goes, moves or fades", async t => {
  const { run, card, isDrawn } = await createWall(t);
  card.made = false;
  assert.deepEqual([isDrawn(), isDrawn(), isDrawn()], [true, true, true]);
  assert.equal(card.pictures, 1);
  card.made = true;
  assert.deepEqual([isDrawn(), isDrawn()], [false, false]);

  await run({ $entityUpdate: "wall", translation: [-20, -20, -5.5] });
  assert.equal(isDrawn(), true);
  // It moved, so it isn't asked for a while, and there is no other
  for (let i = 0; i < 20; i++) assert.equal(isDrawn(), true);
  for (let i = 0; i < 60; i++) isDrawn();
  assert.equal(isDrawn(), false);

  await run({ $entityUpdate: "wall", opacity: 0.5 });
  assert.equal(isDrawn(), true);
  await run({ $entityUpdate: "wall", opacity: 1 });
  for (let i = 0; i < 300; i++) isDrawn();
  assert.equal(isDrawn(), false);
  await run({ $entityRemove: "wall" });
  assert.equal(isDrawn(), true);
});

test("what comes out from behind a wall is drawn at once, whether or not the camera moves, and what goes behind it is left out soon", async t => {
  const { run, isDrawn, card } = await createWall(t);
  // Big enough for what is hidden to be worth it while the other mesh is seen
  await run({ $entityAdd: "other", type: "mesh", mesh: "big", translation: [2, 0, -20], scale: [1, 1, 1] });
  isDrawn();
  assert.equal(isDrawn(), false);
  const look = (x: number) => run({ $glCamera: true, x, y: 0, z: 0, lookAt: [x, 0, -1] });
  for (let i = 0; i < 24; i++) {
    const moves = i % 2 === 0;
    await run({ $entityUpdate: "big", translation: [0, 0, -4] });
    if (moves) await look(i / 1000);
    assert.equal(isDrawn(), true);
    // A frame in which nothing is new
    assert.equal(isDrawn(), true);
    await run({ $entityUpdate: "big", translation: [0, 0, -20] });
    let frames = 0;
    while (isDrawn()) {
      if (moves) await look(i / 1000 + ++frames / 10_000);
      else frames++;
      assert.ok(frames < 4, `it is still drawn after ${frames} frames`);
    }
  }
  // The card says that all is further away now, which is known with the next picture
  card.distance = 90;
  const before = card.pictures;
  for (let i = 1; card.pictures === before; i++) await look(i / 10), isDrawn();
  assert.equal(isDrawn(), true);
});

test("a wall that another entity's removal gives another slot still hides what is behind it", async t => {
  const { run, isDrawn } = await createWall(t);
  await run({ $entityAdd: "last", type: "quad", translation: [50, 50, 50], scale: [1, 1, 1] });
  isDrawn();
  assert.equal(isDrawn(), false);
  await run({ $entityRemove: "wall" });
  await run({ $entityAdd: "wall", type: "quad", translation: [-20, -20, -5], scale: [40, 40, 0.1] });
  for (let i = 0; i < 40; i++) isDrawn();
  assert.equal(isDrawn(), false);
  await run({ $entityRemove: "last" });
  assert.equal(isDrawn(), false);
});

test("what is outlined or seen through anything is drawn behind a wall", async t => {
  const { run, isDrawn } = await createWall(t);
  isDrawn();
  assert.equal(isDrawn(), false);
  await run({ $entityUpdate: "big", outline: { color: [1, 0, 0, 1], width: 2 } });
  assert.equal(isDrawn(), true);
  await run({ $entityUpdate: "big", outline: null });
  // There was nothing to hide meanwhile, so it takes a while to be looked for again
  for (let i = 0; i < 40; i++) isDrawn();
  assert.equal(isDrawn(), false);
  await run({ $entityUpdate: "big", depthTest: false });
  assert.equal(isDrawn(), true);
});

test("what has a custom shader is hidden by a wall, and hides nothing", async t => {
  const { run, isDrawn } = await createWall(t);
  await run({ $glShader: "sway", vert: "void main() {}", frag: "void main() {}" });
  await run({ $entityUpdate: "big", shader: "sway" });
  isDrawn();
  assert.equal(isDrawn(), false);
  await run({ $entityUpdate: "wall", shader: "sway" });
  for (let i = 0; i < 80; i++) assert.equal(isDrawn(), true);
});

test("nothing is left out of a scene that is told to draw all", async t => {
  const all = await createWall(t, { occlusionCulling: false });
  assert.deepEqual([all.isDrawn(), all.isDrawn(), all.isDrawn()], [true, true, true]);
  assert.equal(all.card.pictures, 0);
});

test("where nothing is hidden pictures are only taken now and then, and where there is little none", async t => {
  const { run, card, isDrawn } = await createWall(t);
  card.distance = 90;
  const taken: number[] = [];
  for (let i = 0; i < 900; i++) {
    const before = card.pictures;
    await run({ $glCamera: true, x: i / 1000, y: 0, z: 0, lookAt: [i / 1000, 0, -1] });
    assert.equal(isDrawn(), true);
    if (card.pictures > before) taken.push(i);
  }
  assert.ok(taken.length > 20 && taken.length <= 30, `${taken.length} were taken`);

  await run({ $entityRemove: "big" });
  const before = card.pictures;
  for (let i = 0; i < 500; i++) isDrawn();
  assert.equal(card.pictures, before);
});

test("a view that stays the same is looked at again after twice as long each time", async t => {
  const { card, isDrawn } = await createWall(t);
  for (const distance of [5, 90]) {
    card.distance = distance;
    const taken: number[] = [];
    for (let i = 0; i < 1000; i++) {
      const before = card.pictures;
      isDrawn();
      if (card.pictures > before) taken.push(i);
    }
    assert.ok(taken.length > 0 && taken.length <= 7, `${taken} were taken`);
  }
});

test("where reading a picture makes all wait, the next is only asked for much later", async t => {
  const { run, card, isDrawn } = await createWall(t);
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  const move = async (i: number) => {
    await run({ $glCamera: true, x: i / 1000, y: 0, z: 0, lookAt: [i / 1000, 0, -1] });
    now += 16;
    return isDrawn();
  };
  for (const [ms, most] of [[0, 200], [20, 5]]) {
    card.wait = () => { now += ms; };
    const before = card.pictures;
    let drawn = 0;
    for (let i = 0; i < 200; i++) if (await move(i)) drawn++;
    const taken = card.pictures - before;
    assert.ok(taken <= most && (ms > 0 || taken > 50), `${taken} were taken at ${ms} ms`);
    assert.ok(drawn < 5, `it was drawn ${drawn} times`);
  }
});

test("a scene that is left alone after the camera moved is drawn until the picture is of what it sees, and no longer", async t => {
  const { run, card, isDrawn, isAsked, frame } = await createWall(t);
  isDrawn();
  assert.equal(isDrawn(), false);
  await run({ $glCamera: true, x: 0.01, y: 0, z: 0, lookAt: [0.01, 0, -1] });
  const before = card.pictures;
  let frames = 0;
  while (isAsked() && frames < 50 && frame()) frames++;
  assert.ok(frames >= 2 && frames < 6, `${frames} frames`);
  assert.equal(card.pictures, before + 1);
});
