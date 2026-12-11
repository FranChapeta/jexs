import { test } from "node:test";
import assert from "node:assert/strict";
import type { ClipOptions } from "../src/audio/worklet/processors/clips.js";
import { STRETCH_TIMES, splitTime } from "../src/audio/worklet/processors/wsola.js";

// The audio thread's globals, which the module reads: its processors' base
// class, `registerProcessor`, and the clock. A processor's port is a plain
// object here, which records what it posts.
interface Port { onmessage: ((e: { data: unknown }) => void) | null; postMessage(data: unknown): void; posted: unknown[] }
class FakeWorkletProcessor {
  port: Port = { onmessage: null, posted: [], postMessage(data) { this.posted.push(data); } };
}
interface Processor { port: Port; process(inputs: Float32Array[][], outputs: Float32Array[][], parameters: Record<string, Float32Array>): boolean }
type ProcessorClass = (new (options: { processorOptions?: unknown }) => Processor) & { parameterDescriptors?: { name: string; defaultValue: number; automationRate: string }[] };
const registered = new Map<string, ProcessorClass>();
const clock = { sampleRate: 48000, currentTime: 0 };
Object.assign(globalThis, {
  AudioWorkletProcessor: FakeWorkletProcessor,
  registerProcessor: (name: string, cls: ProcessorClass) => { registered.set(name, cls); },
});
Object.defineProperty(globalThis, "sampleRate", { get: () => clock.sampleRate, configurable: true });
Object.defineProperty(globalThis, "currentTime", { get: () => clock.currentTime, configurable: true });
await import("../src/audio/worklet/processors/index.js");
const Stretch = registered.get("jexs-stretch")!;
const Clips = registered.get("jexs-clips")!;
assert.ok(Stretch && Clips && registered.has("jexs-capture"), "the one module registers every processor");

const RATE = 48000;
let nextClip = 1;
const ramp = (length: number) => Float32Array.from({ length }, (_, i) => (i + 1) / length);

/**
 * A stretch processor of a clip, its samples given as a first node's are, or
 * `undefined` to name a clip already given; and its params as the page sets
 * them, times in seconds, at what they start at until set.
 */
function stretch(channels: Float32Array[] | undefined, options: Partial<ClipOptions> = {}) {
  const id = options.clip ?? nextClip++;
  const processor = new Stretch({ processorOptions: { clip: id, channels, rate: RATE, ...options } });
  const params: Record<string, number> = { playbackRate: 1, detune: 0, loop: 0, start: -1, offset: 0, duration: -1, stop: -1, loopStart: 0, loopEnd: 0 };
  return { processor, id, params };
}

/** One block of `frames` at the clock's time, the params as they are, each time as its pair, then the clock moves on. */
function block({ processor, params }: { processor: Processor; params: Record<string, number> }, channels = 1, frames = 128): { out: Float32Array[]; alive: boolean } {
  const out = Array.from({ length: channels }, () => new Float32Array(frames));
  const given: Record<string, Float32Array> = {};
  for (const [name, v] of Object.entries(params)) {
    if (!(STRETCH_TIMES as readonly string[]).includes(name)) {
      given[name] = new Float32Array([v]);
      continue;
    }
    const [whole, fine] = splitTime(v);
    given[name] = new Float32Array([whole]);
    given[`${name}Fine`] = new Float32Array([fine]);
  }
  const alive = processor.process([], [out], given);
  clock.currentTime += frames / clock.sampleRate;
  return { out, alive };
}

test("its params are k-rate, each time a pair of whole seconds and the rest, starting as a buffer source does: not started, not stopped, its whole length", () => {
  const byName = Object.fromEntries(Stretch.parameterDescriptors!.map(p => [p.name, p]));
  assert.deepEqual(Object.keys(byName), [
    "playbackRate", "detune", "loop",
    "start", "startFine", "offset", "offsetFine", "duration", "durationFine", "stop", "stopFine", "loopStart", "loopStartFine", "loopEnd", "loopEndFine",
  ]);
  assert.ok(Object.values(byName).every(p => p.automationRate === "k-rate"));
  assert.deepEqual([byName.playbackRate.defaultValue, byName.start.defaultValue, byName.duration.defaultValue, byName.stop.defaultValue, byName.startFine.defaultValue], [1, -1, -1, -1, 0]);
});

test("a time an hour on keeps its sample, as its whole seconds and the rest are each held as 32-bit floats", () => {
  const at = 3600 + 12345 / RATE;
  const [whole, fine] = splitTime(at);
  const held = Math.fround(whole) + Math.fround(fine);
  assert.ok(Math.abs(held - at) * RATE < 0.01, `${(held - at) * RATE} samples off`);
  assert.ok(Math.abs(Math.fround(at) - at) * RATE > 1, "where one float alone would be samples off");
});

test("silent until given a start, then on its frame in the block it starts in", () => {
  clock.currentTime = 1;
  const clip = ramp(RATE);
  const node = stretch([clip]);
  assert.ok(block(node).alive);
  node.params.start = clock.currentTime + 40 / RATE;
  const { out } = block(node);
  assert.equal(out[0][39], 0);
  assert.ok(Math.abs(out[0][40] - clip[0]) < 1e-6, "the clip's first frame, on the frame it starts at");
  assert.ok(Math.abs(out[0][127] - clip[87]) < 1e-6);
});

test("a start in the past starts at once from its offset, as a buffer source's does", () => {
  clock.currentTime = 2;
  const clip = ramp(RATE);
  const node = stretch([clip]);
  Object.assign(node.params, { start: 1, offset: 0.1 });
  const { out } = block(node);
  assert.ok(Math.abs(out[0][0] - clip[0.1 * RATE]) < 1e-6);
});

test("it stops on its frame, says so, and is done", () => {
  clock.currentTime = 3;
  const node = stretch([ramp(RATE)]);
  node.params.start = 3;
  block(node);
  node.params.stop = clock.currentTime + 64 / RATE;
  const { out, alive } = block(node);
  assert.ok(out[0][63] > 0);
  assert.equal(out[0][64], 0);
  assert.equal(alive, false);
  assert.deepEqual(node.processor.port.posted, ["ended"]);
  assert.equal(block(node).alive, false, "and stays done");
});

test("it ends with its clip, or its duration, and says so", () => {
  clock.currentTime = 4;
  const node = stretch([ramp(300)]);
  node.params.start = 4;
  assert.ok(block(node).alive);
  assert.ok(block(node).alive);
  const last = block(node);
  assert.equal(last.alive, false);
  assert.ok(last.out[0][43] > 0 && last.out[0][44] === 0, "the clip's 300th frame, then nothing");
  assert.deepEqual(node.processor.port.posted, ["ended"]);
  const timed = stretch([ramp(RATE)]);
  Object.assign(timed.params, { start: clock.currentTime, duration: 100 / RATE });
  assert.equal(block(timed).alive, false, "100 frames' duration");
});

test("stopped before it starts, it never plays", () => {
  clock.currentTime = 5;
  const node = stretch([ramp(RATE)]);
  Object.assign(node.params, { start: 6, stop: 0 });
  assert.equal(block(node).alive, false);
  assert.deepEqual(node.processor.port.posted, ["ended"]);
});

test("playbackRate and detune set its speed and its pitch apart, read each block", () => {
  clock.currentTime = 6;
  const tone = Float32Array.from({ length: RATE }, (_, i) => Math.sin(2 * Math.PI * 440 * i / RATE));
  const node = stretch([tone]);
  Object.assign(node.params, { start: 6, playbackRate: 0.5, detune: 1200 });
  let blocks = 0;
  while (block(node).alive) blocks++;
  assert.ok(Math.abs(blocks * 128 - 2 * RATE) <= 128, `half speed plays a second for two: ${blocks} blocks`);
});

test("a clip's samples come with its first node in a context, and later nodes of it play them too, until dropped", () => {
  clock.currentTime = 7;
  const clip = ramp(RATE);
  const first = stretch([clip]);
  const later = stretch(undefined, { clip: first.id });
  later.params.start = 7;
  assert.ok(Math.abs(block(later).out[0][10] - clip[10]) < 1e-6, "named by id, played from what the first gave");
  const store = new Clips({});
  store.port.onmessage?.({ data: { drop: first.id } });
  const after = stretch(undefined, { clip: first.id });
  after.params.start = clock.currentTime;
  assert.equal(block(after).alive, false, "once dropped, a node of it has nothing to play");
});

test("a clip at another rate than the context's plays at its own speed and pitch", () => {
  clock.currentTime = 8;
  clock.sampleRate = 44100;
  try {
    const tone = Float32Array.from({ length: RATE }, (_, i) => Math.sin(2 * Math.PI * 440 * i / RATE));
    const node = stretch([tone], { rate: RATE });
    node.params.start = 8;
    let blocks = 0;
    while (block(node).alive) blocks++;
    assert.ok(Math.abs(blocks * 128 - 44100) <= 128, `a second of clip is a second at 44.1 kHz: ${blocks} blocks`);
  } finally {
    clock.sampleRate = 48000;
  }
});

test("its loop goes round the section, and follows the params as they change", () => {
  clock.currentTime = 9;
  const clip = Float32Array.from({ length: RATE }, (_, i) => i);
  const node = stretch([clip]);
  Object.assign(node.params, { loop: 1, loopStart: 100 / RATE, loopEnd: 200 / RATE, start: 9, offset: 150 / RATE });
  const { out } = block(node);
  assert.deepEqual([out[0][0], out[0][50], out[0][127]].map(v => Math.round(v)), [150, 100, 177]);
  node.params.loop = 0;
  let alive = true;
  let blocks = 0;
  while (alive && blocks < 1000) { alive = block(node).alive; blocks++; }
  assert.equal(alive, false, "unlooped, it plays on to the clip's end");
});

test("the pitch shift processor moves what it is fed, as many channels as it is fed, and plays out what it holds once let go", async () => {
  const { shiftDelay } = await import("../src/audio/worklet/processors/wsola.js");
  const Shift = registered.get("jexs-pitch-shift")!;
  const limits = Shift.parameterDescriptors!.find(d => d.name === "detune") as { minValue: number; maxValue: number };
  assert.deepEqual([limits.minValue, limits.maxValue], [-2400, 1200], "two octaves down, one up");
  const shifter = new Shift({});
  const delay = shiftDelay(RATE);
  const ramp = Float32Array.from({ length: 128 }, (_, i) => i / 128);
  const run = (input: Float32Array[], channels: number, detune = 0) => {
    const out = Array.from({ length: channels }, () => new Float32Array(128));
    const alive = shifter.process([input], [out], { detune: new Float32Array([detune]) });
    return { out, alive };
  };
  const heard: number[] = [];
  let alive = true;
  for (let b = 0; b * 128 < delay + 256; b++) {
    const r = run([ramp, ramp], 2);
    heard.push(...r.out[1]);
    alive &&= r.alive;
  }
  assert.ok(alive, "fed, it lives");
  assert.ok(Math.abs(heard[delay + 5] - ramp[5]) < 1e-6, "at its own pitch, its input a fixed delay late, on each channel");
  let blocks = 0;
  while (run([], 2).alive) blocks++;
  assert.ok(blocks * 128 >= delay && blocks * 128 <= delay + 512, `let go, it plays on for its delay, then may go: ${blocks} blocks`);
});
