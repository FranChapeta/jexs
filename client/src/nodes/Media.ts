import { Node, childContext, isOwnedKey, resolveAll, runStepsDetached } from "@jexs/core";
import type { Context, JexsNodeSchema, JexsPropertySchema, NodeValue } from "@jexs/core";
import { MediaRecording, isStream, isTrack, mediaDevicesOf, mediaError, stopTrack } from "../media.js";
import { AudioGraph, AudioHandle, OUTLET, toStream } from "../audio/graph.js";
import { isRealtime, makeSource } from "../audio/sources.js";
import { CHANNELS, SAMPLE_RATES, checkFlag, checkSiblings, describe, checkOptionalNumber } from "../values.js";
import { RawRecording } from "../audio/capture.js";
import type { WorkletSource } from "../audio/worklet/load.js";

const KINDS = ["audio", "video"] as const;
type CaptureKind = typeof KINDS[number];

// The siblings each op takes, which both its schema and its checks read, so
// the two can't drift apart.

const CAPTURE_SIBLINGS: Record<string, JexsPropertySchema> = {
  device: { type: "string", description: "The `deviceId` of the device to open, from `$devices`; the default one when left out. A device that's gone throws." },
  onEnd: { steps: true, description: "Steps run when the track ends by itself: the device unplugged, or its permission revoked. `track` holds it. Not run for `$mediaStop`." },
};

const CAPTURE_KINDS: Record<CaptureKind, { markdownDescription: string; siblings: Record<string, JexsPropertySchema> }> = {
  audio: {
    markdownDescription: "A microphone. Voice processing is the browser's default, and generally gives mono: for music or several channels, turn it off.",
    siblings: {
      echoCancellation: { type: "boolean", description: "Remove what the speakers play from what the mic hears; the browser's default when left out, on for most." },
      noiseSuppression: { type: "boolean", description: "Filter steady background noise; the browser's default when left out." },
      autoGainControl: { type: "boolean", description: "Even out the level; the browser's default when left out." },
      channelCount: { type: "number", description: "How many channels to capture, such as 2 for a stereo mic or more for an interface, as near as the device allows." },
    },
  },
  video: {
    markdownDescription: "A camera.",
    siblings: {
      width: { type: "number", description: "The width wanted, in pixels, as near as the camera allows." },
      height: { type: "number", description: "The height wanted, in pixels, as near as the camera allows." },
      frameRate: { type: "number", description: "The frames per second wanted, as near as the camera allows." },
      facingMode: { type: "string", enum: ["user", "environment"], description: "On a phone, the camera facing the user (`\"user\"`) or the other way (`\"environment\"`)." },
    },
  },
};

const RAW_SIBLINGS: Record<string, JexsPropertySchema> = {
  channels: { type: "number", description: "How many channels to keep (default `1`, mixing down to mono)." },
  sampleRate: { type: "number", description: "The rate to record at, resampled to: such as `16000` for speech-to-text. The source's own when left out." },
};

const ENCODED_SIBLINGS: Record<string, JexsPropertySchema> = {
  mimeType: { type: "string", description: "The encoding, such as `\"audio/webm;codecs=opus\"`; one the browser can't record throws, listing those it can. The browser's own when left out." },
  audioBitrate: { type: "number", description: "Bits per second for its audio." },
  videoBitrate: { type: "number", description: "Bits per second for its video." },
};

const RECORD_SIBLINGS: Record<string, JexsPropertySchema> = {
  raw: {
    type: "boolean",
    default: false,
    variantBy: "value",
    description: "Record the samples, not an encoded file (default `false`).",
    variants: {
      true: {
        markdownDescription: "Records the samples of one audio source, a lossless take as a clip, or 16-bit PCM chunks with `onChunk`.",
        siblings: RAW_SIBLINGS,
      },
      false: {
        markdownDescription: "Records an encoded file.",
        siblings: ENCODED_SIBLINGS,
      },
    },
  },
  onChunk: { steps: true, description: "Steps run for what it records as it comes, `chunk` holding it: a Blob of the file, only the first carrying its header, or for `raw` an `Int16Array` of PCM, interleaved for several channels. Nothing is kept, so `$mediaStop` gives `null`." },
  interval: { type: "number", description: "Milliseconds between chunks (default `250`). Needs `onChunk`." },
};

const RAW_ONLY = Object.keys(RAW_SIBLINGS);
const ENCODED_ONLY = Object.keys(ENCODED_SIBLINGS);
const RECORD_NAMES = [...Object.keys(RECORD_SIBLINGS), ...RAW_ONLY, ...ENCODED_ONLY];

/** Types worth naming when a `mimeType` is refused, among which the browser's own are listed. */
const COMMON_TYPES = [
  "audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/mp4",
  "video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/mp4",
];

const DEFAULT_INTERVAL = 250;

const POSITIVE = { above: 0 };

/** The siblings of `def` to resolve: all but `steps`, which holds steps. */
function settingKeys(def: Record<string, unknown>, steps: string): string[] {
  return Object.keys(def).filter(key => !isOwnedKey(key) && key !== steps);
}

/** A recording the browser's MediaRecorder encodes: its chunks are kept for the
 *  file `stop` gives, or given to `onChunk` as they come. */
class EncodedRecording extends MediaRecording {
  readonly #recorder: MediaRecorder;
  readonly #chunks: Blob[] | undefined;
  #stopping: Promise<Blob | null> | undefined;

  constructor(recorder: MediaRecorder, interval: number, onChunk: ((chunk: Blob) => void) | undefined) {
    super();
    this.#recorder = recorder;
    const chunks: Blob[] | undefined = onChunk ? undefined : [];
    this.#chunks = chunks;
    recorder.ondataavailable = (e: BlobEvent) => {
      if (e.data.size === 0) return;
      if (chunks) chunks.push(e.data);
      else onChunk?.(e.data);
    };
    recorder.start(onChunk ? interval : undefined);
  }

  get state(): RecordingState { return this.#recorder.state; }
  get mimeType(): string { return this.#recorder.mimeType; }
  pause(): void { if (this.#recorder.state === "recording") this.#recorder.pause(); }
  resume(): void { if (this.#recorder.state === "paused") this.#recorder.resume(); }

  stop(): Promise<Blob | null> {
    const recorder = this.#recorder;
    const file = () => this.#chunks ? new Blob(this.#chunks, { type: recorder.mimeType }) : null;
    return this.#stopping ??= new Promise<Blob | null>((done, fail) => {
      recorder.onstop = () => done(file());
      recorder.onerror = (e: Event) => fail(new Error(`$mediaStop: the recording failed: ${String(Reflect.get(e, "error") ?? "unknown error")}`));
      if (recorder.state === "inactive") done(file());
      else recorder.stop();
    });
  }
}

export class MediaNode extends Node {
  /** What still runs, for `dispose` to stop: captured tracks and recordings. */
  readonly live = new Set<MediaStreamTrack | MediaRecording>();

  /** `worklet` is where Jexs's audio worklet is served (or a function that finds
   *  it, as `boot()`'s does), which a raw recording
   *  runs on; without it a raw recording throws. */
  constructor(readonly worklet?: WorkletSource) {
    super();
  }

  static schemaDefs = {
    _mediaTrack: {
      type: "object",
      description: "A microphone's or camera's track, a `MediaStreamTrack`, read and set by path: `enabled` (settable: false mutes a mic or blacks out a camera, and true brings it back), `kind`, `label`, `readyState` (`\"live\"` or `\"ended\"`) and `settings`. A source for `$audio`, a recording or rtc, and an element's `srcObject` for a camera.",
      properties: {
        enabled: { type: "boolean", description: "Whether it sends what it captures; settable." },
        kind: { type: "string", enum: ["audio", "video"] },
        label: { type: "string", description: "The device's name." },
        readyState: { type: "string", enum: ["live", "ended"] },
        settings: {
          type: "object",
          description: "What the device is set to now, read fresh each time (`getSettings()`): a mic's `deviceId`, `sampleRate`, `channelCount`, `latency` (seconds from sound to sample, where the browser tells it), `echoCancellation`, `noiseSuppression` and `autoGainControl`; a camera's `deviceId`, `width`, `height`, `frameRate` and `facingMode`. What a browser doesn't report is missing.",
        },
      },
    },
    _mediaRecording: {
      type: "object",
      description: "A recording, read and set by path: `ended`, `state` (`\"recording\"`, `\"paused\"` or `\"inactive\"`), `mimeType` (its encoding; undefined for a raw one), `raw`, `time`, and `paused`, settable to pause and resume it. `$mediaStop` ends it.",
      properties: {
        ended: { type: "boolean", description: "Whether it was stopped, as an audio node reads `ended`." },
        state: { type: "string", enum: ["recording", "paused", "inactive"] },
        mimeType: { type: "string" },
        raw: { type: "boolean" },
        time: { type: "number", description: "For a raw recording, when its first sample was taken, on the clock of the graph it records (`time` of an output), so a take lines up with what played: exact, where the clock read as `$mediaRecord` resolves is a moment late. Undefined until the audio thread has taken one, so read it once the recording has run, such as when it stops; undefined for an encoded one, whose start the browser doesn't tell. A track or stream is recorded through a context of its own, on its own clock." },
        paused: { type: "boolean", description: "Settable: true pauses it, false resumes it." },
      },
    },
  };

  static schema: JexsNodeSchema = {
    mediaCapture: {
      type: "string",
      enum: [...KINDS],
      output: { $ref: "#/$defs/_mediaTrack" },
      markdownDescription: "Opens a microphone (`\"audio\"`) or a camera (`\"video\"`) and gives its track. The first capture asks the user, so run it from a click; a refusal throws, saying where to allow it. `device` picks one from `$devices`, the default one when left out.\n\nThe track goes into an audio node's `sources` to be heard, metered or processed, into `$mediaRecord`, into rtc, or into an element's `srcObject` to show a camera. `enabled` set to false mutes it, and `$mediaStop` ends it, turning the device's light off and taking it out of every `sources` it is in. Stopping such a node leaves the track running, as rtc or a recording may still use it.",
      outputDescription: "The track. A page without media devices (one not on https or localhost), a refusal or a device that can't be opened throws, saying which.",
      examples: [
        "{ \"$mediaCapture\": \"audio\", \"$as\": \"mic\", \"$bubble\": true }",
        "{ \"$mediaCapture\": \"video\", \"width\": 1280, \"height\": 720, \"$as\": \"cam\" }",
      ],
      siblings: CAPTURE_SIBLINGS,
      variants: CAPTURE_KINDS,
    },
    mediaRecord: {
      output: { $ref: "#/$defs/_mediaRecording" },
      markdownDescription: "Records what it's given: a track, a stream, an audio node (what it outputs), an output (its whole mix), or a list of them, recorded together, such as a camera with an audio mix. `$mediaStop` ends it and gives what it recorded.\n\nBy default it records an encoded file, in the browser's own format unless `mimeType` asks for another: WebM with Opus (and VP8 or VP9 for video) in Chrome and Firefox, MP4 with AAC (and H.264) in Safari. `$audioDecode` makes a clip of an audio one.\n\nWith `raw: true` it records the samples themselves, for a lossless take or PCM to stream: `$mediaStop` gives a clip, at `sampleRate` with `channels`. Raw takes one audio source, no video.\n\nWith `onChunk`, what it records goes to those steps as it comes, every `interval` ms, and nothing is kept, for an upload or a stream; without it, all of it is kept until stopped.",
      outputDescription: "The recording, which `$mediaStop` ends. What it can't record, or a `mimeType` the browser can't record, throws.",
      examples: [
        "{ \"$mediaRecord\": [{ \"$var\": \"cam\" }, { \"$var\": \"mix\" }], \"$as\": \"rec\" }",
        "{ \"$mediaRecord\": { \"$var\": \"vocal\" }, \"raw\": true, \"$as\": \"take\" }",
        "{ \"$mediaRecord\": { \"$var\": \"mic\" }, \"raw\": true, \"sampleRate\": 16000, \"onChunk\": { \"$wsSend\": { \"$var\": \"chunk\" } } }",
      ],
      siblings: RECORD_SIBLINGS,
    },
    mediaStop: {
      markdownDescription: "Ends what it's given, whatever plays or records media. A recording gives what it recorded: its file, a clip for a raw one, or `null` when `onChunk` took it. A track or stream stops capturing, turning the device's light off, and leaves every `sources` it is in. An audio node is disconnected and released (a clip, oscillator, noise or constant stops playing), leaving the `sources` it is in, while the nodes it fed go on, for the next source; an output closes its graph, and every node in it with it. A list ends each of them, such as the clips a timeline started, and gives their results, and a missing value, in a list too, does nothing.",
      outputDescription: "What a recording recorded, `null` for anything else, or a list of these for a list.",
      examples: [
        "{ \"$mediaStop\": { \"$var\": \"rec\" }, \"$as\": \"file\" }",
        "{ \"$mediaStop\": [{ \"$var\": \"cam\" }, { \"$var\": \"mic\" }] }",
        "{ \"$mediaStop\": { \"$var\": \"music\" } }",
        "{ \"$mediaStop\": { \"$var\": \"vocal\" }, \"recursive\": true }",
      ],
      siblings: {
        recursive: { type: "boolean", description: "For an audio node: also stop the nodes made nested in its `sources` and `params` by the same step; nodes it reached through `$var` stay (default `false`)." },
        time: {
          type: "number",
          markdownDescription: "For a clip, an oscillator, a noise or a constant: when it stops, on its graph's clock, as `time` on `$audio` starts one. A clip stopped at a `time` that another starts at hands over to it without a gap, as a timeline edited while it plays does. A time already past stops it at once. Not with `recursive`.",
        },
      },
    },
  };

  mediaCapture(def: Record<string, unknown>, context: Context): NodeValue {
    const keys = settingKeys(def, "onEnd");
    return resolveAll([def.$mediaCapture, ...keys.map(key => def[key])], context, ([kindRaw, ...values]) => {
      const kind = KINDS.find(k => k === kindRaw);
      if (!kind) throw new Error(`$mediaCapture takes "audio" or "video", not ${describe(kindRaw)}`);
      const given = Object.fromEntries(keys.map((key, i) => [key, values[i]]));
      checkSiblings("mediaCapture", `a${kind === "audio" ? "n audio" : " video"} capture`, given, [...Object.keys(CAPTURE_SIBLINGS), ...Object.keys(CAPTURE_KINDS[kind].siblings)]);
      return captureTrack(this, kind, given, def, context);
    });
  }

  mediaRecord(def: Record<string, unknown>, context: Context): NodeValue {
    const keys = settingKeys(def, "onChunk");
    return resolveAll([def.$mediaRecord, ...keys.map(key => def[key])], context, ([what, ...values]) => {
      const given = Object.fromEntries(keys.map((key, i) => [key, values[i]]));
      checkSiblings("mediaRecord", "a recording", given, RECORD_NAMES);
      const raw = this.toBoolean(given.raw);
      for (const name of raw ? ENCODED_ONLY : RAW_ONLY) {
        if (given[name] !== undefined) throw new Error(`$mediaRecord: \`${name}\` is for ${raw ? "an encoded" : "a raw"} recording, not ${raw ? "a raw" : "an encoded"} one`);
      }
      if (given.interval !== undefined && def.onChunk === undefined) throw new Error("$mediaRecord: `interval` paces `onChunk`, so it needs one");
      const interval = checkOptionalNumber("mediaRecord", "interval", given.interval, POSITIVE) ?? DEFAULT_INTERVAL;
      const onChunk = def.onChunk === undefined ? undefined : (chunk: unknown) => {
        void runStepsDetached(def.onChunk, childContext(context, { chunk }), { step: def, logAs: "[Jexs] $mediaRecord onChunk failed:" });
      };
      const started = raw ? recordRaw(this, what, given, interval, onChunk) : recordEncoded(what, given, interval, onChunk);
      return Promise.resolve(started).then(recording => {
        this.live.add(recording);
        return recording;
      });
    });
  }

  mediaStop(def: Record<string, unknown>, context: Context): NodeValue {
    return resolveAll([def.$mediaStop, def.recursive, def.time], context, ([target, recursiveRaw, timeRaw]) => {
      // A copy, as a node's live `sources` loses what is stopped out of it.
      const items = Array.isArray(target) ? [...target] : [target];
      const time = checkOptionalNumber("mediaStop", "time", timeRaw, { min: 0 });
      const recursive = this.toBoolean(recursiveRaw);
      if (time !== undefined && recursive) throw new Error("$mediaStop takes `time` or `recursive`, not both");
      // Checked first, so a list with a wrong entry ends none of them.
      for (const item of items) {
        if (item === undefined || item === null) continue;
        if (time !== undefined) {
          if (item instanceof AudioHandle && item.playing !== undefined) continue;
          throw new Error(`$mediaStop: only a clip, an oscillator, a noise or a constant stops at a \`time\`; ${item instanceof AudioHandle ? `a \`${item.kind}\` node stops at once, without one` : `not ${describe(item)}`}`);
        }
        if (item instanceof AudioHandle || item instanceof MediaRecording || item instanceof AudioGraph || isTrack(item) || isStream(item)) continue;
        throw new Error(`$mediaStop takes a recording, an audio node or output, a track, a stream, or a list of them, not ${describe(item)}`);
      }
      if (time !== undefined) {
        for (const item of items) if (item instanceof AudioHandle) item.stopAt(time);
        return Array.isArray(target) ? items.map(() => null) : null;
      }
      const results = items.map(item => stopOne(this, item, recursive));
      return Array.isArray(target) ? Promise.all(results) : results[0];
    });
  }

  /** Stop what still runs. Called by `resolver.destroy()`. */
  dispose(): void {
    // Nothing waits on these, so a recording failing as it stops is let go.
    for (const item of this.live) void stopOne(this, item)?.catch(() => { /* stopping anyway */ });
    this.live.clear();
  }
}

// The helpers below take the node rather than living on it: every method on a
// Node registers as a dispatch key, so only the ops and `dispose` can be methods.

/** The constraints for a capture of `kind`, from its siblings. The device is
 *  asked for exactly, as the user chose it; the rest as near as it allows. */
function toConstraints(kind: CaptureKind, given: Record<string, unknown>): MediaTrackConstraints {
  const c: MediaTrackConstraints = {};
  if (given.device !== undefined) {
    if (typeof given.device !== "string" || given.device === "") throw new Error(`$mediaCapture: \`device\` is a deviceId from $devices, not ${describe(given.device)}`);
    c.deviceId = { exact: given.device };
  }
  if (kind === "audio") {
    for (const name of ["echoCancellation", "noiseSuppression", "autoGainControl"] as const) {
      if (given[name] !== undefined) c[name] = checkFlag("mediaCapture", name, given[name]);
    }
    const channels = checkOptionalNumber("mediaCapture", "channelCount", given.channelCount, CHANNELS);
    if (channels !== undefined) c.channelCount = { ideal: channels };
  } else {
    for (const name of ["width", "height", "frameRate"] as const) {
      const n = checkOptionalNumber("mediaCapture", name, given[name], POSITIVE);
      if (n !== undefined) c[name] = { ideal: n };
    }
    if (given.facingMode !== undefined) {
      if (given.facingMode !== "user" && given.facingMode !== "environment") throw new Error(`$mediaCapture: \`facingMode\` is "user" or "environment", not ${describe(given.facingMode)}`);
      c.facingMode = given.facingMode;
    }
  }
  return c;
}

async function captureTrack(node: MediaNode, kind: CaptureKind, given: Record<string, unknown>, def: Record<string, unknown>, context: Context): Promise<MediaStreamTrack> {
  const devices = mediaDevicesOf("mediaCapture");
  const constraints = toConstraints(kind, given);
  const wanted = { audio: kind === "audio", video: kind === "video" };
  let stream: MediaStream;
  try {
    stream = await devices.getUserMedia({ [kind]: Object.keys(constraints).length > 0 ? constraints : true });
  } catch (err) {
    throw mediaError("mediaCapture", wanted, err);
  }
  const track = stream.getTracks().find(t => t.kind === kind);
  if (!track) throw new Error(`$mediaCapture: the browser opened no ${kind} track`);
  // A path reads properties, so what the track is set to is one, read fresh.
  Object.defineProperty(track, "settings", { get: () => track.getSettings(), configurable: true });
  node.live.add(track);
  // Fired only when it ends by itself: `stop()` fires nothing.
  track.addEventListener("ended", () => {
    node.live.delete(track);
    if (def.onEnd !== undefined) {
      void runStepsDetached(def.onEnd, childContext(context, { track }), { step: def, logAs: "[Jexs] $mediaCapture onEnd failed:" });
    }
  }, { once: true });
  return track;
}

function recordEncoded(what: unknown, given: Record<string, unknown>, interval: number, onChunk: ((chunk: unknown) => void) | undefined): EncodedRecording {
  if (typeof MediaRecorder === "undefined") throw new Error("$mediaRecord: this browser can't record media");
  const stream = toStream("mediaRecord", what);
  const options: MediaRecorderOptions = {};
  if (given.mimeType !== undefined) {
    const type = given.mimeType;
    if (typeof type !== "string" || !MediaRecorder.isTypeSupported(type)) {
      const can = COMMON_TYPES.filter(t => MediaRecorder.isTypeSupported(t));
      throw new Error(`$mediaRecord: this browser can't record ${describe(type)}; it can record ${can.length ? can.map(t => `"${t}"`).join(", ") : "none of the common types"}`);
    }
    options.mimeType = type;
  }
  const audioBitrate = checkOptionalNumber("mediaRecord", "audioBitrate", given.audioBitrate, POSITIVE);
  if (audioBitrate !== undefined) options.audioBitsPerSecond = audioBitrate;
  const videoBitrate = checkOptionalNumber("mediaRecord", "videoBitrate", given.videoBitrate, POSITIVE);
  if (videoBitrate !== undefined) options.videoBitsPerSecond = videoBitrate;

  return new EncodedRecording(new MediaRecorder(stream, options), interval, onChunk);
}

/**
 * A raw recording of one audio source: an audio node or an output in its own
 * graph, or a track or stream through a context of the recording's own, closed
 * with it.
 */
async function recordRaw(node: MediaNode, what: unknown, given: Record<string, unknown>, interval: number, onChunk: ((chunk: unknown) => void) | undefined): Promise<RawRecording> {
  const worklet = node.worklet;
  if (worklet === undefined) throw new Error("$mediaRecord: a raw recording needs the audio worklet's URL, given as `new MediaNode(url)`; `boot()` gives it");
  if (Array.isArray(what)) throw new Error("$mediaRecord: a raw recording takes one audio source; mix several into one node to record them together");
  const channels = checkOptionalNumber("mediaRecord", "channels", given.channels, CHANNELS) ?? 1;
  const rate = checkOptionalNumber("mediaRecord", "sampleRate", given.sampleRate, SAMPLE_RATES);

  let ctx: AudioContext;
  let feed: (node: AudioNode) => () => void;
  let own: (() => void) | undefined;
  if (what instanceof AudioHandle || what instanceof AudioGraph) {
    if (what instanceof AudioGraph ? what.closed : what.ended) {
      throw new Error(`$mediaRecord: that audio ${what instanceof AudioGraph ? "output was stopped" : "node has ended"}, so it has nothing to record`);
    }
    const graph = what instanceof AudioGraph ? what : what.graph;
    const graphCtx = graph.context();
    if (!isRealtime(graphCtx)) {
      throw new Error("$mediaRecord: a render gives a clip already, so nothing in it is recorded");
    }
    const { node: out, output } = what[OUTLET]();
    if (!out) throw new Error("$mediaRecord: a split's channels are each a source, such as `split.outputs.0`; record what feeds the split, or a node one channel feeds");
    ctx = graphCtx;
    feed = node => {
      out.connect(node, output);
      return () => {
        try { out.disconnect(node, output); } catch { /* disconnected already */ }
      };
    };
  } else if (isTrack(what) || isStream(what)) {
    const stream = isTrack(what) ? new MediaStream([what]) : what;
    if (stream.getVideoTracks().length > 0 && stream.getAudioTracks().length === 0) throw new Error("$mediaRecord: a raw recording is of audio, and that has only video");
    const recordingCtx = new AudioContext();
    ctx = recordingCtx;
    const source = makeSource(recordingCtx, stream, () => { /* records silence from then on, until stopped */ });
    // Unfed when the recording stops, its context goes with it.
    const release = () => {
      source.node.disconnect();
      source.stop();
      void recordingCtx.close().catch(() => { /* closed already */ });
    };
    feed = node => {
      source.node.connect(node);
      return release;
    };
    own = release;
  } else {
    throw new Error(`$mediaRecord: a raw recording takes an audio node or output, a track or a stream, not ${describe(what)}`);
  }

  try {
    return await RawRecording.start(ctx, feed, {
      worklet,
      channels,
      sampleRate: rate ?? ctx.sampleRate,
      interval,
      onChunk,
    });
  } catch (err) {
    // Such as the worklet not served, or refused by the page's CSP.
    own?.();
    throw err;
  }
}

function stopOne(node: MediaNode, item: unknown, recursive = false): Promise<unknown> | null {
  if (item instanceof AudioHandle) {
    AudioHandle.release(item, recursive);
    return null;
  }
  if (item instanceof AudioGraph) {
    item.close();
    return null;
  }
  if (item instanceof MediaRecording) {
    node.live.delete(item);
    return item.stop();
  }
  // A track's own `stop()` fires no `ended`, so `stopTrack` takes it out of the `sources` it is in.
  for (const track of isTrack(item) ? [item] : isStream(item) ? item.getTracks() : []) {
    node.live.delete(track);
    stopTrack(track);
  }
  return null;
}
