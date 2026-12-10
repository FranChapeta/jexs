// The live loudness tap's processor. It K-weights every sample it is fed, with
// no gaps, and posts each 100 ms segment as `[energy, frames, peak]`: its
// channels' weighted sum of squares, its length, and the true peak reached in
// it. The page gates and windows those. It writes nothing to its output.

import { Processor, rate } from "./scope.js";
import { KWeighting, TruePeak, channelWeights } from "./bs1770.js";

export class JexsLoudness extends Processor {
  readonly #filters: KWeighting[] = [];
  readonly #peaks: TruePeak[] = [];
  /** The weight of each channel fed, kept until their number changes, as a block allocates nothing. */
  #weights: number[] = [];
  /** Segments posted, whose bounds fall where a clip's do: on the frame nearest each 100 ms. */
  #segment = 0;
  #frames = segmentFrames(0);
  #left = this.#frames;
  #energy = 0;
  #done = false;

  constructor() {
    super();
    this.port.onmessage = () => { this.#done = true; };
  }

  process(inputs: Float32Array[][]): boolean {
    if (this.#done) return false;
    const input = inputs[0];
    const channels = input.length;
    // Unfed, it takes in silence, as time still passes.
    const frames = channels > 0 ? input[0].length : 128;
    if (this.#weights.length !== channels) this.#weights = channelWeights(channels);
    while (this.#filters.length < channels) {
      this.#filters.push(new KWeighting(rate()));
      this.#peaks.push(new TruePeak());
    }
    for (let c = 0; c < channels; c++) this.#peaks[c].push(input[c]);
    for (let at = 0; at < frames;) {
      const to = Math.min(frames, at + this.#left);
      for (let c = 0; c < channels; c++) {
        const weight = this.#weights[c];
        if (weight > 0) this.#energy += weight * this.#filters[c].energy(input[c], at, to);
      }
      this.#left -= to - at;
      at = to;
      if (this.#left === 0) this.#post();
    }
    return true;
  }

  #post(): void {
    let peak = 0;
    for (const truePeak of this.#peaks) {
      peak = Math.max(peak, truePeak.peak);
      truePeak.peak = 0;
    }
    this.port.postMessage([this.#energy, this.#frames, peak]);
    this.#energy = 0;
    this.#frames = this.#left = segmentFrames(++this.#segment);
  }
}

/** The frames in segment `s`, from the frame nearest its start to the one nearest its end. */
function segmentFrames(s: number): number {
  return Math.round((s + 1) * rate() / 10) - Math.round(s * rate() / 10);
}
