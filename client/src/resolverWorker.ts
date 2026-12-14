/**
 * Browser resolver Web Worker entry for the `thread` node. Builds a resolver
 * from `coreNodes` plus the worker-safe lazy registrations (the SAME
 * `registerComputeLazy` the page uses — NOT the DOM/GL groups, which can't run
 * off the main thread), then runs each request's `do` steps against its `params`
 * as context and posts the result back, transferring any `ArrayBuffer` zero-copy.
 *
 * The page finds this module's URL by `import()`ing it (`index.ts`), which a
 * bundler follows, naming the file by its content: so its top level runs on the
 * page too, and does nothing there but export the URL. The worker itself is
 * started only when the first `thread` step runs.
 */
import { createResolver, coreNodes, collectTransferables } from "@jexs/core";
import { registerComputeLazy } from "./registerNodes.js";
import { isWorkerEntry } from "./makeWorker.js";

/** Where this module is served: what the worker is started from. */
export const url = import.meta.url;

interface ThreadRequest { rid: number; steps: unknown; params: Record<string, unknown> }

if (isWorkerEntry(url)) {
  const resolver = createResolver(coreNodes());
  registerComputeLazy(resolver);

  self.onmessage = (e: MessageEvent) => {
    const { rid, steps, params } = e.data as ThreadRequest;
    // `params` IS the worker's context; the steps resolve against it. Going through
    // the resolver rather than the free `runSteps` is what attaches this context —
    // `params` arrives over postMessage, and structured clone drops the symbol that
    // carries the resolver. `.then(() => ...)` so a SYNC throw is caught too.
    Promise.resolve()
      .then(() => resolver(steps, params))
      .then((result) => self.postMessage({ rid, result }, { transfer: collectTransferables(result) }))
      .catch((err: unknown) => self.postMessage({ rid, error: err instanceof Error ? err.message : String(err) }));
  };
}
