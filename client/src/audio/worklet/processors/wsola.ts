// Time-stretching and pitch-shifting by WSOLA: overlapping grains, each read at
// the pitch's step, laid at a steady hop, each nudged to where it best continues
// the one before. A clip's (`Stretcher`, for `preservesPitch`) reads anywhere in
// the clip; live input's (`Shifter`, for the `pitchShift` kind) reads what has
// arrived, a fixed delay behind. It runs on the audio thread, so it imports nothing.

/** A clip's grain: long enough for a bass note's period, short enough for transients. */
const GRAIN_SECONDS = 0.043;

/** Live input's grain, half a clip's, as how late a shifter plays grows with it. */
const SHIFT_GRAIN_SECONDS = 0.021;

/** The furthest a shifter moves its input up, as a step: an octave. */
export const SHIFT_MOST_STEP = 2;

/** The furthest a shifter moves its input down, as a step: two octaves. */
export const SHIFT_LEAST_STEP = 0.25;

/** How far a grain may move to fit the one before, as a share of the hop. */
const TOLERANCE = 0.5;

/** The coarse search's step. */
const COARSE = 4;

/**
 * The times a stretch source is told through params (in seconds, -1 for none),
 * as params rather than messages, which a render outruns. Each is a pair, its
 * whole seconds (`start`) and the rest (`startFine`), as one 32-bit float is
 * samples off an hour into a session.
 */
export const STRETCH_TIMES = ["start", "offset", "duration", "stop", "loopStart", "loopEnd"] as const;

/** A time as its whole seconds and the rest, for a pair of params. */
export function splitTime(seconds: number): [number, number] {
  const whole = Math.floor(seconds);
  return [whole, seconds - whole];
}

/** A grain's length in frames at `sampleRate`: a power of two near `seconds`. */
function grainFrames(seconds: number, sampleRate: number): number {
  return 2 ** Math.round(Math.log2(seconds * sampleRate));
}

/**
 * How many frames late a shifter at `sampleRate` plays its input: a grain read
 * at the most step reaches `hop * (1 + step)` frames past where it is due by its
 * end, and its fit may move it on by the search's reach, so it starts that far
 * behind (and a frame more, which reading between two frames takes).
 */
export function shiftDelay(sampleRate: number): number {
  const hop = grainFrames(SHIFT_GRAIN_SECONDS, sampleRate) / 2;
  return Math.ceil(hop * (1 + SHIFT_MOST_STEP)) + Math.floor(hop * TOLERANCE) + 2;
}

/**
 * Grains laid at a steady hop, half a grain, each read at a pitch step and fitted
 * to the one before: what a stretcher and a shifter share. The sound read is
 * `sources` (and `mono`, their sum, for the search), at frames `read` reaches.
 */
abstract class Grains {
  protected readonly grain: number;
  protected readonly hop: number;
  readonly #window: Float32Array;
  /** The grains laid so far; its first `hop` frames are done. */
  readonly #acc: Float32Array[];
  protected readonly ready: Float32Array[];
  protected readyAt: number;
  /** Where the last grain was read from. */
  protected last: number | undefined;
  /** The frame the timeline is at where the next grain starts. */
  protected nominal = 0;

  constructor(
    protected readonly sources: Float32Array[],
    protected readonly mono: Float32Array,
    grain: number,
  ) {
    this.grain = grain;
    this.hop = grain / 2;
    // sin² sums to exactly 1 at half overlap, so unstretched grains rebuild the sound.
    this.#window = Float32Array.from({ length: grain }, (_, k) => Math.sin(Math.PI * (k + 0.5) / grain) ** 2);
    this.#acc = sources.map(() => new Float32Array(grain));
    this.ready = sources.map(() => new Float32Array(this.hop));
    this.readyAt = this.hop;
  }

  /** `channel` at the fractional frame `at`. */
  protected abstract read(channel: Float32Array, at: number): number;

  /** A grain laid before the output starts, so its first frame is at full level rather than fading in. */
  protected begin(step: number): void {
    this.last = this.nominal - this.hop * step;
    this.lay(this.last, step);
    this.shift();
  }

  /** The next grain laid, the timeline moving on by a hop at `speed`, and its first hop made ready. */
  protected next(speed: number, step: number): void {
    // A grain reaches its middle, where it is loudest, `hop * step` frames
    // into its read while the timeline moves `hop * speed`, so it is read from that
    // much earlier (or later) and its middle plays what is due there: a pitch step
    // up doesn't play the sound ahead of its time, nor one down behind it.
    const due = this.nominal + this.hop * (speed - step);
    const at = this.fit(due, this.last! + this.hop * step, step);
    this.lay(at, step);
    for (let c = 0; c < this.#acc.length; c++) this.ready[c].set(this.#acc[c].subarray(0, this.hop));
    this.readyAt = 0;
    this.shift();
    this.last = at;
    this.nominal += this.hop * speed;
  }

  protected shift(): void {
    for (const acc of this.#acc) {
      acc.copyWithin(0, this.hop);
      acc.fill(0, this.hop);
    }
  }

  protected lay(at: number, step: number): void {
    for (let c = 0; c < this.#acc.length; c++) {
      const acc = this.#acc[c];
      const source = this.sources[c];
      for (let k = 0; k < this.grain; k++) acc[k] += this.#window[k] * this.read(source, at + k * step);
    }
  }

  /** Where near `nominal` a grain best continues the one before (read on from `follow`), searched coarse then fine. */
  protected fit(nominal: number, follow: number, step: number): number {
    if (Math.abs(nominal - follow) < 1e-9) return nominal;
    const reach = Math.floor(this.hop * TOLERANCE);
    const target = new Float32Array(this.hop);
    let energy = 0;
    for (let k = 0; k < this.hop; k++) {
      target[k] = this.read(this.mono, follow + k * step);
      energy += target[k] * target[k];
    }
    if (energy === 0) return nominal;
    const likeness = (at: number, every: number): number => {
      let dot = 0;
      let power = 0;
      for (let k = 0; k < this.hop; k += every) {
        const v = this.read(this.mono, at + k * step);
        dot += v * target[k];
        power += v * v;
      }
      return power === 0 ? -Infinity : dot / Math.sqrt(power);
    };
    let best = nominal;
    let bestLike = -Infinity;
    for (let d = -reach; d <= reach; d += COARSE) {
      const like = likeness(nominal + d, COARSE);
      if (like > bestLike) { bestLike = like; best = nominal + d; }
    }
    const around = best;
    bestLike = -Infinity;
    for (let d = -COARSE + 1; d < COARSE; d++) {
      const like = likeness(around + d, 1);
      if (like > bestLike) { bestLike = like; best = around + d; }
    }
    return best;
  }
}

export interface StretchOptions {
  /** Where in the clip to start, in its frames. */
  offset: number;
  /** Clip frames to play, loops included, or Infinity for to its end (or for good, looping). */
  duration: number;
  loop: boolean;
  /** Clip frames the loop starts and ends at; an end of 0 (or past the clip) is the clip's end. */
  loopStart: number;
  loopEnd: number;
}

/** The sum of `clip`'s channels. */
function sumChannels(clip: Float32Array[]): Float32Array {
  const mono = new Float32Array(clip[0]?.length ?? 0);
  for (const channel of clip) for (let i = 0; i < channel.length; i++) mono[i] += channel[i];
  return mono;
}

/** One play of a clip, rendered at a speed and a pitch step (clip frames a frame out) that may change between calls. */
export class Stretcher extends Grains {
  /** Clip frames played, for the end and `duration`. */
  #played = 0;
  #options: StretchOptions;
  #ended = false;
  /** Where reading wraps back to `#loopFrom`: Infinity while not looping. */
  #wrapAt = Infinity;
  #loopFrom = 0;

  constructor(clip: Float32Array[], sampleRate: number, options: StretchOptions) {
    super(clip, sumChannels(clip), grainFrames(GRAIN_SECONDS, sampleRate));
    this.#options = options;
    this.#placeLoop();
  }

  get ended(): boolean { return this.#ended; }

  setLoop(loop: boolean, loopStart: number, loopEnd: number): void {
    this.#options = { ...this.#options, loop, loopStart, loopEnd };
    this.#placeLoop();
  }

  /** Writes up to `frames` frames into `out` from `from`, giving how many: fewer once it has ended. */
  render(out: Float32Array[], from: number, frames: number, speed: number, step: number): number {
    if (this.last === undefined) {
      this.nominal = this.#options.offset;
      this.begin(step);
    }
    let written = 0;
    while (written < frames && !this.#ended) {
      if (this.readyAt === this.hop) this.next(speed, step);
      const left = this.#left(speed);
      const take = Math.min(frames - written, this.hop - this.readyAt, left);
      for (let c = 0; c < out.length; c++) {
        const ready = this.ready[Math.min(c, this.ready.length - 1)];
        out[c].set(ready.subarray(this.readyAt, this.readyAt + take), from + written);
      }
      this.readyAt += take;
      written += take;
      this.#played += take * speed;
      if (take === left) this.#ended = true;
    }
    return written;
  }

  /** Output frames until the clip's end or `duration`, Infinity for neither. */
  #left(speed: number): number {
    if (speed <= 0) return Infinity;
    const { offset, duration, loop } = this.#options;
    const until = Math.min(duration, loop ? Infinity : this.sources[0].length - offset);
    return until === Infinity ? Infinity : Math.max(0, Math.ceil((until - this.#played) / speed));
  }

  /** The clip at a fractional frame: interpolated, wrapped round the loop, 0 off its ends. */
  protected read(channel: Float32Array, at: number): number {
    if (at >= this.#wrapAt) at = this.#loopFrom + ((at - this.#loopFrom) % (this.#wrapAt - this.#loopFrom));
    const i = Math.floor(at);
    if (i < 0 || i >= channel.length - 1) return i >= 0 && i < channel.length ? channel[i] : 0;
    return channel[i] + (channel[i + 1] - channel[i]) * (at - i);
  }

  #placeLoop(): void {
    const { loop, loopStart, loopEnd } = this.#options;
    const length = this.sources[0]?.length ?? 0;
    const end = loopEnd > 0 && loopEnd <= length ? loopEnd : length;
    const looping = loop && end > loopStart;
    this.#wrapAt = looping ? end : Infinity;
    this.#loopFrom = looping ? loopStart : 0;
  }
}

/**
 * Live input moved in pitch at its own speed: what it is given is kept in a
 * ring, by its frame since the first, and each frame out plays what came in
 * `shiftDelay` frames before, read at the pitch step. A step is held to
 * `SHIFT_LEAST_STEP` and `SHIFT_MOST_STEP`, as reading further up would reach
 * input that hasn't come yet.
 */
export class Shifter extends Grains {
  readonly delay: number;
  /** Frames given so far. */
  #given = 0;
  readonly #mask: number;

  constructor(channels: number, sampleRate: number) {
    const grain = grainFrames(SHIFT_GRAIN_SECONDS, sampleRate);
    const delay = shiftDelay(sampleRate);
    // Room for the oldest frame a grain may read, a delay and a grain back, and more.
    const size = 2 ** Math.ceil(Math.log2(2 * (delay + grain * SHIFT_MOST_STEP)));
    super(Array.from({ length: channels }, () => new Float32Array(size)), new Float32Array(size), grain);
    this.delay = delay;
    this.#mask = size - 1;
    this.nominal = -delay;
  }

  get channels(): number { return this.sources.length; }

  /**
   * Takes `frames` frames of `input` (a channel each; a mono input feeds every
   * channel, and none is silence) and writes as many into `out`, moved by `step`.
   */
  process(input: Float32Array[], out: Float32Array[], frames: number, step: number): void {
    step = Math.min(SHIFT_MOST_STEP, Math.max(SHIFT_LEAST_STEP, step));
    const start = this.#given & this.#mask;
    for (let i = 0; i < frames; i++) this.mono[(start + i) & this.#mask] = 0;
    for (let c = 0; c < this.sources.length; c++) {
      const from = input[Math.min(c, input.length - 1)];
      const ring = this.sources[c];
      for (let i = 0; i < frames; i++) {
        const v = from ? from[i] : 0;
        ring[(start + i) & this.#mask] = v;
        this.mono[(start + i) & this.#mask] += v;
      }
    }
    this.#given += frames;

    if (this.last === undefined) this.begin(step);
    let written = 0;
    while (written < frames) {
      if (this.readyAt === this.hop) this.next(1, step);
      const take = Math.min(frames - written, this.hop - this.readyAt);
      for (let c = 0; c < out.length; c++) {
        out[c].set(this.ready[Math.min(c, this.ready.length - 1)].subarray(this.readyAt, this.readyAt + take), written);
      }
      this.readyAt += take;
      written += take;
    }
  }

  /** The input at a fractional frame since the first, interpolated: 0 before the first and past what has come. */
  protected read(channel: Float32Array, at: number): number {
    const i = Math.floor(at);
    if (i < 0 || i >= this.#given) return 0;
    const a = channel[i & this.#mask];
    const b = i + 1 < this.#given ? channel[(i + 1) & this.#mask] : 0;
    return a + (b - a) * (at - i);
  }
}
