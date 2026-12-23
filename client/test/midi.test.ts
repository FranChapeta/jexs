import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createResolver, coreNodes } from "@jexs/core";
import { hydrate } from "../src/events.js";
import { lazyGroups, registerBridges } from "../src/registerNodes.js";
import { readMessage } from "../src/midi.js";

// Just enough of a browser for MIDI: elements that hold attributes and
// dispatch events, a document that finds them by attribute, media devices with
// one microphone, and Web MIDI whose ports and permission are set by hand.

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
  querySelectorAll(selector: string): FakeElement[] {
    const m = /^\[([\w-]+)(?:~="([\w-]+)")?\]$/.exec(selector);
    assert.ok(m, `unsupported selector ${selector}`);
    const [, name, word] = m;
    return connected.filter(el => el.hasAttribute(name) && (word === undefined || el.getAttribute(name)!.split(" ").includes(word)));
  },
};

class FakePort extends EventTarget {
  constructor(public id: string, public name: string, public state = "connected") { super(); }
  /** What the keyboard plays, as the browser hands it on. */
  play(...bytes: number[]): void {
    this.dispatchEvent(Object.assign(new Event("midimessage"), { data: Uint8Array.from(bytes) }));
  }
}

class FakeAccess extends EventTarget {
  inputs = new Map<string, FakePort>();
}

const access = new FakeAccess();
const keystation = new FakePort("k1", "Keystation 49");
access.inputs.set(keystation.id, keystation);

/** The MIDI permission as the browser has it, and what the next request does. */
let midiState: "granted" | "prompt" = "prompt";
let refuseWith: string | undefined;
let requests = 0;
let prompts = 0;

async function requestMIDIAccess(): Promise<FakeAccess> {
  requests++;
  if (midiState !== "granted") prompts++;
  if (refuseWith) {
    const err = new Error("Permission denied");
    err.name = refuseWith;
    throw err;
  }
  midiState = "granted";
  return access;
}

class FakeMediaDevices extends EventTarget {
  async enumerateDevices() {
    return [{ kind: "audioinput", deviceId: "mic1", groupId: "g1", label: "USB Microphone" }];
  }
}

const browser = {
  mediaDevices: new FakeMediaDevices(),
  permissions: { query: async ({ name }: { name: string }) => ({ state: name === "midi" ? midiState : "prompt" }) },
  requestMIDIAccess,
  userAgent: "Mozilla/5.0 Chrome/131.0",
};
const g = globalThis as unknown as Record<string, unknown>;
g.document = fakeDocument;
Object.defineProperty(globalThis, "navigator", { value: browser, configurable: true });

const settle = () => new Promise(r => setImmediate(r));

const context: Record<string, unknown> = { on: [], off: [], controls: [], bends: [] };
const resolver = createResolver(coreNodes(), { context });
for (const { ops, load } of lazyGroups) resolver.registerLazy(ops, load);
registerBridges();
after(() => resolver.destroy());

async function read(expr: unknown): Promise<unknown> {
  return resolver(expr, context);
}

/** An element handling `events`, each pushing its value onto a list in context. */
function handling(events: Record<string, string>): FakeElement {
  const el = new FakeElement();
  el.setAttribute("data-jexs-events", JSON.stringify(Object.entries(events).map(([type, list]) => (
    { type, do: [{ $push: [{ $var: list }, { $var: "value" }] }] }
  ))));
  return el;
}

test("a message is read into its event and value, and the ones not sent are left out", () => {
  const at = 1000;
  assert.deepEqual(readMessage(Uint8Array.of(0x90, 60, 127), "k1", at), ["midinoteon", { note: 60, velocity: 1, channel: 1, device: "k1", time: at }]);
  assert.deepEqual(readMessage(Uint8Array.of(0x8f, 60, 0), "k1", at), ["midinoteoff", { note: 60, velocity: 0, channel: 16, device: "k1", time: at }]);
  assert.deepEqual(readMessage(Uint8Array.of(0x91, 62, 0), "k1", at), ["midinoteoff", { note: 62, velocity: 64 / 127, channel: 2, device: "k1", time: at }], "a note-on at velocity 0 is a release");
  assert.deepEqual(readMessage(Uint8Array.of(0xb0, 64, 127), "k1", at), ["midicontrol", { controller: 64, value: 1, channel: 1, device: "k1", time: at }]);
  assert.equal(readMessage(Uint8Array.of(0xe0, 0, 0), "k1", at)?.[1].value, -1);
  assert.equal(readMessage(Uint8Array.of(0xe0, 0, 64), "k1", at)?.[1].value, 0);
  assert.equal(readMessage(Uint8Array.of(0xe0, 127, 127), "k1", at)?.[1].value, 1);
  assert.equal(readMessage(Uint8Array.of(0xd0, 50), "k1", at), undefined, "channel pressure");
  assert.equal(readMessage(Uint8Array.of(0xc0, 5), "k1", at), undefined, "a program change");
  assert.equal(readMessage(Uint8Array.of(0xa0, 60, 30), "k1", at), undefined, "a key's aftertouch");
  assert.equal(readMessage(Uint8Array.of(0xf8), "k1", at), undefined, "the clock");
});

test("without Web MIDI, listing MIDI inputs throws, alone or in a list, and the media devices list alone", async () => {
  Object.defineProperty(globalThis, "navigator", { value: { ...browser, requestMIDIAccess: undefined }, configurable: true });
  try {
    await assert.rejects(read({ $devices: "midiinput" }), /\$devices: this browser has no Web MIDI/);
    await assert.rejects(read({ $devices: ["audioinput", "midiinput"] }), /\$devices: this browser has no Web MIDI/);
    assert.deepEqual(await read({ $devices: "audioinput" }), [{ kind: "audioinput", deviceId: "mic1", groupId: "g1", label: "USB Microphone" }]);
    Object.defineProperty(globalThis, "isSecureContext", { value: false, configurable: true });
    await assert.rejects(read({ $devices: "midiinput" }), /only from a secure page, served over https or from localhost/);
  } finally {
    Object.defineProperty(globalThis, "navigator", { value: browser, configurable: true });
    Reflect.deleteProperty(globalThis, "isSecureContext");
  }
  assert.equal(requests, 0);
});

test("a refusal throws, saying where to allow it, and the next listing asks again", async () => {
  refuseWith = "NotAllowedError";
  await assert.rejects(read({ $devices: "midiinput" }), /\$devices: access to MIDI devices was refused\. Allow it in the site's settings/);
  await assert.rejects(read({ $devices: "midiinput" }));
  assert.equal(prompts, 2);
  refuseWith = undefined;
  requests = 0;
  prompts = 0;
});

test("the MIDI events ask for nothing while the page has no access", async () => {
  connected = [handling({ midinoteon: "on", midinoteoff: "off", midicontrol: "controls", midipitchbend: "bends" })];
  hydrate(fakeDocument as unknown as Document, context);
  await settle();
  await import("../src/midi.js");
  await settle();
  await settle();
  assert.equal(requests, 0, "the permission is only read");
  keystation.play(0x90, 60, 100);
  await settle();
  assert.deepEqual(context.on, []);
});

test("access granted on an earlier visit opens without asking, and what an input plays reaches the elements", async () => {
  midiState = "granted";
  connected.push(handling({ devicechange: "changes" }));
  context.changes = [];
  hydrate(fakeDocument as unknown as Document, context);
  await import("../src/nodes/Devices.js");
  for (let i = 0; i < 4; i++) await settle();
  assert.equal(requests, 1);
  assert.equal(prompts, 0);
  assert.deepEqual(context.changes, [], "an input the page only starts seeing, as access opens, was there all along");

  const before = Date.now();
  keystation.play(0x90, 60, 127);
  keystation.play(0x80, 60, 32);
  keystation.play(0xb0, 64, 127);
  keystation.play(0xe0, 0, 0);
  await settle();
  const on = context.on as Record<string, unknown>[];
  assert.equal(on.length, 1);
  assert.deepEqual({ ...on[0], time: 0 }, { note: 60, velocity: 1, channel: 1, device: "k1", time: 0 });
  assert.ok(Math.abs((on[0].time as number) - before) < 1000, "time is when it arrived, in Unix milliseconds");
  assert.deepEqual((context.off as Record<string, unknown>[]).map(v => [v.note, v.velocity]), [[60, 32 / 127]]);
  assert.deepEqual((context.controls as Record<string, unknown>[]).map(v => [v.controller, v.value]), [[64, 1]]);
  assert.deepEqual((context.bends as Record<string, unknown>[]).map(v => v.value), [-1]);

  assert.deepEqual(await read({ $devices: "midiinput" }), [{ kind: "midiinput", deviceId: "k1", groupId: "", label: "Keystation 49" }]);
  assert.equal(requests, 1, "listing keeps the access it has");
});

test("an input plugged in is listened to and sent with devicechange, and one unplugged; a port only opened changes nothing", async () => {
  context.changes = [];
  const pads = new FakePort("p1", "Pad Controller");
  access.inputs.set(pads.id, pads);
  access.dispatchEvent(new Event("statechange"));
  await settle();
  await settle();
  const changes = context.changes as unknown[];
  assert.deepEqual(changes, [{ kind: "midiinput", deviceId: "p1", groupId: "", label: "Pad Controller", connected: true }]);

  pads.play(0x99, 36, 90);
  await settle();
  assert.deepEqual((context.on as Record<string, unknown>[]).at(-1)?.device, "p1");
  assert.equal((context.on as Record<string, unknown>[]).at(-1)?.channel, 10);

  access.dispatchEvent(new Event("statechange"));
  await settle();
  assert.equal(changes.length, 1, "no input came or went");

  pads.state = "disconnected";
  access.dispatchEvent(new Event("statechange"));
  await settle();
  await settle();
  assert.deepEqual(changes[1], { kind: "midiinput", deviceId: "p1", groupId: "", label: "Pad Controller", connected: false });
  assert.equal(changes.length, 2);
  connected = [];
});
