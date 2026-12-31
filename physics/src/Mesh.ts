/**
 * Mesh types for imported geometry (GLB / GLTF).
 *
 * The parser (MeshNode) produces transient `MeshData` and `Scene`. The `meshRegister`
 * step consumes them into `MeshEntry` records stored in `EntityStore.meshes` keyed by id.
 * One entry holds whatever is needed by each consumer:
 *  - `gpu` is set by GL when uploaded as VBO/IBO (opaque handle, type-erased here so
 *     the physics package stays env-agnostic).
 *  - `bvh` + `positions` + `indices` are kept when the mesh is used for collision.
 */

import type { JointDrive, JointLimit } from "./jointRows.js";

export interface Bounds {
  min: [number, number, number];
  max: [number, number, number];
}

/** How a texture goes on past its edges. */
export type TextureWrap = "repeat" | "clamp" | "mirror";

/** Its textures are URLs, or the images themselves when they come inside the file. */
export interface MeshMaterial {
  baseColorUri?: string | Blob;
  normalUri?: string | Blob;
  /** How strongly the normal map perturbs the surface: 1 when absent. */
  normalScale?: number;
  /** How rough the surface is in its green, and how metallic in its blue. Multiplied by the two factors, 1 each when absent. */
  metallicRoughnessUri?: string | Blob;
  /** From 0 for a mirror to 1 for chalk. As the scene's `shininess` says when absent and there is no texture of it. */
  roughnessFactor?: number;
  /** From 0 to 1 for bare metal. 0 when absent and there is no texture of it. */
  metallicFactor?: number;
  occlusionUri?: string | Blob;
  emissiveUri?: string | Blob;
  /** The light it gives off, in linear light: over 1 for a strong one. White when absent and there is an `emissiveUri`. */
  emissiveFactor?: [number, number, number];
  /** In linear light, as glTF has it. */
  baseColorFactor?: [number, number, number, number];
  /** What of its base color texture is less solid than this isn't there, and the rest is solid: all of it at 0. As see-through as the texture is when absent. */
  alphaCutoff?: number;
  /** Whether the back of its triangles is drawn too. */
  doubleSided?: boolean;
  /** Along u and v. Both repeat when absent. */
  wrap?: [TextureWrap, TextureWrap];
  /** False for hard pixels. */
  linear?: boolean;
}

/** What a node of a model collides as, around its own origin. */
export interface Collider {
  shape: "box" | "sphere" | "cylinder" | "capsule" | "cone" | "mesh";
  /** How large it is along the node's x, y and z. A cylinder, a capsule and a cone stand along y, as those of a glTF file do. */
  size?: [number, number, number];
  /** For `mesh`, the id of the one whose triangles it is. */
  mesh?: string;
  /** Whether it only tells of what is in it. */
  trigger?: boolean;
  /** As those of an entity, which it has from that when they are left out. */
  friction?: number;
  restitution?: number;
  group?: string;
  mask?: string[];
}

/** How a node of a model moves by itself. */
export interface Motion {
  mass?: number;
  /** The center of its mass, from its origin. Worked out from what it collides as when left out, as are the two below. */
  center?: [number, number, number];
  /** How hard it is to turn about each of its axes, or those turned by `inertiaTurn`. */
  inertia?: [number, number, number];
  inertiaTurn?: [number, number, number, number];
  velocity?: [number, number, number];
  /** In degrees a second. */
  spin?: [number, number, number];
  fixed?: boolean;
}

/** What holds the body one node of a model is of to that of another. Their places are where. */
export interface ModelJoint {
  /** The names of the two parts, or null for the model itself. */
  from: string | null;
  to: string | null;
  limits: JointLimit[];
  drives: JointDrive[];
  collide: boolean;
}

/** How a model collides: as what its own origin has, its parts, and what holds those together. */
export interface ModelBody { collider?: Collider; motion?: Motion; joints: ModelJoint[] }

/** A bone at rest, relative to the one it is on. */
export interface Bone {
  name: string;
  /** The name of that one, or null at the top. */
  parent: string | null;
  translation: [number, number, number];
  rotation: [number, number, number, number]; // quaternion [qx, qy, qz, qw]
  scale: [number, number, number];
}

/** What a mesh is made of when it is a whole file: a bone, or another node of it. */
export interface Part extends Bone {
  /** The id of the mesh it is drawn as, if it is. */
  mesh?: string;
  /** Whether that follows the bones among the parts. */
  bends?: boolean;
  collider?: Collider;
  /** Set for one that is a body of its own, and isn't carried by what it is on. */
  motion?: Motion;
}

/** The skeleton a mesh bends with. */
export interface MeshSkin {
  /** Parents before their children. */
  bones: Bone[];
  /** For each bone, the matrix that undoes its place when the mesh was made: 16 numbers, column by column. */
  inverseBind: Float32Array;
  /** The four bones each vertex follows. */
  indices: Uint16Array;
  /** How much it follows each, adding up to 1. */
  weights: Float32Array;
}

/** A recorded movement, for any skeleton with bones of these names. */
export interface MeshAnimation {
  /** In seconds. */
  duration: number;
  tracks: {
    bone: string;
    path: "translation" | "rotation" | "scale";
    interpolation: "LINEAR" | "STEP" | "CUBICSPLINE";
    /** When it has each value, in seconds. */
    times: Float32Array;
    /** Three numbers for each time, or four for a rotation, and for a curve thrice as many: the slope before, the value, and the slope after. */
    values: Float32Array;
  }[];
}

/** Transient parser output for a single primitive. Consumed by `meshRegister`. */
export interface MeshData {
  id: string;
  positions: Float32Array;
  normals?: Float32Array;
  uvs?: Float32Array;
  indices?: Uint16Array | Uint32Array;
  bounds: Bounds;
  material?: MeshMaterial;
  skin?: MeshSkin;
}

/**
 * One row to be fed into `entityAdd`. The parser emits one row per draw call:
 *  - A glTF node with 0 primitives → 1 pivot row.
 *  - A glTF node with 1 primitive → 1 mesh row.
 *  - A glTF node with N>1 primitives → 1 pivot row + N mesh rows parented to it.
 *  - A glTF node whose mesh bends → 1 mesh row per primitive on the first row, with no transform,
 *    as its bones have all of it. And 1 pivot row when something is attached to it.
 *
 * Rows are emitted parents-first, so a single `foreach scene.nodes → entityAdd`
 * works without recursion. The first is a pivot for all of the file, with the name it was parsed with.
 * Each other id is that name and the node's.
 */
export interface NodeData {
  id: string;
  /** The row it is attached to, or null for the first. */
  parent: string | null;
  type: "mesh" | "pivot";
  /** Local-space transform (relative to parent). */
  translation: [number, number, number];
  rotation: [number, number, number, number]; // quaternion [qx, qy, qz, qw]
  scale: [number, number, number];
  /** Mesh id to draw. Null for pivots. */
  mesh: string | null;
  /** For a mesh that bends, the row that its bones are named after: the first. */
  skeleton?: string;
  /** What the file calls it, which others in it may be called too. */
  name?: string;
  /** How it collides, moves and is held to another row, when the file says so. */
  collider?: Collider;
  motion?: Motion;
  joint?: Omit<ModelJoint, "from">;
}

/** Top-level parser output. */
export interface Scene {
  meshes: Record<string, MeshData>;
  nodes: NodeData[];
  /** By name. */
  animations: Record<string, MeshAnimation>;
}

/** Flat-array BVH over triangles. See physics/src/Bvh.ts for builder + traversal. */
/** The triangles of a mesh: where its corners are, three numbers each, and which make up each triangle, or every three in a row. */
export interface Triangles {
  positions: Float32Array;
  indices?: Uint16Array | Uint32Array | null;
  /** For a mesh that bends, the bones each corner follows. */
  follows?: Pick<MeshSkin, "indices" | "weights">;
}

/** A tree of the triangles of a mesh, which it holds. */
export interface BVH extends Triangles {
  /** Per-node AABB min (3 floats per node). */
  min: Float32Array;
  /** Per-node AABB max (3 floats per node). */
  max: Float32Array;
  /** For inner nodes: index of left child (right = left+1). For leaves: -1. */
  left: Int32Array;
  /** For leaves: start index into `triIndices`. For inner nodes: 0. */
  start: Int32Array;
  /** For leaves: triangle count. For inner nodes: 0. */
  count: Int32Array;
  /** Triangle indices in BVH order. Each entry = triangle index in `indices` (3 vertex indices per triangle). */
  triIndices: Uint32Array;
  /** Total node count. */
  nodeCount: number;
}

/** The skeleton of a registered mesh. */
export interface EntrySkin extends Pick<MeshSkin, "bones" | "inverseBind"> {
  /** The bones each vertex follows. Absent once a renderer has them, as the vertices are. */
  follows?: Pick<MeshSkin, "indices" | "weights">;
  /** The box around what follows each bone, see `makeBoxes`. */
  boxes: Float32Array;
  /** What a renderer gave back, for rays. */
  triangles?: Triangles;
}

/** Another registered mesh that one is drawn as where it is small. */
export interface MeshVersion {
  mesh: string;
  /** How tall the mesh is on the screen where this starts, as a part of the view's height. */
  below: number;
}

/** A registered mesh in `EntityStore.meshes`. */
export interface MeshEntry {
  bounds: Bounds;
  /** Three numbers per vertex. This and the three below are absent once a renderer has them and gives them back with `restore`, but for the triangles of one that is `solid`. */
  positions?: Float32Array;
  /** Per-vertex normals. Kept for GL upload; not needed by physics narrow-phase. */
  normals?: Float32Array;
  /** Per-vertex texture coords. Kept for GL upload. */
  uvs?: Float32Array;
  /** Triangle indices. If absent, positions are non-indexed (every 3 verts = 1 triangle). */
  indices?: Uint16Array | Uint32Array;
  /** Gives the triangles back from where a renderer has them, or null if it no longer does. It takes a while. */
  restore?: () => Triangles | null;
  /** Whether a body collides as its triangles, which are kept then: a step can't wait for a renderer to give them back. */
  solid?: boolean;
  /** What tells its vertices and indices from others once they are let go of. */
  print?: string;
  /** Built lazily for collision; shared across all entities referencing this id. */
  bvh?: BVH;
  /**
   * Shortest triangle edge length in mesh-local space. Cached during BVH build.
   * Used by Physics.ts to decide when a dynamic body is moving fast enough relative
   * to mesh features that the dynamic-vs-mesh narrowphase needs sub-stepping to
   * avoid tunneling. Undefined until BVH is built.
   */
  minTriEdge?: number;
  /** The skeleton it bends with, if it does. */
  skin?: EntrySkin;
  /** What an entity with it can play, by name. */
  animations?: Record<string, MeshAnimation>;
  /** For the mesh of a whole file, what an entity with it gets. It has no vertices, and `restore` puts those of its parts together. */
  parts?: Part[];
  /** How such a mesh collides, if its file says so. */
  body?: ModelBody;
  /** The meshes that came with that, by id. */
  meshes?: Map<string, MeshEntry>;
  /** Cached material URIs (same shape as MeshData.material). */
  material?: MeshMaterial;
  /** How it looks as a part of a whole file, whatever the entity that has that looks like, by the names an entity is given these with. */
  looks?: Record<string, unknown>;
  /** Whether a renderer is to draw simpler versions of it where it is small, or which, the finest first. */
  lod?: boolean | MeshVersion[];
  /**
   * GPU upload handle (set by GL during meshRegister).
   * Type-erased here so this file stays env-agnostic; gl/src/gl/types.ts defines `GpuMesh`
   * and casts on read/write.
   */
  gpu?: unknown;
}
