# Jexs project

This app is written in [Jexs](https://jexs.dev): JSON that a resolver runs. Pages, routes, queries and event handlers are all JSON files under `src/`.

## Rules

1. **Write JSON, not JavaScript.** Add no `.js`, `.mjs` or `.ts` files: no server file, no bootstrap, no page script, no `import` of `@jexs/core`. The `jexs` CLI runs the JSON directly.
2. **Test with the CLI, not with a script.** To see what a piece of JSON gives, use `jexs eval` (below).
3. **Look expressions up, don't guess them.** The names are not JavaScript's, and the reference is installed with the project: search it, rather than reading the packages in `node_modules`.
4. **Search before deciding one is missing.** Say what it should do, in a few words. If there is none, tell the user and ask before adding code: a custom expression is a node package, not a script beside the app.
5. **Validate each file you write**, before running the app.

## Commands

The `jexs` MCP server has the tools in the middle column. If they are not in your session, use the commands on the right, which give the same answers, and ask the user to reload their client and approve the `jexs` server.

| To | MCP tool | Shell |
|---|---|---|
| Find an expression, an option or an event by what it does | `search_expressions` | `npx jexs-mcp search_expressions key pressed` |
| Read an expression's options, return type and examples | `describe_expression` | `npx jexs-mcp describe_expression map` |
| Check a file against the schema | `validate_file` | `npx jexs-mcp validate_file src/index.json` |
| Find typos and expressions missing their `$` | `inspect_file` | `npx jexs-mcp inspect_file src/index.json` |
| See what JSON resolves to | `resolve_expression` | `npx jexs eval src/page.json src` |

`jexs eval` takes a file, the JSON itself (`npx jexs eval '{ "$add": [1, 2] }'`) or `-` for stdin, and prints the result. Windows PowerShell strips the quotes from inline JSON, so use a file there. `jexs run` prints nothing by itself: no output does not mean it failed.

## Syntax

- An expression is an object with one key starting with `$`, which says what it does. Its other keys are options. A step is an expression in a list of them.
- An object with no `$` key is data. Expressions inside it still run.
- An array where steps are expected (a file, `do`, `then`) runs in order, and the last step's value is the result.
- `"$as": "name"` on a step stores its result, `{ "$setVars": { … } }` stores several, and `{ "$var": "name.path.0" }` reads.
- `"$catch": [ … ]` on a step runs when it fails, with the error in `error`.

## How to lay out an app

- **One routine per file.** A routine is a file of steps that does one thing. An event handler, a route or another routine runs it by name, so nothing is written twice and a handler stays a line or two.
- **A routine kept in a variable** is loaded once with `$file` and `data: true`, and run with `{ "$runVar": "lib.save", "params": { "id": 7 } }`. Give `params` every time, `{}` when it takes none: without them its `$as` names overwrite the caller's.
- **Pass everything a routine reads.** A param left out is not missing: the caller's variable of that name is read instead.
- **Comments are rarely needed**: the JSON and a good file name say what a routine does. For a reason they can't show, add a step of its own, `{ "comment": "…" }`. On a `$tag` it would be an attribute in the page.
- **Leave early.** `{ "$if": …, "then": { "$return": … } }` at the top keeps the rest flat, where an `else` around it all would not.
- **Name a value once.** Give a step `$as` rather than nesting it five deep or working it out twice. The entries of a `$setVars` run in order, so one can read those before it.
- **Content, settings and tables are data files**, and the steps read them.
- **A list has one handler**, on its container: `"events": { "click": { "target": "[data-id]", "do": […] } }`. Each row carries its variables as `"params": { "id": … }`, which the handler reads with `$var`.
- **Scripts are JSON too**: `jexs run scripts/import.json src -- file.csv --dry` gives `args._` and `args.dry`.

## Mistakes to avoid

**An expression without its `$` is plain data.** Nothing fails: the object comes back as it was written. `inspect_file` finds these.

- Wrong: `{ "concat": ["Hello, ", "Ada"] }`
- Right: `{ "$concat": ["Hello, ", "Ada"] }`

**An object is one expression, and its options take no `$`.** Only `$as`, `$return`, `$catch`, `$then` and `$bubble` go beside any of them. To use two, nest one in the other or write two steps.

- Wrong: `{ "$map": [1, 2], "$do": { "$var": "item" } }`
- Right: `{ "$map": [1, 2], "do": { "$var": "item" } }`

**A variable's name has no `$`.** The first one reads a variable that does not exist, which gives nothing and no error.

- Wrong: `{ "$var": "$name" }`
- Right: `{ "$var": "name" }`

**`$foreach` returns only the last value.** Use `$map` for a list of results, such as the rows of a table.

- Wrong: `{ "$foreach": [1, 2], "do": { "$add": [{ "$var": "item" }, 1] } }`
- Right: `{ "$map": [1, 2], "do": { "$add": [{ "$var": "item" }, 1] } }`

**An array in `then`, `else` or a `$switch` case is steps, and gives the last one's value.** Put several elements in one container.

- Wrong: `{ "$if": true, "then": [{ "$tag": "h2", "content": "A" }, { "$tag": "p", "content": "B" }] }`
- Right: `{ "$if": true, "then": { "$tag": "div", "content": [{ "$tag": "h2", "content": "A" }, { "$tag": "p", "content": "B" }] } }`

**`$return` in such an array ends only that array.** Written as an object it ends the steps around the `$if`.

- Wrong: `[{ "$if": true, "then": [{ "$return": "early" }] }, { "$concat": ["late"] }]`
- Right: `[{ "$if": true, "then": { "$return": "early" } }, { "$concat": ["late"] }]`

To run other steps first, nest it: `"then": [{ … }, { "$return": { "$return": "early" } }]`.

**A list a step gives is wrapped in `$return`.** A bare array in a `do` is steps, so this one fails. An object needs no wrapping.

- Wrong: `{ "$map": [1, 2], "do": [{ "$var": "item" }, 0] }`
- Right: `{ "$map": [1, 2], "do": [{ "$return": [{ "$var": "item" }, 0] }] }`

**`$file` runs what it loads.** A list in a data file is run as steps, so only its last item comes back. `data: true` gives the file's JSON as it is.

- Wrong: `{ "$file": "data.json" }`
- Right: `{ "$file": "data.json", "data": true }`

**Text has no interpolation.** Outside an element, use `$concat`.

- Wrong: `{ "$tag": "p", "content": "Hello, $name" }`
- Right: `{ "$tag": "p", "content": ["Hello, ", { "$var": "name" }] }`

**A string is never markup.** `$concat` and `$join` make text, which is escaped. `$html` trusts a string as markup: use it for markup the app wrote or fetched from itself (`{ "$html": { "$fetch": "/fragment" } }`), never for request data.

- Wrong: `{ "$tag": "p", "content": { "$concat": ["Hi ", { "$tag": "b", "content": "Ada" }] } }`
- Right: `{ "$tag": "p", "content": ["Hi ", { "$tag": "b", "content": "Ada" }] }`

**A template kept in a variable is data until `$runVar`.** `$var` hands it over without running it, and an object as content renders as nothing.

- Wrong: `{ "$tag": "div", "content": { "$var": "card" } }`
- Right: `{ "$tag": "div", "content": { "$runVar": "card", "params": { "title": "Hi" } } }`

**A missing value is not `null`.** For a fallback, `{ "$coalesce": [{ "$var": "missing" }, "default"] }`.

- Wrong: `{ "$eq": [{ "$var": "missing" }, null] }`
- Right: `{ "$empty": { "$var": "missing" } }`

**A write inside a loop, a file or a handler stays there.** In the browser each event runs in a scope of its own, holding `event`, `target` and `value`: state that later events read takes `$bubble` too.

- Wrong: `[{ "$setVars": { "total": 0 } }, { "$foreach": [1, 2], "do": { "$setVars": { "total": { "$add": [{ "$var": "total" }, { "$var": "item" }] } } } }, { "$var": "total" }]`
- Right: `[{ "$setVars": { "total": 0 } }, { "$foreach": [1, 2], "do": { "$setVars": { "total": { "$add": [{ "$var": "total" }, { "$var": "item" }] } }, "$bubble": true } }, { "$var": "total" }]`

**What comes from a request or a field is text.** `$eq` compares types too, so `"7"` is not `7`.

- Wrong: `{ "$eq": [{ "$var": "id" }, 7] }`
- Right: `{ "$eq": [{ "$parseInt": { "$var": "id" } }, 7] }`

**An empty list and the text `"0"` are false in `$if`.** Compare a text or id that can be `"0"`.

- Wrong: `{ "$if": { "$var": "zero" }, "then": "given", "else": "none" }`
- Right: `{ "$if": { "$neq": [{ "$var": "zero" }, ""] }, "then": "given", "else": "none" }`

**Events go in `events`, not in `on…` attributes.** The steps in `do` run in the browser when the event fires. There is no page script to put a function in.

- Wrong: `{ "$tag": "button", "onclick": "save()", "content": "Save" }`
- Right: `{ "$tag": "button", "events": { "click": { "do": [{ "$setProp": ["#status", "textContent", "Saved"] }] } }, "content": "Save" }`

## When an expression is really missing

This is rare: files, images, audio, video, sockets, dates, cryptography and more are built in, so search first, then ask (rule 4). What does call for one is a file format or a library, such as zip files. It is a small package in `packages/`, the one place for JavaScript:

- `packages/zip/package.json`: `{ "name": "@my-app/zip", "version": "1.0.0", "type": "module", "main": "index.js", "jexs": { "nodes": "index.js", "env": "node" }, "dependencies": { "fflate": "^0.8.4" }, "peerDependencies": { "@jexs/core": "*" } }`. `env` is `browser`, `node` or `both`: what isn't for the browser stays out of the bundle. The name must not start with `@jexs/`.
- `packages/zip/index.js`: a class for the expressions, whose `schema` describes them. Export it, as the tools above know only those of exported classes.

```js
import { Node } from "@jexs/core";
import { zipSync } from "fflate";

export class ZipNode extends Node {
  static schema = {
    zip: {
      type: "array",
      output: { type: "object" },
      markdownDescription: "Makes a zip of a list of `{ name, data }`, where `data` is a file or a blob.",
      siblings: { level: { type: "number", default: 6, description: "How hard to compress, from 0 to 9." } },
    },
  };

  async zip(files, { level }) {
    const entries = await Promise.all(files.map(async ({ name, data }) => [name, new Uint8Array(await data.arrayBuffer())]));
    return new Blob([zipSync(Object.fromEntries(entries), { level })], { type: "application/zip" });
  }
}

export default () => [new ZipNode()];
```

Install it with `npm install ./packages/zip`, then run `npm run schema` and bundle again. Give it the general job (`$zip`), and leave what the app does with it in JSON.
