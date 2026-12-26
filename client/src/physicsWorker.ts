/**
 * Browser physics Web Worker entry. Wires `self.onmessage` into core's
 * `runJobs` and runs the physics `physicsJob`: core's worker runtime
 * + what `physicsStep` reaches — NO DOM, NO GL, NO client code.
 *
 * The page (or the resolver worker) finds this module's URL by `import()`ing it
 * (registerNodes.ts), which a bundler follows, naming the file by its content:
 * so its top level runs there too, and does nothing but export the URL. The
 * worker itself is started only when a shared world registers.
 */
import { runJobs } from "@jexs/core";
import { physicsJob } from "@jexs/physics";
import { isWorkerEntry } from "./makeWorker.js";

/** Where this module is served: what the worker is started from. */
export const url = import.meta.url;

if (isWorkerEntry(url)) {
  runJobs(physicsJob, (receive) => { self.onmessage = (e) => receive(e.data); }, (reply, transfer) => self.postMessage(reply, { transfer }));
}
