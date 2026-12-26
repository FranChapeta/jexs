import type { WorkerLike, TaskWorkerLike } from "@jexs/core";

/**
 * The one env-specific seam for spawning a leaf worker bundle in the browser: a
 * module Web Worker at `url`. The browser `Worker` already satisfies both worker
 * shapes core needs — `WorkerLike` (`runOnWorker`, over shared memory) and
 * `TaskWorkerLike` (physics and the `thread` node) — so one factory serves both; the call
 * site supplies the module's URL, which the module exports.
 * It is only started when the worker is first spawned.
 */
export function makeModuleWorker(url: URL | string): () => WorkerLike & TaskWorkerLike {
  return () => {
    const worker = new Worker(url, { type: "module" });
    worker.addEventListener("error", (e) => console.error("[Jexs worker]", e.message));
    return worker as unknown as WorkerLike & TaskWorkerLike;
  };
}

/**
 * Whether the module at `url` (its `import.meta.url`) is the script this worker
 * was started from. A worker module checks it before doing a worker's work,
 * because others import the same module for its URL: the page, and another
 * worker (the resolver worker loads the physics nodes, which find the physics
 * worker's URL so). Only a worker has `importScripts`, and its `location` is the
 * URL it was started with.
 */
export function isWorkerEntry(url: string): boolean {
  return "importScripts" in globalThis && location.href === url;
}
