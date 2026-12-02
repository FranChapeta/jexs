// MIDI instruments and controllers: the page's access to them, asked for once
// (`$devices` with "midiinput"), their inputs listed as devices, and what they
// play sent to the elements handling `midinoteon`, `midinoteoff`, `midicontrol`
// and `midipitchbend`. Those events never ask: they start once the page has
// access, given by `$devices` or by a grant from an earlier visit.

import type { BridgeSend } from "./events.js";

/** A connected MIDI input, as `$devices` lists it. */
export interface MidiInputDevice {
  kind: "midiinput";
  deviceId: string;
  groupId: string;
  label: string;
}

let access: MIDIAccess | undefined;
let asking: Promise<MIDIAccess> | undefined;
/** What sends each MIDI event type, once an element handles it. */
const senders = new Map<string, BridgeSend>();
/** What runs when a MIDI input is connected or disconnected. */
const changeWatchers = new Set<() => void>();
const listening = new WeakSet<MIDIInput>();
/** The connected inputs' ids when they were last reported, so a port only opened or closed is no change. */
let reported = "";

/** Whether the browser has Web MIDI. */
function hasMidi(): boolean {
  return typeof navigator !== "undefined" && typeof navigator.requestMIDIAccess === "function";
}

/** Why the page can't reach MIDI devices: not a secure page, or no Web MIDI. */
function unreachable(op: string): Error {
  if (globalThis.isSecureContext === false) return new Error(`${op}: MIDI devices are reachable only from a secure page, served over https or from localhost`);
  return new Error(`${op}: this browser has no Web MIDI, so no MIDI devices (Chrome, Edge and Firefox have it; Safari doesn't)`);
}

function refusal(op: string, err: unknown): Error {
  const name = err instanceof Error ? err.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") return new Error(`${op}: access to MIDI devices was refused. Allow it in the site's settings`, { cause: err });
  return new Error(`${op}: MIDI devices couldn't be reached: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
}

/** The page's MIDI access, asked for the first time (the browser may prompt), then kept. */
export function midiAccess(op: string): Promise<MIDIAccess> {
  if (access) return Promise.resolve(access);
  if (!hasMidi()) return Promise.reject(unreachable(op));
  asking ??= navigator.requestMIDIAccess().then(
    a => { opened(a); return a; },
    (err: unknown) => { asking = undefined; throw refusal(op, err); },
  );
  return asking;
}

/** Open access without asking when the page has it already, from an earlier
 *  visit; otherwise leave it to `$devices`, from a click. */
export function midiAccessQuietly(): void {
  if (access || asking || !hasMidi() || !navigator.permissions) return;
  navigator.permissions.query({ name: "midi" as PermissionName }).then(
    status => { if (status.state === "granted") midiAccess("midi").catch((err: unknown) => console.error("[Jexs]", err)); },
    () => { /* a browser that can't tell asks only from $devices */ },
  );
}

/** Whether the page has MIDI access open, so its inputs are seen. */
export function hasMidiAccess(): boolean {
  return access !== undefined;
}

/** The connected MIDI inputs, as devices. */
export function midiInputs(): MidiInputDevice[] {
  if (!access) return [];
  return [...access.inputs.values()]
    .filter(port => port.state === "connected")
    .map(port => ({ kind: "midiinput", deviceId: port.id, groupId: "", label: port.name ?? "" }));
}

/** Run `fn` whenever the MIDI inputs the page sees change: once access opens,
 *  then each time an input is connected or disconnected. */
export function watchMidiInputs(fn: () => void): void {
  changeWatchers.add(fn);
}

function opened(a: MIDIAccess): void {
  access = a;
  reported = midiInputs().map(d => d.deviceId).join();
  for (const input of a.inputs.values()) listen(input);
  a.addEventListener("statechange", () => {
    for (const input of a.inputs.values()) listen(input);
    // Listening opens a port, which fires this too; only a port coming or going is a change.
    const now = midiInputs().map(d => d.deviceId).join();
    if (now === reported) return;
    reported = now;
    for (const fn of changeWatchers) fn();
  });
  for (const fn of changeWatchers) fn();
}

function listen(input: MIDIInput): void {
  if (listening.has(input)) return;
  listening.add(input);
  input.addEventListener("midimessage", e => {
    const { data, timeStamp } = e as MIDIMessageEvent;
    if (!data) return;
    const read = readMessage(data, input.id, performance.timeOrigin + timeStamp);
    if (read) senders.get(read[0])?.(read[1]);
  });
}

/** Start sending a MIDI event type: the start of its bridge. */
export function receiveMidiEvents(send: BridgeSend, type: string): void {
  senders.set(type, send);
  midiAccessQuietly();
}

/**
 * The event a MIDI message makes, and its value, or nothing for the messages
 * not sent (aftertouch, program changes, the system's). `time` is when it
 * arrived, in Unix milliseconds. A note-on at velocity 0, which many keyboards
 * send for a release, is a note-off at the default release velocity, 64.
 */
export function readMessage(data: Uint8Array, device: string, time: number): [string, Record<string, number | string>] | undefined {
  if (data.length < 3) return undefined;
  const kind = data[0] & 0xf0;
  const channel = (data[0] & 0x0f) + 1;
  switch (kind) {
    case 0x90:
      if (data[2] > 0) return ["midinoteon", { note: data[1], velocity: data[2] / 127, channel, device, time }];
      return ["midinoteoff", { note: data[1], velocity: 64 / 127, channel, device, time }];
    case 0x80:
      return ["midinoteoff", { note: data[1], velocity: data[2] / 127, channel, device, time }];
    case 0xb0:
      return ["midicontrol", { controller: data[1], value: data[2] / 127, channel, device, time }];
    case 0xe0: {
      // 14 bits, the low 7 first, 8192 the middle: -1 is all the way down, 1 all the way up.
      const bend = ((data[2] << 7) | data[1]) - 8192;
      return ["midipitchbend", { value: bend < 0 ? bend / 8192 : bend / 8191, channel, device, time }];
    }
    default:
      return undefined;
  }
}
