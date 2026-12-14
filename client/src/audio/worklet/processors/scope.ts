// The audio thread's globals, which TypeScript has no lib for: declared here,
// once, and handed to the processors, so nothing on the page sees them.
//
// The page imports this module too: it `import()`s the worklet's module for the
// URL it exports (see index.ts), which runs the module's top level there. So
// nothing here reads a worklet global until it is called, and outside a worklet
// the processors extend a stand-in that is never constructed.

declare const sampleRate: number;
declare const currentTime: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: new (options: { processorOptions: never }) => AudioWorkletProcessor): void;

/** Whether this runs on the audio thread, where a processor can be registered. */
export const inWorklet = (): boolean => typeof registerProcessor === "function";

/** What the processors extend off the audio thread, where none is ever made. */
class OffThread {
  declare readonly port: MessagePort;
}

/** The class every processor extends: its `port` talks with its node on the page. */
export const Processor: typeof AudioWorkletProcessor = typeof AudioWorkletProcessor === "function" ? AudioWorkletProcessor : OffThread;

/** Names a processor class, for `new AudioWorkletNode(ctx, name)` to make. */
export const register = (name: string, processor: new (options: { processorOptions: never }) => AudioWorkletProcessor): void =>
  registerProcessor(name, processor);

/** The context's sample rate. */
export const rate = (): number => sampleRate;

/** The time on the context's clock of the first frame of the block being processed. */
export const now = (): number => currentTime;
