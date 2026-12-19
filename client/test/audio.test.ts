import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createResolver, coreNodes } from "@jexs/core";
import { WebAudioNode } from "../src/nodes/WebAudio.js";
import { MediaNode } from "../src/nodes/Media.js";
import { AudioGraph, AudioHandle } from "../src/audio/graph.js";
import { STRETCH_TIMES } from "../src/audio/worklet/processors/wsola.js";

/**
 * Web Audio stand-ins: every node records where it connects and what started
 * and stopped it, and every param records how it was set, so the tests assert
 * on the graph the steps built.
 */

class FakeParam {
  /** The glides asked of it: [value, at, timeConstant]. */
  glides: [number, number, number][] = [];
  /** The automation asked of it, by method name and arguments, in order. */
  events: [string, ...number[]][] = [];
  constructor(public value = 0) {}
  setTargetAtTime(value: number, at: number, constant: number): void { this.glides.push([value, at, constant]); }
  setValueAtTime(value: number, at: number): void { this.events.push(["set", value, at]); }
  linearRampToValueAtTime(value: number, at: number): void { this.events.push(["linear", value, at]); }
  exponentialRampToValueAtTime(value: number, at: number): void { this.events.push(["exponential", value, at]); }
  cancelAndHoldAtTime(at: number): void { this.events.push(["cancelAndHold", at]); }
  cancelScheduledValues(at: number): void { this.events.push(["cancel", at]); }
}

interface Edge { dest: unknown; output: number; input: number }

let made: FakeNode[] = [];

class FakeNode {
  edges: Edge[] = [];
  /** `fake` names what it stands in for, apart from a real node's own `type`. */
  constructor(public fake: string, public numberOfInputs = 1, public numberOfOutputs = 1) { made.push(this); }
  connect(dest: unknown, output = 0, input = 0): void { this.edges.push({ dest, output, input }); }
  disconnect(dest?: unknown, output?: number, input?: number): void {
    this.edges = dest === undefined ? [] : this.edges.filter(e => !(e.dest === dest
      && (output === undefined || e.output === output) && (input === undefined || e.input === input)));
  }
  /** Where this node outputs, by fake type. */
  targets(): unknown[] { return this.edges.map(e => e.dest); }
}

class FakeScheduled extends FakeNode {
  starts: number[][] = [];
  stops: number[] = [];
  onended: (() => void) | null = null;
  constructor(type: string) { super(type, 0, 1); }
  start(...args: number[]): void { this.starts.push(args); }
  stop(when = 0): void { this.stops.push(when); }
  end(): void { this.onended?.(); }
}

class FakeBufferSource extends FakeScheduled {
  buffer: unknown = null;
  loop = false;
  loopStart = 0;
  loopEnd = 0;
  playbackRate = new FakeParam(1);
  detune = new FakeParam(0);
  constructor() { super("bufferSource"); }
}

class FakeOscillator extends FakeScheduled {
  type = "sine";
  frequency = new FakeParam(440);
  detune = new FakeParam(0);
  wave: unknown = null;
  constructor() { super("oscillator"); }
  setPeriodicWave(wave: unknown): void { this.wave = wave; this.type = "custom"; }
}

class FakeAnalyser extends FakeNode {
  static sample = 0;
  static spectrum = -100;
  /** One sample of the frame, the first, in place of `sample`. */
  static spike: number | undefined;
  fftSize = 2048;
  minDecibels = -100;
  maxDecibels = -30;
  /** This analyser's samples, in place of the shared `sample`. */
  own: number | undefined;
  /** This analyser's samples by their place in the frame, in place of both. */
  wave: ((i: number) => number) | undefined;
  /** How many frames were read from it. */
  reads = 0;
  constructor() { super("analyser"); }
  get frequencyBinCount(): number { return this.fftSize / 2; }
  getFloatTimeDomainData(out: Float32Array): void {
    this.reads++;
    if (this.wave) {
      for (let i = 0; i < out.length; i++) out[i] = this.wave(i);
      return;
    }
    out.fill(this.own ?? FakeAnalyser.sample);
    if (FakeAnalyser.spike !== undefined) out[0] = FakeAnalyser.spike;
  }
  getFloatFrequencyData(out: Float32Array): void { out.fill(FakeAnalyser.spectrum); }
}

class FakeAudioBuffer {
  /** Each channel's samples, which the browser keeps out of reach but for `getChannelData`. */
  readonly data: Float32Array[];
  numberOfChannels: number;
  length: number;
  sampleRate: number;
  /** Positional for the tests, or the options object a real one takes. */
  constructor(...args: [number, number, number] | [{ numberOfChannels: number; length: number; sampleRate: number }]) {
    const [numberOfChannels, length, sampleRate] = args.length === 1 ? [args[0].numberOfChannels, args[0].length, args[0].sampleRate] : args;
    this.numberOfChannels = numberOfChannels;
    this.length = length;
    this.sampleRate = sampleRate;
    this.data = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
  }
  get duration(): number { return this.length / this.sampleRate; }
  getChannelData(c: number): Float32Array { return this.data[c]; }
  copyToChannel(from: Float32Array, c: number): void { this.data[c].set(from); }
}

class FakeTrack extends EventTarget {
  kind = "audio";
  readyState = "live";
  end(): void { this.readyState = "ended"; this.dispatchEvent(new Event("ended")); }
}

class FakeStream {
  constructor(public tracks: FakeTrack[] = []) {}
  getAudioTracks(): FakeTrack[] { return this.tracks.filter(t => t.kind === "audio"); }
}

class FakeMediaElement {}

class FakeAudioElement {
  static made: FakeAudioElement[] = [];
  muted = false;
  srcObject: unknown = null;
  paused = false;
  constructor() { FakeAudioElement.made.push(this); }
  play(): Promise<void> { return Promise.resolve(); }
  pause(): void { this.paused = true; }
}

class FakeBaseContext {
  currentTime = 0;
  state = "running";
  destination = new FakeNode("destination", 1, 0);
  listener = {
    positionX: new FakeParam(), positionY: new FakeParam(), positionZ: new FakeParam(),
    forwardX: new FakeParam(), forwardY: new FakeParam(), forwardZ: new FakeParam(-1),
    upX: new FakeParam(), upY: new FakeParam(1), upZ: new FakeParam(),
  };
  constructor(public sampleRate = 48000) {}
  /** The modules loaded onto its audio thread, by URL. */
  modules: string[] = [];
  audioWorklet = { addModule: async (url: string) => { this.modules.push(url); } };
  createGain() { return Object.assign(new FakeNode("gain"), { gain: new FakeParam(1) }); }
  createBufferSource() { return new FakeBufferSource(); }
  createOscillator() { return new FakeOscillator(); }
  createConstantSource() { return Object.assign(new FakeScheduled("constant"), { offset: new FakeParam(1) }); }
  createBiquadFilter() {
    return Object.assign(new FakeNode("filter"), {
      type: "lowpass", frequency: new FakeParam(350), Q: new FakeParam(1), gain: new FakeParam(0), detune: new FakeParam(0),
    });
  }
  createIIRFilter(feedforward: number[], feedback: number[]) { return Object.assign(new FakeNode("iir"), { feedforward, feedback }); }
  createDynamicsCompressor() {
    return Object.assign(new FakeNode("compressor"), {
      context: this,
      threshold: new FakeParam(-24), knee: new FakeParam(30), ratio: new FakeParam(12),
      attack: new FakeParam(0.003), release: new FakeParam(0.25), reduction: -3,
    });
  }
  createDelay(max: number) { return Object.assign(new FakeNode("delay"), { max, delayTime: new FakeParam(0) }); }
  createConvolver() { return Object.assign(new FakeNode("convolver"), { context: this, buffer: null as unknown, normalize: true }); }
  createWaveShaper() { return Object.assign(new FakeNode("shaper"), { curve: null as unknown, oversample: "none" }); }
  createStereoPanner() { return Object.assign(new FakeNode("pan"), { pan: new FakeParam(0) }); }
  createPanner() { return Object.assign(new FakeNode("panner"), { positionX: new FakeParam(), panningModel: "equalpower", refDistance: 1 }); }
  createChannelSplitter(n: number) { return new FakeNode("split", 1, n); }
  createChannelMerger(n: number) { return new FakeNode("merge", n, 1); }
  createAnalyser() { return new FakeAnalyser(); }
  createPeriodicWave(real: Float32Array, imag: Float32Array) { return { real, imag }; }
}

class FakeAudioContext extends FakeBaseContext {
  static made: FakeAudioContext[] = [];
  options: unknown;
  constructor(options?: { sampleRate?: number }) {
    super(options?.sampleRate ?? 48000);
    this.options = options;
    FakeAudioContext.made.push(this);
  }
  createMediaStreamSource(stream: FakeStream) { return Object.assign(new FakeNode("streamSource", 0, 1), { stream }); }
  createMediaElementSource(element: unknown) {
    const node = Object.assign(new FakeNode("elementSource", 0, 1), { element });
    return node;
  }
  createMediaStreamDestination() { return Object.assign(new FakeNode("streamDestination", 1, 0), { stream: new FakeStream([new FakeTrack()]) }); }
  resume(): Promise<void> { this.state = "running"; return Promise.resolve(); }
  close(): Promise<void> { this.state = "closed"; return Promise.resolve(); }
}

class FakeOfflineAudioContext extends FakeBaseContext {
  constructor(public channels: number, public length: number, sampleRate: number) { super(sampleRate); }
  decodeAudioData(bytes: ArrayBuffer): Promise<FakeAudioBuffer> {
    const header = new TextDecoder().decode(new Uint8Array(bytes).subarray(0, 4));
    // The browser detaches what it decodes, which a template's bytes must survive.
    structuredClone(bytes, { transfer: [bytes] });
    return header === "RIFF" ? Promise.resolve(new FakeAudioBuffer(1, 100, this.sampleRate)) : Promise.reject(new Error("bad header"));
  }
  /** Where the render is held (`suspend`), each released by `resume`, in order, as rendering reaches it. */
  holds: { at: number; reached: () => void }[] = [];
  private released?: () => void;
  suspend(at: number): Promise<void> {
    if (this.holds.some(h => h.at === at)) return Promise.reject(new Error("a suspend is already scheduled at that time"));
    return new Promise(reached => this.holds.push({ at, reached }));
  }
  resume(): Promise<void> {
    this.released?.();
    return Promise.resolve();
  }
  async startRendering(): Promise<FakeAudioBuffer> {
    for (const hold of [...this.holds].sort((a, b) => a.at - b.at)) {
      this.currentTime = hold.at;
      const released = new Promise<void>(resolve => { this.released = resolve; });
      hold.reached();
      await released;
    }
    this.currentTime = this.length / this.sampleRate;
    return new FakeAudioBuffer(this.channels, this.length, this.sampleRate);
  }
}

/** A processor's node: what it was made with, what it was told, and its params. */
class FakeAudioWorkletNode extends FakeNode {
  readonly posted: unknown[] = [];
  readonly port = {
    onmessage: null as ((e: { data: unknown }) => void) | null,
    postMessage: (data: unknown) => { this.posted.push(data); },
  };
  readonly parameters = new Map<string, FakeParam>([
    ["playbackRate", new FakeParam(1)], ["detune", new FakeParam(0)], ["loop", new FakeParam(0)],
    ...STRETCH_TIMES.flatMap((name): [string, FakeParam][] => [[name, new FakeParam(-1)], [`${name}Fine`, new FakeParam(0)]]),
  ]);
  /** A time given through its pair of params, in seconds. */
  time(name: string): number { return this.parameters.get(name)!.value + this.parameters.get(`${name}Fine`)!.value; }
  constructor(public context: FakeBaseContext, public name: string, public options: { numberOfInputs?: number; numberOfOutputs?: number; outputChannelCount?: number[]; processorOptions?: { clip: number; channels?: Float32Array[]; rate: number } }) {
    super("worklet", options.numberOfInputs ?? 1, options.numberOfOutputs ?? 1);
    if (!context.modules.length) throw new Error(`no processor "${name}" is registered: the module isn't loaded`);
    if (options.numberOfInputs === 0 && options.numberOfOutputs === 0) throw new Error("Number of inputs and number of outputs cannot be both zero");
  }
  /** As its processor posts, when it ends. */
  hear(data: unknown): void { this.port.onmessage?.({ data }); }
}

const globals = globalThis as unknown as Record<string, unknown>;
Object.assign(globals, {
  AudioWorkletNode: FakeAudioWorkletNode,
  AudioContext: FakeAudioContext,
  OfflineAudioContext: FakeOfflineAudioContext,
  AudioParam: FakeParam,
  AudioBuffer: FakeAudioBuffer,
  MediaStreamTrack: FakeTrack,
  MediaStream: FakeStream,
  HTMLMediaElement: FakeMediaElement,
  Audio: FakeAudioElement,
});

const resolvers: { destroy(): void }[] = [];
afterEach(() => {
  for (const r of resolvers.splice(0)) r.destroy();
  made = [];
  FakeAudioContext.made = [];
  FakeAudioElement.made = [];
  FakeAnalyser.sample = 0;
  FakeAnalyser.spectrum = -100;
  FakeAnalyser.spike = undefined;
});

/** Where the page serves the audio worklet, for clips played with `preservesPitch`. */
const WORKLET = "https://app.test/audioWorklet.js";

function setup(worklet?: string) {
  const node = new WebAudioNode(worklet);
  // `$mediaStop` stops audio nodes and graphs, as it does recordings and tracks.
  const resolve = createResolver([...coreNodes(), node, new MediaNode()]);
  resolvers.push(resolve);
  const context: Record<string, unknown> = {};
  const run = (step: unknown) => resolve(step, context);
  return { node, run, context };
}

/** Move every graph's clock on a render quantum, as the audio thread does,
 *  which is when an analyser's frame changes. */
function tick(): void {
  for (const ctx of FakeAudioContext.made) ctx.currentTime += 128 / ctx.sampleRate;
}

function clip(channels = 1, length = 4, rate = 48000): FakeAudioBuffer {
  return new FakeAudioBuffer(channels, length, rate);
}

/** The Web Audio node a handle's kind made, by type. */
function nodeOf(type: string, nth = 0): FakeNode {
  const found = made.filter(n => n.fake === type)[nth];
  assert.ok(found, `expected a ${type} node`);
  return found;
}

type FakeGain = FakeNode & { gain: FakeParam };

/** `volume`'s gain, which a handle has once its volume is given or set off 1, made first: the gain its own node connects to. */
function volumeGainOf(node: FakeNode): FakeGain {
  const gain = node.edges[0]?.dest;
  assert.ok(gain instanceof FakeNode && gain.fake === "gain", "expected the node to feed its volume gain");
  return gain as FakeGain;
}

/** `muted`'s gain, after the volume gain where a handle has both, which other nodes are then fed from. */
function levelGainOf(node: FakeNode): FakeGain {
  const gain = volumeGainOf(node).edges[0]?.dest;
  assert.ok(gain instanceof FakeNode && gain.fake === "gain", "expected the volume gain to feed the output gain");
  return gain as FakeGain;
}

/** Whether `from` reaches the speakers through what it connects to. */
function heard(from: FakeNode, seen = new Set<FakeNode>()): boolean {
  if (seen.has(from)) return false;
  seen.add(from);
  return from.edges.some(e => e.dest === FakeAudioContext.made[0]?.destination || (e.dest instanceof FakeNode && heard(e.dest, seen)));
}

// ── Clips ───────────────────────────────────────────────────────────────────

test("audioDecode: bytes become a clip, and the template's bytes survive the decode", async () => {
  const bytes = new TextEncoder().encode("RIFFdata").buffer;
  const decoded = await createResolverRun({ "$audioDecode": { $var: "bytes" } }, { bytes });
  assert.ok(decoded instanceof FakeAudioBuffer);
  assert.equal(decoded.sampleRate, 48000);
  assert.equal(bytes.byteLength, 8, "the bytes given were copied, not detached");
});

test("a clip's channels are its samples by path, which the number ops read in place", async () => {
  const { run, context } = setup();
  context.bytes = new TextEncoder().encode("RIFFdata").buffer;
  const decoded = await run({ "$audioDecode": { $var: "bytes" }, $as: "clip" }) as FakeAudioBuffer;
  decoded.data[0].set([0.25, -0.5, 1, -0.125]);
  assert.equal(await run({ $var: "clip.channels.0" }), decoded.data[0], "the clip's own samples, not a copy");
  assert.equal(await run({ $count: { $var: "clip.channels" } }), 1);
  const peaks = await run({
    $map: { $range: [0, 1] },
    item: "b",
    do: [
      { $slice: [{ $var: "clip.channels.0" }, { $multiply: [{ $var: "b" }, 2] }, { $multiply: [{ $add: [{ $var: "b" }, 1] }, 2] }], $as: "block" },
      { $merge: [{ lo: { $min: { $var: "block" } }, hi: { $max: { $var: "block" } } }] },
    ],
  });
  assert.deepEqual(peaks, [{ lo: -0.5, hi: 0.25 }, { lo: -0.125, hi: 1 }], "a waveform's peaks, a block at a time");

  await run({ "$audioRender": 1, do: [], $as: "rendered" });
  assert.equal(await run({ $count: { $var: "rendered.channels" } }), 2, "a render's clip has them too");
});

test("a clip's loudness is measured on the first read, and kept", async () => {
  const { run, context } = setup();
  context.bytes = new TextEncoder().encode("RIFFdata").buffer;
  const decoded = await run({ "$audioDecode": { $var: "bytes" }, $as: "clip" }) as FakeAudioBuffer;
  decoded.data[0].set([0.5, -0.5, 0.5, -0.5]);
  const loudness = await run({ $var: "clip.loudness" }) as Record<string, number>;
  assert.deepEqual(Object.keys(loudness), ["integrated", "momentaryMax", "shortTermMax", "range", "truePeak"]);
  assert.equal(loudness.integrated, -Infinity, "four samples are too short to count");
  assert.ok(loudness.truePeak > -6.1, "but its peak, between samples too, is read");
  assert.equal(await run({ $var: "clip.loudness.integrated" }), -Infinity, "by path");
  decoded.data[0].fill(0);
  assert.equal(await run({ $var: "clip.loudness" }), loudness, "kept, as measured on the first read");
  await run({ "$audioRender": 1, do: [], $as: "rendered" });
  assert.equal(await run({ $var: "rendered.loudness.truePeak" }), -Infinity, "a render's silent clip has one too");
});

/** One-off run with its own context, for steps that read variables. */
async function createResolverRun(step: unknown, context: Record<string, unknown>): Promise<unknown> {
  const resolve = createResolver([...coreNodes(), new WebAudioNode()]);
  resolvers.push(resolve);
  return resolve(step, context);
}

test("audioDecode: undecodable bytes and what are no bytes say so", async () => {
  await assert.rejects(
    async () => createResolverRun({ "$audioDecode": { $var: "b" } }, { b: new TextEncoder().encode("nope") }),
    /\$audioDecode could not decode the bytes: bad header/,
  );
  await assert.rejects(
    async () => createResolverRun({ "$audioDecode": "/kick.wav" }, {}),
    /\$audioDecode takes a file's bytes/,
  );
});

test("audioEncode: a clip becomes a 16-bit WAV at its rate and channels", async () => {
  const c = clip(2, 3, 44100);
  c.data[0].set([0, 1, -1]);
  c.data[1].set([0.5, -0.5, 2]);
  const blob = await createResolverRun({ "$audioEncode": { $var: "c" } }, { c }) as Blob;
  assert.equal(blob.type, "audio/wav");
  const view = new DataView(await blob.arrayBuffer());
  const text = (at: number) => String.fromCharCode(...new Uint8Array(view.buffer, at, 4));
  assert.equal(text(0), "RIFF");
  assert.equal(text(8), "WAVE");
  assert.equal(view.getUint16(22, true), 2);
  assert.equal(view.getUint32(24, true), 44100);
  assert.equal(view.getUint32(40, true), 3 * 2 * 2);
  // Interleaved, and clipped rather than wrapped.
  assert.deepEqual([0, 1, 2, 3, 4, 5].map(i => view.getInt16(44 + i * 2, true)), [0, 16384, 32767, -16384, -32768, 32767]);
  await assert.rejects(async () => createResolverRun({ "$audioEncode": "x" }, {}), /\$audioEncode takes a clip/);
});

test("audioEncode with bits writes 24-bit PCM, or 32-bit floats as the clip holds them", async () => {
  const c = clip(1, 3, 48000);
  c.data[0].set([0.5, -1, 0.123456789]);
  const view24 = new DataView(await (await createResolverRun({ "$audioEncode": { $var: "c" }, bits: 24 }, { c }) as Blob).arrayBuffer());
  assert.equal(view24.getUint16(20, true), 1, "PCM");
  assert.equal(view24.getUint16(34, true), 24);
  assert.equal(view24.getUint32(40, true), 3 * 3);
  const int24 = (at: number) => (view24.getUint8(at) | view24.getUint8(at + 1) << 8 | view24.getInt8(at + 2) << 16);
  assert.deepEqual([0, 1].map(i => int24(44 + i * 3)), [Math.round(0.5 * 0x7fffff), -0x800000]);

  const view32 = new DataView(await (await createResolverRun({ "$audioEncode": { $var: "c" }, bits: 32 }, { c }) as Blob).arrayBuffer());
  const text = (at: number) => String.fromCharCode(...new Uint8Array(view32.buffer, at, 4));
  assert.equal(view32.getUint16(20, true), 3, "IEEE float");
  assert.equal(view32.getUint16(34, true), 32);
  assert.equal(text(38), "fact");
  assert.equal(view32.getUint32(46, true), 3, "the length in frames");
  assert.equal(text(50), "data");
  assert.equal(view32.getUint32(4, true), view32.byteLength - 8);
  assert.deepEqual([0, 1, 2].map(i => view32.getFloat32(58 + i * 4, true)), Array.from(c.data[0]), "the samples exactly");

  await assert.rejects(async () => createResolverRun({ "$audioEncode": { $var: "c" }, bits: 8 }, { c }), /\$audioEncode: "bits" must be one of 16, 24, 32, got 8/);
});

/**
 * A WebCodecs audio encoder: says which codec and rate it takes, counts the
 * frames fed to it, and on flush gives a packet per 20 ms (Opus) or 1024
 * samples (AAC) of them, with the setup a container carries.
 */
class FakeEncoder {
  static supported = new Set(["opus@48000", "opus@44100", "mp4a.40.2@48000", "mp4a.40.2@44100"]);
  static configs: AudioEncoderConfig[] = [];
  static fed = 0;
  static isConfigSupported(config: AudioEncoderConfig): Promise<{ supported: boolean }> {
    return Promise.resolve({ supported: FakeEncoder.supported.has(`${config.codec}@${config.sampleRate}`) && config.numberOfChannels <= 2 });
  }
  state = "unconfigured";
  encodeQueueSize = 0;
  config: AudioEncoderConfig | undefined;
  constructor(private init: { output(chunk: unknown, meta?: unknown): void }) {}
  configure(config: AudioEncoderConfig): void {
    this.config = config;
    FakeEncoder.configs.push(config);
    this.state = "configured";
  }
  encode(data: { numberOfFrames: number }): void { FakeEncoder.fed += data.numberOfFrames; }
  flush(): Promise<void> {
    const config = this.config;
    assert.ok(config);
    const opus = config.codec === "opus";
    const step = opus ? 20000 : Math.round(1024 * 1e6 / config.sampleRate);
    const count = Math.ceil(FakeEncoder.fed / config.sampleRate * 1e6 / step) + 1;
    const description = opus ? Uint8Array.from([..."OpusHead"].map(c => c.charCodeAt(0)).concat([1, 2, 0x38, 0x01, 0x80, 0xbb, 0, 0, 0, 0, 0])) : Uint8Array.of(0x11, 0x90);
    for (let i = 0; i < count; i++) {
      const bytes = new Uint8Array(30).fill(i & 0xff);
      this.init.output({ byteLength: bytes.length, duration: step, copyTo: (to: Uint8Array) => to.set(bytes) }, i === 0 ? { decoderConfig: { description } } : undefined);
    }
    return Promise.resolve();
  }
  close(): void { this.state = "closed"; }
  addEventListener(): void { /* never full */ }
  removeEventListener(): void { /* never full */ }
}

class FakeAudioData {
  numberOfFrames: number;
  constructor(init: { numberOfFrames: number }) { this.numberOfFrames = init.numberOfFrames; }
  close(): void { /* nothing held */ }
}

/** Run `body` with the encoder above as the browser's. */
async function withEncoder(body: () => Promise<void>): Promise<void> {
  Object.assign(globals, { AudioEncoder: FakeEncoder, AudioData: FakeAudioData });
  FakeEncoder.configs = [];
  FakeEncoder.fed = 0;
  try {
    await body();
  } finally {
    delete globals.AudioEncoder;
    delete globals.AudioData;
    FakeEncoder.supported = new Set(["opus@48000", "opus@44100", "mp4a.40.2@48000", "mp4a.40.2@44100"]);
  }
}

test("audioEncode with format opus writes an Ogg Opus file through the browser's encoder", () => withEncoder(async () => {
  const c = clip(2, 4800, 48000);
  const blob = await createResolverRun({ "$audioEncode": { $var: "c" }, format: "opus" }, { c }) as Blob;
  assert.equal(blob.type, "audio/ogg; codecs=opus");
  assert.equal(new TextDecoder().decode(new Uint8Array(await blob.arrayBuffer()).subarray(0, 4)), "OggS");
  assert.deepEqual(FakeEncoder.configs, [{ codec: "opus", sampleRate: 48000, numberOfChannels: 2, bitrate: 128000 }], "64 kb/s a channel");
  assert.equal(FakeEncoder.fed, 4800 + 4800, "the clip, then a tenth of a second of silence for the encoder to finish on");
}));

test("audioEncode with format aac writes an M4A at the bitrate given", () => withEncoder(async () => {
  const c = clip(1, 4410, 44100);
  const blob = await createResolverRun({ "$audioEncode": { $var: "c" }, format: "aac", bitrate: 64000 }, { c }) as Blob;
  assert.equal(blob.type, "audio/mp4");
  assert.equal(new TextDecoder().decode(new Uint8Array(await blob.arrayBuffer()).subarray(4, 8)), "ftyp");
  assert.deepEqual(FakeEncoder.configs, [{ codec: "mp4a.40.2", sampleRate: 44100, numberOfChannels: 1, bitrate: 64000 }]);
}));

test("audioEncode at a rate the Opus encoder won't take gives it the clip at 48 kHz", () => withEncoder(async () => {
  const c = clip(2, 2205, 22050);
  await createResolverRun({ "$audioEncode": { $var: "c" }, format: "opus" }, { c });
  assert.equal(FakeEncoder.configs[0].sampleRate, 48000);
  assert.equal(FakeEncoder.fed, 4800 + 4800, "resampled to the same length");
}));

test("audioEncode refuses a format it doesn't know, siblings of another format, and what the browser can't encode", () => withEncoder(async () => {
  const c = clip(2, 100, 48000);
  const run = (step: Record<string, unknown>) => createResolverRun({ "$audioEncode": { $var: "c" }, ...step }, { c });
  await assert.rejects(async () => run({ format: "mp3" }), /\$audioEncode: "format" must be one of "wav", "opus", "aac", got "mp3"/);
  await assert.rejects(async () => run({ format: "opus", bits: 24 }), /opus is compressed, so it takes `bitrate` rather than `bits`/);
  await assert.rejects(async () => run({ bitrate: 128000 }), /a WAV isn't compressed, so it takes `bits` rather than `bitrate`/);
  await assert.rejects(async () => run({ format: "aac", bitrate: 1 }), /`bitrate`/);
  await assert.rejects(
    async () => createResolverRun({ "$audioEncode": { $var: "c" }, format: "opus" }, { c: clip(6, 100, 48000) }),
    /opus takes a mono or stereo clip, not 6 channels/,
  );
  FakeEncoder.supported.delete("mp4a.40.2@48000");
  await assert.rejects(async () => run({ format: "aac" }), /this browser can't encode aac stereo at 48000 Hz and 192000 bits a second; it encodes wav, opus$/);
}));

test("audioFormats lists what this browser encodes: WAV always, the others as its encoders say", async () => {
  assert.deepEqual(await createResolverRun({ "$audioFormats": true }, {}), ["wav"], "no WebCodecs, WAV only");
  await withEncoder(async () => {
    assert.deepEqual(await createResolverRun({ "$audioFormats": true }, {}), ["wav", "opus", "aac"]);
    FakeEncoder.supported.delete("mp4a.40.2@48000");
    assert.deepEqual(await createResolverRun({ "$audioFormats": true }, {}), ["wav", "opus"]);
  });
});

test("a clip plays at once, heard through an output, and each step is a new play", async () => {
  const { run, context } = setup();
  context.kick = clip();
  const out = await run({ "$audioOutput": true, sources: [{ "$audio": { $var: "kick" }, $as: "first" }] }) as AudioGraph;
  await run({ "$audio": { $var: "kick" }, $as: "unheard" });
  await run({ "$audioOutput": true, sources: { "$audio": { $var: "kick" }, $as: "second" } });
  const sources = made.filter((n): n is FakeBufferSource => n instanceof FakeBufferSource);
  assert.equal(sources.length, 3);
  assert.deepEqual(sources[0].starts, [[0, 0]]);
  assert.equal(heard(sources[0]), true, "through its output gain and the output");
  assert.deepEqual(sources[1].starts, [[0, 0]], "a clip no output is fed plays too");
  assert.equal(heard(sources[1]), false, "but is heard nowhere");
  assert.deepEqual([...out.sources], [context.first, context.second], "an output's sources add to what it plays");
  assert.equal(await run({ "$audioOutput": true }), out, "the default output each time");
  sources[0].end();
  assert.deepEqual([...out.sources], [context.second], "a clip that played out leaves it");
});

test("a clip's at, offset, duration, loop and rate reach the source", async () => {
  const { run, context } = setup();
  context.song = clip();
  await run({ "$audio": { $var: "song" }, at: 2, offset: 1, duration: 3, loop: true, playbackRate: "1.5", $as: "music" });
  const source = nodeOf("bufferSource") as FakeBufferSource;
  assert.deepEqual(source.starts, [[2, 1, 3]]);
  assert.equal(source.loop, true);
  assert.equal(source.playbackRate.value, 1.5, "set exactly as the node is made");
  const music = context.music as AudioHandle;
  assert.equal(music.playing, true);
  source.end();
  assert.equal(music.playing, false);
  assert.equal(music.ended, true);
  assert.equal(music.level, undefined);
});

test("loop and a convolver's normalize take true or false, nothing else", async () => {
  const { run, context } = setup();
  context.song = clip();
  await assert.rejects(async () => run({ "$audio": { $var: "song" }, loop: "yes" }), /\$audio: "loop" expects a boolean, got "yes"/);
  await run({ "$audio": "convolver", normalize: false, $as: "room" });
  assert.equal(Reflect.get(nodeOf("convolver"), "normalize"), false);
  await assert.rejects(async () => run({ "$setVars": { "room.normalize": 1 } }), /`normalize` is true or false, not 1/);
});

test("loopStart and loopEnd loop a section, and move while it plays", async () => {
  const { run, context } = setup();
  context.song = clip();
  await run({ "$audio": { $var: "song" }, loop: true, loopStart: 1, loopEnd: "2.5", $as: "music" });
  const source = nodeOf("bufferSource") as FakeBufferSource;
  assert.equal(source.loopStart, 1);
  assert.equal(source.loopEnd, 2.5);
  await run({ "$setVars": { "music.loopEnd": 3 } });
  assert.equal(source.loopEnd, 3);
  assert.equal(await run({ $var: "music.loopStart" }), 1);
  await assert.rejects(async () => run({ "$setVars": { "music.loopStart": "soon" } }), /`loopStart` is a number/);
});

test("a clip ending leaves the sources it is in: the nodes it fed play the next one", async () => {
  const { run, context } = setup();
  context.kick = clip();
  await run({ "$audio": "filter", $as: "tone", sources: [{ "$audio": "pan", $as: "bus" }] });
  const bus = nodeOf("pan");
  const tone = nodeOf("filter");
  await run({ "$push": [{ $var: "bus.sources" }, { "$audio": { $var: "kick" }, $as: "first" }] });
  const first = nodeOf("bufferSource") as FakeBufferSource;
  assert.deepEqual(first.targets(), [bus]);

  first.end();
  assert.equal((context.first as AudioHandle).ended, true);
  assert.deepEqual(first.targets(), [], "the ended clip is disconnected");
  assert.deepEqual([...(context.bus as AudioHandle).sources!], [], "and left the bus's sources");
  assert.equal((context.bus as AudioHandle).ended, false);
  assert.equal((context.tone as AudioHandle).ended, false);
  assert.deepEqual(bus.targets(), [tone], "the bus still feeds the filter");

  await run({ "$push": [{ $var: "bus.sources" }, { "$audio": { $var: "kick" }, $as: "second" }] });
  assert.deepEqual(nodeOf("bufferSource", 1).targets(), [bus]);
  assert.equal((context.second as AudioHandle).playing, true);
});

test("a node made with once is released with the last of its sources, leaving the sources it is in", async () => {
  const { run, context } = setup();
  await run({ "$audio": "gain", $as: "notes" });
  await run({ "$push": [{ $var: "notes.sources" }, { "$audio": "filter", once: true, $as: "voice", sources: [{ "$audio": "oscillator" }, { "$audio": "oscillator" }] }] });
  const notes = context.notes as AudioHandle;
  const voice = context.voice as AudioHandle;
  assert.equal(voice.once, true);
  (nodeOf("oscillator", 0) as FakeOscillator).end();
  assert.equal(voice.ended, false, "one of its sources plays on");
  (nodeOf("oscillator", 1) as FakeOscillator).end();
  assert.equal(voice.ended, true);
  assert.deepEqual(nodeOf("filter").targets(), [], "it is disconnected");
  assert.deepEqual([...notes.sources!], [], "and left the sources it was in");
  assert.equal(notes.ended, false, "the node it fed goes on");
  assert.equal(notes.once, false);

  // A track that ends is a source ending too.
  context.mic = new FakeTrack();
  await run({ "$audio": "gain", once: true, sources: [{ $var: "mic" }], $as: "take" });
  (context.mic as FakeTrack).end();
  assert.equal((context.take as AudioHandle).ended, true);

  // Taking its sources out is rewiring it, not its sources ending.
  await run({ "$audio": "filter", once: true, $as: "kept", sources: [{ "$audio": "oscillator" }] });
  await run({ "$setVars": { "kept.sources": [] } });
  assert.equal((context.kept as AudioHandle).ended, false);

  await assert.rejects(async () => run({ "$audio": "oscillator", once: true }), /`once` isn't a setting of a `oscillator` node/);
  context.kick = clip();
  await assert.rejects(async () => run({ "$audio": { $var: "kick" }, once: true }), /`once` isn't a setting of a clip/);
  await assert.rejects(async () => run({ "$audio": "gain", once: "yes" }), /\$audio: "once" expects a boolean, got "yes"/);
});

test("live media goes in sources rather than being a node, and a clip is a node rather than a source", async () => {
  const { run, context } = setup();
  context.mic = new FakeTrack();
  context.kick = clip();
  await assert.rejects(async () => run({ "$audio": { $var: "mic" } }), /a track, a stream, an element or another graph's node goes in a node's `sources`/);
  await assert.rejects(async () => run({ "$audio": "gain", sources: [{ $var: "kick" }] }), /a clip plays as a node of its own/);
  await assert.rejects(async () => run({ "$audio": "gain", sources: ["mic"] }), /`sources` takes audio nodes, outputs, a split's channels, tracks, streams and <audio>\/<video> elements, or a list of them, not "mic"/);
  await assert.rejects(async () => run({ "$audio": "oscillator", sources: [{ $var: "mic" }] }), /a `oscillator` node has no input, so no `sources`/);
  await assert.rejects(async () => run({ "$audio": "gain", params: { frequency: [] } }), /`frequency` isn't a param of a `gain` node; it has gain/);
});

// ── Kinds and settings ──────────────────────────────────────────────────────

test("a kind's settings apply as it is made, and its params glide when set live", async () => {
  const { run, context } = setup();
  await run({ "$audio": "filter", type: "highpass", frequency: 90, $as: "hp" });
  const filter = nodeOf("filter") as FakeNode & { type: string; frequency: FakeParam };
  assert.equal(filter.type, "highpass");
  assert.equal(filter.frequency.value, 90);
  assert.deepEqual(filter.frequency.glides, []);

  await run({ "$setVars": { "hp.frequency": "120" } });
  assert.deepEqual(filter.frequency.glides, [[120, 0, 0.005]], "a slider's text, gliding over 5 ms");
  assert.equal(await run({ $var: "hp.frequency" }), 120, "a read gives the value set, while it glides there");
  await assert.rejects(async () => run({ "$setVars": { "hp.frequency": "loud" } }), /`frequency` is a number, not "loud"/);
  await assert.rejects(async () => run({ "$setVars": { "hp.type": "lowest" } }), /`type` is one of lowpass/);
});

// A clip decodes at a rate of its own, and the same reverb serves a live graph
// and a render at another rate: a convolver throws on a clip at another rate.
test("a convolver takes a clip at another rate, resampled to its graph's once", async () => {
  const { run, context } = setup();
  const hall = clip(2, 480, 48000);
  hall.data[0].set([0, 1, 2, 3]);
  context.hall = hall;
  await run({ "$audioOutput": true, sampleRate: 44100, $as: "studio" });
  await run({ "$audio": "convolver", graph: { $var: "studio" }, clip: { $var: "hall" }, $as: "first" });
  await run({ "$audio": "convolver", graph: { $var: "studio" }, clip: { $var: "hall" } });
  const [first, second] = [nodeOf("convolver"), nodeOf("convolver", 1)] as (FakeNode & { buffer: FakeAudioBuffer })[];
  assert.equal(first.buffer.sampleRate, 44100);
  assert.equal(first.buffer.length, 441);
  assert.equal(first.buffer.numberOfChannels, 2);
  assert.deepEqual(Array.from(first.buffer.data[0].subarray(0, 3)), [0, 48000 / 44100, 2 * 48000 / 44100].map(Math.fround));
  assert.equal(second.buffer, first.buffer, "one copy per clip and rate");
  assert.equal((context.first as AudioHandle).clip, hall, "the handle reads the clip it was given");

  await run({ "$audio": "convolver", clip: { $var: "hall" } });
  assert.equal((nodeOf("convolver", 2) as FakeNode & { buffer: unknown }).buffer, hall, "a clip at the graph's rate as it is");
});

test("a fixed setting reads back and refuses to change", async () => {
  const { run } = setup();
  await run({ "$audio": "delay", maxDelay: 4, delayTime: 0.5, $as: "echo" });
  assert.equal((nodeOf("delay") as FakeNode & { max: number }).max, 4);
  assert.equal(await run({ $var: "echo.maxDelay" }), 4);
  await assert.rejects(async () => run({ "$setVars": { "echo.maxDelay": 8 } }), /`maxDelay` is fixed when the node is made/);
  await assert.rejects(async () => run({ "$audio": "delay", maxDelay: 200 }), /`maxDelay` is a number above 0 and up to 180, not 200/);
});

test("an unknown kind lists the kinds, and an unknown setting the node's", async () => {
  const { run } = setup();
  await assert.rejects(async () => run({ "$audio": "reverb" }), /\$audio: its value must be one of "gain", "oscillator", .*, got "reverb"/);
  await assert.rejects(async () => run({ "$audio": "constructor" }), /\$audio: its value must be one of .*, got "constructor"/);
  await assert.rejects(async () => run({ "$audio": "gain", frequency: 5 }), /\$audio: "frequency" applies only with "\$audio": "oscillator" or "filter"/);
  await assert.rejects(async () => run({ "$audio": "iir", feedback: [1] }), /\$audio needs a `feedforward` with "\$audio": "iir"/);
});

test("an oscillator starts at at, stops after duration, and is released when it ends", async () => {
  const { run, context } = setup();
  await run({ "$audio": "oscillator", frequency: 220, at: 1, duration: 2, $as: "tone" });
  const osc = nodeOf("oscillator") as FakeOscillator;
  assert.deepEqual(osc.starts, [[1]]);
  assert.deepEqual(osc.stops, [3]);
  assert.equal(osc.frequency.value, 220);
  osc.end();
  assert.equal((context.tone as AudioHandle).ended, true);
});

test("noise loops white noise its graph makes once, each node from a place of its own, and ends as an oscillator does", async () => {
  const { run, context } = setup();
  await run({ "$audio": "noise", at: 1, duration: 0.2, $as: "hiss" });
  await run({ "$audio": "noise", at: 1 });
  const [a, b] = [0, 1].map(n => nodeOf("bufferSource", n) as FakeBufferSource);
  const buffer = a.buffer;
  assert.ok(buffer instanceof FakeAudioBuffer);
  assert.equal(b.buffer, buffer, "one noise for the graph");
  assert.ok(a.loop && b.loop, "looped");
  assert.deepEqual([buffer.numberOfChannels, buffer.length], [1, 2 * buffer.sampleRate], "two seconds, mono, at the graph's rate");
  const samples = buffer.data[0];
  const mean = samples.reduce((s, v) => s + v, 0) / samples.length;
  const rms = Math.sqrt(samples.reduce((s, v) => s + v * v, 0) / samples.length);
  assert.ok(samples.every(v => v >= -1 && v < 1) && Math.abs(mean) < 0.01 && Math.abs(rms - 1 / Math.sqrt(3)) < 0.01, "uniform from -1 to 1");
  const [[when, offset, duration]] = a.starts;
  assert.deepEqual([when, duration], [1, 0.2]);
  assert.ok(offset >= 0 && offset < 2, "from somewhere in its loop");
  assert.equal(b.starts[0].length, 2, "without a duration, until stopped");
  a.end();
  assert.equal((context.hiss as AudioHandle).ended, true);
  await assert.rejects(async () => run({ "$audio": "noise", offset: 1 }), /`offset` isn't a setting of a `noise` node/);
});

test("a render's noise is the same each time", async () => {
  const { run } = setup();
  await run({ "$audioRender": 0.1, "do": { "$audioOutput": true, "sources": [{ "$audio": "noise" }] } });
  await run({ "$audioRender": 0.1, "do": { "$audioOutput": true, "sources": [{ "$audio": "noise" }] } });
  const [a, b] = [0, 1].map(n => (nodeOf("bufferSource", n) as FakeBufferSource).buffer as FakeAudioBuffer);
  assert.notEqual(a, b, "each render's graph makes its own");
  assert.deepEqual(Array.from(a.data[0].subarray(0, 64)), Array.from(b.data[0].subarray(0, 64)));
});

// A timeline reads the clock once and starts every clip from it, however long
// making them takes; `at` counts from each one's own making.
test("time starts a node on the graph's clock, and at counts from when it is made", async () => {
  const { run, context } = setup();
  context.kick = clip();
  await run({ "$audioOutput": true, $as: "out" });
  const ctx = FakeAudioContext.made[0];
  ctx.currentTime = 10;
  await run({ "$audio": { $var: "kick" }, time: 10.5, offset: 0.25 });
  ctx.currentTime = 10.2;
  await run({ "$audio": { $var: "kick" }, time: 10.5 });
  await run({ "$audio": { $var: "kick" }, at: 0.5 });
  await run({ "$audio": "oscillator", time: 11, duration: 1 });
  assert.deepEqual([0, 1, 2].map(n => (nodeOf("bufferSource", n) as FakeBufferSource).starts), [[[10.5, 0.25]], [[10.5, 0]], [[10.7, 0]]]);
  const osc = nodeOf("oscillator") as FakeOscillator;
  assert.deepEqual([osc.starts, osc.stops], [[[11]], [12]]);
  await assert.rejects(async () => run({ "$audio": { $var: "kick" }, at: 1, time: 11 }), /takes `at` \(seconds from now\) or `time` \(on the graph's clock\), not both/);
  await assert.rejects(async () => run({ "$audio": "gain", time: 1 }), /`time` isn't a setting of a `gain` node/);
});

// A timeline edited while it plays hands each clip over to its replacement at
// one moment, so nothing drops out.
test("$mediaStop with time stops a clip or oscillator then, releasing it as it ends", async () => {
  const { run, context } = setup();
  context.loop = clip();
  await run({ "$audio": "gain", $as: "bus", sources: [{ "$audio": { $var: "loop" }, loop: true, $as: "old" }] });
  await run({ "$audio": "oscillator", $as: "tone" });
  const source = nodeOf("bufferSource") as FakeBufferSource;
  await run({ "$mediaStop": [{ $var: "old" }, { $var: "tone" }], time: 12.5 });
  assert.deepEqual(source.stops, [12.5]);
  assert.deepEqual((nodeOf("oscillator") as FakeOscillator).stops, [12.5]);
  assert.equal((context.old as AudioHandle).playing, true, "it plays until then");
  assert.deepEqual([...(context.bus as AudioHandle).sources!], [context.old]);
  source.end();
  assert.equal((context.old as AudioHandle).ended, true);
  assert.deepEqual([...(context.bus as AudioHandle).sources!], [], "and leaves the sources it was in as it ends");
  await assert.rejects(async () => run({ "$mediaStop": { $var: "bus" }, time: 1 }), /only a clip, an oscillator, a noise or a constant stops at a `time`; a `gain` node stops at once/);
  await assert.rejects(async () => run({ "$mediaStop": [{ $var: "tone" }, { $var: "bus" }], time: 20 }), /a `gain` node stops at once/);
  assert.deepEqual((nodeOf("oscillator") as FakeOscillator).stops, [12.5], "a list with a node that can't stop at a time stops none of them");
  await assert.rejects(async () => run({ "$mediaStop": { $var: "tone" }, time: 1, recursive: true }), /`time` or `recursive`, not both/);
  await assert.rejects(async () => run({ "$mediaStop": { $var: "bus" }, time: -1 }), /`time`/);
});

test("a custom oscillator is made from its waves, and only then", async () => {
  const { run } = setup();
  await run({ "$audio": "oscillator", type: "custom", real: [0, 1], imag: [0, 0], $as: "organ" });
  const osc = nodeOf("oscillator") as FakeOscillator;
  assert.ok(osc.wave, "expected a periodic wave");
  await assert.rejects(async () => run({ "$audio": "oscillator", type: "custom" }), /a `custom` oscillator needs `real` and `imag`/);
  await run({ "$audio": "oscillator", $as: "plain" });
  await assert.rejects(async () => run({ "$setVars": { "plain.type": "custom" } }), /`type` can't become `"custom"` after/);
  await assert.rejects(async () => run({ "$audio": "oscillator", real: [0, 1], imag: [0, 0] }), /`real` and `imag` make a custom wave, so they need `type: "custom"`/);
  await assert.rejects(async () => run({ "$audio": "oscillator", type: "square", imag: [0, 1] }), /need `type: "custom"`/);
});

// Rounded to 32 bits, a filter's coefficients move its poles, which near the
// unit circle (a low cutoff, a high order) makes it wrong or unstable.
test("an iir filter takes its coefficients at full precision", async () => {
  const { run } = setup();
  const feedforward = [0.0000012345678901234, 0.0000024691357802468];
  const feedback = [1, -1.9999876543210987, 0.9999876543298765];
  await run({ "$audio": "iir", feedforward, feedback });
  const iir = nodeOf("iir") as FakeNode & { feedforward: number[]; feedback: number[] };
  assert.deepEqual(iir.feedforward, feedforward);
  assert.deepEqual(iir.feedback, feedback);
});

test("a number's error names what was given as other errors do", async () => {
  const { run, context } = setup();
  context.file = new Blob(["x"]);
  await assert.rejects(async () => run({ "$audio": "filter", frequency: { $var: "file" } }), /\$audio: "frequency" expects a number or an array, got a Blob/);
});

test("a compressor's reduction reads from the node", async () => {
  const { run } = setup();
  await run({ "$audio": "compressor", threshold: -18, ratio: 4, $as: "comp" });
  assert.equal(await run({ $var: "comp.reduction" }), -3);
});

test("a compressor stops with $mediaStop, though a setting of its is called release", async () => {
  const { run, context } = setup();
  await run({ "$audio": "gain", $as: "bus" });
  await run({ "$push": [{ $var: "bus.sources" }, { "$audio": "compressor", release: 0.4, $as: "comp" }] });
  assert.equal(await run({ $var: "comp.release" }), 0.4, "its release setting reads as one");
  await run({ "$mediaStop": { $var: "comp" } });
  assert.equal((context.comp as AudioHandle).ended, true);
  assert.deepEqual(nodeOf("compressor").targets(), [], "it is disconnected");
  assert.deepEqual([...(context.bus as AudioHandle).sources!], [], "and left the sources it was in");
});

test("a compressor's latency is its 6 ms look-ahead in whole frames of its graph's rate", async () => {
  const { run } = setup();
  await run({ "$audio": "compressor", $as: "comp" });
  assert.equal(await run({ $var: "comp.latency" }), 288 / 48000);
  await run({ "$audioOutput": true, sampleRate: 44100, sources: [{ "$audio": "compressor", $as: "slow" }] });
  assert.equal(await run({ $var: "slow.latency" }), 264 / 44100, "264.6 frames round down");
});

test("a split's channels are sources, and a merge's sources feed its channels by position", async () => {
  const { run } = setup();
  await run({ "$audio": "split", channels: 2, $as: "split" });
  await run({ "$audio": "merge", channels: 2, sources: [{ $var: "split.outputs.1" }, { $var: "split.outputs.0" }], $as: "swap" });
  const split = nodeOf("split");
  const merge = nodeOf("merge");
  assert.deepEqual(split.edges.map(e => [e.dest === merge, e.output, e.input]), [[true, 1, 0], [true, 0, 1]]);
  await assert.rejects(async () => run({ "$audio": "gain", sources: [{ $var: "split" }] }), /a split's channels are each a source, such as `split.outputs.0`/);
  await assert.rejects(
    async () => run({ "$push": [{ $var: "swap.sources" }, { $var: "split.outputs.0" }] }),
    /the merge has 2 channels, but `sources` names 3/,
  );
});

// ── Wiring ──────────────────────────────────────────────────────────────────

test("sources and params connect in, and nothing is heard until an output is fed it", async () => {
  const { run, context } = setup();
  await run({ "$audio": "gain", $as: "bus" });
  await run({ "$audio": "constant", $as: "macro" });
  await run({ "$audio": "gain", $as: "mix", sources: [{ $var: "bus" }], params: { gain: [{ $var: "macro" }] } });
  const mix = context.mix as AudioHandle;
  // Gains 0 and 1 are the graph's output's volume and level; then the bus's
  // own and the mix's own, as neither sets its volume or mutes.
  const busNode = nodeOf("gain", 2);
  const mixNode = nodeOf("gain", 3) as FakeGain;
  assert.deepEqual(busNode.targets(), [mixNode]);
  assert.deepEqual(nodeOf("constant").targets(), [mixNode.gain], "a param's source connects to the param");
  assert.deepEqual([...mix.sources!], [context.bus]);
  assert.deepEqual([...mix.params.gain], [context.macro]);
  assert.equal(heard(busNode), false);

  await run({ "$push": [{ $var: "mix.graph.sources" }, { $var: "mix" }] });
  assert.equal(heard(busNode), true, "the output's sources are a live list too");
  await run({ "$setVars": { "mix.graph.sources": [] } });
  assert.equal(heard(busNode), false);
});

test("an output's volume, muted and taps are the whole mix's, and it feeds a node as its mix", async () => {
  const { run, context } = setup();
  const out = await run({ "$audioOutput": true, $as: "out" }) as AudioGraph;
  // The output's volume gain, then its level, which feeds the speakers.
  const volume = nodeOf("gain", 0) as FakeGain;
  const level = nodeOf("gain", 1) as FakeGain;
  await run({ "$setVars": { "out.volume": 0.5 } });
  assert.equal(out.volume, 0.5);
  assert.deepEqual(volume.gain.glides.at(-1), [0.5, 0, 0.005]);
  await run({ "$setVars": { "out.muted": true } });
  assert.deepEqual(level.gain.glides.at(-1), [0, 0, 0.005]);
  assert.deepEqual(volume.gain.glides.at(-1), [0.5, 0, 0.005], "muting leaves the volume be");
  assert.equal(typeof out.level, "number");

  await run({ "$audio": "gain", sources: [{ $var: "out" }], $as: "meter" });
  assert.deepEqual(level.targets().includes(nodeOf("gain", 2)), true, "the mix feeds the node");
  assert.equal((context.meter as AudioHandle).graph, out, "and the node joins its graph");
  await assert.rejects(async () => run({ "$audioOutput": "yes" }), /\$audioOutput: its value expects a boolean, got "yes"/);
});

test("the README's channel strip: the mic heard dry and through the reverb, the LFO on the master's gain", async () => {
  const { run, context } = setup();
  context.mic = new FakeTrack();
  context.hall = clip();
  await run([
    {
      "$audio": "compressor", $as: "comp", threshold: -18, ratio: 4,
      sources: [{ "$audio": "filter", $as: "hp", type: "highpass", frequency: 90, sources: [{ $var: "mic" }] }],
    },
    {
      "$audioOutput": true,
      sources: [{
        "$audio": "gain", $as: "master", gain: 0.5,
        params: { gain: [{ "$audio": "gain", gain: 0.5, sources: [{ "$audio": "oscillator", $as: "lfo", frequency: 5 }] }] },
        sources: [
          { $var: "comp" },
          { "$audio": "convolver", clip: { $var: "hall" }, sources: [{ "$audio": "gain", $as: "send", gain: 0.3, sources: [{ $var: "comp" }] }] },
        ],
      }],
    },
  ]);
  const master = context.master as AudioHandle;
  assert.equal(heard(nodeOf("streamSource")), true);
  assert.equal(master.sources!.length, 2);
  assert.equal(master.params.gain.length, 1);
  assert.equal(nodeOf("compressor").edges.length, 2, "the compressor feeds the master and the send");
  assert.equal(heard(nodeOf("convolver")), true);
  for (const name of ["hp", "comp", "lfo", "send"]) assert.ok(context[name] instanceof AudioHandle, `${name} is named`);
});

test("sources is a live list: $push, $remove and $setVars rewire, and a value twice feeds once", async () => {
  const { run, context } = setup();
  await run({ "$audio": "oscillator", $as: "a" });
  await run({ "$audio": "oscillator", $as: "b" });
  await run({ "$audio": "gain", $as: "bus", sources: [{ $var: "a" }] });
  // After the output's two gains, the bus's own: the oscillators have none.
  const busNode = nodeOf("gain", 2);
  const aNode = nodeOf("oscillator", 0);
  const bNode = nodeOf("oscillator", 1);
  assert.deepEqual(aNode.targets(), [busNode]);

  await run({ "$push": [{ $var: "bus.sources" }, { $var: "b" }] });
  assert.deepEqual(bNode.targets(), [busNode]);
  await run({ "$remove": [{ $var: "bus.sources" }, 0] });
  assert.deepEqual(aNode.targets(), []);
  assert.deepEqual([...(context.bus as AudioHandle).sources!], [context.b]);

  await run({ "$setVars": { "bus.sources": [{ $var: "a" }, { $var: "a" }] } });
  assert.deepEqual(aNode.targets(), [busNode], "connected once");
  assert.deepEqual(bNode.targets(), []);
  await run({ "$remove": [{ $var: "bus.sources" }, 0] });
  assert.deepEqual(aNode.targets(), [busNode], "still in it once");

  await assert.rejects(async () => run({ "$push": [{ $var: "bus.sources" }, "nope"] }), /`sources` takes audio nodes/);
  assert.deepEqual([...(context.bus as AudioHandle).sources!], [context.a], "a bad entry changes nothing");
});

test("sources of two graphs need a graph, and with one the other graph's node crosses in as its stream", async () => {
  const { run, context } = setup();
  await run({ "$audioOutput": true, sampleRate: 16000, $as: "speech" });
  await run({ "$audio": "gain", graph: { $var: "speech" }, $as: "far" });
  await run({ "$audio": "gain", $as: "mix" });
  await assert.rejects(async () => run({ "$audio": "gain", sources: [{ $var: "far" }, { $var: "mix" }] }), /its sources are nodes of two graphs; give `graph`/);

  await run({ "$audio": "gain", graph: { $var: "speech" }, sources: [{ $var: "far" }, { $var: "mix" }], $as: "copy" });
  const source = nodeOf("streamSource") as FakeNode & { stream: FakeStream };
  const tap = made.find(n => n.fake === "streamDestination") as FakeNode & { stream: FakeStream };
  assert.equal(source.stream, tap.stream, "the other graph's node, crossing as its stream");
  assert.equal((context.copy as AudioHandle).graph, context.speech);

  await run({ "$mediaStop": { $var: "mix" } });
  assert.deepEqual([...(context.copy as AudioHandle).sources!], [context.far], "a stopped node leaves the other graph's lists too");
});

test("nested nodes are made first, join the outer graph, and their $as names them beside the outer step", async () => {
  const { run, context } = setup();
  await run({ "$audioOutput": true, sampleRate: 22050, $as: "studio" });
  await run({
    "$audio": "gain",
    graph: { $var: "studio" },
    gain: 0.5,
    $as: "depth",
    sources: [{ "$audio": "oscillator", $as: "lfo" }],
  });
  const lfo = context.lfo as AudioHandle;
  const depth = context.depth as AudioHandle;
  assert.ok(lfo instanceof AudioHandle, "the nested $as is visible after the outer step");
  assert.equal(lfo.graph, context.studio);
  assert.equal(depth.graph, context.studio);
  // Gain 0 is the graph's output and gain 1 the oscillator's level; gain 2 is the depth's own.
  assert.ok(made.indexOf(nodeOf("oscillator")) < made.indexOf(nodeOf("gain", 2)), "the nested oscillator was made before the gain");
});

test("a nested graph may only repeat the outer one, and without one a node joins its sources'", async () => {
  const { run, context } = setup();
  await run({ "$audioOutput": true, sampleRate: 16000, $as: "a" });
  await run({ "$audioOutput": true, sampleRate: 8000, $as: "b" });
  await assert.rejects(
    async () => run({ "$audio": "gain", graph: { $var: "a" }, sources: [{ "$audio": "gain", graph: { $var: "b" } }] }),
    /a nested `\$audio` may only repeat the `graph` of the node it is in/,
  );
  await run({ "$audio": "gain", graph: { $var: "b" }, $as: "bus" });
  await run({ "$audio": "gain", sources: [{ $var: "bus" }], $as: "after" });
  assert.equal((context.after as AudioHandle).graph, context.b);
});

test("mediaStop recursive stops what a step nested, not what it reached through $var", async () => {
  const { run, context } = setup();
  await run({ "$audio": "gain", $as: "master" });
  await run({
    "$audio": "pan", $as: "pan",
    sources: [{ $var: "master" }, { "$audio": "gain", $as: "depth", sources: [{ "$audio": "oscillator", $as: "lfo" }] }],
  });
  await run({ "$mediaStop": { $var: "pan" }, recursive: true });
  for (const name of ["lfo", "depth", "pan"]) assert.equal((context[name] as AudioHandle).ended, true, `${name} was stopped`);
  assert.equal((context.master as AudioHandle).ended, false);
  await assert.rejects(async () => run({ "$setVars": { "lfo.frequency": 3 } }), /that oscillator was stopped/);
  await assert.rejects(async () => run({ "$setVars": { "pan.sources": [] } }), /that pan was stopped/);
});

test("mediaStop on a live sources list stops each clip in it, leaving the node", async () => {
  const { run, context } = setup();
  context.kick = clip();
  await run({ "$audio": "gain", $as: "drums" });
  await run({ "$push": [{ $var: "drums.sources" }, { "$audio": { $var: "kick" }, $as: "one" }] });
  await run({ "$push": [{ $var: "drums.sources" }, { "$audio": { $var: "kick" }, $as: "two" }] });
  await run({ "$mediaStop": { $var: "drums.sources" } });
  assert.equal((context.one as AudioHandle).ended, true);
  assert.equal((context.two as AudioHandle).ended, true);
  assert.deepEqual([...(context.drums as AudioHandle).sources!], []);
  assert.equal((context.drums as AudioHandle).ended, false);
});

test("mediaStop takes a list of audio nodes, skipping what is missing, and stops none when an entry is wrong", async () => {
  const { run, context } = setup();
  context.kick = clip();
  await run({
    "$map": [1, 2, 3], item: "n",
    do: { "$if": { "$gt": [{ $var: "n" }, 1] }, then: { "$audio": { $var: "kick" } } },
    $as: "playing",
  });
  const playing = context.playing as (AudioHandle | undefined)[];
  assert.equal(playing[0], undefined);
  await run({ "$mediaStop": { $var: "playing" } });
  assert.ok(playing.slice(1).every(h => h?.ended), "every handle in it was stopped");

  await run({ "$audio": "gain", $as: "a" });
  await run({ "$audio": "gain", $as: "b" });
  await assert.rejects(async () => run({ "$mediaStop": [{ $var: "a" }, "b"] }), /takes a recording, an audio node or output, a track, a stream, or a list of them, not "b"/);
  assert.equal((context.a as AudioHandle).ended, false, "a wrong entry stops none of them");
  await run({ "$mediaStop": [{ $var: "a" }, { $var: "b" }, { $var: "nothing" }] });
  assert.equal((context.a as AudioHandle).ended, true);
  assert.equal((context.b as AudioHandle).ended, true);
});

// ── Handles ─────────────────────────────────────────────────────────────────

test("level and bands read an analyser built on the first read; stream is one stream", async () => {
  const { run, context } = setup();
  await run({ "$audio": "gain", bins: 4, $as: "mix" });
  assert.equal(made.filter(n => n.fake === "analyser").length, 0);
  FakeAnalyser.sample = 1;
  assert.equal(await run({ $var: "mix.level" }), 1);
  FakeAnalyser.sample = 0.0009;
  tick();
  assert.equal(await run({ $var: "mix.level" }), 0, "below -60 dBFS reads 0");
  FakeAnalyser.sample = 0.1;
  tick();
  assert.ok(Math.abs((await run({ $var: "mix.level" }) as number) - 2 / 3) < 1e-6, "-20 dBFS reads two thirds");
  assert.equal(made.filter(n => n.fake === "analyser").length, 1, "one analyser, reused");
  FakeAnalyser.spectrum = -65;
  assert.deepEqual(await run({ $var: "mix.bands" }), [0.5, 0.5, 0.5, 0.5]);
  const mix = context.mix as AudioHandle;
  assert.equal(mix.stream, mix.stream);
  assert.ok(mix.stream instanceof FakeStream);
});

test("peak reads the frame's largest sample on level's scale, from the same analyser", async () => {
  const { run } = setup();
  await run({ "$audio": "gain", $as: "mix" });
  await run({ "$audioOutput": true, $as: "out" });
  assert.equal(await run({ $var: "mix.peak" }), 0, "silence reads 0");
  FakeAnalyser.sample = 0.01;
  FakeAnalyser.spike = -0.1;
  tick();
  assert.ok(Math.abs((await run({ $var: "mix.peak" }) as number) - 2 / 3) < 1e-6, "a -20 dBFS sample, negative, reads two thirds");
  assert.ok((await run({ $var: "mix.level" }) as number) < 0.4, "while the level stays near the -40 dBFS body");
  FakeAnalyser.spike = 1.5;
  tick();
  assert.equal(await run({ $var: "mix.peak" }), 1, "clipping reads full scale");
  assert.equal(made.filter(n => n.fake === "analyser").length, 1, "level and peak share one analyser");
  assert.equal(await run({ $var: "out.peak" }), 1, "the output reads its whole mix's");
  await run({ "$mediaStop": { $var: "mix" } });
  assert.equal(await run({ $var: "mix.peak" }), undefined, "a stopped node reads undefined");
});

test("level and peak read one frame a tick of the clock, however often they are read", async () => {
  const { run } = setup();
  await run({ "$audio": "gain", $as: "mix" });
  await run({ $var: "mix.level" });
  await run({ $var: "mix.peak" });
  await run({ $var: "mix.level" });
  const analyser = made.find(n => n.fake === "analyser") as FakeAnalyser;
  assert.equal(analyser.reads, 1, "the same tick's frame serves every read");
  FakeAnalyser.sample = 1;
  assert.equal(await run({ $var: "mix.level" }), 0, "until the clock moves");
  tick();
  assert.equal(await run({ $var: "mix.level" }), 1);
  assert.equal(analyser.reads, 2);
});

test("levels and peaks read each side, through a gain mixing to two channels as speakers would", async () => {
  const { run } = setup();
  await run({ "$audio": "gain", $as: "mix" });
  await run({ "$audioOutput": true, $as: "out" });
  assert.equal(made.filter(n => n.fake === "split").length, 0, "nothing is made until read");
  assert.deepEqual(await run({ $var: "mix.levels" }), [0, 0]);
  const split = made.find(n => n.fake === "split")!;
  const stereo = made.find(n => n.edges.some(e => e.dest === split)) as FakeNode & { channelCount: number; channelCountMode: string; channelInterpretation: string };
  assert.deepEqual([stereo.channelCount, stereo.channelCountMode, stereo.channelInterpretation], [2, "explicit", "speakers"]);
  const side = (n: number) => split.edges.find(e => e.output === n)!.dest as FakeAnalyser;
  side(0).own = 1;
  side(1).own = 0.1;
  FakeAnalyser.spike = 0.5;
  tick();
  const levels = await run({ $var: "mix.levels" }) as number[];
  assert.ok(levels[0] > 0.99, "the left, full scale but for the spike");
  assert.ok(levels[1] > 0.6 && levels[1] < 0.7, "the right, -20 dBFS, about two thirds");
  const peaks = await run({ $var: "mix.peaks" }) as number[];
  assert.equal(peaks[0], 1);
  assert.ok(Math.abs(peaks[1] - (20 * Math.log10(0.5) + 60) / 60) < 1e-6, "each side's own peak, the spike");
  assert.equal(await run({ $var: "mix.levels.1" }), levels[1], "a side by path");
  assert.equal(side(0).reads, 2, "levels and peaks share each tick's frame");
  assert.equal((await run({ $var: "out.levels" }) as number[]).length, 2, "an output reads its whole mix's");
  await run({ "$mediaStop": { $var: "mix" } });
  assert.equal(await run({ $var: "mix.peaks" }), undefined, "a stopped node reads undefined");
  assert.deepEqual(stereo.edges, [], "and lets go of its meter");
});

test("waveform is the frame level reads, from the same analyser", async () => {
  const { run } = setup();
  await run({ "$audio": "gain", $as: "mix" });
  FakeAnalyser.sample = 0.25;
  const wave = await run({ $var: "mix.waveform" }) as Float32Array;
  assert.equal(wave.length, 2048);
  assert.equal(wave[100], 0.25);
  await run({ $var: "mix.level" });
  const analyser = made.find(n => n.fake === "analyser") as FakeAnalyser;
  assert.equal(made.filter(n => n.fake === "analyser").length, 1, "level and waveform share one analyser");
  assert.equal(analyser.reads, 1, "and one tick's frame");
  FakeAnalyser.sample = -0.5;
  tick();
  assert.equal(await run({ $var: "mix.waveform" }), wave, "the same array");
  assert.equal(wave[0], -0.5, "refilled as the clock moves");
  await run({ "$mediaStop": { $var: "mix" } });
  assert.equal(await run({ $var: "mix.waveform" }), undefined);
});

test("pitch reads the note from an analyser of its own, long enough for a bass's low notes", async () => {
  const { run } = setup();
  await run({ "$audio": "gain", $as: "mix" });
  await run({ "$audioOutput": true, $as: "out" });
  await run({ $var: "mix.level" });
  assert.equal(await run({ $var: "mix.pitch" }), undefined, "silence has no pitch");
  const analysers = made.filter(n => n.fake === "analyser") as FakeAnalyser[];
  assert.equal(analysers.length, 2, "one for the level, one for the pitch");
  const pitcher = analysers.find(a => a.fftSize === 4096)!;
  assert.ok(pitcher, "the pitch's reads 4096 samples");
  // A low E on a bass, 3 cents sharp, at 48 kHz.
  const hz = 41.2034 * 2 ** (3 / 1200);
  pitcher.wave = i => 0.5 * Math.sin(2 * Math.PI * hz * i / 48000);
  assert.equal(await run({ $var: "mix.pitch" }), undefined, "read once a tick");
  tick();
  const pitch = await run({ $var: "mix.pitch" }) as { frequency: number; note: number; name: string; cents: number; clarity: number };
  assert.ok(Math.abs(pitch.frequency - hz) < 0.05, `${pitch.frequency} Hz`);
  assert.equal(pitch.note, 28);
  assert.equal(pitch.name, "E1");
  assert.ok(Math.abs(pitch.cents - 3) < 0.5, `${pitch.cents} cents`);
  assert.ok(pitch.clarity > 0.99);
  assert.equal(await run({ $var: "mix.pitch.name" }), "E1", "by path");
  assert.equal(pitcher.reads, 2, "one read a tick, however many fields");
  assert.equal((await run({ $var: "out.pitch" }) as unknown), undefined, "an output reads its whole mix's, silent here");
  await run({ "$mediaStop": { $var: "mix" } });
  assert.equal(await run({ $var: "mix.pitch" }), undefined, "a stopped node reads undefined");
  assert.deepEqual(pitcher.edges, [], "and lets go of its analyser");
  assert.ok(!made.some(n => n.edges.some(e => e.dest === pitcher)), "which nothing feeds");
});

test("volume and muted set exactly as made, and glide when set live", async () => {
  const { run } = setup();
  await run({ "$audio": "oscillator", volume: 0.6, muted: true, $as: "tone" });
  const volume = volumeGainOf(nodeOf("oscillator"));
  const level = levelGainOf(nodeOf("oscillator"));
  assert.equal(volume.gain.value, 0.6);
  assert.equal(level.gain.value, 0, "muted as made, with no blip on the way down");
  assert.deepEqual([...volume.gain.glides, ...level.gain.glides], []);
  await run({ "$setVars": { "tone.muted": false } });
  assert.deepEqual(level.gain.glides, [[1, 0, 0.005]]);
  await run({ "$setVars": { "tone.volume": "0.2" } });
  assert.deepEqual(volume.gain.glides.at(-1), [0.2, 0, 0.005]);
  await assert.rejects(async () => run({ "$setVars": { "tone.volume": -1 } }), /`volume` is a number from 0/);
  await assert.rejects(async () => run({ "$setVars": { "tone.muted": "yes" } }), /`muted` is true or false/);
});

test("volume and muted make their gains only once set off their defaults, and what the node fed is fed through them", async () => {
  const { run } = setup();
  await run({ "$audio": "oscillator", $as: "tone" });
  await run({ "$audio": "gain", $as: "bus", sources: [{ $var: "tone" }] });
  const osc = nodeOf("oscillator");
  const busNode = nodeOf("gain", 2);
  assert.deepEqual(osc.targets(), [busNode], "with neither, it feeds the bus straight from its own node");
  await run({ "$setVars": { "tone.volume": 1, "tone.muted": false } });
  assert.equal(made.filter(n => n.fake === "gain").length, 3, "their defaults make no gain");
  await run({ $var: "tone.level" });
  const analyser = made.find(n => n instanceof FakeAnalyser);
  assert.deepEqual(osc.targets(), [busNode, analyser], "a tap reads its own node too");

  await run({ "$setVars": { "tone.volume": 0.5 } });
  const volume = volumeGainOf(osc);
  assert.deepEqual(osc.targets(), [volume], "its node now feeds only the volume gain");
  assert.deepEqual(new Set(volume.targets()), new Set([busNode, analyser]), "which feeds the bus and the tap in its place");
  assert.deepEqual(volume.gain.glides.at(-1), [0.5, 0, 0.005], "gliding there from 1");

  await run({ "$setVars": { "tone.muted": true } });
  const level = levelGainOf(osc);
  assert.deepEqual(volume.targets(), [level]);
  assert.deepEqual(new Set(level.targets()), new Set([busNode, analyser]), "and then the muting gain, last");
  assert.deepEqual(level.gain.glides.at(-1), [0, 0, 0.005]);

  await run({ "$remove": [{ $var: "bus.sources" }, 0] });
  assert.deepEqual(level.targets(), [analyser], "taken out of the bus from where it feeds it now");
});

// ── Automation ──────────────────────────────────────────────────────────────

test("a param given points jumps to the first and reaches each later one by its curve", async () => {
  const { run } = setup();
  await run({
    "$audio": "filter",
    frequency: [
      { time: 1, value: 200 },
      { time: 2, value: 800 },
      { time: 3, value: 1600, curve: "exponential" },
      { time: 4, value: 100, curve: "step" },
    ],
    $as: "lp",
  });
  const frequency = (nodeOf("filter") as FakeNode & { frequency: FakeParam }).frequency;
  assert.deepEqual(frequency.events, [
    ["cancelAndHold", 1],
    ["set", 200, 1],
    ["linear", 800, 2],
    ["exponential", 1600, 3],
    ["set", 100, 4],
  ]);
  frequency.value = 640;
  assert.equal(await run({ $var: "lp.frequency" }), 640, "a read gives the value as it plays");
});

test("points set again drop what was scheduled from their first time on; a number drops it from now and glides", async () => {
  const { run } = setup();
  await run({ "$audio": "gain", $as: "bus" });
  const gain = (nodeOf("gain", 2) as FakeGain).gain;
  await run({ "$setVars": { "bus.gain": [{ time: 2, value: 0 }, { time: 6, value: 1 }] } });
  await run({ "$setVars": { "bus.gain": [{ time: 4, value: 0.5 }, { time: 5, value: 0.25 }] } });
  assert.deepEqual(gain.events.slice(3), [["cancelAndHold", 4], ["set", 0.5, 4], ["linear", 0.25, 5]]);
  await run({ "$setVars": { "bus.gain": 0.8 } });
  assert.deepEqual(gain.events.at(-1), ["cancelAndHold", 0], "a live value drops the points from now");
  assert.deepEqual(gain.glides.at(-1), [0.8, 0, 0.005]);
  assert.equal(await run({ $var: "bus.gain" }), 0.8);
  await run({ "$setVars": { "bus.gain": 0.6 } });
  assert.equal(gain.events.length, 7, "with no points left, a live value cancels nothing");
  await run({ "$setVars": { "bus.gain": [] } });
  assert.deepEqual(gain.events.at(-1), ["cancelAndHold", 0], "no points drops what was scheduled from now");
});

test("volume points are a fade on the volume gain, and muting leaves them be", async () => {
  const { run, context } = setup();
  context.kick = clip();
  await run({ "$audio": { $var: "kick" }, time: 10, volume: [{ time: 10, value: 0 }, { time: 10.5, value: 1 }], $as: "hit" });
  const volume = volumeGainOf(nodeOf("bufferSource"));
  assert.deepEqual(volume.gain.events, [["cancelAndHold", 10], ["set", 0, 10], ["linear", 1, 10.5]]);
  volume.gain.value = 0.25;
  assert.equal((context.hit as AudioHandle).volume, 0.25, "volume reads as it plays while points drive it");
  await run({ "$setVars": { "hit.muted": true } });
  assert.equal(volume.gain.events.length, 3, "muting schedules nothing on the volume");
  assert.deepEqual(levelGainOf(nodeOf("bufferSource")).gain.glides.at(-1), [0, 0, 0.005]);
  await assert.rejects(async () => run({ "$setVars": { "hit.volume": [{ time: 11, value: -1 }] } }), /`volume.0.value` is a number from 0/);
});

test("a first point without a value starts from what was scheduled for its time", async () => {
  const { run } = setup();
  await run({ "$audio": "gain", gain: 0.7, $as: "bus" });
  const gain = (nodeOf("gain", 2) as FakeGain).gain;
  const set = (points: unknown) => run({ "$setVars": { "bus.gain": points } });
  const lastSet = () => gain.events.filter(e => e[0] === "set").at(-1);

  await set([{ time: 2 }, { time: 3, value: 1 }]);
  assert.deepEqual(lastSet(), ["set", 0.7, 2], "nothing scheduled before: the value it has");

  await set([{ time: 0, value: 0 }, { time: 1, value: 1 }, { time: 2, value: 0.01, curve: "exponential" }]);
  await set([{ time: 0.5 }, { time: 3, value: 0 }]);
  assert.deepEqual(gain.events.slice(-3), [["cancelAndHold", 0.5], ["set", 0.5, 0.5], ["linear", 0, 3]], "halfway up the linear ramp");
  await set([{ time: 1.5 }]);
  assert.ok(Math.abs((lastSet()![1] as number) - 0.3) < 1e-9, "on the ramp set from 0.5, which replaced the old one from there");

  await set([{ time: 0, value: 1 }, { time: 2, value: 0.01, curve: "exponential" }]);
  await set([{ time: 1 }]);
  assert.ok(Math.abs((lastSet()![1] as number) - 0.1) < 1e-9, "halfway along the exponential curve, in dB");
  await set([{ time: 5 }]);
  assert.ok(Math.abs((lastSet()![1] as number) - 0.1) < 1e-9, "past the last point, where it was held");

  await set(0.4);
  gain.value = 0.4;
  await set([{ time: 6 }]);
  assert.deepEqual(lastSet(), ["set", 0.4, 6], "a live value dropped the points: the value it has");

  await assert.rejects(async () => set([{ time: 7, value: 1 }, { time: 8 }]), /`gain.1` needs a `value`; only the first point leaves it out/);
});

test("a browser without cancelAndHoldAtTime has what was scheduled dropped", async () => {
  const { run } = setup();
  await run({ "$audio": "gain", $as: "bus" });
  const gain = (nodeOf("gain", 2) as FakeGain).gain;
  Object.assign(gain, { cancelAndHoldAtTime: undefined });
  await run({ "$setVars": { "bus.gain": [{ time: 3, value: 1 }] } });
  assert.deepEqual(gain.events, [["cancel", 3], ["set", 1, 3]]);
});

test("a browser without cancelAndHoldAtTime has a ramp under way ended where it had reached, as holding would", async () => {
  const { run } = setup();
  await run({ "$audio": "gain", $as: "bus" });
  const gain = (nodeOf("gain", 2) as FakeGain).gain;
  Object.assign(gain, { cancelAndHoldAtTime: undefined });
  await run({ "$setVars": { "bus.gain": [{ time: 0, value: 0 }, { time: 2, value: 1 }, { time: 4, value: 0.01, curve: "exponential" }] } });
  await run({ "$setVars": { "bus.gain": [{ time: 1 }, { time: 1.5, value: 0 }] } });
  assert.deepEqual(gain.events.slice(-4), [["cancel", 1], ["linear", 0.5, 1], ["set", 0.5, 1], ["linear", 0, 1.5]], "halfway up, ended there, then on from it");
  await run({ "$setVars": { "bus.gain": [{ time: 0, value: 1 }, { time: 2, value: 0.01, curve: "exponential" }] } });
  FakeAudioContext.made.at(-1)!.currentTime = 1;
  await run({ "$setVars": { "bus.gain": 0.3 } });
  const [cancel, ended] = gain.events.slice(-2);
  assert.deepEqual(cancel, ["cancel", 1]);
  assert.equal(ended[0], "exponential", "a live value ends the curve under way where it is, then glides");
  assert.ok(Math.abs((ended[1] as number) - 0.1) < 1e-9 && ended[2] === 1);
});

test("points in a render are scheduled on its clock", async () => {
  const { run } = setup();
  await run({ "$audioRender": 1, do: { "$audio": "oscillator", volume: [{ time: 0, value: 0 }, { time: 0.5, value: 1 }] } });
  assert.deepEqual(volumeGainOf(nodeOf("oscillator")).gain.events, [["cancelAndHold", 0], ["set", 0, 0], ["linear", 1, 0.5]]);
});

test("points that can't be scheduled say why", async () => {
  const { run } = setup();
  await run({ "$audio": "gain", $as: "bus" });
  const set = (points: unknown) => run({ "$setVars": { "bus.gain": points } });
  await assert.rejects(async () => set([{ time: 2, value: 1 }, { time: 1, value: 0 }]), /`gain`'s points go in time order; point 1 at 1 comes before point 0 at 2/);
  await assert.rejects(async () => set([{ time: 0, value: 1 }, { time: 1, value: 0, curve: "exponential" }]), /exponential curve, which goes between values of one sign, neither 0/);
  await assert.rejects(async () => set([{ time: 0, value: 1, curve: "smooth" }]), /`gain.0.curve` is "linear", "exponential", "step", not "smooth"/);
  await assert.rejects(async () => set([{ time: 0, value: 1, at: 2 }]), /`at` isn't a setting of a point of `gain`/);
  await assert.rejects(async () => set([1, 2]), /`gain` is a number, or a list of points like/);
  await assert.rejects(async () => set([{ time: -1, value: 1 }]), /`gain.0.time` is a number from 0/);
  await assert.rejects(async () => run({ "$audio": "shaper", curve: [{ time: 0, value: 1 }] }), /`curve.0` is a number/);
});

// ── Sources ─────────────────────────────────────────────────────────────────

test("a track in sources is held through a muted element, and leaves the list when it ends", async () => {
  const { run, context } = setup();
  const track = new FakeTrack();
  context.mic = track;
  await run({ "$audio": "gain", sources: [{ $var: "mic" }], $as: "voice" });
  const source = nodeOf("streamSource") as FakeNode & { stream: FakeStream };
  assert.deepEqual(source.stream.tracks, [track], "a track is wrapped in a stream");
  const holder = FakeAudioElement.made[0];
  assert.equal(holder.muted, true);
  assert.equal(holder.srcObject, source.stream);
  track.end();
  const voice = context.voice as AudioHandle;
  assert.deepEqual([...voice.sources!], []);
  assert.deepEqual(source.targets(), [], "its source node is disconnected");
  assert.equal(holder.srcObject, null);
  assert.equal(holder.paused, true);
  assert.equal(voice.ended, false, "the node goes on, for the next source");
  assert.notEqual(voice.level, undefined);

  // Its `ended` is past, so it would never leave the list.
  await assert.rejects(async () => run({ "$setVars": { "voice.sources": [{ $var: "mic" }] } }), /the track has ended, so it has no audio to be a source of/);
  assert.equal(made.filter(n => n.fake === "streamSource").length, 1, "no node was made for it");
});

test("an element feeds one node per graph at a time, and its source node is reused after", async () => {
  const { run, context } = setup();
  context.video = new FakeMediaElement();
  await run({ "$audio": "gain", sources: [{ $var: "video" }], $as: "first" });
  await assert.rejects(async () => run({ "$audio": "gain", sources: [{ $var: "video" }] }), /that element feeds a node in this graph already/);
  await run({ "$setVars": { "first.sources": [] } });
  await run({ "$audio": "gain", sources: [{ $var: "video" }], $as: "second" });
  assert.equal(made.filter(n => n.fake === "elementSource").length, 1);
});

test("a value that is no kind and no clip says what $audio takes", async () => {
  const { run } = setup();
  await assert.rejects(async () => run({ "$audio": { $var: "nothing" } }), /\$audio: its value expects a string or an object, got nothing/);
});

// ── Graphs ──────────────────────────────────────────────────────────────────

test("audioOutput: true is the default output each time; options make another, its sources nested in it", async () => {
  const { run, context } = setup();
  const a = await run({ "$audioOutput": true });
  const b = await run({ "$audioOutput": true });
  assert.equal(a, b);
  const speech = await run({ "$audioOutput": true, sampleRate: 16000, latencyHint: "playback", sources: [{ "$audio": "oscillator", $as: "tone" }] }) as AudioGraph;
  assert.notEqual(speech, a);
  assert.equal(speech.sampleRate, 16000);
  assert.deepEqual(FakeAudioContext.made[1].options, { sampleRate: 16000, latencyHint: "playback" });
  assert.equal((context.tone as AudioHandle).graph, speech, "a nested node is made in the output's graph");
  assert.deepEqual([...speech.sources], [context.tone]);
  await assert.rejects(async () => run({ "$audioOutput": true, sink: "headphones" }), /can't send an output to another device/);
  await assert.rejects(async () => run({ "$audioOutput": true, latencyHint: "fast" }), /\$audioOutput: "latencyHint" must be one of "interactive", "balanced", "playback", got "fast"/);
  await assert.rejects(async () => run({ "$audioOutput": true, sink: [3] }), /\$audioOutput: "sink" expects a string, got an array/);
  // An option given as null is one left out.
  await assert.doesNotReject(async () => run({ "$audioOutput": true, sampleRate: null }));

  await assert.rejects(async () => run({ "$audioOutput": true, sampleRate: 8000, sources: ["nope"] }), /`sources` takes audio nodes/);
  assert.equal(FakeAudioContext.made.at(-1)!.state, "closed", "a new output that can't take its sources is let go");
});

test("an output's latency is the context's processing and the device's output, and a render's is 0", async () => {
  const { run, context } = setup();
  await run({ "$audioOutput": true, $as: "out" });
  Object.assign(FakeAudioContext.made[0], { baseLatency: 0.01, outputLatency: 0.03 });
  assert.ok(Math.abs((await run({ $var: "out.latency" }) as number) - 0.04) < 1e-9);
  Object.assign(FakeAudioContext.made[0], { outputLatency: undefined });
  assert.equal(await run({ $var: "out.latency" }), 0.01, "a browser without output latency gives the processing alone");
  await run({ "$audioRender": 1, do: { "$audioOutput": true, $as: "rendered", $bubble: true } });
  assert.equal((context.rendered as AudioGraph).latency, 0);
});

test("the listener's fields set its params", async () => {
  const { run } = setup();
  await run({ "$audioOutput": true, $as: "g" });
  await run({ "$setVars": { "g.listener.positionX": 3 } });
  assert.equal(await run({ $var: "g.listener.positionX" }), 3);
  assert.deepEqual(FakeAudioContext.made[0].listener.positionX.glides, [[3, 0, 0.005]]);
});

test("mediaStop on an output closes its graph, the node lets it go, and the default is built again after", async () => {
  const { node, run } = setup();
  const first = await run({ "$audioOutput": true }) as AudioGraph;
  await run({ "$mediaStop": { "$audioOutput": true } });
  assert.equal(FakeAudioContext.made[0].state, "closed");
  assert.equal(first.closed, true);
  assert.equal(node.graphs.has(first), false, "a graph another node closed is let go");
  const second = await run({ "$audioOutput": true });
  assert.notEqual(second, first);
});

test("dispose closes every graph the node built", async () => {
  const { node, run } = setup();
  await run({ "$audioOutput": true });
  await run({ "$audioOutput": true, sampleRate: 8000 });
  node.dispose();
  assert.deepEqual(FakeAudioContext.made.map(c => c.state), ["closed", "closed"]);
  assert.equal(node.graphs.size, 0);
});

// ── Rendering ───────────────────────────────────────────────────────────────

test("audioRender runs do against its own graph and gives the clip", async () => {
  const { run, context } = setup();
  context.kick = clip();
  const out = await run({
    "$audioRender": 2,
    sampleRate: 8000,
    channels: 1,
    do: [
      { "$audio": "gain", gain: 0.8, $as: "drums", $bubble: true },
      { "$audioOutput": true, sources: [{ $var: "drums" }] },
      { "$push": [{ $var: "drums.sources" }, { "$audio": { $var: "kick" }, at: 0.5 }] },
    ],
  }) as FakeAudioBuffer;
  assert.ok(out instanceof FakeAudioBuffer);
  assert.equal(out.length, 16000);
  assert.equal(out.numberOfChannels, 1);
  const source = nodeOf("bufferSource") as FakeBufferSource;
  assert.deepEqual(source.starts, [[0.5, 0]], "at counts from the render's start");
  const drums = context.drums as AudioHandle;
  assert.equal(drums.graph.isRender(), true);
  assert.equal(drums.ended, true, "the render's graph is finished once it renders");
  assert.equal(FakeAudioContext.made.length, 0, "no realtime graph was built");
});

test("audioRender runs onTick after do and then every `every` seconds of the render, the render waiting for it", async () => {
  const { run, context } = setup();
  context.kick = clip();
  context.times = [];
  await run({
    "$audioRender": 2,
    every: 0.5,
    do: [{ "$audio": "gain", $as: "drums", $bubble: true }, { "$audioOutput": true, sources: [{ $var: "drums" }] }],
    onTick: [
      { "$push": [{ $var: "times" }, { $var: "time" }] },
      { "$push": [{ $var: "drums.sources" }, { "$audio": { $var: "kick" }, at: { "$add": [{ $var: "time" }, 0.25] } }] },
    ],
  });
  assert.deepEqual(context.times, [0, 0.5, 1, 1.5], "once after do, then every half second, `time` the render's clock");
  const starts = made.filter(n => n.fake === "bufferSource").map(n => (n as FakeBufferSource).starts[0][0]);
  assert.deepEqual(starts, [0.25, 0.75, 1.25, 1.75], "what each run makes goes into the render's graph");
  context.seen = [];
  await run({ "$audioRender": 1, every: 0.5, do: { "$setVars": { step: "set by do" } }, onTick: { "$push": [{ $var: "seen" }, { $var: "step" }] } });
  assert.deepEqual(context.seen, ["set by do", "set by do"], "a run reads what do set in the render's scope");
  assert.equal(context.step, undefined, "which stays the render's own");
});

test("audioRender onTick runs every second by default, a failing run lets the render end and then throws, and every needs onTick", async () => {
  const { run, context } = setup();
  context.count = 0;
  await run({ "$audioRender": 3, do: [], onTick: { "$setVars": { count: { "$add": [{ $var: "count" }, 1] } }, $bubble: true } });
  assert.equal(context.count, 3, "at 0, 1 and 2 s");
  await assert.rejects(
    async () => run({ "$audioRender": 2, do: [], every: 0.5, onTick: { "$if": { "$gte": [{ $var: "time" }, 1] }, then: { "$error": 500, message: "tick broke" } } }),
    /tick broke/,
  );
  await assert.rejects(async () => run({ "$audioRender": 1, do: [], every: 0.5 }), /`every` is how often `onTick` runs, so it needs `onTick`/);
  await assert.rejects(async () => run({ "$audioRender": 1, do: [], every: 0.001, onTick: [] }), /`every` is a number from 0.01/);
});

test("inside a render, params are exact, and live sources and realtime graphs are refused", async () => {
  const { run, context } = setup();
  context.mic = new FakeTrack();
  await run({ "$audioRender": 1, do: [{ "$audio": "filter", $as: "f", $bubble: true }, { "$setVars": { "f.frequency": 500 } }] });
  const filter = nodeOf("filter") as FakeNode & { frequency: FakeParam };
  assert.equal(filter.frequency.value, 500);
  assert.deepEqual(filter.frequency.glides, []);
  await assert.rejects(async () => run({ "$audioRender": 1, do: { "$audio": "gain", sources: [{ $var: "mic" }] } }), /a render has no live input/);
  await run({ "$audioOutput": true, $as: "live" });
  await assert.rejects(
    async () => run({ "$audioRender": 1, do: { "$audio": "gain", graph: { $var: "live" } } }),
    /inside \$audioRender, nodes go into the render's own graph/,
  );
  await assert.rejects(
    async () => run({ "$audioRender": 1, do: { "$audioOutput": true, sink: "headphones" } }),
    /inside \$audioRender, the output is the render's/,
  );
  await assert.rejects(async () => run({ "$audioRender": 1 }), /\$audioRender needs a `do`/);
  await assert.rejects(async () => run({ "$audioRender": 0, do: [] }), /a length in seconds, above 0/);
});

const stretches = () => made.filter((n): n is FakeAudioWorkletNode => n instanceof FakeAudioWorkletNode && n.name === "jexs-stretch");

test("a clip with preservesPitch plays on the audio worklet, loaded once a graph, with its samples given once", async () => {
  const { run, context } = setup(WORKLET);
  context.loop = clip(2, 4800);
  await run({ "$audio": { $var: "loop" }, preservesPitch: true, playbackRate: 0.8, detune: 200, loop: true, time: 5, offset: 0.25, $as: "a" });
  const ctx = FakeAudioContext.made[0];
  assert.deepEqual(ctx.modules, [WORKLET]);
  const [first] = stretches();
  assert.deepEqual(first.options.outputChannelCount, [2], "as many channels as the clip");
  assert.equal(first.options.processorOptions!.channels!.length, 2, "the clip's samples come with its first node");
  assert.equal(first.parameters.get("playbackRate")!.value, 0.8);
  assert.equal(first.parameters.get("detune")!.value, 200);
  assert.equal(first.parameters.get("loop")!.value, 1);
  assert.deepEqual([first.time("start"), first.time("offset"), first.time("duration"), first.time("stop")], [5, 0.25, -1, -1], "when it starts, from where and for how long, through its params, as a clip's buffer source is told");
  assert.deepEqual(first.posted, [], "nothing by message, which a render would outrun");
  assert.equal(await run({ $var: "a.preservesPitch" }), true);
  assert.equal(await run({ $var: "a.playbackRate" }), 0.8, "its params read as a clip's do");

  await run({ "$audio": { $var: "loop" }, preservesPitch: true });
  const second = stretches()[1];
  assert.equal(second.options.processorOptions!.channels, undefined, "a later node of the clip names it, as the audio thread holds it");
  assert.equal(second.options.processorOptions!.clip, first.options.processorOptions!.clip);
  assert.deepEqual(ctx.modules, [WORKLET], "the module loaded once");
  assert.equal(made.filter(n => n instanceof FakeAudioWorkletNode && n.name === "jexs-clips").length, 1, "and one store of clips a graph");
});

test("a stretched clip stops at a time or at once, and is released when it ends", async () => {
  const { run, context } = setup(WORKLET);
  context.take = clip(1, 4800);
  await run({ "$audio": { $var: "take" }, preservesPitch: true, $as: "a" });
  const [node] = stretches();
  await run({ "$mediaStop": { $var: "a" }, time: 9.5 });
  assert.equal(node.time("stop"), 9.5, "handed over on the clock, as a clip is");
  assert.deepEqual([node.parameters.get("stop")!.value, node.parameters.get("stopFine")!.value], [9, 0.5], "as its whole seconds and the rest");
  assert.equal(await run({ $var: "a.playing" }), true);
  node.hear("ended");
  assert.equal(await run({ $var: "a.ended" }), true, "released once its processor says it has ended");
  await run({ "$audio": { $var: "take" }, preservesPitch: true, $as: "b" });
  await run({ "$mediaStop": { $var: "b" } });
  assert.equal(stretches()[1].time("stop"), 0, "at once");
});

test("preservesPitch is false by default, fixed when the clip's node is made, and needs the worklet's URL", async () => {
  const { run, context } = setup(WORKLET);
  context.take = clip(1, 4800);
  await run({ "$audio": { $var: "take" }, $as: "plain" });
  assert.equal(await run({ $var: "plain.preservesPitch" }), false);
  assert.equal(stretches().length, 0, "a plain clip is a buffer source");
  await assert.rejects(async () => run({ $setVars: { "plain.preservesPitch": true } }), /`preservesPitch` is fixed when the node is made/);
  await assert.rejects(async () => run({ "$audio": { $var: "take" }, preservesPitch: "yes" }), /preservesPitch/);
  const bare = setup();
  bare.context.take = clip(1, 4800);
  await assert.rejects(async () => bare.run({ "$audio": { $var: "take" }, preservesPitch: true }), /needs the audio worklet's URL/);
});

test("in a render, the worklet loads into the render's own context", async () => {
  const { run, context } = setup(WORKLET);
  context.take = clip(1, 4800);
  await run({ "$audioRender": 1, do: [{ "$audio": { $var: "take" }, preservesPitch: true }], $as: "out" });
  const [node] = stretches();
  assert.ok(node.context instanceof FakeOfflineAudioContext);
  assert.deepEqual(node.context.modules, [WORKLET]);
  assert.equal(node.options.processorOptions!.channels!.length, 1, "with the clip's samples, a context of its own");
});

const shifters = () => made.filter((n): n is FakeAudioWorkletNode => n instanceof FakeAudioWorkletNode && n.name === "jexs-pitch-shift");

test("a pitchShift node runs on the audio worklet, loaded first, fed and modulated as any node is", async () => {
  const { run, context } = setup(WORKLET);
  context.take = clip(1, 4800);
  await run({ "$audio": { $var: "take" }, $as: "voice" });
  await run({ "$audio": "oscillator", frequency: 5, $as: "lfo" });
  await run({ "$audio": "pitchShift", detune: 700, sources: [{ $var: "voice" }], params: { detune: [{ $var: "lfo" }] }, $as: "fifth" });
  const [node] = shifters();
  assert.deepEqual(FakeAudioContext.made[0].modules, [WORKLET], "the worklet loaded into its graph");
  assert.deepEqual([node.options.numberOfInputs, node.options.numberOfOutputs], [1, 1]);
  assert.equal(node.parameters.get("detune")!.value, 700);
  assert.equal(await run({ $var: "fifth.detune" }), 700, "its param reads as a built-in node's do");
  assert.equal(await run({ $var: "fifth.kind" }), "pitchShift");
  assert.ok(made.some(n => n.targets().includes(node)), "fed by its sources");
  assert.ok(made.some(n => n.targets().includes(node.parameters.get("detune"))), "and its detune by the LFO");
  const latency = await run({ $var: "fifth.latency" });
  assert.ok(typeof latency === "number" && latency > 0.03 && latency < 0.04, `about 37 ms late: ${String(latency)}`);
  await run({ $setVars: { "fifth.detune": -1200 } });
  assert.deepEqual(node.parameters.get("detune")!.glides, [[-1200, 0, 0.005]], "set live, it glides as any param");
});

test("a pitchShift node needs the worklet's URL, and in a render loads it into the render's context", async () => {
  const bare = setup();
  await assert.rejects(async () => bare.run({ "$audio": "pitchShift" }), /a `pitchShift` node needs the audio worklet's URL/);
  const { run } = setup(WORKLET);
  await run({ "$audioRender": 1, do: [{ "$audio": "pitchShift", detune: -1200 }], $as: "out" });
  const [node] = shifters();
  assert.ok(node.context instanceof FakeOfflineAudioContext);
  assert.deepEqual(node.context.modules, [WORKLET]);
});

const meters = () => made.filter((n): n is FakeAudioWorkletNode => n instanceof FakeAudioWorkletNode && n.name === "jexs-loudness");
/** The nodes feeding `node`. */
const feeding = (node: unknown) => made.filter(n => n.targets().includes(node));
/** A segment of 100 ms at 48 kHz, as the processor posts it, at `lufs` and a true peak of `peak`. */
const segment = (lufs: number, peak = 0.1) => [10 ** ((lufs + 0.691) / 10) * 4800, 4800, peak];
const settled = () => new Promise(done => setTimeout(done));

test("a node's loudness is measured live on the audio worklet, from its first read", async () => {
  const { run } = setup(WORKLET);
  await run({ "$audio": "gain", $as: "bus" });
  const first = await run({ $var: "bus.loudness" }) as Record<string, number>;
  assert.equal(first.integrated, -Infinity, "silence, while the module loads");
  await run({ $var: "bus.loudness" });
  await settled();
  assert.deepEqual(FakeAudioContext.made[0].modules, [WORKLET]);
  const [meter] = meters();
  assert.equal(meters().length, 1, "one meter a node, however often it is read");
  const [input] = feeding(meter);
  assert.equal(feeding(input).length, 1, "fed from the node");
  assert.deepEqual(meter.targets(), [FakeAudioContext.made[0].destination], "and run, writing nothing");

  for (let i = 0; i < 30; i++) meter.hear(segment(-23));
  const live = await run({ $var: "bus.loudness" }) as Record<string, number>;
  for (const key of ["momentary", "shortTerm", "integrated", "momentaryMax", "shortTermMax"]) {
    assert.ok(Math.abs(live[key] + 23) < 1e-9, `${key}: ${live[key]}`);
  }
  assert.ok(Math.abs(live.truePeak + 20) < 1e-9, "the true peak, in dBTP");
  assert.equal(await run({ $var: "bus.loudness.range" }), 0, "by path");

  await run({ $setVars: { "bus.loudness": null } });
  assert.equal(await run({ $var: "bus.loudness.integrated" }), -Infinity, "set to null, measured afresh");
  await assert.rejects(async () => run({ $setVars: { "bus.loudness": 0 } }), /`loudness` is measured, so it is set only to null/);
});

test("a node's loudness follows a gain added after it, and stops with the node", async () => {
  const { run } = setup(WORKLET);
  await run({ "$audio": "gain", $as: "bus" });
  await run({ $var: "bus.loudness" });
  await settled();
  const [meter] = meters();
  const [input] = feeding(meter);
  const before = feeding(input)[0];
  await run({ $setVars: { "bus.volume": 0.5 } });
  const [after] = feeding(input);
  assert.equal(feeding(input).length, 1, "fed once");
  assert.notEqual(after, before, "from the volume's gain, now the chain's end");

  await run({ "$mediaStop": { $var: "bus" } });
  assert.deepEqual(meter.posted, ["stop"], "its processor told to end");
  assert.deepEqual(meter.targets(), [], "and disconnected");
  assert.equal(await run({ $var: "bus.loudness" }), undefined, "undefined once stopped");
});

test("an output's loudness is its whole mix's", async () => {
  const { run } = setup(WORKLET);
  await run({ "$audioOutput": true, $as: "out" });
  await run({ $var: "out.loudness" });
  await settled();
  const [meter] = meters();
  meter.hear(segment(-14));
  meter.hear(segment(-14));
  meter.hear(segment(-14));
  meter.hear(segment(-14));
  assert.ok(Math.abs(await run({ $var: "out.loudness.momentary" }) as number + 14) < 1e-9);
  await run({ $setVars: { "out.loudness": null } });
  assert.equal(await run({ $var: "out.loudness.momentary" }), -Infinity);
});

test("loudness needs the worklet's URL, and a realtime graph", async () => {
  const { run } = setup(WORKLET);
  await assert.rejects(
    async () => run({ "$audioRender": 1, do: [{ "$audio": "gain", $as: "g" }, { $var: "g.loudness" }] }),
    /a render has no live `loudness`; read the rendered clip's `loudness`/,
  );
  const bare = setup();
  await bare.run({ "$audio": "gain", $as: "bus" });
  await assert.rejects(async () => bare.run({ $var: "bus.loudness" }), /`loudness` needs the audio worklet's URL/);
});
