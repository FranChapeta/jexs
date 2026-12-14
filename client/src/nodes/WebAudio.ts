import { Node, childContext, isOwnedKey, resolve, resolveAll, runSteps } from "@jexs/core";
import type { Context, JexsNodeSchema, JexsPropertySchema, NodeValue } from "@jexs/core";
import {
  AUDIO_GRAPH, AUDIO_OWNER, AudioGraph, AudioHandle, inferGraph, makeAudio, type Fed,
} from "../audio/graph.js";
import { CLIP_SETTINGS, KIND_NAMES, isClip, kindVariants, onWorklet, settingSchema, withFields } from "../audio/kinds.js";
import { paramSchema } from "../audio/automation.js";
import { isRealtime } from "../audio/sources.js";
import { loadWorklet, type WorkletSource } from "../audio/worklet/load.js";
import { CHANNELS, SAMPLE_RATES, describe, checkOptionalNumber } from "../values.js";
import { encodeWav, WAV_BITS } from "../audio/wav.js";
import { ENCODE_FORMATS, encodableFormats, encodeCompressed } from "../audio/encode.js";

/** Bitrates an encoder is asked for: from a phone call's to well past transparent. */
const BITRATES = { min: 6000, max: 512000, integer: true };

const LATENCY_HINTS = ["interactive", "balanced", "playback"] as const;

/** The siblings a `$audio` step resolves apart from the rest. */
const INPUT_KEYS = new Set(["graph", "sources", "params"]);

/** Siblings every `$audio` takes, whatever the kind. A clip's are here too, as
 *  a clip is an expression, which no variant can select. */
const AUDIO_SIBLINGS: Record<string, JexsPropertySchema> = {
  sources: {
    markdownDescription: "What feeds the node, mixed: audio nodes, a split's channels (`split.outputs.0`), outputs (their whole mix), mic or camera tracks, streams, `<audio>`/`<video>` elements, and nodes of another graph, one or a list. A nested `$audio` here is made first and joins this node's graph. For a `merge`, entry N feeds channel N.\n\nThe handle's `sources` is this list, live: `$push`, `$remove` and `$setVars` on it connect and disconnect, and a source that ends (a clip played out, a track stopped or unplugged) leaves it. Nothing is heard unless it reaches the `sources` of an output, from `$audioOutput`.",
  },
  params: {
    type: "object",
    markdownDescription: "What modulates the node's params, by name, as `sources` feeds its input: `{ \"gain\": [{ \"$var\": \"lfo\" }] }` adds the LFO's signal to `gain`'s value. The handle's `params.gain` is that list, live.",
  },
  graph: {
    $ref: "#/$defs/_audioOutput",
    markdownDescription: "The output whose graph to make the node in, from `$audioOutput`. Nested `$audio` steps in `sources` and `params` inherit it, so it is given once, on the outermost. Without it a node joins the graph of the nodes it is fed from, or the default output's. A node of another graph in its `sources` crosses in as what it outputs.",
  },
  volume: paramSchema("The node's output level, from 0, 1 as it is (default `1`), or points to reach on the graph's clock, as any param takes: a fade. Not `gain`, which is a kind's own param."),
  muted: { type: "boolean", description: "Silence the node's output, keeping its `volume` (default `false`)." },
  bins: { type: "number", description: "How many bands the handle's `bands` reads, 1 to 128 (default `16`)." },
  once: {
    type: "boolean",
    markdownDescription: "For a node with an input, made for one use: release it once the sources it was fed have all ended (default `false`), rather than going on for the next. So a note's own filter, fed its oscillators, goes when they do, leaving the `sources` it is in. Taking sources out with `$remove` or `$setVars` doesn't end it: only sources ending do.",
  },
  at: { type: "number", description: "For a clip, an oscillator, a noise or a constant: when it starts, in seconds from now; in a render, from its start (default `0`). Not with `time`." },
  time: {
    type: "number",
    markdownDescription: "For a clip, an oscillator, a noise or a constant: when it starts, on its graph's clock, as the output's `time` reads it. Nodes given the same `time` start together to the sample, however long the steps making them take, which `at` can't promise: a timeline reads `time` once and starts every clip from it. A time already past starts it at once. Not with `at`.",
  },
  duration: { type: "number", description: "For a clip, an oscillator, a noise or a constant: how long it plays, in seconds (default: a clip to its end, the others until stopped)." },
  offset: { type: "number", description: "For a clip: where in it to start, in seconds (default `0`)." },
  ...Object.fromEntries(Object.entries(CLIP_SETTINGS).map(([key, s]) => [key, settingSchema(s)])),
};

/** The graph a `$audio` step goes into, given its `graph` and the one its
 *  scope carries: a nested step may only repeat the graph of the node it is in. */
function chosenGraph(raw: unknown, context: Context): AudioGraph | undefined {
  const inherited: unknown = Reflect.get(context, AUDIO_GRAPH);
  const carried = inherited instanceof AudioGraph ? inherited : undefined;
  if (raw === undefined) return carried;
  if (!(raw instanceof AudioGraph)) throw new Error(`$audio: \`graph\` is an output from $audioOutput, not ${describe(raw)}`);
  if (carried && carried !== raw) {
    throw new Error(carried.isRender()
      ? "$audio: inside $audioRender, nodes go into the render's own graph; leave `graph` out"
      : "$audio: a nested `$audio` may only repeat the `graph` of the node it is in");
  }
  return raw;
}

/**
 * Resolve a node's `sources` and `params` in a scope carrying its graph, so
 * nested `$audio` steps go into it, and collecting the handles they make into
 * `owned`. What those steps write with `$as` is copied back out, so a nested
 * `$as` names its handle beside the outer step, as written.
 */
function resolveFed(def: Record<string, unknown>, context: Context, graph: AudioGraph | undefined, owned: AudioHandle[], then: (fed: Fed) => NodeValue): NodeValue {
  if (def.sources === undefined && def.params === undefined) return then({});
  const extra: Record<PropertyKey, unknown> = { [AUDIO_OWNER]: owned };
  if (graph) extra[AUDIO_GRAPH] = graph;
  const scope = childContext(context, extra);
  return resolveAll([def.sources, def.params], scope, ([sources, params]) => {
    for (const key of Object.keys(scope)) Node.setContextValue(context, key, scope[key]);
    return then({ sources, params });
  });
}

/** Bytes handed to `decodeAudioData`, which detaches its buffer, so a copy:
 *  the template may hold on to what it fetched. */
async function toArrayBuffer(value: unknown): Promise<ArrayBuffer> {
  if (value instanceof ArrayBuffer) return value.slice(0);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice().buffer;
  if (typeof Blob !== "undefined" && value instanceof Blob) return value.arrayBuffer();
  throw new Error(`$audioDecode takes a file's bytes, an ArrayBuffer, a typed array or a Blob (what \`{ "$fetch": "/kick.wav" }\` gives), not ${describe(value)}`);
}

/** Resume a realtime graph the browser started suspended: the step making a
 *  node is usually a click's, the gesture a context needs. */
function wake(graph: AudioGraph): void {
  const ctx = graph.context();
  if (isRealtime(ctx) && ctx.state === "suspended") {
    void Promise.resolve(ctx.resume()).catch(() => { /* waits for a gesture */ });
  }
}

export class WebAudioNode extends Node {
  /** The realtime graphs this node built, for `dispose` to close. A render's
   *  graph never escapes it, and a graph keeps no list of its nodes: closing
   *  its context frees them all. */
  readonly graphs = new Set<AudioGraph>();

  /** The default graph, built on first use and again after it is stopped. */
  defaultGraph: AudioGraph | null = null;

  /** `worklet` is where Jexs's audio worklet is served (or a function that finds
   *  it, as `boot()`'s does), which a clip played with
   *  `preservesPitch`, a `pitchShift` node and a node's `loudness` run on;
   *  without it they throw. */
  constructor(readonly worklet?: WorkletSource) {
    super();
  }

  static schemaDefs = {
    _audioClip: {
      type: "object",
      description: "A clip: decoded audio, the browser's `AudioBuffer`, held whole in memory. Its fields are read by path.",
      properties: {
        duration: { type: "number", description: "Its length in seconds." },
        sampleRate: { type: "number", description: "Samples per second." },
        numberOfChannels: { type: "number", description: "How many channels." },
        length: { type: "number", description: "Its length in samples." },
        channels: {
          type: "array",
          description: "Each channel's samples, from -1 to 1: `clip.channels.0` is the first. A block of them is `$slice`, its peak `$max`, its energy `$vectorDot` with itself. They are the clip's own, so writing a sample changes the clip.",
        },
        loudness: { $ref: "#/$defs/_audioLoudness", description: "How loud it is, as broadcast and streaming measure it (EBU R128): `clip.loudness.integrated` in LUFS. Measured on the first read, which reads every sample (about half a second for a 3-minute stereo song), and kept, so samples written after it leave it as it was." },
      },
    },
    _audioLoudness: {
      type: "object",
      description: "A clip's loudness, by ITU-R BS.1770-4 and EBU R128, as every loudness meter reports it. A clip with nothing loud enough to count (silence, or under 400 ms) reads -Infinity.",
      properties: {
        integrated: { type: "number", description: "The whole clip's loudness, in LUFS, gated so silence and quiet passages don't pull it down: what streaming services normalize to (about -14 LUFS) and broadcast to (-23)." },
        momentaryMax: { type: "number", description: "The loudest 400 ms, in LUFS." },
        shortTermMax: { type: "number", description: "The loudest 3 seconds, in LUFS." },
        range: { type: "number", description: "How much the loudness varies over the clip, in LU (EBU Tech 3342): a few for a compressed pop song, 15 or more for film or classical. 0 for a clip under 3 seconds." },
        truePeak: { type: "number", description: "The highest the signal reaches, between samples as well as on them, in dBTP: above about -1, a lossy encoding (Opus, AAC, MP3) may clip." },
      },
    },
    _audioLiveLoudness: {
      type: "object",
      description: "A node's loudness as it plays, by ITU-R BS.1770-4 and EBU R128: the figures a clip's `loudness` has, of what it has played since the first read or since set to `null`, and its loudness now. Each changes ten times a second. Nothing loud enough to count reads -Infinity.",
      properties: {
        momentary: { type: "number", description: "The last 400 ms, in LUFS: the fast meter." },
        shortTerm: { type: "number", description: "The last 3 seconds, in LUFS: the steady meter mixes are judged by." },
        integrated: { type: "number", description: "All of it so far, in LUFS, gated as a clip's is." },
        momentaryMax: { type: "number", description: "The loudest 400 ms so far, in LUFS." },
        shortTermMax: { type: "number", description: "The loudest 3 seconds so far, in LUFS." },
        range: { type: "number", description: "How much the loudness has varied so far, in LU (EBU Tech 3342)." },
        truePeak: { type: "number", description: "The highest it has reached so far, between samples as well as on them, in dBTP." },
      },
    },
    _audioOutput: {
      type: "object",
      description: "An output, from `$audioOutput`: the speakers of one Web Audio graph, with its own clock and device. Its fields are read by path; `sources`, `volume`, `muted` and the listener's are settable.",
      properties: {
        sources: { type: "array", description: "What is heard, as a live list, as a node's `sources` is: `$push`, `$remove` and `$setVars` on it rewire, and a source that ends leaves it." },
        volume: { type: "number", description: "The whole mix's level, settable, to a number or to points as a node's is." },
        muted: { type: "boolean", description: "Whether the whole mix is silenced, settable." },
        level: { type: "number", description: "The whole mix's level now, 0 to 1, as a node's `level`. `undefined` once stopped." },
        peak: { type: "number", description: "The whole mix's sample peak now, as a node's `peak`. `undefined` once stopped." },
        levels: { type: "array", items: { type: "number" }, description: "The whole mix's `level` of each side, left then right, as a node's `levels`. `undefined` once stopped." },
        peaks: { type: "array", items: { type: "number" }, description: "The whole mix's `peak` of each side, left then right, as a node's `peaks`. `undefined` once stopped." },
        bands: { type: "array", items: { type: "number" }, description: "The whole mix as bands, as a node's `bands`. `undefined` once stopped." },
        waveform: { type: "array", items: { type: "number" }, description: "The whole mix's latest frame of samples, as a node's `waveform`. `undefined` once stopped." },
        pitch: { $ref: "#/$defs/_audioPitch", description: "The whole mix's pitch now, as a node's `pitch`. `undefined` for silence and once stopped." },
        loudness: { $ref: "#/$defs/_audioLiveLoudness", description: "The whole mix's loudness, live, as a node's `loudness`, settable to `null` to measure afresh. `undefined` once stopped." },
        stream: { $ref: "#/$defs/_mediaStream", description: "The whole mix as a `MediaStream`, as a node's `stream`. `undefined` once stopped." },
        listener: { type: "object", description: "Where the listener is, for `panner` nodes: `positionX/Y/Z`, `forwardX/Y/Z` and `upX/Y/Z`, each settable." },
        time: { type: "number", description: "The graph's clock, in seconds." },
        sampleRate: { type: "number", description: "Samples per second." },
        latency: { type: "number", description: "Seconds from a sample's `time` on the clock to its being heard: the browser's processing and the device's output (Safari gives only the first). It can change when the device does, so read it when it is needed. A render's is 0." },
        closed: { type: "boolean", description: "Whether it was stopped." },
      },
    },
    _audioHandle: {
      type: "object",
      description: "An audio node, from `$audio`. Its kind's settings are fields read and set by path (`lp.frequency`, settable with `$setVars`); an AudioParam set live glides there over about 5 ms, so a slider doesn't click, and one set to a list of points (`_audioPoint`) reaches them on the graph's clock. Read, a param gives the value last set, or while points drive it, its value as it plays. The rest are below.",
      properties: {
        kind: { type: "string", description: "Its kind, or `\"clip\"` for a clip." },
        graph: { $ref: "#/$defs/_audioOutput", description: "The output of the graph it is in." },
        sources: { type: "array", description: "What feeds it, as a live list: `$push`, `$remove` and `$setVars` on it rewire, and a source that ends leaves it. `undefined` for a node with no input." },
        volume: { type: "number", description: "Its output level, settable, to a number or to points as a param is. Muting leaves its points be." },
        muted: { type: "boolean", description: "Whether its output is silenced, settable." },
        once: { type: "boolean", description: "Whether it was made with `once`, for one use: released once its sources have all ended." },
        params: { type: "object", description: "What modulates each of its AudioParams, by name, each a live list as `sources` is." },
        outputs: { type: "array", items: { $ref: "#/$defs/_audioPort" }, description: "A `split`'s channels, each a source for another node." },
        level: { type: "number", description: "Its output's level now, the RMS of its latest frame (about 43 ms): 0 to 1, linear in dB with -60 dBFS reading 0. `undefined` once stopped." },
        peak: { type: "number", description: "Its output's sample peak now, the largest sample of the same frame `level` reads, on the same scale: 1 is full scale, or clipping past it. `undefined` once stopped." },
        levels: { type: "array", items: { type: "number" }, description: "Its output's `level` of each side, left then right, for a stereo meter: `levels.0` is the left. A mono node reads the same on both, and more channels are mixed down to two as speakers would. `undefined` once stopped." },
        peaks: { type: "array", items: { type: "number" }, description: "Its output's `peak` of each side, left then right, of the frames `levels` reads. `undefined` once stopped." },
        bands: { type: "array", items: { type: "number" }, description: "Its output as `bins` log-spaced bands, low to high, each 0 to 1. `undefined` once stopped." },
        waveform: { type: "array", items: { type: "number" }, description: "Its output's latest frame, the one `level` reads (about 43 ms): its samples, -1 to 1, for drawing a waveform or an oscilloscope. The same array, refilled as the clock moves, so read it each frame rather than keeping it. `undefined` once stopped." },
        pitch: { $ref: "#/$defs/_audioPitch", description: "Its output's pitch now, from its latest 4096 samples (about 85 ms at 48 kHz), for a tuner: `pitch.name` and `pitch.cents`. One note at a time: a chord reads the period its notes share, a note below them (C, E and G read a C two octaves down), clearly, so a tuner tunes a string at a time. Noise reads a low `clarity`. `undefined` for silence and once stopped." },
        loudness: { $ref: "#/$defs/_audioLiveLoudness", description: "Its output's loudness as broadcast and streaming measure it (EBU R128), live: `loudness.shortTerm` now and `loudness.integrated` so far, in LUFS, figured as a clip's are, so a song as it plays reads what its export does. Measured from the first read on, every sample, on the audio worklet, so the first read loads it and reads silence. Set it to `null` to measure afresh from now, as a song starts playing. Not in a render, whose clip has its own `loudness`. `undefined` once stopped." },
        stream: { $ref: "#/$defs/_mediaStream", description: "Its output as a `MediaStream`, the same one on every read, for what outside Jexs takes a stream. Jexs's own take the node itself: `$mediaRecord`, an element's `srcObject`, rtc, and `sources` in another graph. `undefined` once it has ended." },
        playing: { type: "boolean", description: "For a clip, an oscillator, a noise or a constant: whether it still plays. `undefined` for other nodes." },
        ended: { type: "boolean", description: "Whether it is done for good: stopped, ended by itself, or its graph closed. A recording reads `ended` too, and a track its `readyState` `\"ended\"`." },
      },
    },
    _audioPitch: {
      type: "object",
      description: "A pitch, as a node's `pitch` reads it.",
      properties: {
        frequency: { type: "number", description: "In Hz." },
        note: { type: "number", description: "The nearest note, numbered as MIDI numbers it, as a `midinoteon` event's `note` is: 69 is A4, at 440 Hz. So a sung or played note drives what a keyboard's would." },
        name: { type: "string", description: "That note's name and octave, with sharps: `\"A4\"`, `\"C#3\"`." },
        cents: { type: "number", description: "How far from that note, -50 to 50 cents: flat below 0, sharp above." },
        clarity: { type: "number", description: "How periodic the sound is, 0 to 1: about 1 for a clear note, lower as noise covers it, below which `cents` can't be trusted. A tuner shows a reading above about 0.8." },
      },
    },
    _audioPoint: {
      type: "object",
      description: "A point a param (or `volume`) reaches on the graph's clock. Given a list of them, a param jumps to the first and goes from each to the next by its `curve`. Setting points again drops what was scheduled from their first point's time on, holding the value reached there, so a timeline sets them again from a moment just ahead; setting a number drops them from now on, so a control moved live overrides them.",
      properties: {
        time: { type: "number", description: "When it is reached, on the graph's clock, as `time` on a clip; in a render, from its start." },
        value: { type: "number", description: "The value reached. The first point may leave it out, to start from where the param is at its `time`, by what was scheduled for then: a release fades from wherever a note's envelope got to, whichever point it was between." },
        curve: {
          type: "string",
          enum: ["linear", "exponential", "step"],
          description: "How it is reached from the point before: `\"linear\"` (the default), `\"exponential\"` (even-sounding for volume and frequency, between values of one sign, neither 0), or `\"step\"` (a jump at `time`). The first point is jumped to.",
        },
      },
      required: ["time"],
    },
    _audioPort: {
      type: "object",
      description: "One channel of a `split` (`split.outputs.N`), a source for another node.",
      properties: { index: { type: "number", description: "Which channel it is." } },
    },
    _mediaStream: {
      type: "object",
      description: "A `MediaStream`: live audio or video, as a value. Its tracks are not reached by path; it goes where streams go (a node's `sources`, rtc, an element's `srcObject`).",
    },
  };

  static schema: JexsNodeSchema = {
    audio: {
      // A kind by name, or a clip, which only an expression gives.
      type: ["string", "object"],
      enum: KIND_NAMES,
      output: { $ref: "#/$defs/_audioHandle" },
      markdownDescription: "Makes an audio node fed by its `sources`, as an expression of its inputs: a kind (`\"gain\"`, `\"filter\"`, `\"oscillator\"`, ...) with its settings as siblings, or a clip (from `$audioDecode`) given as the value itself, which plays it. Live media (a mic or camera track, a stream, an `<audio>`/`<video>` element) goes straight into a node's `sources`. What is heard is what reaches an output's `sources`, from `$audioOutput`.\n\nA clip plays at once (or at `at`) and is released when it ends, leaving the `sources` it is in, so each step is a new play and an effect fired twice overlaps; `loop` with `loopStart` and `loopEnd` repeats a section of it. Other nodes never end by themselves: a node goes on when what fed it ends, for the next source, unless made with `once`, for one use, which releases it with the last of them, as a note's own filter goes with its oscillators.\n\nAn element in `sources` is heard only through the graph from then on, as browsers route it once and for good; pause and play the element itself to keep it connected.\n\nStore the handle with `$as` to read and set it by path: its settings, `volume`, `muted`, `sources`, `params`, and the taps `level`, `peak`, `levels`, `peaks`, `bands` and `stream`. In an event handler, add `$bubble` so other handlers see it. `$mediaStop` stops it; replacing a handle that is still looping leaves the old one playing.",
      examples: [
        "{ \"$audio\": { \"$var\": \"song\" }, \"loop\": true, \"volume\": 0.6, \"$as\": \"music\" }",
        "{ \"$audio\": \"gain\", \"sources\": [{ \"$var\": \"mic\" }], \"$as\": \"voice\" }",
        "{ \"$audio\": \"compressor\", \"ratio\": 4, \"sources\": [{ \"$audio\": \"filter\", \"type\": \"highpass\", \"frequency\": 90, \"sources\": [{ \"$var\": \"mic\" }] }] }",
        "{ \"$audio\": \"gain\", \"gain\": 0.5, \"params\": { \"gain\": [{ \"$audio\": \"oscillator\", \"frequency\": 5 }] }, \"sources\": [{ \"$var\": \"voice\" }] }",
        "{ \"$push\": [{ \"$var\": \"drums.sources\" }, { \"$audio\": { \"$var\": \"snare\" } }] }",
      ],
      siblings: AUDIO_SIBLINGS,
      variants: kindVariants(),
    },
    audioOutput: {
      type: "boolean",
      output: { $ref: "#/$defs/_audioOutput" },
      markdownDescription: "The speakers, as a node taking `sources`: what it lists is heard. `true` is the default output, the same one each time, built on first use; inside `$audioRender`, the render's. Its `sources` here add to what it plays already, as the default output is shared; the output's own `sources` is that list, live, as a node's is. Its `volume`, `muted`, `level`, `peak`, `bands` and `stream` are the whole mix's.\n\nWith options it is a new output: one more Web Audio graph, with its own clock, rate and device. Graphs are islands, each on its own clock: a node of another graph in a `sources` crosses in as what it outputs, so a cue mix goes to headphones as it is.\n\nA realtime output starts once the page has had a gesture, such as the click that plays the first sound.",
      examples: [
        "{ \"$audioOutput\": true, \"sources\": [{ \"$audio\": { \"$var\": \"kick\" } }] }",
        "{ \"$audioOutput\": true, \"$as\": \"studio\" }",
        "{ \"$audioOutput\": true, \"sink\": { \"$var\": \"headphones.deviceId\" }, \"sources\": [{ \"$var\": \"cue\" }], \"$as\": \"monitor\" }",
        "{ \"$audioOutput\": true, \"sampleRate\": 16000, \"$as\": \"speech\" }",
      ],
      siblings: {
        sources: { markdownDescription: "What to play, added to what the output plays already: what a node's `sources` takes, one or a list. A nested `$audio` here is made in the output's graph." },
        sampleRate: { type: "number", description: "Samples per second (default: the output device's)." },
        latencyHint: {
          type: ["string", "number"],
          description: "`\"interactive\"` (the default, for live input), `\"balanced\"`, `\"playback\"` (steadier, for listening), or a latency in seconds.",
        },
        sink: { type: "string", description: "The output device's `deviceId`, from `$devices`. Chromium only for now: elsewhere it throws." },
      },
    },
    audioDecode: {
      output: { $ref: "#/$defs/_audioClip" },
      markdownDescription: "Decodes a file's bytes into a clip: an ArrayBuffer, a typed array or a Blob, in any format the browser decodes. Every browser takes WAV, MP3, AAC (M4A) and FLAC; Opus and Vorbis decode in Chrome and Firefox, and in Safari only in recent versions.\n\nA clip is held whole as float32 samples, about 90 MB for a 4-minute stereo song, so it suits effects, loops, takes and anything edited. A long track plays through an `<audio>` element, which streams, in a node's `sources`.",
      outputDescription: "The clip. Bytes that can't be decoded throw, saying why.",
      examples: [
        "{ \"$audioDecode\": { \"$fetch\": \"/sounds/kick.wav\" }, \"$as\": \"kick\" }",
      ],
      siblings: {
        sampleRate: { type: "number", description: "The rate to decode to (default `48000`); any graph plays it, resampling as needed." },
      },
    },
    audioEncode: {
      output: { type: "object", $ref: "#/$defs/_blob" },
      markdownDescription: "Encodes a clip as a file at the clip's own rate and channels, for a download, an upload, storage, or `$audioDecode` again.\n\nBy default a WAV: 16-bit, about 10 MB per stereo minute, which every player takes; 24-bit, as studios deliver; or 32-bit float, the clip exactly as it is, which keeps a take or a mix to be worked on again without losing anything.\n\n`format` compresses it with the browser's own encoder, faster than realtime: `\"opus\"`, an Ogg Opus file, the best sound for its size, which current browsers play; or `\"aac\"`, an M4A, which every player and phone plays. A minute of stereo is about 1 MB as Opus at 128 kb/s, and 1.4 MB as AAC at 192 kb/s. Each is cut to the clip's length; Opus is made at 48 kHz, so a clip at another rate starts under a millisecond late in Chrome. Which formats this browser encodes is up to it, and its system for AAC: `$audioFormats` lists them, and one it can't encode throws, naming those it can. Compressed formats take mono or stereo.",
      outputDescription: "A blob typed `audio/wav`, `audio/ogg; codecs=opus` or `audio/mp4`, which a `$fetch` body sends with that Content-Type; for Opus and AAC, a promise of it.",
      examples: [
        "{ \"$audioEncode\": { \"$var\": \"take\" }, \"$as\": \"wav\" }",
        "{ \"$audioEncode\": { \"$var\": \"mix\" }, \"bits\": 24 }",
        "{ \"$audioEncode\": { \"$var\": \"mix\" }, \"format\": \"opus\", \"bitrate\": 96000 }",
      ],
      siblings: {
        format: { type: "string", enum: [...ENCODE_FORMATS], default: "wav", description: "The file: `\"wav\"`, uncompressed; `\"opus\"`, Ogg Opus; or `\"aac\"`, M4A." },
        bits: { type: "number", enum: [...WAV_BITS], default: 16, description: "For a WAV, bits a sample: `16`, `24`, or `32` for floats, the clip exactly as it is." },
        bitrate: { type: "number", description: "For Opus and AAC, bits a second: by default 64000 a channel for Opus and 96000 for AAC, 128 and 192 kb/s in stereo, about the best either gets for music. Lower is smaller: Opus keeps speech clear at 32000. Opus takes any from 6000 to 510000; an AAC encoder often takes only a few, such as Chrome's on Windows 96000, 128000, 160000 or 192000 in stereo, and one it won't take throws." },
      },
    },
    audioFormats: {
      type: "boolean",
      output: { type: "array", items: { type: "string", enum: [...ENCODE_FORMATS] } },
      markdownDescription: "The formats `$audioEncode` can write in this browser, asked of its encoders for a stereo clip at 48 kHz: `\"wav\"` always, and `\"opus\"` and `\"aac\"` where it encodes them, such as for an export dialog to offer only those. AAC depends on the system: Chrome on Linux has none.",
      outputDescription: "A promise of the list, such as `[\"wav\", \"opus\", \"aac\"]`.",
      examples: ["{ \"$audioFormats\": true, \"$as\": \"formats\" }"],
    },
    audioRender: {
      type: "number",
      output: { $ref: "#/$defs/_audioClip" },
      markdownDescription: "Renders `do` into a clip of this many seconds, faster than realtime: the steps run against a graph of the render's own, which their `$audio` steps go into without naming it, and what reaches `{ \"$audioOutput\": true }` there is what the clip holds. So the same stored steps that play live export with `{ \"$audioRender\": 30, \"do\": { \"$runVar\": \"song\" } }`.\n\nInside it `at` counts from the render's start and params are set exactly. A render has no live input, so a track, stream or element in `sources` throws there. Its graph is finished once it renders, so a handle made inside reads `ended` after.\n\nEvery node made is processed from the moment it is made, so a render of many notes made all at once, before it starts, is slow. With `onTick`, the render stops every `every` seconds to run those steps, which make just what plays soon, as live playback makes notes a little ahead: a song of hundreds of notes renders several times faster.",
      outputDescription: "The rendered clip.",
      examples: [
        "{ \"$audioRender\": 2, \"do\": { \"$audioOutput\": true, \"sources\": [{ \"$audio\": { \"$var\": \"kick\" }, \"at\": 0 }, { \"$audio\": { \"$var\": \"kick\" }, \"at\": 1 }] }, \"$as\": \"loop\" }",
        "{ \"$audioEncode\": { \"$audioRender\": 30, \"do\": { \"$runVar\": \"song\" } } }",
        "{ \"$audioRender\": 180, \"do\": { \"$runVar\": \"setup\" }, \"every\": 1, \"onTick\": { \"$runVar\": \"scheduleNext2Seconds\" } }",
      ],
      siblings: {
        do: { steps: true, required: true, description: "The steps building what is rendered." },
        onTick: { steps: true, description: "Steps run as the render goes: once after `do`, then every `every` seconds of it, the render waiting for them each time, `time` holding the render's clock. Make in them what plays from a little after `time`, up to the next run or beyond, rather than the whole render's worth in `do`. A run that throws doesn't stop the render, which throws that error once done." },
        every: { type: "number", description: "Seconds of the render between runs of `onTick` (default `1`, at least `0.01`). Needs `onTick`." },
        sampleRate: { type: "number", description: "Samples per second (default `48000`, as graphs and decoded clips have, so the clip plays without resampling; `44100` for a CD-rate export)." },
        channels: { type: "number", description: "How many channels (default `2`)." },
      },
    },
  };

  audio(def: Record<string, unknown>, context: Context): NodeValue {
    // `sources` and `params` resolve after the rest, in a scope carrying the
    // graph, so nested `$audio` steps go into it and are made first.
    const keys = Object.keys(def).filter(key => !isOwnedKey(key) && !INPUT_KEYS.has(key));
    return resolveAll([def.$audio, def.graph, ...keys.map(key => def[key])], context, ([what, graphRaw, ...values]) => {
      const given = Object.fromEntries(keys.map((key, i) => [key, values[i]]));
      const graph = chosenGraph(graphRaw, context);
      const owned: AudioHandle[] = [];
      return resolveFed(def, context, graph, owned, fed => {
        const into = graph ?? inferGraph(fed) ?? getDefaultGraph(this);
        wake(into);
        const make = (): AudioHandle => {
          const handle = makeAudio(into, what, given, fed, owned);
          const owner: unknown = Reflect.get(context, AUDIO_OWNER);
          if (Array.isArray(owner)) owner.push(handle);
          return handle;
        };
        // A clip played with its speed and pitch apart, and a kind such as
        // `pitchShift`, run on the audio worklet, loaded first.
        const use = isClip(what)
          ? given.preservesPitch === true ? "a clip with `preservesPitch`" : undefined
          : typeof what === "string" && onWorklet(what) ? `a \`${what}\` node` : undefined;
        if (use === undefined) return make();
        if (this.worklet === undefined) throw new Error(`$audio: ${use} needs the audio worklet's URL, given as \`new WebAudioNode(url)\`; \`boot()\` gives it`);
        return loadWorklet(into.context(), this.worklet, `$audio: ${use}`).then(make);
      });
    });
  }

  audioOutput(def: Record<string, unknown>, context: Context): NodeValue {
    return resolveAll([def.$audioOutput, def.sampleRate, def.latencyHint, def.sink], context, ([value, rate, hint, sink]) => {
      if (value !== true) throw new Error(`$audioOutput takes \`true\`, with its options as siblings, not ${describe(value)}`);
      const inherited: unknown = Reflect.get(context, AUDIO_GRAPH);
      const render = inherited instanceof AudioGraph && inherited.isRender() ? inherited : undefined;
      const fresh = rate !== undefined || hint !== undefined || sink !== undefined;
      if (render && fresh) throw new Error("$audioOutput: inside $audioRender, the output is the render's; leave out `sampleRate`, `latencyHint` and `sink`");
      const fill = (graph: AudioGraph): NodeValue => {
        wake(graph);
        // A new output that can't take its sources is let go with the step.
        const fail = (err: unknown): never => {
          if (fresh) graph.close();
          throw err;
        };
        try {
          const done = resolveFed({ sources: def.sources }, context, graph, [], ({ sources }) => {
            if (sources !== undefined) graph.sources = [...graph.sources, ...(Array.isArray(sources) ? sources : [sources])];
            return graph;
          });
          return done instanceof Promise ? done.catch(fail) : done;
        } catch (err) {
          return fail(err);
        }
      };
      const options: AudioContextOptions = {};
      const sampleRate = checkOptionalNumber("audioOutput", "sampleRate", rate, SAMPLE_RATES);
      if (sampleRate !== undefined) options.sampleRate = sampleRate;
      if (typeof hint === "number") options.latencyHint = hint;
      else if (hint !== undefined) options.latencyHint = this.getOption(hint, LATENCY_HINTS, "$audioOutput latencyHint");
      const made = fresh ? newOutput(this, options, sink) : render ?? getDefaultGraph(this);
      return made instanceof Promise ? made.then(fill) : fill(made);
    });
  }

  audioDecode(def: Record<string, unknown>, context: Context): NodeValue {
    return resolveAll([def.$audioDecode, def.sampleRate], context, async ([value, rate]) => {
      const sampleRate = checkOptionalNumber("audioDecode", "sampleRate", rate, SAMPLE_RATES) ?? 48000;
      const bytes = await toArrayBuffer(value);
      try {
        return withFields(await new OfflineAudioContext(1, 1, sampleRate).decodeAudioData(bytes));
      } catch (err) {
        throw new Error(`$audioDecode could not decode the bytes: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
      }
    });
  }

  audioEncode(def: Record<string, unknown>, context: Context): NodeValue {
    return resolveAll([def.$audioEncode, def.format, def.bits, def.bitrate], context, ([clip, formatRaw, bitsRaw, bitrateRaw]) => {
      if (!isClip(clip)) throw new Error(`$audioEncode takes a clip (from $audioDecode, $audioRender or a capture), not ${describe(clip)}`);
      const format = formatRaw === undefined ? "wav" : ENCODE_FORMATS.find(f => f === formatRaw);
      if (format === undefined) throw new Error(`$audioEncode: \`format\` is ${ENCODE_FORMATS.map(f => `"${f}"`).join(", ")}, not ${describe(formatRaw)}`);
      if (format === "wav") {
        if (bitrateRaw !== undefined) throw new Error("$audioEncode: a WAV isn't compressed, so it takes `bits` rather than `bitrate`");
        const bits = bitsRaw === undefined ? 16 : WAV_BITS.find(b => b === bitsRaw);
        if (bits === undefined) throw new Error(`$audioEncode: \`bits\` is 16, 24 or 32, not ${describe(bitsRaw)}`);
        return encodeWav(clip, bits);
      }
      if (bitsRaw !== undefined) throw new Error(`$audioEncode: ${format} is compressed, so it takes \`bitrate\` rather than \`bits\``);
      return encodeCompressed(clip, format, checkOptionalNumber("audioEncode", "bitrate", bitrateRaw, BITRATES));
    });
  }

  audioFormats(def: Record<string, unknown>, context: Context): NodeValue {
    return resolveAll([def.$audioFormats], context, () => encodableFormats());
  }

  audioRender(def: Record<string, unknown>, context: Context): NodeValue {
    return resolveAll([def.$audioRender, def.sampleRate, def.channels, def.every], context, async ([lengthRaw, rateRaw, channelsRaw, everyRaw]) => {
      // The op's own value, so it is named as one rather than as a sibling.
      const length = typeof lengthRaw === "number" || typeof lengthRaw === "string" ? Number(lengthRaw) : NaN;
      if (!(length > 0 && Number.isFinite(length))) throw new Error(`$audioRender takes a length in seconds, above 0, not ${describe(lengthRaw)}`);
      const sampleRate = checkOptionalNumber("audioRender", "sampleRate", rateRaw, SAMPLE_RATES) ?? 48000;
      const channels = checkOptionalNumber("audioRender", "channels", channelsRaw, CHANNELS) ?? 2;
      if (def.do === undefined) throw new Error("$audioRender needs `do`: the steps building what is rendered");
      if (everyRaw !== undefined && def.onTick === undefined) throw new Error("$audioRender: `every` is how often `onTick` runs, so it needs `onTick`");
      // At least 10 ms apart, so no two runs fall in the same block of samples, where the render can't be held twice.
      const every = checkOptionalNumber("audioRender", "every", everyRaw, { min: 0.01 }) ?? 1;
      const ctx = new OfflineAudioContext(channels, Math.max(1, Math.round(length * sampleRate)), sampleRate);
      const graph = new AudioGraph(ctx);
      const scope = childContext(context, { [AUDIO_GRAPH]: graph });
      try {
        await runSteps(def.do, scope);
        // A render already going can't be stopped, so a run that fails lets the rest render, and the render throws its error once done.
        let failure: { error: unknown } | undefined;
        const tick = async (): Promise<void> => {
          if (failure) return;
          try {
            await runSteps(def.onTick, childContext(scope, { time: ctx.currentTime }));
          } catch (error) {
            failure = { error };
          }
        };
        if (def.onTick !== undefined) {
          await tick();
          for (let i = 1; i * every < length; i++) {
            ctx.suspend(i * every)
              .then(tick)
              .then(() => ctx.resume())
              .catch((error: unknown) => {
                failure ??= { error };
              });
          }
        }
        const clip = withFields(await ctx.startRendering());
        if (failure) throw failure.error;
        return clip;
      } finally {
        graph.close();
      }
    });
  }

  /** Close every graph this node built. Called by `resolver.destroy()`. */
  dispose(): void {
    // Each one closing leaves the set, so the set ends empty.
    for (const graph of [...this.graphs]) graph.close();
  }
}

// The helpers below take the node rather than living on it: every method on a
// Node registers as a dispatch key, so only the ops and `dispose` can be methods.

/** A new output with the options of a `$audioOutput` step, ready once its device is. */
function newOutput(node: WebAudioNode, options: AudioContextOptions, sink: unknown): AudioGraph | Promise<AudioGraph> {
  if (sink !== undefined && typeof sink !== "string") throw new Error(`$audioOutput: \`sink\` is an output device's deviceId from $devices, not ${describe(sink)}`);
  const graph = buildGraph(node, options);
  if (sink === undefined) return graph;
  const ctx = graph.context();
  const setSinkId: unknown = Reflect.get(ctx, "setSinkId");
  if (typeof setSinkId !== "function") {
    graph.close();
    throw new Error("$audioOutput: this browser can't send an output to another device (`sink`); Chromium can");
  }
  return Promise.resolve(setSinkId.call(ctx, sink)).then(() => graph, (err: unknown) => {
    graph.close();
    throw new Error(`$audioOutput: the output device ${JSON.stringify(sink)} could not be used: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  });
}

/** A realtime graph the node keeps until it closes, by `$mediaStop` or `dispose`. */
function buildGraph(node: WebAudioNode, options?: AudioContextOptions): AudioGraph {
  const graph = new AudioGraph(new AudioContext(options), {
    worklet: node.worklet,
    onClose: () => {
      node.graphs.delete(graph);
      if (node.defaultGraph === graph) node.defaultGraph = null;
    },
  });
  node.graphs.add(graph);
  return graph;
}

/** The default graph, built on first use and again after it was stopped. */
function getDefaultGraph(node: WebAudioNode): AudioGraph {
  if (!node.defaultGraph || node.defaultGraph.closed) node.defaultGraph = buildGraph(node);
  return node.defaultGraph;
}
