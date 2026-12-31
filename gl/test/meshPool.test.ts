import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { MeshPool } from "../src/gl/meshPool.js";
import { MATERIALS_ACROSS, MATERIAL_TEXELS } from "../src/gl/shaders.js";
import type { GpuShape } from "../src/gl/types.js";
import { createScene } from "./scene.js";

interface FakeBuffer { bytes: Uint8Array }

/** A card that keeps the bytes of its buffers. */
function createBuffers() {
  const bound = new Map<string, FakeBuffer>(), kept = new Set<unknown>();
  const calls: Record<string, unknown> = {
    createBuffer: () => {
      const buffer = { bytes: new Uint8Array(0) };
      kept.add(buffer);
      return buffer;
    },
    deleteBuffer: (buffer: unknown) => { kept.delete(buffer); },
    bindBuffer: (target: string, buffer: FakeBuffer) => { bound.set(target, buffer); },
    bufferData: (target: string, size: number) => { bound.get(target)!.bytes = new Uint8Array(size); },
    bufferSubData: (target: string, at: number, data: Float32Array | Uint16Array) => {
      bound.get(target)!.bytes.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), at);
    },
    copyBufferSubData: (from: string, to: string, _: number, __: number, size: number) => { bound.get(to)!.bytes.set(bound.get(from)!.bytes.subarray(0, size)); },
  };
  const gl = new Proxy(calls, { get: (_, name) => calls[String(name)] ??= /^[A-Z]/.test(String(name)) ? name : () => null }) as unknown as WebGL2RenderingContext;
  return { gl, kept };
}

test("meshes that share buffers keep their own vertices and triangles, whatever comes and goes", () => {
  const { gl, kept } = createBuffers(), pool = new MeshPool(gl), shapes = new Map<GpuShape, { vertices: Float32Array; indices: number[] }>();
  let seed = 3, most = 0;
  const pick = (count: number) => (seed = seed * 16807 % 2147483647) % count;
  const check = () => {
    for (const [{ layout, firstVertex, vertCount, firstIndex, indexCount }, { vertices, indices }] of shapes) {
      const { vbo, ibo, stride } = layout as unknown as { vbo: FakeBuffer; ibo: FakeBuffer; stride: number };
      assert.deepEqual(new Float32Array(vbo.bytes.slice(firstVertex * stride, (firstVertex + vertCount) * stride).buffer), vertices);
      const read = new Uint16Array(ibo.bytes.slice(firstIndex * 2, (firstIndex + indexCount) * 2).buffer);
      assert.deepEqual([...read].map(index => index - firstVertex), indices);
    }
  };
  for (let i = 0; i < 400; i++) {
    const [first] = shapes.keys();
    // Far more come than one page has room for, and then all go
    if (first && (i > 250 || pick(4) === 0)) {
      const gone = [...shapes.keys()][pick(shapes.size)];
      assert.ok(pool.remove(gone));
      shapes.delete(gone);
    } else if (i <= 250) {
      const stride = pick(2) ? 20 : 24, count = 3 + pick(4000), vertices = new Float32Array(count * stride / 4).map(() => pick(1000));
      const indices = pick(3) ? Array.from({ length: 3 + pick(50) }, () => pick(count)) : undefined;
      const shape = pool.add(vertices, stride, indices && new Uint32Array(indices));
      assert.ok(shape);
      // One without indices has its vertices in order
      shapes.set(shape, { vertices, indices: indices ?? Array.from({ length: count }, (_, k) => k) });
    }
    if (i % 25 === 0) check();
    most = Math.max(most, kept.size);
  }
  assert.ok(most > 4,"it took more than one page of each kind");
  check();
  for (const shape of shapes.keys()) pool.remove(shape);
  assert.equal(kept.size, 0);

  assert.equal(pool.add(new Float32Array(5000 * 5), 20, undefined), null, "one that is large has its own");
  assert.equal(pool.remove({ layout: {} } as GpuShape), false);
});

/** What one call drew: how many indices and copies of each mesh, and what the shaders find in the list from where it starts. */
interface Call { counts: number[]; offsets: number[]; copies: number[]; slots: number[][]; looks: number[] }

/** A scene in a browser that draws many meshes with one call, which are noted, along with how many were drawn by themselves. */
async function createMany(t: TestContext, progress: { made: boolean }) {
  const calls: Call[] = [];
  let list = new Uint32Array(0), start = 0, materials = new Float32Array(0);
  const cut = (from: Int32Array, first: number, count: number) => [...from.subarray(first, first + count)];
  const multi = {
    multiDrawElementsInstancedWEBGL: (_mode: number, counts: Int32Array, from: number, _type: unknown, offsets: Int32Array, _: number, copies: Int32Array, __: number, count: number) => {
      const many = cut(copies, from, count);
      calls.push({
        counts: cut(counts, from, count), offsets: cut(offsets, from, count), copies: many,
        slots: many.map((size, i) => [...list.subarray(list[start + i * 2], list[start + i * 2] + size)].map(copy => copy & 0x7fffff)),
        looks: many.map((_, i) => list[start + i * 2 + 1]),
      });
    },
  };
  const scene = await createScene(t, { perspective: true }, progress, {
    getExtension: (name: string) => name === "WEBGL_multi_draw" ? multi : name === "KHR_parallel_shader_compile" ? { COMPLETION_STATUS_KHR: "COMPLETION" } : null,
    texSubImage2D: (...args: unknown[]) => {
      if (args[8] instanceof Uint32Array && args[6] === "RED_INTEGER") list = args[8].slice();
      // The material of one look
      if (args[8] instanceof Float32Array && args[4] === MATERIAL_TEXELS) {
        const [x, y, from] = [args[2], args[3], args[9]].map(Number);
        materials.set(args[8].subarray(from, from + MATERIAL_TEXELS * 4), (y * MATERIALS_ACROSS * MATERIAL_TEXELS + x) * 4);
      }
    },
    texImage2D: (...args: unknown[]) => { if (args[2] === "RGBA32F" && args[8] instanceof Float32Array) materials = args[8].slice(); },
    uniform1i: (at: { name: string }, value: number) => { if (at.name === "copy_draws") start = value; },
  });
  return {
    ...scene,
    /** The calls of the next frame, and how many other draws there were. */
    next: () => {
      calls.length = 0;
      scene.frame();
      return { calls: [...calls], others: scene.draws.length };
    },
    tintOf: (look: number) => [...materials.subarray(look * 12, look * 12 + 4)],
    roughnessOf: (look: number) => materials[look * 12 + 4],
  };
}

const mesh = (id: string, more: object = {}) => ({ $glRegisterMesh: id, positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], uvs: [0, 0, 1, 0, 0, 1], ...more });

test("different meshes are drawn with one call once it can be made, each as its material has it", async t => {
  const progress = { made: false }, { run, store, next, tintOf, roughnessOf } = await createMany(t, progress);
  const slots = (...ids: string[]) => ids.map(id => store.slot(id));
  await run({ $glCamera: true, x: 0, y: 0, z: 20, lookAt: [0, 0, 0] });
  await run(mesh("a", { material: { baseColorFactor: [1, 0, 0, 1], roughnessFactor: 0.25 } }));
  await run(mesh("b", { indices: [0, 1, 2, 2, 1, 0], material: { roughnessFactor: 0.75 } }));
  await run(mesh("c"));
  // From the nearest on, for meshes to be in this order
  for (const [i, name] of ["a", "b", "b", "c"].entries()) await run({ $entityAdd: `e${i}`, type: "mesh", mesh: name, translation: [i / 10, 0, 9 - i], scale: [1, 1, 1] });

  assert.deepEqual(next(), { calls: [], others: 3 });
  progress.made = true;
  await run({ $glCamera: true, x: 0.1 });
  const { calls: [call, ...more], others } = next();
  assert.deepEqual([more.length, others], [0, 0]);
  assert.deepEqual([call.counts, call.offsets, call.copies], [[3, 6, 3], [0, 6, 18], [1, 2, 1]]);
  assert.deepEqual(call.slots, [slots("e0"), slots("e1", "e2"), slots("e3")]);
  assert.deepEqual(call.looks.map(tintOf), [[1, 0, 0, 1], [1, 1, 1, 1], [1, 1, 1, 1]]);
  assert.deepEqual(call.looks.slice(0, 2).map(roughnessOf), [0.25, 0.75]);
  // The third has the surface of the scene, which may change
  const before = roughnessOf(call.looks[2]);
  await run({ $glSettings: true, shininess: 4 });
  assert.notEqual(roughnessOf(next().calls[0].looks[2]), before);

  // Of one that comes later only its own is written
  await run(mesh("d", { material: { baseColorFactor: [0, 1, 0, 1], roughnessFactor: 0.5 } }));
  await run({ $entityAdd: "late", type: "mesh", mesh: "d", translation: [0, 0, 1], scale: [1, 1, 1] });
  const { looks: [red, , , green] } = next().calls[0];
  assert.deepEqual([tintOf(red), tintOf(green), roughnessOf(green)], [[1, 0, 0, 1], [0, 1, 0, 1], 0.5]);
  await run({ $entityRemove: "late" });

  // What is drawn in another way has its own, and so has what comes after it
  await run({ $entityUpdate: "e1", doubleSided: true });
  await run({ $entityUpdate: "e2", doubleSided: true });
  assert.deepEqual(next(), { calls: [], others: 3 });
  await run({ $entityUpdate: "e1", doubleSided: null });
  await run({ $entityUpdate: "e2", doubleSided: null });
  // A mesh that goes leaves the others as they are
  await run({ $entityRemove: "e0" });
  await run({ $meshRemove: "a" });
  const [left] = next().calls;
  assert.deepEqual([left.counts, left.offsets], [[6, 3], [6, 18]]);
  assert.deepEqual(left.slots.flat().sort(), slots("e1", "e2", "e3").sort());
});

test("shadows of different meshes are drawn with one call for each part of the map", async t => {
  const { run, store, next } = await createMany(t, { made: true });
  await run({ $glCamera: true, x: 0, y: 0, z: 20, lookAt: [0, 0, 0] });
  await run({ $entityAdd: "sun", type: "light", directional: true, dirX: 0, dirY: -1, dirZ: 0, castShadow: true });
  for (const [i, name] of ["a", "b", "c"].entries()) {
    await run(mesh(name));
    await run({ $entityAdd: name, type: "mesh", mesh: name, translation: [i, 0, 0], scale: [1, 1, 1] });
  }
  next();
  // Each is made while the scene is drawn without it
  for (const name of ["a", "b", "c"]) await run({ $entityUpdate: name, translation: [1, 1, 0] });
  const { calls, others } = next(), all = ["a", "b", "c"].map(id => store.slot(id)).sort();
  assert.equal(others, 0);
  assert.ok(calls.length > 1);
  for (const { slots } of calls) assert.deepEqual(slots.flat().sort(), all);
});
