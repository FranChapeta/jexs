/**
 * What a glTF file says about how its things collide, by the extensions `KHR_implicit_shapes` and
 * `KHR_physics_rigid_bodies`. Neither is final: a change of either is a change here and nowhere else.
 */
import { isObject } from "@jexs/core";
import type { Collider, ModelJoint, Motion } from "./Mesh.js";
import { checkAxes, type JointDrive, type JointLimit } from "./jointRows.js";

type Json = Record<string, unknown>;

const SHAPES = "KHR_implicit_shapes", BODIES = "KHR_physics_rigid_bodies";
const DEGREES = 180 / Math.PI;

/** What a node has of it. A joint names the node it holds this one's body to by that one's index. */
export interface NodePhysics { collider?: Collider; motion?: Motion; joint?: Omit<ModelJoint, "from" | "to"> & { to: number } }

const extensionOf = (of: Json, name: string): Json => {
  const all = of.extensions, found = isObject(all) ? all[name] : undefined;
  return isObject(found) ? found : {};
};
const listOf = (value: unknown): Json[] => Array.isArray(value) ? value.filter(isObject) : [];
const numberOr = <T>(value: unknown, or: T): number | T => typeof value === "number" ? value : or;
const vectorOf = (value: unknown): [number, number, number] | undefined => Array.isArray(value) && value.length === 3 ? [Number(value[0]), Number(value[1]), Number(value[2])] : undefined;

/** What each node of a file has of it, by the node's index. `meshOf` gives the id of the one mesh that is all of a glTF mesh. */
export function readPhysics(json: Json, nodeName: (node: number) => string, meshOf: (mesh: number) => string): Map<number, NodePhysics> {
  const found = new Map<number, NodePhysics>();
  const shapes = listOf(extensionOf(json, SHAPES).shapes), rigid = extensionOf(json, BODIES);
  const materials = listOf(rigid.physicsMaterials), filters = listOf(rigid.collisionFilters), joints = listOf(rigid.physicsJoints ?? rigid.joints);

  listOf(json.nodes).forEach((node, index) => {
    const own = extensionOf(node, BODIES);
    const { collider, trigger, motion, joint } = own;
    if (!collider && !trigger && !motion && !joint) return;
    const fail = (why: string): never => { throw new Error(`The node '${nodeName(index)}' ${why}`); };
    const physics: NodePhysics = {};

    if (isObject(collider) && isObject(trigger)) fail("has both a `collider` and a `trigger`: put one of them on a node below it");
    const solid = isObject(collider) ? collider : isObject(trigger) ? trigger : undefined;
    // A trigger of several nodes is each of those
    if (solid && !(solid === trigger && Array.isArray(solid.nodes))) {
      // Files from before the shape was in a `geometry` have it here
      const { shape, mesh, convexHull } = isObject(solid.geometry) ? solid.geometry : solid;
      const made: Collider = typeof mesh === "number" ? { shape: "mesh", mesh: meshOf(mesh) }
        : typeof shape === "number" && shapes[shape] ? readShape(shapes[shape], fail)
        : fail("collides as a shape or a mesh that the file doesn't have");
      if (convexHull === true && made.shape === "mesh") fail("collides as the hull around a mesh (`convexHull`), which isn't supported: give it a shape, or the triangles of a simple mesh");
      if (solid === trigger) made.trigger = true;
      const material = typeof solid.physicsMaterial === "number" ? materials[solid.physicsMaterial] : undefined;
      if (material) {
        made.friction = numberOr(material.dynamicFriction, 0.6);
        made.restitution = numberOr(material.restitution, 0);
      }
      const filter = typeof solid.collisionFilter === "number" ? filters[solid.collisionFilter] : undefined;
      if (filter) {
        if (filter.notCollideWithSystems) fail("collides with all but some systems (`notCollideWithSystems`), which isn't supported: name those it does collide with in `collideWithSystems`");
        const systems = filter.collisionSystems, others = filter.collideWithSystems;
        if (Array.isArray(systems) && systems.length > 1) fail("is in several collision systems, where a body has one group");
        if (Array.isArray(systems) && systems.length === 1) made.group = String(systems[0]);
        if (Array.isArray(others)) made.mask = others.map(String);
      }
      physics.collider = made;
    }

    if (isObject(motion)) {
      if (numberOr(motion.gravityFactor, 1) !== 1) fail("has a `gravityFactor`, which isn't supported: give the entity an acceleration, `ax`, `ay` and `az`");
      const diagonal = vectorOf(motion.inertiaDiagonal), turn = motion.inertiaOrientation;
      physics.motion = {
        mass: numberOr(motion.mass, undefined), center: vectorOf(motion.centerOfMass), inertia: diagonal,
        inertiaTurn: diagonal && Array.isArray(turn) && turn.length === 4 ? [turn[0], turn[1], turn[2], turn[3]] : undefined,
        velocity: vectorOf(motion.linearVelocity), spin: vectorOf(motion.angularVelocity)?.map(w => w * DEGREES) as Motion["spin"],
        fixed: motion.isKinematic === true || undefined,
      };
    }

    if (isObject(joint)) {
      const kind = typeof joint.joint === "number" ? joints[joint.joint] : undefined;
      if (!kind || typeof joint.connectedNode !== "number") return fail("has a `joint` without a `connectedNode`, or one that the file doesn't have");
      const limits = listOf(kind.limits).map(readLimit), drives = listOf(kind.drives).map(readDrive);
      // A range over several axes at once, as a cone, would be read as one for each
      try { checkAxes(limits, drives); } catch (error) { fail(`has a \`joint\` that isn't supported. ${error instanceof Error ? error.message : error}`); }
      physics.joint = { to: joint.connectedNode, collide: joint.enableCollision === true, limits, drives };
    }
    found.set(index, physics);
  });
  return found;
}

/** A shape, its size along x, y and z. Those that are round about an axis stand along y. */
function readShape(shape: Json, fail: (why: string) => never): Collider {
  const { type } = shape, own = isObject(shape[String(type)]) ? shape[String(type)] as Json : {};
  switch (type) {
    case "box": return { shape: "box", size: vectorOf(own.size) ?? [1, 1, 1] };
    case "sphere": {
      const across = 2 * numberOr(own.radius, 0.5);
      return { shape: "sphere", size: [across, across, across] };
    }
    case "cylinder": case "capsule": {
      const top = numberOr(own.radiusTop, 0.25), bottom = numberOr(own.radiusBottom, 0.25), height = numberOr(own.height, 0.5), across = 2 * Math.max(top, bottom);
      if (type === "cylinder" && top === 0 && bottom > 0) return { shape: "cone", size: [across, height, across] };
      if (top !== bottom) return fail(`collides as a ${type} that isn't as wide at both ends, which isn't supported`);
      // The height of a capsule is that of its straight part
      return { shape: type, size: [across, type === "capsule" ? height + across : height, across] };
    }
    default: return fail(`collides as a shape of the type ${JSON.stringify(type)}, which isn't supported`);
  }
}

const axesOf = (axes: unknown): number[] | undefined => Array.isArray(axes) ? axes.map(Number) : undefined;
const given = <T extends object>(of: T): T => Object.fromEntries(Object.entries(of).filter(([, value]) => value !== undefined)) as T;

/** Angles are radians in a file and degrees here. */
function readLimit(limit: Json): JointLimit {
  const linearAxes = axesOf(limit.linearAxes), angularAxes = axesOf(limit.angularAxes), unit = angularAxes ? DEGREES : 1;
  const end = (value: unknown) => typeof value === "number" ? value * unit : undefined;
  return given({ linearAxes, angularAxes, min: end(limit.min), max: end(limit.max), stiffness: numberOr(limit.stiffness, undefined), damping: numberOr(limit.damping, undefined) });
}

function readDrive(drive: Json): JointDrive {
  const type = drive.type === "angular" ? "angular" : "linear", unit = type === "angular" ? DEGREES : 1;
  const target = (value: unknown) => typeof value === "number" ? value * unit : undefined;
  return given({
    type, axis: Number(drive.axis), mode: drive.mode === "acceleration" ? "acceleration" : "force",
    maxForce: numberOr(drive.maxForce, undefined), positionTarget: target(drive.positionTarget), velocityTarget: target(drive.velocityTarget),
    stiffness: numberOr(drive.stiffness, undefined), damping: numberOr(drive.damping, undefined),
  } as const);
}
