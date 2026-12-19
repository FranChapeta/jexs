import { Node, type Context } from "./Node.js";
import { getResolver } from "../Resolver.js";
import { collectTransferables } from "../helpers.js";
import { WorkerPool, type TaskWorkerLike } from "../workerPool.js";
import type { JexsNodeSchema, Methods, Options } from "../schema.js";

/** One request/response over a thread, matched by `rid`. The worker entry posts
 *  back `{ rid, result }` or `{ rid, error }`. */
interface ThreadResponse { rid: number; result?: unknown; error?: string }

/** Per-thread bucket state held by the pool: in-flight promises + next id. */
interface ThreadState {
  pending: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>;
  nextRid: number;
}

/** Default warm-keep window (ms) a thread stays alive after its last in-flight
 *  step before the pool reaps it. A burst keeps it warm; a lull past this reaps
 *  it. Override per-step with `idle` (0 = reap now; large = long-lived). */
const DEFAULT_IDLE_MS = 10_000;

const schema = {
    thread: {
      type: "string",
      default: "default",
      output: "any",
      markdownDescription: "Runs the `do` steps on another thread (off the main thread), keeping the main thread responsive. The value names the thread: the SAME name shares one warm worker (work time-shares that one CPU), DIFFERENT names run on parallel threads. `params` is the only data that crosses and becomes the worker's context (`x`); `ArrayBuffer`s in `params` transfer zero-copy (and detach on the sender). The node resolves to the worker's result, so run N at once with `{ $foreach, parallel: true, do: { $thread } }`, or add the universal `$then` to make the call FIRE-AND-FORGET (returns immediately; `$then` runs on the main thread with `result`). Note: a worker has no DOM/`window`/`localStorage`/WebGL, so it is for compute, `fetch`, and crypto. `thread` is a MAIN-thread node: don't nest it inside another `thread`'s `do` (it isn't available there). For parallelism use sibling threads from the main thread, e.g. `{ $foreach, parallel: true, do: { $thread } }`.",
      outputDescription: "The worker's result (a Promise the resolver awaits), copied across as data: HTML a worker renders arrives as `{ \"markup\": ... }`, so pass it through `$html` on this side (`{ \"$html\": { \"$var\": \"result.markup\" } }`). Errors run the `$catch` array with `error` bound, like any node.",
      examples: [
        "{ \"$thread\": \"hash\", \"params\": { \"bytes\": { \"$var\": \"bytes\" } }, \"do\": [ { \"$hash\": { \"$var\": \"bytes\" } } ] }",
      ],
      siblings: {
        params: {
          map: true,
          description: "Object passed to the thread: the ONLY data that crosses, and the worker's context (its keys become `key`). `ArrayBuffer` values transfer zero-copy (detaching the source). Must be structured-cloneable (no DOM nodes, functions, class instances).",
        },
        do: {
          steps: true,
          description: "Steps to run on the thread, resolved against `params` as context.",
        },
        idle: {
          type: "number",
          default: DEFAULT_IDLE_MS,
          description: "Milliseconds to keep the thread warm after its last step before reaping it (default 10000). `0` reaps immediately; a large value keeps a long-lived thread.",
        },
      },
    },
} as const satisfies JexsNodeSchema;

export class WorkerNode extends Node implements Methods<typeof schema> {
  static schema = schema;

  private readonly makeWorker: (() => TaskWorkerLike) | null;

  /** This resolver's threads, by name. Its own pool, so a thread name never
   *  meets another resolver's or the physics worker's key; `dispose` ends them. */
  private readonly pool = new WorkerPool();

  /** `makeWorker` builds the environment's worker (a browser `Worker`, Node's
   *  `worker_threads`); null runs the steps inline on this thread instead, so the
   *  same template works where there is none. */
  constructor(makeWorker: (() => TaskWorkerLike) | null) {
    super();
    this.makeWorker = makeWorker;
  }

  dispose(): void {
    this.pool.terminateAll<ThreadState>(state => {
      for (const p of state.pending.values()) p.reject(new Error("thread terminated: its resolver was destroyed"));
      state.pending.clear();
    });
  }

  // `params` resolves on this thread, so `{ "$var": ... }` and the like are
  // concrete before they cross: the object is the payload AND the worker's
  // context, empty when there are none.
  thread(name: string, { params = {}, do: steps, idle }: Options<typeof schema.thread>, context: Context): unknown {
    // No worker available: run inline on this thread, so the same JSON works
    // everywhere. Otherwise the worker's Promise, which the caller may await,
    // collect, or leave running with the universal `$then`. A copy of `params`,
    // so attaching it to the resolver leaves the caller's object alone.
    if (!this.makeWorker) return getResolver(context)(steps, { ...params });
    return dispatchThread(this.pool, this.makeWorker, name, steps, params, idle);
  }
}

/** Post one request to the named thread and return a Promise for its result.
 *  Owns the rid-matching directly over the pool (no separate task layer). */
function dispatchThread(
  pool: WorkerPool,
  makeWorker: () => TaskWorkerLike,
  name: string,
  steps: unknown,
  params: Record<string, unknown>,
  idleMs: number,
): Promise<unknown> {
  const { worker, state } = pool.acquire<TaskWorkerLike, ThreadState>(name, makeWorker, (w) => {
    const st: ThreadState = { pending: new Map(), nextRid: 1 };
    w.onmessage = (ev) => {
      const { rid, result, error } = ev.data as ThreadResponse;
      const p = st.pending.get(rid);
      if (!p) return;
      st.pending.delete(rid);
      if (error !== undefined) p.reject(new Error(error));
      else p.resolve(result);
    };
    // A clone failure (onmessageerror) or a top-level worker fault (onerror)
    // can't be matched to one rid — reject ALL in-flight so no Promise hangs.
    const failAll = (msg: string) => {
      for (const p of st.pending.values()) p.reject(new Error(msg));
      st.pending.clear();
    };
    w.onmessageerror = () => failAll("worker message could not be deserialized");
    w.onerror = () => failAll("worker error");
    return st;
  });

  const rid = state.nextRid++;
  return new Promise<unknown>((resolve, reject) => {
    state.pending.set(rid, { resolve, reject });
    worker.postMessage({ rid, steps, params }, collectTransferables(params));
  }).finally(() => pool.release(name, idleMs));
}
