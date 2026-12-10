// The audio thread's globals, which TypeScript has no lib for: declared here,
// once, and handed to the processors, so nothing on the page sees them.

declare const sampleRate: number;
declare const currentTime: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: new (options: { processorOptions: never }) => AudioWorkletProcessor): void;

/** The class every processor extends: its `port` talks with its node on the page. */
export const Processor = AudioWorkletProcessor;

/** Names a processor class, for `new AudioWorkletNode(ctx, name)` to make. */
export const register = registerProcessor;

/** The context's sample rate. */
export const rate = (): number => sampleRate;

/** The time on the context's clock of the first frame of the block being processed. */
export const now = (): number => currentTime;
