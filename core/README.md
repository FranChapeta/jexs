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
| `StringNode` | `concat`, `replace`, `split`, `trim`, `length`, `match`, `randomString`, ... | Text |
| `ArrayNode` | `push`, `sort`, `slice`, `count`, `join`, `range`, ... | Arrays |
| `IteratorNode` | `foreach`, `map`, `filter`, `find`, `reduce` | Go through an array, or a stream as its values arrive |
| `StreamNode` | `stream`, `streamWrite`, `streamClose` | Streams of values, written while they are read |
| `ObjectNode` | `keys`, `values`, `entries`, `pick`, `omit`, `merge`, `groupBy`, `fromEntries`, ... | Objects |
| `MathNode` | `add`, `avg`, `min`, `max`, `clamp`, `randomNumber`, `parseInt`, ... | Numbers |
| `ColorNode` | `toRgb`, `toHex`, `lighten`, `darken`, `mix`, `contrast`, ... | Colors |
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

## Streams

`$fetch` with `stream: true` gives the body as a stream as soon as the status is in, and the body downloads only as fast as the stream is read. It splits by the response's Content-Type: `text/event-stream` into Server-Sent Events, `application/x-ndjson` (also `application/ndjson` and `application/jsonl`) into one JSON value per line, other text and JSON into chunks of text, and anything else into chunks of bytes. For a server that labels its stream wrongly, or to split it into lines, take the bytes with `raw` and split them:

```json
{ "$streamSplit": { "$fetch": "https://example.com/export.log", "stream": true, "raw": true }, "kind": "lines" }
```

`$foreach`, `$map`, `$filter`, `$find` and `$reduce` go through a stream as its values arrive. `$map` and `$filter` give a stream of their own, which reads the source only as it is read, and with `parallel: n` up to `n` values ahead. An error in `do` cancels the source, and so does cancelling the new stream.

A stream `$stream` makes holds one value until it is read, so a write waits for a slow reader. On a Jexs server a stream lives as long as the request that made it: when the request ends, one that nothing reads is cancelled, and a `$streamWrite` still waiting on it throws. Elsewhere, a `$fetch` stream that is never read or cancelled keeps its request open until `timeout`.

## Translation

`$translate` sets a language and a `dictionary` for the rest of its scope. Text written in an element (its content, and attributes such as `title`, `alt`, `placeholder`, `label`, `aria-label` and a `<meta>` description's `content`) is looked up in it when it has a letter, a currency sign or a `%`:

```json
[
  { "$translate": "es", "dictionary": { "Save": "Guardar", "{0} items": { "one": "{0} elemento", "other": "{0} elementos" } } },
  { "$tag": "button", "content": "Save" },
  { "$tag": "p", "content": [{ "$var": "n" }, " items"] }
]
```

An array is one sentence: its other items, expressions and elements, are `{0}`, `{1}`... in order, and go where the translation puts them. The first number among them picks the plural form, as the language counts; give the source language a `dictionary` too to pluralize it. What an expression returns is not looked up, since it is data, except the text an element it returns was written with; `$translateText` translates a text where it is chosen or built.

The dictionary is a value like any other: a file (`{ "$file": "i18n/es.json" }`), or a table's rows:

```json
{ "$fromEntries": { "$querySelect": "translations", "columns": { "key": "original_text", "value": "translated_text" }, "where": { "language_code": "es" } } }
```

A page a server renders under a `$translate` takes its dictionary along: the browser fetches it from a URL of its own, which it keeps until it changes, and the page's handlers translate with it.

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

The method name `shout` becomes the expression: a step with a `$shout` key routes to that method, and the step's other keys are its siblings. The static `schema` documents it for the editor and the MCP server, and is what the resolver reads the step by: the method is called with the key's value, then the siblings by name, then the context and the step as written, every value resolved, coerced to its declared type and checked. A tuple value (`tuple: 2`) comes as one argument per item. `implements Methods<typeof schema>` has TypeScript check each method's parameters against its schema.

A sibling marked `lazy: true` (or `steps: true`) comes as written, for the method to keep or run when it chooses: a handler it registers, steps it sends elsewhere. It runs through `runSteps(steps, ctx)`, where an array is a sequence whose last value is the result. What a node keeps per resolver (a seed, timers) lives on its instance, and `dispose()` ends it with the resolver.

An expression that decides what of its step runs (a branch, a loop body) compiles itself instead: its schema says `compile: true`, and its method is called once per step as the template compiles, with a `StepCompiler`, returning a `Run`, an object whose `run(context)` does what each run of the step does. `c.slot(key)` reads a declared key as a call would, `c.steps(template)` compiles a part of the step to run, and `c.body(template)` also says whether that part may keep or write its scope; each gives a `Run`. A small class holding them makes the cheapest `Run`, as its instances share their `run`:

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

An expression that only reads its values and returns one, never keeping the context or writing a variable in it, says `pure: true` in its schema. A loop whose body runs only such expressions shares one scope across its items instead of making one for each. One that changes the array it is handed in place says `edits: true`, so a template kept compiled that holds that array compiles anew.

## License

[MIT](https://github.com/FranChapeta/jexs/blob/master/LICENSE)
