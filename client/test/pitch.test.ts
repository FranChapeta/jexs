import { test } from "node:test";
import assert from "node:assert/strict";
import { detectPitch } from "../src/audio/pitch.js";

const RATE = 48000;
const frame = (sample: (t: number) => number, length = 4096) => Float32Array.from({ length }, (_, i) => sample(i / RATE));
const sine = (hz: number, amp = 0.5) => (t: number) => amp * Math.sin(2 * Math.PI * hz * t);

test("a sine's pitch, its note, and how far off it is in cents", () => {
  const a4 = detectPitch(frame(sine(440)), RATE)!;
  assert.ok(Math.abs(a4.frequency - 440) < 0.01, `${a4.frequency}`);
  assert.deepEqual([a4.note, a4.name], [69, "A4"], "numbered as MIDI numbers it");
  assert.ok(Math.abs(a4.cents) < 0.1);
  assert.ok(a4.clarity > 0.99);
  const sharp = detectPitch(frame(sine(445)), RATE)!;
  assert.equal(sharp.name, "A4");
  assert.ok(Math.abs(sharp.cents - 1200 * Math.log2(445 / 440)) < 0.2, `${sharp.cents}`);
  const flat = detectPitch(frame(sine(440 * 2 ** (-20 / 1200))), RATE)!;
  assert.ok(Math.abs(flat.cents + 20) < 0.2, `${flat.cents}`);
});

test("sharps name the notes between, and octaves count from C", () => {
  assert.equal(detectPitch(frame(sine(277.18)), RATE)!.name, "C#4");
  assert.equal(detectPitch(frame(sine(261.63)), RATE)!.name, "C4");
  assert.equal(detectPitch(frame(sine(246.94)), RATE)!.name, "B3");
});

test("a bass's low E and a note rich in harmonics read their fundamental", () => {
  const saw = (hz: number) => (t: number) => 2 * ((t * hz) % 1) - 1;
  assert.equal(detectPitch(frame(saw(41.2034)), RATE)!.name, "E1");
  const string = (t: number) => [1, 0.6, 0.4, 0.3, 0.2].reduce((sum, amp, k) => sum + 0.2 * amp * Math.sin(2 * Math.PI * 82.4069 * (k + 1) * t), 0);
  const e2 = detectPitch(frame(string), RATE)!;
  assert.equal(e2.name, "E2");
  assert.ok(Math.abs(e2.cents) < 1);
});

test("high notes read as well as low", () => {
  const high = detectPitch(frame(sine(2000, 0.3)), RATE)!;
  assert.ok(Math.abs(high.frequency - 2000) < 0.5, `${high.frequency}`);
});

test("silence has no pitch, and noise reads a low clarity", () => {
  assert.equal(detectPitch(new Float32Array(4096), RATE), undefined);
  assert.equal(detectPitch(frame(sine(440, 0.0005)), RATE), undefined, "below -60 dBFS is silence");
  let seed = 1;
  const noise = Float32Array.from({ length: 4096 }, () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1);
  assert.ok(detectPitch(noise, RATE)!.clarity < 0.3);
  const covered = frame(t => sine(440, 0.2)(t) + 0.2 * noise[Math.round(t * RATE)]);
  assert.ok(detectPitch(covered, RATE)!.clarity < 0.8, "a note under as much noise falls below a tuner's threshold");
});

test("a chord reads the period its notes share, a note below them", () => {
  const chord = frame(t => [261.63, 329.63, 392].reduce((sum, hz) => sum + sine(hz, 0.2)(t), 0));
  assert.equal(detectPitch(chord, RATE)!.name, "C2");
});
