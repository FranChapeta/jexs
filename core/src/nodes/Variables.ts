import { Node, Context, VarWriter, bind, childContext, boundaryContext, ALLOWED_OPS } from "./Node.js";
import { andThen, held, inOrder, isStep, restrictOps, runSteps } from "../Resolver.js";
import { freezeData, getNestedValue, isObject, isPrototypeKey, toBooleanValue } from "../helpers.js";
import type { JexsNodeSchema, Methods, Run, StepCompiler } from "../schema.js";

const schema = {
    var: {
      compile: true,
      pure: true,
      markdownDescription: "Reads a value from the current context by dot-path. The path itself may be an expression that resolves to a string (e.g. `{ \"$concat\": [...] }`). The value comes back as data: steps stored in it do not run, unless through `$runVar`.",
      outputDescription: "The value stored at the dot-path, whatever type it holds (string, number, boolean, array, object), or `undefined` if any segment of the path is missing.",
      examples: [
        "{ \"$var\": \"user.name\" }",
      ],
    },
    setVars: {
      compile: true,
      map: true,
      lazy: true,
      output: "null",
      markdownDescription: "Resolves each value in the map, in order, and writes the result back into the context (supports dot-paths, e.g. `\"request.body.id\"`). A step in place of the map resolves to an object whose keys are all written.\nPass `\"data\": true` to write the values as data, without resolving them.\nPass `\"$bubble\": true` to write them in an enclosing scope instead (the nearest that has each as its own, else the outermost the write can reach), so they survive after the current file/loop/handler returns.\nPass `\"readonly\": true` to make the values read-only, so no step can change the objects and arrays they hold.",
      outputDescription: "Always `null`. `setVars` is used for its side-effect of writing into the context, which later steps read via `{ \"$var\": \"…\" }`.",
      examples: [
        "{ \"$setVars\": { \"count\": 0, \"name\": { \"$var\": \"user.name\" } } }",
      ],
      siblings: {
        data: {
          type: "boolean",
          description: "Write a literal map's values as data, without resolving them, as `$file` does with `data: true`.",
        },
        readonly: {
          type: "boolean",
          description: "Make each value read-only as it is written: no step can change its objects and arrays afterwards, at any depth, whether through a dot-path `$setVars`, another variable holding the same object, or `$push`, `$sort` and the other ops that change an array (with `clone: true` they work on a copy instead). For data that many flows read and none should change, such as a server's startup data, which every request shares. The variable itself can still be set to a new value.",
        },
      },
    },
    runVar: {
      compile: true,
      type: "string",
      output: "any",
      markdownDescription: "Runs the steps held in a variable, read by dot-path as `$var` reads it: one step, or a sequence whose `$as` bindings later steps see. Steps in a variable are data until run this way, so a value from a request or a file never runs by accident; this is how a template kept in a variable renders inside `content`.\nPass `params` to run them against a copy of the context with those variables added; the caller's context is left untouched.",
      outputDescription: "What the steps produce: the last step's value for a sequence.",
      examples: [
        "{ \"$runVar\": \"card\" }",
        "{ \"$runVar\": \"templates.row\", \"params\": { \"title\": \"Home\" } }",
      ],
      siblings: {
        params: {
          map: true,
          description: "Variables added for the steps, in a copy of the context: a map of values, or a step resolving to one.",
        },
        allow: {
          type: "array",
          items: { type: "string" },
          description: "The only ops the steps may run, by name without the `$` (`[\"tag\", \"if\", \"var\"]`); any other throws, in a step they hold, in a `$file` they load, or in a `$runVar` they run, which can narrow the list but never widen it. The steps run in a scope of their own, so a `$bubble` stops before the caller's variables. For steps an app holds but did not write, such as a page an editor saved.",
        },
      },
    },
} as const satisfies JexsNodeSchema;

export class VariablesNode extends Node implements Methods<typeof schema> {
  static schema = schema;

  runVar(c: StepCompiler): Run {
    const { params, allow } = c.step, fixed = c.fixed("$runVar")?.value;
    if (typeof fixed === "string" && fixed !== "" && allow === undefined && (params === undefined || (isObject(params) && !isStep(params)))) {
      return new RunFixed(fixed, Object.keys(params ?? {}), c.values(Object.values(params ?? {})), params !== undefined);
    }
    const slots = c.slots(["$runVar", "params", "allow"]);
    return { run: context => andThen(slots.run(context), ([path, vars, ops]) => VariablesNode.runNamed(path as string, vars, ops as unknown[] | undefined, context)) };
  }

  /** Run the steps at a path that isn't written out, or only with some ops. */
  private static runNamed(path: string, params: unknown, allow: unknown[] | undefined, context: Context): unknown {
    if (path === "") throw new Error("$runVar takes the dot-path of a variable holding steps");
    const steps = resolveVariable(path, context);
    if (steps === undefined) throw new Error(`$runVar: no variable at "${path}"`);
    const vars = isObject(params) ? params : undefined;
    if (allow === undefined) return runSteps(steps, vars ? childContext(context, vars) : context);
    const ops: string[] = [];
    for (let i = 0; i < allow.length; i++) {
      const op = allow[i];
      if (typeof op !== "string") throw new Error("$runVar: `allow` takes a list of op names");
      ops.push(op.replace(/^\$/, ""));
    }
    // A list inside another keeps only what both allow.
    const outer = context[ALLOWED_OPS] as ReadonlySet<string> | undefined;
    const allowed = new Set(ops.filter(op => !outer || outer.has(op)));
    restrictOps(context);
    return runSteps(steps, boundaryContext(context, { ...vars, [ALLOWED_OPS]: allowed }));
  }

  var(c: StepCompiler): Run {
    const fixed = c.fixed("$var");
    if (fixed !== undefined) return typeof fixed.value === "string" ? reader(fixed.value) : NOTHING;
    return new VarAt(c.slot("$var"));
  }

  setVars(c: StepCompiler): Run {
    const vars = c.step.$setVars;
    // `$bubble`, the global write modifier, says where the values are written.
    const bubble = c.step.$bubble ?? false;
    // A step resolves to an object whose keys are all written at once.
    if (isStep(vars)) return new SetVarsFrom(c.slots(["data", "readonly"]), c.value(bubble), c.value(vars));
    if (!isObject(vars)) throw new Error(`$setVars takes an object of names and values, got ${JSON.stringify(vars)}`);
    const keys = Object.keys(vars);
    const data = c.fixed("data");
    const readonly = c.fixed("readonly");
    const runs = data?.value === true ? [] : c.values(Object.values(vars));
    if (data && data.value !== true && readonly && typeof bubble === "boolean") {
      return new WriteVars(keys.map(key => new VarWriter(key, bubble)), runs, readonly.value === true);
    }
    return new SetVars(c.slots(["data", "readonly"]), c.value(bubble), vars, keys, runs);
  }
}

/** The common `$setVars`: a literal map without `data`, any `readonly` and `$bubble` written out. Written in order, so a later value can read an earlier one. */
class WriteVars implements Run {
  constructor(private readonly writers: readonly VarWriter[], private readonly runs: readonly Run[], private readonly readonly: boolean) {}
  run(context: Context): unknown {
    const { runs } = this;
    for (let i = 0; i < runs.length; i++) {
      const v = runs[i].run(context);
      if (v instanceof Promise) return this.rest(context, i, v);
      this.write(context, i, v);
    }
    return null;
  }
  /** The writes from `at` on, once its value, the first that waits, arrives. */
  private async rest(context: Context, at: number, first: Promise<unknown>): Promise<null> {
    const { runs } = this;
    this.write(context, at, await first);
    for (let i = at + 1; i < runs.length; i++) {
      const v = runs[i].run(context);
      this.write(context, i, v instanceof Promise ? await v : v);
    }
    return null;
  }
  private write(context: Context, at: number, value: unknown): void {
    this.writers[at].write(context, this.readonly ? freezeData(value) : value);
  }
}

/** `$setVars`, compiled: its `data` and `readonly` flags and its `$bubble` read as it runs, then its values written (`write`). */
abstract class Writes implements Run {
  constructor(private readonly flags: Run<readonly unknown[]>, private readonly bubble: Run) {}
  run(context: Context): unknown {
    return andThen(this.flags.run(context), ([data, readonly]) => andThen(this.bubble.run(context), up =>
      this.write(context, data === true, readonly === true, toBooleanValue(up))));
  }
  protected abstract write(context: Context, data: boolean, readonly: boolean, outward: boolean): unknown;
}

function writeVar(context: Context, key: string, value: unknown, readonly: boolean, outward: boolean): void {
  Node.setContextValue(context, key, readonly ? freezeData(value) : value, outward);
}

/** `$setVars` with a step in place of the map: every key of the object it makes written at once. */
class SetVarsFrom extends Writes {
  constructor(flags: Run<readonly unknown[]>, bubble: Run, private readonly values: Run) {
    super(flags, bubble);
  }
  protected write(context: Context, _data: boolean, readonly: boolean, outward: boolean): unknown {
    return andThen(this.values.run(context), v => {
      if (!isObject(v)) throw new Error(`$setVars: the step must resolve to an object of names and values, got ${JSON.stringify(v)}`);
      for (const key of Object.keys(v)) writeVar(context, key, v[key], readonly, outward);
      return null;
    });
  }
}

/** `$setVars` with a literal map and flags `WriteVars` does not take, written in the same order. */
class SetVars extends Writes {
  constructor(
    flags: Run<readonly unknown[]>,
    bubble: Run,
    private readonly vars: Readonly<Record<string, unknown>>,
    private readonly keys: readonly string[],
    /** The values compiled, by key; none when `data` is written out as true. */
    private readonly runs: readonly Run[],
  ) {
    super(flags, bubble);
  }
  protected write(context: Context, data: boolean, readonly: boolean, outward: boolean): unknown {
    const { vars, keys, runs } = this;
    return andThen(inOrder(keys.length, at => {
      if (!data) return runs[at].run(context);
      // Data is written as a copy, so changing the variable never changes the
      // template it is written in.
      const value = vars[keys[at]];
      return value !== null && typeof value === "object" ? structuredClone(value) : value;
    }, (v, at) => { writeVar(context, keys[at], v, readonly, outward); }), () => null);
  }
}

/** `$var` with a path an expression gives: read as it arrives. */
class VarAt implements Run {
  constructor(private readonly path: Run) {}
  run(context: Context): unknown {
    return andThen(this.path.run(context), p => (typeof p === "string" ? resolveVariable(p, context) : undefined));
  }
}

/** `$runVar` with its path and its params written out: each param goes right into the scope the steps run in. */
class RunFixed implements Run {
  private readonly steps: Run;
  constructor(private readonly path: string, private readonly names: readonly string[], private readonly params: readonly Run[], private readonly isApart: boolean) {
    this.steps = reader(path);
  }
  run(context: Context): unknown {
    if (!this.isApart) return this.start(context, context);
    const { names, params } = this, scope = Object.create(context) as Context;
    for (let i = 0; i < params.length; i++) {
      const value = params[i].run(context);
      if (value instanceof Promise) return this.wait(context, scope, i, value);
      bind(scope, names[i], value);
    }
    return this.start(context, scope);
  }
  /** Bind the params from `at` on, once all of them have arrived. */
  private async wait(context: Context, scope: Context, at: number, first: Promise<unknown>): Promise<unknown> {
    const values = await Promise.all([first, ...this.params.slice(at + 1).map(param => held(param.run(context)))]);
    values.forEach((value, i) => bind(scope, this.names[at + i], value));
    return this.start(context, scope);
  }
  private start(context: Context, scope: Context): unknown {
    const steps = this.steps.run(context);
    if (steps === undefined) throw new Error(`$runVar: no variable at "${this.path}"`);
    return runSteps(steps, scope);
  }
}

const NOTHING: Run = { run: () => undefined };

/** A variable read by its name. */
class NameReader implements Run {
  constructor(private readonly name: string) {}
  run(context: Context): unknown {
    return context[this.name];
  }
}

/** What `resolveVariable` reads, the path split once: undefined past a missing or non-object segment. */
class PathReader implements Run {
  private readonly first: string;
  private readonly rest: readonly string[];
  constructor(parts: readonly string[]) {
    this.first = parts[0];
    this.rest = parts.slice(1);
  }
  run(context: Context): unknown {
    const { rest } = this;
    let current: unknown = context[this.first];
    for (let i = 0; i < rest.length; i++) {
      if (current === null || typeof current !== "object") return undefined;
      current = (current as Record<string, unknown>)[rest[i]];
    }
    return current;
  }
}

export function resolveVariable(path: string, context: Context): unknown {
  if (!path) return undefined;
  return getNestedValue(context, path);
}

/** A reader for each path a template writes out, made once. Bounded like `splitPath`'s cache: there are few. */
const readers = new Map<string, Run>();

function reader(path: string): Run {
  let read = readers.get(path);
  if (read === undefined) {
    if (readers.size >= 1000) readers.clear();
    readers.set(path, read = makeReader(path));
  }
  return read;
}

function makeReader(path: string): Run {
  const parts = path.split(".");
  if (path === "" || parts.some(isPrototypeKey)) return NOTHING;
  return parts.length === 1 ? new NameReader(path) : new PathReader(parts);
}
