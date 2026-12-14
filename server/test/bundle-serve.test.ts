import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createResolver, coreNodes } from "@jexs/core";
import type { Resolver } from "@jexs/core";
import { ServerNode } from "../src/nodes/Server.js";
import { bundleFile } from "../src/bundleManifest.js";

// A bundle as `jexs bundle` writes it: entries named by content, and the
// manifest naming them. The bundle directory is resolved from cwd at listen time.
let root = "";
let dir = "";
let previousCwd = "";
let resolver: Resolver;
let base = "";

async function writeBundle(files: Record<string, string>): Promise<void> {
  for (const file of Object.values(files)) await fs.writeFile(path.join(dir, file), `// ${file}`);
  await fs.writeFile(path.join(dir, "manifest.json"), JSON.stringify(files));
}

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "jexs-bundle-serve-"));
  dir = path.join(root, "dist", "browser");
  await fs.mkdir(dir, { recursive: true });
  await writeBundle({ client: "client-AAAA1111.js", "sw-runtime": "sw-runtime-BBBB2222.js" });
  // A file at an entry's plain name is not the entry, and not cached for good.
  await fs.writeFile(path.join(dir, "client.js"), "// stale");
  previousCwd = process.cwd();
  process.chdir(root);

  resolver = createResolver([...coreNodes(), new ServerNode()]);
  const port = await resolver({ $listen: 0, client: true, sw: { skipWaiting: true }, do: [{ $tag: "head" }] }, {});
  base = `http://127.0.0.1:${port}`;
});

after(async () => {
  resolver.destroy();
  process.chdir(previousCwd);
  await fs.rm(root, { recursive: true, force: true });
});

test("a page links the entry the bundle's manifest names", async () => {
  const html = await (await fetch(`${base}/`)).text();
  assert.equal(html, '<head><script type="module" src="/jexs/client-AAAA1111.js" data-sw="/jexs/sw.js"></script></head>');
});

test("an entry named by its content is cached for good, as a chunk is", async () => {
  const named = await fetch(`${base}/jexs/client-AAAA1111.js`);
  assert.equal(named.status, 200);
  assert.equal(named.headers.get("cache-control"), "public, max-age=31536000, immutable");
  await named.arrayBuffer();

  const plain = await fetch(`${base}/jexs/client.js`);
  assert.equal(plain.status, 200);
  assert.notEqual(plain.headers.get("cache-control"), "public, max-age=31536000, immutable");
  await plain.arrayBuffer();
});

test("the service worker keeps its URL and imports the runtime the manifest names", async () => {
  const script = await (await fetch(`${base}/jexs/sw.js`)).text();
  assert.ok(script.startsWith('import{startServiceWorker}from"./sw-runtime-BBBB2222.js";'), script);
});

test("a rebuild the server outlives is linked on the next page", async () => {
  await writeBundle({ client: "client-CCCCC33333.js", "sw-runtime": "sw-runtime-DDDDD44444.js" });
  const html = await (await fetch(`${base}/`)).text();
  assert.match(html, /src="\/jexs\/client-CCCCC33333\.js"/);
  const script = await (await fetch(`${base}/jexs/sw.js`)).text();
  assert.ok(script.startsWith('import{startServiceWorker}from"./sw-runtime-DDDDD44444.js";'), script);
});

test("a bundle without a manifest keeps plain entry names", async () => {
  const bare = await fs.mkdtemp(path.join(os.tmpdir(), "jexs-bundle-bare-"));
  try {
    assert.equal(bundleFile(bare, "client"), "client.js", "no manifest: an older bundle");
  } finally {
    await fs.rm(bare, { recursive: true, force: true });
  }
});

test("a manifest naming a file outside the bundle is refused", async () => {
  const bad = await fs.mkdtemp(path.join(os.tmpdir(), "jexs-bundle-bad-"));
  try {
    await fs.writeFile(path.join(bad, "manifest.json"), JSON.stringify({ client: "../secret.js" }));
    assert.throws(() => bundleFile(bad, "client"), /entry "client" is not a file name/);
  } finally {
    await fs.rm(bad, { recursive: true, force: true });
  }
});
