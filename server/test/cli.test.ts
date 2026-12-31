import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EntityNode, PhysicsNode, CollisionNode, JointNode, MeshNode } from "@jexs/physics";
import { PHYSICS_OPS } from "../src/lazyPhysics.js";
import { parseManifest } from "../src/manifest.js";
import { watchTemplates } from "../src/watchTemplates.js";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const tsx = import.meta.resolve("tsx");
const execFileAsync = promisify(execFile);
const dir = await fs.mkdtemp(path.join(os.tmpdir(), "jexs-cli-"));

after(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const jexs = (...args: string[]) =>
  spawnSync(process.execPath, ["--import", tsx, cli, ...args], { cwd: dir, encoding: "utf8", timeout: 60_000 });

test("--version prints the server package's version, and --help the usage", () => {
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  const v = jexs("--version");
  assert.equal(v.status, 0, v.stderr);
  assert.equal(v.stdout.trim(), version);

  const help = jexs("--help");
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /jexs schema --package/);

  const wrong = jexs("nope");
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /usage:/);
});

test("run roots `/` paths at the current directory, unless given another root", async () => {
  await fs.mkdir(path.join(dir, "app"));
  await fs.writeFile(path.join(dir, "app", "index.json"), JSON.stringify([
    { $file: "/out.txt", write: "written" },
  ]));
  const cwd = jexs("run", "app/index.json");
  assert.equal(cwd.status, 0, cwd.stderr);
  assert.equal(await fs.readFile(path.join(dir, "out.txt"), "utf8"), "written");

  const given = jexs("run", "app/index.json", "app");
  assert.equal(given.status, 0, given.stderr);
  assert.equal(await fs.readFile(path.join(dir, "app", "out.txt"), "utf8"), "written");
});

test("eval prints what a file, inline JSON or stdin resolves to, and run prints nothing", async () => {
  const greet = path.join("scripts", "greet.json");
  await fs.mkdir(path.join(dir, "scripts"));
  await fs.writeFile(path.join(dir, "scripts", "who.json"), JSON.stringify({ name: "Ada" }));
  await fs.writeFile(path.join(dir, greet), JSON.stringify([
    { $file: "who.json", data: true, $as: "who" },
    { $concat: ["Hello, ", { $coalesce: [{ $var: "args.name" }, { $var: "who.name" }] }] },
  ]));

  // Relative loads come from the file's own directory, and arguments after `--` are the template's.
  assert.equal(jexs("eval", greet).stdout, "Hello, Ada\n");
  assert.equal(jexs("eval", greet, "--", "--name", "Bo").stdout, "Hello, Bo\n");
  assert.equal(jexs("run", greet).stdout, "");

  assert.equal(jexs("eval", '{"$map":[1,2],"do":{"$add":[{"$var":"item"},1]}}').stdout, "[\n  2,\n  3\n]\n");
  assert.equal(jexs("eval", '{"$tag":"p","content":"a < b"}').stdout, "<p>a &lt; b</p>\n");

  const piped = spawnSync(process.execPath, ["--import", tsx, cli, "eval", "-"], { cwd: dir, encoding: "utf8", input: "\uFEFF{\"$add\":[1,2]}\r\n", timeout: 60_000 });
  assert.equal(piped.stdout, "3\n", piped.stderr);
});

/** A ball that falls to a floor, and where it is after `steps`. */
const fall = ({ shared = false, start = true }, ...steps: object[]) => [
  { $entityInit: "world", shared },
  { $physicsInit: true, gravity: [0, 980], start },
  { $entityAdd: "ball", type: "circle", translation: [400, 500], scale: [32, 32], physics: true },
  { $entityAdd: "floor", translation: [0, 560], scale: [800, 40], physics: true, fixed: true },
  ...steps,
  { $entityGet: "ball", prop: "translation", $as: "at" },
  { $physicsDestroy: true },
  { $map: { $var: "at" }, do: { $round: { $var: "item" } } },
];

test("the physics ops load on first use, in the CLI and in a thread, and a world can go on by itself", async () => {
  const stepped = fall({ start: false }, { $foreach: { $range: [1, 120] }, do: { $physicsStep: true, dt: 1 / 60 } });
  const spy = path.join(dir, "spy.cjs");
  await fs.writeFile(spy, `if (require("node:worker_threads").isMainThread) process.on("worker", () => console.error("a worker started"));`);
  await Promise.all(([
    ["stepped", stepped, false],
    ["thread", [{ $thread: "world", idle: 0, do: stepped }], true],
    ["live", fall({}, { $sleep: 1500 }), false],
    ["shared", fall({ shared: true }, { $sleep: 1500 }), true],
  ] as const).map(async ([name, template, isOnWorker]) => {
    await fs.writeFile(path.join(dir, `${name}.json`), JSON.stringify(template));
    // Rejects when the command fails, or doesn't end
    const { stdout, stderr } = await execFileAsync(process.execPath, ["--require", spy, "--import", tsx, cli, "eval", `${name}.json`], { cwd: dir, timeout: 60_000 });
    assert.deepEqual(JSON.parse(stdout), [400, 528, 0], name);
    assert.equal(stderr.includes("a worker started"), isOnWorker, `${name}: ${stderr}`);
  }));
});

test("the CLI knows every op of the physics nodes", () => {
  const ops = [EntityNode, PhysicsNode, CollisionNode, JointNode, MeshNode].flatMap(cls => Object.keys(cls.schema));
  assert.deepEqual([...PHYSICS_OPS].sort(), ops.sort());
});

test("eval says when there is no value, and fails on what it cannot read or run", () => {
  const none = jexs("eval", '{"$var":"missing"}');
  assert.equal(none.status, 0, none.stderr);
  assert.equal(none.stdout, "");
  assert.match(none.stderr, /no value/);

  // The quotes gone, as Windows PowerShell passes it on.
  const bad = jexs("eval", "{$add:[1,2]}");
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /neither a file nor JSON/);

  const unknown = jexs("eval", '{"$nope":1}');
  assert.equal(unknown.status, 1);
  assert.equal(unknown.stdout, "");
  assert.match(unknown.stderr, /jexs eval: .*nope/);
});

test("the CLI's own flags are checked: a misspelled one stops it, and a value may follow a space", () => {
  const typo = jexs("run", "app/index.json", "--prdo");
  assert.equal(typo.status, 1);
  assert.match(typo.stderr, /jexs run: .*'--prdo'/);

  const badLog = jexs("run", "app/index.json", "--log", "loud");
  assert.equal(badLog.status, 1);
  assert.match(badLog.stderr, /--log takes stderr, stdout, silent, not "loud"/);

  // After `--` every flag is the app's, whatever its name.
  const spaced = jexs("run", "app/index.json", "--log", "silent", "--", "--anything", "goes");
  assert.equal(spaced.status, 0, spaced.stderr);
});

test("--watch sees only templates change, even when no file is named", async () => {
  const app = path.join(dir, "watched"), page = path.join(app, "page.json"), added = path.join(app, "added.json");
  await fs.mkdir(app);
  await fs.writeFile(page, "[]");
  const seen: string[][] = [];
  const watcher = watchTemplates(app, files => seen.push(files));
  const wait = (ms: number) => new Promise(done => setTimeout(done, ms));
  try {
    await fs.writeFile(path.join(app, "app.db"), "x");
    watcher.emit("change", "change", null);
    await wait(400);
    assert.deepEqual(seen, [], "no template changed");

    // Reported by the system as well, by name: once is enough, as is one call for both
    await fs.utimes(page, new Date(), new Date(Date.now() + 5000));
    await fs.writeFile(added, "[]");
    watcher.emit("change", "change", null);
    await wait(400);
    assert.deepEqual(seen.map(files => files.sort()), [[added, page]]);
  } finally {
    watcher.close();
  }
});

test("a malformed jexs manifest throws, naming the package", () => {
  assert.deepEqual(parseManifest({ jexs: "app.json" }), { app: "app.json", env: "both" });
  assert.deepEqual(parseManifest({ jexs: { nodes: "dist/index.js", env: "node" } }), { nodes: "dist/index.js", env: "node" });
  assert.equal(parseManifest({ name: "x" }), null);
  assert.throws(() => parseManifest({ name: "pkg", jexs: { env: "server" } }), /^Error: pkg: .*`env` "server"; it takes "node", "browser", "both"/);
  assert.throws(() => parseManifest({ name: "pkg", jexs: { nodes: 1 } }), /`nodes` that is not a path/);
  assert.throws(() => parseManifest({ name: "pkg", jexs: { discover: "no" } }), /`discover` that is not true or false/);
  assert.throws(() => parseManifest({ name: "pkg", jexs: ["app.json"] }), /must be an app entry's path or an object/);
});
