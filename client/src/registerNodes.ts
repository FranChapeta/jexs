import type { Resolver } from "@jexs/core";
import { makeModuleWorker } from "./makeWorker.js";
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

/**
 * Lazy node registrations, split by capability so the SAME blocks serve both the
 * main page and the resolver worker without duplicating the lists.
 *
 *  - `registerComputeLazy(resolver)` — nodes that FUNCTION on a worker thread (pure
 *    compute, physics/entity/vector math, fetch-safe). The page and the worker
 *    both call this.
 *  - `registerDomLazy(resolver)` — nodes that need the DOM / main thread (ws, push,
 *    rtc, gl). Only the page calls this; a worker must NOT register these
 *    (no `document`/canvas/`localStorage` there — the loader would only fail).
 *
 * `registerLazy` loads a module the first time one of its keys is encountered,
 * then drops the keys; so registering a group is cheap and pays only on use. A
 * group lists every op its nodes declare, since an op left out finds no handler
 * when it is the first one called; `test/lazy-keys.test.ts` holds each list to
 * its nodes' schemas.
 *
 * Both take the resolver to register into, and each loader is handed it again
 * when it fires, so the nodes it builds land in the resolver that asked for them
 * rather than in whichever one happens to be around at load time.
 *
 * Both also take `base`, the calling entry's `import.meta.url`, which the scripts
 * loaded by URL (the physics worker, the capture processor) resolve against: the
 * bundle emits them beside its entries, while this module may land in a shared
 * chunk under `chunks/`, where its own URL would point beside the chunk.
 */

/** Registers the physics nodes in a resolver, once: the physics ops load them,
 *  and so does `glInit`, whose canvas keeps its entities in an EntityNode store.
 *  The check runs after the import, so two loads under way at once register
 *  one EntityNode, and with it one set of stores. */
function loadPhysics(r: Resolver, base: string | URL): Promise<void> {
  return import("@jexs/physics").catch(
    missingPackage("@jexs/physics", "entity, physics, collision, joint and mesh ops"),
  ).then(({ EntityNode, PhysicsNode, CollisionNode, JointNode, MeshNode }) => {
    if (r.nodeFor("entityInit")) return;
    r.registerNode(new EntityNode());
    // Off-thread physics when shared:true: the node gets the env worker
    // constructor. The worker bundle (./physicsWorker) is only FETCHED when the
    // first shared world registers — the URL here is resolved, not loaded.
    r.registerNode(new PhysicsNode(makeModuleWorker(new URL("./physicsWorker.js", base))));
    r.registerNode(new CollisionNode());
    r.registerNode(new JointNode());
    r.registerNode(new MeshNode());
  });
}

/** Worker-safe groups: physics + entity math. Safe to register in a
 *  worker (no DOM/GPU/storage). */
export function registerComputeLazy(resolver: Resolver, base: string | URL): void {
  resolver.registerLazy(
    ["entityInit", "entityAdd", "entityRemove", "entityMove", "entityUpdate",
     "entityClear", "entityList", "entityNearest", "entityGet",
     "physicsInit", "physicsPause", "physicsResume", "physicsDestroy", "physicsApply", "physicsStep",
     "physicsRaycast",
     "collisionOn", "collisionOff",
     "jointAdd", "jointRemove",
     "parseGLB", "parseGLTF", "meshRegister"],
    (r) => loadPhysics(r, base),
  );
}

/** DOM/main-thread-only groups: ws, push, rtc, gamepad, permission, media, devices, gl. A worker must not call this
 *  (no `document`/canvas/`localStorage` there). */
export function registerDomLazy(resolver: Resolver, base: string | URL): void {
  resolver.registerLazy(
    ["wsConnect", "wsSend", "wsClose", "wsStatus"],
    (r) => import("./nodes/Ws.js").then(({ WsNode }) => {
      r.registerNode(new WsNode());
    }),
  );

  resolver.registerLazy(
    ["pushSubscribe", "pushUnsubscribe"],
    (r) => import("./nodes/Push.js").then(({ PushNode }) => {
      r.registerNode(new PushNode());
    }),
  );

  resolver.registerLazy(
    ["rtc", "rtcConnect", "rtcSignal", "rtcSend", "rtcBroadcast", "rtcClose", "rtcStatus"],
    (r) => import("./nodes/WebRTC.js").then(({ WebRTCNode }) => {
      r.registerNode(new WebRTCNode());
    }),
  );

  resolver.registerLazy(
    ["gamepad", "gamepadRumble"],
    (r) => import("./nodes/Gamepad.js").then(({ GamepadNode }) => {
      r.registerNode(new GamepadNode());
    }),
  );

  resolver.registerLazy(
    ["permission"],
    (r) => import("./nodes/Permission.js").then(({ PermissionNode }) => {
      r.registerNode(new PermissionNode());
    }),
  );

  resolver.registerLazy(
    ["mediaCapture", "mediaRecord", "mediaStop"],
    // The audio thread fetches the processor only for a raw recording.
    (r) => import("./nodes/Media.js").then(({ MediaNode }) => {
      r.registerNode(new MediaNode(new URL("./captureProcessor.js", base)));
    }),
  );

  resolver.registerLazy(
    ["devices"],
    (r) => import("./nodes/Devices.js").then(({ DevicesNode }) => {
      r.registerNode(new DevicesNode());
    }),
  );

  resolver.registerLazy(
    ["glInit", "glDestroy", "glHit", "glCamera", "glTexture", "glAnimate",
     "glText", "glFont", "glShader", "glBlur", "glTransition", "glTween", "glSsao",
     "glRegisterMesh", "glAtlas", "glFrame", "glTilemap", "glTilemapSet",
     "glTrail", "glTrailRemove", "glRaycast", "glParticle"],
    (r) => Promise.all([import("@jexs/gl").catch(missingPackage("@jexs/gl", "gl ops")), loadPhysics(r, base)])
      .then(([{ GlNode }]) => {
        r.registerNode(new GlNode());
      }),
  );
}

let swMessagesReceived = false;

/** Start receiving service worker messages, as `sw-message` events, the message
 *  as `value`: they arrive on `navigator.serviceWorker`, not on an element. */
function receiveServiceWorkerMessages(send: BridgeSend): void {
  if (swMessagesReceived || !("serviceWorker" in navigator)) return;
  swMessagesReceived = true;
  navigator.serviceWorker.addEventListener("message", (e: MessageEvent) => send(e.data));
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
  for (const type of GAMEPAD_EVENTS) bridgeEvent(type, startGamepadEvents);
  for (const type of MIDI_EVENTS) bridgeEvent(type, startMidiEvents);
  bridgeEvent("devicechange", startDeviceChanges);
}
