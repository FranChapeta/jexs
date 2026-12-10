// The node a clip with `preservesPitch` plays from in place of a buffer source:
// an AudioWorkletNode of `jexs-stretch` with a buffer source's members, so the
// graph schedules and stops it the same.

import { splitTime } from "./processors/wsola.js";
import { clipGiven, clipOptions } from "./clips.js";

/** What the graph uses of a clip's node, which a buffer source and a stretch source both must have. */
export type ClipSource = Pick<AudioBufferSourceNode, "buffer" | "playbackRate" | "detune" | "loop" | "loopStart" | "loopEnd" | "start" | "stop" | "onended">;

export interface StretchSource extends AudioWorkletNode, ClipSource {
  readonly buffer: AudioBuffer;
  readonly preservesPitch: true;
}

type StretchClass = new (ctx: BaseAudioContext, clip: AudioBuffer) => StretchSource;
let stretchClass: StretchClass | undefined;

/** The class, made on first use: `AudioWorkletNode` exists only where Web Audio does. */
function makeClass(): StretchClass {
  return class extends AudioWorkletNode implements StretchSource {
    readonly buffer: AudioBuffer;
    readonly preservesPitch = true as const;
    onended: (() => void) | null = null;
    #loop = false;
    #loopStart = 0;
    #loopEnd = 0;

    constructor(ctx: BaseAudioContext, clip: AudioBuffer) {
      super(ctx, "jexs-stretch", {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [clip.numberOfChannels],
        processorOptions: clipOptions(ctx, clip),
      });
      clipGiven(ctx, clip);
      this.buffer = clip;
      this.port.onmessage = (e: MessageEvent) => {
        if (e.data === "ended") this.onended?.();
      };
    }

    get playbackRate(): AudioParam { return this.#param("playbackRate"); }
    get detune(): AudioParam { return this.#param("detune"); }

    get loop(): boolean { return this.#loop; }
    set loop(on: boolean) { this.#loop = on; this.#param("loop").value = on ? 1 : 0; }
    get loopStart(): number { return this.#loopStart; }
    set loopStart(at: number) { this.#loopStart = at; this.#time("loopStart", at); }
    get loopEnd(): number { return this.#loopEnd; }
    set loopEnd(at: number) { this.#loopEnd = at; this.#time("loopEnd", at); }

    /** As a buffer source's. */
    start(when = 0, offset = 0, duration?: number): void {
      this.#time("offset", offset);
      this.#time("duration", duration ?? -1);
      this.#time("start", when);
    }

    stop(when = 0): void {
      this.#time("stop", when);
    }

    /** A time, as its pair of params. */
    #time(name: string, seconds: number): void {
      const [whole, fine] = splitTime(seconds);
      this.#param(name).value = whole;
      this.#param(`${name}Fine`).value = fine;
    }

    #param(name: string): AudioParam {
      const param = this.parameters.get(name);
      if (!param) throw new Error(`$audio: the stretch processor has no \`${name}\` param`);
      return param;
    }
  };
}

/** A stretch source of `clip`; the worklet must have loaded in `ctx`. */
export function makeStretchSource(ctx: BaseAudioContext, clip: AudioBuffer): StretchSource {
  stretchClass ??= makeClass();
  return new stretchClass(ctx, clip);
}

export function isStretchSource(node: AudioNode): node is StretchSource {
  return stretchClass !== undefined && node instanceof stretchClass;
}
