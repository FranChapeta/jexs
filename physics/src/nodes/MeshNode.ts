/**
 * MeshNode — GLB / GLTF import.
 *
 * Handlers:
 * - { "$parseGLB": <ArrayBuffer | Uint8Array | Buffer>, "name"?: string }
 *     Parses a binary GLB file. Returns a `Scene` descriptor.
 * - { "$parseGLTF": { "json": <object>, "buffers": <array | object> }, "name"?: string }
 *     Parses pre-loaded glTF JSON + sibling buffers. Returns a `Scene` descriptor.
 * - { "$meshRegister": <MeshData> }
 *     Puts a MeshData in the active EntityStore's `meshes` map, in place of the
 *     one with its id if there is any. The GL package uploads it.
 * - { "$meshRemove": <id> }
 *     Takes a mesh out of it again.
 *
 * The parser is env-agnostic — it does no I/O. Callers pre-load bytes via
 * FileNode (server) or FetchNode (core).
 */

import { Node, Context, isObject } from "@jexs/core";
import { EntityNode, STORE_SIBLING } from "./EntityNode.js";
import { computeBounds } from "../Bvh.js";
import { rotateVecByQuat } from "../quat.js";
import { readRig, readTransform } from "../gltfRig.js";
import { readPhysics } from "../gltfPhysics.js";
import type { EntityStore } from "../EntityStore.js";
import { fitAllParts, measureParts, mergeParts } from "../parts.js";
import { makeBoxes } from "../skeleton.js";
import { wakeAround } from "../sleep.js";
import type {
  Bone, EntrySkin, MeshAnimation, MeshData, MeshEntry, MeshMaterial, MeshVersion, ModelBody, ModelJoint, NodeData, Part, Scene, Bounds, TextureWrap,
} from "../Mesh.js";
import type { JexsMethodSchema, JexsNodeSchema } from "@jexs/core";

/** What `meshRegister` takes besides the id: a whole file, or one mesh as a parsed file carries it. `glRegisterMesh` takes the same. */
export const MESH_INPUTS: Pick<JexsMethodSchema, "siblings" | "variants" | "exclusive"> = {
  exclusive: true,
  variants: {
    // First, as a step's `lod` is checked at runtime by the first one that has it, and this one takes either kind
    positions: {
      type: "array", items: { type: "number" },
      description: "Vertex positions, three numbers (x, y, z) per vertex.",
      siblings: {
        bounds: {
          properties: {
            min: { $ref: "#/$defs/_vec", required: true, description: "The lowest corner, `[x, y, z]`." },
            max: { $ref: "#/$defs/_vec", required: true, description: "The highest corner, `[x, y, z]`." },
          },
          description: "The mesh's bounding box, `{ min, max }`: a box around its `positions` by default.",
        },
        normals: { type: "array", items: { type: "number" }, description: "Per-vertex normals, three numbers per vertex (optional)." },
        uvs: { type: "array", items: { type: "number" }, description: "Per-vertex texture coordinates, two numbers per vertex (optional)." },
        indices: { type: "array", items: { type: "number" }, description: "Triangle vertex indices, three per triangle (optional)." },
        material: {
          properties: {
            baseColorUri: { type: ["string", "object"], description: "The base color texture." },
            normalUri: { type: ["string", "object"], description: "The normal map." },
            normalScale: { type: "number", description: "How strongly the normal map perturbs the surface (default 1)." },
            metallicRoughnessUri: { type: ["string", "object"], description: "The metallic-roughness texture: its green is how rough the surface is, and its blue how metallic." },
            roughnessFactor: { type: "number", description: "How rough the surface is, from 0 for a mirror to 1 for chalk: the rougher, the wider and fainter its highlights. Multiplies the metallic-roughness texture, and is 1 by default with one. Without either, the scene's `shininess` says." },
            metallicFactor: { type: "number", description: "How metallic the surface is, from 0 to 1. Metal reflects light in its own color. Multiplies the metallic-roughness texture, and is 1 by default with one and 0 without." },
            occlusionUri: { type: ["string", "object"], description: "The occlusion texture." },
            emissiveUri: { type: ["string", "object"], description: "The emissive texture: where the surface glows, and in what color." },
            emissiveFactor: { type: "array", items: { type: "number" }, tuple: 3, description: "The color the surface glows in, whatever light reaches it: `[r, g, b]` in linear light, over 1 for a strong glow. Multiplies the emissive texture, and is white by default with one." },
            baseColorFactor: { type: "array", items: { type: "number" }, tuple: 4, description: "The color its base color texture is multiplied by, or its whole color without one: `[r, g, b, a]` from 0 to 1, in linear light as glTF has it." },
            alphaCutoff: { type: "number", description: "Cuts the surface out by its base color texture, as leaves are: what is less solid than this, from 0 to 1, isn't there, and the rest is solid. `0` makes all of it solid. Without it, the surface is as see-through as the texture." },
            doubleSided: { type: "boolean", description: "Draw the triangles from behind too, as thin things such as leaves, cloth and paper need (default `false`). The front of a triangle is the side its vertices go around counterclockwise on." },
            wrap: { type: "array", items: { type: "string", enum: ["repeat", "clamp", "mirror"] }, tuple: 2, description: "How the textures go on past their edges, across and down: `repeat` (the default), `clamp` to the last pixel, or `mirror`." },
            linear: { type: "boolean", description: "`false` keeps the textures' hard pixels, as pixel art needs. They are smoothed by default." },
          },
          description: "The mesh's textures, each a URL or an image as a blob, its base color and what its surface is like (optional).",
        },
        skin: {
          properties: {
            bones: {
              type: "array",
              required: true,
              items: {
                type: "object",
                properties: {
                  name: { type: "string", required: true, description: "The bone's name." },
                  parent: { type: ["string", "null"], required: true, description: "The name of the bone it is on, or `null` at the top." },
                  translation: { type: "array", items: { type: "number" }, tuple: 3, required: true, description: "Its position relative to that one, `[x, y, z]`." },
                  rotation: { type: "array", items: { type: "number" }, tuple: 4, required: true, description: "Its rotation as a quaternion, `[x, y, z, w]`." },
                  scale: { type: "array", items: { type: "number" }, tuple: 3, required: true, description: "Its scale, `[x, y, z]`." },
                },
              },
              description: "The bones at rest, each after the one it is on.",
            },
            inverseBind: { type: "array", items: { type: "number" }, description: "A matrix for each bone, 16 numbers column by column, that undoes the bone's place when the mesh was made. By default the mesh is made around bones that are all at the origin." },
            indices: { type: "array", items: { type: "number" }, required: true, description: "The four bones each vertex follows, by their place in `bones`." },
            weights: { type: "array", items: { type: "number" }, required: true, description: "How much the vertex follows each of the four, adding up to 1." },
          },
          description: "The skeleton the mesh bends with, as a parsed mesh has it (optional). Each entity with the mesh gets bones of its own to move, named after both, such as `anna/head`.",
        },
        looks: {
          type: "object",
          description: "How this mesh looks as a part of a whole file, whatever the entity with that file looks like: any of the entity's `color`, `opacity`, `texture`, `normalMap`, `normalScale`, `alphaCutoff`, `doubleSided`, `shader`, `blend`, `emissive`, `castShadow`, `depthTest`, `depthBias`, `drawDistance` and `outline`. `{ \"color\": [1, 1, 1, 1] }` keeps the tires of a car black when the car is painted. In a `scene`, it is a field of the mesh. Updating the part itself, such as `car1/tires`, still changes it.",
        },
        lod: {
          type: ["boolean", "array"],
          items: {
            type: "object",
            properties: {
              mesh: { type: "string", required: true, description: "The id of the simpler mesh, registered before or after this one. It has a material of its own, and is to be about as large." },
              below: { type: "number", required: true, description: "How tall this mesh is on the screen when the simpler one takes over, as a part of the view's height: `0.25` for a quarter of it. It goes by the ball around the mesh." },
            },
          },
          description: "Draw simpler versions of the mesh where it is small on the screen (default `false`). `true` has them made in the background, each used only where it is less than a pixel off: for meshes with many triangles that are seen from afar. A list has other meshes used, for what can't be simplified by itself, such as grass, leaves, or a tree that becomes a flat picture. Collisions and rays always go by the mesh itself.",
        },
      },
    },
    scene: {
      $ref: "#/$defs/_scene",
      description: "A whole file as `$parseGLB` or `$parseGLTF` gives it. An entity with this mesh gets everything in the file: its meshes with their materials, how they are placed, and their bones. Each is an entity named after both, such as `boat1/motor`. The file's meshes are registered too, each under this id and its own, such as `boat/hull/0`, or with `node` under this id and the name of the part that has it, such as `boat/hull`.",
      siblings: {
        node: { type: "string", description: "Take only the thing of this name in the file, with all that is below it, as a mesh of its own: one of a file that is a set of things. It is where the entity is, wherever it is in the file, and its parts are named as there, with a number added to a name it has twice. One that is a single mesh has no parts." },
        lod: { type: "boolean", description: "Draw simpler versions of each of its meshes where it is small on the screen (default `false`), made in the background: for those with many triangles that are seen from afar. A mesh in the scene with a `lod` of its own goes by that." },
      },
    },
  },
  siblings: {
    animations: { map: true, description: "What an entity with the mesh can play, by name, each as `$parseGLB` gives it (optional). A `scene` brings its own, to which these are added, as those from other files made for the same skeleton. They go by the names of the bones. Given alone for a mesh that is registered already, they take the place of the ones it has." },
    store: STORE_SIBLING,
  },
};

// ─── glTF accessor constants ─────────────────────────────────────────────────

const COMPONENT_BYTE          = 5120;
const COMPONENT_UNSIGNED_BYTE = 5121;
const COMPONENT_SHORT         = 5122;
const COMPONENT_UNSIGNED_SHORT = 5123;
const COMPONENT_UNSIGNED_INT  = 5125;
const COMPONENT_FLOAT         = 5126;

const TYPE_NUM_COMPONENTS: Record<string, number> = {
  SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16,
};

const COMPONENT_BYTE_SIZE: Record<number, number> = {
  [COMPONENT_BYTE]: 1, [COMPONENT_UNSIGNED_BYTE]: 1,
  [COMPONENT_SHORT]: 2, [COMPONENT_UNSIGNED_SHORT]: 2,
  [COMPONENT_UNSIGNED_INT]: 4, [COMPONENT_FLOAT]: 4,
};

// ─── glTF sampler constants ──────────────────────────────────────────────────

const FILTER_NEAREST = 9728;
const WRAPS: Record<number, TextureWrap> = { 10497: "repeat", 33071: "clamp", 33648: "mirror" };

// ─── GLB header constants ────────────────────────────────────────────────────

const GLB_MAGIC      = 0x46546c67; // "glTF" little-endian
const GLB_CHUNK_JSON = 0x4e4f534a; // "JSON"
const GLB_CHUNK_BIN  = 0x004e4942; // "BIN\0"

// ─── Helpers ─────────────────────────────────────────────────────────────────

function toUint8(buffer: unknown): Uint8Array {
  if (buffer instanceof Uint8Array) return buffer;
  if (buffer instanceof ArrayBuffer) return new Uint8Array(buffer);
  if (ArrayBuffer.isView(buffer)) return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  throw new Error("MeshNode: expected ArrayBuffer / Uint8Array / Buffer");
}

function readGlb(bytes: Uint8Array): { json: Record<string, unknown>; bin: Uint8Array | null } {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = dv.getUint32(0, true);
  if (magic !== GLB_MAGIC) throw new Error(`MeshNode: not a GLB file (magic 0x${magic.toString(16)})`);
  const version = dv.getUint32(4, true);
  if (version !== 2) throw new Error(`MeshNode: unsupported GLB version ${version} (expected 2)`);

  let offset = 12;
  let json: Record<string, unknown> | null = null;
  let bin: Uint8Array | null = null;

  while (offset < bytes.byteLength) {
    const chunkLen  = dv.getUint32(offset, true);
    const chunkType = dv.getUint32(offset + 4, true);
    const chunkStart = offset + 8;
    if (chunkType === GLB_CHUNK_JSON) {
      const text = new TextDecoder("utf-8").decode(bytes.subarray(chunkStart, chunkStart + chunkLen));
      json = JSON.parse(text);
    } else if (chunkType === GLB_CHUNK_BIN) {
      bin = bytes.subarray(chunkStart, chunkStart + chunkLen);
    }
    offset = chunkStart + chunkLen;
  }

  if (!json) throw new Error("MeshNode: GLB missing JSON chunk");
  return { json, bin };
}

/** Resolve gltf.buffers[i] to a Uint8Array, given the user-supplied buffers map. */
function resolveBuffer(
  bufDef: Record<string, unknown>,
  index: number,
  supplied: Record<string, unknown> | unknown[],
  glbBin: Uint8Array | null,
): Uint8Array {
  const uri = bufDef.uri as string | undefined;

  // What stands in for compressed data, for loaders that can't read that, is never read here. A file may leave it out
  const { EXT_meshopt_compression: meshopt } = isObject(bufDef.extensions) ? bufDef.extensions : {};
  if (isObject(meshopt) && meshopt.fallback === true) return new Uint8Array(0);

  // GLB embedded BIN chunk: glTF spec says the first buffer has no `uri`.
  if (!uri && glbBin && index === 0) return glbBin;

  // data: URI inline
  if (uri && uri.startsWith("data:")) {
    const comma = uri.indexOf(",");
    if (comma < 0) throw new Error("MeshNode: malformed data URI");
    const meta = uri.slice(5, comma);
    const data = uri.slice(comma + 1);
    if (meta.includes(";base64")) {
      // atob is available in browsers and Node 16+; fallback for older Node
      const decode = typeof atob === "function" ? atob : (s: string) => {
        const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let result = "", i = 0;
        const str = s.replace(/=+$/, "");
        while (i < str.length) {
          const a = chars.indexOf(str[i++]), b = chars.indexOf(str[i++]);
          const c = chars.indexOf(str[i++]), d = chars.indexOf(str[i++]);
          const n = (a << 18) | (b << 12) | (c << 6) | d;
          result += String.fromCharCode((n >> 16) & 0xff);
          if (c !== -1) result += String.fromCharCode((n >> 8) & 0xff);
          if (d !== -1) result += String.fromCharCode(n & 0xff);
        }
        return result;
      };
      const bin = decode(data);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    return new TextEncoder().encode(decodeURIComponent(data));
  }

  // External buffer — caller supplied
  let candidate: unknown = undefined;
  if (Array.isArray(supplied)) {
    candidate = supplied[index];
  } else if (uri && supplied && typeof supplied === "object") {
    candidate = (supplied as Record<string, unknown>)[uri];
  }
  if (candidate == null) throw new Error(`MeshNode: missing buffer ${uri ?? `[${index}]`} (pass via "buffers")`);
  return toUint8(candidate);
}

/** What decodes the buffers of a file that uses EXT_meshopt_compression. */
export interface MeshoptDecoder {
  decodeGltfBuffer(
    target: Uint8Array, count: number, size: number,
    source: Uint8Array, mode: string, filter?: string,
  ): void;
}

/** Imports the decoder, which is WASM. */
async function loadMeshopt(): Promise<MeshoptDecoder> {
  const { MeshoptDecoder } = await import("meshoptimizer/decoder");
  await MeshoptDecoder.ready;
  return MeshoptDecoder;
}

// Loaded only when a glTF that uses EXT_meshopt_compression is parsed: a page, a worker and a server alike
let _meshoptDecoder: MeshoptDecoder | null = null;
let _meshoptLoader = loadMeshopt;

/** Have another decoder loaded, or with `null` the usual one. Called once, on the
 *  first meshopt-compressed mesh. */
export function setMeshoptLoader(loader: (() => Promise<MeshoptDecoder>) | null): void {
  _meshoptDecoder = null;
  _meshoptLoader = loader ?? loadMeshopt;
}

/** True if a glTF document declares any `EXT_meshopt_compression` bufferView. */
function hasMeshoptViews(gltf: Record<string, unknown>): boolean {
  const views = gltf.bufferViews as Array<Record<string, unknown>> | undefined;
  if (!views) return false;
  for (const v of views) {
    if ((v.extensions as Record<string, unknown> | undefined)?.EXT_meshopt_compression) return true;
  }
  return false;
}

/** Ensure the meshopt decoder is loaded (await before the sync parse). No-op
 *  when already loaded, or when nothing in the file needs it. */
async function ensureMeshoptDecoder(gltf: Record<string, unknown>): Promise<void> {
  if (_meshoptDecoder || !hasMeshoptViews(gltf)) return;
  _meshoptDecoder = await _meshoptLoader();
}

/**
 * Pre-decode every bufferView carrying `EXT_meshopt_compression` into a tight,
 * standalone byte array, keyed by bufferView index. Accessors then read from
 * the decoded bytes instead of the raw buffer.
 */
function decodeMeshoptViews(
  gltf: Record<string, unknown>,
  bufferBytes: Uint8Array[],
): Map<number, Uint8Array> {
  const bufferViews = gltf.bufferViews as Array<Record<string, unknown>> | undefined;
  const decoded = new Map<number, Uint8Array>();
  if (!bufferViews) return decoded;
  for (let i = 0; i < bufferViews.length; i++) {
    const ext = (bufferViews[i].extensions as Record<string, unknown> | undefined)
      ?.EXT_meshopt_compression as Record<string, unknown> | undefined;
    if (!ext) continue;
    if (!_meshoptDecoder) {
      throw new Error("MeshNode: mesh uses EXT_meshopt_compression but no decoder is set — call setMeshoptDecoder()");
    }
    const src        = bufferBytes[ext.buffer as number];
    const byteOffset = (ext.byteOffset as number | undefined) ?? 0;
    const byteLength = ext.byteLength as number;
    const count      = ext.count as number;
    const byteStride = ext.byteStride as number;
    const mode       = ext.mode as string;
    const filter     = (ext.filter as string | undefined) ?? "NONE";
    const source = src.subarray(byteOffset, byteOffset + byteLength);
    const target = new Uint8Array(count * byteStride);
    _meshoptDecoder.decodeGltfBuffer(target, count, byteStride, source, mode, filter);
    decoded.set(i, target);
  }
  return decoded;
}

type AccessorArray = Float32Array | Uint16Array | Uint32Array | Uint8Array | Int16Array | Int8Array;

/** Read what a glTF accessor describes as a typed array: a view of the file where that will do. */
function readAccessor(
  gltf: Record<string, unknown>,
  bufferBytes: Uint8Array[],
  decodedViews: Map<number, Uint8Array>,
  acc: Record<string, unknown>,
): AccessorArray {
  const { sparse, ...dense } = acc;
  if (isObject(sparse) && isObject(sparse.indices) && isObject(sparse.values)) {
    // It lists what differs from the rest, or from zeros
    const { componentType, type, count } = acc, { count: changes } = sparse;
    const size = TYPE_NUM_COMPONENTS[type as string];
    const read = (part: Record<string, unknown>) => readAccessor(gltf, bufferBytes, decodedViews, { ...part, count: changes });
    const at = read({ ...sparse.indices, type: "SCALAR" }), values = read({ ...sparse.values, componentType, type });
    const out = dense.bufferView == null
      ? new (typedArrayCtor(componentType as number))(count as number * size)
      : readAccessor(gltf, bufferBytes, decodedViews, dense).slice();
    at.forEach((item, i) => out.set(values.subarray(i * size, i * size + size), item * size));
    return out;
  }

  const bufferViews = gltf.bufferViews as Array<Record<string, unknown>>;
  const viewIdx = acc.bufferView as number;
  const view = bufferViews[viewIdx];
  // A meshopt-compressed view was pre-decoded into its own tight Uint8Array;
  // that buffer IS the view content, so its view-relative offset is 0.
  const decoded = decodedViews.get(viewIdx);
  const buf  = decoded ?? bufferBytes[view.buffer as number];

  const componentType = acc.componentType as number;
  const numComponents = TYPE_NUM_COMPONENTS[acc.type as string];
  const count         = acc.count as number;
  const accByteOffset = (acc.byteOffset as number | undefined) ?? 0;
  const viewByteOffset = decoded ? 0 : ((view.byteOffset as number | undefined) ?? 0);
  const totalOffset   = buf.byteOffset + viewByteOffset + accByteOffset;
  const compSize      = COMPONENT_BYTE_SIZE[componentType];
  const stride        = (view.byteStride as number | undefined) ?? compSize * numComponents;
  const tightStride   = compSize * numComponents;

  // Tight-packed fast path.
  if (stride === tightStride) {
    const elementCount = count * numComponents;
    switch (componentType) {
      case COMPONENT_FLOAT:          return new Float32Array(buf.buffer, totalOffset, elementCount);
      case COMPONENT_UNSIGNED_INT:   return new Uint32Array (buf.buffer, totalOffset, elementCount);
      case COMPONENT_UNSIGNED_SHORT: return new Uint16Array (buf.buffer, totalOffset, elementCount);
      case COMPONENT_UNSIGNED_BYTE:  return new Uint8Array  (buf.buffer, totalOffset, elementCount);
      case COMPONENT_SHORT:          return new Int16Array  (buf.buffer, totalOffset, elementCount);
      case COMPONENT_BYTE:           return new Int8Array   (buf.buffer, totalOffset, elementCount);
    }
  }

  // Strided: copy out into a tight typed array.
  const dv = new DataView(buf.buffer, buf.byteOffset + viewByteOffset, view.byteLength as number);
  const reader = makeComponentReader(componentType);
  const Ctor   = typedArrayCtor(componentType);
  const out    = new Ctor(count * numComponents) as Float32Array | Uint32Array | Uint16Array | Uint8Array | Int16Array | Int8Array;
  for (let i = 0; i < count; i++) {
    for (let c = 0; c < numComponents; c++) {
      out[i * numComponents + c] = reader(dv, accByteOffset + i * stride + c * compSize);
    }
  }
  return out;
}

/** The highest whole number of each kind, which stands for 1 where an accessor is `normalized`. */
const HIGHEST: Record<number, number> = {
  [COMPONENT_BYTE]: 127, [COMPONENT_UNSIGNED_BYTE]: 255,
  [COMPONENT_SHORT]: 32767, [COMPONENT_UNSIGNED_SHORT]: 65535,
};

function makeComponentReader(componentType: number): (dv: DataView, offset: number) => number {
  switch (componentType) {
    case COMPONENT_FLOAT:          return (dv, o) => dv.getFloat32(o, true);
    case COMPONENT_UNSIGNED_INT:   return (dv, o) => dv.getUint32 (o, true);
    case COMPONENT_UNSIGNED_SHORT: return (dv, o) => dv.getUint16 (o, true);
    case COMPONENT_UNSIGNED_BYTE:  return (dv, o) => dv.getUint8  (o);
    case COMPONENT_SHORT:          return (dv, o) => dv.getInt16  (o, true);
    case COMPONENT_BYTE:           return (dv, o) => dv.getInt8   (o);
  }
  throw new Error(`MeshNode: unsupported componentType ${componentType}`);
}

function typedArrayCtor(componentType: number) {
  switch (componentType) {
    case COMPONENT_FLOAT:          return Float32Array;
    case COMPONENT_UNSIGNED_INT:   return Uint32Array;
    case COMPONENT_UNSIGNED_SHORT: return Uint16Array;
    case COMPONENT_UNSIGNED_BYTE:  return Uint8Array;
    case COMPONENT_SHORT:          return Int16Array;
    case COMPONENT_BYTE:           return Int8Array;
  }
  throw new Error(`MeshNode: unsupported componentType ${componentType}`);
}

/** Compute flat per-vertex normals when the mesh doesn't supply any. */
function computeFlatNormals(
  positions: Float32Array,
  indices: Uint16Array | Uint32Array | undefined,
): Float32Array {
  const normals = new Float32Array(positions.length);
  const triCount = indices ? indices.length / 3 : positions.length / 9;
  for (let t = 0; t < triCount; t++) {
    const i0 = indices ? indices[t * 3]     : t * 3;
    const i1 = indices ? indices[t * 3 + 1] : t * 3 + 1;
    const i2 = indices ? indices[t * 3 + 2] : t * 3 + 2;
    const ax = positions[i0 * 3], ay = positions[i0 * 3 + 1], az = positions[i0 * 3 + 2];
    const bx = positions[i1 * 3], by = positions[i1 * 3 + 1], bz = positions[i1 * 3 + 2];
    const cx = positions[i2 * 3], cy = positions[i2 * 3 + 1], cz = positions[i2 * 3 + 2];
    const ex = bx - ax, ey = by - ay, ez = bz - az;
    const fx = cx - ax, fy = cy - ay, fz = cz - az;
    let nx = ey * fz - ez * fy;
    let ny = ez * fx - ex * fz;
    let nz = ex * fy - ey * fx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len; ny /= len; nz /= len;
    for (const i of [i0, i1, i2]) {
      normals[i * 3]     += nx;
      normals[i * 3 + 1] += ny;
      normals[i * 3 + 2] += nz;
    }
  }
  // Normalize accumulated.
  for (let i = 0; i < normals.length; i += 3) {
    const len = Math.hypot(normals[i], normals[i + 1], normals[i + 2]) || 1;
    normals[i]     /= len;
    normals[i + 1] /= len;
    normals[i + 2] /= len;
  }
  return normals;
}

function boundsFromAccessor(acc: Record<string, unknown> | undefined, positions: Float32Array): Bounds {
  // Those of a normalized accessor are the whole numbers it stores
  if (acc && !acc.normalized && Array.isArray(acc.min) && Array.isArray(acc.max) && acc.min.length === 3) {
    const mn = acc.min as number[]; const mx = acc.max as number[];
    return { min: [mn[0], mn[1], mn[2]], max: [mx[0], mx[1], mx[2]] };
  }
  return computeBounds(positions);
}

function extractMaterialUris(gltf: Record<string, unknown>, materialIdx: number | undefined, bufferBytes: Uint8Array[], pictures: Map<number, Blob>, basePath?: string): MeshMaterial | undefined {
  if (materialIdx == null) return undefined;
  const materials = gltf.materials as Array<Record<string, unknown>> | undefined;
  if (!materials || !materials[materialIdx]) return undefined;
  const m = materials[materialIdx];
  const out: MeshMaterial = {};

  const textures = (gltf.textures as Array<Record<string, unknown>> | undefined) ?? [];
  const images   = (gltf.images   as Array<Record<string, unknown>> | undefined) ?? [];
  const textureUri = (textureIdx: number | undefined): string | Blob | undefined => {
    if (textureIdx == null) return undefined;
    const tex = textures[textureIdx];
    if (!tex) return undefined;
    const sourceIdx = tex.source as number | undefined;
    if (sourceIdx == null) return undefined;
    const img = images[sourceIdx];
    if (img?.uri) {
      const uri = img.uri as string;
      if (basePath && !uri.startsWith("data:") && !uri.startsWith("http") && !uri.startsWith("/")) {
        return basePath + uri;
      }
      return uri;
    }
    if (img?.bufferView != null) {
      const made = pictures.get(sourceIdx);
      if (made) return made;
      const bv = (gltf.bufferViews as Array<Record<string, unknown>>)[img.bufferView as number];
      const buf = bufferBytes[bv.buffer as number];
      const off = (bv.byteOffset as number | undefined) ?? 0;
      const len = bv.byteLength as number;
      const mime = (img.mimeType as string | undefined) ?? "image/png";
      const picture = new Blob([buf.slice(off, off + len)], { type: mime });
      pictures.set(sourceIdx, picture);
      return picture;
    }
    return undefined;
  };

  const pbr = (m.pbrMetallicRoughness ?? {}) as Record<string, unknown>;
  const extensions = m.extensions as Record<string, Record<string, unknown>> | undefined;
  // Older files have their colors in this extension, and at most a stand-in without a picture in `pbr`
  const older = pbr.baseColorTexture ? undefined : extensions?.KHR_materials_pbrSpecularGlossiness;
  const [baseColorTex, factor] = (older
    ? [older.diffuseTexture, older.diffuseFactor]
    : [pbr.baseColorTexture, pbr.baseColorFactor]) as [Record<string, unknown> | undefined, unknown];
  if (!older) {
    out.roughnessFactor = Number(pbr.roughnessFactor ?? 1);
    out.metallicFactor = Number(pbr.metallicFactor ?? 1);
  } else if (!older.specularGlossinessTexture) {
    out.roughnessFactor = 1 - Number(older.glossinessFactor ?? 1);
  }
  out.baseColorUri = textureUri(baseColorTex?.index as number | undefined);
  const samplers = (gltf.samplers as Array<Record<string, number>> | undefined) ?? [];
  const normalTex = m.normalTexture as Record<string, unknown> | undefined;
  const sampler = samplers[textures[(baseColorTex ?? normalTex)?.index as number]?.sampler as number];
  const wrap: MeshMaterial["wrap"] = [WRAPS[sampler?.wrapS] ?? "repeat", WRAPS[sampler?.wrapT] ?? "repeat"];
  if (wrap.some(w => w !== "repeat")) out.wrap = wrap;
  if (sampler?.magFilter === FILTER_NEAREST) out.linear = false;
  const color = Array.isArray(factor) && factor.length === 4 ? factor : undefined;
  // One that isn't see-through is all solid, or cut out by its alpha, and then its color's alpha is part of that
  const blended = m.alphaMode === "BLEND";
  if (!blended) out.alphaCutoff = m.alphaMode === "MASK" ? Number(m.alphaCutoff ?? 0.5) / (color?.[3] || 1) : 0;
  if (m.doubleSided) out.doubleSided = true;
  if (color) out.baseColorFactor = [color[0], color[1], color[2], blended ? color[3] : 1];
  const mrTex        = older ? undefined : pbr.metallicRoughnessTexture as Record<string, unknown> | undefined;
  out.metallicRoughnessUri = textureUri(mrTex?.index as number | undefined);
  const occTex       = m.occlusionTexture as Record<string, unknown> | undefined;
  const emissiveTex  = m.emissiveTexture  as Record<string, unknown> | undefined;
  out.normalUri    = textureUri(normalTex?.index    as number | undefined);
  if (typeof normalTex?.scale === "number") out.normalScale = normalTex.scale;
  out.occlusionUri = textureUri(occTex?.index       as number | undefined);
  out.emissiveUri  = textureUri(emissiveTex?.index  as number | undefined);
  // glTF has no glow unless its factor says so, texture or not
  const [r, g, b] = Array.isArray(m.emissiveFactor) ? m.emissiveFactor : [0, 0, 0];
  const strength = Number(extensions?.KHR_materials_emissive_strength?.emissiveStrength ?? 1);
  if (out.emissiveUri || r || g || b) out.emissiveFactor = [r * strength, g * strength, b * strength];

  return out;
}

// ─── Core parse ──────────────────────────────────────────────────────────────

function parseGltfJson(
  json: Record<string, unknown>,
  buffers: unknown[] | Record<string, unknown>,
  glbBin: Uint8Array | null,
  name: string,
  basePath?: string,
): Scene {
  // Resolve all buffers.
  const bufferDefs = (json.buffers as Array<Record<string, unknown>> | undefined) ?? [];
  const bufferBytes: Uint8Array[] = bufferDefs.map((b, i) => resolveBuffer(b, i, buffers, glbBin));
  // Pre-decode any meshopt-compressed bufferViews once for this document.
  const decodedViews = decodeMeshoptViews(json, bufferBytes);
  const accessors = (json.accessors as Array<Record<string, unknown>> | undefined) ?? [];
  const raw = (accessor: number) => readAccessor(json, bufferBytes, decodedViews, accessors[accessor]);
  const floats = (accessor: number): Float32Array => {
    const array = raw(accessor), { normalized, componentType } = accessors[accessor];
    if (array instanceof Float32Array) return array;
    const highest = normalized ? HIGHEST[componentType as number] ?? 1 : 1;
    // The lowest of a kind with a sign is one further from 0 than the highest
    return Float32Array.from(array, value => normalized ? Math.max(value / highest, -1) : value);
  };
  const { animations, names, skeletons, findSkins, readSkin } = readRig(json, { raw, floats });

  // Build MeshData per (mesh, primitive). A glTF "mesh" is a container of 1..N primitives,
  // and each primitive is one draw call (own material). We emit one MeshData per primitive
  // and remember which primitive ids came from which mesh container for the node traversal below.
  const meshDefs = (json.meshes as Array<Record<string, unknown>> | undefined) ?? [];
  const meshes: Record<string, MeshData> = {};
  /** The ids of a mesh's primitives, by its index and that of the skin a node has it with. */
  const primIdsBySkin = new Map<string, string[]>();
  // The images inside the file by index, each made once however many materials use it
  const pictures = new Map<number, Blob>();

  for (let mi = 0; mi < meshDefs.length; mi++) {
    const meshDef = meshDefs[mi];
    const defName = (meshDef.name as string | undefined) ?? `mesh_${mi}`;
    const primitives = (meshDef.primitives as Array<Record<string, unknown>>) ?? [];
    const skins = findSkins(mi);

    for (let pi = 0; pi < primitives.length; pi++) {
      const prim = primitives[pi];
      const attribs = (prim.attributes as Record<string, number>) ?? {};
      if (attribs.POSITION == null) continue;

      const positions = floats(attribs.POSITION);

      let indices: Uint16Array | Uint32Array | undefined;
      if (prim.indices != null) {
        const array = raw(prim.indices as number);
        if (array instanceof Uint32Array || array instanceof Uint16Array) indices = array;
        else if (array instanceof Uint8Array) indices = Uint16Array.from(array);
        else throw new Error(`MeshNode: unsupported index componentType for primitive ${mi}/${pi}`);
      }

      const normals = attribs.NORMAL != null ? floats(attribs.NORMAL) : computeFlatNormals(positions, indices);
      const uvs = attribs.TEXCOORD_0 != null ? floats(attribs.TEXCOORD_0) : undefined;
      const bounds = boundsFromAccessor(accessors[attribs.POSITION], positions);
      const material = extractMaterialUris(json, prim.material as number | undefined, bufferBytes, pictures, basePath);

      // One that nodes have with several skins is a mesh for each
      skins.forEach((skin, i) => {
        const id = `${name}/${defName}/${pi}${i > 0 ? `@${i}` : ""}`, key = `${mi} ${skin}`;
        meshes[id] = { id, positions, normals, uvs, indices, bounds, material, skin: readSkin(skin, attribs) };
        primIdsBySkin.set(key, [...primIdsBySkin.get(key) ?? [], id]);
      });
    }
  }

  // Build entity-shaped node list from the default scene (or scene 0).
  // Emission order is DFS pre-order so parents are always written before children.
  // For nodes with >1 primitive, we emit a pivot row carrying the node transform plus
  // one mesh-row child per primitive (identity local) — engine renders one draw call
  // per entity, so multi-material objects need one entity per primitive sharing a parent.
  const nodeDefs = (json.nodes as Array<Record<string, unknown>> | undefined) ?? [];
  const sceneDefs = (json.scenes as Array<Record<string, unknown>> | undefined) ?? [];
  const sceneIdx = (json.scene as number | undefined) ?? 0;
  const rootIndices: number[] = sceneDefs[sceneIdx]
    ? (sceneDefs[sceneIdx].nodes as number[] | undefined) ?? []
    : nodeDefs.map((_, i) => i);

  /** The one mesh that is all of a glTF mesh, made when something collides as one of several primitives. */
  const wholeMesh = (mi: number): string => {
    const all = primIdsBySkin.get(`${mi} undefined`) ?? [], [first] = all;
    if (first === undefined) throw new Error(`MeshNode: something collides as the mesh ${mi}, which has no triangles of its own`);
    if (all.length === 1) return first;
    const id = first.slice(0, first.lastIndexOf("/"));
    if (!meshes[id]) {
      const corners = all.map(prim => meshes[prim].positions.length / 3), positions = new Float32Array(corners.reduce((sum, count) => sum + count, 0) * 3);
      const indices: number[] = [];
      let from = 0;
      all.forEach((prim, i) => {
        const { positions: own, indices: order } = meshes[prim];
        positions.set(own, from * 3);
        for (let k = 0; k < (order?.length ?? corners[i]); k++) indices.push(from + (order ? order[k] : k));
        from += corners[i];
      });
      meshes[id] = { id, positions, indices: Uint32Array.from(indices), bounds: computeBounds(positions) };
    }
    return id;
  };
  const physics = readPhysics(json, node => names[node], wholeMesh);

  const nodes: NodeData[] = [];
  const still: Pick<NodeData, "translation" | "rotation" | "scale"> = { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] };
  nodes.push({ id: name, parent: null, type: "pivot", ...still, mesh: null });

  function visit(nodeIdx: number, parent: string): void {
    const def = nodeDefs[nodeIdx], id = `${name}/${names[nodeIdx]}`, children = (def.children as number[] | undefined) ?? [];
    const primIds = primIdsBySkin.get(`${def.mesh} ${def.skin}`) ?? [];
    const bent = primIds.filter(prim => meshes[prim].skin), rigid = primIds.filter(prim => !meshes[prim].skin);
    const own = physics.get(nodeIdx), isNode = own !== undefined || bent.length === 0 || rigid.length > 0 || children.length > 0 || skeletons.some(({ boneIndex }) => boneIndex.has(nodeIdx));
    if (isNode) {
      const row = addRows(id, parent, readTransform(def), rigid);
      if (def.name) row.name = String(def.name);
      if (own) Object.assign(row, own, own.joint && { joint: { ...own.joint, to: `${name}/${names[own.joint.to]}` } });
    }
    bent.forEach((mesh, i) => nodes.push({ id: isNode || bent.length > 1 ? `${id}#bent${i}` : id, parent: name, type: "mesh", ...still, mesh, skeleton: name }));
    for (const child of children) visit(child, id);
  }

  /** Gives the one for the node itself. */
  function addRows(id: string, parent: string, transform: typeof still, primIds: string[]): NodeData {
    if (primIds.length <= 1) {
      // 0 prims → pivot, 1 prim → mesh row. Single row carries the node transform.
      const row: NodeData = { id, parent, type: primIds.length === 1 ? "mesh" : "pivot", ...transform, mesh: primIds[0] ?? null };
      nodes.push(row);
      return row;
    }
    // Multi-primitive: emit a pivot row holding the transform, then N child rows
    // with identity locals so they ride on the pivot's world transform.
    const row: NodeData = { id, parent, type: "pivot", ...transform, mesh: null };
    nodes.push(row);
    primIds.forEach((mesh, pi) => nodes.push({ id: `${id}#prim${pi}`, parent: id, type: "mesh", ...still, mesh }));
    return row;
  }

  for (const r of rootIndices) visit(r, name);

  return { meshes, nodes, animations };
}

// ─── Node ────────────────────────────────────────────────────────────────────

function randomName(): string {
  return `mesh_${Math.random().toString(36).slice(2, 8)}`;
}

export class MeshNode extends Node {
  static schemaDefs = {
    _animation: {
      type: "object",
      description: "A recorded movement, as `$parseGLB` gives it.",
      properties: {
        duration: { type: "number", description: "How long it takes, in seconds." },
        tracks: {
          type: "array",
          description: "What moves, one entry for each bone's position, rotation or scale.",
          items: {
            type: "object",
            properties: {
              bone: { type: "string", description: "The name of the bone, or other node, that moves." },
              path: { type: "string", enum: ["translation", "rotation", "scale"], description: "What of it changes." },
              interpolation: { type: "string", enum: ["LINEAR", "STEP", "CUBICSPLINE"], description: "How it goes from one value to the next: evenly, all at once, or along a curve." },
              times: { type: "array", items: { type: "number" }, description: "When it has each value, in seconds." },
              values: { type: "array", items: { type: "number" }, description: "The values: three numbers for each time, or four for a rotation. A curve has three values for each, the middle one its own and the others the slopes before and after." },
            },
          },
        },
      },
    },
    _scene: {
      type: "object",
      description: "A parsed glTF scene, as `$parseGLB` and `$parseGLTF` give it: each mesh's geometry for `$meshRegister` or `$glRegisterMesh`, and a node list for `$entityAdd`.",
      properties: {
        meshes: {
          type: "object",
          description: "The meshes by id, each drawn once however many nodes use it. `$values` gives them as an array.",
          additionalProperties: {
            type: "object",
            properties: {
              id: { type: "string", description: "The mesh's id." },
              bounds: { type: "object", description: "Its bounding box, `{ min, max }`, each `[x, y, z]`." },
              positions: { type: "array", items: { type: "number" }, description: "Vertex positions, three numbers per vertex." },
              normals: { type: "array", items: { type: "number" }, description: "Per-vertex normals, when the mesh has them." },
              uvs: { type: "array", items: { type: "number" }, description: "Per-vertex texture coordinates, when the mesh has them." },
              indices: { type: "array", items: { type: "number" }, description: "Triangle vertex indices, when the mesh has them." },
              material: { type: "object", description: "Its textures, base color, roughness and metalness, when it has them. A texture is a URL, or a blob when the image is inside the file." },
              skin: {
                type: "object",
                description: "The skeleton it bends with, when it has one.",
                properties: {
                  bones: {
                    type: "array",
                    description: "The bones at rest, parents first. Meshes of one skeleton all have the same.",
                    items: {
                      type: "object",
                      properties: {
                        name: { type: "string", description: "The bone's name, by which an animation finds it." },
                        parent: { type: ["string", "null"], description: "The name of the bone it is on, or `null` at the top." },
                        translation: { type: "array", items: { type: "number" }, minItems: 3, maxItems: 3, description: "Its position relative to its parent, `[x, y, z]`." },
                        rotation: { type: "array", items: { type: "number" }, minItems: 4, maxItems: 4, description: "Its rotation as a quaternion, `[x, y, z, w]`." },
                        scale: { type: "array", items: { type: "number" }, minItems: 3, maxItems: 3, description: "Its scale, `[x, y, z]`." },
                      },
                    },
                  },
                  inverseBind: { type: "array", items: { type: "number" }, description: "A matrix for each bone, 16 numbers column by column, that undoes the bone's place when the mesh was made." },
                  indices: { type: "array", items: { type: "number" }, description: "The four bones each vertex follows, by their place in `bones`." },
                  weights: { type: "array", items: { type: "number" }, description: "How much the vertex follows each of the four, adding up to 1." },
                },
              },
            },
          },
        },
        nodes: {
          type: "array",
          description: "One entry per thing in the file and per bone, parents first. The first is all of the file, with its name, and the others are named after it. Registering the scene as a mesh has `$entityAdd` add them all; a `$foreach` over them with `$entityAdd` does the same one by one.",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "The node's id." },
              parent: { type: ["string", "null"], description: "Its parent's id, or `null` for the first." },
              type: { type: "string", enum: ["mesh", "pivot"], description: "`mesh` to draw one, `pivot` to group its children." },
              translation: { type: "array", items: { type: "number" }, minItems: 3, maxItems: 3, description: "Its position relative to its parent, `[x, y, z]`." },
              rotation: { type: "array", items: { type: "number" }, minItems: 4, maxItems: 4, description: "Its rotation as a quaternion, `[x, y, z, w]`." },
              scale: { type: "array", items: { type: "number" }, minItems: 3, maxItems: 3, description: "Its scale, `[x, y, z]`." },
              mesh: { type: ["string", "null"], description: "The id of the mesh it draws, or `null` for a pivot." },
              skeleton: { type: "string", description: "For a mesh that bends, the id of the entry that its bones are named after: the first." },
              name: { type: "string", description: "What it is called in the file, where several may be called the same." },
              collider: { type: "object", description: "How it collides, if the file says so: its `shape`, `size` or `mesh`, whether it is a `trigger`, and its `friction`, `restitution`, `group` and `mask`." },
              motion: { type: "object", description: "For one that moves by itself: its `mass`, the `center` of that, its `inertia`, `velocity` and `spin`." },
              joint: { type: "object", description: "What holds it to another node: the id of that as `to`, and the `limits` and `drives` of a `general` joint." },
            },
          },
        },
        animations: {
          type: "object",
          description: "The file's animations by name.",
          additionalProperties: { $ref: "#/$defs/_animation" },
        },
      },
    },
  };

  static schema: JexsNodeSchema = {
    parseGLB: {
      output: { $ref: "#/$defs/_scene" },
      markdownDescription: "Parses a binary GLB buffer. Returns the scene: its meshes, each once,\na flat node list, and its animations. Pass `name` for stable, human-readable mesh ids.",
      examples: [
        "{ \"$parseGLB\": { \"$var\": \"buf\" }, \"name\": \"duck\", \"$as\": \"scene\" }",
      ],
      siblings: {
        name: {
          type: "string",
          description: "Optional id prefix (default random).",
        },
      },
    },
    parseGLTF: {
      type: "object",
      output: { $ref: "#/$defs/_scene" },
      markdownDescription: "Parses pre-loaded glTF JSON + sibling buffers. Pass `buffers` as an array\n(matching `gltf.buffers[i]` order) or an object keyed by URI.",
      examples: [
        "{ \"$parseGLTF\": { \"json\": { \"$var\": \"json\" }, \"buffers\": [{ \"$var\": \"bin\" }] }, \"name\": \"duck\", \"$as\": \"scene\" }",
      ],
      siblings: {
        name: {
          type: "string",
          description: "Optional id prefix (default random).",
        },
        basePath: {
          type: "string",
          description: "Prefixed to the glTF's relative image URIs.",
        },
      },
    },
    meshRegister: {
      type: "string",
      output: "string",
      outputDescription: "The mesh's id.",
      markdownDescription: "Registers a parsed mesh in the entity store's `meshes` map. It replaces the one with the same id,\nfor the entities that use it too; registering the same data again does nothing. `glRegisterMesh` does this\nand uploads the geometry to the GPU. With a `scene` it takes everything in a file at once.",
      examples: [
        "{ \"$meshRegister\": \"boat\", \"scene\": { \"$parseGLB\": { \"$var\": \"buf\" } } }",
        "{ \"$foreach\": { \"$values\": { \"$var\": \"scene.meshes\" } }, \"item\": \"m\", \"do\": {\n    \"$meshRegister\": { \"$var\": \"m.id\" },\n    \"bounds\":    { \"$var\": \"m.bounds\" },\n    \"positions\": { \"$var\": \"m.positions\" },\n    \"normals\":   { \"$var\": \"m.normals\" },\n    \"uvs\":       { \"$var\": \"m.uvs\" },\n    \"indices\":   { \"$var\": \"m.indices\" },\n    \"material\":  { \"$var\": \"m.material\" }\n} }",
      ],
      ...MESH_INPUTS,
    },
    meshRemove: {
      type: "string",
      output: "null",
      markdownDescription: "Removes a mesh by its id, and frees its geometry and the pictures only it had on the GPU. Entities that still have it stay, but nothing is drawn for them until a mesh is registered under the id again.",
      examples: [
        "{ \"$meshRemove\": \"rock\" }",
      ],
      siblings: { store: STORE_SIBLING },
    },
  };

  async parseGLB(buf: unknown, { name }: Readonly<Record<string, unknown>>): Promise<unknown> {
    const { json, bin } = readGlb(toUint8(buf));
    await ensureMeshoptDecoder(json); // lazy-load the WASM decoder iff needed
    return parseGltfJson(json, [], bin, (name as string | undefined) ?? randomName());
  }

  async parseGLTF(arg: Record<string, unknown>, { name, basePath }: Readonly<Record<string, unknown>>): Promise<unknown> {
    const json = arg.json as Record<string, unknown>;
    if (!json) throw new Error("MeshNode parseGLTF: missing `json`");
    const buffers = (arg.buffers ?? []) as unknown[] | Record<string, unknown>;
    await ensureMeshoptDecoder(json); // lazy-load the WASM decoder iff needed
    return parseGltfJson(json, buffers, null, (name as string | undefined) ?? randomName(), basePath as string | undefined);
  }

  meshRegister(id: string, r: Readonly<Record<string, unknown>>, context: Context): unknown {
    registerMesh(EntityNode.getStore(context, r.store), id, r);
    return id;
  }

  meshRemove(id: string, { store }: Readonly<Record<string, unknown>>, context: Context): unknown {
    const from = EntityNode.getStore(context, store), known = from.meshes.get(id);
    if (known) changeMesh(from, id, known, null);
    return null;
  }
}

// A typed array built from a list converts each item as `Number` does, without `from`'s slow mapping path.
const floats = (v: unknown): Float32Array | undefined =>
  v instanceof Float32Array ? v : Array.isArray(v) ? new Float32Array(v) : undefined;

const indices = (v: unknown): Uint16Array | Uint32Array | undefined =>
  v instanceof Uint16Array || v instanceof Uint32Array ? v
    : Array.isArray(v) ? (v.some(i => Number(i) > 0xffff) ? new Uint32Array(v) : new Uint16Array(v))
    : undefined;

/** Whether two values of a mesh are the same, whichever objects they are in. */
function isSame(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  // Pictures can't be read right away: two of the same size and type, on the same geometry, are one that was parsed twice
  if (a instanceof Blob && b instanceof Blob) return a.size === b.size && a.type === b.type;
  if (ArrayBuffer.isView(a) && ArrayBuffer.isView(b)) {
    const x = a as unknown as ArrayLike<number>, y = b as unknown as ArrayLike<number>;
    if (a.constructor !== b.constructor || x.length !== y.length) return false;
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
    return true;
  }
  if (!isObject(a) && !Array.isArray(a) || !isObject(b) && !Array.isArray(b)) return false;
  const x = Object.entries(a), y = new Map(Object.entries(b));
  return x.length === y.size && x.every(([key, value]) => y.has(key) && isSame(value, y.get(key)));
}

/** What tells a list of numbers from others, but for one in 2^64. */
function hash(data: Float32Array | Uint16Array | Uint32Array): string {
  const { buffer, byteOffset, byteLength } = data;
  let bits: Uint32Array;
  // Read by four bytes, for which they have to start and end at a fourth
  if (byteOffset % 4 === 0 && byteLength % 4 === 0) bits = new Uint32Array(buffer, byteOffset, byteLength / 4);
  else {
    bits = new Uint32Array(Math.ceil(byteLength / 4));
    new Uint8Array(bits.buffer).set(new Uint8Array(buffer, byteOffset, byteLength));
  }
  let a = 0x9e3779b9 | 0, b = 0x85ebca6b | 0;
  for (let i = 0; i < bits.length; i++) {
    const word = bits[i] | 0;
    a = Math.imul(a ^ word, 0xcc9e2d51);
    a = a << 15 | a >>> 17;
    b = Math.imul(b ^ word, 0x1b873593);
    b = b << 13 | b >>> 19;
  }
  return `${data.constructor.name} ${data.length} ${a >>> 0} ${b >>> 0}`;
}

/** What tells the vertices and indices of a mesh from others, worked out once. */
function findPrint(entry: MeshEntry): string {
  const { positions, normals, uvs, indices, skin } = entry;
  return entry.print ??= [positions, normals, uvs, indices, skin?.follows?.indices, skin?.follows?.weights].map(data => data ? hash(data) : "").join(", ");
}

/** Let go of the vertices and indices of a mesh, which a renderer has now and gives the triangles of with `restore`. Those bodies collide as stay. */
export function releaseMesh(entry: MeshEntry, restore: NonNullable<MeshEntry["restore"]>): void {
  findPrint(entry);
  entry.restore = restore;
  entry.normals = entry.uvs = undefined;
  if (!entry.solid) entry.positions = entry.indices = undefined;
  if (entry.skin) entry.skin.follows = undefined;
}

/** Whether two meshes have the same vertices and indices. */
function isSameShape(a: MeshEntry, b: MeshEntry): boolean {
  // One that has a print may only have a part of them left
  if (a.print !== undefined || b.print !== undefined) return findPrint(a) === findPrint(b);
  return isSame([a.positions, a.normals, a.uvs, a.indices, a.skin?.follows], [b.positions, b.normals, b.uvs, b.indices, b.skin?.follows]);
}

/** Have a store hold the mesh these resolved siblings describe, in place of the one with its id unless that is the same. Gives the one it holds. */
export function registerMesh(store: EntityStore, id: string, r: Record<string, unknown>): MeshEntry {
  const known = store.meshes.get(id);
  const given = [isObject(r.scene) ? r.scene.animations : undefined, r.animations].filter(isObject);
  const animations = given.length > 0 ? readAnimations(Object.assign({}, ...given)) : undefined;
  if (known && r.positions == null && !isObject(r.scene)) {
    if (animations) changeAnimations(store, id, known, animations);
    return known;
  }
  const entry = isObject(r.scene) ? registerScene(store, id, r.scene, r.lod === true, r.node == null ? undefined : String(r.node)) : buildMeshEntry(r);
  entry.animations = animations;
  if (!known) {
    store.meshes.set(id, entry);
    fitAllParts(store, id);
    return entry;
  }
  const looks = ({ bounds, material, looks, lod, skin, parts, body }: MeshEntry) => [bounds, material, looks, lod, skin?.bones, skin?.inverseBind, parts, body];
  const hasSameMeshes = known.meshes?.size === entry.meshes?.size && [...entry.meshes ?? []].every(([mesh, of]) => known.meshes?.get(mesh) === of);
  if (hasSameMeshes && isSame(looks(known), looks(entry)) && isSameShape(known, entry)) {
    if (animations) changeAnimations(store, id, known, animations);
    return known;
  }

  changeMesh(store, id, known, entry);
  return entry;
}

/** Have a mesh have other animations. What plays goes on with the one of its name. */
function changeAnimations(store: EntityStore, id: string, entry: MeshEntry, animations: Record<string, MeshAnimation>): void {
  entry.animations = animations;
  fitAllParts(store, id);
  store.onChange?.();
}

/** Animations as they are played: their numbers in typed arrays, whether they came from a parser or were written. */
function readAnimations(given: Record<string, MeshAnimation>): Record<string, MeshAnimation> {
  return Object.fromEntries(Object.entries(given).map(([name, animation]) => {
    if (!Array.isArray(animation?.tracks)) throw new Error(`The animation '${name}' needs \`tracks\`, as \`$parseGLB\` gives them`);
    const tracks = animation.tracks.map(track => {
      const times = floats(track.times) ?? new Float32Array(0), values = floats(track.values) ?? new Float32Array(0);
      const needed = times.length * (track.path === "rotation" ? 4 : 3) * (track.interpolation === "CUBICSPLINE" ? 3 : 1);
      if (values.length < needed) throw new Error(`The animation '${name}' has too few \`values\` for the ${track.path} of '${track.bone}'`);
      return times === track.times && values === track.values ? track : { ...track, times, values };
    });
    if (animation.duration !== undefined && tracks.every((track, i) => track === animation.tracks[i])) return [name, animation];
    return [name, { duration: animation.duration ?? tracks.reduce((longest, { times }) => Math.max(longest, times[times.length - 1] ?? 0), 0), tracks }];
  }));
}

/**
 * Have a store hold the meshes of a parsed file under this id, and give the mesh that is all of it, or with `node`
 * all of the thing in it of that name: that thing's own place is then where the mesh is, whichever it has in the file.
 */
function registerScene(store: EntityStore, id: string, { meshes: found, nodes }: Record<string, unknown>, lod: boolean, node?: string): MeshEntry {
  if (!isObject(found) || !Array.isArray(nodes) || !isObject(nodes[0])) throw new Error("A mesh's `scene` needs `meshes` and `nodes`, as `$parseGLB` gives them");
  const all: NodeData[] = nodes, file = all[0].id, wanted = node === undefined ? file : `${file}/${node}`;
  let top = all.find(row => row.id === wanted);
  if (!top) throw new Error(`The scene has no node '${node}', only ${all.filter(row => row.parent === file).map(row => `'${row.id.slice(file.length + 1)}'`).join(", ")}`);
  const under = new Set([top.id]), rows = all.filter(row => row !== top && row.parent !== null && under.has(row.parent) && under.add(row.id));
  // What the only thing in a file is, the file is
  const inside = rows.filter(row => row.parent === top!.id);
  if (node === undefined && inside.length === 1 && inside[0].motion) {
    const { translation: t, rotation: q, scale: s, motion } = inside[0], { center: c } = motion;
    const turned = c && rotateVecByQuat(c[0] * s[0], c[1] * s[1], c[2] * s[2], ...q);
    top = { ...top, motion: { ...motion, center: turned && [t[0] + turned[0], t[1] + turned[1], t[2] + turned[2]] } };
  }
  const lead = top, only = node === undefined && inside.length === 1 ? inside[0] : undefined;

  const nameOf = (of: string) => of.startsWith(`${file}/`) ? of.slice(file.length + 1) : of;
  // The names in a file are all different, but a thing on its own has those it was given
  const names = new Map<string, string>(), taken = new Set<string>();
  for (const row of node === undefined ? [] : [lead, ...rows]) {
    const base = row.name ?? nameOf(row.id);
    let name = base;
    for (let i = 1; taken.has(name); i++) name = `${base}_${i}`;
    taken.add(name);
    names.set(row.id, name);
  }
  const callPart = (of: string) => names.get(of) ?? nameOf(of);
  const partOf = (of: string | null) => of === null || of === lead.id ? null : callPart(of);
  const drawn = new Set([...rows, lead].flatMap(row => [row.mesh, row.collider?.mesh].filter(mesh => mesh != null)));
  // On its own, a mesh is called what the first part that has it is
  const holders = new Map([lead, ...rows].reverse().flatMap(row => node !== undefined && row.mesh ? [[row.mesh, callPart(row.id)]] : []));
  const isPlain = node !== undefined && !!lead.mesh && !lead.skeleton && rows.length === 0;
  const callMesh = (mesh: string) => isPlain && mesh === lead.mesh ? id : `${id}/${holders.get(mesh) ?? nameOf(mesh)}`;
  const meshes = new Map(Object.entries(found).filter(([mesh, data]) => isObject(data) && (node === undefined || (drawn.has(mesh) && callMesh(mesh) !== id))).map(([mesh, data]) => {
    const own = callMesh(mesh);
    return [own, registerMesh(store, own, { lod, ...data as object })] as const;
  }));
  const colliderOf = ({ collider }: NodeData) => collider && (collider.mesh ? { ...collider, mesh: callMesh(collider.mesh) } : collider);
  if (isPlain && lead.mesh) {
    // It is one mesh, so an entity with it is drawn itself
    const given = found[lead.mesh] as object, { collider, motion } = lead, own = buildMeshEntry({ lod, ...given });
    if (collider?.mesh === lead.mesh) own.solid = true;
    for (const mesh of meshes.values()) mesh.solid = true;
    return { ...own, body: collider || motion ? { collider: colliderOf(lead), motion, joints: [] } : undefined, meshes: meshes.size > 0 ? meshes : undefined };
  }
  const parts = rows.map((row): Part => ({
    name: callPart(row.id), parent: partOf(row.parent), translation: row.translation, rotation: row.rotation, scale: row.scale,
    ...row.mesh ? { mesh: callMesh(row.mesh), bends: row.skeleton !== undefined } : {},
    ...row.collider ? { collider: colliderOf(row) } : {},
    ...row.motion && row !== only ? { motion: row.motion } : {},
  }));
  // The mesh of the thing itself is a part too, as the entity that has all of it isn't drawn
  if (lead.mesh) parts.unshift({ name: callPart(lead.id), parent: null, translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1], mesh: callMesh(lead.mesh), bends: lead.skeleton !== undefined });

  const joints = [lead, ...rows].flatMap(({ id: from, joint }): ModelJoint[] => {
    // One to something else in the file is nothing to a part of it
    if (!joint || (joint.to !== null && !under.has(joint.to))) return [];
    return [{ ...joint, from: partOf(from), to: partOf(joint.to) }];
  });
  for (const { collider } of [lead, ...rows]) if (collider?.mesh) meshes.get(callMesh(collider.mesh))!.solid = true;
  const solid = joints.length > 0 || lead.collider !== undefined || lead.motion !== undefined || parts.some(({ collider, motion }) => collider || motion);
  const body: ModelBody | undefined = solid ? { collider: colliderOf(lead), motion: lead.motion, joints } : undefined;
  return { bounds: measureParts(store, parts), parts, body, meshes, restore: () => mergeParts(store, parts) };
}

/** Have a mesh of a store be another, or none. */
function changeMesh(store: EntityStore, id: string, old: MeshEntry, entry: MeshEntry | null): void {
  // What rests against it may have nothing under it anymore, or be inside it
  const having: number[] = [];
  for (let slot = 0; slot < store.count; slot++) if (store.meta[slot]?.meshId === id) having.push(slot);
  for (const slot of having) wakeAround(store, slot);
  if (entry) store.meshes.set(id, entry);
  else store.meshes.delete(id);
  for (const slot of having) wakeAround(store, slot);
  if (having.length > 0) fitAllParts(store, id);
  for (const mesh of old.meshes?.keys() ?? []) {
    const gone = entry?.meshes?.has(mesh) ? undefined : store.meshes.get(mesh);
    if (gone) changeMesh(store, mesh, gone, null);
  }
  store.onMeshReplaced?.(entry, old);
  store.onChange?.();
}

/**
 * The mesh `meshRegister`'s resolved siblings describe, its vertex data in the
 * typed arrays GL uploads, whether they came from a parser or were written as
 * arrays of numbers.
 */
export function buildMeshEntry(r: Record<string, unknown>): MeshEntry {
  const positions = floats(r.positions);
  if (!positions?.length) throw new Error("A mesh needs `positions`, three numbers for each of its vertices");
  return {
    bounds: r.bounds as Bounds | undefined ?? computeBounds(positions),
    positions,
    normals: floats(r.normals),
    uvs: floats(r.uvs),
    indices: indices(r.indices),
    skin: isObject(r.skin) ? readSkin(r.skin, positions) : undefined,
    looks: isObject(r.looks) ? r.looks : undefined,
    material: r.material as MeshMaterial | undefined,
    lod: Array.isArray(r.lod) ? readVersions(r.lod) : r.lod === true,
  };
}

/** The skeleton of a mesh with these vertices. */
function readSkin(r: Record<string, unknown>, positions: Float32Array): EntrySkin {
  const bones = r.bones as Bone[], weights = floats(r.weights), followed = indices(r.indices), needed = positions.length / 3 * 4;
  if (!Array.isArray(bones) || weights?.length !== needed || followed?.length !== needed) {
    throw new Error("A mesh's `skin` needs `bones`, and `indices` and `weights` with four numbers for each of its vertices");
  }
  const follows = { indices: Uint16Array.from(followed), weights };
  if (follows.indices.some(bone => bone >= bones.length)) throw new Error("A mesh's `skin` has `indices` over the number of its `bones`");
  const inverseBind = floats(r.inverseBind) ?? Float32Array.from({ length: bones.length * 16 }, (_, i) => i % 16 % 5 === 0 ? 1 : 0);
  return { bones, inverseBind, follows, boxes: makeBoxes(positions, { bones, inverseBind, ...follows }) };
}

/** The versions of a mesh that are given for it, the one for where it is tallest first. */
function readVersions(list: unknown[]): MeshVersion[] {
  return list.filter(isObject).map(({ mesh, below }) => ({ mesh: String(mesh), below: Number(below) })).sort((a, b) => b.below - a.below);
}

