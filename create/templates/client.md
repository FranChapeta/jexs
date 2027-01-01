**An expression runs where its package does.** `describe_expression` names the package: those of `@jexs/server` (`$querySelect`, `$file`, `$session`) run on the server and those of `@jexs/client` (`$setProp`, `$addClass`) in the browser; `@jexs/core` runs in both. A browser handler that needs the database calls a route with `$fetch`.

## Layout

- `src/index.json`: the page, for a Jexs server or Electron app that hosts it. The host turns it into HTML, and `@jexs/client` runs its events.
- An app that runs without a server doesn't use that file, so delete it. Its page is in `build.json` and its routines are in `src/client/`, as "Without a server" below shows.

## Scripts

- `npm run dev`: `jexs bundle --watch`, which builds the bundle again when something changes. It serves nothing, so there is no address to open and `PORT` does nothing. `npm run build`: the same once.
- `npm run schema`: regenerates `.jexs/`, which the tools above and the editor read. `npm install` runs it; run it again after changing the installed Jexs packages.
- `npm run format`: Prettier over the JSON.
