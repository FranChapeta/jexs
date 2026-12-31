import { Context, Node, childContext, ALLOWED_OPS } from "./nodes/Node.js";
import { isHttpError } from "./errors.js";
import { isObject } from "./helpers.js";
import { type Plan, buildPlan } from "./inputs.js";
import { compileTemplate } from "./compile.js";
import type { Run, StepCompiler } from "./schema.js";

export type ResolverFn = (value: unknown, context: Context) => unknown;

/**
 * A live view of every key a resolver can dispatch. Reads the maps on access
 * rather than copying, because the set moves: `registerLazy` seeds lazy keys at
 * boot and the lazy path migrates them into the key map as modules load, while
 * `register` can add more at any point. Anything that caches it is wrong by
 * construction.
 */
export interface ResolverKeys {
  has(key: string): boolean;
  readonly size: number;
  toArray(): string[];
  [Symbol.iterator](): IterableIterator<string>;
}

/**
 * What `createResolver` hands back: the entry point, plus the API for the
 * dispatch table it carries.
 *
 * Calling it runs a template in a context, the way a template file is read: an
 * array runs as steps (the last step's value is the result), anything else
 * resolves as one expression. The context is attached to this resolver first;
 * inside a flow, nodes use the free `resolve` / `runSteps` / … functions, which
 * find the resolver on the context.
 */
export interface Resolver extends ResolverFn {
  readonly keys: ResolverKeys;
  /** Subscribe to key additions. Returns an unsubscribe. */
  onKeysChange(cb: (added: readonly string[]) => void): () => void;
  /** Add a node. Keys already claimed are left alone (first registration wins). */
  registerNode(node: Node): void;
  /** Register keys that load a module the first time one is encountered. The
   *  loader is handed this resolver, so it registers into the right one. */
  registerLazy(keys: string[], loader: (resolver: Resolver) => void | Promise<void>): void;
  /** The node registered for a key, if any. */
  getNode(key: string): Node | undefined;
  /**
   * Drop what a template compiled to, after editing it from JavaScript: it
   * compiles anew the next time it runs. An edit made in steps does this itself.
   * Only the object given is forgotten, so forget the template that is run, or
   * each object between it and the edited one.
   */
  forget(template: object): void;
  /** Whether this resolver has been torn down. */
  readonly destroyed: boolean;
  /** Tear down: dispose every node registered here. */
  destroy(): void;
}

/**
 * The same object as {@link Resolver}, with the dispatch state it carries.
 *
 * Resolvers are ordinary objects and any number of them can run at once, even in
 * one realm. A node method receives only its values and the context, and calls
 * the module-scope `resolve()` with no handle to reach for, so the running
 * resolver is found on the CONTEXT: `createResolver`'s entry points stamp it
 * under `RESOLVER`, and derived scopes inherit it because the key is an
 * ENUMERABLE symbol, which object spread and `childContext` both copy. `JSON`
 * and `structuredClone` drop symbols, so a context crossing to a worker never
 * drags a resolver with it.
 *
 * These fields live on the resolver itself rather than in a separate state record
 * it points back at: the resolver has to be a callable function (so it cannot
 * hold private class fields), and one object is simpler than two objects with a
 * back-reference.
 */
export interface ResolverImpl extends Resolver {
  /**
   * What each op key runs, under its key as a step spells it (`"$concat"`), so
   * dispatch looks up the template's own key. The bare names are for the public
   * API (`keys`, `getNode`, `registerLazy`).
   */
  keyMap: Map<string, MethodEntry>;
  /** Lazy module loading: op key (`"$concat"`) → loader, loaded once then removed. */
  lazyMap: Map<string, Loader>;
  pendingLoads: Map<Loader, Promise<void>>;
  keyListeners: Set<(added: readonly string[]) => void>;
  logger: Logger;
  /**
   * Every node registered here, including ones that lost first-wins on all of
   * their keys and so never entered `keyMap`. Teardown walks this, not `keyMap`,
   * so a node that owns resources still gets disposed.
   */
  nodes: Set<Node>;
  /** Backs the public read-only `destroyed`. */
  torndown: boolean;
  /** `validate: "all"`: every result is checked against its op's schema too. */
  checkOutputs: boolean;
  /** Whether a template run again keeps its compiled form (see `execute`). */
  compiles: boolean;
  /**
   * Whether a scope limiting its ops (`ALLOWED_OPS`) has been made here, so
   * templates compile with each call checking its op against it (see
   * `restrict`). Never reset: a limited scope's steps can run long after the
   * step that made it (a timer's, a handler's), and until one exists the check
   * would find nothing.
   */
  restricts: boolean;
  /** Each template run as steps here: `RAN_ONCE` after its first run, then its compiled form. */
  stepRuns: WeakMap<object, Run | typeof RAN_ONCE>;
  /** The same, for a value resolved here. */
  valueRuns: WeakMap<object, Run | typeof RAN_ONCE>;
}

type Loader = (resolver: Resolver) => void | Promise<void>;

/** What a step's op key dispatches to: a node method, called with the step's
 *  values as its op's plan reads them, or handed the step to compile. */
export interface MethodEntry {
  /** The op's bare name, which `ALLOWED_OPS` lists. */
  op: string;
  /** `this` for the method. */
  node: Node;
  fn: Function;
  plan: Plan;
}

/**
 * Where a context records the resolver it is running in.
 *
 * A derived scope (`childContext`, `boundaryContext`) reads it through its
 * prototype, and it is ENUMERABLE so a plain spread `{ ...context }` copies it
 * too: either way the scope runs in its parent's resolver without a single call
 * site having to thread it.
 *
 * Symbol-keyed so templates cannot reach it: `var` reads string paths, and
 * `Object.keys` never lists symbols.
 */
const RESOLVER = Symbol("jexs.resolver");

interface Resolved extends Context {
  [RESOLVER]?: ResolverImpl;
}

/** Record `self` on a context, unless it already belongs to another resolver. */
function adopt<T extends Context>(self: ResolverImpl, context: T): T {
  const owner = (context as Resolved)[RESOLVER];
  if (owner === self) return context;
  if (owner !== undefined) {
    throw new Error(
      "This context is already running in another resolver. A context is one " +
      "flow and a flow belongs to one resolver, so pass a fresh context (or a " +
      "childContext of one already running here) rather than sharing a live one.",
    );
  }
  // Assigned, not defineProperty'd: it has to be enumerable so spreads carry it.
  (context as Resolved)[RESOLVER] = self;
  if (context[ALLOWED_OPS] !== undefined) restrict(self);
  return context;
}

/** Mark that a scope limiting its ops is made in `context`'s resolver, so its
 *  calls check them from now on: what `$runVar`'s `allow` does before running. */
export function restrictOps(context: Context): void {
  restrict(getEngine(context));
}

/**
 * Have every call check its op against its scope's allowed ops from now on.
 * Until a limited scope exists no call needs the check, so none is compiled
 * with it; what was compiled without it is dropped, to compile anew with it.
 */
function restrict(self: ResolverImpl): void {
  if (self.restricts) return;
  self.restricts = true;
  self.stepRuns = new WeakMap();
  self.valueRuns = new WeakMap();
}

/** The resolver a context is running in. Throws if it has never been adopted. */
function getEngine(context: Context): ResolverImpl {
  const self = (context as Resolved)[RESOLVER];
  if (self === undefined) {
    throw new Error(
      "No resolver for this context. Resolve through a resolver at least once " +
      "(call the resolver with it), derive it from a scope that already has " +
      "one (childContext, boundaryContext, or a plain spread), or pass it as createResolver's " +
      "`context` option.",
    );
  }
  return self;
}

/** `getEngine`, as public API: the resolver a context is running in. */
export const getResolver: (context: Context) => Resolver = getEngine;

/**
 * Global step keys handled by the resolver machinery, not by nodes: `$as`,
 * `$catch`, `$then` and `$bubble` (a modifier on `$as`) are applied where a step
 * dispatches, and `$return` by `runSteps`. They must never be resolved as a
 * node method's values.
 *
 * Exported because ProxyNode strips them before forwarding a call (the remote
 * side is only a value producer, and these are applied in the calling thread),
 * and because a host filtering IPC calls must not mistake `$as` or `$catch` for an
 * op. `GLOBAL_KEY_DOCS` in schema-gen describes the same five for autocomplete;
 * a test asserts the two cannot drift apart.
 */
export const GLOBAL_KEYS: ReadonlySet<string> = new Set(["as", "return", "catch", "bubble", "then"]);

/** A key the resolver owns is written with this prefix: `{ "$concat": [...] }`
 *  dispatches on `concat`, and `$as`/`$then`/`$catch`/`$return`/`$bubble` are the
 *  global step keys. Every other key is a sibling or data, never dispatched. */
export const KEY_PREFIX = "$";

/** `GLOBAL_KEYS` as a step spells them, for matching a template's keys as they are. */
export const GLOBAL_STEP_KEYS: ReadonlySet<string> = new Set([...GLOBAL_KEYS].map(key => KEY_PREFIX + key));

/** The resolver-owned name in `key` (`"$concat"` → `"concat"`), or null for any other key. */
export function ownedKey(key: string): string | null {
  return isOwnedKey(key) ? key.slice(1) : null;
}

/** Whether the resolver owns `key`, without building its bare name. */
export function isOwnedKey(key: string): boolean {
  return key.charCodeAt(0) === 36 /* $ */;
}

/** An object with a `$` key: a step the resolver acts on. An object without one
 *  is data, whose values are resolved but which never dispatches itself. */
export function isStep(value: unknown): value is Record<string, unknown> {
  return isObject(value) && Object.keys(value).some(isOwnedKey);
}

/**
 * A key view bound to one resolver's state. Lazy keys count too: an unloaded
 * module is still something this resolver can dispatch.
 */
function makeKeysView(self: ResolverImpl): ResolverKeys {
  const union = (): Set<string> => {
    const out = new Set<string>();
    for (const key of self.keyMap.keys()) out.add(key.slice(KEY_PREFIX.length));
    for (const key of self.lazyMap.keys()) out.add(key.slice(KEY_PREFIX.length));
    return out;
  };
  return {
    has: (op) => self.keyMap.has(KEY_PREFIX + op) || self.lazyMap.has(KEY_PREFIX + op),
    get size() { return union().size; },
    toArray: () => [...union()],
    [Symbol.iterator]: () => union().values(),
  };
}

/** A listener must never break a registration, so failures are swallowed. */
function announceKeys(self: ResolverImpl, added: string[]): void {
  if (added.length === 0) return;
  for (const cb of self.keyListeners) {
    try { cb(added); } catch { /* best-effort */ }
  }
}

/** Each method's plan, read from its class's schema once, whichever resolvers run it. */
const plans = new WeakMap<Function, Plan>();

function getPlan(op: string, fn: Function, cls: typeof Node): Plan {
  let plan = plans.get(fn);
  if (plan === undefined) {
    const method = cls.schema[op];
    if (method === undefined) throw new Error(`${cls.name} has a method "${op}" its schema does not declare`);
    const common = cls.commonSiblings;
    const schema = common === undefined ? method : { ...method, siblings: { ...common, ...method.siblings } };
    plans.set(fn, plan = buildPlan(op, schema, cls.schemaDefs));
  }
  return plan;
}

/** An op a node compiles through its `compileOp`, as an op with `compile: true` that declares nothing. */
function compiledOp(op: string, node: Node, compileOp: NonNullable<Node["compileOp"]>): MethodEntry {
  return { op, node, fn: (compiler: StepCompiler) => compileOp.call(node, op, compiler), plan: buildPlan(op, { compile: true }, undefined) };
}

function addNode(self: ResolverImpl, node: Node): void {
  self.nodes.add(node);
  const cls = node.constructor as typeof Node;
  const proto: Record<string, unknown> = Object.getPrototypeOf(node);
  const added: string[] = [];
  for (const op of node.handlerKeys ?? []) {
    const key = KEY_PREFIX + op;
    if (self.keyMap.has(key)) continue;
    const method = proto[op];
    if (typeof method === "function") self.keyMap.set(key, { op, node, fn: method, plan: getPlan(op, method, cls) });
    else if (node.compileOp) self.keyMap.set(key, compiledOp(op, node, node.compileOp));
    else throw new Error(`${cls.name} claims "${op}" but has no method for it`);
    added.push(op);
  }
  announceKeys(self, added);
}

function addLazy(self: ResolverImpl, ops: string[], loader: Loader): void {
  const added: string[] = [];
  for (const op of ops) {
    const key = KEY_PREFIX + op;
    if (!self.lazyMap.has(key) && !self.keyMap.has(key)) added.push(op);
    self.lazyMap.set(key, loader);
  }
  announceKeys(self, added);
}

/** Receives the nodes' own messages; see ResolverOptions' `logger`. */
export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string, error?: unknown): void;
}

const consoleLogger: Logger = {
  info: message => console.info(message),
  warn: message => console.warn(message),
  error: (message, error) => (error === undefined ? console.error(message) : console.error(message, error)),
};

/** The logger of the resolver `context` belongs to, or the console for a context
 *  no resolver has seen: an error on its way out must not fail over its logger. */
export function getLogger(context: Context): Logger {
  return (context as Resolved)[RESOLVER]?.logger ?? consoleLogger;
}

/**
 * Run a step's `$catch` array (if present) with `error` bound, else rethrow.
 * Exported so async nodes that handle their own rejection off the normal
 * `resolve` flow (e.g. the fire-and-forget `thread` node) reuse the same
 * `$catch`/`error` semantics.
 */
export function handleError(err: unknown, value: unknown, context: Context): unknown {
  if (isObject(value) && value.$catch !== undefined) {
    // Bound as `error`, so `{ "$var": "error.message" }` reads the message.
    // HTTP errors carry a status; any other thrown/rejected error (e.g. a worker
    // task failure) binds just its message.
    const error = isHttpError(err)
      ? { status: err.status, message: err.message }
      : { message: err instanceof Error ? err.message : String(err) };
    // A node that knows more than its message offers it as further
    // variables of its own (`fetch` hands over `response`), so `error` keeps the
    // one shape everywhere. Bound first, so none of them can displace `error`.
    const bindings = isHttpError(err) ? err.bindings : undefined;
    const catchCtx = childContext(context, { ...bindings, error });
    return runSteps(value.$catch, catchCtx);
  }
  throw err;
}

/**
 * Resolve a value in the given context.
 * Returns the resolved value synchronously, or a Promise if any part of the
 * expression tree is async (e.g. an I/O node).
 *
 * Optional continuation `cont`: if provided, called with the resolved value.
 * On the sync path `cont` is called immediately, no Promise created.
 * On the async path `cont` is chained via .then() on the Promise.
 *
 * A step's `$then` and `$catch` are applied where it dispatches, so they hold
 * for a step at any depth, not only for the value handed in here.
 */
export function resolve(value: unknown, context: Context): unknown;
export function resolve<T>(value: unknown, context: Context, cont: (v: unknown) => T): T | Promise<T>;
export function resolve(value: unknown, context: Context, cont?: (v: unknown) => unknown): unknown {
  const r = execute(getEngine(context), value, context, false);
  return cont ? andThen(r, cont) : r;
}

/**
 * Apply `f` to a value that may still be pending: now if it is ready, else when
 * it settles. For a result that is already resolved, which `resolve` would walk
 * again.
 */
export function andThen<V, T>(v: V | Promise<V>, f: (v: V) => T): T | Promise<T> {
  return v instanceof Promise ? v.then(f) : f(v);
}

/**
 * Run `run(i)` for each `i` below `count`, one after another, handing each
 * result to `take`; `take` returning `true` stops there. Sync-first and flat:
 * runs that finish synchronously go round one loop, so a long one never grows
 * the stack, and the first that waits hands the rest to an async loop, which
 * awaits only the runs that wait.
 */
export function inOrder(count: number, run: (i: number) => unknown, take: (v: unknown, i: number) => boolean | void): void | Promise<void> {
  for (let i = 0; i < count; i++) {
    const v = run(i);
    if (v instanceof Promise) {
      return v.then(async first => {
        if (take(first, i)) return;
        for (let j = i + 1; j < count; j++) {
          const r = run(j);
          if (take(r instanceof Promise ? await r : r, j)) return;
        }
      });
    }
    if (take(v, i)) return;
  }
}

/**
 * Run `run(i)` for each `i` below `count`, at most `limit` at a time, starting
 * the next as one settles, and resolve to the results in index order whatever
 * order they finish in. The first rejection rejects it, and no run starts after
 * it; the runs already under way are left to settle.
 */
export function inParallel(count: number, limit: number, run: (i: number) => unknown): Promise<unknown[]> {
  const results = new Array<unknown>(count);
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && next < count) {
      const i = next++;
      try {
        results[i] = await run(i);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  return Promise.all(Array.from({ length: Math.min(limit, count) }, worker)).then(() => results);
}

/**
 * Resolve multiple values in parallel, sync-first.
 * Mutates the input array in-place (callers must pass a fresh array literal).
 * On the sync path: writes resolved values in-place, calls then(values) directly.
 * On the async path: waits for all async values via Promise.all, then calls then(values).
 */
export function resolveAll<T>(values: unknown[], context: Context, then: (args: unknown[]) => T): T | Promise<T> {
  const self = getEngine(context);
  let pending: Promise<unknown>[] | null = null;
  for (let i = 0; i < values.length; i++) pending = place(values, i, execute(self, values[i], context, false), pending);
  return andThen(settle(pending, values), then);
}

/**
 * `value`, marked as handled if it is a promise, so its rejection can't end a
 * Node process when a value read after it throws before anything awaits it. The
 * promise returned is the same one: whatever awaits it still gets the rejection.
 */
export function held<T>(value: T): T {
  if (value instanceof Promise) value.catch(() => undefined);
  return value;
}

/**
 * Put `value` at `out[at]`, or, when it is a promise, add to `pending` the
 * wait that puts it there once it settles. Returns `pending`, made when needed.
 */
export function place<K extends string | number>(
  out: { [key in K]: unknown }, at: K, value: unknown, pending: Promise<unknown>[] | null,
): Promise<unknown>[] | null {
  if (!(value instanceof Promise)) { out[at] = value; return pending; }
  (pending ??= []).push(held(value.then(v => { out[at] = v; })));
  return pending;
}

/** `out`, once the waits `place` gathered have put their values in it. */
export function settle<T>(pending: Promise<unknown>[] | null, out: T): T | Promise<T> {
  return pending === null ? out : Promise.all(pending).then(() => out);
}

// ── Running a template: compiled, and kept from its second run ──────────────
//
// Every run compiles the template (`compileTemplate`). Run once, what it
// compiles to is dropped: a template made for one run (data that arrived once)
// costs nothing after it. Run a second time, the same object is one the app
// keeps (an event handler, a routine kept in a variable, a timer's steps, a file
// held with `$as`), and its compiled form is kept as long as it lives. A step
// that edits an object in place drops what every object it edits through
// compiled to (`forget`), so a template edited in steps compiles anew.

/** In a resolver's runs, a template run once: compiled, and not kept. */
const RAN_ONCE = 1;

/** Run `value` in `context`: as steps when `asSteps`, else as one value. */
function execute(self: ResolverImpl, value: unknown, context: Context, asSteps: boolean): unknown {
  if (value === null || typeof value !== "object") return value;
  if (!Array.isArray(value)) {
    // A class instance (a Date, a buffer, a DOM node) is a value, not a template.
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
  }
  if (!self.compiles) return compileTemplate(self, value, asSteps).run(context);
  const runs = asSteps ? self.stepRuns : self.valueRuns;
  const known = runs.get(value);
  if (known !== undefined && known !== RAN_ONCE) return known.run(context);
  const compiled = compileTemplate(self, value, asSteps);
  runs.set(value, known === undefined ? RAN_ONCE : compiled);
  return compiled.run(context);
}

/** Drop what `value` compiled to here, as a step edits it in place: it compiles anew the next time it runs. */
export function forget(self: ResolverImpl, value: object): void {
  self.stepRuns.delete(value);
  self.valueRuns.delete(value);
}

/** `forget` in the resolver `context` runs in, if any: for a write through a dot path, which has the context only. */
export function forgetIn(context: Context, value: object): void {
  const self = (context as Resolved)[RESOLVER];
  if (self !== undefined) forget(self, value);
}

/**
 * Run a steps slot: one step, or an array of steps run in order.
 *
 * An array is a sequence, sync-first, yielding the last step's value. A step
 * that resolves to `{ $return: X }` stops the sequence and yields `X`. The
 * wrapper does not propagate to enclosing sequences; to escape more levels, nest
 * it (`{ $return: { $return: X } }`).
 *
 * Anything else is a single expression, not a sequence, so a `{ $return: X }` it
 * resolves to passes through to the sequence around it. That is what lets
 * `{ "$if": …, "then": { "$return": X } }` end the enclosing sequence.
 *
 * Every item of a sequence must be an expression object. A literal item resolves
 * to itself, so it can only ever be a no-op or, as the last one, a value dressed
 * up as a sequence: `["Hello"]` where `"Hello"` was meant.
 */
export function runSteps(steps: unknown, context: Context): unknown {
  return execute(getEngine(context), steps, context, true);
}

/** Run `fn`, sending a synchronous throw or an async rejection to `step`'s `$catch`. */
export function withCatch(fn: () => unknown, step: unknown, context: Context): unknown {
  let r: unknown;
  try {
    r = fn();
  } catch (err) {
    return handleError(err, step, context);
  }
  return r instanceof Promise ? r.catch(err => handleError(err, step, context)) : r;
}

/** What `key` runs once the lazy module declaring it has loaded. */
export function load(self: ResolverImpl, key: string): Promise<MethodEntry> {
  const loader = self.lazyMap.get(key);
  if (!loader) throw new Error(`Unknown expression "${key}".`);
  let pending = self.pendingLoads.get(loader);
  if (!pending) {
    pending = Promise.resolve(loader(self)).catch((err: unknown) => {
      self.pendingLoads.delete(loader);
      throw err;
    });
    self.pendingLoads.set(loader, pending);
  }
  return pending.then(() => {
    for (const [lazyKey, fn] of self.lazyMap) { if (fn === loader) self.lazyMap.delete(lazyKey); }
    const loaded = self.keyMap.get(key);
    if (!loaded) throw new Error(`Unknown expression "${key}": its module loaded without registering it.`);
    return loaded;
  });
}

/** How `runStepsDetached` handles an error. */
export interface DetachedOptions {
  /** The step whose `$catch` handles an error. */
  step?: unknown;
  /** Log an unhandled error under this label instead of rejecting. */
  logAs?: string;
}

/**
 * Run steps from a deferred callback (a timer tick, a socket message, a menu
 * click, an OS event) where `resolve` has long since returned and the resolver
 * is no longer wrapped around the call.
 *
 * The steps start synchronously, on the caller's stack; only the outcome comes
 * back as a promise. An error goes to the `$catch` of `step`, the step the
 * callback was declared on, when it has one. One that nothing handled rejects
 * the promise, or, given `logAs`, goes to the resolver's logger under it and the
 * promise resolves to `undefined`, since a callback has nobody left to hand it to.
 */
export async function runStepsDetached(steps: unknown, context: Context, options: DetachedOptions = {}): Promise<unknown> {
  try {
    return await withCatch(() => runSteps(steps, context), options.step ?? null, context);
  } catch (err) {
    if (options.logAs === undefined) throw err;
    getLogger(context).error(options.logAs, err);
    return undefined;
  }
}

export interface ResolverOptions {
  /**
   * Where the nodes' own messages go: a connection opened, a port bound, an
   * error caught where nothing can throw it to. Defaults to the console.
   */
  logger?: Logger;
  /**
   * The root context this resolver runs in.
   *
   * Only needed for a long-lived scope handed to detached callbacks BEFORE
   * anything resolves in it (the browser's `pageContext`, whose DOM event
   * handlers run steps against it). Everything else is covered without it: a
   * context arriving from outside (a worker message, an HTTP request, a call to
   * the resolver) is attached by the entry point it arrives at, and a
   * derived scope inherits through `childContext` or a plain spread.
   */
  context?: Context;
  /**
   * What is checked against the nodes' schemas. `"inputs"` (the default):
   * every step's values, coerced to their declared types. `"all"`: also each
   * result, and an array value's items, which catches a method returning what
   * its schema does not say, that an op its schema marks `pure` neither
   * writes its scope nor keeps it, and that one it does not mark `edits`
   * changes no array or object it is handed; for tests and development.
   */
  validate?: "inputs" | "all";
  /**
   * `false` compiles a template anew on every run, rather than keeping what it
   * compiles to from its second run. For an app that edits its templates from
   * JavaScript and would rather not call `forget`, or one short of memory.
   */
  compile?: boolean;
}

/**
 * Build a resolver over nodes. A node's state lives on its instance, so build
 * fresh nodes per resolver rather than sharing one array; sharing an instance
 * simply shares its state.
 */
export function createResolver(nodes: readonly Node[], options?: ResolverOptions): Resolver {
  // The resolver IS the callable, and the one place a flow is bound to a
  // resolver: it attaches the context, then runs the template. It closes over
  // itself, which is safe because the body only runs once the binding is
  // initialized. Attaching is idempotent, so re-entering an already-attached
  // context costs a property compare.
  const self = ((template: unknown, context: Context) =>
    runSteps(template, adopt(self, context))) as ResolverImpl;

  self.keyMap = new Map<string, MethodEntry>();
  self.lazyMap = new Map<string, Loader>();
  self.pendingLoads = new Map<Loader, Promise<void>>();
  self.keyListeners = new Set();
  self.logger = options?.logger ?? consoleLogger;
  self.nodes = new Set<Node>();
  self.torndown = false;
  self.checkOutputs = options?.validate === "all";
  self.compiles = options?.compile !== false;
  self.restricts = false;
  self.stepRuns = new WeakMap();
  self.valueRuns = new WeakMap();

  Object.defineProperties(self, {
    keys: { value: makeKeysView(self) },
    destroyed: { get: () => self.torndown },
  });

  self.onKeysChange = (cb) => {
    self.keyListeners.add(cb);
    return () => { self.keyListeners.delete(cb); };
  };
  self.registerNode = (node) => addNode(self, node);
  self.registerLazy = (keys, loader) => addLazy(self, keys, loader);
  self.getNode = (op) => self.keyMap.get(KEY_PREFIX + op)?.node;
  self.forget = (template) => forget(self, template);
  // Idempotent, and it does NOT touch any other resolver: one resolver's teardown
  // leaving another's timers and connections running is the whole point.
  self.destroy = () => {
    if (self.torndown) return;
    self.torndown = true;
    for (const node of self.nodes) {
      if (!node.dispose) continue;
      try { node.dispose(); } catch { /* best-effort */ }
    }
    self.keyListeners.clear();
    // keyMap/lazyMap are deliberately kept, so a destroyed resolver's `keys` view
    // still reports what it had rather than going silently empty.
  };

  for (const node of nodes) addNode(self, node);
  if (options?.context) adopt(self, options.context);

  return self;
}
