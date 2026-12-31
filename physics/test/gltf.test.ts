import { test } from "node:test";
import assert from "node:assert/strict";
import { MeshoptEncoder } from "meshoptimizer/encoder";
import { coreNodes, createResolver } from "@jexs/core";
import { F_QW, F_QX, F_QY, F_QZ, F_SX, F_SY, F_SZ, F_TX, F_TY, F_TZ, STRIDE } from "../src/EntityStore.js";
import { EntityNode } from "../src/nodes/EntityNode.js";
import { MeshNode } from "../src/nodes/MeshNode.js";
import type { Scene } from "../src/Mesh.js";

/** The material of a triangle whose glTF has these materials, textures and samplers. */
async function readMaterial(gltf: Record<string, unknown>) {
  const scene = await new MeshNode().parseGLTF({
    json: {
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 1, 0] }],
      bufferViews: [{ buffer: 0, byteLength: 36 }],
      buffers: [{ byteLength: 36 }],
      images: [{ uri: "https://example.com/a.png" }],
      ...gltf,
    },
    buffers: [new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer],
  }, { name: "m" }) as Scene;
  return Object.values(scene.meshes)[0].material;
}

const textured = { materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }] };

test("a glTF texture without a sampler repeats and is smooth", async () => {
  const material = await readMaterial({ ...textured, textures: [{ source: 0 }] });
  assert.equal(material?.baseColorUri, "https://example.com/a.png");
  assert.equal(material?.wrap, undefined);
  assert.equal(material?.linear, undefined);
});

test("a glTF texture goes on past its edges as its sampler says", async () => {
  const material = await readMaterial({ ...textured, textures: [{ source: 0, sampler: 1 }], samplers: [{}, { wrapS: 33071, wrapT: 33648 }] });
  assert.deepEqual(material?.wrap, ["clamp", "mirror"]);
});

test("a glTF texture keeps its hard pixels when its sampler says so", async () => {
  const material = await readMaterial({ ...textured, textures: [{ source: 0, sampler: 0 }], samplers: [{ magFilter: 9728 }] });
  assert.equal(material?.linear, false);
  assert.equal(material?.wrap, undefined);
});

const OLDER = "KHR_materials_pbrSpecularGlossiness";
const images = { textures: [{ source: 0 }] };

test("a glTF material of the older kind gives its texture and color", async () => {
  const diffuse = { diffuseTexture: { index: 0 }, diffuseFactor: [0.5, 0.25, 1, 1] };
  for (const pbrMetallicRoughness of [undefined, {}, { baseColorFactor: [1, 1, 1, 1] }]) {
    const material = await readMaterial({ ...images, materials: [{ pbrMetallicRoughness, extensions: { [OLDER]: diffuse } }] });
    assert.equal(material?.baseColorUri, "https://example.com/a.png");
    assert.deepEqual(material?.baseColorFactor, [0.5, 0.25, 1, 1]);
  }
});

test("a glTF material of both kinds gives the standard one", async () => {
  const material = await readMaterial({ ...images, materials: [{
    pbrMetallicRoughness: { baseColorTexture: { index: 0 }, baseColorFactor: [1, 0, 0, 1] },
    extensions: { [OLDER]: { diffuseFactor: [0, 1, 0, 1] } },
  }] });
  assert.equal(material?.baseColorUri, "https://example.com/a.png");
  assert.deepEqual(material?.baseColorFactor, [1, 0, 0, 1]);
});

test("a glTF material is see-through only when it says it blends", async () => {
  const pbrMetallicRoughness = { baseColorFactor: [1, 1, 1, 0.5] };
  assert.equal((await readMaterial({ materials: [{ pbrMetallicRoughness }] }))?.baseColorFactor?.[3], 1);
  assert.equal((await readMaterial({ materials: [{ pbrMetallicRoughness, alphaMode: "BLEND" }] }))?.baseColorFactor?.[3], 0.5);
});

test("a glTF material is solid, cut out or see-through as its alpha mode says", async () => {
  const cutoff = async (material: object) => (await readMaterial({ materials: [material] }))?.alphaCutoff;
  assert.equal(await cutoff({}), 0);
  assert.equal(await cutoff({ alphaMode: "BLEND" }), undefined);
  assert.equal(await cutoff({ alphaMode: "MASK" }), 0.5);
  assert.equal(await cutoff({ alphaMode: "MASK", alphaCutoff: 0.2 }), 0.2);
  // Its color's alpha multiplies that of its texture, so half of one cuts off at twice as much of the other
  const pbrMetallicRoughness = { baseColorFactor: [1, 0, 0, 0.5] };
  const material = await readMaterial({ materials: [{ alphaMode: "MASK", alphaCutoff: 0.2, pbrMetallicRoughness }] });
  assert.equal(material?.alphaCutoff, 0.4);
  assert.deepEqual(material?.baseColorFactor, [1, 0, 0, 1]);
});

test("a glTF material is double-sided when it says so", async () => {
  assert.equal((await readMaterial({ materials: [{ doubleSided: true }] }))?.doubleSided, true);
  assert.equal((await readMaterial({ materials: [{}] }))?.doubleSided, undefined);
});

test("an image inside the file is given as itself, once for all that use it", async () => {
  const image = new Uint8Array([1, 2, 3, 4]);
  const bytes = new Uint8Array(40);
  bytes.set(image, 36);
  const inside = { baseColorTexture: { index: 0 }, metallicRoughnessTexture: { index: 0 } };
  const scene = await new MeshNode().parseGLTF({
    json: {
      meshes: [{ primitives: [0, 1].map(material => ({ attributes: { POSITION: 0 }, material })) }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 1, 0] }],
      bufferViews: [{ buffer: 0, byteLength: 36 }, { buffer: 0, byteOffset: 36, byteLength: 4 }],
      buffers: [{ byteLength: 40 }],
      images: [{ bufferView: 1, mimeType: "image/jpeg" }],
      textures: [{ source: 0 }],
      materials: [{ pbrMetallicRoughness: inside }, { pbrMetallicRoughness: inside }],
    },
    buffers: [bytes.buffer],
  }, { name: "m" }) as Scene;
  const [a, b] = Object.values(scene.meshes).map(mesh => mesh.material);
  const picture = a?.baseColorUri;
  assert.ok(picture instanceof Blob);
  assert.equal(picture.type, "image/jpeg");
  assert.deepEqual(new Uint8Array(await picture.arrayBuffer()), image);
  assert.equal(a?.metallicRoughnessUri, picture);
  assert.equal(b?.baseColorUri, picture);
});

test("a glTF normal map comes with its strength, and says how to read it when it is the only texture", async () => {
  const material = await readMaterial({
    materials: [{ normalTexture: { index: 0, scale: 0.3 } }], textures: [{ source: 0, sampler: 0 }], samplers: [{ wrapS: 33071 }],
  });
  assert.equal(material?.normalUri, "https://example.com/a.png");
  assert.equal(material?.normalScale, 0.3);
  assert.deepEqual(material?.wrap, ["clamp", "repeat"]);
});

test("a glTF material glows as its factor and strength say", async () => {
  const strong = { KHR_materials_emissive_strength: { emissiveStrength: 4 } };
  const material = await readMaterial({ ...images, materials: [{ emissiveTexture: { index: 0 }, emissiveFactor: [1, 0.5, 0], extensions: strong }] });
  assert.equal(material?.emissiveUri, "https://example.com/a.png");
  assert.deepEqual(material?.emissiveFactor, [4, 2, 0]);
  assert.deepEqual((await readMaterial({ materials: [{ emissiveFactor: [0, 0, 1] }] }))?.emissiveFactor, [0, 0, 1]);
});

test("a glTF material is as rough and metallic as it says, and wholly so when it doesn't", async () => {
  const pbrMetallicRoughness = { roughnessFactor: 0.4, metallicFactor: 0, metallicRoughnessTexture: { index: 0 } };
  const material = await readMaterial({ ...images, materials: [{ pbrMetallicRoughness }] });
  assert.equal(material?.metallicRoughnessUri, "https://example.com/a.png");
  assert.deepEqual([material?.roughnessFactor, material?.metallicFactor], [0.4, 0]);
  const plain = await readMaterial({ materials: [{}] });
  assert.deepEqual([plain?.roughnessFactor, plain?.metallicFactor], [1, 1]);
});

test("a glTF material of the older kind is as rough as it isn't glossy, and no metal", async () => {
  const pbrMetallicRoughness = { metallicRoughnessTexture: { index: 0 } };
  const older = (extension: object) => readMaterial({ ...images, materials: [{ pbrMetallicRoughness, extensions: { [OLDER]: extension } }] });
  const material = await older({ glossinessFactor: 0.75 });
  assert.deepEqual([material?.roughnessFactor, material?.metallicFactor, material?.metallicRoughnessUri], [0.25, undefined, undefined]);
  // A texture of its glossiness isn't read, so how rough it is isn't known
  assert.equal((await older({ glossinessFactor: 1, specularGlossinessTexture: { index: 0 } }))?.roughnessFactor, undefined);
});

test("a glTF material without a factor doesn't glow, though it has a texture for it", async () => {
  assert.deepEqual((await readMaterial({ ...images, materials: [{ emissiveTexture: { index: 0 } }] }))?.emissiveFactor, [0, 0, 0]);
  assert.equal((await readMaterial({ materials: [{}] }))?.emissiveFactor, undefined);
});

test("the buffer that stands in for compressed data needn't be there, and any other does", async () => {
  const fallback = { byteLength: 36, extensions: { EXT_meshopt_compression: { fallback: true } } };
  const material = await readMaterial({ ...textured, textures: [{ source: 0 }], buffers: [{ byteLength: 36 }, fallback] });
  assert.equal(material?.baseColorUri, "https://example.com/a.png");
  await assert.rejects(readMaterial({ buffers: [{ byteLength: 36 }, { byteLength: 36 }] }), /missing buffer \[1\]/);
});

test("a file compressed with meshopt is read with nothing set up for it", async () => {
  await MeshoptEncoder.ready;
  const corners = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const packed = MeshoptEncoder.encodeGltfBuffer(new Uint8Array(corners.buffer), 3, 12, "ATTRIBUTES");
  const scene = await new MeshNode().parseGLTF({
    json: {
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 1, 0] }],
      bufferViews: [{ buffer: 1, byteLength: 36, extensions: { EXT_meshopt_compression: { buffer: 0, byteLength: packed.length, byteStride: 12, count: 3, mode: "ATTRIBUTES" } } }],
      buffers: [{ byteLength: packed.length }, { byteLength: 36, extensions: { EXT_meshopt_compression: { fallback: true } } }],
    },
    buffers: [packed],
  }, { name: "m" }) as Scene;
  assert.deepEqual([...Object.values(scene.meshes)[0].positions], [...corners]);
});

/** A glTF file's `accessors`, `bufferViews` and buffer, made of these lists. Give `accessor` more to say about each. */
function pack(lists: { data: Float32Array | Uint16Array | Uint8Array | Int16Array; type: string; accessor?: object }[]) {
  const sizes: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
  const bytes = new Uint8Array(lists.reduce((sum, { data }) => sum + Math.ceil(data.byteLength / 4) * 4, 0));
  let byteOffset = 0;
  const bufferViews = lists.map(({ data }) => {
    const view = { buffer: 0, byteOffset, byteLength: data.byteLength };
    bytes.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), byteOffset);
    byteOffset += Math.ceil(data.byteLength / 4) * 4;
    return view;
  });
  const accessors = lists.map(({ data, type, accessor }, bufferView) => ({
    bufferView, type, count: data.length / sizes[type], ...accessor,
    componentType: data instanceof Float32Array ? 5126 : data instanceof Uint16Array ? 5123 : data instanceof Int16Array ? 5122 : 5121,
  }));
  return { json: { accessors, bufferViews, buffers: [{ byteLength: bytes.length }] }, buffers: [bytes] };
}

const parse = async (lists: Parameters<typeof pack>[0], rest: object) => {
  const { json, buffers } = pack(lists);
  return await new MeshNode().parseGLTF({ json: { ...json, ...rest }, buffers }, { name: "m" }) as Scene;
};

const triangle = { data: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), type: "VEC3" };
const lowered = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -1, 0, 1];
const same = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

/** A person whose body follows two bones, and whose hat follows the second. */
const person = {
  lists: [
    triangle,
    { data: new Uint8Array([0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]), type: "VEC4" },
    { data: new Uint8Array([255, 0, 0, 0, 51, 204, 0, 0, 0, 0, 0, 0]), type: "VEC4", accessor: { normalized: true } },
    // The bones of the skin are listed with the child first
    { data: new Float32Array([...lowered, ...same]), type: "MAT4" },
    { data: new Float32Array(12).map((_, i) => i % 4 ? 0 : 1), type: "VEC4" },
    { data: new Uint8Array(12), type: "VEC4" },
  ],
  rest: {
    nodes: [
      { name: "rig", scale: [0.01, 0.01, 0.01], children: [3, 1, 4] },
      { name: "body", mesh: 0, skin: 0, translation: [9, 9, 9] },
      { name: "head", translation: [0, 1, 0] },
      { name: "body", children: [2] },
      { mesh: 1, skin: 1 },
    ],
    scenes: [{ nodes: [0] }],
    skins: [{ joints: [2, 3], inverseBindMatrices: 3 }, { joints: [2] }],
    meshes: [
      { primitives: [{ attributes: { POSITION: 0, JOINTS_0: 1, WEIGHTS_0: 2 } }] },
      { primitives: [{ attributes: { POSITION: 0, JOINTS_0: 5, WEIGHTS_0: 4 } }] },
    ],
  },
};

test("a glTF skin gives its bones parents first, with what is above them, and named before other nodes", async () => {
  const { meshes } = await parse(person.lists, person.rest);
  const [body] = Object.values(meshes);
  assert.deepEqual(body.skin?.bones.map(({ name, parent }) => [name, parent]), [["rig", null], ["body", "rig"], ["head", "body"]]);
  assert.deepEqual(body.skin?.bones[0].scale, [0.01, 0.01, 0.01]);
  assert.deepEqual(body.skin?.bones[2].translation, [0, 1, 0]);
  assert.deepEqual([...body.skin!.inverseBind], [...same, ...same, ...lowered]);
});

test("each vertex of a glTF skin follows its bones by weights that add up to 1", async () => {
  const { meshes } = await parse(person.lists, person.rest);
  const { indices, weights } = Object.values(meshes)[0].skin!;
  assert.deepEqual([...indices], [2, 0, 0, 0, 2, 1, 0, 0, 2, 0, 0, 0]);
  assert.deepEqual([...weights].map(w => Math.round(w * 1000) / 1000), [1, 0, 0, 0, 0.2, 0.8, 0, 0, 1, 0, 0, 0]);
});

test("glTF skins that share bones share a skeleton", async () => {
  const [body, hat] = Object.values((await parse(person.lists, person.rest)).meshes);
  assert.equal(hat.skin?.bones, body.skin?.bones);
  assert.equal(hat.skin?.indices[0], 2);
  // Without matrices the mesh was made around its bones
  assert.deepEqual([...hat.skin!.inverseBind], [...same, ...same, ...same]);
});

test("two people in a glTF file have a skeleton each", async () => {
  const { meshes } = await parse(person.lists, {
    ...person.rest,
    nodes: [{ children: [1, 2, 3, 4] }, { mesh: 0, skin: 0 }, { mesh: 1, skin: 1 }, { name: "hips" }, { name: "hips" }],
    skins: [{ joints: [3] }, { joints: [4] }],
  });
  assert.deepEqual(Object.values(meshes).map(m => m.skin?.bones.map(b => b.name)), [["node_0", "hips"], ["node_0", "hips_1"]]);
});

test("the nodes of a glTF file with a skeleton are added as they are, bones and all", async t => {
  const { meshes, nodes } = await parse(person.lists, {
    ...person.rest,
    nodes: [...person.rest.nodes.slice(0, 2), { name: "head", translation: [0, 1, 0], children: [5] }, ...person.rest.nodes.slice(3), { name: "horn", translation: [0, 0.5, 0] }],
  });
  assert.deepEqual(nodes.map(({ id, parent, skeleton }) => [id, parent, skeleton]), [
    ["m", null, undefined], ["m/rig", "m", undefined], ["m/body", "m/rig", undefined], ["m/head", "m/body", undefined], ["m/horn", "m/head", undefined],
    ["m/body_1", "m", "m"], ["m/node_4", "m", "m"],
  ]);

  const resolve = createResolver([...coreNodes(), new EntityNode(), new MeshNode()]), context = { scene: { nodes, meshes } };
  t.after(() => resolve.destroy());
  const read = (item: string, names: string[]) => Object.fromEntries(names.map(name => [name, { $var: `${item}.${name}` }]));
  await resolve([
    { $entityInit: true },
    { $foreach: { $values: { $var: "scene.meshes" } }, item: "m", do: { $meshRegister: { $var: "m.id" }, ...read("m", ["positions", "skin"]) } },
    { $foreach: { $var: "scene.nodes" }, item: "n", do: { $entityAdd: { $var: "n.id" }, ...read("n", ["type", "mesh", "parent", "skeleton", "translation", "rotation", "scale"]) } },
  ], context);
  const store = EntityNode.getStore(context, undefined);
  /** Where an entity is in the world, how it is turned and how large. */
  const where = (id: string) => [F_TX, F_TY, F_TZ, F_SX, F_SY, F_SZ, F_QX, F_QY, F_QZ, F_QW].map(f => store.rows[store.slot(id) * STRIDE + f]);
  assert.deepEqual(where("m/horn").slice(0, 4).map(n => Math.round(n * 1e6) / 1e6), [0, 0.015, 0, 0.01]);
  assert.equal(store.count, 7);

  // The same from the file at once
  await resolve([{ $meshRegister: "person", scene: { $var: "scene" } }, { $entityAdd: "anna", mesh: "person" }], context);
  assert.equal(store.count, 14);
  for (const { id } of nodes) assert.deepEqual(where(id.replace("m", "anna")), where(id));
  const body = store.meta[store.slot("anna/body_1")];
  assert.deepEqual([body?.meshId, body?.skeleton], [Object.keys(meshes)[0].replace("m/", "person/"), "anna"]);
});

test("a glTF vertex that follows more than four bones keeps the four it follows the most", async () => {
  const at = (data: Uint8Array | Float32Array) => ({ data, type: "VEC4" });
  const { meshes } = await parse([
    triangle,
    at(new Uint8Array([0, 1, 2, 3, 0, 0, 0, 0, 0, 0, 0, 0])), at(new Float32Array([0.1, 0.2, 0.05, 0.15, 1, 0, 0, 0, 1, 0, 0, 0])),
    at(new Uint8Array([4, 5, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])), at(new Float32Array([0.3, 0.2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])),
  ], {
    nodes: [{ mesh: 0, skin: 0 }, ...Array.from({ length: 6 }, (_, i) => ({ name: `b${i}` }))],
    skins: [{ joints: [1, 2, 3, 4, 5, 6] }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, JOINTS_0: 1, WEIGHTS_0: 2, JOINTS_1: 3, WEIGHTS_1: 4 } }] }],
  });
  const { indices, weights } = Object.values(meshes)[0].skin!;
  const kept = [0, 1, 2, 3].map(i => [indices[i], Math.round(weights[i] * 850) / 850] as const).sort((a, b) => a[0] - b[0]);
  assert.deepEqual(kept.map(([bone]) => bone), [1, 3, 4, 5]);
  assert.ok(Math.abs(kept.reduce((sum, [, weight]) => sum + weight, 0) - 1) < 0.001);
});

test("a glTF mesh without a skin has none, and a file without animations an empty list", async () => {
  const scene = await parse([triangle], { nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }] });
  assert.equal(Object.values(scene.meshes)[0].skin, undefined);
  assert.deepEqual(scene.animations, {});
});

test("glTF animations come by name, with their tracks by bone and rotations as fractions", async () => {
  const { animations } = await parse([
    { data: new Float32Array([0, 0.5, 2]), type: "SCALAR" },
    { data: new Int16Array([0, 0, 0, 32767, 0, 0, 0, -32768, 32767, 0, 0, 0]), type: "VEC4", accessor: { normalized: true } },
    { data: new Float32Array(9), type: "VEC3" },
  ], {
    nodes: [{ name: "hips" }, {}],
    animations: [
      { name: "walk", samplers: [{ input: 0, output: 1 }, { input: 0, output: 2, interpolation: "STEP" }], channels: [
        { sampler: 0, target: { node: 0, path: "rotation" } },
        { sampler: 1, target: { node: 1, path: "translation" } },
        { sampler: 1, target: { node: 1, path: "weights" } },
        { sampler: 1, target: { path: "translation" } },
      ] },
      { name: "walk", samplers: [], channels: [] },
      { samplers: [], channels: [] },
    ],
  });
  assert.deepEqual(Object.keys(animations), ["walk", "walk_1", "animation_2"]);
  const { duration, tracks } = animations.walk;
  assert.equal(duration, 2);
  assert.deepEqual(tracks.map(t => [t.bone, t.path, t.interpolation]), [["hips", "rotation", "LINEAR"], ["node_1", "translation", "STEP"]]);
  assert.deepEqual([...tracks[0].values], [0, 0, 0, 1, 0, 0, 0, -1, 1, 0, 0, 0]);
  assert.equal(tracks[0].times, tracks[1].times);
  assert.equal(tracks[0].times.buffer.byteLength, 12);
});

test("a glTF accessor that is normalized gives fractions, and the bounds go by them", async () => {
  const { meshes } = await parse([
    { data: new Uint16Array([0, 0, 0, 65535, 0, 0, 0, 65535, 0]), type: "VEC3", accessor: { normalized: true, min: [0, 0, 0], max: [65535, 65535, 0] } },
    { data: new Uint8Array([0, 0, 255, 0, 0, 255]), type: "VEC2", accessor: { normalized: true } },
  ], { meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 } }] }] });
  const [{ positions, uvs, bounds }] = Object.values(meshes);
  assert.deepEqual([...positions], [0, 0, 0, 1, 0, 0, 0, 1, 0]);
  assert.deepEqual([...uvs!], [0, 0, 1, 0, 0, 1]);
  assert.deepEqual(bounds.max, [1, 1, 0]);
});

test("a sparse glTF accessor changes some of its items, or of zeros", async () => {
  const sparse = { count: 1, indices: { bufferView: 1, componentType: 5123 }, values: { bufferView: 2 } };
  const lists = [triangle, { data: new Uint16Array([1]), type: "SCALAR" }, { data: new Float32Array([5, 6, 7]), type: "VEC3" }];
  const read = async (accessor: object) => {
    const { json, buffers } = pack(lists);
    json.accessors[0] = { ...json.accessors[0], ...accessor };
    const scene = await new MeshNode().parseGLTF({ json: { ...json, meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }] }, buffers }, {}) as Scene;
    return [...Object.values(scene.meshes)[0].positions];
  };
  assert.deepEqual(await read({ sparse }), [0, 0, 0, 5, 6, 7, 0, 1, 0]);
  assert.deepEqual(await read({ sparse, bufferView: undefined }), [0, 0, 0, 5, 6, 7, 0, 0, 0]);
});
