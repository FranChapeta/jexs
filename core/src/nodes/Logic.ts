import { andThen, isStep } from "../Resolver.js";
import { Html, hasAnyKey, isObject, toArrayValue, toBooleanValue, toStringValue } from "../helpers.js";
import { Node, type Context } from "./Node.js";
import type { Args, JexsNodeSchema, Methods, Run, StepCompiler } from "../schema.js";

const schema = {
    if: {
      compile: true,
      pure: true,
      markdownDescription:"Resolves `then` when the condition is truthy, otherwise `else`. `then` is required and `else` optional; for a branch on a falsy condition alone, negate it with `not`.",
      outputDescription: "The resolved value of the taken branch, or `undefined` for a falsy condition without `else`. A branch that is an **array** is run as a step sequence and yields only its LAST value, so wrap multiple elements in one container if you need them all.",
      examples: [
        "{ \"$if\": { \"$var\": \"active\" }, \"then\": \"yes\", \"else\": \"no\" }",
      ],
      siblings: {
        then: {
          required: true,
          lazy: true,
          description: "Value to resolve when condition is truthy.",
        },
        else: {
          lazy: true,
          description: "Value to resolve when condition is falsy.",
        },
      },
    },
    switch: {
      compile: true,
      pure: true,
      markdownDescription:"Resolves the value of `switch`, matches it against string keys in `cases`, falls back to `default`.",
      outputDescription: "The matched case's value, or `default` if no case matches (and `undefined` when neither matches nor a `default` is given). A case/`default` that is an **array** is run as steps and yields only its LAST value.",
      examples: [
        "{ \"$switch\": { \"$var\": \"role\" }, \"cases\": { \"admin\": \"full\", \"user\": \"limited\" }, \"default\": \"none\" }",
      ],
      siblings: {
        cases: {
          map: true,
          required: true,
          lazy: true,
          description: "Object mapping string keys to result expressions; only the matched one is resolved. A step here resolves to a lookup table instead, and the matched entry is returned as data.",
        },
        default: {
          lazy: true,
          description: "Value to resolve when no case matches.",
        },
      },
    },
    while: {
      compile: true,
      lazy: true,
      pure: true,
      markdownDescription:"Runs `do` for as long as the condition is truthy, running the condition anew before each round. The condition is steps, as `$filter`'s `do` is: an array runs in order and its last step's value is tested. `do` runs in the caller's scope, as `$if`'s branches do, so a variable it sets with `$as` is what the condition reads next round, and what the steps after the loop read. A `$return` in `do` ends that round, not the loop: the loop stops when the condition turns falsy, or throws once it has run `max` rounds.",
      outputDescription: "The last round's `do` result, or `undefined` when the condition is falsy from the start. For an array `do`, that is the last step of the last round.",
      examples: [
        "{ \"$while\": { \"$lt\": [{ \"$var\": \"count\" }, 3] }, \"do\": { \"$add\": [{ \"$var\": \"count\" }, 1], \"$as\": \"count\" } }",
        "{ \"$while\": { \"$neq\": [{ \"$var\": \"reply.stop_reason\" }, \"end_turn\"] }, \"max\": 20, \"do\": { \"$runVar\": \"round\" } }",
      ],
      siblings: {
        do: {
          required: true,
          lazy: true,
          description: "Steps or expression run each round.",
        },
        max: {
          type: "number",
          description: "The most rounds the loop may run: a condition still truthy after them throws, so a loop that never ends (a model that keeps calling tools) fails instead of running on. Default: no limit.",
        },
      },
    },
    and: {
      compile: true,
      type: "array",
      lazy: true,
      output: "boolean",
      pure: true,
      markdownDescription:"Short-circuit AND. Evaluates conditions left to right, stopping at the first falsy one.",
      outputDescription: "`true` if every condition is truthy, otherwise `false` (an empty array is `true`).",
      examples: [
        "{ \"$and\": [{ \"$var\": \"loggedIn\" }, { \"$var\": \"verified\" }] }",
      ],
    },
    or: {
      compile: true,
      type: "array",
      lazy: true,
      output: "boolean",
      pure: true,
      markdownDescription:"Short-circuit OR. Evaluates conditions left to right, stopping at the first truthy one.",
      outputDescription: "`true` at the first truthy condition, otherwise `false` (an empty array is `false`).",
      examples: [
        "{ \"$or\": [{ \"$var\": \"isAdmin\" }, { \"$var\": \"isModerator\" }] }",
      ],
    },
    coalesce: {
      compile: true,
      type: "array",
      lazy: true,
      output: "any",
      pure: true,
      markdownDescription:"Resolves values left to right, returning the first non-empty one: the value itself, not a boolean. Short-circuits, so later expressions are never resolved once a value is found. Use it to supply a fallback without repeating an expression across `$if`/`then`.",
      outputDescription: "The first value that is not empty (`null`, `undefined`, `\"\"`, `[]`, a plain `{}` are skipped; `0` and `false` are kept, the same rule as `empty`). If every value is empty, the LAST one is returned; an empty array yields `undefined`.",
      examples: [
        "{ \"$coalesce\": [{ \"$var\": \"props.button.properties.size.type\" }, \"any\"] }",
      ],
    },
    not: {
      output: "boolean",
      pure: true,
      markdownDescription:"Boolean negation of the resolved value's truthiness.",
      outputDescription: "`true` when the value is falsy, otherwise `false`.",
      examples: [
        "{ \"$not\": { \"$var\": \"active\" } }",
      ],
    },
    eq: {
      tuple: 2,
      prefixItems: [
        { description: "One value, of any type." },
        { description: "The other value." },
      ],
      output: "boolean",
      pure: true,
      markdownDescription:"Strict equality check between two resolved values.",
      examples: [
        "{ \"$eq\": [{ \"$var\": \"status\" }, \"active\"] }",
      ],
    },
    neq: {
      tuple: 2,
      prefixItems: [
        { description: "One value, of any type." },
        { description: "The other value." },
      ],
      output: "boolean",
      pure: true,
      markdownDescription:"Strict inequality check between two resolved values.",
      examples: [
        "{ \"$neq\": [{ \"$var\": \"status\" }, \"banned\"] }",
      ],
    },
    gt: {
      tuple: 2,
      prefixItems: [
        { type: "number", description: "The value `a`." },
        { type: "number", description: "The value `b` it must be greater than." },
      ],
      output: "boolean",
      pure: true,
      markdownDescription:"Greater-than comparison: `a > b`.",
      examples: [
        "{ \"$gt\": [{ \"$var\": \"age\" }, 18] }",
      ],
    },
    gte: {
      tuple: 2,
      prefixItems: [
        { type: "number", description: "The value `a`." },
        { type: "number", description: "The value `b` it must be at least." },
      ],
      output: "boolean",
      pure: true,
      markdownDescription:"Greater-than-or-equal comparison: `a >= b`.",
      examples: [
        "{ \"$gte\": [{ \"$var\": \"score\" }, 100] }",
      ],
    },
    lt: {
      tuple: 2,
      prefixItems: [
        { type: "number", description: "The value `a`." },
        { type: "number", description: "The value `b` it must be less than." },
      ],
      output: "boolean",
      pure: true,
      markdownDescription:"Less-than comparison: `a < b`.",
      examples: [
        "{ \"$lt\": [{ \"$var\": \"remaining\" }, 10] }",
      ],
    },
    lte: {
      tuple: 2,
      prefixItems: [
        { type: "number", description: "The value `a`." },
        { type: "number", description: "The value `b` it must be at most." },
      ],
      output: "boolean",
      pure: true,
      markdownDescription:"Less-than-or-equal comparison: `a <= b`.",
      examples: [
        "{ \"$lte\": [{ \"$var\": \"quantity\" }, 100] }",
      ],
    },
    between: {
      tuple: 3,
      prefixItems: [
        { type: "number", description: "The value to test." },
        { type: "number", description: "Lower bound (inclusive)." },
        { type: "number", description: "Upper bound (inclusive)." },
      ],
      output: "boolean",
      pure: true,
      markdownDescription:"Inclusive range check: `min <= value <= max`.",
      examples: [
        "{ \"$between\": [{ \"$var\": \"age\" }, 18, 65] }",
      ],
    },
    typeof: {
      output: "string",
      pure: true,
      markdownDescription:"Resolves a value and returns its Jexs type name as a string.",
      outputDescription: "One of `\"null\"`, `\"undefined\"`, `\"array\"`, `\"object\"`, `\"number\"`, `\"string\"`, `\"boolean\"`, `\"html\"`. Arrays report `\"array\"` (not `\"object\"`); `null` and `undefined` are distinct; what `$tag` and `$html` return is `\"html\"`.",
      examples: [
        "{ \"$typeof\": { \"$var\": \"value\" } }",
      ],
    },
    isType: {
      tuple: 2,
      prefixItems: [
        { description: "The value whose type to test." },
        {
          type: "string",
          enum: [
            "null",
            "undefined",
            "array",
            "object",
            "number",
            "string",
            "boolean",
            "html",
          ],
          description: "The type name to match against.",
        },
      ],
      output: "boolean",
      pure: true,
      markdownDescription:"Tests whether a value's type matches a type name. Tuple form `[value, type]` where `type` is one of `\"null\"`, `\"undefined\"`, `\"array\"`, `\"object\"`, `\"number\"`, `\"string\"`, `\"boolean\"`, `\"html\"`. Equivalent to `{ $eq: [{ $typeof: value }, type] }`.",
      outputDescription: "`true` when `typeof(value) === type`, otherwise `false`.",
      examples: [
        "{ \"$isType\": [{ \"$var\": \"roles\" }, \"array\"] }",
      ],
    },
    empty: {
      output: "boolean",
      pure: true,
      markdownDescription:"Tests whether the resolved value is empty. For the opposite, wrap it in `not`.",
      outputDescription: "`true` for `null`, `undefined`, `\"\"`, `[]`, or a plain `{}`; otherwise `false`, so a stream, a Date or a blob is never empty.",
      examples: [
        "{ \"$empty\": { \"$var\": \"items\" } }",
        "{ \"$not\": { \"$empty\": { \"$var\": \"items\" } } }",
      ],
    },
} as const satisfies JexsNodeSchema;

export class LogicNode extends Node implements Methods<typeof schema> {
  static schema = schema;

  if(c: StepCompiler): Run {
    return new If(c.slot("$if"), c.steps(c.step.then), c.step.else === undefined ? null : c.steps(c.step.else));
  }

  switch(c: StepCompiler): Run {
    const value = c.slot("$switch");
    const { cases, default: fallback } = c.step;
    const otherwise = fallback === undefined ? null : c.steps(fallback);
    // A step resolves to a lookup table, whose entries are data: the matched one
    // comes back as it is, never run.
    if (isStep(cases)) return new Switch(value, null, c.value(cases), otherwise);
    if (!isObject(cases)) return new Switch(value, null, null, otherwise);
    // A literal map: each case compiled as steps, only the matched one run.
    const runs = new Map<string, Run>();
    for (const key of Object.keys(cases)) runs.set(key, c.steps(cases[key]));
    return new Switch(value, runs, null, otherwise);
  }

  while(c: StepCompiler): Run {
    return new While(c.steps(c.step.$while), c.steps(c.step.do), c.slot("max"));
  }

  and(c: StepCompiler): Run {
    return new Junction(c.values(toArrayValue(c.step.$and)), "and");
  }

  or(c: StepCompiler): Run {
    return new Junction(c.values(toArrayValue(c.step.$or)), "or");
  }

  coalesce(c: StepCompiler): Run {
    return new Junction(c.values(toArrayValue(c.step.$coalesce)), "coalesce");
  }

  not(value: unknown): boolean { return !toBooleanValue(value); }
  eq(a: unknown, b: unknown): boolean { return a === b; }
  neq(a: unknown, b: unknown): boolean { return a !== b; }
  gt(a: number, b: number): boolean { return a > b; }
  gte(a: number, b: number): boolean { return a >= b; }
  lt(a: number, b: number): boolean { return a < b; }
  lte(a: number, b: number): boolean { return a <= b; }
  between(value: number, min: number, max: number): boolean { return value >= min && value <= max; }
  typeof(value: unknown): string { return typeName(value); }
  isType(value: unknown, type: Args<typeof schema.isType>[1]): boolean { return typeName(value) === type; }
  empty(value: unknown): boolean { return isEmptyValue(value); }
}

/** `$if`: one side run, by the condition. */
class If implements Run {
  constructor(private readonly condition: Run, private readonly then: Run, private readonly otherwise: Run | null) {}
  run(context: Context): unknown {
    const v = this.condition.run(context);
    return v instanceof Promise ? v.then(x => this.pick(x, context)) : this.pick(v, context);
  }
  private pick(v: unknown, context: Context): unknown {
    if (toBooleanValue(v)) return this.then.run(context);
    return this.otherwise === null ? undefined : this.otherwise.run(context);
  }
}

/** `$switch`: the case its value names run, from a literal map (`cases`) or looked up in a table a step makes (`table`), else the default. */
class Switch implements Run {
  constructor(
    private readonly value: Run,
    private readonly cases: ReadonlyMap<string, Run> | null,
    private readonly table: Run | null,
    private readonly otherwise: Run | null,
  ) {}
  run(context: Context): unknown {
    const v = this.value.run(context);
    return v instanceof Promise ? v.then(x => this.pick(toStringValue(x), context)) : this.pick(toStringValue(v), context);
  }
  private pick(key: string, context: Context): unknown {
    if (this.table !== null) return andThen(this.table.run(context), t => (isObject(t) && Object.hasOwn(t, key) ? t[key] : this.other(context)));
    const run = this.cases?.get(key);
    return run === undefined ? this.other(context) : run.run(context);
  }
  private other(context: Context): unknown {
    return this.otherwise === null ? undefined : this.otherwise.run(context);
  }
}

/** `$while`: its rounds, at most its `max` (see `runWhile`). */
class While implements Run {
  constructor(private readonly test: Run, private readonly body: Run, private readonly most: Run) {}
  run(context: Context): unknown {
    return andThen(this.most.run(context), m => runWhile(this.test, this.body, m, context));
  }
}

/**
 * `$and`, `$or` and `$coalesce`: values run in order until one decides. `$and`
 * stops at the first falsy one (false), `$or` at the first truthy one (true),
 * `$coalesce` at the first that is not empty (that value, else the last).
 */
class Junction implements Run {
  constructor(private readonly values: readonly Run[], private readonly kind: "and" | "or" | "coalesce") {}
  run(context: Context): unknown {
    const { values, kind } = this;
    let last: unknown;
    for (let i = 0; i < values.length; i++) {
      last = values[i].run(context);
      if (last instanceof Promise) return this.wait(context, i, last);
      if (this.decides(last)) return kind === "coalesce" ? last : kind === "or";
    }
    return kind === "coalesce" ? last : kind === "and";
  }
  private decides(value: unknown): boolean {
    return this.kind === "coalesce" ? !isEmptyValue(value) : toBooleanValue(value) === (this.kind === "or");
  }
  /** Go on from the value at `at`, the first that waits. */
  private async wait(context: Context, at: number, first: Promise<unknown>): Promise<unknown> {
    const { values, kind } = this;
    let last = await first;
    for (let i = at; ;) {
      if (this.decides(last)) return kind === "coalesce" ? last : kind === "or";
      if (++i >= values.length) return kind === "coalesce" ? last : kind === "and";
      last = await values[i].run(context);
    }
  }
}

/** `$while`'s rounds: the condition run anew before each, `do` while it holds, at most `most` of them. */
function runWhile(test: Run, body: Run, most: unknown, context: Context): unknown {
  const max = most ?? Infinity;
  if (typeof max !== "number" || !(max >= 0) || (max !== Infinity && !Number.isInteger(max))) {
    throw new Error("$while: `max` takes a whole number of rounds");
  }
  let last: unknown;
  let rounds = 0;
  const round = (): unknown => {
    if (rounds++ >= max) throw new Error(`$while ran its ${max} rounds and its condition still holds`);
    return andThen(body.run(context), v => { last = v; });
  };
  // Rounds that finish synchronously run in this loop, each at the same stack
  // depth. The first to wait hands the rest to an async loop, which awaits
  // each in turn instead of chaining a promise per round.
  const rest = async (pending: Promise<unknown>, isCondition: boolean): Promise<unknown> => {
    if (isCondition) {
      if (!toBooleanValue(await pending)) return last;
      await round();
    } else await pending;
    while (toBooleanValue(await test.run(context))) await round();
    return last;
  };
  for (;;) {
    const holds = test.run(context);
    if (holds instanceof Promise) return rest(holds, true);
    if (!toBooleanValue(holds)) return last;
    const done = round();
    if (done instanceof Promise) return rest(done, false);
  }
}

// Jexs type name: arrays report "array" (not "object"), markup "html", and
// null/undefined are distinct. Everything else follows JS `typeof`.
function typeName(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (Array.isArray(value)) return "array";
  if (value instanceof Html) return "html";
  return typeof value;
}

// Shared emptiness rule for empty / coalesce: null, undefined, "",
// [] and a plain {} are empty; 0, false and any other object (a stream,
// a Date, a blob) are not.
function isEmptyValue(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return value === "";
  if (Array.isArray(value)) return value.length === 0;
  if (isObject(value)) {
    const proto = Object.getPrototypeOf(value);
    return (proto === Object.prototype || proto === null) && !hasAnyKey(value);
  }
  return false;
}
