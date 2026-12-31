import { test } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { STRIDE, F_FLAGS, F_TX, F_TZ, FLAG_VISIBLE } from "@jexs/physics";
import { setCameraMatrices } from "../src/gl/camera.js";
import { FlatPass } from "../src/gl/flatPass.js";
import { findOutlined } from "../src/gl/outlines.js";
import { eyeOf, type Eye } from "../src/gl/levels.js";
import { BEYOND, DRAWN, Looks } from "../src/gl/looks.js";
import { ROWS_ACROSS, ROW_TEXELS } from "../src/gl/shaders.js";
import type { GlInstance } from "../src/gl/types.js";
import { createScene } from "./scene.js";

/** The same numbers every time (mulberry32). */
function createRandom(seed: number) {
  const random = () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)];
  return { random, pick, between: (from: number, to: number) => from + random() * (to - from) };
}

/** A card that keeps the rows it is given. */
function createRows() {
  let rows = new Float32Array(0), across = 0;
  const answers = {
    texStorage2D: (_target: unknown, _levels: number, format: unknown, width: number, height: number) => {
      if (format !== "RGBA32F" || width !== ROWS_ACROSS * ROW_TEXELS) return;
      across = width * 4;
      rows = new Float32Array(across * height);
    },
    texSubImage2D: (...args: unknown[]) => {
      const [, , x, y, width, height, , , data, from] = args.map(arg => typeof arg === "number" ? arg : 0);
      if (!(args[8] instanceof Float32Array) || width % ROW_TEXELS !== 0 || data !== 0) return;
      for (let line = 0; line < height; line++) {
        const start = from + line * width * 4;
        rows.set(args[8].subarray(start, start + width * 4), (y + line) * across + x * 4);
      }
    },
  };
  return { answers, read: (count: number) => rows.subarray(0, count * STRIDE) };
}

/** Changes of a random entity, with every sibling of `$entityUpdate` that changes how it is drawn. */
function createChanges(seed: number, flat: boolean) {
  const { random, pick, between } = createRandom(seed), z = () => flat ? 0 : between(-20, 20);
  const fields: Record<string, () => unknown> = {
    translation: () => flat ? [between(0, 100), between(0, 100), pick([0, 1])] : [between(-20, 20), between(-20, 20), z()],
    scale: () => [between(-1, 5), between(1, 5), flat ? 0 : pick([0, 1, 4])],
    angle: () => between(0, 360), rx: () => flat ? 0 : between(0, 360), ry: () => flat ? 0 : between(0, 360),
    rotation: () => [0, 0, Math.SQRT1_2, Math.SQRT1_2], "rotation-velocity": () => [between(-1, 1), between(-1, 1), z()],
    color: () => [1, random(), 0, pick([1, 1, 0.5])], opacity: () => pick([1, 1, 0.3]), uv: () => [random(), 0, 0.5, 0.5],
    visible: () => random() > 0.3, pinned: () => random() > 0.5,
    texture: () => pick([null, "clear", "solid", "late"]), normalMap: () => pick([null, "solid"]), normalScale: () => pick([null, 0.5]),
    alphaCutoff: () => pick([null, 0, 0.5]), doubleSided: () => pick([null, true, false]), lineWidth: () => pick([1, 3]), borderRadius: () => pick([0, 1]),
    shader: () => pick([null, null, "leaf", "later"]), blend: () => pick(["normal", "normal", "additive", "screen"]),
    emissive: () => random() > 0.5, castShadow: () => pick([null, true, false, "only"]), billboard: () => random() > 0.7,
    depthTest: () => random() > 0.3, depthBias: () => pick([0, 0, -1]), drawDistance: () => pick([null, 25, 60]), outline: () => pick([null, true, false]),
    mesh: () => pick([null, "m0", "m1", "missing"]), vertices: () => pick([undefined, [0, 0, 1, 0, 1, 1]]),
  };
  return { random, pick, between, fields };
}

const TRIANGLE = [0, 0, 0, 1, 0, 0, 0, 1, 0];

/** Run `check` after each of many frames, between which entities, what they are drawn with and cameras change. */
async function changeAtRandom(scene: Awaited<ReturnType<typeof createScene>>, flat: boolean, check: (where: string) => void): Promise<void> {
  const { run, frame, store, inst } = scene, { random, pick, between, fields } = createChanges(flat ? 5 : 7, flat);
  const types = ["quad", "circle", "triangle", "line", "pivot", ...flat ? [] : ["sphere", "cone", "mesh", "light"]];
  let added = 0;
  const update = (id: string, names = [pick(Object.keys(fields))]) =>
    run({ $entityUpdate: id, ...Object.fromEntries(names.map(name => [name, fields[name]()])) });
  const add = async () => {
    const id = `e${added++}`;
    await run({ $entityAdd: id, type: pick(types), translation: fields.translation(), scale: fields.scale() });
    if (random() > 0.5) await update(id);
  };
  const picture = (name: string, clear: boolean) => { inst.textures.set(name, { tex: {}, w: 1, h: 1, clear }); };
  picture("clear", true);
  picture("solid", false);
  const shader = (id: string) => run({ $glShader: id, vert: "void main() {}", frag: "void main() {}" });
  const mesh = (id: string) => run({ $glRegisterMesh: id, positions: TRIANGLE.map(x => x * between(1, 3)), material: { baseColorFactor: [1, 1, 1, pick([1, 0.5])] } });
  await shader("leaf");
  if (!flat) await mesh("m0");
  // More than one row of the texture has
  for (let i = 0; i < 300; i++) await add();

  const changes: ((id: string) => unknown)[] = [
    ...Array.from({ length: 8 }, () => (id: string) => update(id)),
    id => update(id, ["translation", "angle", "color", "texture"]),
    // Attached to nothing, to what is attached, or to what isn't there
    id => run({ $entityUpdate: id, parent: pick([null, "nobody", `e${Math.floor(random() * added)}`]) }),
    id => run({ $entityRemove: id }),
    id => store.poolRelease(id),
    () => add(),
    // What a step of the physics tells
    () => {
      store.snapshotPlaces();
      for (let slot = 0; slot < store.count; slot += 7) if (store.parents[slot] === -1) store.rows[slot * STRIDE + F_TX] += 1;
      store.touchMoved();
      store.interpolationAlpha = random();
    },
    () => { store.interpolationAlpha = random(); },
    () => picture("late", random() > 0.5),
    () => inst.textures.delete("late"),
    () => shader("later"),
    ...flat ? [] : [() => mesh("m1")],
  ];
  for (let i = 0; i < 1200; i++) {
    const done: string[] = [];
    for (let k = Math.floor(random() * 4); k >= 0; k--) {
      const which = Math.floor(random() * changes.length), id = store.meta[Math.floor(random() * store.count)]?.id ?? "e0";
      // One that would be attached to what is attached to it is told so, which isn't what this is about
      await Promise.resolve(changes[which](id)).catch(() => {});
      done.push(`${which} ${id}`);
    }
    await run({ $glCamera: true, x: between(-10, 10), ...flat ? {} : { z: between(5, 50) } });
    frame();
    check(`frame ${i} after ${done.join(", ")}`);
  }
}

test("after any change the card has the rows of the store, and entities are drawn as a renderer that starts anew has them", async t => {
  const card = createRows(), scene = await createScene(t, { perspective: true }, undefined, card.answers), { inst, store, run } = scene;
  await run({ $glCamera: true, x: 0, y: 0, z: 30, lookAt: [0, 0, 0] });
  // Each new renderer says once more which mesh isn't there
  t.mock.method(console, "warn", () => {});
  let compared = 0, seenLines = 0;
  /** What a slot is drawn as, but for what tells it from others of the same look. */
  const lookOf = ({ looks }: GlInstance, slot: number) => [looks.looks.list[looks.numbers[slot]], looks.solids.list[looks.solidIds[slot]]].map(kept => {
    if (!kept) return null;
    const { id: _, users: __, ...look } = kept;
    return look;
  });
  await changeAtRandom(scene, false, where => {
    const { count } = store;
    // What isn't drawn, as a bone, isn't read
    const sent = card.read(count);
    for (let slot = 0; slot < count; slot++) {
      if (!(inst.looks.kinds[slot] & DRAWN)) continue;
      const row = store.rows.subarray(slot * STRIDE, (slot + 1) * STRIDE), other = sent.subarray(slot * STRIDE, (slot + 1) * STRIDE);
      if (!row.every((x, i) => Object.is(x, other[i]))) assert.deepEqual(other, row, `${store.meta[slot]?.id} in ${where}`);
    }

    const fresh: GlInstance = {
      ...inst, spheres: new Float32Array(0), distances: new Float32Array(0), gone: new Float32Array(0), levels: new Uint8Array(0), shapes: new Map(inst.shapes),
    };
    fresh.looks = new Looks(fresh);
    setCameraMatrices(fresh);
    fresh.looks.update();
    fresh.looks.settle();
    fresh.looks.findInView();
    assert.deepEqual(inst.lightSlots, store.meta.slice(0, count).flatMap((meta, slot) => meta?.type === "light" ? slot : []), where);
    const { outlined, within } = inst.looks.findOutlines(), lines = findOutlined(store).filter(({ slots }) => slots.some(slot => store.rows[slot * STRIDE + F_FLAGS] & FLAG_VISIBLE));
    for (const line of lines) assert.ok(outlined.some(other => isDeepStrictEqual(other, line)), where);
    assert.deepEqual(within, new Set(outlined.flatMap(({ slots }) => slots)), where);
    if (outlined.length > 0) seenLines++;
    // Nothing asks whether any is too far away
    assert.equal(inst.looks.all & ~BEYOND, fresh.looks.all & ~BEYOND, where);
    for (let slot = 0; slot < count; slot++) {
      const here = `${store.meta[slot]?.id} (${slot}) in ${where}`;
      assert.equal(inst.looks.kinds[slot], fresh.looks.kinds[slot], here);
      assert.equal(inst.distances[slot], fresh.distances[slot], here);
      if (!(fresh.looks.kinds[slot] & DRAWN)) continue;
      assert.deepEqual(inst.spheres.slice(slot * 4, slot * 4 + 4), fresh.spheres.slice(slot * 4, slot * 4 + 4), here);
      assert.equal(inst.gone[slot], fresh.gone[slot], here);
      // Comparing them is slow, and what is off stays off
      if ((slot + compared) % 16 === 0) assert.deepEqual(lookOf(inst, slot), lookOf(fresh, slot), here);
    }
    compared++;
  });
  assert.ok(seenLines > compared / 2, `${seenLines} frames had lines`);
  // None is kept for what is gone
  await run({ $entityClear: true });
  scene.frame();
  assert.ok([...inst.looks.looks.list, ...inst.looks.solids.list].every(look => look === undefined));
});

test("a frame goes through few slots, and finds what one that goes through all does, as cameras and things go a little further each time", async t => {
  const { inst, store, run, frame } = await createScene(t, { perspective: true }), { random, pick, between } = createChanges(11, false);
  await run({ $glCamera: true, x: 0, y: 0, z: 0, lookAt: [0, 0, -1] });
  let added = 0;
  const add = () => run({
    $entityAdd: `e${added++}`, type: pick(["sphere", "quad", "pivot"]), translation: [between(-150, 150), between(-5, 5), between(-150, 150)], scale: [1, 1, pick([1, 1, 0])],
    drawDistance: pick([null, 20, 40, { times: 30, least: 10 }]), depthTest: random() > 0.1,
  });
  for (let i = 0; i < 400; i++) await add();
  const eye = { ...eyeOf(inst.camera, 100) }, other: Eye = { ...eye, x: 60 };
  let made = 0, most = 0, last = inst.looks.near;
  for (let i = 0; i < 600; i++) {
    const id = `e${Math.floor(random() * added)}`;
    if (i % 10 === 0) await add();
    if (i % 10 === 5) await run({ $entityRemove: id });
    if (i % 4 === 0) await run({ $entityMove: id, translation: [between(-60, 60), 0, between(-60, 60)] });
    if (i % 50 === 25) await run({ $entityUpdate: id, drawDistance: pick([15, 80]) });
    if (i % 100 === 50) eye.zoom = pick([1, 1, 3]);
    if (i % 150 === 149) eye.ortho = !eye.ortho;
    if (i % 90 === 80) inst.distanceScale = pick([1, 1, 1.5]);
    eye.x += 0.3;
    if (i % 200 === 199) eye.x = -20;
    other.z -= 0.2;
    if (i % 30 === 0) frame();
    inst.eyes = (i % 60 < 40 ? [eye] : [eye, other]).map(one => ({ ...one }));
    inst.camera.x = eye.x;
    setCameraMatrices(inst);
    inst.looks.settle();
    inst.looks.findInView();

    const fresh: GlInstance = { ...inst, spheres: new Float32Array(0), distances: new Float32Array(0), gone: new Float32Array(0), levels: new Uint8Array(0), shapes: new Map(inst.shapes) };
    fresh.looks = new Looks(fresh);
    fresh.looks.settle();
    fresh.looks.findInView();
    for (let slot = 0; slot < store.count; slot++) {
      const here = `${store.meta[slot]?.id} (${slot}) in frame ${i}`;
      assert.equal(inst.looks.kinds[slot], fresh.looks.kinds[slot], here);
      assert.equal(inst.distances[slot], fresh.distances[slot], here);
      if (fresh.looks.kinds[slot] & DRAWN) assert.equal(inst.gone[slot], fresh.gone[slot], here);
    }
    assert.deepEqual(inst.looks.inView, [...inst.distances.subarray(0, store.count).keys()].filter(slot => inst.distances[slot] !== Infinity), `frame ${i}`);
    if (inst.looks.near !== last) made++;
    last = inst.looks.near;
    if (!eye.ortho) most = Math.max(most, last.length / store.count);
  }
  assert.ok(made < 500, `the lists were made ${made} times`);
  assert.ok(most < 0.75, `${most} of all were gone through`);
});

test("in 2D, after any change the card has the rows of the store, and entities are drawn as a renderer that starts anew has them", async t => {
  const card = createRows(), scene = await createScene(t, {}, undefined, card.answers), { inst, store } = scene;
  await changeAtRandom(scene, true, where => {
    assert.deepEqual(card.read(store.count), store.rows.subarray(0, store.count * STRIDE), where);
    const fresh = new FlatPass(inst);
    fresh.update();
    assert.deepEqual(Reflect.get(inst.flatPass, "looks"), Reflect.get(fresh, "looks"), where);
    // Drawn by their own z, and those that share one by slot
    const z = (slot: number) => store.ownNumbers(slot)[store.ownBase(slot) + F_TZ];
    const sorted = Array.from({ length: store.count }, (_, slot) => slot).sort((a, b) => z(a) - z(b));
    assert.deepEqual([...inst.flatPass.order.subarray(0, store.count)], sorted, where);
  });
});
