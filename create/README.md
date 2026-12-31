# @jexs/create

Scaffolder for new **Jexs** projects: one command writes a project that runs, installs it, and sets it up for your editor and your coding agent.

> Part of [Jexs](https://github.com/FranChapeta/jexs).

## Usage

In the folder you have open:

```bash
npx @jexs/create@latest . --env both
npm run dev
```

Or in a new one:

```bash
npx @jexs/create@latest my-app --env both
cd my-app
npm run dev
```

Prefer `.` when a coding agent works in the folder: its client reads `.mcp.json` from the folder it was opened in, not from a subfolder.

| Option | |
|---|---|
| `--env <server\|client\|both\|electron>` | What to install. Without it, the scaffolder asks. |
| `--css <tailwind\|none>` | Styling. Tailwind unless the project is client-only, which has no page of its own. |
| `--physics` | Adds `@jexs/physics` and `@jexs/gl`, for 3D. |
| `--no-install` | Writes the files without running `npm install`. |

## In a folder that has files

It adds to `.mcp.json`, `.claude/settings.json`, `.gitignore`, `.gitattributes`, `AGENTS.md` and `CLAUDE.md`, keeping what they hold. If any other file it needs is there already, such as `package.json`, it names it and writes nothing.

## What it writes

```
src/index.json           the app: an entry the jexs CLI runs
public/                  static assets (server and both)
input.css                Tailwind v4 entry and config
package.json             scripts, and the @jexs/* packages for your --env
AGENTS.md                rules, commands and common mistakes, for coding agents
CLAUDE.md                imports AGENTS.md, for Claude Code
.mcp.json                registers the @jexs/mcp server
.claude/settings.json    approves that server and its tools in Claude Code
.vscode/, .jexs-schema.json   autocomplete and validation for every installed expression
.prettierrc.json, .gitignore, .gitattributes
```

An Electron project also gets `electron-builder.yml` and the macOS entitlements.

There is no JavaScript to write: `jexs run` runs the JSON, and `jexs eval` prints what a piece of it resolves to.

## License

[MIT](https://github.com/FranChapeta/jexs/blob/master/LICENSE)
