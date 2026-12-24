/**
 * Compiling a template: how every template runs.
 *
 * A template is compiled in one pass into a tree of runs (`Run`): small class
 * instances, each holding what its part of the template needs and sharing its
 * `run` with every part of its kind, which costs far less than closures over the
 * same values. What each op's schema asks of its values is read once per op (its
 * `Plan`): a value written out is coerced and checked as the template compiles,
 * one an expression gives is checked by its slot's checker as it arrives.
 * Literal data is folded, so a run only copies it. An op that compiles itself
 * (`compile: true`: a branch, a loop) is handed its step's parts compiled, so
 * what it runs is their compiled form directly.
 */

import { ALLOWED_OPS, Node, childContext, type Context } from "./nodes/Node.js";
import { isObject, isPrototypeKey, setOwn, splitPath, toBooleanValue } from "./helpers.js";
import {
  type At, type Check, type Checker, type Plan, type Slot, arityError, checkGate, checkOutput, checker, coerce, isNothing, whenMissing,
} from "./inputs.js";
import type { Run, StepCompiler } from "./schema.js";
import {
  type MethodEntry, type ResolverImpl,
  GLOBAL_STEP_KEYS, KEY_PREFIX, andThen, forget, handleError, held, isOwnedKey, load, place, resolveAll, runSteps, settle, withCatch,
} from "./Resolver.js";

const NO_OPTIONS: Readonly<Record<string, unknown>> = Object.freeze({});

/**
 * A step's one `$` op key and how many global keys ride with it (`$return`
 * included), or null for plain data. Nothing else is ever dispatched, so an
 * object without an op is data, whatever its keys are called. The global keys
 * mean nothing on their own, except `$return`, which is the value a sequence
 * yields rather than a step.
 */
function scanStep(obj: Record<string, unknown>, keys: readonly string[]): { op: string; globals: number } | null {
  let op: string | null = null;
  let global: string | null = null;
  let globals = 0;
  for (const key of keys) {
    if (!isOwnedKey(key)) continue;
    if (GLOBAL_STEP_KEYS.has(key)) { globals++; if (key !== "$return") global = key; continue; }
    if (op !== null) throw new Error(`A step dispatches on one op, but this one names both "${op}" and "${key}".`);
    op = key;
  }
  if (op !== null) return { op, globals };
  if (global !== null) throw new Error(`A step needs an op: "${global}" does nothing on its own, in ${JSON.stringify(obj)}.`);
  return null;
}

/** Run `runs` from `from` in order, yielding the last one's value or a
 *  `$return`'s. A loop rather than recursion: synchronous steps run without
 *  growing the stack, and only an async step hands the rest to its promise. */
function runSequence(runs: readonly Run[], context: Context, from = 0): unknown {
  const n = runs.length;
  let v: unknown;
  for (let i = from; i < n; i++) {
    v = runs[i].run(context);
    if (v instanceof Promise) {
      const next = i + 1;
      return v.then(r => (isReturn(r) ? r.$return : next < n ? runSequence(runs, context, next) : r));
    }
    if (isReturn(v)) return v.$return;
  }
  return v;
}

function isReturn(value: unknown): value is { $return: unknown } {
  return isObject(value) && "$return" in value;
}

function notAStep(step: unknown): Error {
  return new Error(`A step must be an expression object, got ${step === null ? "null" : typeof step}: ${JSON.stringify(step)}`);
}

// ── The runs ───────────────────────────────────────────────────────────────

/** A value that is the same on every run. */
class Constant<T> implements Run<T> {
  constructor(private readonly value: T) {}
  run(): T {
    return this.value;
  }
}

/** A step that failed to compile: it throws that failure when it runs. */
class Failing implements Run {
  constructor(private readonly error: unknown) {}
  run(): never {
    throw this.error;
  }
}

/** Steps run in order (see `runSequence`). */
class Sequence implements Run {
  constructor(private readonly runs: readonly Run[]) {}
  run(context: Context): unknown {
    return runSequence(this.runs, context);
  }
}

/**
 * Literal data with a step inside. Its compiled items (`Piece`s, which check
 * nothing) are kept as two lists rather than an object each: what makes each
 * item, or null where `values` holds it.
 */
abstract class Built implements Run {
  protected readonly gets: readonly (Run | null)[];
  protected readonly values: readonly unknown[];
  constructor(pieces: readonly Arg[]) {
    this.gets = pieces.map(p => p.get);
    this.values = pieces.map(p => (p.get === null ? p.value : undefined));
  }
  abstract run(context: Context): unknown;
}

/** A literal array with a step inside: a new one each run, of its items resolved. */
class BuiltList extends Built {
  run(context: Context): unknown {
    const { gets, values } = this;
    const out = new Array<unknown>(gets.length);
    let pending: Promise<unknown>[] | null = null;
    for (let i = 0; i < gets.length; i++) {
      const get = gets[i];
      pending = place(out, i, get === null ? values[i] : get.run(context), pending);
    }
    return settle(pending, out);
  }
}

/** A literal object without an op, with a step inside: a new one each run, of its values resolved. */
class BuiltRecord extends Built {
  constructor(private readonly keys: readonly string[], pieces: readonly Arg[]) {
    super(pieces);
  }
  run(context: Context): unknown {
    const { keys, gets, values } = this;
    const out: Record<string, unknown> = {};
    let pending: Promise<unknown>[] | null = null;
    for (let i = 0; i < keys.length; i++) {
      const get = gets[i];
      const value = get === null ? values[i] : get.run(context);
      if (value instanceof Promise) {
        (pending ??= []).push(held(value.then(v => { setOwn(out, keys[i], v); })));
      } else {
        setOwn(out, keys[i], value);
      }
    }
    return settle(pending, out);
  }
}

/** Literal data with no plain data nested in it: a new copy each run. */
class Copy implements Run {
  constructor(private readonly master: object) {}
  run(): unknown {
    const { master } = this;
    return Array.isArray(master) ? master.slice() : { ...master };
  }
}

/** Literal data with plain data nested in it, at `nested`: a new copy each run, those copied again. */
class DeepCopy implements Run {
  constructor(private readonly master: object, private readonly nested: readonly (string | number)[], private readonly parts: readonly Run[]) {}
  run(context: Context): unknown {
    const { master, nested, parts } = this;
    if (Array.isArray(master)) {
      const list = master.slice();
      for (let i = 0; i < nested.length; i++) list[nested[i] as number] = parts[i].run(context);
      return list;
    }
    const out: Record<string, unknown> = { ...master };
    for (let i = 0; i < nested.length; i++) out[nested[i]] = parts[i].run(context);
    return out;
  }
}

/** `$then`: the step runs off the caller's stack, and its result goes to the `$then` steps (see `withGlobals`). */
class Detached implements Run {
  constructor(private readonly step: Record<string, unknown>, private readonly call: Run) {}
  run(context: Context): null {
    const { step, call } = this;
    void Promise.resolve()
      .then(() => call.run(context))
      .then(result => runSteps(step.$then, childContext(context, { result })))
      .catch(err => handleError(err, step, context));
    return null;
  }
}

/** `$catch`: a failure of the step runs the `$catch` steps instead. */
class Catching implements Run {
  constructor(private readonly step: Record<string, unknown>, private readonly call: Run) {}
  run(context: Context): unknown {
    return withCatch(() => this.call.run(context), this.step, context);
  }
}

/**
 * The common `$as`, written out and bubbling nowhere, stored without reading
 * the step again. A name with no path and no prototype key is one assignment;
 * a write that fails takes the full path, which says why.
 */
class Storing implements Run {
  private readonly plain: boolean;
  constructor(private readonly as: string, private readonly call: Run) {
    this.plain = !as.includes(".") && !isPrototypeKey(as);
  }
  run(context: Context): unknown {
    const r = this.call.run(context);
    if (r instanceof Promise) return r.then(v => { this.store(context, v); return v; });
    this.store(context, r);
    return r;
  }
  private store(context: Context, v: unknown): void {
    if (this.plain) {
      try {
        context[this.as] = v;
        return;
      } catch { /* read-only here: the full path says why */ }
    }
    Node.setContextValue(context, this.as, v);
  }
}

/** `$as` as an expression, or with `$bubble` (see `storeAs`). */
class StoringAs implements Run {
  constructor(private readonly step: Record<string, unknown>, private readonly call: Run) {}
  run(context: Context): unknown {
    return andThen(this.call.run(context), v => storeAs(this.step, v, context));
  }
}

/** The result, checked against the op's output types (`validate: "all"`). */
class OutputChecked implements Run {
  constructor(private readonly plan: Plan, private readonly call: Run) {}
  run(context: Context): unknown {
    const r = this.call.run(context);
    const { key, output } = this.plan;
    if (output === undefined) return r;
    return r instanceof Promise ? r.then(v => checkOutput(key, output, v)) : checkOutput(key, output, r);
  }
}

/** A run checked against its scope's allowed ops, once a resolver limits them (see `restrict`). */
class Allowed implements Run {
  constructor(private readonly self: ResolverImpl, private readonly op: string, private readonly key: string, private readonly call: Run) {}
  run(context: Context): unknown {
    checkAllowed(this.self, context, this.op, this.key);
    return this.call.run(context);
  }
}

/** A step whose op's module is not loaded yet: it loads on the first run, then compiles. */
class Unloaded implements Run {
  private loaded: Run | null = null;
  constructor(
    private readonly self: ResolverImpl,
    private readonly step: Record<string, unknown>,
    private readonly keys: readonly string[],
    private readonly key: string,
    private readonly globals: number,
  ) {}
  run(context: Context): unknown {
    if (this.loaded !== null) return this.loaded.run(context);
    const { self, key } = this;
    if (self.keyMap.has(key)) return this.compiled().run(context);
    checkAllowed(self, context, key.slice(KEY_PREFIX.length), key);
    return andThen(load(self, key), () => this.compiled().run(context));
  }
  private compiled(): Run {
    if (this.loaded !== null) return this.loaded;
    const entry = this.self.keyMap.get(this.key);
    if (entry === undefined) throw new Error(`Unknown op "${this.key}".`);
    return (this.loaded = compileEntry({ self: this.self, keeps: true, top: false }, entry, this.step, this.keys, this.globals));
  }
}

/**
 * Steps compiled the first time they run, at a template's top level (see
 * `Unit.top`): a branch never taken costs no compiling and no memory.
 */
class Lazy implements Run {
  private compiled: Run | null = null;
  constructor(private readonly self: ResolverImpl, private readonly template: object) {}
  run(context: Context): unknown {
    this.compiled ??= compileSteps({ self: this.self, keeps: false, top: true }, this.template);
    return this.compiled.run(context);
  }
}

/** A slot's value an expression makes, checked as it arrives. */
class CheckedArg implements Run {
  constructor(private readonly get: Run, private readonly check: (v: unknown) => unknown) {}
  run(context: Context): unknown {
    const v = this.get.run(context);
    return v instanceof Promise ? v.then(this.check) : this.check(v);
  }
}

/** Several runs at once, sync-first: their values in order, or a promise of them once all are in. */
class Gather implements Run<readonly unknown[]> {
  constructor(private readonly reads: readonly Run[]) {}
  run(context: Context): unknown[] | Promise<unknown[]> {
    const { reads } = this;
    const out = new Array<unknown>(reads.length);
    let pending: Promise<unknown>[] | null = null;
    for (let i = 0; i < reads.length; i++) pending = place(out, i, reads[i].run(context), pending);
    return settle(pending, out);
  }
}

/**
 * The `$var` operand of an op that edits it in place, with its path written
 * out (split once): reads the path as `$var` does, and forgets what each object
 * the path goes through compiled to, since each holds the one the op edits.
 */
class EditedVar implements Run {
  constructor(private readonly self: ResolverImpl, private readonly parts: readonly string[]) {}
  run(context: Context): unknown {
    return walkEdited(this.self, this.parts, context);
  }
}

/** `EditedVar` with a path an expression gives, split as it arrives. */
class EditedVarAt implements Run {
  constructor(private readonly self: ResolverImpl, private readonly path: Run) {}
  run(context: Context): unknown {
    return andThen(this.path.run(context), p => walkEdited(this.self, typeof p === "string" && p !== "" ? splitPath(p) : [], context));
  }
}

function walkEdited(self: ResolverImpl, parts: readonly string[], context: Context): unknown {
  if (parts.length === 0) return undefined;
  let current: unknown = context;
  for (let i = 0; i < parts.length; i++) {
    if (current === null || typeof current !== "object" || isPrototypeKey(parts[i])) return undefined;
    current = Reflect.get(current, parts[i]);
    if (typeof current === "object" && current !== null) forget(self, current);
  }
  return current;
}

// The calls when the options are fixed, one for each count of value arguments.
// Each argument's parts are fields of the call itself (what makes it, else its
// value, and what checks it), so an argument costs no object of its own.

/** The call when the options are fixed and one value argument is taken. */
class Call1 implements Run {
  private readonly get0: Run | null;
  private readonly value0: unknown;
  private readonly check0: Checker;
  constructor(
    private readonly fn: Function, private readonly node: Node, a0: Arg,
    private readonly options: Readonly<Record<string, unknown>>, private readonly step: Record<string, unknown>,
  ) {
    this.get0 = a0.get; this.value0 = a0.value; this.check0 = a0.check;
  }
  run(context: Context): unknown {
    const v0 = this.get0 === null ? this.value0 : this.get0.run(context);
    if (v0 instanceof Promise) return v0.then(x0 => this.call(x0, context));
    return this.call(v0, context);
  }
  private call(v0: unknown, context: Context): unknown {
    const c0 = this.check0;
    return this.fn.call(this.node, c0 === null ? v0 : c0(v0), this.options, context, this.step);
  }
}

/** The call when the options are fixed and two value arguments are taken. */
class Call2 implements Run {
  private readonly get0: Run | null;
  private readonly value0: unknown;
  private readonly check0: Checker;
  private readonly get1: Run | null;
  private readonly value1: unknown;
  private readonly check1: Checker;
  constructor(
    private readonly fn: Function, private readonly node: Node, a0: Arg, a1: Arg,
    private readonly options: Readonly<Record<string, unknown>>, private readonly step: Record<string, unknown>,
  ) {
    this.get0 = a0.get; this.value0 = a0.value; this.check0 = a0.check;
    this.get1 = a1.get; this.value1 = a1.value; this.check1 = a1.check;
  }
  run(context: Context): unknown {
    const v0 = this.get0 === null ? this.value0 : held(this.get0.run(context));
    const v1 = this.get1 === null ? this.value1 : this.get1.run(context);
    if (v0 instanceof Promise || v1 instanceof Promise) return Promise.all([v0, v1]).then(([x0, x1]) => this.call(x0, x1, context));
    return this.call(v0, v1, context);
  }
  private call(v0: unknown, v1: unknown, context: Context): unknown {
    const c0 = this.check0, c1 = this.check1;
    return this.fn.call(this.node, c0 === null ? v0 : c0(v0), c1 === null ? v1 : c1(v1), this.options, context, this.step);
  }
}

/** The call when the options are fixed and three value arguments are taken. */
class Call3 implements Run {
  private readonly get0: Run | null;
  private readonly value0: unknown;
  private readonly check0: Checker;
  private readonly get1: Run | null;
  private readonly value1: unknown;
  private readonly check1: Checker;
  private readonly get2: Run | null;
  private readonly value2: unknown;
  private readonly check2: Checker;
  constructor(
    private readonly fn: Function, private readonly node: Node, a0: Arg, a1: Arg, a2: Arg,
    private readonly options: Readonly<Record<string, unknown>>, private readonly step: Record<string, unknown>,
  ) {
    this.get0 = a0.get; this.value0 = a0.value; this.check0 = a0.check;
    this.get1 = a1.get; this.value1 = a1.value; this.check1 = a1.check;
    this.get2 = a2.get; this.value2 = a2.value; this.check2 = a2.check;
  }
  run(context: Context): unknown {
    const v0 = this.get0 === null ? this.value0 : held(this.get0.run(context));
    const v1 = this.get1 === null ? this.value1 : held(this.get1.run(context));
    const v2 = this.get2 === null ? this.value2 : this.get2.run(context);
    if (v0 instanceof Promise || v1 instanceof Promise || v2 instanceof Promise) {
      return Promise.all([v0, v1, v2]).then(([x0, x1, x2]) => this.call(x0, x1, x2, context));
    }
    return this.call(v0, v1, v2, context);
  }
  private call(v0: unknown, v1: unknown, v2: unknown, context: Context): unknown {
    const c0 = this.check0, c1 = this.check1, c2 = this.check2;
    return this.fn.call(this.node, c0 === null ? v0 : c0(v0), c1 === null ? v1 : c1(v1), c2 === null ? v2 : c2(v2), this.options, context, this.step);
  }
}

/**
 * The call in general: the value arguments read and checked, the options built
 * from the written-out ones (`base`) with those an expression makes (`made`)
 * set on a copy, the variant gates left to run time checked, then the method
 * called. A tuple an expression gives (`width` above 0) is spread into `width`
 * arguments.
 */
class Call implements Run {
  constructor(
    private readonly entry: MethodEntry,
    private readonly valueArgs: readonly Arg[],
    private readonly width: number,
    private readonly base: Readonly<Record<string, unknown>> | null,
    private readonly made: readonly Arg[],
    private readonly madeKeys: readonly string[],
    private readonly late: readonly Late[],
    private readonly step: Record<string, unknown>,
  ) {}

  run(context: Context): unknown {
    const { valueArgs, made } = this;
    let waits = false;
    const vs = new Array<unknown>(valueArgs.length);
    for (let i = 0; i < valueArgs.length; i++) {
      const v = held(read(valueArgs[i], context));
      if (v instanceof Promise) waits = true;
      vs[i] = v;
    }
    const ms = made.length === 0 ? NONE : new Array<unknown>(made.length);
    for (let m = 0; m < made.length; m++) {
      const v = held(made[m].get!.run(context));
      if (v instanceof Promise) waits = true;
      ms[m] = v;
    }
    if (!waits) return this.finish(vs, ms, context);
    return Promise.all([Promise.all(vs), Promise.all(ms)]).then(([a, b]) => this.finish(a, b, context));
  }

  private finish(vs: unknown[], ms: unknown[], context: Context): unknown {
    const { valueArgs, made, madeKeys, base, late, width, entry } = this;
    for (let i = 0; i < valueArgs.length; i++) { const c = valueArgs[i].check; if (c !== null) vs[i] = c(vs[i]); }
    let options: Readonly<Record<string, unknown>> = NO_OPTIONS;
    if (base !== null) {
      // A copy of the written-out options, every key in one order, so every copy has one shape.
      const built = { ...base };
      for (let m = 0; m < made.length; m++) { const c = made[m].check; built[madeKeys[m]] = c === null ? ms[m] : c(ms[m]); }
      options = built;
    }
    for (let g = 0; g < late.length; g++) {
      const gate = late[g];
      checkGate(entry.plan.key, gate.slot, gate.owner === 0 ? vs[0] : options[gate.ownerKey], gate.given);
    }
    return invoke(entry, width > 0 ? vs[0] as ArrayLike<unknown> : vs, width > 0 ? width : valueArgs.length, options, context, this.step);
  }
}

// ── Compiling ──────────────────────────────────────────────────────────────

/**
 * `call`, the step `obj` makes, with the step's global keys applied around it.
 *
 * `$then` makes the step FIRE-AND-FORGET: the work starts off the caller's
 * stack (so even synchronous setup doesn't block), the caller gets `null` right
 * away, and when the work settles the `$then` steps run with the result bound as
 * `result`. Errors go through `$catch`, unhandled if there is none, like any
 * background task. `$as` beside it could only ever store that `null`, which is
 * never what it is written for, so it is refused.
 *
 * `$catch` runs its steps with `error` (`{ status, message }`) bound, alongside
 * any further variables the thrower offered (see `createHttpError`).
 *
 * `$as` stores what the step ends up with: the expression's value or the
 * `$catch` steps' value.
 */
function withGlobals(obj: Record<string, unknown>, call: Run): Run {
  if (obj.$then !== undefined) {
    if (obj.$as !== undefined) {
      return new Failing(new Error("`$as` cannot store a `$then` step's result, which arrives later: read it as `result` inside `$then`"));
    }
    return new Detached(obj, call);
  }
  const run = obj.$catch === undefined ? call : new Catching(obj, call);
  if (obj.$as === undefined) return run;
  if (typeof obj.$as === "string" && obj.$as !== "" && obj.$bubble === undefined) return new Storing(obj.$as, run);
  return new StoringAs(obj, run);
}

/**
 * Write a step's result to its `$as` name and hand the result on. `$bubble`
 * alongside `$as` also writes it up the parent-context chain, so it survives the
 * current file/loop/branch scope. Either may be an expression, so both are
 * resolved first, and the result is handed on only once the write is done.
 */
function storeAs(step: Record<string, unknown>, value: unknown, context: Context): unknown {
  return resolveAll([step.$as, step.$bubble ?? false], context, ([name, bubble]) => {
    if (typeof name !== "string" || name === "") {
      throw new Error(`\`$as\` needs a variable name, got ${JSON.stringify(name)}`);
    }
    Node.setContextValue(context, name, value, toBooleanValue(bubble));
    return value;
  });
}

/** Refuse an op a `$runVar`'s `allow` leaves out of this scope. Read only once a
 *  scope that limits its ops has been made here (see `restricts`). */
function checkAllowed(self: ResolverImpl, context: Context, op: string, key: string): void {
  if (!self.restricts) return;
  const allowed = context[ALLOWED_OPS] as ReadonlySet<string> | undefined;
  if (allowed !== undefined && !allowed.has(op)) {
    throw new Error(`"${key}" is not allowed here: these steps run under a \`$runVar\` whose \`allow\` leaves it out.`);
  }
}

/** Call the method with the first `count` of `args`, then the options, context and step. */
function invoke(entry: MethodEntry, args: ArrayLike<unknown>, count: number, options: Readonly<Record<string, unknown>>, context: Context, step: Record<string, unknown>): unknown {
  const { fn, node: state } = entry;
  // Called directly for the common counts: an array of arguments to spread costs more than the call.
  switch (count) {
    case 1: return fn.call(state, args[0], options, context, step);
    case 2: return fn.call(state, args[0], args[1], options, context, step);
    case 3: return fn.call(state, args[0], args[1], args[2], options, context, step);
  }
  const all: unknown[] = [];
  for (let j = 0; j < count; j++) all.push(args[j]);
  all.push(options, context, step);
  return fn.apply(state, all);
}

/** What compiling a body learns about it as it goes. */
interface Unit {
  self: ResolverImpl;
  /** Whether a step in it may keep its scope past the run, or write to it. */
  keeps: boolean;
  /**
   * A template's top level, not a loop's body. Only a loop reads `keeps`, of
   * its body, so here nothing does, and the steps an op compiles (a branch, a
   * case) wait to compile until they first run (`Lazy`).
   */
  top: boolean;
}

/** A value a compiled call takes: a constant, or what a run makes, then checked. */
interface Arg {
  get: Run | null;
  value: unknown;
  check: Checker;
}

/** A compiled value; `literal` when it is data with no step inside, `value` then holding it. */
interface Piece extends Arg {
  literal: boolean;
}

/** Compile `value`: as steps when `asSteps` (an array runs in order), else as one value. */
export function compileTemplate(self: ResolverImpl, value: unknown, asSteps: boolean): Run {
  const unit: Unit = { self, keeps: false, top: true };
  return asSteps ? compileSteps(unit, value) : toRun(compilePiece(unit, value));
}

function toRun(p: Arg): Run {
  return p.get ?? new Constant(p.value);
}

const constant = (value: unknown): Arg => ({ get: null, value, check: null });
const scalar = (value: unknown): Piece => ({ get: null, value, check: null, literal: true });
const dynamic = (get: Run): Piece => ({ get, value: undefined, check: null, literal: false });

/** Steps: an array runs in order, yielding its last value or a `$return`'s; anything else is one value. */
function compileSteps(u: Unit, value: unknown): Run {
  if (!Array.isArray(value)) return toRun(compilePiece(u, value));
  return new Sequence(value.map(step => (isObject(step) ? toRun(compilePiece(u, step)) : new Failing(notAStep(step)))));
}

function compilePiece(u: Unit, value: unknown): Piece {
  if (value === null || typeof value !== "object") return scalar(value);
  if (Array.isArray(value)) {
    const items = value.map(item => compilePiece(u, item));
    return items.every(p => p.literal) ? literal(value) : dynamic(new BuiltList(items));
  }
  // A class instance (a Date, a buffer, a DOM node) is a value, not a template.
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return scalar(value);
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  let scan: ReturnType<typeof scanStep>;
  try {
    scan = scanStep(obj, keys);
  } catch (err) {
    return dynamic(new Failing(err));
  }
  if (scan === null) {
    const values = keys.map(key => compilePiece(u, obj[key]));
    return values.every(p => p.literal) ? literal(obj) : dynamic(new BuiltRecord(keys, values));
  }
  return dynamic(compileStep(u, obj, keys, scan.op, scan.globals));
}

/**
 * Literal data: handed out as a new copy each run, so a step changing it in
 * place never edits the template. A frozen template's is copied from a private,
 * unfrozen copy, as copying a frozen array takes V8's slow path.
 */
function literal(data: object): Piece {
  return { get: copier(Object.isFrozen(data) ? copyData(data) : data), value: data, check: null, literal: true };
}

/** A copy of `master` each run: sliced or spread, with only the plain data nested in it copied again. */
function copier(master: object): Run {
  const nested: (string | number)[] = [];
  const parts: Run[] = [];
  for (const [key, item] of Object.entries(master)) {
    if (item === null || typeof item !== "object" || !isPlainData(item)) continue;
    nested.push(Array.isArray(master) ? Number(key) : key);
    parts.push(copier(item));
  }
  return nested.length === 0 ? new Copy(master) : new DeepCopy(master, nested, parts);
}

function isPlainData(value: object): boolean {
  if (Array.isArray(value)) return true;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Plain data copied through, at any depth; anything else (a Date, a buffer) shared as it is. */
function copyData<T>(value: T): T {
  if (value === null || typeof value !== "object" || !isPlainData(value)) return value;
  if (Array.isArray(value)) return value.map(copyData) as T;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) out[key] = copyData((value as Record<string, unknown>)[key]);
  return out as T;
}

const read = (a: Arg, context: Context): unknown => (a.get === null ? a.value : a.get.run(context));

/** A step, compiled, with its global keys applied around it. */
function compileStep(u: Unit, obj: Record<string, unknown>, keys: readonly string[], key: string, globals: number): Run {
  const { self } = u;
  // `$as` writes the scope, and `$catch` / `$then` run steps out of this one.
  if (globals > 0) u.keeps = true;
  const entry = self.keyMap.get(key);
  if (entry === undefined) {
    u.keeps = true;
    return withGlobals(obj, new Unloaded(self, obj, keys, key, globals));
  }
  return withGlobals(obj, compileEntry(u, entry, obj, keys, globals));
}

/** What a method entry runs: what the op compiles itself to, else its call; a failure to compile thrown when it runs. */
function compileEntry(u: Unit, entry: MethodEntry, obj: Record<string, unknown>, keys: readonly string[], globals: number): Run {
  let body: Run;
  try {
    if (!entry.plan.pure) u.keeps = true;
    body = entry.plan.compiler ? compileSelf(u, entry, obj) : compileCall(u, entry, obj, keys, globals);
  } catch (err) {
    body = new Failing(err);
  }
  return u.self.checkOutputs && entry.plan.output !== undefined ? new OutputChecked(entry.plan, body) : body;
}

/**
 * The argument for the plan's slot `i`, as `step` gives it. One left out, or
 * written as a `null` its types do not take (see `isNothing`), is settled now,
 * a refusal failing the step; a lazy slot's template is handed on
 * as written; anything else goes to `slotArg`, checked by the slot's checker or,
 * when the slot is required beside a sibling, by one settled against this step.
 */
function compileSlot(u: Unit, plan: Plan, i: number, step: Record<string, unknown>): Arg {
  const slot = plan.slots[i];
  const raw = step[slot.key];
  const withItems = u.self.checkOutputs;
  const at = i === 0 ? plan.key : slot.key;
  if (isNothing(raw, slot.check)) {
    const missing = whenMissing(slot, plan.key, step);
    return constant(missing !== null ? missing() : slot.check ? coerce(undefined, slot.check, plan.key, at, withItems) : undefined);
  }
  if (slot.lazy) return constant(raw);
  const missing = slot.requiredWith === undefined ? null : whenMissing(slot, plan.key, step);
  const dyn = missing === null ? plan.readers[withItems ? 1 : 0].slots[i] : checker(slot.check, plan.key, at, withItems, missing);
  return slotArg(u, raw, slot.check, plan.key, at, withItems, dyn);
}

/** A value for a slot: coerced now when it is literal, else checked by the slot's checker as it arrives. */
function slotArg(u: Unit, raw: unknown, check: Check | undefined, op: string, at: At, withItems: boolean, dyn: Checker): Arg {
  const p = compilePiece(u, raw);
  if (!p.literal) return { get: p.get, value: undefined, check: makesType(p.get, check, withItems) ? null : dyn };
  const v = check ? coerce(p.value, check, op, at, withItems) : p.value;
  return v !== null && typeof v === "object" && isPlainData(v) ? literal(v) : constant(v);
}

/**
 * Whether what `get` makes always passes `check` as it is: a list written out
 * makes an array and an object written out makes an object, every run, so a
 * slot that checks only for that type has nothing to check.
 */
function makesType(get: Run | null, check: Check | undefined, withItems: boolean): boolean {
  if (check === undefined || !check.plain || (withItems && check.items !== undefined)) return false;
  if (get instanceof BuiltList) return check.types?.includes("array") === true;
  if (get instanceof BuiltRecord) return check.types?.includes("object") === true;
  return false;
}

/** A variant-only sibling checked as the value selecting its variant arrives. */
interface Late {
  slot: Slot;
  given: boolean;
  /** The selecting slot: 0 for the op's own value, else a sibling, read by its key from the options. */
  owner: number;
  ownerKey: string;
}

/**
 * A step's call, compiled. Each declared value is read from the step once: one
 * written out is coerced and checked now, one an expression gives is checked as
 * it arrives. A tuple written out spreads into its items. Defaults, refusals and
 * variant gates are settled now wherever the values they depend on are written out.
 */
function compileCall(u: Unit, entry: MethodEntry, obj: Record<string, unknown>, keys: readonly string[], globals: number): Run {
  const { self } = u;
  const { plan, op } = entry;
  const { slots, key } = plan;
  const withItems = self.checkOutputs;
  const readers = plan.readers[withItems ? 1 : 0];
  const n = slots.length;
  // The op's own value at 0, then one per sibling, in the plan's order.
  const args: Arg[] = new Array(n);
  const tupleWritten = plan.width > 0 && Array.isArray(obj[key]);
  let given = 0;
  for (let i = 0; i < n; i++) {
    if (i > 0 && obj[slots[i].key] !== undefined) given++;
    args[i] = i === 0 && tupleWritten ? constant(undefined) : compileSlot(u, plan, i, obj);
  }

  // A variant-only sibling: checked now when the value selecting it is written out.
  const late: Late[] = [];
  for (let g = 0; g < plan.gated.length; g++) {
    const slot = slots[plan.gated[g]];
    const owner = plan.owners[g];
    const isGiven = obj[slot.key] !== undefined;
    if (owner < 0) checkGate(key, slot, undefined, isGiven);
    else if (args[owner].get === null && !slots[owner].gate && !(owner === 0 && tupleWritten)) checkGate(key, slot, args[owner].value, isGiven);
    else late.push({ slot, given: isGiven, owner, ownerKey: slots[owner].key });
  }

  // The keys the step gives that its op does not declare, handed on resolved.
  const extraKeys = keys.length - 1 - globals === given ? null : keys.filter(k => !isOwnedKey(k) && !plan.declared.has(k));

  // The value's arguments: a tuple spreads into `width` of them, every place
  // filled so the arguments after it keep theirs. Written out, it spreads now;
  // from an expression, as it arrives (`spread`).
  const primary = args[0];
  let valueArgs: Arg[];
  let spread = false;
  if (tupleWritten) {
    const raw = obj[key] as unknown[];
    const check = slots[0].check!;
    const [min, max] = check.arity!;
    if (raw.length < min || raw.length > max) throw arityError(key, raw.length, min, max);
    valueArgs = new Array(plan.width);
    for (let j = 0; j < plan.width; j++) {
      const position = check.positions?.[j];
      // Past the tuple's least, an operand written as nothing stays nothing.
      valueArgs[j] = j < raw.length && !(j >= min && isNothing(raw[j], position))
        ? slotArg(u, raw[j], position, key, j, withItems, readers.positions[j])
        : constant(undefined);
    }
  } else if (plan.width > 0 && primary.get === null) {
    const tuple = primary.value as ArrayLike<unknown>;
    valueArgs = new Array(plan.width);
    for (let j = 0; j < plan.width; j++) valueArgs[j] = constant(tuple[j]);
  } else {
    spread = plan.width > 0;
    valueArgs = [primary];
  }

  let optionKeys = plan.optionKeys;
  const optionArgs = args.length > 1 ? args.slice(1) : [];
  if (extraKeys !== null && extraKeys.length > 0) {
    optionKeys = optionKeys.concat(extraKeys);
    for (const k of extraKeys) optionArgs.push(compilePiece(u, obj[k]));
  }
  // An op that edits its value in place: a `$var` naming that value reads it so
  // that every template kept compiled along its path compiles anew. A value
  // reached any other way is forgotten itself, as the method gets it.
  let edits = plan.edits && obj.clone !== true;
  if (edits && !spread) {
    const raw = tupleWritten ? (obj[key] as unknown[])[0] : obj[key];
    if (isVarStep(raw) && valueArgs[0].get !== null) {
      valueArgs[0] = { ...valueArgs[0], get: editedVar(u, raw.$var) };
      edits = false;
    }
  }
  let fn = entry.fn;
  if (edits) fn = forgetEdited(self, fn);
  if (self.checkOutputs) {
    if (plan.pure) fn = guardScope(key, fn);
    if (!plan.edits) fn = guardOperands(key, fn);
  }
  return allowedOnly(self, op, key, buildCall(fn === entry.fn ? entry : { ...entry, fn }, valueArgs, spread ? plan.width : 0, optionKeys, optionArgs, late, obj));
}

/** `run`, checked against its scope's allowed ops once a resolver limits them
 *  (see `restrict`); until then as it is. */
function allowedOnly(self: ResolverImpl, op: string, key: string, run: Run): Run {
  return self.restricts ? new Allowed(self, op, key, run) : run;
}

/** A step that is a `$var` and nothing else: a path to read. */
function isVarStep(value: unknown): value is { $var: unknown } {
  return isObject(value) && value.$var !== undefined && Object.keys(value).length === 1;
}

/** The `$var` operand of an op that edits it in place (see `EditedVar`). */
function editedVar(u: Unit, path: unknown): Run {
  if (typeof path === "string") return new EditedVar(u.self, path === "" ? [] : splitPath(path));
  return new EditedVarAt(u.self, toRun(compilePiece(u, path)));
}

/** The method of an op that edits its first argument in place: what that argument compiled to is forgotten first. */
function forgetEdited(self: ResolverImpl, fn: Function): Function {
  return function (this: unknown, ...args: unknown[]): unknown {
    const edited = args[0];
    if (typeof edited === "object" && edited !== null) forget(self, edited);
    return fn.apply(this, args);
  };
}

/**
 * The method of an op not marked `edits`, as it runs when outputs are checked:
 * each array or plain object it is handed must be as it was once the call
 * settles, so one that changes what it is handed in place fails where it does.
 */
function guardOperands(key: string, fn: Function): Function {
  return function (this: unknown, ...args: unknown[]): unknown {
    // The values come first, then the options, the context and the step.
    const count = args.length - 3;
    const before = args.slice(0, count).map(contents);
    const check = (r: unknown): unknown => {
      for (let i = 0; i < count; i++) {
        const was = before[i];
        const now = contents(args[i]);
        if (was !== null && (now === null || now.length !== was.length || !now.every((v, at) => Object.is(v, was[at])))) {
          throw new Error(`${key} changed a value it was handed in place, but its schema does not mark it \`edits\``);
        }
      }
      return r;
    };
    const r = fn.apply(this, args);
    return r instanceof Promise ? r.then(check) : check(r);
  };
}

/** An array's items, or a plain object's keys and values in order; null for anything else. */
function contents(value: unknown): unknown[] | null {
  if (Array.isArray(value)) return value.slice();
  if (!isObject(value) || !isPlainData(value)) return null;
  return Object.entries(value).flat();
}

/**
 * A pure op's method as it runs when outputs are checked: its scope (the
 * argument before the step) is one it cannot write, and that stops working once
 * the call settles, so an op that writes or keeps its scope fails where it does.
 */
function guardScope(key: string, fn: Function): Function {
  const refuse = (name: string | symbol): never => {
    throw new Error(`${key} is marked pure, but writes "${String(name)}" to its scope`);
  };
  const handler: ProxyHandler<Context> = {
    set: (_scope, name) => refuse(name),
    defineProperty: (_scope, name) => refuse(name),
    deleteProperty: (_scope, name) => refuse(name),
  };
  return function (this: unknown, ...args: unknown[]): unknown {
    const at = args.length - 2;
    const scope = args[at];
    if (typeof scope !== "object" || scope === null) return fn.apply(this, args);
    const { proxy, revoke } = Proxy.revocable(scope, handler);
    args[at] = proxy;
    let r: unknown;
    try {
      r = fn.apply(this, args);
    } catch (err) {
      revoke();
      throw err;
    }
    if (r instanceof Promise) return r.finally(revoke);
    revoke();
    return r;
  };
}

const NONE: unknown[] = [];

/** The call, as the run that fits it: one of a fixed shape when its options are all written out, else the general one. */
function buildCall(
  entry: MethodEntry, valueArgs: Arg[], width: number, optionKeys: readonly string[], optionArgs: Arg[],
  late: readonly Late[], step: Record<string, unknown>,
): Run {
  const nv = valueArgs.length;
  const no = optionKeys.length;
  let base: Record<string, unknown> | null = null;
  const madeAt: number[] = [];
  for (let i = 0; i < no; i++) {
    const a = optionArgs[i];
    base ??= {};
    if (a.get === null) base[optionKeys[i]] = a.value;
    else { base[optionKeys[i]] = undefined; madeAt.push(i); }
  }
  if (madeAt.length === 0 && late.length === 0 && width === 0 && nv <= 3) {
    const options = base === null ? NO_OPTIONS : Object.freeze(base);
    const { fn, node } = entry;
    if (nv === 1) return new Call1(fn, node, valueArgs[0], options, step);
    if (nv === 2) return new Call2(fn, node, valueArgs[0], valueArgs[1], options, step);
    return new Call3(fn, node, valueArgs[0], valueArgs[1], valueArgs[2], options, step);
  }
  const made = madeAt.map(i => optionArgs[i]);
  const madeKeys = madeAt.map(i => optionKeys[i]);
  return new Call(entry, valueArgs, width, base, made, madeKeys, late.length === 0 ? NO_LATE : late, step);
}

const NO_LATE: readonly Late[] = [];

/**
 * An op that compiles itself: its method, handed a `StepCompiler` over the step,
 * returns what each run does. A required key the step leaves out fails the step
 * before the op sees it, as a call's would.
 */
function compileSelf(u: Unit, entry: MethodEntry, obj: Record<string, unknown>): Run {
  const { plan } = entry;
  for (const slot of plan.slots) {
    if (obj[slot.key] === undefined && (slot.missing.kind === "refuse" || slot.requiredWith !== undefined)) whenMissing(slot, plan.key, obj)?.();
  }
  return allowedOnly(u.self, entry.op, plan.key, entry.fn.call(entry.node, new Compiler(u, entry, obj)) as Run);
}

/** A slot's value as a run: read, then checked as it arrives. */
function checkedRun(a: Arg): Run {
  if (a.get === null) return toRun(a);
  return a.check === null ? a.get : new CheckedArg(a.get, a.check);
}

/** What an op that compiles itself is handed: its step's parts, compiled on request. */
class Compiler implements StepCompiler {
  constructor(private readonly unit: Unit, private readonly entry: MethodEntry, readonly step: Record<string, unknown>) {}

  private arg(key: string): Arg {
    const { plan } = this.entry;
    const i = plan.slots.findIndex(slot => slot.key === key);
    if (i < 0) throw new Error(`${plan.key} reads "${key}", which its schema does not declare`);
    return compileSlot(this.unit, plan, i, this.step);
  }

  slot(key: string): Run {
    return checkedRun(this.arg(key));
  }

  slots(keys: readonly string[]): Run<readonly unknown[]> {
    const args = keys.map(key => this.arg(key));
    if (args.every(a => a.get === null)) return new Constant(Object.freeze(args.map(a => a.value)));
    return new Gather(args.map(checkedRun));
  }

  fixed(key: string): { value: unknown } | undefined {
    const a = this.arg(key);
    return a.get === null ? { value: a.value } : undefined;
  }

  steps(template: unknown): Run {
    const { unit } = this;
    if (unit.top && template !== null && typeof template === "object") return new Lazy(unit.self, template);
    return compileSteps(unit, template);
  }

  value(template: unknown): Run {
    return toRun(compilePiece(this.unit, template));
  }

  values(templates: readonly unknown[]): Run[] {
    return templates.map(template => toRun(compilePiece(this.unit, template)));
  }

  body(template: unknown): { run: Run; keeps: boolean } {
    const unit: Unit = { self: this.unit.self, keeps: false, top: false };
    const run = compileSteps(unit, template);
    if (unit.keeps) this.unit.keeps = true;
    return { run, keeps: unit.keeps };
  }
}
