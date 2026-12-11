import { test } from "node:test";
import assert from "node:assert/strict";
import { Shifter, Stretcher, shiftDelay, type StretchOptions } from "../src/audio/worklet/processors/wsola.js";
import { detectPitch } from "../src/audio/pitch.js";

const RATE = 48000;
/** A note with a few harmonics, as an instrument has. */
const note = (hz: number, seconds: number) =>
  Float32Array.from({ length: Math.round(RATE * seconds) }, (_, i) => [1, 0.5, 0.3].reduce((sum, amp, k) => sum + 0.3 * amp * Math.sin(2 * Math.PI * hz * (k + 1) * i / RATE), 0));
const PLAIN: StretchOptions = { offset: 0, duration: Infinity, loop: false, loopStart: 0, loopEnd: 0 };

/** Everything a stretcher plays at `speed` and `step`, a block at a time, up to `most` frames. */
function play(clip: Float32Array[], speed: number, step: number, options: Partial<StretchOptions> = {}, most = RATE * 20): Float32Array {
  const stretcher = new Stretcher(clip, RATE, { ...PLAIN, ...options });
  const blocks: Float32Array[] = [];
  let total = 0;
  while (!stretcher.ended && total < most) {
    const out = [new Float32Array(128)];
    const wrote = stretcher.render(out, 0, 128, speed, step);
    blocks.push(out[0].subarray(0, wrote));
    total += wrote;
  }
  const all = new Float32Array(total);
  let at = 0;
  for (const block of blocks) { all.set(block, at); at += block.length; }
  return all;
}

const pitchAt = (samples: Float32Array, at: number) => detectPitch(samples.subarray(at, at + 4096), RATE)!;

test("at its own speed and pitch, a clip plays as it is, sample for sample", () => {
  const clip = note(220, 2);
  const out = play([clip], 1, 1);
  assert.equal(out.length, clip.length);
  let worst = 0;
  for (let i = 0; i < clip.length; i++) worst = Math.max(worst, Math.abs(out[i] - clip[i]));
  assert.ok(worst < 1e-6, `${worst}`);
});

test("slower and faster change its length, not its pitch", () => {
  const clip = note(220, 2);
  for (const speed of [0.5, 0.8, 1.5, 2]) {
    const out = play([clip], speed, 1);
    assert.ok(Math.abs(out.length - clip.length / speed) <= 1, `length at ${speed}: ${out.length}`);
    assert.ok(Math.abs(pitchAt(out, out.length / 2).frequency - 220) < 0.5, `pitch at ${speed}`);
  }
});

test("a pitch step changes its pitch, not its length", () => {
  const clip = note(220, 2);
  for (const cents of [700, -1200, 250]) {
    const out = play([clip], 1, 2 ** (cents / 1200));
    assert.equal(out.length, clip.length, `length at ${cents} cents`);
    const expected = 220 * 2 ** (cents / 1200);
    assert.ok(Math.abs(pitchAt(out, out.length / 2).frequency - expected) < expected * 0.003, `pitch at ${cents} cents`);
  }
});

test("both at once", () => {
  const out = play([note(220, 2)], 1.25, 2 ** (300 / 1200));
  assert.equal(out.length, Math.ceil(2 * RATE / 1.25));
  assert.ok(Math.abs(pitchAt(out, out.length / 2).frequency - 261.6) < 1);
});

/** A clip of beeps: `count` of them, `every` seconds apart from `first`, each 0.2 s of a 440 Hz note. */
function beeps(count: number, first: number, every: number): Float32Array {
  const clip = new Float32Array(Math.round(RATE * (first + count * every)));
  const tone = note(440, 0.2);
  for (let k = 0; k < count; k++) clip.set(tone, Math.round(RATE * (first + k * every)));
  return clip;
}

/** The middle of the sound in `out` between `from` and `to` seconds, by its energy: where a beep is heard, however its edges blur. */
function centre(out: Float32Array, from: number, to: number): number {
  let moment = 0;
  let energy = 0;
  for (let i = Math.round(from * RATE); i < Math.round(to * RATE); i++) {
    moment += out[i] * out[i] * i;
    energy += out[i] * out[i];
  }
  return moment / energy / RATE;
}

test("a beep plays at its own moment on the timeline, whatever the speed and the pitch step", () => {
  // Off by up to the search's reach, half a hop (10.7 ms), as each grain moves to join the one before.
  const reach = 0.0107;
  const clip = beeps(6, 0.25, 0.5);
  for (const [speed, cents] of [[1, 1200], [1, -1200], [0.8333, 1200], [1.25, -700], [0.8333, 0], [1, 300]]) {
    const out = play([clip], speed, 2 ** (cents / 1200));
    const off = Array.from({ length: 6 }, (_, k) => {
      const due = (0.35 + k * 0.5) / speed;
      return centre(out, due - 0.25 / speed, due + 0.25 / speed) - due;
    });
    const worst = Math.max(...off.map(Math.abs));
    assert.ok(worst < reach, `at ${speed}x, ${cents} cents, a beep ${(worst * 1000).toFixed(1)} ms off its moment: ${off.map(t => (t * 1000).toFixed(1))}`);
  }
});

test("it starts at its full level on its first frame, rather than fading in", () => {
  const clip = new Float32Array(RATE).fill(0.5);
  const out = play([clip], 0.7, 1.1);
  assert.ok(Math.abs(out[0] - 0.5) < 1e-6, `${out[0]}`);
});

test("it plays from `offset`, for `duration` clip frames, ending on the exact frame", () => {
  const clip = Float32Array.from({ length: RATE }, (_, i) => i / RATE);
  const from = play([clip], 1, 1, { offset: 12000 });
  assert.equal(from.length, RATE - 12000);
  assert.ok(Math.abs(from[0] - 12000 / RATE) < 1e-6);
  assert.equal(play([clip], 1, 1, { duration: 4800 }).length, 4800);
  assert.equal(play([clip], 0.5, 1, { duration: 4800 }).length, 9600, "half speed takes twice as long to play the same clip frames");
});

test("looping goes round its loop for as long as it plays, and `duration` still ends it", () => {
  const clip = note(220, 1);
  const out = play([clip], 1, 1, { loop: true }, RATE * 3);
  assert.equal(out.length, RATE * 3, "past the clip's end");
  assert.ok(Math.abs(pitchAt(out, RATE * 2).frequency - 220) < 0.5);
  assert.equal(play([clip], 1, 1, { loop: true, duration: RATE * 2.5 }).length, RATE * 2.5);
  const section = play([Float32Array.from({ length: RATE }, (_, i) => i)], 1, 1, { loop: true, loopStart: 100, loopEnd: 200, offset: 150 }, 300);
  const [at0, at49, at50, at149] = [section[0], section[49], section[50], section[149]].map(v => Math.round(v * 1000) / 1000);
  assert.deepEqual([at0, at49, at50, at149], [150, 199, 100, 199], "a section, from its start again after its end");
});

test("at speed 0 it holds its place and plays on", () => {
  const out = play([note(220, 0.5)], 0, 1, {}, RATE);
  assert.equal(out.length, RATE);
  assert.ok(Math.abs(pitchAt(out, RATE / 2).frequency - 220) < 1, "the same moment, held");
});

test("stereo plays each channel, and a mono clip into two channels plays on both", () => {
  const left = note(220, 1);
  const right = note(330, 1);
  const stretcher = new Stretcher([left, right], RATE, PLAIN);
  const out = [new Float32Array(RATE), new Float32Array(RATE)];
  stretcher.render(out, 0, RATE, 1, 1);
  assert.ok(Math.abs(out[0][1000] - left[1000]) < 1e-6 && Math.abs(out[1][1000] - right[1000]) < 1e-6);
  const mono = new Stretcher([left], RATE, PLAIN);
  const both = [new Float32Array(256), new Float32Array(256)];
  mono.render(both, 0, 256, 1, 1);
  assert.deepEqual(both[0], both[1]);
});

/** `input` through a shifter of `channels` at `step`, a block of 128 at a time as the audio thread gives it, and as long again as its delay after, so the end comes out. */
function shift(input: Float32Array[], step: number, channels = input.length): Float32Array[] {
  const shifter = new Shifter(channels, RATE);
  const length = (input[0]?.length ?? RATE) + shifter.delay;
  const out = Array.from({ length: channels }, () => new Float32Array(length));
  for (let at = 0; at < length; at += 128) {
    const frames = Math.min(128, length - at);
    const block = input.map(channel => {
      const part = new Float32Array(frames);
      part.set(channel.subarray(at, at + frames));
      return part;
    });
    const into = out.map(() => new Float32Array(frames));
    shifter.process(block, into, frames, step);
    into.forEach((part, c) => out[c].set(part, at));
  }
  return out;
}

test("a shifter at its own pitch plays its input as it came, sample for sample, a fixed delay late", () => {
  const input = note(220, 1);
  const [out] = shift([input], 1);
  const delay = shiftDelay(RATE);
  assert.ok(delay > 0 && delay / RATE < 0.04, `about 37 ms: ${(delay / RATE * 1000).toFixed(1)} ms`);
  let worst = 0;
  for (let i = 0; i < input.length; i++) worst = Math.max(worst, Math.abs(out[i + delay] - input[i]));
  assert.ok(worst < 1e-6, `${worst}`);
  assert.ok(out.subarray(0, delay).every(v => v === 0), "silence before the input reaches it");
});

test("a shifter moves its input's pitch, up an octave at most", () => {
  const input = note(220, 1.5);
  for (const [step, hz] of [[2 ** (700 / 1200), 329.6], [0.5, 110], [2, 440], [0.25, 55], [4, 440]]) {
    const [out] = shift([input], step);
    const heard = pitchAt(out, RATE / 2).frequency;
    assert.ok(Math.abs(heard - hz) < hz * 0.004, `${step}: ${heard} Hz, not ${hz}`);
  }
});

test("a shifted beep plays at its own moment, the shifter's delay late, whether moved up or down", () => {
  const reach = 0.0107;
  const delay = shiftDelay(RATE) / RATE;
  const input = beeps(6, 0.25, 0.5);
  for (const cents of [1200, 700, -1200, -2400]) {
    const [out] = shift([input], 2 ** (cents / 1200));
    const off = Array.from({ length: 6 }, (_, k) => {
      const due = 0.35 + k * 0.5 + delay;
      return centre(out, due - 0.25, due + 0.25) - due;
    });
    const worst = Math.max(...off.map(Math.abs));
    assert.ok(worst < reach, `at ${cents} cents, a beep ${(worst * 1000).toFixed(1)} ms off its moment: ${off.map(t => (t * 1000).toFixed(1))}`);
  }
});

test("a shifter keeps its channels apart, and a mono input feeds each", () => {
  const [left, right] = shift([note(220, 0.5), note(330, 0.5)], 1);
  const delay = shiftDelay(RATE);
  assert.ok(Math.abs(pitchAt(left, delay + 8000).frequency - 220) < 0.5 && Math.abs(pitchAt(right, delay + 8000).frequency - 330) < 0.5);
  const [a, b] = shift([note(220, 0.5)], 2, 2);
  assert.deepEqual(a, b);
  const [silent] = shift([], 2, 1);
  assert.ok(silent.every(v => v === 0), "no input is silence");
});
