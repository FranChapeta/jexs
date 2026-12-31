## Without a server

An app that needs no server, such as a game for itch.io, is a folder of files: the bundle, an `index.html`, and what the page loads. `build.json`, in the project's root, writes them into `dist/browser` beside the bundle:

```json
[
  { "$file": "dist/browser/manifest.json", "$as": "manifest" },
  { "$map": { "$directory": "src/client", "extension": "json", "recursive": true }, "item": "f", "do": { "key": { "$replace": [{ "$var": "f.name" }, ".json", ""] }, "value": { "$file": { "$concat": ["src/client/", { "$var": "f.path" }] }, "data": true } }, "$as": "routines" },
  { "$file": "dist/browser/lib.json", "write": { "$fromEntries": { "$var": "routines" } } },
  { "$foreach": { "$directory": "public", "recursive": true, "subdirectories": true }, "item": "f", "do": { "$directoryCreate": { "$concat": ["dist/browser/", { "$var": "f.path" }] } } },
  { "$foreach": { "$directory": "public", "recursive": true }, "item": "f", "do": { "$file": { "$concat": ["public/", { "$var": "f.path" }] }, "copy": { "$concat": ["dist/browser/", { "$var": "f.path" }] } } },
  { "$file": "dist/browser/index.html", "write": { "$tag": "html", "lang": "en", "content": [
    { "$tag": "head", "content": [
      { "$tag": "meta", "charset": "utf-8" },
      { "$tag": "meta", "name": "viewport", "content": "width=device-width, initial-scale=1" },
      { "$tag": "title", "content": "My game" },
      { "$tag": "script", "type": "module", "src": { "$concat": ["./", { "$var": "manifest.client" }] } }
    ] },
    { "$tag": "body", "content": [{ "$tag": "canvas", "id": "game" }], "events": { "mount": { "do": [
      { "$fetch": "lib.json", "$as": "lib", "$bubble": true },
      { "$runVar": "lib.start", "params": {} }
    ] } } }
  ] } }
]
```

Run `npx jexs bundle`, then `npx jexs run build.json`, each time: bundling empties the folder first. Zip what is in `dist/browser`, not the folder itself, so `index.html` is at the top of the zip.

- **The script's name changes with its content** (`client-7QX2ABCD.js`), so read it from `manifest.json` as above. Never write it by hand.
- **Every path is relative** (`lib.json`, `img/logo.png`), without a leading `/`: such a host serves the app from a folder of its own.
- **Files in `src/client/` are the routines**, `lib.<name>` by file name. Here `start.json` starts the app.
- **What is in `public/` is copied** (pictures, sounds, models, styles). Without such a folder, leave those two `$foreach` steps out: listing one that isn't there is an error.
- **`build.json` runs once, on your machine.** What it reads is fixed in the files it writes, and the page has only browser ops: no `$file`, `$session` or database. What a player saves goes in `$storage`.
- **To try it, serve the folder** with any static server (`npx serve dist/browser`). Opened from disk, the browser blocks the script and the page stays blank.
