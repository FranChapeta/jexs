// A clip's loudness as broadcast and streaming measure it: ITU-R BS.1770-4 and
// EBU R128 (integrated, momentary and short-term loudness, in LUFS), EBU Tech
// 3342's loudness range, and the true peak, between samples as well as on them.

export interface Loudness {
  /** The whole clip's loudness, gated so silence and quiet passages don't pull it down, in LUFS. */
  integrated: number;
  /** The loudest 400 ms, in LUFS. */
  momentaryMax: number;
  /** The loudest 3 s, in LUFS. */
  shortTermMax: number;
  /** How much the loudness varies over the clip (EBU Tech 3342), in LU. */
  range: number;
  /** The highest the signal reaches between samples as well as on them, in dBTP. */
  truePeak: number;
}

/** Loudness is K-weighted mean square, offset so a 1 kHz sine at full scale on one channel reads -3.01 LUFS. */
const OFFSET = -0.691;
const ABSOLUTE_GATE = -70;
/** Below the gated mean, for the integrated loudness and for the range. */
const RELATIVE_GATE = -10;
const RANGE_GATE = -20;

/**
 * Each channel's weight by its place, in the order a 5.1 clip has them (left,
 * right, centre, LFE, left surround, right surround): the surrounds count 1.41,
 * and the LFE not at all. Any other layout counts every channel 1.
 */
function weights(channels: number): number[] {
  return channels === 6 ? [1, 1, 1, 0, 1.41, 1.41] : Array<number>(channels).fill(1);
}

/** The loudness of `channels`, each a channel's samples, at `sampleRate`. */
export function measureLoudness(channels: readonly Float32Array[], sampleRate: number): Loudness {
  // Energy in 100 ms segments: a 400 ms block is four of them, a 3 s window thirty.
  const length = channels[0]?.length ?? 0;
  const segments = Math.floor(length / (sampleRate / 10));
  const bounds = Array.from({ length: segments + 1 }, (_, s) => Math.round(s * sampleRate / 10));
  const energy = new Float64Array(segments);
  const weight = weights(channels.length);
  channels.forEach((samples, c) => {
    if (weight[c] > 0) addKWeighted(samples, sampleRate, bounds, energy, weight[c]);
  });

  const windows = (size: number): number[] => {
    const out: number[] = [];
    for (let s = 0; s + size <= segments; s++) {
      let sum = 0;
      for (let t = s; t < s + size; t++) sum += energy[t];
      out.push(sum / (bounds[s + size] - bounds[s]));
    }
    return out;
  };
  const momentary = windows(4);
  const shortTerm = windows(30);

  return {
    integrated: gatedMean(momentary),
    momentaryMax: loudest(momentary),
    shortTermMax: loudest(shortTerm),
    range: loudnessRange(shortTerm),
    truePeak: 20 * Math.log10(truePeak(channels)),
  };
}

/** A mean square as loudness, in LUFS. */
function lufs(meanSquare: number): number {
  return OFFSET + 10 * Math.log10(meanSquare);
}

/** The blocks above the absolute gate, then above their own mean less `relative` LU. */
function gate(blocks: number[], relative: number): number[] {
  const loud = blocks.filter(e => lufs(e) > ABSOLUTE_GATE);
  if (loud.length === 0) return [];
  const threshold = lufs(mean(loud)) + relative;
  return loud.filter(e => lufs(e) > threshold);
}

/** The loudest of `windows`, in LUFS: -Infinity for none, as for a clip shorter than one. */
function loudest(windows: number[]): number {
  let most = 0;
  for (const e of windows) most = Math.max(most, e);
  return lufs(most);
}

function mean(values: number[]): number {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

/** The mean of the 400 ms blocks the gates keep, in LUFS: -Infinity when none is loud enough. */
function gatedMean(blocks: number[]): number {
  const kept = gate(blocks, RELATIVE_GATE);
  return kept.length === 0 ? -Infinity : lufs(mean(kept));
}

/** The spread between the 10th and 95th percentiles of the gated short-term loudness, in LU. */
function loudnessRange(shortTerm: number[]): number {
  const kept = gate(shortTerm, RANGE_GATE).map(lufs).sort((a, b) => a - b);
  if (kept.length === 0) return 0;
  const at = (share: number) => kept[Math.round(share * (kept.length - 1))];
  return at(0.95) - at(0.1);
}

/**
 * Adds each 100 ms segment's K-weighted energy of `samples` to `energy`, times
 * `weight`. K-weighting is a high shelf (the head's effect: about +4 dB above
 * 1.5 kHz) then a high pass (so the lowest bass counts little), each a biquad
 * whose coefficients are worked out for `sampleRate`, as libebur128 does, so
 * every rate measures alike.
 */
function addKWeighted(samples: Float32Array, sampleRate: number, bounds: number[], energy: Float64Array, weight: number): void {
  // The shelf.
  let k = Math.tan(Math.PI * 1681.974450955533 / sampleRate);
  let q = 0.7071752369554196;
  const vh = 10 ** (3.999843853973347 / 20);
  const vb = vh ** 0.4996667741545416;
  let a0 = 1 + k / q + k * k;
  const b0 = (vh + vb * k / q + k * k) / a0, b1 = 2 * (k * k - vh) / a0, b2 = (vh - vb * k / q + k * k) / a0;
  const a1 = 2 * (k * k - 1) / a0, a2 = (1 - k / q + k * k) / a0;
  // The high pass, whose numerator is 1, -2, 1.
  k = Math.tan(Math.PI * 38.13547087602444 / sampleRate);
  q = 0.5003270373238773;
  a0 = 1 + k / q + k * k;
  const c1 = 2 * (k * k - 1) / a0, c2 = (1 - k / q + k * k) / a0;

  // x: the samples, y: the shelf's output and the high pass's input, z: the high pass's output.
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0, z1 = 0, z2 = 0;
  for (let s = 0; s < energy.length; s++) {
    let sum = 0;
    for (let i = bounds[s]; i < bounds[s + 1]; i++) {
      const x = samples[i];
      const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      const z = y - 2 * y1 + y2 - c1 * z1 - c2 * z2;
      x2 = x1; x1 = x;
      y2 = y1; y1 = y;
      z2 = z1; z1 = z;
      sum += z * z;
    }
    energy[s] += weight * sum;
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

/** Samples a block, whose largest decides whether points in it are worth interpolating. */
const BLOCK = 256;

/**
 * The largest magnitude `channels` reach, on samples or between them. Exact,
 * and quick on a long clip, as most points can be shown not to beat the peak
 * found so far without working them out: a block whose largest sample, times
 * the most interpolation can add, can't is passed over, and in the rest a point
 * is worked out in full only when its four nearest samples, plus the most the
 * others could add, could.
 */
function truePeak(channels: readonly Float32Array[]): number {
  let peak = 0;
  for (const x of channels) {
    for (let i = 0; i < x.length; i++) {
      const v = x[i] < 0 ? -x[i] : x[i];
      if (v > peak) peak = v;
    }
  }
  for (const x of channels) {
    for (let start = 0; start < x.length; start += BLOCK) {
      const end = Math.min(x.length, start + BLOCK);
      let local = 0;
      for (let i = Math.max(0, start - REACH); i < Math.min(x.length, end + REACH); i++) {
        const v = x[i] < 0 ? -x[i] : x[i];
        if (v > local) local = v;
      }
      if (local * GAIN > peak) peak = blockPeak(x, start, end, local, peak);
    }
  }
  return peak;
}

/**
 * The larger of `peak` and the points between `x`'s samples from `start` to
 * `end`, whose largest sample, with those around them, is `local`.
 */
function blockPeak(x: Float32Array, start: number, end: number, local: number, peak: number): number {
  for (let phase = 1; phase < OVERSAMPLE; phase++) {
    const w = PHASES[phase];
    const far = FAR[phase] * local;
    const n0 = w[NEAR], n1 = w[NEAR + 1], n2 = w[NEAR + 2], n3 = w[NEAR + 3];
    for (let i = start; i < end; i++) {
      const first = i - REACH + 1;
      if (first < 0 || first + 2 * REACH > x.length) {
        // Near the clip's ends, where some of the samples read aren't there.
        let sum = 0;
        for (let j = 0; j < 2 * REACH; j++) {
          const at = first + j;
          if (at >= 0 && at < x.length) sum += w[j] * x[at];
        }
        if (sum < 0) sum = -sum;
        if (sum > peak) peak = sum;
        continue;
      }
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
  return peak;
}
