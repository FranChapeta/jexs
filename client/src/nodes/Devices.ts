import { Node } from "@jexs/core";
import type { Args, JexsNodeSchema, Methods } from "@jexs/core";
import type { BridgeSend } from "../events.js";
import { getMediaDevices, mediaError, type MediaWanted } from "../media.js";
import { hasMidiAccess, midiAccess, midiAccessQuietly, midiInputs, watchMidiInputs } from "../midi.js";

const MEDIA_KINDS = ["audioinput", "audiooutput", "videoinput"] as const;
type MediaKind = typeof MEDIA_KINDS[number];
const KINDS = [...MEDIA_KINDS, "midiinput", "gamepad"] as const;
type DeviceKind = typeof KINDS[number];

/** A device as plain data: the browser's `MediaDeviceInfo` keeps its fields on
 *  the prototype, where `$keys`, `$merge` and `$stringify` don't see them. A
 *  gamepad's `deviceId` is its index, the number `$gamepad` takes. */
interface Device {
  kind: DeviceKind;
  deviceId: string | number;
  groupId: string;
  label: string;
}

function copyDevice(d: MediaDeviceInfo): Device {
  return { kind: d.kind, deviceId: d.deviceId, groupId: d.groupId, label: d.label };
}

function hasGamepads(): boolean {
  return typeof navigator !== "undefined" && typeof navigator.getGamepads === "function";
}

/** The connected gamepads, as devices: none until a button is pressed on one
 *  while the page is open, which is when the browser shows it to the page. */
function gamepads(): Device[] {
  if (!hasGamepads()) return [];
  return navigator.getGamepads()
    .filter((pad): pad is Gamepad => pad !== null && pad.connected)
    .map(pad => ({ kind: "gamepad", deviceId: pad.index, groupId: "", label: pad.id }));
}

/** Whether the browser hides a kind's devices: before the page may use one, it
 *  lists at most a placeholder for the kind, with no label. */
function hidden(list: MediaDeviceInfo[], kind: MediaKind): boolean {
  return list.some(d => d.kind === kind && d.label === "");
}

/** The kinds `$devices` was given, one or a list of them. */
function parseKinds(what: unknown): DeviceKind[] {
  const list = Array.isArray(what) ? what : [what];
  return list.map(k => {
    const kind = KINDS.find(known => known === k);
    if (!kind) throw new Error(`$devices takes a kind of device or a list of them, each "audioinput", "audiooutput", "videoinput", "midiinput" or "gamepad", not ${JSON.stringify(k)}`);
    return kind;
  });
}

/**
 * The devices of `kinds`: the media devices first, then the MIDI inputs, which
 * need MIDI access, asked for the first time, then the gamepads, which ask for
 * nothing.
 */
async function listDevices(kinds: readonly DeviceKind[]): Promise<Device[]> {
  if (kinds.includes("gamepad") && !hasGamepads()) {
    if (globalThis.isSecureContext === false) throw new Error("$devices: gamepads are reachable only from a secure page, served over https or from localhost");
    throw new Error("$devices: this browser has no Gamepad API, so no gamepads");
  }
  const media = kinds.filter((k): k is MediaKind => MEDIA_KINDS.some(m => m === k));
  const list: Device[] = media.length > 0 ? await listMedia(media) : [];
  if (kinds.includes("midiinput")) {
    await midiAccess("$devices");
    list.push(...midiInputs());
  }
  if (kinds.includes("gamepad")) list.push(...gamepads());
  return list;
}

/**
 * The media devices of `kinds`. When some are hidden, it asks for them first,
 * with the mic for audio inputs and outputs (Chrome shows outputs to a page
 * that may use the mic) and the camera for video inputs, stops what it opened
 * at once, and lists again. Only a hidden kind asks: outputs hidden with the
 * mic allowed stay hidden, since asking again would show no more of them, and
 * outputs shown don't ask for the mic.
 */
async function listMedia(kinds: readonly MediaKind[]): Promise<Device[]> {
  const media = getMediaDevices("devices");
  let list = await media.enumerateDevices();
  const wanted: MediaWanted = {
    audio: hidden(list, "audioinput") && (kinds.includes("audioinput") || (kinds.includes("audiooutput") && hidden(list, "audiooutput"))),
    video: kinds.includes("videoinput") && hidden(list, "videoinput"),
  };
  if (wanted.audio || wanted.video) {
    let stream: MediaStream;
    try {
      stream = await media.getUserMedia(wanted);
    } catch (err) {
      throw mediaError("devices", wanted, err);
    }
    for (const track of stream.getTracks()) track.stop();
    list = await media.enumerateDevices();
  }
  return list.filter(d => kinds.some(k => k === d.kind)).map(copyDevice);
}

export class DevicesNode extends Node implements Methods<typeof DevicesNode.schema> {
  static schemaDefs = {
    _device: {
      type: "object",
      description: "A microphone, speaker, camera, MIDI input or gamepad, as plain data.",
      properties: {
        kind: { type: "string", enum: [...KINDS], description: "`\"audioinput\"` for a microphone, `\"audiooutput\"` for a speaker or headphones, `\"videoinput\"` for a camera, `\"midiinput\"` for a MIDI keyboard or controller (its `deviceId` is the `device` of the MIDI events it sends, and its `groupId` empty), `\"gamepad\"` for a game controller (its `groupId` empty)." },
        deviceId: { type: ["string", "number"], description: "The device's id for this site, kept across visits: `$mediaCapture`'s `device` for an input, `$audioOutput`'s `sink` for an output. Empty for a placeholder. A gamepad's is its index instead, a number: what `$gamepad` takes and the gamepad events carry as `gamepad`, kept only while it stays connected." },
        groupId: { type: "string", description: "Shared by the devices of one piece of hardware, such as a headset's microphone and earphones." },
        label: { type: "string", description: "The device's name, such as \"USB Microphone\". Empty for a placeholder." },
      },
    },
  };

  static schema = {
    devices: {
      type: ["string", "array"],
      enum: [...KINDS],
      items: { type: "string", enum: [...KINDS] },
      output: { type: "array", items: { $ref: "#/$defs/_device" } },
      markdownDescription: "Lists the microphones (`\"audioinput\"`), speakers (`\"audiooutput\"`), cameras (`\"videoinput\"`), MIDI keyboards and controllers (`\"midiinput\"`) or gamepads (`\"gamepad\"`), or the kinds in a list, to build a device picker. Each kind asks only for what it needs, so list just the kinds the picker shows.\n\nBrowsers name no media device to a page that may not use one yet, listing a placeholder with an empty `deviceId` and `label` instead. So when the devices asked for are hidden, it asks for the microphone or camera first, closing it at once, and lists them named; once allowed, it lists without asking. Speakers are listed with the microphone allowed, in Chromium; Firefox lists only those the user picked, and Safari none.\n\nMIDI inputs need MIDI access, which the first listing asks for. Once the page has it, the elements handling `midinoteon`, `midinoteoff`, `midicontrol` and `midipitchbend` receive what the inputs play; on a later visit, access already granted opens without asking. Safari has no Web MIDI, so a listing with `\"midiinput\"` throws there.\n\nGamepads ask for nothing, but the browser shows the page a gamepad only once a button is pressed on it while the page is open.\n\nWhen a device is plugged in or out, the elements handling `devicechange` receive it as its `value`, read without asking, with `connected` saying which way it went: a headset sends its microphone and its earphones. To follow it in a picker, list `value.kind` again, which asks for nothing, since the event comes only for kinds the page already sees; another kind could still be hidden, and listing it would ask without a click. A device the page only starts seeing (named once the microphone is allowed, or listed once MIDI access opens) was there all along, and isn't sent.",
      outputDescription: "The devices, media devices first, then MIDI inputs, then gamepads, each `{ kind, deviceId, groupId, label }`. A page with no media devices API, Web MIDI or Gamepad API (one not served over https or from localhost), or a refusal, throws, saying which.",
      examples: [
        "{ \"$devices\": \"audioinput\", \"$as\": \"mics\" }",
        "{ \"$devices\": [\"audioinput\", \"midiinput\"], \"$as\": \"inputs\" }",
        "{ \"$tag\": \"body\", \"events\": { \"devicechange\": { \"do\": { \"$if\": { \"$eq\": [{ \"$var\": \"value.kind\" }, \"audioinput\"] }, \"then\": { \"$devices\": \"audioinput\", \"$as\": \"mics\", \"$bubble\": true } } } } }",
        "{ \"$tag\": \"body\", \"events\": { \"devicechange\": { \"do\": { \"$setProp\": [\"#status\", \"textContent\", { \"$concat\": [{ \"$var\": \"value.label\" }, { \"$if\": { \"$var\": \"value.connected\" }, \"then\": \" connected\", \"else\": \" disconnected\" }] }] } } } }",
      ],
    },
  } as const satisfies JexsNodeSchema;

  devices(what: Args<typeof DevicesNode.schema.devices>[0]): Promise<unknown> {
    return listDevices(parseKinds(what));
  }
}

// `devicechange` reaches the elements handling it once for each device that
// came or went, found by reading the devices as the page sees them, without
// asking (the media devices, the MIDI inputs once the page has MIDI access, and
// the gamepads the page has been shown), and comparing them with the last read.
// A device the page only starts seeing, named once the microphone is allowed
// or listed once MIDI access opens, was there all along, so it is not sent.
// Changes come rarely before the page may use a device, and for media devices
// not while the page is hidden until it shows again.

/** The devices as last read, and the kinds whose devices the page saw then: a
 *  media kind with its devices named, MIDI with access open, and gamepads. */
interface Seen {
  devices: Device[];
  shown: Set<DeviceKind>;
}

let sendChange: BridgeSend | undefined;
let seen: Seen | undefined;
let reads = 0;

function seenNow(media: MediaDeviceInfo[]): Seen {
  const shown = new Set<DeviceKind>(["gamepad"]);
  for (const kind of MEDIA_KINDS) if (!hidden(media, kind)) shown.add(kind);
  if (hasMidiAccess()) shown.add("midiinput");
  return { devices: [...media.map(copyDevice), ...midiInputs(), ...gamepads()], shown };
}

/** The devices `from` has and `to` hasn't, of the kinds the page saw in both. */
function missing(from: Seen, to: Seen): Device[] {
  return from.devices.filter(d => from.shown.has(d.kind) && to.shown.has(d.kind)
    && !to.devices.some(other => other.kind === d.kind && other.deviceId === d.deviceId));
}

/** Read the devices, and with `report`, send each that came or went since the last read. */
function refresh(report: boolean): void {
  // Two changes close together may list in either order; only the last read counts.
  const read = ++reads;
  const media = typeof navigator === "undefined" ? undefined : navigator.mediaDevices;
  (media ? media.enumerateDevices() : Promise.resolve([])).then(
    list => {
      if (read !== reads) return;
      const before = seen;
      const now = seenNow(list);
      seen = now;
      if (!report || !before) return;
      for (const device of missing(before, now)) sendChange?.({ ...device, connected: false });
      for (const device of missing(now, before)) sendChange?.({ ...device, connected: true });
    },
    (err: unknown) => console.error("[Jexs] devicechange: the devices couldn't be listed:", err),
  );
}

const reportChange = (): void => refresh(true);

/** Start sending `devicechange`: the start of its bridge. It reads the devices
 *  at once, so the first change has a list to compare with. */
export function receiveDeviceChanges(send: BridgeSend): void {
  const listening = sendChange !== undefined;
  sendChange = send;
  if (listening) return;
  const media = typeof navigator === "undefined" ? undefined : navigator.mediaDevices;
  media?.addEventListener("devicechange", reportChange);
  watchMidiInputs(reportChange);
  midiAccessQuietly();
  if (typeof window !== "undefined") {
    window.addEventListener("gamepadconnected", reportChange);
    window.addEventListener("gamepaddisconnected", reportChange);
  }
  refresh(false);
}
