// ── Entity Store ──
export {
  EntityStore, type EntityMeta, type OutlineLook,
  ENTITY_TYPES, type EntityType,
  BLEND_MODES, type BlendMode,
  STRIDE, LOCAL, FIELD_OFFSETS,
  F_TX, F_TY, F_TZ, F_FLAGS,
  F_QX, F_QY, F_QZ, F_QW,
  F_SX, F_SY, F_SZ, F_OPACITY,
  F_CR, F_CG, F_CB, F_CA,
  F_U, F_V, F_UW, F_UH,
  F_PX, F_PY, F_PZ, F_BONE, F_PQX,
  MOTION, MOTION_OFFSETS,
  M_VX, M_VY, M_VZ,
  M_AX, M_AY, M_AZ,
  M_WX, M_WY, M_WZ,
  M_MASS, M_INV_MASS, M_RESTITUTION, M_FRICTION, M_DAMPING, M_MOVE_X, M_MOVE_Y, M_MOVE_Z,
  FLAG_VISIBLE, FLAG_PHYSICS, FLAG_FIXED, FLAG_POOLED, FLAG_SLEEPING, FLAG_TRIGGER, FLAG_CCD, FLAG_PINNED, FLAG_FIXED_ROTATION, FLAG_HIDDEN,
  FLAG_ORIGIN, FLAG_EMISSIVE, FLAG_BILLBOARD,
  SHAPE_RECT, SHAPE_CIRCLE, SHAPE_RAMP, SHAPE_MESH, SHAPE_SPHERE, SHAPE_CONE, SHAPE_CAPSULE, SHAPE_NONE, MAX_GROUPS,
} from "./EntityStore.js";
export { sortSlots } from "./sortSlots.js";

// ── Entity Node ──
export { EntityNode, STORE_SIBLING, SHARED_SIBLING, resolveRotation } from "./nodes/EntityNode.js";

// ── Mesh Import (GLB / GLTF) ──
export { MeshNode, MESH_INPUTS, buildMeshEntry, registerMesh, releaseMesh, setMeshoptLoader, type MeshoptDecoder } from "./nodes/MeshNode.js";
export type {
  Bounds, TextureWrap, MeshMaterial, MeshData, MeshSkin, MeshAnimation, Bone, Part, EntrySkin, NodeData, Scene, MeshEntry, Triangles, BVH,
} from "./Mesh.js";
export {
  buildBvh, queryAabb, raycastBvh, rayTriangle, readTriangle, computeBounds,
} from "./Bvh.js";

// ── Skeletons ──
export { findPose, findPosedBounds, bendMatrices, type Pose } from "./skeleton.js";

// ── Animations ──
export { playAnimations } from "./animate.js";

// ── Physics ──
export {
  PhysicsNode, CollisionNode, JointNode,
  physicsStep, applyImpulse, wakeBody,
  type Contact, type PhysicsConfig, type Constraint, type ConstraintType,
  FIXED_DT,
} from "./nodes/Physics.js";

// ── Raycast ──
export { rayAABB, rayEntity, raycastStore, type RayHit } from "./Raycast.js";
export { raycastBodies, overlapBodies, type Overlap } from "./bodyTree.js";

// ── Physics on a worker: what `runJobs` of @jexs/core does there ──
export { physicsJob } from "./workerPhysics.js";
