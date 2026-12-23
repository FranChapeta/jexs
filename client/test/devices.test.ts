import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createResolver, coreNodes } from "@jexs/core";
import { hydrate } from "../src/events.js";
import { lazyGroups, registerBridges } from "../src/registerNodes.js";

// Just enough of a browser for the devices node and `devicechange`: elements
// that hold attributes and dispatch events, a document that finds them by
// attribute, and media devices whose list and permissions are set by hand.

class FakeElement extends EventTarget {
  attrs = new Map<string, string>();
  isConnected = true;
  getAttribute(name: string): string | null { return this.attrs.get(name) ?? null; }
  setAttribute(name: string, value: string): void { this.attrs.set(name, value); }
  hasAttribute(name: string): boolean { return this.attrs.has(name); }
  closest(): null { return null; }
}

let connected: FakeElement[] = [];
const fakeDocument = {
  /** `[name]`, or `[name~="word"]` for an attribute listing the word. */
  querySelectorAll(selector: string): FakeElement[] {
    const m = /^\[([\w-]+)(?:~="([\w-]+)")?\]$/.exec(selector);
    assert.ok(m, `unsupported selector ${selector}`);
    const [, name, word] = m;
    return connected.filter(el => el.hasAttribute(name) && (word === undefined || el.getAttribute(name)!.split(" ").includes(word)));
  },
};

/** A device as the browser gives it, its fields on the prototype as there. */
class FakeDeviceInfo {
  #fields: { kind: string; deviceId: string; groupId: string; label: string };
  constructor(fields: { kind: string; deviceId: string; groupId: string; label: string }) { this.#fields = fields; }
  get kind() { return this.#fields.kind; }
  get deviceId() { return this.#fields.deviceId; }
  get groupId() { return this.#fields.groupId; }
  get label() { return this.#fields.label; }
}

const HARDWARE = [
  { kind: "audioinput", deviceId: "mic1", groupId: "g1", label: "Headset Microphone" },
  { kind: "audioinput", deviceId: "mic2", groupId: "g2", label: "USB Microphone" },
  { kind: "audiooutput", deviceId: "out1", groupId: "g1", label: "Headset Earphones" },
  { kind: "videoinput", deviceId: "cam1", groupId: "g3", label: "Webcam" },
];

/** What the page may use, as the browser would have it; the rest list as placeholders. */
const allowed = { audio: false, video: false };
/** What the next prompt answers: an error's name to refuse with, or nothing to allow. */
let refuseWith: string | undefined;
const asked: MediaStreamConstraints[] = [];
let stopped = 0;
let hardware = HARDWARE;

/** Kinds listed named without permission, as Firefox does the speakers the user picked. */
const shownAnyway = new Set<string>();

function isAllowed(kind: string): boolean {
  return shownAnyway.has(kind) || (kind === "videoinput" ? allowed.video : allowed.audio);
}

class FakeMediaDevices extends EventTarget {
  listeners = 0;
  override addEventListener(...args: Parameters<EventTarget["addEventListener"]>): void {
    this.listeners++;
    super.addEventListener(...args);
  }
  /** Make the next listing come back after the one after it. */
  slowNext = false;
  async enumerateDevices(): Promise<FakeDeviceInfo[]> {
    const slow = this.slowNext;
    this.slowNext = false;
    const out: FakeDeviceInfo[] = [];
    const placed = new Set<string>();
    for (const d of hardware) {
      if (isAllowed(d.kind)) out.push(new FakeDeviceInfo(d));
      else if (!placed.has(d.kind)) {
        // One placeholder per kind; Chrome hides outputs with the mic.
        placed.add(d.kind);
        out.push(new FakeDeviceInfo({ kind: d.kind, deviceId: "", groupId: "", label: "" }));
      }
    }
    if (slow) await settle();
    return out;
  }
  async getUserMedia(constraints: MediaStreamConstraints): Promise<unknown> {
    asked.push(constraints);
    if (refuseWith) {
      const err = new Error("Permission denied");
      err.name = refuseWith;
      throw err;
    }
    if (constraints.audio) allowed.audio = true;
    if (constraints.video) allowed.video = true;
    const tracks = [constraints.audio, constraints.video].filter(Boolean).map(() => ({ stop: () => { stopped++; } }));
    return { getTracks: () => tracks };
  }
}

const mediaDevices = new FakeMediaDevices();
const g = globalThis as unknown as Record<string, unknown>;
g.document = fakeDocument;
g.window = new EventTarget();
Object.defineProperty(globalThis, "navigator", { value: { mediaDevices, userAgent: "Mozilla/5.0 Chrome/131.0" }, configurable: true });

const settle = () => new Promise(r => setImmediate(r));

const context: Record<string, unknown> = {};
const resolver = createResolver(coreNodes(), { context });

// The element handling devicechange, for every test that reads what it receives.
// The bridge holds an element only weakly, so it is held here: one only a test
// held could be collected before the tests after it run.
const watcher = new FakeElement();
for (const { ops, load } of lazyGroups) resolver.registerLazy(ops, load);
registerBridges();
after(() => resolver.destroy());

/** Resolve a step, a refusal thrown at once included, as a promise. */
async function read(expr: unknown): Promise<unknown> {
  return resolver(expr, context);
}

function reset(): void {
  allowed.audio = false;
  allowed.video = false;
  refuseWith = undefined;
  asked.length = 0;
  stopped = 0;
  hardware = HARDWARE;
  shownAnyway.clear();
}

/** Each device devicechange sent, as `[deviceId, connected]`. */
const sent = () => (context.changes as { deviceId: unknown; connected: boolean }[]).map(d => [d.deviceId, d.connected]);

test("devicechange listens at nothing until an element handles it, then sends each device that came or went, without asking", async () => {
  reset();
  hydrate(fakeDocument as unknown as Document, context);
  await settle();
  assert.equal(mediaDevices.listeners, 0, "no element handles it yet");

  watcher.setAttribute("data-jexs-events", JSON.stringify([
    { type: "devicechange", do: [{ $push: [{ $var: "changes" }, { $var: "value" }] }] },
  ]));
  context.changes = [];
  connected = [watcher];
  hydrate(fakeDocument as unknown as Document, context);
  await settle();
  await import("../src/nodes/Devices.js");
  await settle();
  assert.equal(mediaDevices.listeners, 1);

  allowed.audio = true;
  mediaDevices.dispatchEvent(new Event("devicechange"));
  await settle();
  assert.deepEqual(context.changes, [], "devices named once allowed were there all along");

  const desk = { kind: "audioinput", deviceId: "mic3", groupId: "g4", label: "Desk Microphone" };
  hardware = [...HARDWARE, desk];
  mediaDevices.dispatchEvent(new Event("devicechange"));
  await settle();
  assert.deepEqual(context.changes, [{ ...desk, connected: true }]);
  assert.equal(asked.length, 0, "a change never asks");

  // Two changes close together count only what the last one read, even when
  // the first listing comes back after it.
  context.changes = [];
  hardware = HARDWARE.slice(0, 1);
  mediaDevices.slowNext = true;
  mediaDevices.dispatchEvent(new Event("devicechange"));
  hardware = HARDWARE.slice(0, 2);
  mediaDevices.dispatchEvent(new Event("devicechange"));
  await settle();
  await settle();
  assert.deepEqual(sent(), [["out1", false], ["mic3", false]], "the camera's placeholder not counted");
  connected = [];
});

test("a kind hidden behind placeholders is asked for alone, its tracks stopped, then listed as plain data", async () => {
  reset();
  const mics = await read({ $devices: "audioinput" });
  assert.deepEqual(asked, [{ audio: true, video: false }]);
  assert.equal(stopped, 1);
  assert.deepEqual(mics, [
    { kind: "audioinput", deviceId: "mic1", groupId: "g1", label: "Headset Microphone" },
    { kind: "audioinput", deviceId: "mic2", groupId: "g2", label: "USB Microphone" },
  ]);
  assert.equal(Object.getPrototypeOf((mics as object[])[0]), Object.prototype);

  await read({ $devices: "audioinput" });
  assert.equal(asked.length, 1, "once allowed, it lists without asking");
});

test("speakers are asked for with the mic, cameras with the camera, and a list asks for what of it is hidden", async () => {
  reset();
  const outputs = await read({ $devices: "audiooutput" });
  assert.deepEqual(asked, [{ audio: true, video: false }]);
  assert.deepEqual(outputs, [{ kind: "audiooutput", deviceId: "out1", groupId: "g1", label: "Headset Earphones" }]);

  reset();
  await read({ $devices: "videoinput" });
  assert.deepEqual(asked, [{ audio: false, video: true }]);

  reset();
  allowed.audio = true;
  const all = await read({ $devices: ["audioinput", "audiooutput", "videoinput"] });
  assert.deepEqual(asked, [{ audio: false, video: true }], "only what is still hidden");
  assert.equal((all as unknown[]).length, 4);

  reset();
  await read({ $devices: ["audiooutput", "audioinput"] });
  assert.deepEqual(asked, [{ audio: true, video: false }], "the mic once, for both");
});

test("speakers hidden with the mic allowed are left hidden, without asking", async () => {
  reset();
  allowed.audio = true;
  hardware = HARDWARE.filter(d => d.kind !== "audiooutput").concat({ kind: "audiooutput", deviceId: "", groupId: "", label: "" });
  const outputs = await read({ $devices: "audiooutput" });
  assert.equal(asked.length, 0);
  assert.deepEqual(outputs, [{ kind: "audiooutput", deviceId: "", groupId: "", label: "" }]);
});

test("speakers shown with the mic still hidden are listed without asking for it", async () => {
  reset();
  shownAnyway.add("audiooutput");
  const outputs = await read({ $devices: "audiooutput" });
  assert.equal(asked.length, 0);
  assert.deepEqual(outputs, [{ kind: "audiooutput", deviceId: "out1", groupId: "g1", label: "Headset Earphones" }]);
});

test("a refusal throws, saying where to allow it, in a browser and in Electron", async () => {
  reset();
  refuseWith = "NotAllowedError";
  await assert.rejects(read({ $devices: "audioinput" }), /\$devices: access to the microphone was refused\. Allow it in the site's settings/);
  await assert.rejects(read({ $devices: ["audioinput", "videoinput"] }), /access to the microphone and camera was refused/);

  const agent = (navigator as unknown as { userAgent: string });
  try {
    agent.userAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) Electron/33.0.0";
    await assert.rejects(read({ $devices: "videoinput" }), /System Settings > Privacy & Security > Camera/);
    agent.userAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Electron/33.0.0";
    await assert.rejects(read({ $devices: "audioinput" }), /Settings > Privacy > Microphone, with access for desktop apps/);
  } finally {
    agent.userAgent = "Mozilla/5.0 Chrome/131.0";
  }

  refuseWith = "NotReadableError";
  await assert.rejects(read({ $devices: "audioinput" }), /the microphone couldn't be opened: another app may be using it/);
});

test("a headset comes and goes as its microphone and its earphones; a camera named once allowed, or hidden again, is not sent", async () => {
  reset();
  mediaDevices.dispatchEvent(new Event("devicechange"));
  await settle();
  context.changes = [];
  allowed.audio = true;
  allowed.video = true;
  hardware = HARDWARE.filter(d => d.groupId !== "g1");
  mediaDevices.dispatchEvent(new Event("devicechange"));
  await settle();
  assert.deepEqual(context.changes, [], "named once allowed: there all along");

  hardware = HARDWARE;
  mediaDevices.dispatchEvent(new Event("devicechange"));
  await settle();
  assert.deepEqual(sent(), [["mic1", true], ["out1", true]]);

  context.changes = [];
  hardware = HARDWARE.filter(d => d.groupId !== "g1");
  mediaDevices.dispatchEvent(new Event("devicechange"));
  await settle();
  assert.deepEqual(context.changes, [
    { kind: "audioinput", deviceId: "mic1", groupId: "g1", label: "Headset Microphone", connected: false },
    { kind: "audiooutput", deviceId: "out1", groupId: "g1", label: "Headset Earphones", connected: false },
  ]);

  context.changes = [];
  allowed.video = false;
  mediaDevices.dispatchEvent(new Event("devicechange"));
  await settle();
  assert.deepEqual(context.changes, [], "a camera hidden again didn't go");
});

test("gamepads are listed without asking, after the media devices, and come and go with devicechange", async () => {
  reset();
  allowed.audio = true;
  const nav = navigator as unknown as Record<string, unknown>;
  let pads: ({ index: number; id: string; connected: boolean } | null)[] = [];
  nav.getGamepads = () => pads;
  try {
    assert.deepEqual(await read({ $devices: "gamepad" }), [], "none until a button is pressed on one");

    pads = [null, { index: 1, id: "Wireless Controller", connected: true }];
    const listed = await read({ $devices: ["gamepad", "audioinput"] }) as { kind: string }[];
    assert.deepEqual(listed.map(d => d.kind), ["audioinput", "audioinput", "gamepad"]);
    assert.deepEqual(listed[2], { kind: "gamepad", deviceId: 1, groupId: "", label: "Wireless Controller" });
    assert.equal(asked.length, 0);

    // The media devices changed since the last read too; only the pads matter here.
    const padsSent = () => (context.changes as { kind: string }[]).filter(d => d.kind === "gamepad");

    context.changes = [];
    (g.window as EventTarget).dispatchEvent(new Event("gamepadconnected"));
    await settle();
    assert.deepEqual(padsSent(), [{ kind: "gamepad", deviceId: 1, groupId: "", label: "Wireless Controller", connected: true }]);

    context.changes = [];
    pads = [null, null];
    (g.window as EventTarget).dispatchEvent(new Event("gamepaddisconnected"));
    await settle();
    assert.deepEqual(padsSent(), [{ kind: "gamepad", deviceId: 1, groupId: "", label: "Wireless Controller", connected: false }]);
  } finally {
    Reflect.deleteProperty(nav, "getGamepads");
  }
});

test("a kind it doesn't know, and a page without media devices, throw", async () => {
  reset();
  await assert.rejects(async () => read({ $devices: "speakers" }), /\$devices: its value must be one of "audioinput", "audiooutput", "videoinput", "midiinput", "gamepad", got "speakers"/);
  await assert.rejects(async () => read({ $devices: true }), /\$devices: its value must be one of .*, got "true"/);
  await assert.rejects(read({ $devices: ["audioinput", "mic"] }), /not "mic"/);
  assert.equal(asked.length, 0, "a bad kind in a list asks for none of it");

  Object.defineProperty(globalThis, "navigator", { value: {}, configurable: true });
  Object.defineProperty(globalThis, "isSecureContext", { value: false, configurable: true });
  try {
    await assert.rejects(read({ $devices: "audioinput" }), /only from a secure page, served over https or from localhost/);
    await assert.rejects(read({ $devices: "gamepad" }), /\$devices: gamepads are reachable only from a secure page/);
    Object.defineProperty(globalThis, "isSecureContext", { value: true, configurable: true });
    await assert.rejects(read({ $devices: "audioinput" }), /this browser has no media devices API/);
    await assert.rejects(read({ $devices: "gamepad" }), /\$devices: this browser has no Gamepad API/);
  } finally {
    Object.defineProperty(globalThis, "navigator", { value: { mediaDevices, userAgent: "Mozilla/5.0 Chrome/131.0" }, configurable: true });
    Reflect.deleteProperty(globalThis, "isSecureContext");
  }
});
