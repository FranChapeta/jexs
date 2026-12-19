import { Node, childContext, type Context } from "./Node.js";
import { runStepsDetached } from "../Resolver.js";
import type { JexsNodeSchema, JexsMethodSchema, JexsPropertySchema, Methods, Options, Step } from "../schema.js";

const TIMER_ID = {
  type: "string",
  required: true,
  description: "The timer's name, unique among this resolver's timers; `stop`, `pause` and `resume` find it by this.",
} as const satisfies JexsPropertySchema;

// `start` takes the timer's inputs; stop/pause/resume take only `id`, and inherit
// the method's `output: "null"`.
const LIFECYCLE_OPS: Record<string, JexsMethodSchema> = {
  stop:   { output: "boolean", markdownDescription: "Stops the timer and clears its state.", outputDescription: "`true` if a timer by that id was running, otherwise `false`." },
  pause:  { output: "null", markdownDescription: "Pauses the timer; its state is kept so `resume` continues where it left off. An unknown id is an error." },
  resume: { output: "null", markdownDescription: "Resumes a paused timer. An unknown id is an error." },
};

// ─── Shared state ───────────────────────────────────────────────────────────

interface TimerState {
  id: string;
  intervalMs: number;
  steps: unknown;
  context: Context;
  /** The originating step, so a deferred failure can honor its `$catch`. */
  def: Record<string, unknown>;
  detach: boolean;
  timerId: ReturnType<typeof setTimeout> | null;
  count: number;
  startTime: number;
  lastTime: number;
  paused: boolean;
  pausedAt: number | null;
  pausedTotal: number;
  registry: Map<string, TimerState>;
}

/** A resolver's timers, by id. */
type Timers = Map<string, TimerState>;

// ─── TimerNode ──────────────────────────────────────────────────────────────

const schema = {
    interval: {
      type: "string",
      enum: [
        "start",
        "stop",
        "pause",
        "resume",
      ],
      output: "null",
      markdownDescription: "Repeats steps at a fixed interval, compensating for drift, from a frame loop (`rate: 16`) to a scheduled task (`every: \"5m\"`). Each run waits for the last one's steps unless `detach` is set. Each run has a scope of its own, holding `count` (runs so far, this one included), `dt` (milliseconds since the last run), `elapsed` (milliseconds since start, pauses excluded) and `lastRun` (the run's time, in Unix milliseconds). A run reads the caller's variables as they are when it runs, so it sees what a handler changes after the timer started; a write that later runs or the caller read needs `$bubble`.",
      examples: [
        "{ \"$interval\": \"start\", \"id\": \"poll\", \"every\": \"30s\", \"do\": [{ \"$fetch\": \"/api/status\" }] }",
        "{ \"$interval\": \"start\", \"id\": \"game\", \"rate\": 16, \"detach\": true, \"do\": [{ \"$var\": \"dt\" }] }",
      ],
      siblings: {
        id: TIMER_ID,
      },
      variants: {
        start: {
          output: "string",
          markdownDescription: "Begins the timer, returning its `id`. Give its period with `every` or `rate`. The `do` steps run in the background, so their values are not returned here.",
          // The period is `every` or `rate`, each a variant selected by its presence,
          // and exactly one of them is given.
          requireVariant: true,
          exclusive: true,
          variants: {
            every: {
              type: "string",
              pattern: "^\\d+(\\.\\d+)?\\s*(ms|s|m|h|d)$",
              description: "Time between runs as a duration: `\"500ms\"`, `\"30s\"`, `\"5m\"`, `\"1h\"`, `\"1d\"`. Give this or `rate`.",
            },
            rate: {
              type: "number",
              description: "Time between runs in milliseconds, e.g. `16` for about 60 runs per second. Give this or `every`.",
            },
          },
          siblings: {
            detach: {
              type: "boolean",
              description: "Start each run on schedule without waiting for the previous run's steps to finish (default `false`).",
            },
            do: {
              steps: true,
              required: true,
              description: "Steps to run each time. An array runs as a sequence; a single expression is run on its own.",
            },
          },
        },
        ...LIFECYCLE_OPS,
      },
    },
    sleep: {
      type: "number",
      output: "null",
      markdownDescription: "Pauses execution for the given number of milliseconds.",
      outputDescription: "Always `null`, after the delay elapses (a value ≤ 0 resolves immediately).",
      examples: [
        "{ \"$sleep\": 500 }",
      ],
    },
} as const satisfies JexsNodeSchema;

export class TimerNode extends Node implements Methods<typeof schema> {
  static schema = schema;

  /** This resolver's timers, by id. */
  readonly timers: Timers = new Map();

  // Timers outlive their resolver unless stopped, so they end with it.
  dispose(): void {
    for (const s of this.timers.values()) { if (s.timerId != null) clearTimeout(s.timerId); }
    this.timers.clear();
  }

  sleep(delay: number): null | Promise<null> {
    if (delay <= 0) return null;
    return new Promise<null>(r => setTimeout(r, delay)).then(() => null);
  }

  interval(action: "start" | "stop" | "pause" | "resume", options: Options<typeof schema.interval>, context: Context, step: Step): string | boolean | null {
    switch (action) {
      case "start": return start(options, step, context, this.timers);
      case "stop": return stop(options.id, this.timers);
      case "pause": return pause(options.id, this.timers);
      case "resume": return resume(options.id, this.timers);
    }
  }
}

/** A timer's `id`, which every op needs: an empty one would name every unnamed timer alike. */
function timerId(id: string): string {
  if (id === "") throw new Error("$interval needs an `id`");
  return id;
}

// ─── stop / pause / resume ──────────────────────────────────────────────────

/** A timer that `pause` or `resume` acts on, which must be running. */
function running(registry: Map<string, TimerState>, raw: string, op: string): TimerState {
  const id = timerId(raw);
  const state = registry.get(id);
  if (!state) throw new Error(`$interval ${op}: no timer "${id}" is running`);
  return state;
}

/** Stopping is a removal, so a timer that is not running is reported, not an error. */
function stop(raw: string, registry: Map<string, TimerState>): boolean {
  const id = timerId(raw);
  const state = registry.get(id);
  if (!state) return false;
  if (state.timerId != null) clearTimeout(state.timerId);
  registry.delete(id);
  return true;
}

function pause(raw: string, registry: Map<string, TimerState>): null {
  const state = running(registry, raw, "pause");
  if (state.paused) return null;
  state.paused = true;
  state.pausedAt = Date.now();
  return null;
}

function resume(raw: string, registry: Map<string, TimerState>): null {
  const state = running(registry, raw, "resume");
  if (!state.paused) return null;
  if (state.pausedAt != null) state.pausedTotal += Date.now() - state.pausedAt;
  state.paused = false;
  state.pausedAt = null;
  state.lastTime = Date.now();
  return null;
}

// ─── start: a compensating setTimeout loop ──────────────────────────────────

const MULTIPLIERS: Record<string, number> = {
  ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000,
};

/** Parse a human-readable interval like "5m", "1h", "30s" to milliseconds. */
function parseInterval(value: string): number {
  const match = value.match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/);
  if (!match) throw new Error(`Invalid interval: "${value}"`);
  return Math.round(parseFloat(match[1]) * MULTIPLIERS[match[2]]);
}

/** The time between runs in milliseconds, from exactly one of `every` (a duration) and `rate` (ms). */
function parsePeriod(every: string | undefined, rate: number | undefined): number {
  if (every !== undefined && rate !== undefined) throw new Error("interval takes `every` or `rate`, not both");
  if (every !== undefined) return parseInterval(every);
  if (rate !== undefined) {
    if (!(rate > 0)) throw new Error(`interval rate must be a positive number of milliseconds, not ${JSON.stringify(rate)}`);
    return rate;
  }
  throw new Error("interval needs `every` or `rate`");
}

// No steps would make a timer that runs forever doing nothing, which looks like a
// hung app rather than a mistake, so the schema requires `do` with `start`.
function start(
  options: { id: string; every?: string; rate?: number; detach?: boolean; do?: unknown },
  step: Readonly<Record<string, unknown>>,
  context: Context,
  registry: Timers,
): string {
  const id = timerId(options.id);
  const intervalMs = parsePeriod(options.every, options.rate);

  const prev = registry.get(id);
  if (prev?.timerId != null) clearTimeout(prev.timerId);

  const now = Date.now();
  const state: TimerState = {
    id, intervalMs, steps: options.do, context, def: step, detach: options.detach === true,
    timerId: null, count: 0, startTime: now, lastTime: now,
    paused: false, pausedAt: null, pausedTotal: 0, registry,
  };

  registry.set(id, state);
  schedule(state);
  return id;
}

function schedule(state: TimerState): void {
  const now = Date.now();
  const drift = now - state.lastTime - state.intervalMs;
  const delay = Math.max(0, state.intervalMs - (drift > 0 ? drift : 0));

  state.timerId = setTimeout(() => {
    if (state.registry.get(state.id) !== state) return;

    if (state.paused) {
      schedule(state);
      return;
    }

    const now = Date.now();
    const scope = childContext(state.context, {
      count: ++state.count,
      dt: now - state.lastTime,
      elapsed: now - state.startTime - state.pausedTotal,
      lastRun: now,
    });
    state.lastTime = now;

    const run = runStepsDetached(state.steps, scope, { step: state.def, logAs: `[interval] Error in "${state.id}":` });
    if (state.detach) {
      // Fire-and-forget: the next run is scheduled without waiting for this one.
      schedule(state);
      return;
    }
    run.finally(() => {
      if (state.registry.get(state.id) === state) schedule(state);
    });
  }, delay);
}
