## Layout

- `src/`: renderer templates. The main process resolves one to HTML and serves it over `app://`; `src/index.json` is the page the first window opens.
- `src/main.json`: OPTIONAL main-process startup, run before any window exists (menus, tray, extra windows). Without it the runner just opens a window on `src/index.json`.
- `dist/browser/`: `jexs bundle` output, and the only directory `app://` serves. Rebuilt from scratch on every bundle.
- Main-process expressions (`$file`, `$querySelect`, `$dialogOpen`, …) are forwarded from the renderer, so renderer JSON calls them directly. A relative `{ "$file": "x.json" }` resolves against the calling page's own directory.
- A `/`-prefixed path anchors at `src/`, from anywhere, including `src/main.json`, so main-process startup reaches a page with `/index.json`. Without the slash a path is relative to the file doing the loading.
- `input.css`, if the project uses Tailwind: its v4 entry and config. `@source` scans `./src/**/*.json` for class names; theme, variants and custom styles go here too (`@theme`, `@layer base { ... }`, `@apply`). The stylesheet builds to `dist/browser/styles.css` AFTER `jexs bundle`, which clears that directory, and the window shell links it.

## Scripts

- `npm run dev`: bundles the renderer, compiles `input.css` if there is one, then runs `jexs-electron --dev`, which opens devtools on every window and reloads them when a template under `src/` changes. Editing `src/main.json` does NOT reload, since main-process startup cannot be re-run in place.
- `npm start`: the same without devtools or watching.
- `npm run build`: does the same bundling, then packages a distributable with electron-builder.
- `npm run schema`: regenerates `.jexs/`, which the tools above and the editor read. `npm install` runs it; run it again after changing the installed Jexs packages.
- `npm run format`: Prettier over the JSON.

## Permissions

- A page gets only the permissions a browser would ask the user about that `package.json` declares, by the names `$permission` takes: `"jexs": { "permissions": ["microphone", "camera", "notifications"] }`. Anything else is denied, with a console line naming it. The microphone and camera also need the OS's consent, asked on macOS the first time they're used.
- Electron has no "prompt": `$permission` reads a declared permission as granted until the OS refuses it, and an undeclared one as denied.
- macOS needs a reason for the microphone and camera in the app (`mac.extendInfo` in `electron-builder.yml`, kept to what the app does) and their entitlements (`build/entitlements.mac.plist`).
