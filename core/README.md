# @jexs/core

The resolver engine and pure-logic nodes for **Jexs** — a JSON expression system where every UI, route, or value is just JSON, interpreted at runtime by typed `Node` classes.

This package is environment-agnostic (no DOM, no Node.js APIs) and is the foundation every other `@jexs/*` package builds on.

> Part of [Jexs](https://github.com/FranChapeta/jexs).

## Install

```bash
npm install @jexs/core
```

## What's inside

**Resolver** — `createResolver(nodes)` returns a function that runs a template in a context, the way a template file is read: an array is a sequence of steps (the last step's value is the result), anything else one expression. Each step dispatches on its `$` key. Before a node's method runs, the resolver resolves the step's values, coerces each to the type its schema declares and checks it, so a method holds no resolving or checking of its own. Sync-first: no `Promise` is created unless an async node actually appears in the tree.

Every template runs compiled: read once into a tree of small runs, with each value the template writes out coerced and checked as it compiles. The second time the same object runs, what it compiles to is kept for as long as the object lives, so a template a server or a page runs again and again (a route, a handler, a file kept with `$as`) stops compiling, and one made for a single run (data that arrived once) is compiled and dropped. A step that edits a template in place (`$push` on a `$var`, a `$setVars` or `$as` with a dot path) has it compile anew the next time it runs; after editing one from JavaScript, call `resolver.forget(template)`. `createResolver(nodes, { compile: false })` compiles every template anew on every run.

**Core nodes** (`coreNodes`):

| Node | Keys | Purpose |
|---|---|---|
| `VariablesNode` | `var`, `setVars`, `runVar` | Read/write context by dot-path, and run steps held in a variable |
| `LogicNode` | `if`, `switch`, `while`, `and`, `or`, `not`, `eq`, `lt`, `gt`, ... | Branching, loops, comparisons |
| `ElementNode` | `tag`, `html` | Render an HTML element tree, escaping its text; trust a string as markup |
| `StringNode` | `concat`, `replace`, `split`, `trim`, `length`, `match`, `randomString`, ... | String ops |
| `ArrayNode` | `push`, `sort`, `slice`, `count`, `join`, `range`, ... | Array ops |
| `IteratorNode` | `foreach`, `map`, `filter`, `find`, `reduce` | Go through an array, or a stream as its values arrive |
| `StreamNode` | `stream`, `streamWrite`, `streamClose` | Streams of values, written while they are read |
| `ObjectNode` | `keys`, `values`, `entries`, `pick`, `omit`, `merge`, `groupBy`, `fromEntries`, ... | Object ops |
| `MathNode` | `add`, `avg`, `min`, `max`, `clamp`, `randomNumber`, `parseInt`, ... | Numeric ops |
| `ColorNode` | `toRgb`, `toHex`, `lighten`, `darken`, `mix`, `contrast`, ... | Color ops |
| `TranslationNode` | `translate`, `translateText`, `pluralForms` | Show the text the templates write in another language, from a `dictionary` (written out, from a file, or from a database's rows), with plural forms: element content and text attributes as they render, and text a step builds or chooses through `translateText`, on the page and the server; a page takes its server render's dictionary along. `pluralForms` lists the forms a language needs, to check a dictionary |
| `VectorNode` | `vectorAdd`, `vectorDot`, `vectorNormalize`, `vectorDistance`, `vectorLerp`, `vectorCross`, ... | Vector math, in any dimension: points in space or embeddings |
| `DateNode` | `dateNow`, `dateFormat`, `dateAdd`, `dateDiff`, ... | Dates |
| `TimerNode` | `interval`, `sleep` | Timing |
| `FetchNode` | `fetch` | HTTP requests |
| `ErrorNode` | `error` | Throw `{ status, message }` HTTP errors |

`WorkerNode` (`thread`, steps run off the main thread) is not in `coreNodes`: it needs the environment's worker, so `@jexs/client` and `@jexs/server` add it built with theirs.

## Quick example

```ts
import { createResolver, coreNodes } from "@jexs/core";

const resolve = createResolver(coreNodes());

const ctx = { user: { name: "Ada" } };

resolve({ $concat: ["Hello, ", { $var: "user.name" }, "!"] }, ctx);
// → "Hello, Ada!"

resolve({
  $if: { $var: "user.name" },
  then: { $concat: ["Welcome back, ", { $var: "user.name" }] },
  else: "Sign in"
}, ctx);
// → "Welcome back, Ada"
```

## Extending — write your own node

```ts
import { Node, type JexsNodeSchema, type Methods, type Options, createResolver, coreNodes } from "@jexs/core";

const schema = {
  shout: {
    type: "string",
    output: "string",
    markdownDescription: "Upper-cases a string and adds `times` exclamation marks.",
    siblings: { times: { type: "number", default: 1, description: "How many marks (default 1)." } },
  },
} as const satisfies JexsNodeSchema;

class ShoutNode extends Node implements Methods<typeof schema> {
  static schema = schema;

  shout(text: string, { times }: Options<typeof schema.shout>): string {
    return text.toUpperCase() + "!".repeat(times);
  }
}

const resolve = createResolver([...coreNodes(), new ShoutNode()]);
resolve({ $shout: { $var: "name" }, times: 2 }, { name: "ada" }); // → "ADA!!"
```

The method name `shout` becomes the op: a step with a `$shout` key routes to that method, and the step's other keys are its siblings. The static `schema` documents the op for the editor and the MCP server, and is what the resolver reads the step by: the method is called with the op's value, then the siblings by name, then the context and the step as written, every value resolved, coerced to its declared type and checked. A tuple value (`tuple: 2`) comes as one argument per item. `implements Methods<typeof schema>` has TypeScript check each method's parameters against its schema.

A sibling marked `lazy: true` (or `steps: true`) comes as written, for the method to keep or run when it chooses: a handler it registers, steps it sends elsewhere. It runs through `runSteps(steps, ctx)`, where an array is a sequence whose last value is the result. What a node keeps per resolver (a seed, timers) lives on its instance, and `dispose()` ends it with the resolver.

An op that decides what of its step runs (a branch, a loop body) compiles itself instead: its schema says `compile: true`, and its method is called once per step as the template compiles, with a `StepCompiler`, returning a `Run`, an object whose `run(context)` does what each run of the step does. `c.slot(key)` reads a declared key as a call would, `c.steps(template)` compiles a part of the step to run, and `c.body(template)` also says whether that part may keep or write its scope; each gives a `Run`. A small class holding them makes the cheapest `Run`, as its instances share their `run`:

```ts
const schema = {
  unless: {
    compile: true,
    markdownDescription: "Runs `then` when the condition is falsy.",
    siblings: { then: { required: true, lazy: true } },
  },
} as const satisfies JexsNodeSchema;

class Unless implements Run {
  constructor(private readonly condition: Run, private readonly then: Run) {}
  run(context: Context): unknown {
    return andThen(this.condition.run(context), v => (v ? undefined : this.then.run(context)));
  }
}

class UnlessNode extends Node implements Methods<typeof schema> {
  static schema = schema;

  unless(c: StepCompiler): Run {
    return new Unless(c.slot("$unless"), c.steps(c.step.then));
  }
}
```

An op that only reads its values and returns one, never keeping the context or writing a variable in it, says `pure: true` in its schema. A loop whose body runs only such ops shares one scope across its items instead of making one for each. An op that changes the array it is handed in place says `edits: true`, so a template kept compiled that holds that array compiles anew.

## License

[MIT](https://github.com/FranChapeta/jexs/blob/master/LICENSE)
