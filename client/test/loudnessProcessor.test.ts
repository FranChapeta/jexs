import { test } from "node:test";
import assert from "node:assert/strict";
import { measureLoudness } from "../src/audio/loudness.js";
import { LoudnessMeter } from "../src/audio/worklet/loudnessMeter.js";

// The audio thread's globals the processor reads, and an AudioWorkletNode whose
// port reaches a real processor, so a meter on the page reads what the
// processor posts as a browser would carry it.
interface Port { onmessage: ((e: { data: unknown }) => void) | null; postMessage(data: unknown): void }
class FakeWorkletProcessor {
  port: Port = { onmessage: null, postMessage: () => {} };
}
let rate = 48000;
Object.assign(globalThis, { AudioWorkletProcessor: FakeWorkletProcessor, registerProcessor: () => {} });
Object.defineProperty(globalThis, "sampleRate", { get: () => rate, configurable: true });
const { JexsLoudness } = await import("../src/audio/worklet/processors/loudness.js");

type Processor = InstanceType<typeof JexsLoudness>;
let processor: Processor;
class FakeAudioWorkletNode {
  port: Port = { onmessage: null, postMessage: data => processor.port.onmessage?.({ data }) };
  disconnected = false;
  constructor(_ctx: unknown, public name: string) {
    processor = new JexsLoudness();
    processor.port.postMessage = data => this.port.onmessage?.({ data });
  }
  connect(): void {}
  disconnect(): void { this.disconnected = true; }
}
Object.assign(globalThis, { AudioWorkletNode: FakeAudioWorkletNode });

const fakeContext = () => ({
  destination: {},
  audioWorklet: { addModule: async () => {} },
  createGain: () => ({ connect() {}, disconnect() {} }),
}) as unknown as BaseAudioContext;

/** A meter, once its module has loaded and its processor is made. */
async function meter(): Promise<LoudnessMeter> {
  const m = new LoudnessMeter(fakeContext(), "https://app.test/audioWorklet.js");
  await new Promise(done => setTimeout(done));
  return m;
}

/** `channels` fed to the processor a render quantum at a time, as the audio thread does. */
function feed(channels: Float32Array[]): void {
  for (let at = 0; at < channels[0].length; at += 128) {
    assert.equal(processor.process([channels.map(c => c.subarray(at, at + 128))]), true);
  }
}

const tone = (seconds: number, dbfs: number, hz = 1000) => {
  const amplitude = 10 ** (dbfs / 20);
  return Float32Array.from({ length: Math.round(rate * seconds) }, (_, i) => amplitude * Math.sin(2 * Math.PI * hz * i / rate));
};
const join = (...parts: Float32Array[]) => {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
};
const near = (actual: number, expected: number, within: number, what: string) =>
  assert.ok(Math.abs(actual - expected) <= within, `${what}: ${actual}, not ${expected} ± ${within}`);

test("a signal played reads what the same signal as a clip measures", async () => {
  const m = await meter();
  const left = join(tone(8, -20), tone(8, -32, 440), tone(4, -14, 3000));
  const right = join(tone(10, -26, 220), tone(10, -18, 5000));
  feed([left, right]);
  const clip = measureLoudness([left, right], rate);
  const live = m.loudness;
  for (const key of ["integrated", "momentaryMax", "shortTermMax", "range"] as const) near(live[key], clip[key], 1e-9, key);
  near(live.truePeak, clip.truePeak, 0.01, "truePeak, but for the last few samples' points, which wait on the next");
  const last = (seconds: number) => measureLoudness([left, right].map(c => c.subarray(c.length - seconds * rate)), rate);
  near(live.momentary, last(0.4).momentaryMax, 0.05, "momentary: the last 400 ms");
  near(live.shortTerm, last(3).shortTermMax, 0.05, "shortTerm: the last 3 s");
  assert.equal(m.loudness, live, "the same reading until the next segment comes");
});

test("before anything is posted, and for silence, it reads as a silent clip does", async () => {
  const m = await meter();
  assert.deepEqual(m.loudness, { integrated: -Infinity, momentaryMax: -Infinity, shortTermMax: -Infinity, range: 0, truePeak: -Infinity, momentary: -Infinity, shortTerm: -Infinity });
  feed([new Float32Array(rate)]);
  assert.equal(m.loudness.momentary, -Infinity);
  assert.equal(m.loudness.shortTerm, -Infinity, "and short-term once 3 s have played");
});

test("set to measure afresh, it counts only what plays after", async () => {
  const m = await meter();
  feed([join(tone(5, -10), new Float32Array(rate / 10))]);
  near(m.loudness.integrated, -13, 0.1, "before");
  m.reset();
  assert.equal(m.loudness.integrated, -Infinity);
  assert.equal(m.loudness.truePeak, -Infinity);
  feed([tone(5, -30)]);
  near(m.loudness.integrated, -33, 0.1, "only what came after");
  near(m.loudness.truePeak, -30, 0.1, "and its peak");
});

test("unfed, it takes in silence, as time passes", async () => {
  const m = await meter();
  feed([tone(1, -20)]);
  for (let i = 0; i < 160; i++) processor.process([[]]);
  assert.equal(m.loudness.momentary, -Infinity, "the last 400 ms were silent");
  near(m.loudness.momentaryMax, -23, 0.1, "the loud second still counts");
});

test("its segments fall on the frame nearest each 100 ms, at any rate", async () => {
  rate = 11025;
  try {
    const m = await meter();
    const posted: number[] = [];
    const receive = processor.port.postMessage;
    processor.port.postMessage = data => { posted.push((data as number[])[1]); receive(data); };
    feed([new Float32Array(11025)]);
    assert.deepEqual(posted.slice(0, 4), [1103, 1102, 1103, 1102], "1102.5 frames each, rounded as a clip's bounds are");
    assert.equal(posted.length, 10);
    assert.ok(m.loudness);
  } finally {
    rate = 48000;
  }
});

test("released, its processor stops", async () => {
  const m = await meter();
  m.release();
  assert.equal(processor.process([[]]), false);
});

test("a module that fails to load is thrown on a read", async () => {
  const ctx = fakeContext();
  Object.assign(ctx, { audioWorklet: { addModule: async () => { throw new Error("404"); } } });
  const m = new LoudnessMeter(ctx, "https://app.test/audioWorklet.js");
  await new Promise(done => setTimeout(done));
  assert.throws(() => m.loudness, /`loudness` needs Jexs's audio worklet/);
});
