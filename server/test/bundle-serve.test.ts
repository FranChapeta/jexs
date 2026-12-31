import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createResolver, coreNodes } from "@jexs/core";
import type { Resolver } from "@jexs/core";
import { ServerNode } from "../src/nodes/Server.js";
import { CacheNode } from "../src/nodes/Cache.js";
import { SessionNode } from "../src/nodes/Session.js";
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

test("a page preloads the chunks of the ops its path's rule names, each once", async () => {
  const entries = { client: "client-CCCCC33333.js", "sw-runtime": "sw-runtime-DDDDD44444.js" };
  const write = (gl: string) => fs.writeFile(path.join(dir, "manifest.json"), JSON.stringify({
    ...entries,
    preload: [{ ops: ["entityInit"], chunks: ["chunks/PHYSICS1.js"] }, { ops: ["glInit", "glText"], chunks: [gl, "chunks/PHYSICS1.js"] }],
  }));
  await write("chunks/GL1.js");
  // The steps rewrite `request.path`, which leaves the rules going by the path as sent.
  const listen = (extra: Record<string, unknown>) =>
    resolver({ $listen: 0, do: [{ $setVars: { "request.path": "/play" } }, { $tag: "head" }], ...extra }, {});

  const port = await listen({
    client: true,
    pathRules: [
      { path: "/play/**", staticHeaders: { "X-Rule": "files" } },
      { path: "/play/help", preload: [] },
      { path: ["/play", "/play/**"], preload: ["glInit", "glText", "entityInit"] },
      { path: "/sim", preload: ["entityInit"] },
    ],
  });
  const links = async (at: string) =>
    [...(await (await fetch(`http://127.0.0.1:${port}${at}`)).text()).matchAll(/<link rel="modulepreload" href="([^"]+)">/g)].map((m) => m[1]);
  assert.deepEqual(await links("/play"), ["/jexs/chunks/GL1.js", "/jexs/chunks/PHYSICS1.js"]);
  assert.deepEqual(await links("/play/7"), ["/jexs/chunks/GL1.js", "/jexs/chunks/PHYSICS1.js"], "past a rule that only sets headers");
  assert.deepEqual(await links("/play/help"), [], "the first rule that sets it decides");
  assert.deepEqual(await links("/sim/"), ["/jexs/chunks/PHYSICS1.js"]);
  assert.deepEqual(await links("/"), []);
  await write("chunks/GL2222.js");
  assert.deepEqual(await links("/play"), ["/jexs/chunks/GL2222.js", "/jexs/chunks/PHYSICS1.js"], "a rebuild's chunks");

  const preloading = (preload: unknown) => [{ path: "/play", preload }];
  await assert.rejects(async () => listen({ client: true, pathRules: preloading(["glInitt"]) }), /preload "glInitt" is not an expression the browser bundle loads on first use\. Those are: entityInit, glInit, glText/);
  await assert.rejects(async () => listen({ client: true, pathRules: preloading("glInit") }), /pathRules\[0\]: preload "glInit" is not a list of expression names/);
  await assert.rejects(async () => listen({ pathRules: preloading(["glInit"]) }), /preload needs "client"/);
});

test("a page rendered under a $translate links its dictionary, served at a URL named by its contents", async () => {
  const dictionary = { "Saved": "Guardado" };
  const port = await resolver({ $listen: 0, client: true, do: [{ $translate: { $var: "request.query.lang" }, dictionary: { $var: "words" } }, { $tag: "head" }] }, { words: dictionary });
  const at = `http://127.0.0.1:${port}`;
  const html = await (await fetch(`${at}/?lang=es`)).text();
  const url = /<link rel="preload" href="(\/jexs\/i18n\/es-[0-9a-f]{16}\.json)" as="fetch" crossorigin="anonymous" data-jexs-translate="es">/.exec(html)?.[1];
  assert.ok(url, html);
  assert.match(await (await fetch(`${at}/?lang=es`)).text(), new RegExp(url), "the same dictionary, the same URL");

  const served = await fetch(`${at}${url}`);
  assert.equal(served.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.deepEqual(await served.json(), dictionary);
  // A language code that is not one is not put in a URL as it is.
  assert.match(await (await fetch(`${at}/?lang=${encodeURIComponent("../x")}`)).text(), /href="\/jexs\/i18n\/text-[0-9a-f]{16}\.json"/);
  // A URL no page linked is the app's to answer (here, the page), not translations.
  assert.match(await (await fetch(`${at}/jexs/i18n/es-0000000000000000.json`)).text(), /^<head>/);
});

// The client adds the token from the cookie when the form is submitted, so the
// page stays the same for every visitor and can be cached.
test("a form on a page that loads the client carries no token", async () => {
  const other = createResolver([...coreNodes(), new CacheNode(), new SessionNode(), new ServerNode()]);
  try {
    const port = await other({ $listen: 0, client: true, do: [{ $session: { seen: true } }, { $tag: "form", method: "POST", action: "/save", content: [] }] }, {});
    const res = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(res.headers.getSetCookie().length, 2, "a session with a token was started");
    assert.doesNotMatch(await res.text(), /_csrf/);
  } finally {
    other.destroy();
  }
});

test("a page with no $translate links no translations", async () => {
  assert.doesNotMatch(await (await fetch(`${base}/`)).text(), /data-jexs-translate/);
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
