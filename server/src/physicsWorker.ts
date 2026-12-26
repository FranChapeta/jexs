/**
 * Server-side physics worker glue (Node worker_threads). Two tiny halves:
 *
 *  - `makePhysicsWorker`: the env worker constructor the Server hands to
 *    `new PhysicsNode(makePhysicsWorker)`. Spawns a worker_threads worker that
 *    re-enters this file. Core's `startJob` lazily creates ONE such worker, and
 *    all physics worlds share it.
 *
 *  - The worker-thread entry (`!isMainThread`): wires `parentPort` messages
 *    straight into core's `runJobs`, and those of a host that shares memory with
 *    it (`offloadWorld`) into `runWorkerRuntime`: neither heeds the other's.
 *
 * `@jexs/physics` is an OPTIONAL peer, so it is imported DYNAMICALLY and only on
 * the worker thread — a server that routes requests and queries a database
 * should not have to install a physics engine. The main-thread half never
 * touches it: `makePhysicsWorker` only spawns the worker. A static import would
 * load the package for anyone who so much as imports the barrel, since
 * `index.ts` re-exports this module.
 */
import { isMainThread, parentPort, type TransferListItem } from "node:worker_threads";
import { runJobs, runWorkerRuntime, type TaskWorkerLike, type WorkerMsg } from "@jexs/core";
import { makeThreadWorker } from "./makeWorker.js";

/** Env worker constructor passed to `new PhysicsNode(...)`. */
export function makePhysicsWorker(): TaskWorkerLike {
  const worker = makeThreadWorker(import.meta.url)();
  worker.onerror = (e) => console.error("[physics]", e);
  return worker;
}

// Worker-thread entry: wire parentPort messages straight to the core runtime.
// Failing loudly here is right — the worker is spawned lazily, on the first
// physics op, so reaching this point means the package is genuinely needed.
if (!isMainThread && parentPort) {
  const port = parentPort;
  void import("@jexs/physics")
    .catch((err: unknown) => {
      throw new Error(
        "physics ops require \"@jexs/physics\", which is not installed. Run: npm i @jexs/physics",
        { cause: err },
      );
    })
    .then(({ physicsJob, physicsSetup }) => {
      runWorkerRuntime(physicsSetup, (receive: (message: WorkerMsg) => void) => port.on("message", receive));
      runJobs(
        physicsJob,
        (receive) => port.on("message", receive),
        (reply, transfer) => port.postMessage(reply, transfer as unknown as readonly TransferListItem[]),
      );
    });
}
