import { test } from "node:test";
import assert from "node:assert/strict";
import { measureLoudness } from "../src/audio/loudness.js";

// The test signals of EBU Tech 3341 and 3342, made here: a 1 kHz sine at a level
// in dBFS, its peak, on each channel.
const RATE = 48000;
const tone = (seconds: number, dbfs: number, hz = 1000, rate = RATE, phase = 0) => {
  const amplitude = 10 ** (dbfs / 20);
  return Float32Array.from({ length: Math.round(rate * seconds) }, (_, i) => amplitude * Math.sin(2 * Math.PI * hz * i / rate + phase));
};
const join = (...parts: Float32Array[]) => {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
};
const near = (actual: number, expected: number, within: number, what: string) =>
  assert.ok(Math.abs(actual - expected) <= within, `${what}: ${actual}, not ${expected} ± ${within}`);

test("a 1 kHz sine at full scale on one channel reads -3.01 LUFS, at any sample rate", () => {
  near(measureLoudness([tone(5, 0)], RATE).integrated, -3.01, 0.1, "48 kHz");
  near(measureLoudness([tone(5, 0, 1000, 44100)], 44100).integrated, -3.01, 0.1, "44.1 kHz");
  near(measureLoudness([tone(5, 0, 1000, 96000)], 96000).integrated, -3.01, 0.1, "96 kHz");
});

test("stereo at -23 dBFS reads -23 LUFS, steady, so its loudest moments read the same and it doesn't vary", () => {
  const side = tone(20, -23);
  const loudness = measureLoudness([side, side], RATE);
  near(loudness.integrated, -23, 0.1, "integrated");
  near(loudness.momentaryMax, -23, 0.1, "momentary");
  near(loudness.shortTermMax, -23, 0.1, "short-term");
  near(loudness.range, 0, 0.1, "range");
  near(loudness.truePeak, -23, 0.1, "true peak");
});

test("the relative gate leaves out the quiet passages (EBU Tech 3341, test 3)", () => {
  const side = join(tone(10, -36), tone(60, -23), tone(10, -36));
  near(measureLoudness([side, side], RATE).integrated, -23, 0.1, "integrated");
});

test("the loudness range is the spread of its short-term loudness (EBU Tech 3342, test 1)", () => {
  const side = join(tone(20, -20), tone(20, -30));
  near(measureLoudness([side, side], RATE).range, 10, 1, "range");
});

test("the true peak is read between samples, where it can be above every sample", () => {
  // A quarter of the sample rate, a quarter turn on: every sample falls 3 dB under its peak.
  const side = tone(2, 0, RATE / 4, RATE, Math.PI / 4);
  near(Math.max(...side.map(Math.abs)), 0.7071, 0.001, "the samples");
  near(measureLoudness([side, side], RATE).truePeak, 0, 0.3, "true peak");
});

test("the surrounds of a 5.1 clip count 1.41 and its LFE not at all", () => {
  const silent = new Float32Array(RATE * 5);
  const one = (place: number) => measureLoudness(Array.from({ length: 6 }, (_, c) => c === place ? tone(5, -20) : silent), RATE).integrated;
  near(one(0), -23.01, 0.1, "left");
  near(one(4) - one(0), 10 * Math.log10(1.41), 0.05, "a surround, about 1.5 dB louder");
  assert.equal(one(3), -Infinity, "the LFE");
});

test("silence, and a clip too short for a 400 ms block, read -Infinity", () => {
  const silence = measureLoudness([new Float32Array(RATE * 2)], RATE);
  assert.deepEqual(silence, { integrated: -Infinity, momentaryMax: -Infinity, shortTermMax: -Infinity, range: 0, truePeak: -Infinity });
  const short = measureLoudness([tone(0.2, -20)], RATE);
  assert.equal(short.integrated, -Infinity);
  near(short.truePeak, -20, 0.1, "a short clip's peak is still read");
});
