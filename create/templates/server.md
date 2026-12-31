**An expression runs where its package does.** `describe_expression` names the package: those of `@jexs/server` (`$querySelect`, `$file`, `$session`) run on the server and those of `@jexs/client` (`$setProp`, `$addClass`) in the browser; `@jexs/core` runs in both. A browser handler that needs the database calls a route with `$fetch`.

**A route sends a page only when it returns an element.** A `$tag` or `$html` value goes out as `text/html`, a string as `text/plain` and an object as JSON.

## Patterns

**Routines for the browser** go in `src/client/`, a file each. The server gathers them at startup and the page fetches them once, so a new file is a new routine after a restart, by its file name:

```json
[
  { "$map": { "$directory": "/client", "extension": "json", "recursive": true }, "item": "f", "do": { "key": { "$replace": [{ "$var": "f.name" }, ".json", ""] }, "value": { "$file": { "$concat": ["/client/", { "$var": "f.path" }] }, "data": true } }, "$as": "routines" },
  { "$setVars": { "lib": { "$fromEntries": { "$var": "routines" } } }, "readonly": true },
  { "$listen": { "$var": "env.PORT" }, "client": true, "do": [{ "$routes": {
    "methods": { "GET": { "$file": "/page.json" } },
    "children": { "lib": { "methods": { "GET": { "do": [{ "response": { "$var": "lib" }, "responseType": "json" }] } } } }
  } }] }
]
```

The page's `body` starts them, and its handlers then run `lib.<name>`:

```json
{ "mount": { "do": [{ "$fetch": "/lib", "$as": "lib", "$bubble": true }, { "$runVar": "lib.start", "params": {} }] } }
```

- **What every request needs is read once**, before `$listen`, into a `$setVars` with `"readonly": true`. A `$file` inside a request reads the file each time.
- **A page is its content, then the layout around it**: `[{ "$file": "/pages/roles.json", "$as": "content" }, { "$file": "/pages/layout.json", "params": { "title": "Roles" } }]`, where the layout reads `{ "$var": "content" }`.
- **One check guards a whole section**: test the path and the session in a step before `$routes`, not in each route.
- **A route says what it takes**: `body` and `queryParams` on a route's method are JSON Schemas, and what doesn't match is refused before its steps run.
- **A table is a document**: a JSON Schema for its rows in `src/db/tables/`, registered with `$schema` and created or brought up to date with `$tableSync`.

## Layout

- `src/`: the app's JSON. A relative `{ "$file": "x.json" }` is read from the folder of the file loading it, and `/x.json` from `src/`.
- `src/index.json`: the entry. Its `$listen` step binds the port, and the steps in its `do` answer each request.
- `public/`: static assets (CSS, images, favicons, fonts). Auto-served for any GET on a static-extension URL.
- `input.css`, if the project uses Tailwind: its v4 entry and config. `@source` scans `./src/**/*.json` for class names; theme, variants and custom styles go here too (`@theme`, `@layer base { ... }`, `@apply`).

## Scripts

- `npm run dev`: `jexs run src/index.json src --watch` (restarts when a template under `src/` changes), with `tailwindcss --watch` beside it if there is an `input.css`, at http://localhost:3000. It keeps running, so start it in the background.
- `npm run build`: compiles `input.css` if there is one, then runs `jexs bundle --compress`, which builds the browser bundle with a brotli and a gzip copy of each script. There is no server build.
- `npm start`: `jexs run src/index.json src --prod`, from the project root. `--prod` sets `NODE_ENV=production` and `env.prod`, so templates can branch on `{ "$var": "env.prod" }`. The listener binds the port in the `PORT` environment variable, as hosting platforms set it, else 80 in prod and 3000 in dev.
- `npm run schema`: regenerates `.jexs/`, which the tools above and the editor read. `npm install` runs it; run it again after changing the installed Jexs packages.
- `npm run format`: Prettier over the JSON.
