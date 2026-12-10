// ITU-R BS.1770's measures of one channel, fed its samples in order and
// carrying its state from one call to the next: the K-weighted energy and the
// true peak. A clip's loudness feeds them a whole channel on the page; the live
// tap's processor, a block at a time on the audio thread.

/** Loudness is K-weighted mean square, offset so a 1 kHz sine at full scale on one channel reads -3.01 LUFS. */
const OFFSET = -0.691;

/** A mean square as loudness, in LUFS. */
export function lufs(meanSquare: number): number {
  return OFFSET + 10 * Math.log10(meanSquare);
}

/**
 * Each channel's weight by its place, in the order a 5.1 clip has them (left,
 * right, centre, LFE, left surround, right surround): the surrounds count 1.41,
 * and the LFE not at all. Any other layout counts every channel 1.
 */
export function channelWeights(channels: number): number[] {
  return channels === 6 ? [1, 1, 1, 0, 1.41, 1.41] : Array<number>(channels).fill(1);
}

/**
 * K-weighting: a high shelf (the head's effect: about +4 dB above 1.5 kHz)
 * then a high pass (so the lowest bass counts little), each a biquad whose
 * coefficients are worked out for the sample rate, as libebur128 does, so every
 * rate measures alike.
 */
export class KWeighting {
  readonly #b0: number; readonly #b1: number; readonly #b2: number;
  readonly #a1: number; readonly #a2: number;
  readonly #c1: number; readonly #c2: number;
  // x: the samples, y: the shelf's output and the high pass's input, z: the high pass's output.
  #x1 = 0; #x2 = 0; #y1 = 0; #y2 = 0; #z1 = 0; #z2 = 0;

  constructor(sampleRate: number) {
    let k = Math.tan(Math.PI * 1681.974450955533 / sampleRate);
    let q = 0.7071752369554196;
    const vh = 10 ** (3.999843853973347 / 20);
    const vb = vh ** 0.4996667741545416;
    let a0 = 1 + k / q + k * k;
    this.#b0 = (vh + vb * k / q + k * k) / a0;
    this.#b1 = 2 * (k * k - vh) / a0;
    this.#b2 = (vh - vb * k / q + k * k) / a0;
    this.#a1 = 2 * (k * k - 1) / a0;
    this.#a2 = (1 - k / q + k * k) / a0;
    // The high pass, whose numerator is 1, -2, 1.
    k = Math.tan(Math.PI * 38.13547087602444 / sampleRate);
    q = 0.5003270373238773;
    a0 = 1 + k / q + k * k;
    this.#c1 = 2 * (k * k - 1) / a0;
    this.#c2 = (1 - k / q + k * k) / a0;
  }

  /** The sum of the squares of `samples` from `from` to `to`, K-weighted. */
  energy(samples: Float32Array, from: number, to: number): number {
    const b0 = this.#b0, b1 = this.#b1, b2 = this.#b2, a1 = this.#a1, a2 = this.#a2, c1 = this.#c1, c2 = this.#c2;
    let x1 = this.#x1, x2 = this.#x2, y1 = this.#y1, y2 = this.#y2, z1 = this.#z1, z2 = this.#z2;
    let sum = 0;
    for (let i = from; i < to; i++) {
      const x = samples[i];
      const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      const z = y - 2 * y1 + y2 - c1 * z1 - c2 * z2;
      x2 = x1; x1 = x;
      y2 = y1; y1 = y;
      z2 = z1; z1 = z;
      sum += z * z;
    }
    this.#x1 = x1; this.#x2 = x2; this.#y1 = y1; this.#y2 = y2; this.#z1 = z1; this.#z2 = z2;
    return sum;
  }
}

/** Interpolated points between two samples: 4 times oversampled, as BS.1770 asks at 44.1 and 48 kHz. */
const OVERSAMPLE = 4;
/** Samples either side each interpolated point reads. */
const REACH = 6;

/**
 * The interpolation filter: for each point between samples (`phase` of
 * `OVERSAMPLE`), the weight of each of the `2 * REACH` samples around it, a
 * Hann-windowed sinc. The first phase is the sample itself.
 */
const PHASES = Array.from({ length: OVERSAMPLE }, (_, phase) => Float64Array.from({ length: 2 * REACH }, (_, j) => {
  const d = phase / OVERSAMPLE + REACH - 1 - j;
  const sinc = d === 0 ? 1 : Math.sin(Math.PI * d) / (Math.PI * d);
  return sinc * (0.5 + 0.5 * Math.cos(Math.PI * d / REACH));
}));

/** The four samples nearest a point, which carry most of its weight: `PHASES` from `NEAR` to `NEAR + 3`. */
const NEAR = REACH - 2;

/** Each phase's weight on the samples beyond the nearest four, at most a quarter of the whole. */
const FAR = PHASES.map(w => w.reduce((sum, v, j) => j >= NEAR && j < NEAR + 4 ? sum : sum + Math.abs(v), 0));

/** The most any point can be, against the largest sample it reads. */
const GAIN = Math.max(...PHASES.map(w => w.reduce((sum, v) => sum + Math.abs(v), 0)));

/** Samples carried from one block to the next, for the points near its start. */
const CARRIED = 2 * REACH - 1;

/** Samples a block, whose largest decides whether points in it are worth interpolating. */
const BLOCK = 256;

/**
 * The largest magnitude a channel reaches, on its samples or between them,
 * which start from silence. A point is worked out once the `REACH` samples
 * after it have come, so the last few wait for more, or for `end`. Exact, and
 * quick, as most points can be shown not to beat the peak found so far without
 * working them out: a block whose largest sample, times the most interpolation
 * can add, can't is passed over, and in the rest a point is worked out in full
 * only when its four nearest samples, plus the most the others could add, could.
 */
export class TruePeak {
  /** The largest so far; set to 0 to measure afresh from here. */
  peak = 0;
  /** The samples carried, then a block. */
  readonly #buffer = new Float32Array(CARRIED + BLOCK);
  #filled = CARRIED;

  /** Measure `samples`, the next of the channel. */
  push(samples: Float32Array): void {
    const x = this.#buffer;
    for (let start = 0; start < samples.length; start += BLOCK) {
      const end = Math.min(samples.length, start + BLOCK);
      x.copyWithin(0, this.#filled - CARRIED, this.#filled);
      // Copied by hand: a subarray to `set` from would allocate, a block at a time on the audio thread.
      for (let i = start; i < end; i++) x[CARRIED + i - start] = samples[i];
      const n = CARRIED + end - start;
      this.#filled = n;
      let local = 0;
      for (let i = 0; i < n; i++) {
        const v = x[i] < 0 ? -x[i] : x[i];
        if (v > local) local = v;
        if (i >= CARRIED && v > this.peak) this.peak = v;
      }
      if (local * GAIN > this.peak) this.#between(n, local);
    }
  }

  /** Measure the points the last samples wait on, as if silence followed. */
  end(): void {
    this.push(new Float32Array(REACH));
  }

  /** The points between the buffer's first `n` samples whose samples around them have all come; `local` is the largest of those. */
  #between(n: number, local: number): void {
    const x = this.#buffer;
    let peak = this.peak;
    for (let phase = 1; phase < OVERSAMPLE; phase++) {
      const w = PHASES[phase];
      const far = FAR[phase] * local;
      const n0 = w[NEAR], n1 = w[NEAR + 1], n2 = w[NEAR + 2], n3 = w[NEAR + 3];
      // The point after sample i reads from i - REACH + 1 to i + REACH.
      for (let first = 0; first + 2 * REACH <= n; first++) {
        const at = first + NEAR;
        let near = n0 * x[at] + n1 * x[at + 1] + n2 * x[at + 2] + n3 * x[at + 3];
        if (near < 0) near = -near;
        if (near + far <= peak) continue;
        let sum = 0;
        for (let j = 0; j < 2 * REACH; j++) sum += w[j] * x[first + j];
        if (sum < 0) sum = -sum;
        if (sum > peak) peak = sum;
      }
    }
    this.peak = peak;
  }
}
