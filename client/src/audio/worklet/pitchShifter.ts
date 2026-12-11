// The node of the `pitchShift` kind: an AudioWorkletNode of `jexs-pitch-shift`
// with its `detune` param as a field, as a built-in node has its params, for
// the graph to set, glide, schedule and modulate.

import { shiftDelay } from "./processors/wsola.js";

export interface PitchShifter extends AudioWorkletNode {
  readonly detune: AudioParam;
}

type PitchShifterClass = new (ctx: BaseAudioContext) => PitchShifter;
let shifterClass: PitchShifterClass | undefined;

/** The class, made on first use: `AudioWorkletNode` exists only where Web Audio does. */
function makeClass(): PitchShifterClass {
  return class extends AudioWorkletNode implements PitchShifter {
    constructor(ctx: BaseAudioContext) {
      super(ctx, "jexs-pitch-shift", { numberOfInputs: 1, numberOfOutputs: 1 });
    }

    get detune(): AudioParam {
      const param = this.parameters.get("detune");
      if (!param) throw new Error("$audio: the pitch shift processor has no `detune` param");
      return param;
    }
  };
}

/** A pitch shifter in `ctx`; the worklet must have loaded there. */
export function makePitchShifter(ctx: BaseAudioContext): PitchShifter {
  shifterClass ??= makeClass();
  return new shifterClass(ctx);
}

/** How late a pitch shifter in `ctx` plays what it is fed, in seconds. */
export function shiftLatency(ctx: BaseAudioContext): number {
  return shiftDelay(ctx.sampleRate) / ctx.sampleRate;
}
