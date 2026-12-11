// The `pitchShift` kind: what it is fed, moved by `detune` cents at its own
// speed, by the `Shifter`, a fixed delay late.

import { Processor, rate } from "./scope.js";
import { SHIFT_LEAST_STEP, SHIFT_MOST_STEP, Shifter } from "./wsola.js";

export class JexsPitchShift extends Processor {
  static get parameterDescriptors() {
    return [{
      name: "detune",
      defaultValue: 0,
      minValue: 1200 * Math.log2(SHIFT_LEAST_STEP),
      maxValue: 1200 * Math.log2(SHIFT_MOST_STEP),
      automationRate: "k-rate",
    }];
  }

  #shifter: Shifter | undefined;
  /** Frames it plays on after its input goes, so what it holds comes out. */
  #tail = 0;

  process(inputs: Float32Array[][], outputs: Float32Array[][], parameters: Record<string, Float32Array>): boolean {
    const input = inputs[0] ?? [];
    const out = outputs[0];
    const frames = out[0]?.length ?? 128;
    // As many channels as it is fed, which can change: a new shifter starts afresh.
    if (this.#shifter?.channels !== out.length) this.#shifter = new Shifter(out.length, rate());
    this.#shifter.process(input, out, frames, 2 ** (parameters.detune[0] / 1200));
    // Fed, it lives; let go, it plays out what it holds, then the node may go.
    if (input.length > 0) this.#tail = this.#shifter.delay + 2 * frames;
    else this.#tail = Math.max(0, this.#tail - frames);
    return this.#tail > 0;
  }
}
