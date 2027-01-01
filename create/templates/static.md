## Without a server

An app that needs no server, such as a game for itch.io, is a folder of files: the bundle, an `index.html`, and what the page loads. Put this `build.json` in the project's root to write them:

```json
[
  { "comment": "The name of the bundle's script" },
  { "$file": "dist/browser/manifest.json", "$as": "manifest" },

  { "comment": "The routines in src/client, all in one file" },
  {
    "$map": { "$directory": "src/client", "extension": "json", "recursive": true },
    "item": "f",
    "do": {
      "key": { "$replace": [{ "$var": "f.name" }, ".json", ""] },
      "value": { "$file": { "$concat": ["src/client/", { "$var": "f.path" }] }, "data": true }
    },
    "$as": "routines"
  },
  { "$file": "dist/browser/lib.json", "write": { "$fromEntries": { "$var": "routines" } } },

  { "comment": "What is in public: first its folders, then its files" },
  {
    "$foreach": { "$directory": "public", "recursive": true, "subdirectories": true },
    "item": "f",
    "do": { "$directoryCreate": { "$concat": ["dist/browser/", { "$var": "f.path" }] } }
  },
  {
    "$foreach": { "$directory": "public", "recursive": true },
    "item": "f",
    "do": {
      "$file": { "$concat": ["public/", { "$var": "f.path" }] },
      "copy": { "$concat": ["dist/browser/", { "$var": "f.path" }] }
    }
  },

  { "comment": "The page, which loads the routines and runs start.json" },
  {
    "$file": "dist/browser/index.html",
    "write": {
      "$tag": "html",
      "lang": "en",
      "content": [
        { "$tag": "head", "content": [
          { "$tag": "meta", "charset": "utf-8" },
          { "$tag": "meta", "name": "viewport", "content": "width=device-width, initial-scale=1" },
          { "$tag": "title", "content": "My game" },
          { "$tag": "script", "type": "module", "src": { "$concat": ["./", { "$var": "manifest.client" }] } }
        ] },
        {
          "$tag": "body",
          "content": [{ "$tag": "canvas", "id": "game" }],
          "events": { "mount": { "do": [
            { "$fetch": "lib.json", "$as": "lib", "$bubble": true },
            { "$runVar": "lib.start", "params": {} }
          ] } }
        }
      ]
    }
  }
]
```

To build the app:

1. Run `npx jexs bundle`. It empties `dist/browser` first, so do this before every build.
2. Run `npx jexs run build.json`.
3. Try it with any static server, such as `npx serve dist/browser`. Opened from disk, the page stays blank, as the browser blocks its script.
4. For itch.io, run `npx jexs run zip.json`, with the file below. It takes the `$zip` package under "When an expression is really missing", which needs no asking first when the app is to be uploaded.

```json
[
  {
    "$map": { "$directory": "dist/browser", "recursive": true },
    "item": "f",
    "do": { "name": { "$var": "f.path" }, "data": { "$file": { "$concat": ["dist/browser/", { "$var": "f.path" }] }, "raw": true } },
    "$as": "files"
  },
  { "$file": "dist/game.zip", "write": { "$zip": { "$var": "files" } } }
]
```

The zip holds what is in `dist/browser` and not the folder itself, as `index.html` has to be at its top.

What to keep in mind:

- **A routine is named after its file**: `src/client/jump.json` is `lib.jump`. The page starts the app with `lib.start`.
- **Read the script's name from `manifest.json`**, as above. It changes with the content (`client-7QX2ABCD.js`).
- **Write every path without a leading `/`** (`lib.json`, `img/logo.png`). The host serves the app from a folder of its own.
- **Without a `public/` folder, leave out its two steps.** Listing a folder that isn't there is an error.
- **The page has only what runs in a browser**: no `$file`, `$session` or database. `build.json` runs once, on your machine, and what it reads is fixed in the files it writes. Save a player's progress with `$storageSet`.

If the app also runs with a server, don't write its `body` twice. Put it in `src/body.json`, and load it where the `body` goes: `{ "$file": "src/body.json" }` in `build.json`, `{ "$file": "/body.json" }` in the server's page. Leave out `data: true`: with it, the file is read as plain data and doesn't become HTML.
