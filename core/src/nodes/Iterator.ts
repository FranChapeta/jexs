import { Node, childScope, toArray, type Context } from "./Node.js";
import { andThen, inOrder, inParallel } from "../Resolver.js";
import { SKIP, STOP, isStream, mapStream, readEach } from "../streams.js";
import { toBooleanValue } from "../helpers.js";
import type { JexsNodeSchema, JexsPropertySchema, Methods, Run, StepCompiler } from "../schema.js";

const PARALLEL = {
  type: ["boolean", "number"],
  description: "Run the items concurrently instead of one after another: `true` starts them all at once, a number `n` runs at most `n` at a time and starts the next as one finishes (to stay under an API's rate limit, say). The first error fails the op, and no item starts after it. Over a stream it takes a number, and reads at most that many values ahead; `true` throws there, as it would read the stream without limit.",
} as const satisfies JexsPropertySchema;

/** How many items `parallel` lets run at once: undefined for one after another. */
function parallelLimit(parallel: unknown): number | undefined {
  if (parallel === undefined || parallel === null || parallel === false) return undefined;
  if (parallel === true) return Infinity;
  if (typeof parallel === "number" && Number.isInteger(parallel) && parallel > 0) return parallel;
  throw new Error(`parallel takes true or a whole number above 0, got ${JSON.stringify(parallel)}`);
}

/** How many of a stream's values `parallel` lets run at once: a stream has no end to bound `true`. */
function streamLimit(op: string, limit: number | undefined): number {
  if (limit === Infinity) throw new Error(`${op} takes a number in parallel over a stream: true would read it without limit`);
  return limit ?? 1;
}

const schema = {
    foreach: {
      compile: true,
      pure: true,
      $ref: "#/$defs/_iterable",
      markdownDescription: "Iterates over an array, resolving `do` for each item, for side-effects or accumulation. Each iteration exposes the current element as `item` and its position as `index` (rename via the `item`/`index` siblings). Pass `parallel: true` to resolve all iterations concurrently, or a number to cap how many run at once.\n\nOver a stream, `do` runs for each value as it arrives, and the next value is read only once its steps finish; with `parallel: n`, once one of the `n` running finishes. An error in `do` cancels the rest of the stream.",
      outputDescription: "The **last** iteration's resolved value, not an array (an empty/absent input yields `null`). For an array `do`, that is the last step of the last iteration. Reach for `map` when you need a result per item, e.g. rendering N elements from a collection.",
      examples: [
        "{ \"$foreach\": { \"$var\": \"users\" }, \"item\": \"user\", \"do\": { \"$setVars\": { \"seen\": { \"$add\": [{ \"$var\": \"seen\" }, 1] } } } }",
      ],
      siblings: {
        do: {
          required: true,
          lazy: true,
          description: "Steps or expression to resolve for each item.",
        },
        item: {
          type: "string",
          default: "item",
          description: "Variable name for the current item (default `\"item\"`).",
        },
        index: {
          type: "string",
          default: "index",
          description: "Variable name for the current index (default `\"index\"`).",
        },
        parallel: PARALLEL,
      },
    },
    map: {
      compile: true,
      pure: true,
      $ref: "#/$defs/_iterable",
      output: "array",
      markdownDescription: "Transforms each item by running `do` for it.\nEach iteration exposes the current element as `item` and its position as `index` (rename via the `item`/`index` siblings).\n`do` runs as steps: an array is a step sequence whose last value (or a `$return`'s) is the item's result.\nPass `parallel` to run the items concurrently, all at once or a number at a time; the results keep the items' order whatever order they finish in.\n\nOver a stream it resolves at once to a stream of the results, in the source's order, reading the source only as that stream is read (with `parallel: n`, up to `n` values ahead); an error in `do` fails it and cancels the source.",
      outputDescription: "The results: an array, or a stream of them for a stream.",
      examples: [
        "{ \"$map\": { \"$var\": \"nums\" }, \"item\": \"num\", \"do\": { \"$multiply\": [{ \"$var\": \"num\" }, 2] } }",
        "{ \"$map\": { \"$var\": \"batches\" }, \"item\": \"batch\", \"parallel\": 4, \"do\": { \"$fetch\": \"https://api.openai.com/v1/embeddings\", \"method\": \"POST\", \"headers\": { \"Authorization\": { \"$concat\": [\"Bearer \", { \"$var\": \"env.OPENAI_API_KEY\" }] } }, \"body\": { \"model\": \"text-embedding-3-small\", \"input\": { \"$var\": \"batch\" } } } }",
      ],
      siblings: {
        item: {
          type: "string",
          default: "item",
          description: "Variable name for the current item (default `\"item\"`).",
        },
        index: {
          type: "string",
          default: "index",
          description: "Variable name for the current index (default `\"index\"`).",
        },
        do: {
          required: true,
          lazy: true,
          description: "Steps or expression run for each item; its result is the item's place in the new array.",
        },
        parallel: PARALLEL,
      },
    },
    filter: {
      compile: true,
      pure: true,
      $ref: "#/$defs/_iterable",
      output: "array",
      markdownDescription: "Returns the items of an array for which the `do` condition is truthy.\nEach iteration exposes the current element as `item` and its position as `index` (rename via the `item`/`index` siblings).\nPass `parallel` to test the items concurrently, all at once or a number at a time (a condition that calls an API, say); the kept items keep their order.\n\nOver a stream it resolves at once to a stream of the values kept, in the source's order, reading the source only as that stream is read (with `parallel: n`, up to `n` values ahead); an error in `do` fails it and cancels the source.",
      outputDescription: "The kept items: an array, or a stream of them for a stream.",
      examples: [
        "{ \"$filter\": { \"$var\": \"nums\" }, \"do\": { \"$gt\": [{ \"$var\": \"item\" }, 2] } }",
        "{ \"$filter\": { \"$var\": \"users\" }, \"do\": { \"$eq\": [{ \"$var\": \"u.role\" }, \"admin\"] }, \"item\": \"u\" }",
      ],
      siblings: {
        item: {
          type: "string",
          default: "item",
          description: "Variable name for the current item (default `\"item\"`).",
        },
        index: {
          type: "string",
          default: "index",
          description: "Variable name for the current index (default `\"index\"`).",
        },
        do: {
          required: true,
          lazy: true,
          description: "Steps or expression run for each item; the item is kept when the result is truthy.",
        },
        parallel: PARALLEL,
      },
    },
    find: {
      compile: true,
      pure: true,
      $ref: "#/$defs/_iterable",
      markdownDescription: "Returns the first item of an array for which the `do` condition is truthy.\nEach iteration exposes the current element as `item` and its position as `index` (rename via the `item`/`index` siblings).\n\nOver a stream it reads until the first match and cancels the rest.",
      outputDescription: "The first matching item (any type), or `undefined` if none match.",
      examples: [
        "{ \"$find\": { \"$var\": \"users\" }, \"do\": { \"$eq\": [{ \"$var\": \"item.role\" }, \"admin\"] } }",
        "{ \"$find\": { \"$var\": \"users\" }, \"do\": { \"$eq\": [{ \"$var\": \"u.role\" }, \"admin\"] }, \"item\": \"u\" }",
      ],
      siblings: {
        item: {
          type: "string",
          default: "item",
          description: "Variable name for the current item (default `\"item\"`).",
        },
        index: {
          type: "string",
          default: "index",
          description: "Variable name for the current index (default `\"index\"`).",
        },
        do: {
          required: true,
          lazy: true,
          description: "Steps or expression run for each item; the first item whose result is truthy is returned.",
        },
      },
    },
    reduce: {
      compile: true,
      pure: true,
      $ref: "#/$defs/_iterable",
      markdownDescription: "Reduces an array to a single value: the `do` reducer runs for each item, and what it returns is the next `accumulator`, starting from `initial`.\nEach iteration exposes the current element as `item`, its position as `index` and the running `accumulator` (rename via the `item`/`index`/`accumulator` siblings).\n\nOver a stream it reads every value as it arrives and resolves once the stream ends. With `initial: []` and `$push` it collects a stream into an array.",
      outputDescription: "The final accumulator value, typed by the reducer or initial value (the initial value is returned as-is for an empty array).",
      examples: [
        "{ \"$reduce\": { \"$var\": \"nums\" }, \"do\": { \"$add\": [{ \"$var\": \"accumulator\" }, { \"$var\": \"item\" }] }, \"initial\": 0 }",
        "{ \"$reduce\": { \"$var\": \"nums\" }, \"do\": { \"$add\": [{ \"$var\": \"total\" }, { \"$var\": \"n\" }] }, \"initial\": 0, \"item\": \"n\", \"accumulator\": \"total\" }",
      ],
      siblings: {
        item: {
          type: "string",
          default: "item",
          description: "Variable name for the current item (default `\"item\"`).",
        },
        index: {
          type: "string",
          default: "index",
          description: "Variable name for the current index (default `\"index\"`).",
        },
        accumulator: {
          type: "string",
          default: "accumulator",
          description: "Variable name for the running value (default `\"accumulator\"`).",
        },
        do: {
          required: true,
          lazy: true,
          description: "Steps or expression run for each item; its result becomes the next `accumulator`.",
        },
        initial: {
          description: "The accumulator's starting value (default: none, so the first `accumulator` is undefined).",
        },
      },
    },
} as const satisfies JexsNodeSchema;

const schemaDefs = {
  _iterable: {
    anyOf: [
      { type: "array", items: { $ref: "#/$defs/anyVal" } },
      { $ref: "#/$defs/_stream" },
    ],
    description: "What the iteration ops go through: an array, or a stream read as its values arrive.",
  },
};

/**
 * How many streams a loop has made that run its body later, as they are read,
 * in the scope it ran in (`$map` and `$filter` over a stream). Whether a loop
 * reads a stream is known only when it runs, so a body of pure ops can still
 * hand its scope to one: a round during which this grows keeps its scope.
 */
let streamed = 0;

/**
 * The scopes a loop runs its items in, one after another. While the body
 * neither keeps nor writes its scope (`reuse`), one scope serves every item,
 * its bindings set anew each round, until a round waits: that round keeps its
 * scope, and every item after it gets its own. A round that makes a stream
 * reading its scope (see `streamed`) keeps it too, and the next gets a new one.
 */
class ItemScopes {
  private shared: Context | null = null;
  /** `streamed` as the round began. */
  private mark = 0;

  constructor(
    private readonly context: Context,
    private readonly item: string,
    private readonly index: string,
    private reuse: boolean,
    private readonly accumulator?: string,
  ) {}

  at(value: unknown, at: number, accumulated?: unknown): Context {
    if (!this.reuse) return childScope(this.context, this.item, value, this.index, at, this.accumulator, accumulated);
    this.mark = streamed;
    const scope = this.shared;
    if (scope === null) return this.shared = childScope(this.context, this.item, value, this.index, at, this.accumulator, accumulated);
    scope[this.item] = value;
    scope[this.index] = at;
    if (this.accumulator !== undefined) scope[this.accumulator] = accumulated;
    return scope;
  }

  /** What a round gave: one that waits keeps its scope, so the rounds after it get their own. */
  settled(r: unknown): unknown {
    if (r instanceof Promise) {
      this.reuse = false;
      this.shared = null;
    } else if (streamed !== this.mark) {
      this.shared = null;
    }
    return r;
  }
}

/**
 * A loop, compiled: what it reads (its items, the names it binds and, for most,
 * how many run at once), its body, and whether the body may keep or write its
 * scope. Each loop reads those values, then runs over them (`over`).
 */
abstract class Loop implements Run {
  constructor(protected readonly read: Run<readonly unknown[]>, protected readonly body: Run, protected readonly keeps: boolean) {}
  run(context: Context): unknown {
    return andThen(this.read.run(context), values => this.over(values, context));
  }
  protected abstract over(values: readonly unknown[], context: Context): unknown;

  /**
   * The body run for each of `items` in order, in `scopes`, each result handed
   * to `take`; `take` returning true stops there. Sync-first: rounds that finish
   * at once go round one plain loop, and the first that waits hands the rest to
   * an async loop, which awaits only the rounds that wait.
   */
  protected each(items: readonly unknown[], scopes: ItemScopes, take: (v: unknown, at: number) => boolean | void): void | Promise<void> {
    const { body } = this;
    for (let at = 0; at < items.length; at++) {
      const r = scopes.settled(body.run(scopes.at(items[at], at)));
      if (r instanceof Promise) return this.rest(items, scopes, take, r, at);
      if (take(r, at)) return;
    }
  }

  private async rest(items: readonly unknown[], scopes: ItemScopes, take: (v: unknown, at: number) => boolean | void, first: Promise<unknown>, at: number): Promise<void> {
    if (take(await first, at)) return;
    for (let next = at + 1; next < items.length; next++) {
      const r = this.body.run(scopes.at(items[next], next));
      if (take(r instanceof Promise ? await r : r, next)) return;
    }
  }
}

class Foreach extends Loop {
  protected over([items, item, index, parallel]: readonly unknown[], context: Context): unknown {
    const { body } = this;
    const limit = parallelLimit(parallel);
    // A stream's values run as they arrive, the next read only once a run
    // finishes. The value is the last one's result, whichever finishes last.
    if (isStream(items)) {
      let last: unknown = null;
      let lastIndex = -1;
      return readEach(items, (value, at) => andThen(body.run(childScope(context, String(item), value, String(index), at)), v => {
        if (at > lastIndex) {
          last = v;
          lastIndex = at;
        }
      }), streamLimit("foreach", limit)).then(() => last);
    }
    // foreach iterates for effect/accumulation and yields the LAST iteration's
    // value (empty input → null). Use `map` when you need an array of every
    // result (e.g. rendering N elements from a collection).
    const arr = toArray(items);
    if (arr.length === 0) return null;
    if (limit !== undefined) {
      return inParallel(arr.length, limit, at => body.run(childScope(context, String(item), arr[at], String(index), at)))
        .then(results => results[results.length - 1]);
    }
    const scopes = new ItemScopes(context, String(item), String(index), !this.keeps);
    let last: unknown = null;
    return andThen(this.each(arr, scopes, v => { last = v; }), () => last);
  }
}

class MapLoop extends Loop {
  protected over([arr, item, index, parallel]: readonly unknown[], context: Context): unknown {
    const { body } = this;
    const limit = parallelLimit(parallel);
    if (isStream(arr)) {
      streamed++;
      return mapStream(arr, (value, at) => body.run(childScope(context, String(item), value, String(index), at)), streamLimit("map", limit));
    }
    const items = toArray(arr);
    if (limit !== undefined) {
      return inParallel(items.length, limit, at => body.run(childScope(context, String(item), items[at], String(index), at)));
    }
    const scopes = new ItemScopes(context, String(item), String(index), !this.keeps);
    const results = new Array<unknown>(items.length);
    return andThen(this.each(items, scopes, (v, at) => { results[at] = v; }), () => results);
  }
}

class Filter extends Loop {
  protected over([arr, item, index, parallel]: readonly unknown[], context: Context): unknown {
    const { body } = this;
    const limit = parallelLimit(parallel);
    if (isStream(arr)) {
      streamed++;
      return mapStream(arr, (value, at) =>
        andThen(body.run(childScope(context, String(item), value, String(index), at)), v =>
          toBooleanValue(v) ? value : SKIP), streamLimit("filter", limit));
    }
    const items = toArray(arr);
    if (limit !== undefined) {
      return inParallel(items.length, limit, at => body.run(childScope(context, String(item), items[at], String(index), at)))
        .then(kept => items.filter((_, at) => toBooleanValue(kept[at])));
    }
    const scopes = new ItemScopes(context, String(item), String(index), !this.keeps);
    const results: unknown[] = [];
    return andThen(this.each(items, scopes, (v, at) => {
      if (toBooleanValue(v)) results.push(items[at]);
    }), () => results);
  }
}

class Find extends Loop {
  protected over([arr, item, index]: readonly unknown[], context: Context): unknown {
    const { body } = this;
    let found: unknown;
    if (isStream(arr)) {
      return readEach(arr, (value, at) =>
        andThen(body.run(childScope(context, String(item), value, String(index), at)), v => {
          if (!toBooleanValue(v)) return undefined;
          found = value;
          return STOP;
        })).then(() => found);
    }
    const items = toArray(arr);
    const scopes = new ItemScopes(context, String(item), String(index), !this.keeps);
    return andThen(this.each(items, scopes, (v, at) => {
      if (!toBooleanValue(v)) return false;
      found = items[at];
      return true;
    }), () => found);
  }
}

class Reduce extends Loop {
  protected over([arr, item, index, accumulatorName, initial]: readonly unknown[], context: Context): unknown {
    const { body } = this;
    let accumulator: unknown = initial;
    const scopes = new ItemScopes(context, String(item), String(index), !this.keeps && !isStream(arr), String(accumulatorName));
    const step = (value: unknown, at: number) =>
      andThen(scopes.settled(body.run(scopes.at(value, at, accumulator))), v => { accumulator = v; });
    if (isStream(arr)) return readEach(arr, step).then(() => accumulator);
    const items = toArray(arr);
    return andThen(inOrder(items.length, at => step(items[at], at), () => {}), () => accumulator);
  }
}

/** A loop as `make` builds it from what it reads (`keys`) and its `do` body. */
function compileLoop(c: StepCompiler, keys: readonly string[], make: new (read: Run<readonly unknown[]>, body: Run, keeps: boolean) => Loop): Run {
  const read = c.slots(keys);
  const { run, keeps } = c.body(c.step.do);
  return new make(read, run, keeps);
}

export class IteratorNode extends Node implements Methods<typeof schema> {
  static schema = schema;
  static schemaDefs = schemaDefs;

  foreach(c: StepCompiler): Run {
    return compileLoop(c, ["$foreach", "item", "index", "parallel"], Foreach);
  }

  map(c: StepCompiler): Run {
    return compileLoop(c, ["$map", "item", "index", "parallel"], MapLoop);
  }

  filter(c: StepCompiler): Run {
    return compileLoop(c, ["$filter", "item", "index", "parallel"], Filter);
  }

  find(c: StepCompiler): Run {
    return compileLoop(c, ["$find", "item", "index"], Find);
  }

  reduce(c: StepCompiler): Run {
    return compileLoop(c, ["$reduce", "item", "index", "accumulator", "initial"], Reduce);
  }
}
