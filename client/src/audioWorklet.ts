// Every processor Jexs runs on the audio thread, in one module that
// `audioWorklet.addModule` loads by URL, once a context, into a scope of its own:
// `jexs-capture`, a raw recording. It imports only what it bundles, nothing of
// the page.

// The audio thread's globals, which TypeScript has no lib for.
declare const sampleRate: number;
/** The time on the context's clock of the first frame of the block being processed. */
declare const currentTime: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: new (options: { processorOptions: never }) => AudioWorkletProcessor): void;

// The raw recording's processor. It mixes down to mono or keeps `channels` of
// its input, resamples to `rate` by linear interpolation (keeping the fractional
// position across blocks, so blocks join seamlessly), and posts interleaved
// Float32 blocks of `blockFrames` frames, the last one shorter when it stops.
// Before the first, it posts `{ start }`, the time on its context's clock of the
// first sample it takes. It writes nothing to its output.

export interface CaptureOptions {
  channels: number;
  /** The rate to record at. */
  rate: number;
  /** Frames per block posted. */
  blockFrames: number;
}

class JexsCapture extends AudioWorkletProcessor {
  readonly channels: number;
  readonly step: number;
  /** Where the next output frame falls, in input frames from this block's
   *  start; -1 is the last frame of the block before. */
  pos = 0;
  readonly last: Float32Array;
  readonly blockFrames: number;
  readonly block: Float32Array;
  filled = 0;
  mix = new Float32Array(128);
  silence = new Float32Array(128);
  paused = false;
  done = false;
  started = false;

  constructor({ processorOptions }: { processorOptions: CaptureOptions }) {
    super();
    const { channels, rate, blockFrames } = processorOptions;
    this.channels = channels;
    this.step = sampleRate / rate;
    this.last = new Float32Array(channels);
    this.blockFrames = blockFrames;
    this.block = new Float32Array(blockFrames * channels);
    this.port.onmessage = (e: MessageEvent) => {
      if (e.data === "pause") this.paused = true;
      else if (e.data === "resume") {
        this.paused = false;
        this.pos = 0;
        this.last.fill(0);
      } else if (e.data === "stop") {
        this.post();
        this.done = true;
        this.port.postMessage("done");
      }
    };
  }

  post(): void {
    if (this.filled === 0) return;
    const out = this.block.slice(0, this.filled * this.channels);
    this.filled = 0;
    this.port.postMessage(out, [out.buffer]);
  }

  process(inputs: Float32Array[][]): boolean {
    if (this.done) return false;
    if (this.paused) return true;
    if (!this.started) {
      this.started = true;
      this.port.postMessage({ start: currentTime });
    }
    const input = inputs[0];
    const frames = input.length > 0 ? input[0].length : 128;
    const C = this.channels;
    const sources: Float32Array[] = [];
    if (input.length === 0) {
      if (this.silence.length !== frames) this.silence = new Float32Array(frames);
      for (let c = 0; c < C; c++) sources.push(this.silence);
    } else if (C === 1 && input.length > 1) {
      if (this.mix.length !== frames) this.mix = new Float32Array(frames);
      const mix = this.mix;
      mix.fill(0);
      for (const ch of input) for (let i = 0; i < frames; i++) mix[i] += ch[i] / input.length;
      sources.push(mix);
    } else {
      for (let c = 0; c < C; c++) sources.push(input[Math.min(c, input.length - 1)]);
    }
    let pos = this.pos;
    while (pos < frames - 1) {
      const i = Math.floor(pos);
      const f = pos - i;
      for (let c = 0; c < C; c++) {
        const x = sources[c];
        const a = i < 0 ? this.last[c] : x[i];
        this.block[this.filled * C + c] = a + (x[i + 1] - a) * f;
      }
      if (++this.filled === this.blockFrames) this.post();
      pos += this.step;
    }
    this.pos = pos - frames;
    for (let c = 0; c < C; c++) this.last[c] = sources[c][frames - 1];
    return true;
  }
}

registerProcessor("jexs-capture", JexsCapture);
