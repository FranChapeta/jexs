import { test } from "node:test";
import assert from "node:assert/strict";
import { createResolver, coreNodes, runOnWorker, runWorkerRuntime, runJobs, startJob, WorkerNode, type TaskWorkerLike, type WorkerLike, type JobSetup } from "../src/index.js";

/** A stand-in worker: answers each request with `"ok"` unless told to hang. */
function stubWorkers(hang = false) {
  const made: Array<TaskWorkerLike & { terminated: boolean }> = [];
  const make = (): TaskWorkerLike => {
    const w: TaskWorkerLike & { terminated: boolean } = {
      onmessage: null,
      terminated: false,
      postMessage(msg) {
        if (hang) return;
        const { rid } = msg as { rid: number };
        queueMicrotask(() => w.onmessage?.({ data: { rid, result: "ok" } }));
      },
      terminate() { w.terminated = true; },
    };
    made.push(w);
    return w;
  };
  return { made, make };
}

// A thread belongs to the resolver that started it, so the same name in two
// resolvers is two workers, and destroying one resolver ends only its own.
test("two resolvers' threads of the same name are separate workers", async () => {
  const workers = stubWorkers();
  const a = createResolver([...coreNodes(), new WorkerNode(workers.make)]);
  const b = createResolver([...coreNodes(), new WorkerNode(workers.make)]);
  try {
    assert.equal(await a({ $thread: "jobs", idle: 1000, do: [] }, {}), "ok");
    assert.equal(await b({ $thread: "jobs", idle: 1000, do: [] }, {}), "ok");
    assert.equal(workers.made.length, 2);
  } finally {
    a.destroy();
    b.destroy();
  }
});

test("destroying the resolver ends its threads and fails their pending calls", async () => {
  const workers = stubWorkers(true);
  const r = createResolver([...coreNodes(), new WorkerNode(workers.make)]);
  const pending = Promise.resolve(r({ $thread: "slow", do: [] }, {}));
  r.destroy();
  await assert.rejects(pending, /its resolver was destroyed/);
  assert.equal(workers.made[0].terminated, true);
});

test("a job's worker stays warm for the idle window its last stop asks for", async () => {
  const { made, make } = stubWorkers(true), start = (id: string) => startJob(make, "idle-test", id, null, { done() {}, failed() {} });

  start("a").stop(30);
  const second = start("b");
  assert.equal(made.length, 1, "a job started within the window reuses the worker");

  second.stop(30);
  await new Promise(done => setTimeout(done, 10));
  assert.equal(made[0].terminated, false, "still warm inside the window");
  await new Promise(done => setTimeout(done, 40));
  assert.equal(made[0].terminated, true, "reaped once the window passed");

  start("c").stop();
  assert.equal(made[1].terminated, true, "no window: reaped at once");
});

/** A worker that runs its jobs on this thread, once what sent them is done. */
function localWorker(setup: JobSetup): TaskWorkerLike {
  let receive: (message: unknown) => void = () => {};
  const worker: TaskWorkerLike = {
    onmessage: null,
    postMessage: (message, transfer) => { const data = structuredClone(message, { transfer }); queueMicrotask(() => receive(data)); },
    terminate() {},
  };
  runJobs(setup, (handler) => { receive = handler; }, (reply, transfer) => {
    const data = structuredClone(reply, { transfer });
    queueMicrotask(() => worker.onmessage?.({ data }));
  });
  return worker;
}

test("a worker over shared memory steps its units, one batch at a time", async (t) => {
  if (typeof SharedArrayBuffer === "undefined") return t.skip("no SharedArrayBuffer");
  let receive: WorkerLike["postMessage"] = () => {};
  runWorkerRuntime((bufs) => {
    const view = bufs as Int32Array;
    return (count) => { view[0] += count; };
  }, (handler) => { receive = handler; });
  const sum = new Int32Array(new SharedArrayBuffer(4));
  const unit = runOnWorker(() => ({ postMessage: (msg) => receive(msg), terminate() {} }), "shared-test", "a", sum);
  assert.deepEqual(unit.step(3), { committed: 3 });
  assert.deepEqual(unit.step(4), { committed: 0 }, "still busy");
  await new Promise(done => setTimeout(done, 20));
  assert.equal(sum[0], 3);
  assert.equal(unit.isBusy(), false);
  unit.stop();
});

test("jobs on one worker keep to themselves, and one that fails ends alone", async () => {
  const make = () => localWorker((start) => {
    let sum = Number(start);
    return (batch) => {
      if (batch === "bad") throw new Error("not a number");
      return { data: sum += Number(batch), transfer: [] };
    };
  });
  const heard: string[] = [];
  const start = (id: string, from: number) => startJob(make, "jobs-test", id, from, {
    done: (data) => { heard.push(`${id} ${data}`); },
    failed: (why) => { heard.push(`${id} ${why.split("\n")[0]}`); },
  });
  const a = start("a", 10), b = start("b", 100);
  a.run(1); b.run("bad"); a.run(2); b.run(3);
  await new Promise(done => setTimeout(done, 10));
  assert.deepEqual(heard.sort(), ["a 11", "a 13", "b Error: not a number"]);
  a.run(5);
  a.stop();
  a.stop();
  await new Promise(done => setTimeout(done, 10));
  assert.equal(heard.length, 3, "a job that was stopped hears nothing more");
  b.stop();
});

test("a worker that can't run tells all its jobs", () => {
  const { made, make } = stubWorkers(true), heard: string[] = [];
  const jobs = ["a", "b"].map(id => startJob(make, "broken-test", id, null, { done() {}, failed: (why) => { heard.push(`${id} ${why}`); } }));
  made[0].onerror?.(new Error("no such file"));
  assert.deepEqual(heard, ["a no such file", "b no such file"]);
  for (const job of jobs) job.stop();
  assert.equal(made[0].terminated, true);
});
