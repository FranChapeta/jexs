**An expression runs where its package does.** `describe_expression` names the package: those of `@jexs/server` (`$querySelect`, `$file`, `$session`) run on the server and those of `@jexs/client` (`$setProp`, `$addClass`) in the browser; `@jexs/core` runs in both. A browser handler that needs the database calls a route with `$fetch`.

## Layout

- `src/index.json`: your entry expression. A host resolves it to HTML and `@jexs/client` runs its events.

## Scripts

- `npm run dev`: `jexs bundle --watch`. `npm run build`: the same once.
- `npm run schema`: regenerates `.jexs/`, which the tools above and the editor read. `npm install` runs it; run it again after changing the installed Jexs packages.
- `npm run format`: Prettier over the JSON.
