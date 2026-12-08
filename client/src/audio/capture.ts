// Raw recording: the samples of what an audio node, a track or a stream plays,
// taken on the audio thread by a worklet of our own (`captureProcessor.ts`),
// resampled there, and posted to the page in blocks.

import { toInt16 } from "./wav.js";
import { withChannels } from "./kinds.js";
import { MediaRecording } from "../media.js";
import type { CaptureOptions } from "../captureProcessor.js";

/** Each context's load of the processor, once. */
const loads = new WeakMap<BaseAudioContext, Promise<void>>();

function loadProcessor(ctx: AudioContext, url: URL | string): Promise<void> {
  let load = loads.get(ctx);
  if (!load) {
    load = ctx.audioWorklet.addModule(String(url));
    loads.set(ctx, load);
    // A failed load is tried again by the next recording.
    load.catch(() => loads.delete(ctx));
  }
  return load;
}

export interface RawOptions {
  /** Where the processor module is served, which the audio thread loads. */
  processor: URL | string;
  channels: number;
  /** The rate to record at, which the processor resamples to. */
  sampleRate: number;
  /** Milliseconds of audio per block posted, and so per chunk. */
  interval: number;
  /** Given each block as 16-bit PCM, interleaved; the blocks are kept when absent. */
  onChunk?: (chunk: Int16Array) => void;
}

/**
 * A raw recording: the processor in `ctx`, fed by `feed`, which connects what
 * is recorded to it and gives what disconnects it. Its blocks go to `onChunk`,
 * or are kept for the clip `stop` gives.
 */
export class RawRecording extends MediaRecording {
  readonly #options: RawOptions;
  readonly #ctx: AudioContext;
  readonly #node: AudioWorkletNode;
  readonly #unfeed: () => void;
  readonly #blocks: Float32Array[] = [];
  #frames = 0;
  #paused = false;
  #time: number | undefined;
  #stopping: Promise<AudioBuffer | null> | undefined;
  /** Called when the processor has posted all it held, after `stop`. */
  #done: (() => void) | undefined;

  private constructor(ctx: AudioContext, node: AudioWorkletNode, unfeed: () => void, options: RawOptions) {
    super();
    this.#ctx = ctx;
    this.#node = node;
    this.#unfeed = unfeed;
    this.#options = options;
  }

  static async start(ctx: AudioContext, feed: (node: AudioNode) => () => void, options: RawOptions): Promise<RawRecording> {
    await loadProcessor(ctx, options.processor);
    const processorOptions: CaptureOptions = {
      channels: options.channels,
      rate: options.sampleRate,
      blockFrames: Math.max(1, Math.round(options.sampleRate * options.interval / 1000)),
    };
    const node = new AudioWorkletNode(ctx, "jexs-capture", {
      numberOfInputs: 1,
      // An output to the speakers, never written to, so every browser runs it:
      // one with no output may not be processed.
      numberOfOutputs: 1,
      processorOptions,
    });
    // Fed before it reaches the speakers, so a source that can't feed it
    // leaves nothing running: told to stop, its processor ends.
    let unfeed: () => void;
    try {
      unfeed = feed(node);
    } catch (err) {
      node.port.postMessage("stop");
      throw err;
    }
    node.connect(ctx.destination);
    const recording = new RawRecording(ctx, node, unfeed, options);
    node.port.onmessage = (e: MessageEvent) => recording.#receive(e.data);
    // A context not yet started by a gesture records nothing until it is.
    if (ctx.state === "suspended") void ctx.resume().catch(() => { /* waits for a gesture */ });
    return recording;
  }

  get state(): RecordingState { return this.#stopping ? "inactive" : this.#paused ? "paused" : "recording"; }
  get mimeType(): undefined { return undefined; }
  /** When its first sample was taken, on the clock of the graph it records
   *  (for a track or stream, a context of its own); undefined until the audio
   *  thread has taken one. */
  get time(): number | undefined { return this.#time; }

  pause(): void {
    if (this.state !== "recording") return;
    this.#paused = true;
    this.#node.port.postMessage("pause");
  }

  resume(): void {
    if (this.state !== "paused") return;
    this.#paused = false;
    this.#node.port.postMessage("resume");
  }

  /** Stop, once what the processor still holds has come. A closed context's
   *  processor never answers, so once its context closes, what came before is
   *  all there is. */
  stop(): Promise<AudioBuffer | null> {
    if (!this.#stopping) {
      const ctx = this.#ctx;
      const closed = () => { if (ctx.state === "closed") this.#done?.(); };
      this.#stopping = new Promise<void>(done => {
        this.#done = done;
        ctx.addEventListener("statechange", closed);
        closed();
      }).then(() => {
        ctx.removeEventListener("statechange", closed);
        this.#unfeed();
        this.#node.disconnect();
        return this.#options.onChunk ? null : this.#clip();
      });
      this.#node.port.postMessage("stop");
    }
    return this.#stopping;
  }

  #receive(data: unknown): void {
    if (data === "done") {
      this.#done?.();
      return;
    }
    if (typeof data === "object" && data !== null && "start" in data && typeof data.start === "number") {
      this.#time = data.start;
      return;
    }
    if (!(data instanceof Float32Array)) return;
    // 16-bit PCM, as a WAV file holds it.
    if (this.#options.onChunk) this.#options.onChunk(Int16Array.from(data, toInt16));
    else {
      this.#blocks.push(data);
      this.#frames += data.length / this.#options.channels;
    }
  }

  /** The kept blocks as a clip, each channel taken out of the interleaving. */
  #clip(): AudioBuffer {
    const { channels, sampleRate } = this.#options;
    const clip = new AudioBuffer({ length: Math.max(1, this.#frames), numberOfChannels: channels, sampleRate });
    for (let c = 0; c < channels; c++) {
      const out = new Float32Array(this.#frames);
      let at = 0;
      for (const block of this.#blocks) {
        for (let i = c; i < block.length; i += channels) out[at++] = block[i];
      }
      clip.copyToChannel(out, c);
    }
    this.#blocks.length = 0;
    return withChannels(clip);
  }
}
