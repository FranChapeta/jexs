import type { JexsMethodSchema, JexsPropertySchema } from "@jexs/core";
import { CHANNELS, checkFlag, describe, checkNumber } from "../values.js";
import { paramSchema } from "./automation.js";
import { measureLoudness, type Loudness } from "./loudness.js";
import { isStretchSource } from "./worklet/stretchSource.js";
import { makePitchShifter, shiftLatency } from "./worklet/pitchShifter.js";

/**
 * A kind's setting, as a sibling when the node is made and as a field of its
 * handle after: an AudioParam, or a plain property of the node.
 */
export interface Setting {
  description: string;
  /** An AudioParam of the node: set live, gliding in a realtime graph, or
   *  given points to reach on the graph's clock, and modulated by what
   *  `params.<name>` lists. */
  param?: true;
  /** Taken when the node is made. Reading it is fine; setting it after throws. */
  fixed?: true;
  /** The node refuses to be made without it. */
  required?: true;
  /** The literal's shape, for the schema and the check of a plain setting. */
  schema?: JexsPropertySchema;
  /** How a plain setting reaches the node, given the setting's name, when it
   *  is not a number written to the same-named property. */
  set?: (node: AudioNode, value: unknown, name: string) => void;
  /** How a plain setting is read back, when it is not a same-named property. */
  get?: (node: AudioNode) => unknown;
}

/** One built-in node kind: what makes it, and what it takes. */
export interface Kind {
  markdownDescription: string;
  /** Make the node, given the step's siblings; the rest of the settings are set after. */
  make(ctx: BaseAudioContext, given: Record<string, unknown>): AudioNode;
  /** Settings in the order they apply: a convolver's `normalize` before its `clip`. */
  settings: Record<string, Setting>;
  /** Starts on the graph clock at `at` and stops after `duration` or when stopped. */
  scheduled?: true;
  /** Where in its buffer a buffer-playing kind starts, in seconds. */
  offset?: (node: AudioNode) => number;
  /** The side with a channel each: a merge's inputs, fed by position in its
   *  `sources`, or a split's `outputs`, each a source of its own. */
  ports?: "inputs" | "outputs";
  /** Read-only fields beside the settings, such as a compressor's reduction. */
  extras?: Record<string, { description: string; get(node: AudioNode): unknown }>;
  /** Runs on Jexs's audio worklet, which `$audio` loads before making it. */
  worklet?: true;
}

function toNumbers(name: string, value: unknown): number[] {
  if (!Array.isArray(value)) throw new Error(`$audio: \`${name}\` is an array of numbers, not ${describe(value)}`);
  return value.map((n, i) => checkNumber("audio", `${name}.${i}`, n));
}

function checkOption(name: string, value: unknown, allowed: readonly string[]): string {
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw new Error(`$audio: \`${name}\` is one of ${allowed.join(", ")}, not ${describe(value)}`);
  }
  return value;
}

/** A plain setting of one of `allowed`, written to the same-named property. */
function option(description: string, allowed: readonly string[]): Setting {
  return {
    description,
    schema: { type: "string", enum: allowed },
    set: (node, value, name) => { Reflect.set(node, name, checkOption(name, value, allowed)); },
  };
}

/** The clip each convolver was given, which its handle reads back, rather than the copy at its graph's rate. */
const impulses = new WeakMap<AudioNode, AudioBuffer>();
/** Each clip's copies at other rates, made once per rate. */
const copies = new WeakMap<AudioBuffer, Map<number, AudioBuffer>>();

/**
 * `clip` at `rate`, interpolated linearly between its samples. A convolver
 * takes only a clip at its graph's own rate, and a clip is decoded at a rate of
 * its own, so the same impulse response serves a live graph and a render at
 * another rate. An impulse response's top octave is quiet, so the aliasing
 * linear interpolation lets through is too.
 */
function atRate(clip: AudioBuffer, rate: number): AudioBuffer {
  if (clip.sampleRate === rate) return clip;
  let byRate = copies.get(clip);
  const made = byRate?.get(rate);
  if (made) return made;
  const step = clip.sampleRate / rate;
  const length = Math.max(1, Math.round(clip.length / step));
  const copy = new AudioBuffer({ length, numberOfChannels: clip.numberOfChannels, sampleRate: rate });
  for (let c = 0; c < clip.numberOfChannels; c++) {
    const from = clip.getChannelData(c);
    const to = new Float32Array(length);
    for (let i = 0; i < length; i++) {
      const at = i * step;
      const j = Math.floor(at);
      const a = from[j] ?? 0;
      to[i] = a + ((from[j + 1] ?? a) - a) * (at - j);
    }
    copy.copyToChannel(to, c);
  }
  if (!byRate) copies.set(clip, byRate = new Map());
  byRate.set(rate, copy);
  return copy;
}

function param(description: string): Setting {
  return { description, param: true };
}

function plainNumber(description: string): Setting {
  return { description, schema: { type: "number" } };
}

/** A plain setting of true or false, written to the same-named property. */
function flag(description: string): Setting {
  return {
    description,
    schema: { type: "boolean" },
    set: (node, value, name) => { Reflect.set(node, name, checkFlag("audio", name, value)); },
  };
}

const NUMBERS: JexsPropertySchema = { type: "array", items: { type: "number" } };

/** A split's or merge's channel count, fixed when it is made. */
function channelCount(side: "output" | "input"): Setting {
  return { description: `How many channels, one ${side} each (default \`6\`).`, fixed: true, schema: { type: "number" } };
}

function readChannels(given: Record<string, unknown>): number {
  return given.channels === undefined ? 6 : checkNumber("audio", "channels", given.channels, CHANNELS);
}

const OSCILLATOR_TYPES = ["sine", "square", "sawtooth", "triangle", "custom"] as const;
const FILTER_TYPES = ["lowpass", "highpass", "bandpass", "lowshelf", "highshelf", "peaking", "notch", "allpass"] as const;

/** How late a DynamicsCompressorNode plays what it is fed: the browsers'
 *  compressor looks 6 ms ahead, in whole frames, rounded down. */
function compressorLatency(rate: number): number {
  return Math.floor(0.006 * rate) / rate;
}

/** Seconds of noise a `noise` node loops: long enough that the loop isn't heard. */
const NOISE_SECONDS = 2;
/** Each graph's noise, made once at its rate. */
const noises = new WeakMap<BaseAudioContext, AudioBuffer>();

/**
 * `ctx`'s white noise: uniform samples from -1 to 1, from a seeded generator,
 * so a render makes the same sound each time.
 */
function noiseBuffer(ctx: BaseAudioContext): AudioBuffer {
  const made = noises.get(ctx);
  if (made) return made;
  const length = Math.round(NOISE_SECONDS * ctx.sampleRate);
  const buffer = new AudioBuffer({ length, numberOfChannels: 1, sampleRate: ctx.sampleRate });
  const samples = new Float32Array(length);
  let seed = 0x2f6b3a1d;
  for (let i = 0; i < length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    samples[i] = seed / 0x80000000 - 1;
  }
  buffer.copyToChannel(samples, 0);
  noises.set(ctx, buffer);
  return buffer;
}

/** The panner's AudioParams, three axes each of position and orientation. */
const PANNER_PARAMS = Object.fromEntries(
  ["position", "orientation"].flatMap(what => ["X", "Y", "Z"].map(axis => [
    `${what}${axis}`,
    param(`The source's ${what} on the ${axis} axis${what === "orientation" ? ", as a direction vector" : ""}.`),
  ])),
);

const KINDS: Readonly<Record<string, Kind>> = {
  gain: {
    markdownDescription: "A gain: scales what it is fed, and mixes everything fed to it. The bus to mix into, and the depth of a modulation.",
    make: ctx => ctx.createGain(),
    settings: { gain: param("The gain, 1 for as fed (default `1`). Not the output level, which is `volume`.") },
  },
  oscillator: {
    markdownDescription: "A tone, from -1 to 1, so it usually feeds a `gain`. It starts at `at` and stops after `duration` or at `$mediaStop`, and can't restart, so each note is a new node. At a few Hz it is an LFO: in a node's `params` it gives tremolo on `gain`, and vibrato or FM on an oscillator's `frequency`. Starting or stopping one, or a gain jumping, clicks without an envelope, which scheduled automation will give.",
    make(ctx, given) {
      const osc = ctx.createOscillator();
      if (given.type === "custom") {
        if (given.real === undefined || given.imag === undefined) throw new Error("$audio: a `custom` oscillator needs `real` and `imag`");
        osc.setPeriodicWave(ctx.createPeriodicWave(toNumbers("real", given.real), toNumbers("imag", given.imag)));
      } else if (given.real !== undefined || given.imag !== undefined) {
        throw new Error("$audio: `real` and `imag` make a custom wave, so they need `type: \"custom\"`");
      }
      return osc;
    },
    settings: {
      type: {
        description: "The wave: `\"sine\"` (pure, the default), `\"square\"` (hollow), `\"sawtooth\"` (bright), `\"triangle\"` (soft), or `\"custom\"` with `real` and `imag`. `\"custom\"` is given when the node is made.",
        schema: { type: "string", enum: OSCILLATOR_TYPES },
        set(node, value) {
          const type = checkOption("type", value, OSCILLATOR_TYPES);
          if (type === "custom") {
            if (Reflect.get(node, "type") === "custom") return;
            throw new Error("$audio: a `custom` oscillator is made with `real` and `imag`, so `type` can't become `\"custom\"` after");
          }
          Reflect.set(node, "type", type);
        },
      },
      frequency: param("The pitch in Hz (default `440`)."),
      detune: param("Fine pitch in cents, 100 to a semitone (default `0`)."),
      real: { description: "A `custom` wave's cosine terms, by harmonic, for `createPeriodicWave`.", fixed: true, schema: NUMBERS },
      imag: { description: "A `custom` wave's sine terms, by harmonic, for `createPeriodicWave`.", fixed: true, schema: NUMBERS },
    },
    scheduled: true,
  },
  noise: {
    markdownDescription: "White noise, from -1 to 1, every frequency at once: the hiss of a snare, a hat or a clap through a filter and a short envelope, wind, or a sweep's riser. Like an oscillator it starts at `at` and stops after `duration` or at `$mediaStop`, so each hit is a new node. It loops a few seconds of noise its graph makes once, each node from a place of its own, so two at once aren't the same sound.",
    make(ctx) {
      const node = ctx.createBufferSource();
      node.buffer = noiseBuffer(ctx);
      node.loop = true;
      return node;
    },
    settings: {},
    scheduled: true,
    offset: () => Math.random() * NOISE_SECONDS,
  },
  constant: {
    markdownDescription: "A steady value, `offset`, as a signal: one node in the `params` of many, so one slider moves them all, each offset from its own value. It starts at `at` and stops after `duration` or at `$mediaStop`.",
    make: ctx => ctx.createConstantSource(),
    settings: { offset: param("The value it outputs (default `1`).") },
    scheduled: true,
  },
  filter: {
    markdownDescription: "A biquad filter: a lowpass or highpass, a band, a shelf or peak EQ, a notch, or an allpass.",
    make: ctx => ctx.createBiquadFilter(),
    settings: {
      type: option("The filter: `\"lowpass\"` (the default), `\"highpass\"`, `\"bandpass\"`, `\"lowshelf\"`, `\"highshelf\"`, `\"peaking\"`, `\"notch\"` or `\"allpass\"`.", FILTER_TYPES),
      frequency: param("The cutoff or centre frequency in Hz (default `350`)."),
      Q: param("The resonance or bandwidth (default `1`)."),
      gain: param("The boost or cut in dB, for the shelves and `peaking` (default `0`). Not the output level, which is `volume`."),
      detune: param("Detunes `frequency`, in cents (default `0`)."),
    },
  },
  iir: {
    markdownDescription: "A general IIR filter from its coefficients, fixed when it is made.",
    make: (ctx, given) => ctx.createIIRFilter(toNumbers("feedforward", given.feedforward), toNumbers("feedback", given.feedback)),
    settings: {
      feedforward: { description: "The feedforward coefficients, up to 20.", fixed: true, required: true, schema: NUMBERS },
      feedback: { description: "The feedback coefficients, up to 20, the first not 0.", fixed: true, required: true, schema: NUMBERS },
    },
  },
  compressor: {
    markdownDescription: "A compressor: evens out loudness, so what is louder than `threshold` comes out `ratio` times less so. Its handle's `reduction` reads how much it is taking off, in dB, for a meter. It hears 6 ms ahead of what it plays, so it can clamp down before a peak, and so plays what it is fed `latency` seconds late, whatever its settings.",
    make: ctx => ctx.createDynamicsCompressor(),
    settings: {
      threshold: param("Where compression starts, in dB (default `-24`)."),
      knee: param("How gradually it starts above the threshold, in dB (default `30`)."),
      ratio: param("How many dB in for each dB out above the threshold (default `12`)."),
      attack: param("Seconds to clamp down (default `0.003`)."),
      release: param("Seconds to let go (default `0.25`)."),
    },
    extras: {
      reduction: { description: "How much it is reducing now, in dB (0 or less).", get: node => Reflect.get(node, "reduction") },
      latency: { description: "How late it plays what it is fed, in seconds: its look-ahead, 6 ms in whole samples of its graph's rate (0.006 at 48 kHz, 264 samples at 44.1 kHz), so a dry copy through a `delay` of as much lines up with it.", get: node => compressorLatency(node.context.sampleRate) },
    },
  },
  delay: {
    markdownDescription: "A delay line. A feedback loop is fine: `$push` a later node onto its `sources`.",
    make: (ctx, given) => ctx.createDelay(given.maxDelay === undefined ? 1 : checkNumber("audio", "maxDelay", given.maxDelay, { above: 0, max: 180 })),
    settings: {
      delayTime: param("The delay in seconds (default `0`), up to `maxDelay`."),
      maxDelay: { description: "The longest `delayTime` can be, in seconds, up to 180 (default `1`).", fixed: true, schema: { type: "number" } },
    },
  },
  pitchShift: {
    markdownDescription: "Moves what it is fed up or down in pitch as it plays, at its own speed: a harmony beside a voice, a bass an octave below, a wobble from an LFO in its `params.detune`. Read in overlapping grains, as a clip's `preservesPitch` is, which blurs a sharp attack slightly, most at large shifts. It must hear a little ahead of what it plays to move it up, so it plays what it is fed `latency` seconds late, about 37 ms whatever `detune` is. Runs on Jexs's audio worklet, so it needs the worklet's URL, as a clip with `preservesPitch` does.",
    make: ctx => makePitchShifter(ctx),
    settings: {
      detune: param("How far it moves the pitch, in cents, 100 to a semitone (default `0`): up to `1200`, an octave up, and down to `-2400`, two octaves down."),
    },
    extras: {
      latency: { description: "How late it plays what it is fed, in seconds: the same whatever `detune` is, so a dry copy through a `delay` of as much lines up with it.", get: node => shiftLatency(node.context) },
    },
    worklet: true,
  },
  convolver: {
    markdownDescription: "A convolution: reverb, a cabinet or a room, from the recording of one (an impulse response) as a clip.",
    make: ctx => ctx.createConvolver(),
    settings: {
      normalize: flag("Scale the impulse response to an even level (default `true`). Applies to the next `clip` set."),
      clip: {
        description: "The impulse response, a clip from `$audioDecode`. One at another sample rate than its graph's is resampled to it.",
        schema: { $ref: "#/$defs/_audioClip" },
        set(node, value) {
          if (!isClip(value)) throw new Error(`$audio: a convolver's \`clip\` is a clip from $audioDecode, not ${describe(value)}`);
          Reflect.set(node, "buffer", atRate(value, node.context.sampleRate));
          impulses.set(node, value);
        },
        get: node => impulses.get(node) ?? Reflect.get(node, "buffer"),
      },
    },
  },
  shaper: {
    markdownDescription: "A wave shaper: distortion and saturation, mapping each sample through `curve`.",
    make: ctx => ctx.createWaveShaper(),
    settings: {
      curve: {
        description: "The transfer curve, from input -1 to 1 spread evenly across it.",
        schema: NUMBERS,
        set: (node, value) => { Reflect.set(node, "curve", Float32Array.from(toNumbers("curve", value))); },
      },
      oversample: option("Oversampling against aliasing: `\"none\"` (the default), `\"2x\"` or `\"4x\"`.", ["none", "2x", "4x"]),
    },
  },
  pan: {
    markdownDescription: "A stereo panner.",
    make: ctx => ctx.createStereoPanner(),
    settings: { pan: param("From -1 (left) to 1 (right), 0 in the middle (the default).") },
  },
  panner: {
    markdownDescription: "A 3D panner: the source placed in space, heard relative to the graph's `listener`.",
    make: ctx => ctx.createPanner(),
    settings: {
      ...PANNER_PARAMS,
      panningModel: option("`\"equalpower\"` (the default) or `\"HRTF\"`, which sounds more like space on headphones.", ["equalpower", "HRTF"]),
      distanceModel: option("How it fades with distance: `\"inverse\"` (the default), `\"linear\"` or `\"exponential\"`.", ["linear", "inverse", "exponential"]),
      refDistance: plainNumber("The distance it starts fading at (default `1`)."),
      maxDistance: plainNumber("The distance past which it fades no more (default `10000`)."),
      rolloffFactor: plainNumber("How fast it fades (default `1`)."),
      coneInnerAngle: plainNumber("Degrees of its full-level cone (default `360`)."),
      coneOuterAngle: plainNumber("Degrees past which it is at `coneOuterGain` (default `360`)."),
      coneOuterGain: plainNumber("Its level outside the outer cone (default `0`)."),
    },
  },
  split: {
    markdownDescription: "Splits channels apart: `split.outputs.N` is channel N, a source for another node, such as one input of an audio interface. The split itself is no source.",
    make: (ctx, given) => ctx.createChannelSplitter(readChannels(given)),
    settings: { channels: channelCount("output") },
    ports: "outputs",
  },
  merge: {
    markdownDescription: "Merges sources into the channels of one output: entry N of its `sources` feeds channel N, and may be a list of its own.",
    make: (ctx, given) => ctx.createChannelMerger(readChannels(given)),
    settings: { channels: channelCount("input") },
    ports: "inputs",
  },
};

export const KIND_NAMES = Object.keys(KINDS);

/** The kind named `name`. An inherited name such as `"constructor"` is not one. */
export function getKind(name: string): Kind {
  if (!Object.hasOwn(KINDS, name)) {
    throw new Error(`$audio: "${name}" is not a kind of audio node. The kinds are ${KIND_NAMES.join(", ")}; a clip is given as the value itself`);
  }
  return KINDS[name];
}

/** Whether `name` is a kind that runs on Jexs's audio worklet. */
export function onWorklet(name: string): boolean {
  return Object.hasOwn(KINDS, name) && KINDS[name].worklet === true;
}

/** A clip node's settings. */
export const CLIP_SETTINGS: Readonly<Record<string, Setting>> = {
  loop: flag("For a clip: play it over and over until stopped (default `false`)."),
  loopStart: plainNumber("For a clip: where its loop starts, in seconds into the clip (default `0`), to loop a section of it. Settable while it plays."),
  loopEnd: plainNumber("For a clip: where its loop ends and goes back to `loopStart`, in seconds into the clip (default `0`, the clip's end). Settable while it plays."),
  playbackRate: param("For a clip: its speed, 1 as recorded (default `1`), shifting the pitch with it unless `preservesPitch`."),
  detune: param("For a clip: its pitch, in cents, 100 to a semitone (default `0`), shifting the speed with it unless `preservesPitch`."),
  preservesPitch: {
    description: "For a clip: keep its speed and pitch apart (default `false`), as an `<audio>` element's `preservesPitch` does: `playbackRate` changes only how fast it plays and `detune` only its pitch, so a loop fits a tempo and a phrase moves to another key. Read in overlapping grains on the audio thread, which costs more than a plain clip and blurs it slightly, most at large changes.",
    fixed: true,
    schema: { type: "boolean" },
    get: node => isStretchSource(node),
  },
};

/** A setting as the schema's sibling: a param takes a number, or points to reach. */
export function settingSchema(setting: Setting): JexsPropertySchema {
  const schema: JexsPropertySchema = setting.param ? paramSchema(setting.description) : { ...setting.schema };
  schema.description = setting.fixed ? `${setting.description} Fixed when the node is made.` : setting.description;
  if (setting.required) schema.required = true;
  return schema;
}

/** A clip, or the browser's AudioBuffer by any other name. */
export function isClip(value: unknown): value is AudioBuffer {
  return typeof AudioBuffer !== "undefined" && value instanceof AudioBuffer;
}

/**
 * `clip`, given the fields a path reads, as it reads properties, not methods:
 * `channels`, each channel's samples, the Float32Array the clip holds rather
 * than a copy; and `loudness` (`measureLoudness`), measured on the first read
 * and kept, as it reads every sample.
 */
export function withFields(clip: AudioBuffer): AudioBuffer {
  const channels = () => Array.from({ length: clip.numberOfChannels }, (_, c) => clip.getChannelData(c));
  let loudness: Loudness | undefined;
  Object.defineProperties(clip, {
    channels: { get: channels, configurable: true },
    loudness: { get: () => loudness ??= measureLoudness(channels(), clip.sampleRate), configurable: true },
  });
  return clip;
}

/** Each kind's settings, as the schema's variant for its name. */
export function kindVariants(): Record<string, JexsMethodSchema> {
  return Object.fromEntries(Object.entries(KINDS).map(([name, kind]) => [name, {
    markdownDescription: kind.markdownDescription,
    siblings: Object.fromEntries(Object.entries(kind.settings).map(([key, s]) => [key, settingSchema(s)])),
  }]));
}
