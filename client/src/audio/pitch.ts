// The pitch of a frame of samples, by the McLeod pitch method: the frame's
// normalized square difference with itself at each lag, whose first peak near
// the highest is the period. The autocorrelation it needs is taken through an
// FFT, so a frame of 4096 samples is read in about a millisecond.

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

/** Below this RMS (-60 dBFS) a frame is silence, with no pitch to read. */
const SILENCE = 0.001;

/** A peak this near the highest (as a share of it) is taken as the period, so
 *  the first of a note's repeats wins over a later, slightly higher one. */
const NEAR_HIGHEST = 0.9;

export interface Pitch {
  /** In Hz. */
  frequency: number;
  /** The nearest note, numbered as MIDI numbers it (and a MIDI event's `note`): 69 is A4, at 440 Hz. */
  note: number;
  /** That note's name and octave, with sharps: `"A4"`, `"C#3"`. */
  name: string;
  /** How far from that note, in cents: -50 to 50, flat below 0. */
  cents: number;
  /** How periodic the frame is, 0 to 1: near 1 for a clear note, lower as noise covers it. A
   *  chord is periodic too, at the period its notes share, and reads near 1 at that lower note. */
  clarity: number;
}

/**
 * The pitch of `samples` at `sampleRate`, or `undefined` for silence or a frame
 * with no period in it. A period must repeat at least twice in the frame, so a
 * frame of 4096 samples at 48 kHz reads down to about 23 Hz.
 */
export function detectPitch(samples: Float32Array, sampleRate: number): Pitch | undefined {
  const n = samples.length;
  let energy = 0;
  for (let i = 0; i < n; i++) energy += samples[i] * samples[i];
  if (Math.sqrt(energy / n) < SILENCE) return undefined;

  const nsdf = squareDifference(samples);
  // The peaks: the highest of each stretch above 0, from the first rise on, as
  // the stretch at lag 0 is the frame matching itself.
  const peaks: number[] = [];
  let lag = 1;
  while (lag < nsdf.length && nsdf[lag] > 0) lag++;
  for (let best = -1; lag < nsdf.length; lag++) {
    if (nsdf[lag] > 0) {
      if (best < 0 || nsdf[lag] > nsdf[best]) best = lag;
    } else if (best >= 0) {
      peaks.push(best);
      best = -1;
    }
  }
  if (peaks.length === 0) return undefined;
  const highest = Math.max(...peaks.map(p => nsdf[p]));
  const peak = peaks.find(p => nsdf[p] >= NEAR_HIGHEST * highest) ?? peaks[0];

  // Between samples: the top of the parabola through the peak and its neighbours.
  const [before, at, after] = [nsdf[peak - 1], nsdf[peak], nsdf[peak + 1] ?? nsdf[peak]];
  const bend = before - 2 * at + after;
  const shift = bend === 0 ? 0 : (before - after) / (2 * bend);
  const period = peak + shift;
  const clarity = Math.min(1, at - (before - after) * shift / 4);

  const frequency = sampleRate / period;
  const exact = 69 + 12 * Math.log2(frequency / 440);
  const note = Math.round(exact);
  return {
    frequency,
    note,
    name: `${NOTE_NAMES[((note % 12) + 12) % 12]}${Math.floor(note / 12) - 1}`,
    cents: (exact - note) * 100,
    clarity,
  };
}

/**
 * The normalized square difference of `x` with itself at each lag up to half
 * its length: 1 where the frame repeats exactly, about 0 where it doesn't
 * resemble itself, -1 where it repeats inverted. Twice the autocorrelation at a
 * lag, over the energy of the two stretches it compares.
 */
function squareDifference(x: Float32Array): Float64Array {
  const n = x.length;
  const lags = Math.floor(n / 2);
  const r = autocorrelation(x);
  const out = new Float64Array(lags);
  let m = 0;
  for (let i = 0; i < n; i++) m += 2 * x[i] * x[i];
  for (let lag = 0; lag < lags; lag++) {
    if (lag > 0) m -= x[lag - 1] * x[lag - 1] + x[n - lag] * x[n - lag];
    out[lag] = m > 0 ? (2 * r[lag]) / m : 0;
  }
  return out;
}

/** The FFT's working arrays of each size, kept between reads rather than made for each. */
const scratch = new Map<number, { re: Float64Array; im: Float64Array }>();

/**
 * `x`'s autocorrelation at each lag, through an FFT of it padded to twice its
 * length. The array is the FFT's own, which the next read overwrites.
 */
function autocorrelation(x: Float32Array): Float64Array {
  let size = 1;
  while (size < 2 * x.length) size *= 2;
  let buffers = scratch.get(size);
  if (!buffers) {
    buffers = { re: new Float64Array(size), im: new Float64Array(size) };
    scratch.set(size, buffers);
  }
  const { re, im } = buffers;
  re.fill(0);
  im.fill(0);
  re.set(x);
  fft(re, im, false);
  for (let i = 0; i < size; i++) {
    re[i] = (re[i] * re[i] + im[i] * im[i]) / size;
    im[i] = 0;
  }
  fft(re, im, true);
  return re;
}

/** The cosines and sines of each FFT size's angles, made once a size. */
const twiddles = new Map<number, { cos: Float64Array; sin: Float64Array }>();

/** An in-place radix-2 FFT of `re` and `im`, whose length is a power of two; `inverse` for the inverse, unscaled. */
function fft(re: Float64Array, im: Float64Array, inverse: boolean): void {
  const n = re.length;
  let table = twiddles.get(n);
  if (!table) {
    table = { cos: new Float64Array(n / 2), sin: new Float64Array(n / 2) };
    for (let k = 0; k < n / 2; k++) {
      table.cos[k] = Math.cos(2 * Math.PI * k / n);
      table.sin[k] = Math.sin(2 * Math.PI * k / n);
    }
    twiddles.set(n, table);
  }
  const { cos, sin } = table;
  const sign = inverse ? 1 : -1;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len *= 2) {
    const half = len / 2, step = n / len;
    for (let start = 0; start < n; start += len) {
      for (let k = 0; k < half; k++) {
        const a = start + k, b = a + half;
        const wRe = cos[k * step], wIm = sign * sin[k * step];
        const tRe = re[b] * wRe - im[b] * wIm;
        const tIm = re[b] * wIm + im[b] * wRe;
        re[b] = re[a] - tRe;
        im[b] = im[a] - tIm;
        re[a] += tRe;
        im[a] += tIm;
      }
    }
  }
}
