import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { lazyGroups } from "@jexs/client/registerNodes";
import { bundleClient } from "../src/bundle.js";
import { lazyOps, preloadChunks } from "../src/bundleManifest.js";

// Inside the repo (under the gitignored scratch/), so the bundle resolves
// @jexs/client from the workspace's node_modules as a project resolves its own.
const repo = fileURLToPath(new URL("../../", import.meta.url));
await fs.mkdir(path.join(repo, "scratch"), { recursive: true });
const project = await fs.mkdtemp(path.join(repo, "scratch", "bundle-"));
const out = path.join(project, "dist", "browser");

after(async () => {
  await fs.rm(project, { recursive: true, force: true });
});

/** The entries the manifest names. */
async function manifest(): Promise<Record<string, string>> {
  const { preload: _, ...files } = JSON.parse(await fs.readFile(path.join(out, "manifest.json"), "utf8"));
  return files;
}

/** An import of another output file, static or dynamic, as minified code writes it. */
const ANY_IMPORT = /["']\.\.?\/(?:chunks\/)?([A-Z0-9]+\.js)["']/g;
/** A static one, whose file loads with the file that imports it. */
const STATIC_IMPORT = /(?:from|import)\s*["']\.\.?\/(?:chunks\/)?([A-Z0-9]+\.js)["']/g;

/** Every file `file` reaches through its imports (static and dynamic, unless told which), itself included. */
async function reachedFrom(file: string, imports = ANY_IMPORT): Promise<Map<string, string>> {
  const reached = new Map<string, string>();
  const pending = [file];
  while (pending.length > 0) {
    const next = pending.pop()!;
    if (reached.has(next)) continue;
    const code = await fs.readFile(path.join(out, next), "utf8");
    reached.set(next, code);
    for (const m of code.matchAll(imports)) pending.push(`chunks/${m[1]}`);
  }
  return reached;
}

test("jexs bundle boots the page with every third-party browser package's nodes", async () => {
  const pkg = path.join(project, "node_modules", "fake-nodes");
  await fs.mkdir(pkg, { recursive: true });
  await fs.writeFile(path.join(pkg, "package.json"), JSON.stringify({
    name: "fake-nodes", type: "module", jexs: { nodes: "nodes.js", env: "browser" },
  }));
  await fs.writeFile(path.join(pkg, "nodes.js"), 'export default () => { console.info("fake-nodes-loaded"); return []; };\n');
  await fs.writeFile(path.join(project, "package.json"), JSON.stringify({
    name: "app", type: "module", dependencies: { "fake-nodes": "*" },
  }));

  await bundleClient(project);

  // The page and the service worker's runtime, each named by its content, as the
  // manifest says; everything else is a chunk.
  const files = await manifest();
  assert.deepEqual(Object.keys(files).sort(), ["client", "sw-runtime"]);
  for (const [name, file] of Object.entries(files)) {
    assert.match(file, new RegExp(`^${name}-[A-Z0-9]{8}\\.js$`), name);
  }
  assert.deepEqual((await fs.readdir(out)).sort(), ["chunks", "manifest.json", ...Object.values(files)].sort());

  // The page's entry, built in memory, took the package's nodes module's default
  // export, as discovery does, so its code is in what the page loads.
  assert.match([...(await reachedFrom(files.client)).values()].join(""), /fake-nodes-loaded/);
  assert.equal(existsSync(path.join(project, ".jexs")), false, "nothing is written beside the project's sources");
  assert.equal(existsSync(path.join(out, `${files.client}.br`)), false, "no compressed copies unless asked for");
});

test("the workers and the audio worklet are chunks the page imports", async () => {
  // The client finds each by import()ing its module, which exports its URL, so
  // esbuild names them as it names any chunk and writes the names in.
  const page = [...(await reachedFrom((await manifest()).client)).values()].join("\n");
  assert.ok(page.includes('"jexs-capture"'), "the audio worklet's processors");
  assert.ok(page.includes("{rid:"), "the resolver worker");
  // Nothing finds a script by a name beside itself, which esbuild would leave
  // unhashed, and which would point into chunks/ from a chunk.
  for (const chunk of await fs.readdir(path.join(out, "chunks"))) {
    const code = await fs.readFile(path.join(out, "chunks", chunk), "utf8");
    assert.doesNotMatch(code, /new URL\("\.\/[\w-]+\.js",import\.meta\.url\)/, `${chunk} resolves a script beside itself`);
  }
});

test("the manifest names the chunks each lazily loaded op needs beyond the first load", async () => {
  // A node's ops are methods, whose names minifying keeps.
  const holds = (code: string, op: string) => new RegExp(`\\b${op}\\([^()]*\\)\\{`).test(code);
  const firstLoad = await reachedFrom((await manifest()).client, STATIC_IMPORT);
  const ops = lazyOps(out);
  assert.deepEqual(ops, lazyGroups.flatMap((group) => group.ops));

  for (const op of ops) {
    const loaded = new Map(firstLoad);
    for (const chunk of preloadChunks(out, [op])) {
      assert.ok(!firstLoad.has(chunk), `${op}: ${chunk} is in the first load already`);
      loaded.set(chunk, await fs.readFile(path.join(out, chunk), "utf8"));
    }
    const code = [...loaded.values()].join("\n");
    assert.ok(holds(code, op), `${op} runs with its chunks`);
    if (op.startsWith("gl")) assert.ok(holds(code, "entityInit"), `${op} has the physics ops it needs`);
    // Nothing its chunks import is left to be found once they have arrived.
    for (const chunk of loaded.keys()) {
      for (const needed of (await reachedFrom(chunk, STATIC_IMPORT)).keys()) assert.ok(loaded.has(needed), `${op}: ${needed} is missing`);
    }
  }
});

test("the bundle holds no expression's description, but the ones that are error messages", async () => {
  const chunks = await fs.readdir(path.join(out, "chunks"));
  const code = (await Promise.all(chunks.map((file) => fs.readFile(path.join(out, "chunks", file), "utf8")))).join("\n");
  assert.doesNotMatch(code, /Loops over an array/);
  assert.doesNotMatch(code, /A keyboard key was pressed/);
  assert.match(code, /Regular expression flags, each at most once/);
});

test("the same sources build to the same file names", async () => {
  const first = await manifest();
  const chunks = (await fs.readdir(path.join(out, "chunks"))).sort();
  await bundleClient(project);
  assert.deepEqual(await manifest(), first);
  assert.deepEqual((await fs.readdir(path.join(out, "chunks"))).sort(), chunks);
});

test("jexs bundle --compress writes a brotli and a gzip copy of each script", async () => {
  await bundleClient(project, { compress: true });

  const files = await manifest();
  const reached = await reachedFrom(files.client);
  for (const file of [files["sw-runtime"], ...reached.keys()]) {
    const content = await fs.readFile(path.join(out, file));
    // Kept only where smaller.
    if (content.length < 1024) continue;
    assert.deepEqual(brotliDecompressSync(await fs.readFile(path.join(out, `${file}.br`))), content, `${file}.br`);
    assert.deepEqual(gunzipSync(await fs.readFile(path.join(out, `${file}.gz`))), content, `${file}.gz`);
  }
});

test("jexs bundle --watch keeps plain entry names and a manifest that says so", async () => {
  const ctx = await bundleClient(project, { watch: true });
  assert.ok(ctx, "watching returns its build context");
  try {
    // A rebuild runs what each build runs, the manifest's rewrite included.
    await ctx.rebuild();
    assert.deepEqual(await manifest(), { client: "client.js", "sw-runtime": "sw-runtime.js" });
    assert.ok(existsSync(path.join(out, "client.js")));
  } finally {
    await ctx.dispose();
  }
});
