import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createResolver, coreNodes } from "@jexs/core";

// Just enough of a browser for capture and recording: tracks and streams,
// getUserMedia, a MediaRecorder, and an audio context whose worklet runs the
// real processor module, with its port joined to the node's by hand.

class FakeTrack extends EventTarget {
  readyState = "live";
  enabled = true;
  stopped = false;
  /** What `getSettings()` gives, as the device is set now. */
  current: MediaTrackSettings = { deviceId: "default" };
  constructor(public kind: string, public label = `${kind} device`) { super(); }
  getSettings(): MediaTrackSettings { return { ...this.current }; }
  stop(): void { this.readyState = "ended"; this.stopped = true; }
  /** Ending by itself, as an unplugged device does. */
  end(): void { this.readyState = "ended"; this.dispatchEvent(new Event("ended")); }
}

class FakeStream {
  constructor(public tracks: FakeTrack[] = []) {}
  getTracks(): FakeTrack[] { return [...this.tracks]; }
  getAudioTracks(): FakeTrack[] { return this.tracks.filter(t => t.kind === "audio"); }
  getVideoTracks(): FakeTrack[] { return this.tracks.filter(t => t.kind === "video"); }
}

const asked: MediaStreamConstraints[] = [];
let refuseWith: string | undefined;
const mediaDevices = {
  async getUserMedia(constraints: MediaStreamConstraints): Promise<FakeStream> {
    asked.push(constraints);
    if (refuseWith) {
      const err = new Error("denied");
      err.name = refuseWith;
      throw err;
    }
    return new FakeStream(Object.keys(constraints).map(kind => new FakeTrack(kind)));
  },
};

class FakeRecorder {
  static supported = new Set(["audio/webm;codecs=opus", "video/webm;codecs=vp8,opus"]);
  static isTypeSupported(type: string): boolean { return FakeRecorder.supported.has(type); }
  static made: FakeRecorder[] = [];
  state = "inactive";
  mimeType: string;
  timeslice: number | undefined;
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  constructor(public stream: FakeStream, public options: MediaRecorderOptions = {}) {
    this.mimeType = options.mimeType ?? "audio/webm;codecs=opus";
    FakeRecorder.made.push(this);
  }
  start(timeslice?: number): void { this.state = "recording"; this.timeslice = timeslice; }
  pause(): void { this.state = "paused"; }
  resume(): void { this.state = "recording"; }
  /** A chunk, as the browser hands one over every timeslice. */
  emit(text: string): void { this.ondataavailable?.({ data: new Blob([text]) }); }
  stop(): void {
    this.state = "inactive";
    queueMicrotask(() => { this.emit("end"); this.onstop?.(); });
  }
}

// ── The audio thread ────────────────────────────────────────────────────────

class FakePort {
  onmessage: ((e: { data: unknown }) => void) | null = null;
  other!: FakePort;
  postMessage(data: unknown): void {
    const to = this.other;
    queueMicrotask(() => to.onmessage?.({ data }));
  }
}

function portPair(): [FakePort, FakePort] {
  const a = new FakePort();
  const b = new FakePort();
  a.other = b;
  b.other = a;
  return [a, b];
}

interface Processor { port: FakePort; process(inputs: Float32Array[][]): boolean }

// The audio thread's globals, which the processor module reads: its base class,
// which takes its port from `nextPort`, `registerProcessor`, and `sampleRate`.
class FakeWorkletProcessor {
  static nextPort: FakePort | undefined;
  port: FakePort = FakeWorkletProcessor.nextPort!;
}
const registered = new Map<string, new (options: unknown) => Processor>();
Object.assign(globalThis, {
  AudioWorkletProcessor: FakeWorkletProcessor,
  registerProcessor: (name: string, cls: new (options: unknown) => Processor) => { registered.set(name, cls); },
});
await import("../src/audio/worklet/processors/index.js");
const Capture = registered.get("jexs-capture");
assert.ok(Capture, "the module registers the capture processor");

/** A processor on its own at `rate`, the audio thread's `sampleRate`, its
 *  port's other end given, for driving by hand. */
function makeProcessor(rate: number, options: { channels: number; rate: number; blockFrames: number }): { processor: Processor; main: FakePort } {
  const [main, inner] = portPair();
  FakeWorkletProcessor.nextPort = inner;
  Object.assign(globalThis, { sampleRate: rate, currentTime: 0 });
  const processor = new Capture({ processorOptions: options });
  return { processor, main };
}

let made: FakeNode[] = [];
class FakeNode {
  edges: unknown[] = [];
  constructor(public fake: string) { made.push(this); }
  connect(dest: unknown): void { this.edges.push(dest); }
  disconnect(dest?: unknown): void { this.edges = dest === undefined ? [] : this.edges.filter(e => e !== dest); }
}

class FakeParam {
  value = 0;
  setTargetAtTime(value: number): void { this.value = value; }
}

let processors: Processor[] = [];
class FakeAudioWorkletNode extends FakeNode {
  port: FakePort;
  constructor(ctx: FakeAudioContext, _name: string, options: { processorOptions: { channels: number; rate: number; blockFrames: number } }) {
    super("worklet");
    const { processor, main } = makeProcessor(ctx.sampleRate, options.processorOptions);
    processors.push(processor);
    ctx.worklets.push(processor);
    this.port = main;
  }
}

/** Set to make loading the processor module fail, as a 404 or the page's CSP would. */
let failModules = false;

class FakeAudioContext extends EventTarget {
  static made: FakeAudioContext[] = [];
  state = "running";
  worklets: Processor[] = [];
  currentTime = 0;
  destination = new FakeNode("destination");
  listener = {
    positionX: new FakeParam(), positionY: new FakeParam(), positionZ: new FakeParam(),
    forwardX: new FakeParam(), forwardY: new FakeParam(), forwardZ: new FakeParam(),
    upX: new FakeParam(), upY: new FakeParam(), upZ: new FakeParam(),
  };
  audioWorklet = {
    addModule: async (url: string) => {
      if (failModules) throw new Error("module not found");
      this.modules.push(url);
    },
  };
  modules: string[] = [];
  constructor(public options: { sampleRate?: number } = {}) {
    super();
    FakeAudioContext.made.push(this);
  }
  get sampleRate(): number { return this.options.sampleRate ?? 48000; }
  createGain() { return Object.assign(new FakeNode("gain"), { gain: new FakeParam() }); }
  createMediaStreamSource(stream: FakeStream) { return Object.assign(new FakeNode("streamSource"), { stream }); }
  createMediaStreamDestination() { return Object.assign(new FakeNode("streamDestination"), { stream: new FakeStream([new FakeTrack("audio", "mix")]) }); }
  createChannelSplitter(channels: number) { return Object.assign(new FakeNode("split"), { numberOfInputs: 1, numberOfOutputs: channels }); }
  async resume() { this.state = "running"; }
  /** As a browser's: its audio thread stops, so its processors hear nothing more. */
  async close() {
    this.state = "closed";
    for (const processor of this.worklets) processor.port.onmessage = null;
    this.dispatchEvent(new Event("statechange"));
  }
}

class FakeAudioBuffer {
  data: Float32Array[];
  length: number;
  numberOfChannels: number;
  sampleRate: number;
  constructor(o: { length: number; numberOfChannels: number; sampleRate: number }) {
    this.length = o.length;
    this.numberOfChannels = o.numberOfChannels;
    this.sampleRate = o.sampleRate;
    this.data = Array.from({ length: o.numberOfChannels }, () => new Float32Array(o.length));
  }
  getChannelData(c: number): Float32Array { return this.data[c]; }
  copyToChannel(data: Float32Array, c: number): void { this.data[c].set(data); }
}

const g = globalThis as unknown as Record<string, unknown>;
Object.assign(g, {
  MediaStreamTrack: FakeTrack, MediaStream: FakeStream, MediaRecorder: FakeRecorder,
  AudioContext: FakeAudioContext, AudioWorkletNode: FakeAudioWorkletNode, AudioBuffer: FakeAudioBuffer,
  BaseAudioContext: FakeAudioContext,
});
Object.defineProperty(globalThis, "navigator", { value: { mediaDevices, userAgent: "Mozilla/5.0 Chrome/131.0" }, configurable: true });

const { MediaNode } = await import("../src/nodes/Media.js");
const { MediaRecording } = await import("../src/media.js");
const { WebAudioNode } = await import("../src/nodes/WebAudio.js");

const settle = () => new Promise(r => setImmediate(r));

/** Where the page serves the audio worklet module, which the audio thread loads. */
const WORKLET = "https://app.test/audioWorklet.js";

const resolvers: { destroy(): void }[] = [];
afterEach(() => {
  for (const r of resolvers.splice(0)) r.destroy();
  asked.length = 0;
  refuseWith = undefined;
  FakeRecorder.made = [];
  FakeAudioContext.made = [];
  failModules = false;
  processors = [];
  made = [];
});

function setup() {
  const media = new MediaNode(WORKLET);
  const context: Record<string, unknown> = {};
  const resolve = createResolver([...coreNodes(), new WebAudioNode(), media], { context });
  resolvers.push(resolve);
  const run = (step: unknown) => resolve(step, context);
  return { media, run, context };
}

/** A block of `frames` frames for each channel, from `at`. */
function ramp(frames: number, at: number, scale = 1000): Float32Array {
  return Float32Array.from({ length: frames }, (_, i) => (at + i) / scale);
}

// ── Capture ─────────────────────────────────────────────────────────────────

test("mediaCapture asks for the kind with its constraints and gives the one track", async () => {
  const { run, context } = setup();
  await run({ $mediaCapture: "audio", device: "mic2", echoCancellation: false, channelCount: 2, $as: "mic" });
  assert.deepEqual(asked[0], { audio: { deviceId: { exact: "mic2" }, echoCancellation: false, channelCount: { ideal: 2 } } });
  assert.ok(context.mic instanceof FakeTrack);
  assert.equal((context.mic as FakeTrack).kind, "audio");

  await run({ $mediaCapture: "video", width: 1280, height: 720, frameRate: 30, facingMode: "user" });
  assert.deepEqual(asked[1], { video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 }, facingMode: "user" } });
  await run({ $mediaCapture: "audio" });
  assert.deepEqual(asked[2], { audio: true }, "the browser's defaults when nothing is asked");
});

test("a captured track's settings are read by path, fresh each time", async () => {
  const { run, context } = setup();
  await run({ $mediaCapture: "audio", $as: "mic" });
  const mic = context.mic as FakeTrack;
  mic.current = { deviceId: "mic2", latency: 0.01 };
  assert.equal(await run({ $var: "mic.settings.latency" }), 0.01);
  mic.current = { deviceId: "mic2", latency: 0.02 };
  assert.equal(await run({ $var: "mic.settings.latency" }), 0.02, "a device that changed is read as it is now");
  assert.equal(await run({ $var: "mic.settings.sampleRate" }), undefined, "what the browser doesn't report is missing");
});

test("mediaCapture refuses another kind's settings and a kind it doesn't know, and says where to allow a refusal", async () => {
  const { run } = setup();
  await assert.rejects(async () => run({ $mediaCapture: "audio", width: 640 }), /\$mediaCapture: "width" applies only with "\$mediaCapture": "video"/);
  await assert.rejects(async () => run({ $mediaCapture: "screen" }), /\$mediaCapture: its value must be one of "audio", "video", got "screen"/);
  await assert.rejects(async () => run({ $mediaCapture: "video", facingMode: "back" }), /\$mediaCapture: "facingMode" must be one of "user", "environment", got "back"/);
  refuseWith = "NotAllowedError";
  await assert.rejects(async () => run({ $mediaCapture: "video" }), /\$mediaCapture: access to the camera was refused\. Allow it in the site's settings/);
  refuseWith = "NotFoundError";
  await assert.rejects(async () => run({ $mediaCapture: "audio" }), /no microphone was found/);
});

test("onEnd runs when the track ends by itself, not when it is stopped", async () => {
  const { run, context } = setup();
  await run({ $mediaCapture: "audio", onEnd: { $setVars: { gone: { $var: "track.label" } }, $bubble: true }, $as: "mic" });
  await run({ $mediaCapture: "audio", onEnd: { $setVars: { stoppedToo: true }, $bubble: true }, $as: "other" });
  (context.mic as FakeTrack).end();
  await settle();
  assert.equal(context.gone, "audio device");
  await run({ $mediaStop: { $var: "other" } });
  await settle();
  assert.equal(context.stoppedToo, undefined);
});

// ── Encoded recording ───────────────────────────────────────────────────────

test("an encoded recording of a list records its tracks together, and stopping gives the file", async () => {
  const { run, context } = setup();
  const cam = new FakeTrack("video");
  const mic = new FakeStream([new FakeTrack("audio")]);
  context.cam = cam;
  context.mic = mic;
  await run({ $mediaRecord: [{ $var: "cam" }, { $var: "mic" }], mimeType: "video/webm;codecs=vp8,opus", videoBitrate: 2_500_000, $as: "rec" });
  const recorder = FakeRecorder.made[0];
  assert.deepEqual(recorder.stream.getTracks(), [cam, ...mic.tracks]);
  assert.deepEqual(recorder.options, { mimeType: "video/webm;codecs=vp8,opus", videoBitsPerSecond: 2_500_000 });
  assert.equal(recorder.timeslice, undefined, "kept whole without onChunk");

  const rec = context.rec as InstanceType<typeof MediaRecording>;
  assert.equal(rec.state, "recording");
  assert.equal(rec.mimeType, "video/webm;codecs=vp8,opus");
  await run({ $setVars: { "rec.paused": true } });
  assert.equal(rec.state, "paused");
  await run({ $setVars: { "rec.paused": false } });

  recorder.emit("one ");
  assert.equal(rec.ended, false);
  const file = await run({ $mediaStop: { $var: "rec" } }) as Blob;
  assert.equal(rec.ended, true, "as an audio node reads it");
  assert.equal(await file.text(), "one end");
  assert.equal(file.type, "video/webm;codecs=vp8,opus");
  assert.equal(rec.state, "inactive");
  assert.equal(await run({ $mediaStop: { $var: "rec" } }), file, "stopping again gives the same file");
});

test("an audio node records what it outputs", async () => {
  const { run } = setup();
  await run({ $audio: "gain", $as: "mix" });
  await run({ $mediaRecord: { $var: "mix" } });
  assert.equal(FakeRecorder.made[0].stream.getTracks()[0].label, "mix", "its stream tap's track");
});

test("onChunk gets each chunk as it comes and keeps nothing; interval paces it", async () => {
  const { run, context } = setup();
  context.mic = new FakeTrack("audio");
  context.sizes = [];
  await run({ $mediaRecord: { $var: "mic" }, interval: 1000, onChunk: { $push: [{ $var: "sizes" }, { $var: "chunk.size" }] }, $as: "rec" });
  const recorder = FakeRecorder.made[0];
  assert.equal(recorder.timeslice, 1000);
  recorder.emit("abc");
  recorder.emit("de");
  await settle();
  assert.deepEqual(context.sizes, [3, 2]);
  assert.equal(await run({ $mediaStop: { $var: "rec" } }), null);
});

test("an encoded recording refuses a type it can't record, raw settings, and interval without onChunk", async () => {
  const { run, context } = setup();
  context.mic = new FakeTrack("audio");
  await assert.rejects(async () => run({ $mediaRecord: { $var: "mic" }, mimeType: "audio/flac" }), /can't record "audio\/flac"; it can record "audio\/webm;codecs=opus", "video\/webm;codecs=vp8,opus"/);
  await assert.rejects(async () => run({ $mediaRecord: { $var: "mic" }, sampleRate: 16000 }), /\$mediaRecord: "sampleRate" applies only with "raw": true/);
  await assert.rejects(async () => run({ $mediaRecord: { $var: "mic" }, interval: 100 }), /`interval` paces `onChunk`, so it needs one/);
  await assert.rejects(async () => run({ $mediaRecord: "mic" }), /takes a track, a stream, an audio node or output, or a list of them, not "mic"/);
});

// ── Raw recording ───────────────────────────────────────────────────────────

test("the processor resamples by interpolation, seamlessly across blocks", async () => {
  // 48 kHz to 16 kHz: every third frame of a ramp, whatever the block boundaries.
  const { processor, main } = makeProcessor(48000, { channels: 1, rate: 16000, blockFrames: 100 });
  const got: number[] = [];
  main.onmessage = e => { if (e.data instanceof Float32Array) got.push(...e.data); };
  for (let b = 0; b < 3; b++) processor.process([[ramp(128, b * 128)]]);
  main.postMessage("stop");
  await settle();
  const expected = Array.from({ length: got.length }, (_, k) => (k * 3) / 1000);
  // A frame on an input's last one waits for the next block, to interpolate from.
  assert.equal(got.length, Math.ceil((3 * 128 - 1) / 3), "every output frame before the input's last");
  got.forEach((v, k) => assert.ok(Math.abs(v - expected[k]) < 1e-6, `frame ${k}: ${v} vs ${expected[k]}`));

  // 44.1 kHz to 16 kHz steps a fraction of a frame; a ramp interpolates exactly.
  const odd = makeProcessor(44100, { channels: 1, rate: 16000, blockFrames: 1000 });
  const out: number[] = [];
  odd.main.onmessage = e => { if (e.data instanceof Float32Array) out.push(...e.data); };
  for (let b = 0; b < 4; b++) odd.processor.process([[ramp(128, b * 128)]]);
  odd.main.postMessage("stop");
  await settle();
  const step = 44100 / 16000;
  out.forEach((v, k) => assert.ok(Math.abs(v - (k * step) / 1000) < 1e-5, `frame ${k}`));
});

test("the processor mixes down to mono or keeps channels, interleaved", async () => {
  const mono = makeProcessor(16000, { channels: 1, rate: 16000, blockFrames: 4 });
  const got: number[][] = [];
  mono.main.onmessage = e => { if (e.data instanceof Float32Array) got.push([...e.data]); };
  mono.processor.process([[Float32Array.of(1, 1, 1, 1, 1), Float32Array.of(0, 0, 0, 0, 0)]]);
  await settle();
  assert.deepEqual(got[0], [0.5, 0.5, 0.5, 0.5]);

  const stereo = makeProcessor(16000, { channels: 2, rate: 16000, blockFrames: 2 });
  const pairs: number[][] = [];
  stereo.main.onmessage = e => { if (e.data instanceof Float32Array) pairs.push([...e.data]); };
  stereo.processor.process([[Float32Array.of(1, 2, 3), Float32Array.of(-1, -2, -3)]]);
  await settle();
  assert.deepEqual(pairs[0], [1, -1, 2, -2]);
});

test("a raw recording needs the audio worklet's URL", async () => {
  const context: Record<string, unknown> = { mic: new FakeTrack("audio") };
  const resolve = createResolver([...coreNodes(), new MediaNode()], { context });
  resolvers.push(resolve);
  await assert.rejects(async () => resolve({ $mediaRecord: { $var: "mic" }, raw: true }, context), /a raw recording needs the audio worklet's URL, given as `new MediaNode\(url\)`; `boot\(\)` gives it/);
  assert.equal(FakeAudioContext.made.length, 0, "no context was opened for it");
});

test("a raw recording of a track gives a clip at its rate, through a context of its own closed with it", async () => {
  const { run, context } = setup();
  context.mic = new FakeTrack("audio");
  await run({ $mediaRecord: { $var: "mic" }, raw: true, sampleRate: 16000, channels: 1, $as: "take" });
  const ctx = FakeAudioContext.made.at(-1)!;
  assert.deepEqual(ctx.modules, [WORKLET], "the worklet module is loaded from where it is served, once");
  const source = made.find(n => n.fake === "streamSource")!;
  assert.equal(source.edges[0] instanceof FakeAudioWorkletNode, true, "the track feeds the processor");

  const processor = processors[0];
  processor.process([[ramp(128, 0)]]);
  processor.process([[ramp(128, 128)]]);
  assert.equal((context.take as InstanceType<typeof MediaRecording>).state, "recording");
  assert.equal((context.take as InstanceType<typeof MediaRecording>).raw, true);
  const clip = await run({ $mediaStop: { $var: "take" }, $as: "clip" }) as FakeAudioBuffer;
  assert.ok(clip instanceof FakeAudioBuffer);
  assert.equal(clip.sampleRate, 16000);
  assert.equal(clip.numberOfChannels, 1);
  assert.equal(clip.length, Math.ceil((256 - 1) / 3));
  assert.ok(Math.abs(clip.data[0][10] - 0.03) < 1e-6);
  assert.equal(await run({ $var: "clip.channels.0" }), clip.data[0], "its samples by path, as the clip holds them");
  assert.equal(ctx.state, "closed");
  assert.equal((context.mic as FakeTrack).stopped, false, "the track is left running, for $mediaStop");
});

test("raw onChunk gets 16-bit PCM and keeps nothing", async () => {
  const { run, context } = setup();
  context.mic = new FakeTrack("audio");
  context.chunks = [];
  await run({ $mediaRecord: { $var: "mic" }, raw: true, sampleRate: 48000, interval: 1, onChunk: { $push: [{ $var: "chunks" }, { $var: "chunk" }] }, $as: "take" });
  processors[0].process([[Float32Array.from({ length: 128 }, (_, i) => (i % 2 ? -1 : 1))]]);
  await settle();
  const chunks = context.chunks as Int16Array[];
  assert.ok(chunks.length > 0 && chunks.every(c => c instanceof Int16Array));
  assert.deepEqual([...chunks[0].slice(0, 4)], [32767, -32768, 32767, -32768]);
  assert.equal(chunks[0].length, 48, "a millisecond of 48 kHz per chunk");
  assert.equal(await run({ $mediaStop: { $var: "take" } }), null);
});

test("a raw recording of an audio node taps it, and leaves it playing when stopped", async () => {
  const { run, context } = setup();
  await run({ $audioOutput: true, sources: [{ $audio: "gain", $as: "mix" }] });
  await run({ $mediaRecord: { $var: "mix" }, raw: true, $as: "take" });
  const worklet = made.find(n => n instanceof FakeAudioWorkletNode)!;
  const feeding = made.filter(n => n.edges.includes(worklet));
  assert.equal(feeding.length, 1, "its output gain feeds the processor");
  const out = feeding[0].edges.filter(e => e !== worklet);
  assert.ok(out.length > 0);

  await run({ $mediaStop: { $var: "take" } });
  assert.equal(feeding[0].edges.includes(worklet), false);
  assert.deepEqual(feeding[0].edges, out, "it plays on where it did");
  assert.equal((context.mix as { ended: boolean }).ended, false);

  await run({ $mediaRecord: { $audioOutput: true }, raw: true, $as: "all" });
  const whole = made.filter(n => n instanceof FakeAudioWorkletNode).at(-1)!;
  const tapped = made.filter(n => n.edges.includes(whole));
  assert.equal(tapped.length, 1);
  assert.ok(tapped[0].edges.some(e => e instanceof FakeNode && e.fake === "destination"), "an output records its whole mix, the gain in front of the speakers");
  await run({ $mediaStop: { $var: "all" } });
});

test("a raw recording's time is when its first sample was taken, on the clock of the graph it records", async () => {
  const { run, context } = setup();
  await run({ $audioOutput: true, sources: [{ $audio: "gain", $as: "mix" }] });
  await run({ $mediaRecord: { $var: "mix" }, raw: true, $as: "take" });
  assert.equal(await run({ $var: "take.time" }), undefined, "unknown until the audio thread takes a sample");
  const processor = processors.at(-1)!;
  Object.assign(globalThis, { currentTime: 2.5 });
  processor.process([[ramp(128, 0)]]);
  Object.assign(globalThis, { currentTime: 2.5 + 128 / 48000 });
  processor.process([[ramp(128, 128)]]);
  await settle();
  assert.equal(await run({ $var: "take.time" }), 2.5, "the first block's, not a later one's");
  await run({ $mediaStop: { $var: "take" } });
  assert.equal((context.take as InstanceType<typeof MediaRecording>).time, 2.5, "kept once stopped");

  context.cam = new FakeTrack("video");
  context.mic = new FakeTrack("audio");
  await run({ $mediaRecord: [{ $var: "cam" }, { $var: "mic" }], $as: "file" });
  assert.equal(await run({ $var: "file.time" }), undefined, "an encoded recording's start isn't told");
  await run({ $mediaStop: { $var: "file" } });
  Object.assign(globalThis, { currentTime: 0 });
});

test("stopping a track takes it out of the sources it is in; stopping a node leaves the track", async () => {
  const { run, context } = setup();
  await run({ $mediaCapture: "audio", $as: "mic" });
  await run({ $audio: "gain", sources: [{ $var: "mic" }], $as: "voice" });
  await run({ $audio: "gain", sources: [{ $var: "mic" }], $as: "meter" });
  await run({ $mediaStop: { $var: "meter" } });
  assert.equal((context.mic as FakeTrack).stopped, false, "a node stopped leaves the track to its other uses");
  const voice = context.voice as { ended: boolean; sources: unknown[] };
  assert.deepEqual([...voice.sources], [context.mic]);

  // The browser fires no `ended` for a track the page stops, so this is ours.
  await run({ $mediaStop: { $var: "mic" } });
  assert.equal((context.mic as FakeTrack).stopped, true);
  assert.deepEqual([...voice.sources], [], "the stopped track left it");
  assert.equal(voice.ended, false, "the node goes on, for the next source");
});

test("a raw recording takes one audio source and refuses encoded settings", async () => {
  const { run, context } = setup();
  context.mic = new FakeTrack("audio");
  context.cam = new FakeTrack("video");
  await assert.rejects(async () => run({ $mediaRecord: [{ $var: "mic" }, { $var: "mic" }], raw: true }), /takes one audio source; mix several into one node/);
  await assert.rejects(async () => run({ $mediaRecord: { $var: "cam" }, raw: true }), /a raw recording is of audio, and that has only video/);
  await assert.rejects(async () => run({ $mediaRecord: { $var: "mic" }, raw: true, mimeType: "audio/webm;codecs=opus" }), /\$mediaRecord: "mimeType" applies only with "raw": false/);
  await assert.rejects(async () => run({ $mediaRecord: { $var: "mic" }, raw: true, channels: 1.5 }), /`channels` is a whole number from 1 to 32/);
});

test("a raw recording of an ended node or a stopped output throws, leaving no processor behind", async () => {
  const { run } = setup();
  await run({ $audioOutput: true, sources: [{ $audio: "gain", $as: "mix" }] });
  await run({ $mediaStop: { $var: "mix" } });
  await assert.rejects(async () => run({ $mediaRecord: { $var: "mix" }, raw: true }), /\$mediaRecord: that audio node has ended, so it has nothing to record/);
  await run({ $audioOutput: true, sampleRate: 44100, $as: "other" });
  await run({ $mediaStop: { $var: "other" } });
  await assert.rejects(async () => run({ $mediaRecord: { $var: "other" }, raw: true }), /\$mediaRecord: that audio output was stopped/);
  assert.equal(made.some(n => n instanceof FakeAudioWorkletNode), false);
});

test("a raw recording of a split throws, its channels each being a source, leaving no processor behind", async () => {
  const { run } = setup();
  await run({ $audio: "split", channels: 2, $as: "split" });
  await assert.rejects(async () => run({ $mediaRecord: { $var: "split" }, raw: true }), /\$mediaRecord: a split's channels are each a source, such as `split.outputs.0`/);
  assert.equal(made.some(n => n instanceof FakeAudioWorkletNode), false);
});

test("a raw recording that can't load its processor closes the context it opened for a track", async () => {
  const { run, context } = setup();
  context.mic = new FakeTrack("audio");
  failModules = true;
  await assert.rejects(async () => run({ $mediaRecord: { $var: "mic" }, raw: true }), (err: Error) =>
    /needs Jexs's audio worklet, which didn't load from https:\/\/app\.test\/audioWorklet\.js/.test(err.message) && /module not found/.test(String(err.cause)));
  assert.equal(FakeAudioContext.made.length, 1);
  assert.equal(FakeAudioContext.made[0].state, "closed");
});

test("a raw recording whose output closed stops with what came before, rather than waiting on its processor", async () => {
  const { run, context } = setup();
  await run({ $audioOutput: true, sampleRate: 44100, sources: [{ $audio: "gain", $as: "mix" }], $as: "out" });
  await run({ $mediaRecord: { $var: "mix" }, raw: true, $as: "early" });
  await run({ $mediaRecord: { $var: "mix" }, raw: true, $as: "late" });
  const within = (p: unknown) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error("it waited on a closed context")), 500))]);

  // Closing as it stops: its processor never answers.
  const stopping = run({ $mediaStop: { $var: "early" } });
  (context.out as { close(): void }).close();
  assert.ok(await within(stopping) instanceof FakeAudioBuffer);
  // Stopped once closed.
  assert.ok(await within(run({ $mediaStop: { $var: "late" } })) instanceof FakeAudioBuffer);
});

// ── Stopping ────────────────────────────────────────────────────────────────

test("mediaStop ends tracks, streams and lists, skips what is missing, and ends none when an entry is wrong", async () => {
  const { run, context } = setup();
  await run({ $mediaCapture: "audio", $as: "mic" });
  await run({ $mediaCapture: "video", $as: "cam" });
  await assert.rejects(async () => run({ $mediaStop: [{ $var: "mic" }, "cam"] }), /takes a recording, an audio node or output, a track, a stream, or a list of them, not "cam"/);
  assert.equal((context.mic as FakeTrack).stopped, false);

  assert.deepEqual(await run({ $mediaStop: [{ $var: "mic" }, { $var: "cam" }, { $var: "nothing" }] }), [null, null, null]);
  assert.equal((context.mic as FakeTrack).stopped, true);
  assert.equal((context.cam as FakeTrack).stopped, true);

  const stream = new FakeStream([new FakeTrack("audio"), new FakeTrack("video")]);
  context.stream = stream;
  await run({ $mediaStop: { $var: "stream" } });
  assert.ok(stream.tracks.every(t => t.stopped));
  assert.equal(await run({ $mediaStop: { $var: "nothing" } }), null);
});

test("dispose stops the tracks and recordings still running", async () => {
  const { media, run, context } = setup();
  await run({ $mediaCapture: "audio", $as: "mic" });
  await run({ $mediaRecord: { $var: "mic" } });
  media.dispose();
  assert.equal((context.mic as FakeTrack).stopped, true);
  assert.equal(FakeRecorder.made[0].state, "inactive");
  assert.equal(media.live.size, 0);
});

test("dispose lets a recording that fails as it stops go, rather than leaving it unhandled", async () => {
  const { media, run, context } = setup();
  await run({ $mediaCapture: "audio", $as: "mic" });
  await run({ $mediaRecord: { $var: "mic" } });
  const recorder = FakeRecorder.made[0];
  recorder.stop = () => {
    recorder.state = "inactive";
    queueMicrotask(() => recorder.onerror?.(new Event("error")));
  };
  const unhandled: unknown[] = [];
  const note = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", note);
  try {
    media.dispose();
    await new Promise(r => setTimeout(r, 10));
  } finally {
    process.off("unhandledRejection", note);
  }
  assert.deepEqual(unhandled, []);
  assert.equal((context.mic as FakeTrack).stopped, true);
});
