// A clip played with `preservesPitch`, by the `Stretcher`: scheduled as a buffer
// source is, through params, and posting `"ended"` when done.

import { Processor, now, rate } from "./scope.js";
import { takeClip, type ClipOptions } from "./clips.js";
import { Stretcher, STRETCH_TIMES } from "./wsola.js";

export class JexsStretch extends Processor {
  static get parameterDescriptors() {
    return [
      { name: "playbackRate", defaultValue: 1, minValue: 0, automationRate: "k-rate" },
      { name: "detune", defaultValue: 0, automationRate: "k-rate" },
      { name: "loop", defaultValue: 0, automationRate: "k-rate" },
      ...STRETCH_TIMES.flatMap(name => [
        { name, defaultValue: name === "start" || name === "duration" || name === "stop" ? -1 : 0, automationRate: "k-rate" },
        { name: `${name}Fine`, defaultValue: 0, automationRate: "k-rate" },
      ]),
    ];
  }

  readonly channels: Float32Array[];
  /** The clip's rate over the context's. */
  readonly ratio: number;
  readonly rate: number;
  /** The loop last given to the stretcher. */
  loop = [0, 0, 0];
  stretcher: Stretcher | undefined;
  done = false;

  constructor({ processorOptions }: { processorOptions: ClipOptions }) {
    super();
    this.channels = takeClip(processorOptions);
    this.rate = processorOptions.rate;
    this.ratio = processorOptions.rate / rate();
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][], parameters: Record<string, Float32Array>): boolean {
    if (this.done) return false;
    const out = outputs[0];
    const frames = out[0]?.length ?? 128;
    const at = now();
    const blockEnd = at + frames / rate();
    const value = (name: string) => parameters[name][0];
    const time = (name: string) => value(name) + value(`${name}Fine`);
    // In clip frames, a float's error off a whole frame snapped to it, so a loop set on a frame wraps there.
    const frame = (name: string) => {
      const place = time(name) * this.rate;
      const whole = Math.round(place);
      return Math.abs(place - whole) < 1e-3 ? whole : place;
    };
    const [start, stop, duration] = [time("start"), time("stop"), time("duration")];
    const loop = [value("loop"), frame("loopStart"), frame("loopEnd")];
    const speed = Math.max(0, value("playbackRate"));
    // Stopped, or given no clip.
    if ((stop >= 0 && stop <= at) || this.channels.length === 0) return this.end();
    if (start < 0 || start >= blockEnd) return true;

    let from = 0;
    if (!this.stretcher) {
      // On its frame, or at once for a time past, as a buffer source does.
      from = Math.max(0, Math.round((start - at) * rate()));
      this.stretcher = new Stretcher(this.channels, rate(), {
        offset: frame("offset"),
        duration: duration < 0 ? Infinity : duration * this.rate,
        loop: loop[0] > 0,
        loopStart: loop[1],
        loopEnd: loop[2],
      });
      this.loop = loop;
    } else if (loop.some((v, i) => v !== this.loop[i])) {
      this.stretcher.setLoop(loop[0] > 0, loop[1], loop[2]);
      this.loop = loop;
    }
    const to = stop >= 0 && stop < blockEnd ? Math.max(from, Math.round((stop - at) * rate())) : frames;
    const step = 2 ** (value("detune") / 1200) * this.ratio;
    const wrote = this.stretcher.render(out, from, to - from, speed * this.ratio, step);
    return wrote < to - from || to < frames ? this.end() : true;
  }

  end(): false {
    this.done = true;
    this.port.postMessage("ended");
    return false;
  }
}
