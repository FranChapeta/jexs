# Jexs

**JSON Expression System**

A Jexs app is JSON. A step names the operation it runs with one `$`-prefixed key, dispatched to a typed Node class: `{ "$if": ..., "then": ..., "else": ... }`, `{ "$tag": "div", "content": [...] }`, `{ "$querySelect": "users", "where": ... }`. Nodes can be sync or async; the resolver walks the tree, dispatches on `$` keys, and threads a per-request context.

## Quick start

```bash
npx @jexs/create@latest my-app --env both
cd my-app
npm run dev
```

The generator scaffolds and installs a project with a starter `src/index.json`, a JSON schema for autocomplete in VS Code, and the MCP server and an `AGENTS.md` for coding agents. With `.` as the name it scaffolds into the current folder.

To see what a piece of JSON resolves to, `npx jexs eval page.json` prints it.

## A taste

**Pure logic** — variables, conditionals, building strings:

```json
[
  { "$setVars": { "name": { "$var": "request.query.name" } } },
  {
    "$if": { "$var": "name" },
    "then": { "$concat": ["Hello, ", { "$var": "name" }, "!"] },
    "else": "Hello, world!"
  }
]
```

Top-level arrays are step lists run sequentially. Each step can store its result back into context via `"$as": "varName"`.

**A server** — HTTP listener, routing, file-loaded pages:

```json
[
  { "$listen": 3000, "client": true, "do": [
    { "$session": "load" },
    { "$routes": {
      "methods": { "GET": { "$file": "pages/home.json" } },
      "children": {
        "users": { "children": {
          "*": {
            "paramName": "id",
            "paramRegex": "\\d+",
            "methods": { "GET": { "$file": "pages/user.json" } }
          }
        } }
      }
    } }
  ] }
]
```

Routes are a tree: `methods` handles the current path, `children` nests segments, and `*` captures a single param under `paramName` (here available to the page as `request.params.id`), optionally constrained by `paramRegex`, which must match the whole segment.

Setting `"client": true` makes the server serve the `@jexs/client` browser bundle and auto-inject the script tag into rendered `<head>` elements. The browser downloads the code behind some expressions, such as the WebGL and physics ones, the first time a page runs one; `"pathRules": [{ "path": "/play/**", "preload": ["glInit"] }]` beside `client` has the pages under `/play/` download it along with the script instead.

**An HTML page** — declarative element tree with reactive children:

```json
{ "$tag": "html", "content": [
  { "$tag": "head", "content": [{ "$tag": "title", "content": ["Users"] }] },
  { "$tag": "body", "content": [
    { "$tag": "h1", "content": ["Members"] },
    { "$tag": "ul", "content": [
      { "$map": { "$querySelect": "users", "limit": 50 }, "item": "user", "do":
        { "$tag": "li", "content": [{ "$var": "user.name" }] }
      }
    ] }
  ] }
] }
```

**A DOM event handler** — an element's `events`, rendered on the server and run in the browser:

```json
{ "$tag": "button", "content": ["Like"], "events": { "click": { "do": [
  { "$fetch": "/api/like", "method": "POST", "$as": "result" },
  { "$toggleClass": [{ "$var": "target" }, "liked"] }
] } } }
```

## Evaluation model

A few rules govern how every expression is resolved. Worth internalizing — they explain most "why didn't that work" moments.

**The `$` key is the expression.** An expression is an object with exactly one `$`-prefixed key, which says what it does (`$if`, `$map`, `$concat`, …); its other keys are options ("siblings"), and never run anything whatever they are called. A `$` key that names no known expression is an error, and so are two of them in one object.

**No `$` key, no expression.** An object without one is **data**: the resolver resolves each value and returns the object, so a row with a `count` or `file` column is never mistaken for an expression. Files are the exception, since a whole file is resolved as a template: load data files with `"data": true`. `{ "$file": "data/posts.json", "data": true }` returns the parsed JSON untouched.

**Values are data; they never run.** A slot may take an expression, which resolves once into what the slot needs. What it returns is data: a value read with `$var`, a request's body or a database row is not resolved again, even if it holds `$` keys. To run steps kept in a variable, ask for it with `{ "$runVar": "card" }`.

**Arrays are step lists; the last value wins.** A top-level array (and an `if`/`switch` branch that is an array) runs its elements in order and yields the **last** one's value. The global step keys, usable on any step, are `$`-prefixed too:

- `$as` — store a step's result in a named context variable: `{ "$var": "user.name", "$as": "name" }`, read later via `{ "$var": "name" }`.
- `$return` — short-circuit: a step resolving to `{ "$return": X }` ends the current array early and yields `X`. It escapes only that array; nest the wrapper to exit an outer one.
- `$catch` — a step array run if the expression throws, with `error` (`{ status, message }`) in context. A node that knows more about the failure binds it as a further variable: a failing `fetch` adds `response` (`{ status, ok, headers, body, url }`).
- `$then` — run the step without waiting for it, then run these steps with its value as `result`.
- `$bubble` — alongside `$as` or on a `$setVars`, write the variable in an enclosing scope: the nearest that has it as its own (a loop's item, a file's params, or one written there without `$bubble`), else the outermost the write can reach (the page, or the edge of a request).

**Iterating.** `map`, `filter`, `find` and `reduce` take the array as their value and the per-item template in `do`: `map` transforms each element, `filter` and `find` test it, and `reduce` folds it into an `accumulator` that starts at `initial`. Each exposes the current element as `item` (and `index`, plus `accumulator` for `reduce`); rename it with the `item` sibling — `{ "$filter": { "$var": "users" }, "do": { "$eq": [{ "$var": "u.role" }, "admin"] }, "item": "u" }`. Read it with `{ "$var": "item" }`.

## Packages

| Package | Purpose | Environment | npm |
|---|---|---|---|
| [`@jexs/core`](core) | Resolver engine + pure logic nodes (var, if, foreach, math, strings, arrays, dates) | any | [![npm](https://img.shields.io/npm/v/@jexs/core.svg)](https://www.npmjs.com/package/@jexs/core) |
| [`@jexs/physics`](physics) | `EntityStore`, collision, raycasting, GLB/GLTF loading | any | [![npm](https://img.shields.io/npm/v/@jexs/physics.svg)](https://www.npmjs.com/package/@jexs/physics) |
| [`@jexs/client`](client) | Browser DOM nodes, fetch, audio, WebSocket, lazy-loaded entrypoint | browser | [![npm](https://img.shields.io/npm/v/@jexs/client.svg)](https://www.npmjs.com/package/@jexs/client) |
| [`@jexs/gl`](gl) | WebGL rendering — lighting, shadows, SSAO, particles, text, post-processing | browser | [![npm](https://img.shields.io/npm/v/@jexs/gl.svg)](https://www.npmjs.com/package/@jexs/gl) |
| [`@jexs/server`](server) | HTTP, routing, DB (SQLite / MySQL / PostgreSQL), sessions, OAuth, email, web-push | Node.js | [![npm](https://img.shields.io/npm/v/@jexs/server.svg)](https://www.npmjs.com/package/@jexs/server) |
| [`@jexs/electron`](electron) | Desktop shell — windows, native dialogs, app paths, and a JSON-driven main process | Node.js + browser | [![npm](https://img.shields.io/npm/v/@jexs/electron.svg)](https://www.npmjs.com/package/@jexs/electron) |
| [`@jexs/mcp`](mcp) | MCP server exposing node introspection to Claude Code / Claude Desktop | Node.js | [![npm](https://img.shields.io/npm/v/@jexs/mcp.svg)](https://www.npmjs.com/package/@jexs/mcp) |
| [`@jexs/create`](create) | `npm create jexs` project scaffolder | Node.js | [![npm](https://img.shields.io/npm/v/@jexs/create.svg)](https://www.npmjs.com/package/@jexs/create) |

The MCP server runs with `npx -y @jexs/mcp` in any MCP client, or in Claude Code via `claude mcp add jexs -- npx -y @jexs/mcp`. Scaffolded projects have it set up already.

`@jexs/client` lazy-loads `@jexs/physics` and `@jexs/gl` only when nodes from those packages are first encountered in the JSON — pay for what you use.

## Building from source

```bash
npm install
npm run build           # tsc -b for all packages + JSON schema generation
npm run build:browser   # esbuild client bundle -> client/dist/browser/
```

## Conventions

- No emojis in code or docs.
- Prefer runtime guards over typecasting.
- Keep barrel `index.ts` concise — public API only.

## License

[MIT](LICENSE)
