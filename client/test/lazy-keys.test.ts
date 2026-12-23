import { test } from "node:test";
import assert from "node:assert/strict";
import { WorkerNode, type Node } from "@jexs/core";
import { EntityNode, PhysicsNode, CollisionNode, JointNode, MeshNode } from "@jexs/physics";
import { GlNode } from "@jexs/gl";
import { lazyGroups } from "../src/registerNodes.js";
import { WsNode } from "../src/nodes/Ws.js";
import { PushNode } from "../src/nodes/Push.js";
import { WebRTCNode } from "../src/nodes/WebRTC.js";
import { GamepadNode } from "../src/nodes/Gamepad.js";
import { PermissionNode } from "../src/nodes/Permission.js";
import { DevicesNode } from "../src/nodes/Devices.js";
import { MediaNode } from "../src/nodes/Media.js";

type NodeClass = { name: string; schema: Record<string, unknown> } & (abstract new (...args: never[]) => Node);

const WORKER_SAFE: NodeClass[] = [EntityNode, PhysicsNode, CollisionNode, JointNode, MeshNode];
const PAGE_ONLY: NodeClass[] = [WorkerNode, WsNode, PushNode, WebRTCNode, GamepadNode, PermissionNode, DevicesNode, MediaNode, GlNode];

const listOps = (classes: NodeClass[]) => classes.flatMap((cls) => Object.keys(cls.schema)).sort();

/** Every op a lazily loaded node declares must be a lazy key, or the first call to
 *  it finds no handler: the module only loads once one of its keys is seen. */
test("the lazy groups list every op of their nodes", () => {
  assert.deepEqual(lazyGroups.flatMap((group) => group.ops).sort(), listOps([...WORKER_SAFE, ...PAGE_ONLY]));
});

test("only the nodes that need no DOM load in the resolver worker", () => {
  assert.deepEqual(lazyGroups.filter((group) => group.worker).flatMap((group) => group.ops).sort(), listOps(WORKER_SAFE));
});
