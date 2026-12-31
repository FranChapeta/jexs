import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import { cpSync, existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import AjvModule from "ajv/dist/2020.js";

// Projects go inside the repo (under the gitignored scratch/), so they resolve
// the workspace's packages from its node_modules as if they were installed.
const repo = fileURLToPath(new URL("../../", import.meta.url));
await fs.mkdir(path.join(repo, "scratch"), { recursive: true });
const dir = await fs.mkdtemp(path.join(repo, "scratch", "create-"));
after(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const cli = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const tsx = import.meta.resolve("tsx");
// The `jexs` CLI a scaffolded project's scripts run, as installed.
const jexs = fileURLToPath(import.meta.resolve("@jexs/server/cli"));

/** Run the scaffolder in `cwd` as `npm create @jexs` does, leaving out the install. */
function create(cwd: string, ...args: string[]) {
  return spawnSync(process.execPath, ["--import", tsx, cli, ...args, "--no-install"], { cwd, encoding: "utf8", timeout: 60_000 });
}

/** Scaffold `name` with the given flags, and read back what it wrote. */
function scaffold(name: string, ...flags: string[]) {
  const run = create(dir, name, ...flags);
  assert.equal(run.status, 0, run.stderr);
  const project = path.join(dir, name);
  const json = (file: string) => JSON.parse(readFileSync(path.join(project, file), "utf8"));
  return { project, pkg: json("package.json"), index: json("src/index.json") };
}

/**
 * Run a server project as its scripts do, `jexs run src/index.json src`, on a
 * free port (`PORT=0`), and hand over the URL it says it is listening at.
 */
async function serve(project: string): Promise<{ url: string; stop: () => void }> {
  const child = spawn(process.execPath, [jexs, "run", "src/index.json", "src"], {
    cwd: project, env: { ...process.env, PORT: "0" },
  });
  const stop = () => { child.kill(); };
  let log = "";
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no listener after 30s:\n${log}`)), 30_000);
    const read = (chunk: Buffer) => {
      log += chunk;
      const m = /Jexs running at (http:\/\/\S+)/.exec(log);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.on("exit", code => { clearTimeout(timer); reject(new Error(`jexs run exited with ${code}:\n${log}`)); });
  }).catch(err => { stop(); throw err; });
  return { url, stop };
}

// The schema `jexs schema` builds for this repo's packages, as a project's own
// postinstall builds it for what the project installed.
const ajv = new AjvModule.default({ strict: false, allErrors: true });
ajv.addSchema(JSON.parse(readFileSync(path.join(repo, ".jexs", "combined.schema.json"), "utf8")), "jexs://combined");
const validTemplate = ajv.compile({ $ref: "jexs://combined#" });

function assertValid(template: unknown): void {
  assert.ok(validTemplate(template), JSON.stringify(validTemplate.errors, null, 2));
}

test("a server project runs with jexs run and greets by the query's name", async () => {
  const { project, pkg, index } = scaffold("srv", "--env", "server", "--css", "none");
  assert.equal(pkg.scripts.start, "jexs run src/index.json src --prod");
  assert.match(pkg.scripts.dev, /jexs bundle/);
  assert.ok(existsSync(path.join(project, "public", ".gitkeep")));
  // The key `$encrypt` writes outside production is a secret, never committed.
  assert.ok(readFileSync(path.join(project, ".gitignore"), "utf8").split("\n").includes("secret.key"));
  assertValid(index);

  const { url, stop } = await serve(project);
  try {
    assert.equal(await (await fetch(`${url}/?name=Ada`)).text(), "Hello, Ada!");
    assert.equal(await (await fetch(url)).text(), "Hello, world!");
  } finally {
    stop();
  }
});

test("with tailwind, a server project's greeting is a page that links the stylesheet", async () => {
  const { project, index } = scaffold("styled", "--env", "server");
  assertValid(index);
  assert.ok(existsSync(path.join(project, "input.css")));

  const { url, stop } = await serve(project);
  try {
    const page = await (await fetch(`${url}/?name=Ada`)).text();
    assert.match(page, /<link rel="stylesheet" href="\/styles\.css">/);
    assert.match(page, /<h1 class="text-3xl font-bold">Hello, Ada!<\/h1>/);
  } finally {
    stop();
  }
});

// A both project's listener serves the bundle, so its build compresses it too.
test("a client project and a both project bundle with jexs bundle", () => {
  for (const env of ["client", "both"]) {
    const { project, pkg, index } = scaffold(`app-${env}`, "--env", env, "--css", "none");
    const args = env === "both" ? ["bundle", "--compress"] : ["bundle"];
    assert.equal(pkg.scripts.build, `jexs ${args.join(" ")}`);
    assert.ok(pkg.dependencies["@jexs/client"]);
    assertValid(index);

    // What its build script runs, from the project's directory.
    const run = spawnSync(process.execPath, [jexs, ...args], { cwd: project, encoding: "utf8", timeout: 120_000 });
    assert.equal(run.status, 0, run.stderr);
    // The page's entry is named by its content; the manifest says which file it is.
    const out = path.join(project, "dist", "browser");
    const client: unknown = JSON.parse(readFileSync(path.join(out, "manifest.json"), "utf8")).client;
    assert.ok(typeof client === "string" && existsSync(path.join(out, client)), env);
    assert.equal(existsSync(path.join(out, `${client}.br`)), env === "both", env);
  }
});

// A client project has the CLI as a dev dependency only.
test("jexs eval and the tools' commands work in a project of every env", () => {
  const mcp = fileURLToPath(new URL("../../mcp/bin/jexs-mcp.mjs", import.meta.url));
  for (const env of ["server", "client", "both", "electron"]) {
    const { project } = scaffold(`tools-${env}`, "--env", env, "--css", "none");
    cpSync(path.join(repo, ".jexs"), path.join(project, ".jexs"), { recursive: true });
    const run = (...args: string[]) => spawnSync(process.execPath, args, { cwd: project, encoding: "utf8", timeout: 60_000 });

    const read = run(jexs, "eval", '{ "$file": "package.json", "data": true }');
    assert.equal(read.status, 0, `${env}: ${read.stderr}`);
    assert.equal(JSON.parse(read.stdout).name, `tools-${env}`);
    const found = run(mcp, "search_expressions", "sort");
    assert.match(found.stdout, /^\$sort /m, `${env}: ${found.stderr}`);
    const valid = run(mcp, "validate_file", "src/index.json");
    assert.match(valid.stdout, /validates against/, `${env}: ${valid.stderr}`);
  }
});

test("an electron project: a page for its window, and the scripts that bundle it first", () => {
  const { project, pkg, index } = scaffold("desk", "--env", "electron");
  for (const script of ["dev", "start", "build"]) assert.match(pkg.scripts[script], /^jexs bundle && tailwindcss .* && /, script);
  assert.equal(pkg.main, "node_modules/@jexs/electron/dist/runner.js");
  assert.ok(existsSync(path.join(project, "electron-builder.yml")));
  assert.ok(existsSync(path.join(project, "input.css")));
  assertValid(index);
});

test("an electron project declares its permissions, none to begin with, and carries macOS's reasons and entitlements for the microphone and camera", () => {
  const { project, pkg } = scaffold("studio", "--env", "electron");
  assert.deepEqual(pkg.jexs, { permissions: [] });
  const builder = readFileSync(path.join(project, "electron-builder.yml"), "utf8");
  assert.match(builder, /^mac:\n  hardenedRuntime: true\n  entitlements: build\/entitlements\.mac\.plist\n/m);
  assert.match(builder, /^    NSMicrophoneUsageDescription: studio uses the microphone/m);
  assert.match(builder, /^    NSCameraUsageDescription: studio uses the camera/m);
  const plist = readFileSync(path.join(project, "build", "entitlements.mac.plist"), "utf8");
  for (const key of ["cs.allow-jit", "cs.allow-unsigned-executable-memory", "device.audio-input", "device.camera"]) {
    assert.match(plist, new RegExp(`<key>com\\.apple\\.security\\.${key.replace(/\./g, "\\.")}</key>\\n  <true/>`), key);
  }
  assert.match(readFileSync(path.join(project, "AGENTS.md"), "utf8"), /## Permissions/);
});

test("a project that isn't electron declares no permissions", () => {
  assert.equal(scaffold("site", "--env", "server").pkg.jexs, undefined);
});

/** A folder of its own to scaffold into, holding `files`. */
async function folder(name: string, files: Record<string, string>): Promise<string> {
  const project = path.join(dir, name);
  await fs.mkdir(project);
  for (const [file, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(project, file)), { recursive: true });
    await fs.writeFile(path.join(project, file), content);
  }
  return project;
}

/** What an agent may use without asking: every tool but the one that runs what it is given, and those from the shell. */
const tools = JSON.parse(readFileSync(path.join(repo, "mcp", "src", "tools.json"), "utf8")) as { name: string }[];
const READS = [
  ...tools.filter(tool => tool.name !== "resolve_expression").map(tool => `mcp__jexs__${tool.name}`),
  "Bash(npx jexs-mcp:*)", "PowerShell(npx jexs-mcp:*)",
];

test("`.` scaffolds into the current folder, with the MCP server registered and approved there", async () => {
  const project = await folder("My App", { ".git/HEAD": "ref: refs/heads/main\n" });
  const run = create(project, ".", "--env", "both");
  assert.equal(run.status, 0, run.stderr);
  // What an agent has to do next is in the output it reads.
  assert.match(run.stdout, /AGENTS\.md[\s\S]*reload the client[\s\S]*npx jexs-mcp search_expressions/);

  const json = (file: string) => JSON.parse(readFileSync(path.join(project, file), "utf8"));
  assert.equal(json("package.json").name, "my-app");
  assert.deepEqual(json(".mcp.json").mcpServers.jexs, { command: "node", args: ["node_modules/@jexs/server/dist/cli.js", "run", "@jexs/mcp"] });
  assert.deepEqual(json(".claude/settings.json"), { enabledMcpjsonServers: ["jexs"], permissions: { allow: READS } });
  assert.equal(readFileSync(path.join(project, "CLAUDE.md"), "utf8"), "@AGENTS.md\n");
});

test("config already in the folder is added to, once however often it runs", async () => {
  const project = await folder("merged", {
    ".mcp.json": JSON.stringify({ mcpServers: { docs: { type: "http", url: "https://example.com/mcp" } } }),
    ".claude/settings.json": JSON.stringify({ model: "opus", permissions: { allow: ["Bash(ls:*)"], deny: ["Read(.env)"] } }),
    ".gitignore": "*.log\r\nnode_modules/",
    "CLAUDE.md": "# My rules\n",
    "AGENTS.md": "# Notes\n",
  });
  assert.equal(create(project, ".", "--env", "server").status, 0);
  const read = (file: string) => readFileSync(path.join(project, file), "utf8");
  const names = [".mcp.json", ".claude/settings.json", ".gitignore", "CLAUDE.md", "AGENTS.md"];
  const first = names.map(read);

  assert.deepEqual(Object.keys(JSON.parse(read(".mcp.json")).mcpServers), ["docs", "jexs"]);
  assert.deepEqual(JSON.parse(read(".claude/settings.json")), {
    model: "opus",
    permissions: { allow: ["Bash(ls:*)", ...READS], deny: ["Read(.env)"] },
    enabledMcpjsonServers: ["jexs"],
  });
  assert.deepEqual(read(".gitignore").trim().split(/\r?\n/), ["*.log", "node_modules/", ".jexs/", "dist/", "secret.key", "public/styles.css"]);
  assert.equal(read("CLAUDE.md"), "# My rules\n\n@AGENTS.md\n");
  assert.match(read("AGENTS.md"), /^# Notes\n\n# Jexs project\n/);

  assert.equal(create(project, ".", "--env", "server").status, 0);
  assert.deepEqual(names.map(read), first);
});

test("a `jexs` server already registered is kept as it is", async () => {
  const mcp = JSON.stringify({ mcpServers: { jexs: { command: "mine" } } });
  const project = await folder("registered", { ".mcp.json": mcp });
  assert.equal(create(project, ".", "--env", "server").status, 0);
  assert.equal(readFileSync(path.join(project, ".mcp.json"), "utf8"), mcp);
});

test("a file in the way stops it before anything is written, and every one is named", async () => {
  const project = await folder("taken", { "package.json": "{}", "src/index.json": "[]", ".mcp.json": "{ not json" });
  const run = create(project, ".", "--env", "server");
  assert.equal(run.status, 1);
  assert.match(run.stderr, /package\.json already exists/);
  assert.match(run.stderr, /src\/index\.json already exists/);
  assert.match(run.stderr, /\.mcp\.json could not be added to/);
  assert.deepEqual(readdirSync(project).sort(), [".mcp.json", "package.json", "src"]);

  // A named folder that exists points to scaffolding in place.
  const named = create(dir, "taken", "--env", "server");
  assert.equal(named.status, 1);
  assert.match(named.stderr, /already exists.*"\."/);
});
