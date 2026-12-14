// Loading the audio worklet (`processors/index.ts`, bundled), the module of every
// processor Jexs runs on the audio thread, into a context: once per context,
// whichever needs it first.

/** Where the worklet module is: its URL, or a function that finds it, as `audioWorkletUrl` does. */
export type WorkletSource = URL | string | (() => Promise<URL | string>);

/**
 * Finds Jexs's audio worklet by `import()`ing its module, which exports its own
 * `import.meta.url`. A bundler follows an `import()`, so it names the file by its
 * content and writes the name in, as it would not for a
 * `new URL("./x.js", import.meta.url)`. The workers are found the same way, where
 * they are started.
 */
export const audioWorkletUrl = (): Promise<string> =>
  import("./processors/index.js").then((m) => m.url);

/** Each context's load of the module, which every later use waits on. */
const loads = new WeakMap<BaseAudioContext, Promise<void>>();

/**
 * Loads the module `source` names into `ctx`, once. A load that fails (the
 * module not served, or refused by the page's CSP) is tried again by the next
 * use, and throws, saying what was needed.
 */
export function loadWorklet(ctx: BaseAudioContext, source: WorkletSource, use: string): Promise<void> {
  let load = loads.get(ctx);
  if (!load) {
    let url = typeof source === "function" ? "" : String(source);
    load = Promise.resolve(typeof source === "function" ? source() : source)
      .then((found) => {
        url = String(found);
        return ctx.audioWorklet.addModule(url);
      })
      .catch((err: unknown) => {
        loads.delete(ctx);
        const from = url === "" ? "" : ` from ${url}`;
        throw new Error(`${use} needs Jexs's audio worklet, which didn't load${from}: serve the bundle's chunks, and let the page's CSP load them`, { cause: err });
      });
    loads.set(ctx, load);
  }
  return load;
}
