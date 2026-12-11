// Time-stretching and pitch-shifting a clip apart, by WSOLA: overlapping grains,
// each read at the pitch's step, laid at a steady hop, each nudged to where it
// best continues the one before. It runs on the audio thread, so it imports nothing.

/** About a grain's length: long enough for a bass note's period, short enough for transients. */
const GRAIN_SECONDS = 0.043;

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

/** One play of a clip, rendered at a speed and a pitch step (clip frames a frame out) that may change between calls. */
export class Stretcher {
  readonly #clip: Float32Array[];
  readonly #grain: number;
  readonly #hop: number;
  readonly #window: Float32Array;
  /** The grains laid so far; its first `hop` frames are done. */
  readonly #acc: Float32Array[];
  readonly #ready: Float32Array[];
  #readyAt: number;
  /** Where the last grain was read from. */
  #last: number | undefined;
  /** The clip frame the timeline is at where the next grain starts, moving at the speed whatever each fit did. */
  #nominal = 0;
  /** Clip frames played, for the end and `duration`. */
  #played = 0;
  #options: StretchOptions;
  /** The clip summed to mono, for the search. */
  readonly #mono: Float32Array;
  #ended = false;

  constructor(clip: Float32Array[], sampleRate: number, options: StretchOptions) {
    this.#clip = clip;
    this.#options = options;
    this.#grain = 2 ** Math.round(Math.log2(GRAIN_SECONDS * sampleRate));
    this.#hop = this.#grain / 2;
    // sin² sums to exactly 1 at half overlap, so unstretched grains rebuild the clip.
    this.#window = Float32Array.from({ length: this.#grain }, (_, k) => Math.sin(Math.PI * (k + 0.5) / this.#grain) ** 2);
    this.#acc = clip.map(() => new Float32Array(this.#grain));
    this.#ready = clip.map(() => new Float32Array(this.#hop));
    this.#readyAt = this.#hop;
    this.#mono = new Float32Array(clip[0]?.length ?? 0);
    for (const channel of clip) for (let i = 0; i < channel.length; i++) this.#mono[i] += channel[i];
    this.#placeLoop();
  }

  get ended(): boolean { return this.#ended; }

  setLoop(loop: boolean, loopStart: number, loopEnd: number): void {
    this.#options = { ...this.#options, loop, loopStart, loopEnd };
    this.#placeLoop();
  }

  /** Writes up to `frames` frames into `out` from `from`, giving how many: fewer once it has ended. */
  render(out: Float32Array[], from: number, frames: number, speed: number, step: number): number {
    if (this.#last === undefined) this.#start(speed, step);
    let written = 0;
    while (written < frames && !this.#ended) {
      if (this.#readyAt === this.#hop) this.#next(speed, step);
      const left = this.#left(speed);
      const take = Math.min(frames - written, this.#hop - this.#readyAt, left);
      for (let c = 0; c < out.length; c++) {
        const ready = this.#ready[Math.min(c, this.#ready.length - 1)];
        out[c].set(ready.subarray(this.#readyAt, this.#readyAt + take), from + written);
      }
      this.#readyAt += take;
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
    const until = Math.min(duration, loop ? Infinity : this.#clip[0].length - offset);
    return until === Infinity ? Infinity : Math.max(0, Math.ceil((until - this.#played) / speed));
  }

  /** A grain laid before the output starts, so its first frame is at full level rather than fading in. */
  #start(_speed: number, step: number): void {
    this.#last = this.#options.offset - this.#hop * step;
    this.#nominal = this.#options.offset;
    this.#lay(this.#last, step);
    this.#shift();
  }

  #next(speed: number, step: number): void {
    // A grain reaches its middle, where it is loudest, `hop * step` clip frames
    // into its read while the timeline moves `hop * speed`, so it is read from that
    // much earlier (or later) and its middle plays what is due there: a pitch step
    // up doesn't play the clip ahead of its time, nor one down behind it.
    const due = this.#nominal + this.#hop * (speed - step);
    const at = this.#fit(due, this.#last! + this.#hop * step, step);
    this.#lay(at, step);
    for (let c = 0; c < this.#acc.length; c++) this.#ready[c].set(this.#acc[c].subarray(0, this.#hop));
    this.#readyAt = 0;
    this.#shift();
    this.#last = at;
    this.#nominal += this.#hop * speed;
  }

  #shift(): void {
    for (const acc of this.#acc) {
      acc.copyWithin(0, this.#hop);
      acc.fill(0, this.#hop);
    }
  }

  #lay(at: number, step: number): void {
    for (let c = 0; c < this.#acc.length; c++) {
      const acc = this.#acc[c];
      const clip = this.#clip[c];
      for (let k = 0; k < this.#grain; k++) acc[k] += this.#window[k] * this.#read(clip, at + k * step);
    }
  }

  /** Where near `nominal` a grain best continues the one before (read on from `follow`), searched coarse then fine. */
  #fit(nominal: number, follow: number, step: number): number {
    if (Math.abs(nominal - follow) < 1e-9) return nominal;
    const reach = Math.floor(this.#hop * TOLERANCE);
    const target = new Float32Array(this.#hop);
    let energy = 0;
    for (let k = 0; k < this.#hop; k++) {
      target[k] = this.#read(this.#mono, follow + k * step);
      energy += target[k] * target[k];
    }
    if (energy === 0) return nominal;
    const likeness = (at: number, every: number): number => {
      let dot = 0;
      let power = 0;
      for (let k = 0; k < this.#hop; k += every) {
        const v = this.#read(this.#mono, at + k * step);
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

  /** The clip at a fractional frame: interpolated, wrapped round the loop, 0 off its ends. */
  #read(channel: Float32Array, at: number): number {
    if (at >= this.#wrapAt) at = this.#loopFrom + ((at - this.#loopFrom) % (this.#wrapAt - this.#loopFrom));
    const i = Math.floor(at);
    if (i < 0 || i >= channel.length - 1) return i >= 0 && i < channel.length ? channel[i] : 0;
    return channel[i] + (channel[i + 1] - channel[i]) * (at - i);
  }

  /** Where reading wraps back to `#loopFrom`: Infinity while not looping. */
  #wrapAt = Infinity;
  #loopFrom = 0;

  #placeLoop(): void {
    const { loop, loopStart, loopEnd } = this.#options;
    const length = this.#clip[0]?.length ?? 0;
    const end = loopEnd > 0 && loopEnd <= length ? loopEnd : length;
    const looping = loop && end > loopStart;
    this.#wrapAt = looping ? end : Infinity;
    this.#loopFrom = looping ? loopStart : 0;
  }
}
