import { WorkerNode, type Resolver } from "@jexs/core";
import { makeModuleWorker } from "./makeWorker.js";
import { audioWorkletUrl } from "./audio/worklet/load.js";
import { bridgeEvent, type BridgeSend, type BridgeStart } from "./events.js";

/**
 * Rethrow a failed optional-package import with something the author can act on.
 *
 * `@jexs/physics` and `@jexs/gl` are OPTIONAL peers: an app that renders forms
 * and lists should not have to install a physics engine and a WebGL renderer to
 * bundle. The `.catch()` has to sit syntactically on the `import()` for that to
 * work — esbuild only downgrades an unresolved dynamic import from a build error
 * to a warning when it can see the rejection is handled, and it cannot see
 * through a wrapper function.
 *
 * Failing loudly HERE is right, though: reaching this handler means a template
 * actually used one of these ops, so the package is genuinely needed and silence
 * would leave the op mysteriously inert.
 */
function missingPackage(pkg: string, needed: string): (err: unknown) => never {
  return (err: unknown) => {
    throw new Error(
      `${needed} require "${pkg}", which is not installed. Run: npm i ${pkg}`,
      { cause: err },
    );
  };
}

/** Registers the physics nodes in a resolver, once: the physics ops load them,
 *  and so does `glInit`, whose canvas keeps its entities in an EntityNode store.
 *  The check runs after the import, so two loads under way at once register
 *  one EntityNode, and with it one set of stores. */
function loadPhysics(r: Resolver): Promise<void> {
  return import("@jexs/physics").catch(
    missingPackage("@jexs/physics", "entity, physics, collision, joint and mesh ops"),
  ).then((physics) =>
    // After the package's own import, so a missing package fails with the
    // message above rather than on the worker module's import of it.
    import("./physicsWorker.js").then(({ url }) => ({ ...physics, workerUrl: url })),
  ).then(({ EntityNode, PhysicsNode, CollisionNode, JointNode, MeshNode, workerUrl }) => {
    if (r.getNode("entityInit")) return;
    r.registerNode(new EntityNode());
    // Off-thread physics when shared:true: the node gets the env worker
    // constructor. The worker starts when the first shared world registers.
    r.registerNode(new PhysicsNode(makeModuleWorker(workerUrl)));
    r.registerNode(new CollisionNode());
    r.registerNode(new JointNode());
    r.registerNode(new MeshNode());
  });
}

/** Nodes that load together, the first time one of their ops runs. */
interface LazyGroup {
  /** Every op the nodes declare: one left out finds no handler when it is the
   *  first one called (`test/lazy-keys.test.ts` holds these to the schemas). */
  ops: string[];
  /** What `load` imports, each written as its `import()` writes it: `jexs bundle`
   *  finds their chunks by these names, for `$listen`'s `preload`. */
  modules: string[];
  /** Imports the nodes and registers them in the resolver that asked for them. */
  load: (resolver: Resolver) => Promise<void>;
  /** Whether they run on a worker thread too, needing no DOM. */
  worker?: boolean;
}

/** What `loadPhysics` imports. */
const PHYSICS_MODULES = ["@jexs/physics", "./physicsWorker.js"];

/**
 * The nodes loaded on first use. The page hands every group to its resolver's
 * `registerLazy`, the resolver worker those marked `worker`, and `jexs bundle`
 * records the chunks each one's ops need.
 *
 * The scripts started by URL (the workers, the audio worklet) are found by
 * `import()`ing their modules, which export their own URLs, so they need no base
 * URL.
 */
export const lazyGroups: readonly LazyGroup[] = [
  {
    ops: ["entityInit", "entityAdd", "entityRemove", "entityMove", "entityUpdate",
      "entityClear", "entityList", "entityNearest", "entityGet",
      "physicsInit", "physicsPause", "physicsResume", "physicsDestroy", "physicsApply", "physicsStep",
      "physicsRaycast", "physicsOverlap",
      "collisionOn", "collisionOff",
      "jointAdd", "jointUpdate", "jointRemove",
      "parseGLB", "parseGLTF", "meshRegister", "meshRemove"],
    modules: PHYSICS_MODULES,
    load: loadPhysics,
    worker: true,
  },
  {
    // Runs `do` steps on a resolver worker, which starts when a thread first needs it.
    ops: ["thread"],
    modules: ["./resolverWorker.js"],
    load: (r) => import("./resolverWorker.js").then(({ url }) => {
      r.registerNode(new WorkerNode(makeModuleWorker(url)));
    }),
  },
  {
    ops: ["wsConnect", "wsSend", "wsClose", "wsStatus"],
    modules: ["./nodes/Ws.js"],
    load: (r) => import("./nodes/Ws.js").then(({ WsNode }) => {
      r.registerNode(new WsNode());
    }),
  },
  {
    ops: ["pushSubscribe", "pushUnsubscribe"],
    modules: ["./nodes/Push.js"],
    load: (r) => import("./nodes/Push.js").then(({ PushNode }) => {
      r.registerNode(new PushNode());
    }),
  },
  {
    ops: ["rtc", "rtcConnect", "rtcSignal", "rtcSend", "rtcBroadcast", "rtcClose", "rtcStatus"],
    modules: ["./nodes/WebRTC.js"],
    load: (r) => import("./nodes/WebRTC.js").then(({ WebRTCNode }) => {
      r.registerNode(new WebRTCNode());
    }),
  },
  {
    ops: ["gamepad", "gamepadRumble"],
    modules: ["./nodes/Gamepad.js"],
    load: (r) => import("./nodes/Gamepad.js").then(({ GamepadNode }) => {
      r.registerNode(new GamepadNode());
    }),
  },
  {
    ops: ["permission"],
    modules: ["./nodes/Permission.js"],
    load: (r) => import("./nodes/Permission.js").then(({ PermissionNode }) => {
      r.registerNode(new PermissionNode());
    }),
  },
  {
    ops: ["mediaCapture", "mediaRecord", "mediaStop"],
    modules: ["./nodes/Media.js"],
    // The audio thread fetches the worklet only for a raw recording.
    load: (r) => import("./nodes/Media.js").then(({ MediaNode }) => {
      r.registerNode(new MediaNode(audioWorkletUrl));
    }),
  },
  {
    ops: ["devices"],
    modules: ["./nodes/Devices.js"],
    load: (r) => import("./nodes/Devices.js").then(({ DevicesNode }) => {
      r.registerNode(new DevicesNode());
    }),
  },
  {
    ops: ["glInit", "glDestroy", "glHit", "glCamera", "glCameraRemove", "glSettings", "glTexture", "glAnimate",
      "glText", "glFont", "glShader", "glTransition", "glTween",
      "glRegisterMesh", "glAtlas", "glFrame", "glTilemap", "glTilemapSet",
      "glTrail", "glTrailRemove", "glRaycast", "glParticle", "glSnapshot"],
    modules: ["@jexs/gl", ...PHYSICS_MODULES],
    load: (r) => Promise.all([import("@jexs/gl").catch(missingPackage("@jexs/gl", "gl ops")), loadPhysics(r)])
      .then(([{ GlNode }]) => {
        r.registerNode(new GlNode());
      }),
  },
];

let swMessagesReceived = false;

/** Start receiving service worker messages, as `sw-message` events, the message
 *  as `value`: they arrive on `navigator.serviceWorker`, not on an element. */
function receiveServiceWorkerMessages(send: BridgeSend): void {
  if (swMessagesReceived || !("serviceWorker" in navigator)) return;
  swMessagesReceived = true;
  navigator.serviceWorker.addEventListener("message", (e: MessageEvent) => send(e.data));
}

let connectionWatched = false;

/** Start sending `connectionchange`, whether the browser is online as `value`,
 *  from the window's `online` and `offline`. Neither fires as a page loads, so
 *  one that is offline by then (opened from a service worker's cache) is sent
 *  `false` at once. */
function watchConnection(send: BridgeSend): void {
  if (!connectionWatched) {
    connectionWatched = true;
    window.addEventListener("online", () => send(true));
    window.addEventListener("offline", () => send(false));
  }
  if (navigator.onLine === false) send(false);
}

const GAMEPAD_EVENTS = ["gamepadconnected", "gamepaddisconnected", "gamepadbuttondown", "gamepadbuttonup"];

// One function for every call, since bridgeEvent refuses a type bridged again
// with a different start.
const startGamepadEvents: BridgeStart = (send, type) => {
  import("./nodes/Gamepad.js").then(
    ({ receiveGamepadEvents }) => receiveGamepadEvents(send, type),
    (err: unknown) => console.error("[Jexs] the gamepad events failed to load:", err),
  );
};

const MIDI_EVENTS = ["midinoteon", "midinoteoff", "midicontrol", "midipitchbend"];

const startMidiEvents: BridgeStart = (send, type) => {
  import("./midi.js").then(
    ({ receiveMidiEvents }) => receiveMidiEvents(send, type),
    (err: unknown) => console.error("[Jexs] the MIDI events failed to load:", err),
  );
};

const startDeviceChanges: BridgeStart = (send) => {
  import("./nodes/Devices.js").then(
    ({ receiveDeviceChanges }) => receiveDeviceChanges(send),
    (err: unknown) => console.error("[Jexs] devicechange failed to load:", err),
  );
};

/**
 * The page's own bridged events, declared before it hydrates. Each one's source
 * starts once an element handles it, and the gamepad events, the MIDI events and
 * `devicechange` load their bridge only then, so a page that handles none pays for none. Bridging a type again
 * with the same start changes nothing, so a second app on the page can call this
 * too. A worker must not: it has no elements to send to.
 */
export function registerBridges(): void {
  bridgeEvent("sw-message", receiveServiceWorkerMessages);
  bridgeEvent("connectionchange", watchConnection);
  for (const type of GAMEPAD_EVENTS) bridgeEvent(type, startGamepadEvents);
  for (const type of MIDI_EVENTS) bridgeEvent(type, startMidiEvents);
  bridgeEvent("devicechange", startDeviceChanges);
}
