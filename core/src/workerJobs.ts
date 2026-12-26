/**
 * Jobs that keep running on a worker thread, a batch at a time. It knows nothing
 * of what they do: physics steps its worlds with it.
 *
 * One worker hosts many jobs. It is started for the first one of its key and
 * shared by those after it, each known by its id.
 *
 * On this thread, `startJob` starts a job and gives what runs its batches.
 * On the worker, `runJobs` is given what the jobs do. What a batch is
 * given and gives back goes across as messages, and buffers in them are handed
 * over rather than copied.
 */
import { WorkerPool, type TaskWorkerLike } from "./workerPool.js";

/** One pool for every `startJob` job, so jobs sharing a key (every physics
 *  world, say) share one worker, whichever resolver started them. Each job is
 *  stopped by whoever started it. */
const pool = new WorkerPool();

/** What a worker is sent: a job to start with its `data`, a batch of it, or that it is over. */
type JobMessage = { type: "start" | "run"; id: string; data: unknown } | { type: "stop"; id: string };
/** What it answers a batch with. */
interface JobReply { id: string; data?: unknown; error?: string }

/** What a job is told: what a batch gave, or why there will be no more. */
export interface WorkerListener {
  done(data: unknown): void;
  failed(why: string): void;
}

export interface WorkerJob {
  /** Run a batch. What is in `transfer` is the worker's from then on. */
  run(data: unknown, transfer?: Transferable[]): void;
  /** End the job. When it was the worker's last, the worker is torn down after
   *  `idleMs` (default 0, at once), and a job started on the same key within
   *  that window reuses it. */
  stop(idleMs?: number): void;
}

/** Start the job `id` on the worker of `workerKey`, which `makeWorker` starts if it isn't running. */
export function startJob(
  makeWorker: () => TaskWorkerLike,
  workerKey: string,
  id: string,
  data: unknown,
  listener: WorkerListener,
): WorkerJob {
  const { worker, state: listeners } = pool.acquire(workerKey, makeWorker, (w) => {
    const jobs = new Map<string, WorkerListener>();
    const failAll = (why: string): void => { for (const job of [...jobs.values()]) job.failed(why); };
    w.onmessage = (event) => {
      const { id, data, error } = event.data as JobReply;
      if (error !== undefined) jobs.get(id)?.failed(error);
      else jobs.get(id)?.done(data);
    };
    w.onmessageerror = () => failAll("what the worker sent could not be read");
    w.onerror = (error) => failAll(error instanceof Error ? error.message : "the worker could not run");
    return jobs;
  });
  const send = (message: JobMessage, transfer?: Transferable[]): void => worker.postMessage(message, transfer);

  listeners.set(id, listener);
  send({ type: "start", id, data });
  return {
    run: (batch, transfer) => send({ type: "run", id, data: batch }, transfer),
    stop: (idleMs = 0) => {
      if (!listeners.delete(id)) return;
      send({ type: "stop", id });
      pool.release(workerKey, idleMs);
    },
  };
}

/** What a worker's jobs do: given what one is started with, gives what runs its batches. */
export type JobSetup = (data: unknown) => (batch: unknown) => { data: unknown; transfer: Transferable[] };

/**
 * Run the jobs this worker is sent. `listen` is given what takes each message, and
 * `send` posts one back: the two halves of the worker's own messaging.
 */
export function runJobs(
  setup: JobSetup,
  listen: (receive: (message: unknown) => void) => void,
  send: (reply: unknown, transfer: Transferable[]) => void,
): void {
  const jobs = new Map<string, ReturnType<JobSetup>>();
  const answer = (reply: JobReply, transfer: Transferable[] = []): void => send(reply, transfer);
  listen((raw) => {
    const message = raw as JobMessage, { id } = message;
    try {
      if (message.type === "start") jobs.set(id, setup(message.data));
      else if (message.type === "stop") jobs.delete(id);
      else {
        const result = jobs.get(id)?.(message.data);
        if (result) answer({ id, data: result.data }, result.transfer);
      }
    } catch (error) {
      jobs.delete(id);
      answer({ id, error: error instanceof Error ? error.stack ?? error.message : String(error) });
    }
  });
}
