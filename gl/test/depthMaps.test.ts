import { test } from "node:test";
import assert from "node:assert/strict";
import { EntityStore, STRIDE, F_FLAGS, F_CA, F_OPACITY, F_TX, F_U, FLAG_VISIBLE } from "@jexs/physics";
import { BoneTable } from "../src/gl/boneTable.js";
import { Casters } from "../src/gl/depthMaps.js";
import { inSight, placeModels, viewPlanes } from "../src/gl/entity3d.js";
import { collectLights, createLights } from "../src/gl/lightCells.js";
import { renderLightShadows } from "../src/gl/lightShadows.js";
import { computeShadowCascades, renderShadowPass } from "../src/gl/shadows.js";
import { DepthPrograms } from "../src/gl/depthPass.js";
import { COPY_ATTRIBS, DEPTH_FRAG_SRC, DEPTH_VERT_SRC, VERTEX_ATTRIBS } from "../src/gl/shaders.js";
import type { GlInstance, TextureInfo } from "../src/gl/types.js";

type Vec = [number, number, number];

/** The same numbers every time (mulberry32). */
let seed = 11;
function random(from: number, to: number): number {
  seed = (seed + 0x6D2B79F5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return from + ((t ^ (t >>> 14)) >>> 0) / 4294967296 * (to - from);
}

const names = new Map<unknown, number>();
/** A number for each thing, to tell it from others. */
function nameThing(thing: unknown): number {
  if (!names.has(thing)) names.set(thing, names.size);
  return names.get(thing)!;
}

const shapes = new WeakMap<Float32Array, string>();
/** What tells the vertices of a shape from those of others, once for each buffer. */
function nameShape(vertices: Float32Array): string {
  let name = shapes.get(vertices);
  if (!name) shapes.set(vertices, name = `${vertices.length} ${vertices.reduce((sum, v, i) => sum + v * Math.sin(i), 0)}`);
  return name;
}

/** A card that keeps what was drawn into each part of its framebuffers since that was last cleared. */
function createCard() {
  const parts = new Map<string, { frame: unknown; x: number; y: number; size: number; drawn: { sphere: Float32Array; how: string }[] }>();
  const count = { draws: 0, clears: 0 };
  let frame: unknown = null, buffer: { data: Float32Array } | null = null, texture: unknown = null;
  let layout: { vertices: typeof buffer; matrices: typeof buffer; first: number } = { vertices: null, matrices: null, first: 0 }, view = new Float32Array(16), cutBy = "";
  let port = [0, 0, 0, 0], box = [0, 0, 0, 0], boxed = false, unseen = 0;

  const calls: Record<string, unknown> = {
    POINTS: 0, LINES: 1, LINE_STRIP: 3, TRIANGLES: 4, TRIANGLE_FAN: 6, FRONT: 1, BACK: 2,
    getExtension: () => null,
    createVertexArray: () => ({ vertices: null, matrices: null, first: 0 }), bindVertexArray: (next: typeof layout | null) => { if (next) layout = next; },
    getUniformLocation: (_: unknown, name: string) => name,
    createBuffer: () => ({ data: new Float32Array(0) }), createFramebuffer: () => ({}), createTexture: () => ({}),
    bindFramebuffer: (_: number, next: unknown) => { frame = next; },
    bindBuffer: (_: number, next: typeof buffer) => { buffer = next; },
    bindTexture: (_: number, next: unknown) => { texture = next; },
    bufferData: (_: number, data: Float32Array) => { buffer!.data = data.slice(); },
    enable: (what: unknown) => { if (what === "SCISSOR_TEST") boxed = true; },
    disable: (what: unknown) => {
      if (what === "SCISSOR_TEST") boxed = false;
      if (what === "CULL_FACE") unseen = 0;
    },
    cullFace: (which: number) => { unseen = which; },
    getExtension: () => null, createProgram: () => ({}), getProgramParameter: () => true,
    viewport: (...next: number[]) => { port = next; }, scissor: (...next: number[]) => { box = next; },
    clear: () => {
      count.clears++;
      const [x, y, w] = box;
      for (const [key, part] of parts) {
        const apart = boxed && (part.x + part.size <= x || part.x >= x + w || part.y + part.size <= y || part.y >= y + w);
        if (part.frame === frame && !apart) parts.delete(key);
      }
    },
    uniformMatrix4fv: (_: string, __: boolean, next: Float32Array) => { view = next.slice(); },
    uniform4f: (_: string, ...rect: number[]) => { cutBy = `${nameThing(texture)} ${rect}`; },
    uniform1f: (_: string, cutoff: number) => { cutBy += ` ${cutoff}`; },
    useProgram: () => { cutBy = ""; },
    vertexAttribPointer: (at: number, _: number, __: number, ___: boolean, ____: number, offset: number) => {
      if (at === VERTEX_ATTRIBS.indexOf("a_position")) layout.vertices = buffer;
      if (at === COPY_ATTRIBS.u_model) Object.assign(layout, { matrices: buffer, first: offset / 4 });
    },
    drawElementsInstanced: (mode: number, vertices: number, _: number, __: number, copies: number) => {
      count.draws++;
      const [x, y, size] = port, key = `${nameThing(frame)} ${x} ${y} ${size}`;
      let part = parts.get(key);
      if (!part) parts.set(key, part = { frame, x, y, size, drawn: [] });
      for (let i = 0; i < copies; i++) {
        const m = layout.matrices!.data.subarray(layout.first + i * 16, layout.first + i * 16 + 16);
        const middle = [0, 1, 2].map(k => (m[k] + m[k + 4] + m[k + 8]) / 2 + m[k + 12]);
        part.drawn.push({
          sphere: new Float32Array([...middle, Math.hypot(...m.subarray(0, 12)) / 2]),
          how: `${mode} ${vertices} of ${nameShape(layout.vertices!.data)} ${m} seen by ${view} but for ${unseen} ${cutBy}`,
        });
      }
    },
  };
  const gl = new Proxy(calls, { get: (_, name) => calls[String(name)] ??= /^[A-Z]/.test(String(name)) ? name : () => 0 }) as unknown as WebGL2RenderingContext;
  /** What a part has within planes. What is out of them may be drawn or not. */
  const read = (of: unknown, x: number, y: number, planes: Float32Array) => {
    const part = [...parts.values()].find(p => p.frame === of && p.x === x && p.y === y);
    return part?.drawn.filter(({ sphere }) => inSight(sphere, 0, planes)).map(({ how }) => how).sort() ?? [];
  };
  return { gl, count, read };
}

const POSTER: TextureInfo = { tex: {}, w: 1, h: 1, cutoff: 0.5 }, LEAVES: TextureInfo = { tex: {}, w: 1, h: 1, cutoff: 0.5 };

function createInstance(store: EntityStore, camera: object) {
  const card = createCard();
  const inst = {
    gl: card.gl, store, vpWidth: 1600, vpHeight: 900, camera, drawnTo: null, lightsDirty: true, lightSlots: [], lights: createLights(),
    models: new Float32Array(0), spheres: new Float32Array(0), distances: new Float32Array(0), placed: new Float64Array(0), placedBounds: [],
    textures: new Map([["leaves", LEAVES], ["poster", POSTER]]), shapeBuffers: new Map(), instanceBuf: card.gl.createBuffer(), instanceData: new Float32Array(0),
    prog3dBuf: card.gl.createBuffer(), shadow: null, shadowCascadeSplits: new Float32Array(3), shadowLightVP: new Float32Array(48),
    shadowFbo: null, shadowTex: null, shadowSize: 0, shadowDrawn: [], casters: new Casters(), bones: new BoneTable({} as WebGL2RenderingContext), shadowPass: null,
    depthPrograms: new DepthPrograms(card.gl, DEPTH_VERT_SRC, DEPTH_FRAG_SRC, ["u_viewProjection"]),
  } as unknown as GlInstance;
  /** Draw a frame's shadow maps, and give how many draws and clears that took. */
  const draw = () => {
    Object.assign(card.count, { draws: 0, clears: 0 });
    store.computeRenderPositions();
    placeModels(inst);
    collectLights(inst);
    inst.casters.known = undefined;
    renderShadowPass(inst);
    renderLightShadows(inst);
    return { ...card.count };
  };
  /** What is in the part of a map for each light, by what the light shows. */
  const read = () => {
    const found = new Map<string, string[]>(), { used, views, across, fbo, size } = inst.lights.shadows;
    for (const tile of used) {
      const view = views.subarray(tile * 16, tile * 16 + 16);
      found.set(view.join(), card.read(fbo, tile % across * size / across, Math.floor(tile / across) * size / across, viewPlanes(view)));
    }
    computeShadowCascades(inst).forEach((planes, c) => {
      found.set(inst.shadowLightVP.subarray(c * 16, c * 16 + 16).join(), card.read(inst.shadowFbo, c * inst.shadowSize, 0, planes));
    });
    return found;
  };
  return { inst, draw, read };
}

function createScene() {
  const store = new EntityStore(), camera = { x: 0, y: 6, z: 20, shakeX: 0, shakeY: 0, ortho: false, fov: 60, near: 0.1, far: 500, lookAt: [0, 0, 0], up: [0, 1, 0] };
  const add = (id: string, translation: Vec, more: object = {}, type: "quad" | "sphere" | "circle" = "quad") => {
    store.add(id, type, "", [], undefined, { translation, scale: [1, 1, 1] }, true);
    return Object.assign(store.meta[store.slot(id)]!, more);
  };
  const addLight = (id: string, translation: Vec, more: object = {}) => {
    store.add(id, "light", "", [], undefined, { translation, scale: [0, 0, 0] }, true);
    Object.assign(store.meta[store.slot(id)]!, { radius: 12, coneAngle: 25, dirX: 0, dirY: -1, dirZ: 0, castShadow: true, ...more });
  };
  return { store, camera, add, addLight, scene: createInstance(store, camera) };
}

test("a shadow map is drawn again only when it would change, and only the part that would", () => {
  const { store, camera, add, addLight, scene } = createScene();
  for (const x of [-10, 0, 10]) addLight(`lamp${x}`, [x, 8, 0]);
  const boxes = [-10, 0, 10].map(x => add(`box${x}`, [x - 0.5, 0, -0.5]));
  // What is in them is looked at once there is something to keep
  assert.deepEqual([scene.draw().draws, scene.draw().draws, scene.draw().draws], [3, 3, 0]);

  const once = { draws: 1, clears: 1 }, none = { draws: 0, clears: 0 };
  const expect = (change: () => void, then: object, what: string) => {
    change();
    assert.deepEqual(scene.draw(), then, what);
    assert.deepEqual(scene.draw(), none, `nothing after ${what}`);
  };
  expect(() => { store.data[store.slot("box10") * STRIDE + F_TX] += 0.1; }, once, "one that moves");
  expect(() => { store.data[store.slot("box10") * STRIDE + F_FLAGS] ^= FLAG_VISIBLE; }, { draws: 0, clears: 1 }, "one that is hidden");
  expect(() => { store.data[store.slot("box10") * STRIDE + F_FLAGS] ^= FLAG_VISIBLE; }, once, "one that is shown");
  expect(() => { add("ball", [0, 2, 0], {}, "sphere"); }, { draws: 2, clears: 1 }, "one that is added");
  expect(() => { store.remove("ball"); }, once, "one that is removed");
  expect(() => { boxes[0].borderRadius = 0.2; }, once, "another shape");
  expect(() => { boxes[0].doubleSided = true; }, once, "one that is seen from both sides");
  expect(() => { boxes[0].castShadow = false; }, { draws: 0, clears: 1 }, "one that casts none anymore");
  expect(() => { Object.assign(boxes[1], { textureName: "leaves", alphaCutoff: 0.5 }); }, once, "one that is cut out");
  expect(() => { boxes[1].alphaCutoff = 0.6; }, once, "one that is cut out elsewhere");
  expect(() => { boxes[1].textureName = "poster"; }, once, "another picture");
  expect(() => { store.data[store.slot("box0") * STRIDE + F_U] = 0.5; }, once, "another part of the picture");
  expect(() => { store.data[store.slot("box10") * STRIDE + F_TX + 1] = -50; }, { draws: 0, clears: 1 }, "one that goes out of the light");
  expect(() => { store.data[store.slot("box10") * STRIDE + F_TX + 1] = -60; }, none, "one that moves where no light is");
  expect(() => { Object.assign(camera, { x: 3, z: 25 }); }, none, "the camera");
  expect(() => { store.data[store.slot("lamp0") * STRIDE + F_TX] += 0.1; }, once, "a light that moves");
});

test("what is see-through casts a shadow only when it is told to, in the shape of its picture", () => {
  const { store, add, addLight, scene } = createScene();
  scene.inst.textures.set("glass", { tex: {}, w: 1, h: 1, clear: true });
  addLight("lamp", [0, 8, 0]);
  const box = add("box", [-0.5, 0, -0.5]), at = store.slot("box") * STRIDE;
  const cast = () => {
    scene.draw();
    return [...scene.read().values()].flat();
  };
  const [solid] = cast();
  assert.ok(solid);
  const set = (field: number, value: number) => { store.data[at + field] = value; };
  const looks: [string, () => void, () => void][] = [
    ["its opacity", () => set(F_OPACITY, 0.5), () => set(F_OPACITY, 1)],
    ["its color", () => set(F_CA, 0.5), () => set(F_CA, 1)],
    ["its blend", () => { box.blend = "additive"; }, () => { box.blend = "normal"; }],
  ];
  for (const [what, change, undo] of looks) {
    change();
    assert.deepEqual(cast(), [], what);
    box.castShadow = true;
    assert.deepEqual(cast(), [solid], what);
    box.castShadow = undefined;
    undo();
    assert.deepEqual(cast(), [solid], `${what} undone`);
  }
  box.textureName = "glass";
  assert.deepEqual(cast(), []);
  box.castShadow = true;
  assert.match(cast()[0], / 0\.5$/);
  // One that is made solid isn't see-through
  Object.assign(box, { castShadow: undefined, alphaCutoff: 0 });
  assert.deepEqual(cast(), [solid]);
});

test("what is cut out by a picture that changes in place is drawn every time", () => {
  const { add, addLight, scene } = createScene();
  scene.inst.textures.set("gate", { tex: {}, w: 1, h: 1, cutoff: 0.5, live: true });
  addLight("lamp", [0, 8, 0]);
  add("screen", [-0.5, 0, -0.5], { textureName: "gate", alphaCutoff: 0.5 });
  for (let i = 0; i < 4; i++) assert.equal(scene.draw().draws, 1);
});

test("the sun's shadows are drawn while the camera moves, and all cleared at once", () => {
  const { store, camera, add, addLight, scene } = createScene();
  addLight("sun", [0, 0, 0], { directional: true, dirX: -0.4, dirZ: -0.3 });
  add("box", [0, 0, 0]);
  for (let i = 0; i < 3; i++) {
    camera.x += 1;
    const { draws, clears } = scene.draw();
    assert.ok(draws > 0);
    assert.equal(clears, 1);
  }
  // Once more when it stops, as what is in them wasn't looked at until then
  assert.ok(scene.draw().draws > 0);
  assert.deepEqual(scene.draw(), { draws: 0, clears: 0 });
  // At another size there is nothing in them yet
  Object.assign(store.meta[store.slot("sun")]!, { shadow: { resolution: 512 } });
  assert.ok(scene.draw().draws > 0);
});

test("a change that is undone, or comes while a light is out, is not missed", () => {
  const { store, camera, add, addLight, scene } = createScene();
  const move = (id: string, by: number) => { store.data[store.slot(id) * STRIDE + F_TX] += by; };
  const check = (what: string) => {
    scene.draw();
    const anew = createInstance(store, camera);
    anew.draw();
    assert.deepEqual(scene.read(), anew.read(), what);
  };
  addLight("lamp", [0, 8, 0]);
  for (const x of [-1, 0, 1]) add(`box${x}`, [x, 0, -0.5]);
  for (let i = 0; i < 6; i++) check("still");

  move("lamp", 1);
  move("box1", 0.5);
  check("the only light moves, and so does a shape");
  move("box1", -0.5);
  check("the shape is back");
  for (let i = 0; i < 6; i++) check("still again");

  move("box-1", 0.5);
  move("box1", 0.5);
  check("two move at once");
  move("box1", -0.5);
  check("the last of them is back");

  store.meta[store.slot("box0")]!.vertices = [0, 0, 1, 0, 1, 1, 0, 1];
  for (let i = 0; i < 6; i++) check("vertices of its own");
  store.meta[store.slot("box0")]!.type = "circle";
  check("the same vertices joined in another way");

  addLight("other", [10, 8, 0]);
  add("box10", [10, 0, -0.5]);
  scene.inst.lightsDirty = true;
  for (let i = 0; i < 3; i++) check("two lights");
  const flags = store.slot("other") * STRIDE + F_FLAGS;
  store.data[flags] ^= FLAG_VISIBLE;
  move("box1", 0.5);
  check("one is out, and all that the other shows is drawn");
  store.data[flags] ^= FLAG_VISIBLE;
  check("it is on again");
});

test("whatever changes, each light's shadows are what a renderer that draws them all has", () => {
  const { store, camera, add, addLight, scene } = createScene();
  const lamps = Array.from({ length: 7 }, (_, i) => `lamp${i}`), pick = <T>(list: T[]): T => list[Math.floor(random(0, list.length))];
  for (const id of lamps) addLight(id, [random(-10, 10), 8, random(-10, 10)]);
  addLight("sun", [0, 0, 0], { directional: true, dirX: -0.4, dirZ: -0.3 });
  let added = 0;
  const place = (): Vec => [random(-12, 12), random(0, 5), random(-12, 12)];
  const grow = () => { add(`e${added++}`, place(), {}, pick(["quad", "sphere", "circle"])); };
  for (let i = 0; i < 25; i++) grow();

  const things = () => store.meta.flatMap((meta, slot) => meta && meta.type !== "light" && slot < store.count ? slot : []);
  const change: (() => void)[] = [
    () => { store.data.set(place(), pick(things()) * STRIDE + F_TX); },
    () => { store.data[pick(things()) * STRIDE + F_FLAGS] ^= FLAG_VISIBLE; },
    grow,
    () => { store.remove(store.meta[pick(things())]!.id); scene.inst.lightsDirty = true; },
    () => { const meta = store.meta[pick(things())]!; meta.borderRadius = meta.borderRadius ? 0 : 0.2; },
    () => { store.meta[pick(things())]!.vertices = pick([undefined, [0, 0, 1, 0, random(0, 1), 1]]); },
    () => { store.meta[pick(things())]!.castShadow = pick([undefined, false, "only"]); },
    () => { store.meta[pick(things())]!.doubleSided = pick([undefined, false, true]); },
    () => { Object.assign(store.meta[pick(things())]!, { textureName: pick([undefined, "leaves", "poster"]), alphaCutoff: pick([undefined, 0.3, 0.5]) }); },
    () => { store.data[pick(things()) * STRIDE + F_U] = random(0, 0.5); },
    () => { store.data[store.slot(pick(lamps)) * STRIDE + F_TX] = random(-10, 10); },
    () => { store.data[store.slot(pick(lamps)) * STRIDE + F_FLAGS] ^= FLAG_VISIBLE; },
    () => { Object.assign(camera, { x: random(-15, 15), z: random(5, 30) }); },
    () => { store.meta[store.slot("sun")]!.castShadow = !store.meta[store.slot("sun")]!.castShadow; },
    () => { Object.assign(store.meta[store.slot("sun")]!, { shadow: { resolution: pick([512, 1024]), softness: pick([1, 40]) } }); },
    () => {},
  ];
  let drawn = 0, all = 0;
  const across = new Set<number>();
  for (let i = 0; i < 400; i++) {
    pick(change)();
    drawn += scene.draw().draws;
    const anew = createInstance(store, camera);
    all += anew.draw().draws;
    across.add(anew.inst.lights.shadows.across);
    assert.deepEqual(scene.read(), anew.read(), `after change ${i}`);
  }
  assert.ok(across.has(2) && across.has(4), "tiles of both sizes");
  assert.ok(drawn < all * 0.7, `${drawn} draws of ${all}`);
});
