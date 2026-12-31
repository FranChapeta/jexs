# @jexs/mcp

[Model Context Protocol](https://modelcontextprotocol.io) server that lets Claude Code, Claude Desktop, and other MCP-aware tools introspect, check, and evaluate **Jexs** templates as you author them.

> Part of [Jexs](https://github.com/FranChapeta/jexs).

## Run it

To try it, point any MCP client at the npm package. It starts anywhere, and its tools work once
the working directory is a Jexs project with a generated `.jexs/`:

```json
{ "mcpServers": { "jexs": { "command": "npx", "args": ["-y", "@jexs/mcp"] } } }
```

In Claude Code, the same thing is one command (add `--scope project` to write it to the project's
`.mcp.json`):

```bash
claude mcp add jexs -- npx -y @jexs/mcp
```

On native Windows, some clients can't start `npx` directly: use `cmd` as the command and
`/c npx -y @jexs/mcp` as its arguments (`claude mcp add jexs -- cmd /c npx -y @jexs/mcp`).

For day-to-day work, install it alongside the CLI and point `.mcp.json` at the installed copy:

```bash
npm i -D @jexs/mcp @jexs/server
```

```json
{ "mcpServers": { "jexs": {
  "command": "node", "args": ["node_modules/@jexs/server/dist/cli.js", "run", "@jexs/mcp"] } } }
```

Projects scaffolded by `@jexs/create` get this already, with the server approved in Claude Code
(`enabledMcpjsonServers` in `.claude/settings.json`), and every tool that only reads. Claude Code asks
before `resolve_expression`, which can do whatever a template can. The `jexs` CLI launches it by resolving
its `package.json` `"jexs"` entry.

Prefer the installed copy over `npx -y @jexs/mcp` in a real project. The npx form fetches the
latest release on every editor launch (so it needs the network) and pairs that runtime with whatever
`.jexs/` schemas your *pinned* `@jexs/server` generated. When those drift far enough apart the
server says so and tells you to rerun `jexs schema`.

From a checkout of this repo (after `npm run build`):

```bash
node server/dist/cli.js run @jexs/mcp      # or: run mcp/src/index.json - speaks MCP over stdio
node mcp/test-driver.mjs                   # drives a full session and prints each response
npm test                                   # mcp/test/mcp.test.mjs asserts on that session
```

## From the shell

Given a tool's name, `jexs-mcp` answers once and exits, with the text the server gives. An agent whose
client has not loaded the server yet can work with these:

```bash
npx jexs-mcp search_expressions sort a list --package @jexs/core
npx jexs-mcp describe_expression map
npx jexs-mcp validate_file src/index.json
```

The words after the name are the tool's required input, and `--name value` sets any other. A tool that
fails writes to stderr and exits with 1. `resolve_expression` is not one of them: `npx jexs eval` prints
what a file or inline JSON resolves to. `npx jexs-mcp --help` lists the rest.

## Tools

| Tool | What it answers |
|---|---|
| `search_expressions` | "Which expression does X?" Looks for each word in the names, descriptions and options of every expression, and in the keys its options take, such as the page events of `events`. Forgives typos. The entry point. |
| `describe_expression` | "How do I write this one?" Owning class and package, description, return type, siblings (required ones marked, variant-specific ones scoped), variants, examples. Also covers the global step keys, and says which expression an option or event belongs to. |
| `list_nodes` | The whole surface, grouped by Node class, optionally filtered to one package. |
| `describe_def` | A shared `#/$defs/` shape, e.g. `_routeNode`. |
| `validate_file` | "Is this template valid?" Validates against the project's generated schema, the same one the editor uses. |
| `inspect_file` | Which expressions a file uses, keys that look like typos, and advisory lint for dispatch foot-guns. |
| `resolve_expression` | Runs a JSON expression against the live resolver. Takes optional `vars` to seed context. |

`resolve_expression` evaluates against a real server resolver with full node access, so it can read
files, make network calls and touch the database exactly as the app would.

## How it works

The only JavaScript is `bin/jexs-mcp.mjs`, the `npx` entry point, which hands `src/index.json` to
the `jexs` CLI's `run`. `jexs run @jexs/mcp` does the same by reading this package's
`package.json` `"jexs": "src/index.json"`, and runs that entry through a `[...coreNodes(), ...serverNodes({ root })]` resolver
rooted at the cwd. `FileNode` resolves a relative `{ file }` against the loading file's own
directory, so the template's siblings are just `"tools.json"`, `"walk.json"`, wherever the package is
installed; a `/`-prefixed path anchors at `root`, which is how it reads the target project's files.

The first tool call loads both artifacts `jexs schema` writes into the project's `.jexs/`, and a
later one loads them again when either has changed, so rerunning `jexs schema` needs no restart.
What `resolve_expression` can run stays as it was when the server started, so restart it after
upgrading Jexs. The artifacts:

- **`schema.json`** is the flat catalog: `byKey` (every expression with its prose, examples and return
  type), `byNode`, `extraDefs`, `keyPackage` / `nodePackage` / `keyNode` for attribution, `siblingDocs`,
  the flattened sibling list (own + per-variant + the Node's `commonSiblings`) that
  `describe_expression` renders, and `keyDocs`, the keys the values of those siblings take, by path
  (`events.keydown`). It is generated from each Node class's authored `static schema`, so it is documentation
  rather than validation.
- **`combined.schema.json`** is the JSON Schema document the editor validates against. The server
  uses it for two things: `validate_file` hands it to Ajv, and the global step keys (`$as`, `$return`,
  `$catch`, `$then`, `$bubble`) are read from its `$defs.exprFlat.properties`, which is where the
  generator already publishes them.

If neither loads, every tool says so and tells you to run `jexs schema`.

The rest of `src/`:

- `index.json` is the whole server: startup, the `stdioListen` NDJSON loop (which redirects
  `console.log` to stderr to keep stdout clean for protocol data), and a `$switch` on
  `message.method` for `initialize`, `tools/list`, `tools/call`, `ping`, notifications, and a
  JSON-RPC error for anything else.
- `catalog.json` reads the two artifacts and works out everything the tools look up in them. It leaves
  out the combined schema's `$id`, since Ajv refuses a second schema with the id of one it has.
- `call-tool.json` runs one tool, for the server and the shell alike; `cli.json` is the shell's side of it.
- `tools.json` is the tool list returned by `tools/list`.
- `search.json` ranks what `catalog.json` lists by the words of a query: ordinary words are left out,
  endings are ignored, a rare word counts for more than a common one, a name for more than a
  description, and a word nothing has is looked for as the closest one there is (`similar.json`).
- `walk.json` collects every key in a target file; `walk-unknown.json` finds `$` keys that name no
  expression, and options that are close to one their expression has; `walk-lint.json` flags the two
  dispatch foot-guns (an object with more than one `$` expression; an expression written without its
  `$`, which leaves the object as plain data). `suggest.json` finds the option meant. Each is preloaded once with `data: true` and recurses by `$runVar`-ing its own
  var, so none is re-read per node.

Errors are caught at two levels, because in a request/response protocol a dropped reply is worse
than an error: the client waits on it forever. A failing tool is caught on its own step and answered
as `{ content, isError: true }`, which is the shape an MCP client renders. Anything else that throws
is caught on the dispatch `switch` itself and answered with a JSON-RPC `-32603` for that id, which
covers `initialize`, `tools/list`, `ping` and the unknown-method branch as well.

## Jexs gotchas this shook out (notes for the curious)

Building a non-trivial program in the JSON surfaced a few sharp edges worth knowing:

- A step whose **value contains a `$return` key** halts the surrounding `runSteps` (that is how
  `$return` works). So binding any foreign data that might carry one, a file the user asked about,
  or `exprFlat.properties` (which literally has a `$return` key, since that is where the global
  step keys are published), ends the sequence instead. Bind it wrapped: `{ "$fromEntries": [["node", ...]] }`, then
  read `box.node`.
- A **bare `[]` is not a valid step.** `runSteps` requires every step to be an expression object, so
  a walker whose fallthrough branch was a literal `[]` threw on the first scalar leaf of any file.
- `$runVar`'s **`params` keys are literal names**, resolved per entry: you cannot spread a map that was
  computed at runtime through it. To seed context from dynamic data, build the step array instead and
  put a `setVars` step in front of the expression.
- `params` **re-resolves** its values, so to walk a Jexs template as data you must load it with
  `data: true` and pass it via a `var` (raw), never inline.

## License

[MIT](https://github.com/FranChapeta/jexs/blob/master/LICENSE)
