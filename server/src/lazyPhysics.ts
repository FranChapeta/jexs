import type { Resolver } from "@jexs/core";
import { makePhysicsWorker } from "./physicsWorker.js";

/** Every op of the physics nodes: one left out finds no handler when it is the first one called. */
export const PHYSICS_OPS = [
  "entityInit", "entityAdd", "entityRemove", "entityMove", "entityUpdate",
  "entityClear", "entityList", "entityNearest", "entityGet",
  "physicsInit", "physicsPause", "physicsResume", "physicsDestroy", "physicsApply", "physicsStep",
  "physicsRaycast", "physicsOverlap",
  "collisionOn", "collisionOff",
  "jointAdd", "jointUpdate", "jointRemove",
  "parseGLB", "parseGLTF", "meshRegister", "meshRemove",
];

async function loadPhysics(resolver: Resolver): Promise<void> {
  const { EntityNode, PhysicsNode, CollisionNode, JointNode, MeshNode } = await import("@jexs/physics").catch((err: unknown) => {
    throw new Error(`entity, physics, collision, joint and mesh expressions require "@jexs/physics", which is not installed. Run: npm i @jexs/physics`, { cause: err });
  });
  for (const node of [new EntityNode(), new PhysicsNode(makePhysicsWorker), new CollisionNode(), new JointNode(), new MeshNode()]) resolver.registerNode(node);
}

/**
 * Have a resolver load the nodes of `@jexs/physics`, an optional peer, the first time one of their ops
 * runs. The CLI and the `thread` worker do. An Electron main process doesn't: there these ops are the page's.
 */
export function registerLazyPhysics(resolver: Resolver): void {
  resolver.registerLazy(PHYSICS_OPS, loadPhysics);
}
