import { test } from "node:test";
import assert from "node:assert/strict";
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
