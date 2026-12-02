import { Node, resolve } from "@jexs/core";
import type { Context, JexsNodeSchema, NodeValue } from "@jexs/core";
import type { BridgeSend } from "../events.js";
import { mediaDevicesOf, mediaError, type MediaWanted } from "../media.js";
import { midiAccess, midiAccessQuietly, midiInputs, watchMidiInputs } from "../midi.js";

const MEDIA_KINDS = ["audioinput", "audiooutput", "videoinput"] as const;
type MediaKind = typeof MEDIA_KINDS[number];
const KINDS = [...MEDIA_KINDS, "midiinput"] as const;
type DeviceKind = typeof KINDS[number];

/** A device as plain data: the browser's `MediaDeviceInfo` keeps its fields on
 *  the prototype, where `$keys`, `$merge` and `$stringify` don't see them. */
interface Device {
  kind: DeviceKind;
  deviceId: string;
  groupId: string;
  label: string;
}

function copyOf(d: MediaDeviceInfo): Device {
  return { kind: d.kind, deviceId: d.deviceId, groupId: d.groupId, label: d.label };
}

/** Whether the browser hides a kind's devices: before the page may use one, it
 *  lists at most a placeholder for the kind, with no label. */
function hidden(list: MediaDeviceInfo[], kind: MediaKind): boolean {
  return list.some(d => d.kind === kind && d.label === "");
}

/** The kinds `$devices` was given, one or a list of them. */
function kindsOf(what: unknown): DeviceKind[] {
  const list = Array.isArray(what) ? what : [what];
  return list.map(k => {
    const kind = KINDS.find(known => known === k);
    if (!kind) throw new Error(`$devices takes a kind of device or a list of them, each "audioinput", "audiooutput", "videoinput" or "midiinput", not ${JSON.stringify(k)}`);
    return kind;
  });
}

/**
 * The devices of `kinds`: the media devices first, then the MIDI inputs, which
 * need MIDI access, asked for the first time.
 */
async function listDevices(kinds: readonly DeviceKind[]): Promise<Device[]> {
  const media = kinds.filter((k): k is MediaKind => k !== "midiinput");
  const list: Device[] = media.length > 0 ? await listMedia(media) : [];
  if (kinds.includes("midiinput")) {
    await midiAccess("$devices");
    list.push(...midiInputs());
  }
  return list;
}

/**
 * The media devices of `kinds`. When some are hidden, it asks for them first,
 * with the mic for audio inputs and outputs (Chrome shows outputs to a page
 * that may use the mic) and the camera for video inputs, stops what it opened
 * at once, and lists again. Outputs hidden with the mic allowed stay hidden,
 * since asking again would show no more of them.
 */
async function listMedia(kinds: readonly MediaKind[]): Promise<Device[]> {
  const media = mediaDevicesOf("devices");
  let list = await media.enumerateDevices();
  const wanted: MediaWanted = {
    audio: (kinds.includes("audioinput") || kinds.includes("audiooutput")) && hidden(list, "audioinput"),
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
  return list.filter(d => kinds.some(k => k === d.kind)).map(copyOf);
}

export class DevicesNode extends Node {
  static schemaDefs = {
    _device: {
      type: "object",
      description: "A microphone, speaker, camera or MIDI input, as plain data.",
      properties: {
        kind: { type: "string", enum: [...KINDS], description: "`\"audioinput\"` for a microphone, `\"audiooutput\"` for a speaker or headphones, `\"videoinput\"` for a camera, `\"midiinput\"` for a MIDI keyboard or controller (its `deviceId` is the `device` of the MIDI events it sends, and its `groupId` empty)." },
        deviceId: { type: "string", description: "The device's id for this site, kept across visits: `$mediaCapture`'s `device` for an input, `$audioGraph`'s `sink` for an output. Empty for a placeholder." },
        groupId: { type: "string", description: "Shared by the devices of one piece of hardware, such as a headset's microphone and earphones." },
        label: { type: "string", description: "The device's name, such as \"USB Microphone\". Empty for a placeholder." },
      },
    },
  };

  static schema: JexsNodeSchema = {
    devices: {
      type: ["string", "array"],
      enum: [...KINDS],
      output: { type: "array", items: { $ref: "#/$defs/_device" } },
      markdownDescription: "Lists the microphones (`\"audioinput\"`), speakers (`\"audiooutput\"`), cameras (`\"videoinput\"`) or MIDI keyboards and controllers (`\"midiinput\"`), or the kinds in a list, to build a device picker. Each kind asks only for what it needs, so list just the kinds the picker shows.\n\nBrowsers name no media device to a page that may not use one yet, listing a placeholder with an empty `deviceId` and `label` instead. So when the devices asked for are hidden, it asks for the microphone or camera first, closing it at once, and lists them named; once allowed, it lists without asking. Speakers are listed with the microphone allowed, in Chromium; Firefox lists only those the user picked, and Safari none.\n\nMIDI inputs need MIDI access, which the first listing asks for. Once the page has it, the elements handling `midinoteon`, `midinoteoff`, `midicontrol` and `midipitchbend` receive what the inputs play; on a later visit, access already granted opens without asking. Safari has no Web MIDI, so a listing with `\"midiinput\"` throws there.\n\nWhen a device is plugged in or out, the elements handling `devicechange` receive the list as its `value`, read without asking, so a picker can follow it without a prompt.",
      outputDescription: "The devices, media devices first, each `{ kind, deviceId, groupId, label }`. A page with no media devices API or Web MIDI (one not served over https or from localhost), or a refusal, throws, saying which.",
      examples: [
        "{ \"$devices\": \"audioinput\", \"$as\": \"mics\" }",
        "{ \"$devices\": [\"audioinput\", \"midiinput\"], \"$as\": \"inputs\" }",
        "{ \"$tag\": \"body\", \"events\": { \"devicechange\": { \"do\": { \"$setVars\": { \"devices\": { \"$var\": \"value\" } } } } } }",
      ],
    },
  };

  devices(def: Record<string, unknown>, context: Context): NodeValue {
    return resolve(def.$devices, context, what => listDevices(kindsOf(what)));
  }
}

// `devicechange` reaches the elements handling it with the devices listed as
// the page sees them, read without asking: the media devices, and the MIDI
// inputs once the page has MIDI access. The browser fires it when that list
// changes, so rarely before the page may use a device, and not while the page
// is hidden until it shows again.

let sendChange: BridgeSend | undefined;
let changes = 0;

/** Send the devices as the page sees them now. */
function sendDevices(): void {
  // Two changes close together may list in either order; only the last sends.
  const change = ++changes;
  const media = typeof navigator === "undefined" ? undefined : navigator.mediaDevices;
  (media ? media.enumerateDevices() : Promise.resolve([])).then(
    list => { if (change === changes) sendChange?.([...list.map(copyOf), ...midiInputs()]); },
    (err: unknown) => console.error("[Jexs] devicechange: the devices couldn't be listed:", err),
  );
}

/** Start sending `devicechange`: the start of its bridge. */
export function receiveDeviceChanges(send: BridgeSend): void {
  const listening = sendChange !== undefined;
  sendChange = send;
  if (listening) return;
  const media = typeof navigator === "undefined" ? undefined : navigator.mediaDevices;
  media?.addEventListener("devicechange", sendDevices);
  watchMidiInputs(sendDevices);
  midiAccessQuietly();
}
