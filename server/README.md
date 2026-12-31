# @jexs/server

Node.js server runtime for **Jexs** — HTTP, routing, database (SQLite / MySQL / PostgreSQL via knex), sessions, OAuth, email, web-push, WebSocket, Tailwind, file I/O, caching.

Your whole server — entry point, request handlers, queries, sessions, email templates — is JSON, loaded and resolved per request.

> Part of [Jexs](https://github.com/FranChapeta/jexs).

## Install

```bash
npm install @jexs/server @jexs/core
```

## What's inside

**Server** — a small wrapper around Node's `http` and `ws` servers, started from JSON with `$listen`.

**Nodes** (`serverNodes`):

| Node | Keys | Purpose |
|---|---|---|
| `ServerNode` | `listen` | Start an HTTP listener per `listen` step (port `0` takes any free one; the step returns the port); can auto-serve the `@jexs/client` bundle |
| `RouterNode` | `routes` | Path-based routing with `*` / `**` segment capture |
| `FileNode` | `file`, `fileExists`, `fileStat`, `fileDelete`, `directory`, `directoryCreate`, `disk` | Load JSON files as sub-templates, read/write/copy/move/delete files, list and create directories, report disk usage |
| `DatabaseNode` | `database` | Named connections (SQLite, MySQL, PostgreSQL), picked with `connection`: `connect` (a SQLite one loading `extensions` such as `sqlite-vec` for vector search), `close`, `raw`, `info`, the `tables` and `views` it has, steps run in a `transaction`, and steps run under a `validator` that every query and table or view change they make on it passes |
| `DatabaseTableNode` | `tableCreate`, `tableSync`, `tableAlter`, `tableRename`, `tableColumns`, `tableDrop` | Tables, from table documents: create them, make the database match (`tableSync`), alter columns and indexes, and list any table's columns as the database reports them (`tableColumns`) |
| `DatabaseViewNode` | `viewCreate`, `viewSync`, `viewDrop`, `viewRefresh` | Read-only views, from view documents (a table document with `view`, the table it reads `from` and `$querySelect`'s clauses): create them, rebuild them (`viewSync`), refresh PostgreSQL materialized ones |
| `DatabaseQueryNode` | `querySelect`, `queryInsert`, `queryUpsert`, `queryUpdate`, `queryDelete`, `queryCount` | Rows, each op valued by its table; a select's `columns` take expressions by name: arithmetic and functions over columns, and aggregates of them (`sum`, `avg`, `min`, `max`, `count`, their `Distinct` forms, and `join` for a group's values in one string) |
| `SchemaNode` | `schema` | JSON Schema: `register` schemas (a table document as `table/<name>`, a view document as `view/<name>`) that route bodies, rows and other schemas can `$ref`, `unregister`, `list`, `validate` |
| `SessionNode` | `session` | Cookie-backed sessions, kept in a cache: `load`, set values (with `regenerate: true` at login), `destroy` |
| `CryptoNode` | `hash`, `verify`, `sha256`, `hmac`, `encrypt`, `decrypt`, `uuid`, `timingSafeEqual` | Crypto helpers |
| `OAuthNode` | `oauth` | Generic OAuth2 (Google, GitHub, ...): `configure`, `authUrl`, `exchange`, `refresh`, `userInfo`; the login's state and PKCE verifier wait in the session, so a callback is just `{ "$oauth": "exchange" }` |
| `EmailNode` | `email`, `emailConnect` | SMTP via nodemailer |
| `WebPushNode` | `webpush`, `webpushKey` | Browser push over VAPID, with keys derived from the app secret |
| `WebSocketNode` | `socketAccept`, `socketSend`, `socketSendTo`, `socketBroadcast`, `socketJoin`, `socketLeave`, `socketClose`, `socketCount`, `socketList` | WebSocket server |
| `CacheNode` | `cacheConnect`, `cacheGet`, `cacheSet`, `cacheDelete`, `cacheHas`, `cache` | Named caches (memory, Redis, Memcached), picked with `connection` |
| `TailwindNode` | `tailwind` | On-demand Tailwind CSS generation |
| `DeferNode` | `defer` | Stream a slow part of a page: a `loader` placeholder renders at once, and the content replaces it once resolved |
| `StdioNode` | `stdioListen`, `stdioWrite`, `stdioPrompt`, `stdioClose` | Process I/O |

## Quick example — full server in JSON

`src/app.json`:

```json
[
  { "$database": "connect", "filename": "data.db" },
  { "$schema": "register", "path": "db/tables" },
  { "$tableSync": "*" },

  { "$listen": 3000, "client": true, "do": [
    { "$session": "load" },

    { "$routes": {
      "methods": { "GET": { "$file": "pages/home.json" } },
      "children": {
        "api": { "children": {
          "users": { "methods": {
            "GET": { "do": [
              { "$querySelect": "users", "orderBy": { "id": "desc" }, "limit": 50 }
            ] },
            "POST": {
              "body": { "type": "object", "required": ["name"], "properties": { "name": { "type": "string" } } },
              "do": [
                { "$queryInsert": "users", "data": { "$var": "request.body" } }
              ]
            }
          } }
        } },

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

Routes are a tree, not flat path strings: `methods` handles the current path (keyed by HTTP verb), `children` nests path segments, `*` captures a single segment under `paramName` (constrained by an optional `paramRegex`, which must match the whole segment), and `**` captures the remainder. A captured param is exposed to the handler as `request.params` (`request.params.id` above), beside the query string as `request.query` and the parsed body as `request.body`. A handler is a `$file` step to render or a `do` of steps, not both, or an expression that resolves to one of those, and anything else is an error rather than a response. What the `$listen` steps yield, a `$return`'s value or the last step's, is the response: HTML (what `$tag` and `$html` return) is sent as `text/html`, a string as `text/plain` and any other value as JSON, and a response object (one with a `response`, its body) chooses how with `responseStatus`, `responseType` and `responseHeaders`, as `{ "response": "/login", "responseType": "redirect" }` or `{ "response": { "id": 7 }, "responseStatus": 201 }` do. A handler may also declare `queryParams` and/or `body` JSON Schemas, validated against `request.query` / `request.body` and returning a 400 on failure.

A route node can also be a step that produces one. It is resolved only when the matcher reaches it, after the params above it are captured into `request.params`, so `"admin": { "$if": { "$var": "session.admin" }, "then": { "$var": "adminRoutes" } }` adds the admin subtree only for admins, and a failed condition leaves no node there. Hold such a subtree by reference, stored with `{ "$setVars": { "adminRoutes": { ... } }, "data": true }` or loaded with `{ "$file": "routes/admin.json", "data": true }`: `$if` resolves the branch it picks, so an inline subtree would run its handlers.

A response is compressed, with brotli or gzip as the client's `Accept-Encoding` takes, when it is text (HTML, JSON, plain text) of 1 KiB or more; a page with deferred parts is compressed as each part goes out, so it still arrives in parts. A stream body, a response that sets its own `Content-Encoding` or `Content-Length`, and one with `Cache-Control: no-transform` go out as they are. `$listen`'s `compress: false` turns it off, for a proxy in front that compresses.

A 200 to a GET or HEAD carries an `ETag` made from its body, or the one it sets in `responseHeaders`, and a client that sends it back as `If-None-Match` while it still holds is answered `304 Not Modified`: the headers, any cookies among them, and no body. The steps still run; what is saved is the transfer. A stream body and a page with deferred parts are sent as they are made, so they carry none. A form's CSRF token, masked anew on every response, is left out of the tag, which changes with the session's token instead.

## Security defaults

These are on without any configuration:

- **CSRF.** On a POST, PUT, PATCH or DELETE that carries a session cookie, every `$session` op first checks the session's token, sent as the `_csrf` body field or the `x-csrf-token` header, and answers 403 without it. A page that loads `@jexs/client` sends it on its own, on its `$fetch` calls and its form posts, read from the `csrf` cookie the session sets; a page served without the client gets the field rendered into its forms once there is a session, masked anew on every response so that a compressed page never repeats the token (which would let an attacker who echoes guesses into the page read it from the response's size, the BREACH attack).
- **Cross-site requests.** A state-changing request or WebSocket upgrade that a browser sends from another site's page is refused with 403 before any step runs. Requests from outside a browser (webhooks, scripts) pass. Allow other origins with `$listen`'s `trustedOrigins`.
- **Session ids.** A cookie naming a session the server doesn't hold is never adopted, so a planted cookie can't choose a user's session. Log in with `{ "$session": { "user_id": ... }, "regenerate": true }`, which also moves the session to a new id and token.
- **Session cookies.** In production (`NODE_ENV=production`, which `jexs run --prod` sets) and whenever the app's URL is https, the session's cookies are `Secure`, and its id's is named `__Host-sid`, which a browser accepts only from this exact host.
- **Proxies.** `X-Forwarded-Host` and `X-Forwarded-Proto` are ignored, since any client can send them, unless `$listen` has `trustProxy: true` because a proxy in front sets them.
- **Secrets.** `$encrypt`, `$decrypt` and `$webpush` key off `APP_SECRET`. In production it must be set; elsewhere a `secret.key` file is generated once in the templates root (`src/` by default) as a fallback, which a scaffolded project's `.gitignore` leaves out. Changing the secret makes what was encrypted unreadable and invalidates every push subscription.
- **Caching.** `{ "$session": "load" }` reads a session and starts none, so a visitor with nothing stored, as every crawler is, is sent no cookie, and a page goes out with the `Cache-Control` it sets, or none. A session starts when a value is first set. The response that sets its cookies also gets `private="Set-Cookie"`, added to its own `Cache-Control` when it has one, so a shared cache never hands one visitor's cookies to another. A page that renders the session's token into a form (one served without `@jexs/client`) is that visitor's alone and is sent `private` whatever it set. A response that is already `private` or `no-store` is left as it is. Static files are served before any session is read and carry their own `Cache-Control`. By default it is `no-cache` outside production, an hour in it, and a year for the bundle's hashed `/chunks/`. `$listen`'s `pathRules` sets it, or any other header, per path and in every environment: `[{ "path": "/img/**", "staticHeaders": { "Cache-Control": "public, max-age=86400" } }]`. The older `staticHeaders` list, whose rules have `headers`, still works.
- **Preloading.** The browser downloads the code behind some ops, such as the WebGL and physics ones, the first time a page runs one. A rule in `pathRules` with `preload` has the pages at its paths download it along with the client script instead: `[{ "path": "/play/**", "preload": ["glInit"] }]`. Each op brings those that load with it, so one per group is enough.
- **Source maps.** `.map` files in `public/` are not served, so a deploy can't hand out the app's own sources; the client bundle's maps still are.
- **Values are data.** Request bodies, rows and anything read with `$var` render as values; steps inside them never run.

Run with the `jexs` CLI — it resolves the entry as steps, and each `listen` step in it binds a port (add more `listen` steps to serve more ports). The second argument is the root a `/`-prefixed path anchors at; without it, the current directory:

```bash
jexs run app/index.json app
```

`jexs run` prints nothing of its own, so stdout is the app's. To see what JSON resolves to, `jexs eval` prints it, a string or markup as it is and anything else as JSON. It takes a file, the JSON itself, or `-` for JSON on stdin, then the same root, `--log` and app arguments as `run`:

```bash
jexs eval app/pages/home.json app
jexs eval '{ "$add": [1, 2] }'
echo '{ "$add": [1, 2] }' | jexs eval -
```

Windows PowerShell strips the quotes from inline JSON, so use a file or stdin there. A result that is missing prints nothing but a `no value` on stderr.

With `@jexs/physics` installed, its ops (`$entityAdd`, `$physicsStep`, `$collisionOn`, ...) work in both, and in a `$thread`: a server can run the world of a multiplayer game, and `jexs eval` can try a game's rules. They load the first time one runs. A world goes on by itself, and keeps the process running, until `$physicsDestroy`; one of `"start": false` only moves on a `$physicsStep`.

`jexs run --watch` restarts the app when a template (a `.json` file) under its root (or, without one, its entry's directory) changes; what the app writes there while it runs, such as a SQLite database or `secret.key`, does not restart it, so its sessions and cache survive. The app's own arguments after `--` reach every restart. `jexs bundle` builds the browser bundle a `client` listener serves, `@jexs/client` with the project's browser node packages, into `dist/browser` (`--watch` rebuilds it on changes, and `--compress` also writes a `.br` and a `.gz` copy beside each script, kept only where smaller). Every file it writes is named by a hash of its content (`client-7QX2ABCD.js`, `chunks/LMN3OPQ4.js`), the same on every build of the same sources, and `dist/browser/manifest.json` names each entry's file, and the chunks `preload` links; the listener links the page's entry and imports the service worker runtime by those names, re-reading the manifest after a rebuild, and serves them `immutable` for a year, since a URL never changes its bytes. `--watch` keeps plain names (`client.js`). A static file with such a copy beside it, in `dist/browser` or `public/`, goes out as that copy to a client whose `Accept-Encoding` takes it, brotli first; nothing is compressed per request. `jexs schema` writes the project's `.jexs/` schemas for editor autocomplete and the MCP server, and `jexs schema --package` prebuilds a node package's own `dist/schema.json`. `jexs --help` lists every command.

Or programmatically — build a resolver and resolve the entry; an HTTP app is just an entry with `listen` step(s):

```ts
import { createResolver, coreNodes } from "@jexs/core";
import { serverNodes } from "@jexs/server";

const resolve = createResolver([...coreNodes(), ...serverNodes({ root: "app" })]);
// resolves /index.json (anchored at the app/ root); its `listen` step(s) create the listeners
await resolve({ $file: "/index.json" }, { env: process.env });
```

The nodes' own messages (a port bound, a cache connected, an error caught in a detached handler) go to the resolver's `logger`, the console unless you pass one: `createResolver(nodes, { logger: { info, warn, error } })`. The `jexs` CLI writes them all to stderr, a warning or an error starting with `warning:` or `error:`, so stdout carries only what the app writes; `jexs run --log=stdout` sends them to stdout instead, for a platform that reads a server's log there, and `--log=silent` drops them.

Or scaffold the whole thing with [`npm create @jexs my-app`](https://github.com/FranChapeta/jexs/tree/master/create).

## License

[MIT](https://github.com/FranChapeta/jexs/blob/master/LICENSE)
