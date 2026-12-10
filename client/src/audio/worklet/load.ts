// Loading `audioWorklet.js` (`processors/index.ts`, bundled), the module of every
// processor Jexs runs on the audio thread, into a context: once per context,
// whichever needs it first.

/** Each context's load of the module, which every later use waits on. */
const loads = new WeakMap<BaseAudioContext, Promise<void>>();

/**
 * Loads the module at `url` into `ctx`, once. A load that fails (the module not
 * served, or refused by the page's CSP) is tried again by the next use, and
 * throws, saying what was needed.
 */
export function loadWorklet(ctx: BaseAudioContext, url: URL | string, use: string): Promise<void> {
  let load = loads.get(ctx);
  if (!load) {
    load = ctx.audioWorklet.addModule(String(url)).catch((err: unknown) => {
      loads.delete(ctx);
      throw new Error(`${use} needs Jexs's audio worklet, which didn't load from ${String(url)}: serve it beside the client bundle, and let the page's CSP load it`, { cause: err });
    });
    loads.set(ctx, load);
  }
  return load;
}
