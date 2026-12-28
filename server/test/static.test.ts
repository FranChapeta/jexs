import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { createResolver, coreNodes } from "@jexs/core";
import type { Resolver } from "@jexs/core";
import { ServerNode } from "../src/nodes/Server.js";

// A real listener on a real port: the behaviour under test is entirely in the
// response headers, and only an actual HTTP round trip shows those. It takes a
// free port (`0`), which the step returns.
let base = "";

const BIG = "console.log('compress me');\n".repeat(200);

let root = "";
let previousCwd = "";
let resolver: Resolver;

// publicDir is resolved from cwd at listen time, so the temp dir has to be the
// working directory before the listener starts.
before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "jexs-static-"));
  await fs.mkdir(path.join(root, "public", "chunks"), { recursive: true });
  await fs.writeFile(path.join(root, "public", "app.css"), "body { color: red }");
  await fs.writeFile(path.join(root, "public", "app.css.map"), '{"version":3}');
  await fs.writeFile(path.join(root, "public", "sw.js"), "// worker");
  await fs.writeFile(path.join(root, "public", "chunks", "AB12.js"), "//hashed");
  await fs.writeFile(path.join(root, "public", "kick.wav"), "RIFF....WAVE");
  await fs.writeFile(path.join(root, "public", "clip.mp4"), "....ftyp");

  // `client: true` registers a static dir at /jexs for this, which is the only
  // way to reach the prefix branch of the lookup.
  await fs.mkdir(path.join(root, "dist", "browser"), { recursive: true });
  await fs.writeFile(path.join(root, "dist", "browser", "client.js"), "// bundle");
  await fs.writeFile(path.join(root, "dist", "browser", "client.js.map"), '{"version":3}');
  // Same prefix, but only present in public/: reaching it means the lookup
  // moved on from the static dir rather than stopping there.
  await fs.mkdir(path.join(root, "public", "jexs"), { recursive: true });
  await fs.writeFile(path.join(root, "public", "jexs", "extra.css"), "em{}");
  // A script with the copies `jexs bundle --compress` writes beside it.
  const big = path.join(root, "dist", "browser", "big.js");
  await fs.writeFile(big, BIG);
  await fs.writeFile(`${big}.br`, brotliCompressSync(BIG));
  await fs.writeFile(`${big}.gz`, gzipSync(BIG));

  previousCwd = process.cwd();
  process.chdir(root);

  resolver = createResolver([...coreNodes(), new ServerNode()]);
  // One route answering "routed", so a test can tell "fell through to the
  // routes" apart from "the static path handled it".
  const port = await resolver(
    { $listen: 0, client: true, do: [{ response: "routed" }] },
    {},
  );
  base = `http://127.0.0.1:${port}`;
});

after(async () => {
  resolver.destroy();
  process.chdir(previousCwd);
  await fs.rm(root, { recursive: true, force: true });
});

const get = (init?: RequestInit): Promise<Response> =>
  fetch(`${base}/app.css`, init);

function skipChmod(): string | false {
  if (process.platform === "win32") return "chmod does not deny a Windows owner";
  if (process.getuid?.() === 0) return "root reads a 000 file anyway";
  return false;
}

test("a static file carries validators", async () => {
  const res = await get();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/css");
  assert.equal(await res.text(), "body { color: red }");

  const stat = await fs.stat(path.join(root, "public", "app.css"));
  assert.equal(res.headers.get("last-modified"), stat.mtime.toUTCString());
  assert.match(res.headers.get("etag") ?? "", /^W\/"[0-9a-f]+-[0-9a-f]+"$/);
});

test("a HEAD gets the headers of the GET, and no body", async () => {
  // fetch closes the connection after a HEAD, so what is said of it differs.
  const sent = (res: Response) => [...res.headers].filter(([name]) => !["date", "connection", "keep-alive"].includes(name));
  // big.js is sent as the precompressed copy, so its length is the copy's.
  for (const file of ["/app.css", "/jexs/big.js"]) for (const encoding of ["identity", "br", "gzip"]) {
    const headers = { "Accept-Encoding": encoding };
    const whole = await fetch(base + file, { headers });
    const head = await fetch(base + file, { method: "HEAD", headers });
    assert.equal(head.status, 200);
    assert.ok(head.headers.get("content-length"));
    assert.deepEqual(sent(head), sent(whole));
    assert.equal(await head.text(), "");
    await whole.arrayBuffer();
  }

  const etag = (await get()).headers.get("etag") as string;
  assert.equal((await get({ method: "HEAD", headers: { "If-None-Match": etag } })).status, 304);
});

test("If-None-Match on the current tag gets a bodiless 304", async () => {
  const etag = (await get()).headers.get("etag") as string;
  const res = await get({ headers: { "If-None-Match": etag } });

  assert.equal(res.status, 304);
  assert.equal(await res.text(), "");
  // The validators repeat on a 304 so the client can refresh what it stored.
  assert.equal(res.headers.get("etag"), etag);
  assert.ok(res.headers.get("last-modified"));
  assert.ok(res.headers.get("cache-control"));
});

test("If-None-Match on a stale tag gets the file", async () => {
  const res = await get({ headers: { "If-None-Match": 'W/"0-0"' } });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "body { color: red }");
});

// A client echoes back the strong form of a tag it received weak, or the other
// way round, and the comparison has to see through that.
test("the W/ prefix takes no part in the match", async () => {
  const etag = (await get()).headers.get("etag") as string;
  const res = await get({ headers: { "If-None-Match": etag.slice(2) } });
  assert.equal(res.status, 304);
});

test("If-None-Match accepts a list, and *", async () => {
  const etag = (await get()).headers.get("etag") as string;

  const listed = await get({ headers: { "If-None-Match": `W/"0-0", ${etag}` } });
  assert.equal(listed.status, 304);

  const wildcard = await get({ headers: { "If-None-Match": "*" } });
  assert.equal(wildcard.status, 304);
});

test("If-Modified-Since at the file's own date gets a 304", async () => {
  const lastModified = (await get()).headers.get("last-modified") as string;
  const res = await get({ headers: { "If-Modified-Since": lastModified } });
  assert.equal(res.status, 304);
  assert.equal(await res.text(), "");
});

// The sub-second half of the mtime is not in the header, so an unchanged file
// whose mtime is x.640s must not read as newer than the x.000s sent back.
test("a sub-second mtime does not defeat If-Modified-Since", async () => {
  const file = path.join(root, "public", "fractional.css");
  await fs.writeFile(file, "a{}");
  const when = new Date(Math.floor(Date.now() / 1000) * 1000 + 640);
  await fs.utimes(file, when, when);

  const first = await fetch(`${base}/fractional.css`);
  const res = await fetch(`${base}/fractional.css`, {
    headers: { "If-Modified-Since": first.headers.get("last-modified") as string },
  });
  assert.equal(res.status, 304);
});

test("a file modified after the client's copy gets sent again", async () => {
  const stale = new Date(Date.now() - 60_000).toUTCString();
  const res = await get({ headers: { "If-Modified-Since": stale } });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "body { color: red }");
});

test("an unparseable If-Modified-Since gets the file rather than a 304", async () => {
  const res = await get({ headers: { "If-Modified-Since": "not a date" } });
  assert.equal(res.status, 200);
});

// If-None-Match decides alone when both are present, even where the date says
// the copy is current (RFC 9110).
test("If-None-Match outranks If-Modified-Since", async () => {
  const first = await get();
  const res = await get({
    headers: {
      "If-None-Match": 'W/"0-0"',
      "If-Modified-Since": first.headers.get("last-modified") as string,
    },
  });
  assert.equal(res.status, 200);
});

// The listener's one route answers "routed", so that body IS the assertion: a
// path with no file behind it is the route pipeline's business, not a failure.
test("a path with nothing behind it falls through to the routes", async () => {
  const res = await fetch(`${base}/absent.css`);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "routed");
});

// ENOTDIR on POSIX, ENOENT on Windows: either way nothing is there.
test("a path walking through a file falls through to the routes", async () => {
  const res = await fetch(`${base}/app.css/deeper.css`);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "routed");
});

// The distinction that matters: the file IS there, so reporting it missing would
// be a lie. chmod is a no-op for a Windows owner and for root, hence the skips.
test("an unreadable file is a 500, not a 404", { skip: skipChmod() }, async () => {
  const file = path.join(root, "public", "locked.css");
  await fs.writeFile(file, "a{}");
  await fs.chmod(file, 0o000);

  try {
    const res = await fetch(`${base}/locked.css`);
    assert.equal(res.status, 500);
  } finally {
    await fs.chmod(file, 0o644);
  }
});

test("a registered static dir serves its own files", async () => {
  const res = await fetch(`${base}/jexs/client.js`);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "// bundle");
});

// The candidate the prefix points at does not exist, so the lookup has to carry
// on to public/ rather than treating the prefix match as the final word.
test("a miss under a static prefix still falls through to public/", async () => {
  const res = await fetch(`${base}/jexs/extra.css`);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "em{}");
});

// What a page's `$fetch` of a sound reads: its bytes, not the page's routes.
test("an audio file is served, typed by its extension", async () => {
  const res = await fetch(`${base}/kick.wav`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "audio/wav");
  assert.equal(await res.text(), "RIFF....WAVE");
});

// Sent whole, a video couldn't be seeked, and Safari wouldn't play it at all.
test("a video file is left to the routes", async () => {
  assert.equal(await (await fetch(`${base}/clip.mp4`)).text(), "routed");
});

test("a body is sent with its length rather than chunked", async () => {
  const res = await get();
  const body = await res.text();
  assert.equal(res.headers.get("content-length"), String(Buffer.byteLength(body)));
  assert.equal(res.headers.get("transfer-encoding"), null);
});

test("the client bundle's source map is served, typed as JSON", async () => {
  const res = await fetch(`${base}/jexs/client.js.map`);
  assert.equal(res.headers.get("content-type"), "application/json");
});

// It would map the app's own sources, which a deploy can ship by accident.
test("a source map in public/ is not served", async () => {
  assert.equal(await (await fetch(`${base}/app.css.map`)).text(), "routed");
});

// One fact, two headers: the cache policy and the registration scope.
test("sw.js is never cached and may claim the root scope", async () => {
  const res = await fetch(`${base}/sw.js`);
  assert.equal(res.headers.get("cache-control"), "public, max-age=0, must-revalidate");
  assert.equal(res.headers.get("service-worker-allowed"), "/");
});

test("a hashed chunk is immutable, an ordinary asset is not", async () => {
  const chunk = await fetch(`${base}/chunks/AB12.js`);
  assert.equal(chunk.headers.get("cache-control"), "public, max-age=31536000, immutable");

  const ordinary = await get();
  assert.equal(ordinary.headers.get("cache-control"), "no-cache");
});

// isProduction() is read per request, so flipping NODE_ENV here is enough.
test("an ordinary asset is cached for an hour in production", async () => {
  const before = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    const res = await get();
    assert.equal(res.headers.get("cache-control"), "public, max-age=3600");
  } finally {
    if (before === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = before;
  }
});

test("a rewritten file invalidates the tag the client holds", async () => {
  const file = path.join(root, "public", "churn.css");
  await fs.writeFile(file, "a{}");
  const etag = (await fetch(`${base}/churn.css`)).headers.get("etag") as string;

  await fs.writeFile(file, "a{color:blue}");
  const res = await fetch(`${base}/churn.css`, { headers: { "If-None-Match": etag } });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "a{color:blue}");
});

// fetch decodes the body itself, so the text being the script is the proof the
// encoding named in the header is the one the bytes are in.
const getBig = (acceptEncoding: string, init: RequestInit = {}): Promise<Response> =>
  fetch(`${base}/jexs/big.js`, { ...init, headers: { "Accept-Encoding": acceptEncoding, ...init.headers } });

test("a precompressed copy is sent to a client that takes its encoding, brotli first", async () => {
  const br = await getBig("gzip, deflate, br");
  assert.equal(br.headers.get("content-encoding"), "br");
  assert.equal(br.headers.get("vary"), "Accept-Encoding");
  assert.equal(br.headers.get("content-type"), "application/javascript");
  assert.equal(br.headers.get("content-length"), String(brotliCompressSync(BIG).length));
  assert.match(br.headers.get("etag") ?? "", /-br"$/);
  assert.equal(await br.text(), BIG);

  const gz = await getBig("gzip");
  assert.equal(gz.headers.get("content-encoding"), "gzip");
  assert.match(gz.headers.get("etag") ?? "", /-gzip"$/);
  assert.equal(await gz.text(), BIG);
});

test("q-values pick the encoding, and q=0 refuses one", async () => {
  assert.equal((await getBig("br;q=0.5, gzip")).headers.get("content-encoding"), "gzip");
  assert.equal((await getBig("gzip, br;q=0")).headers.get("content-encoding"), "gzip");
  assert.equal((await getBig("*")).headers.get("content-encoding"), "br");
  assert.equal((await getBig("*;q=0.1, br;q=0")).headers.get("content-encoding"), "gzip");
});

// Vary still, since the response depends on the header whichever way it goes.
test("a client that takes neither encoding gets the file itself", async () => {
  const res = await getBig("identity");
  assert.equal(res.headers.get("content-encoding"), null);
  assert.equal(res.headers.get("vary"), "Accept-Encoding");
  assert.equal(res.headers.get("content-length"), String(BIG.length));
  assert.match(res.headers.get("etag") ?? "", /^W\/"[0-9a-f]+-[0-9a-f]+"$/);
  assert.equal(await res.text(), BIG);
});

test("a file with no copies beside it goes out plain", async () => {
  const res = await fetch(`${base}/jexs/client.js`, { headers: { "Accept-Encoding": "br, gzip" } });
  assert.equal(res.headers.get("content-encoding"), null);
  assert.equal(await res.text(), "// bundle");
});

test("a copy older than its file is passed over", async () => {
  const file = path.join(root, "dist", "browser", "stale.js");
  await fs.writeFile(`${file}.br`, brotliCompressSync("old"));
  const past = new Date(Date.now() - 60_000);
  await fs.utimes(`${file}.br`, past, past);
  await fs.writeFile(file, "new");

  const res = await fetch(`${base}/jexs/stale.js`, { headers: { "Accept-Encoding": "br" } });
  assert.equal(res.headers.get("content-encoding"), null);
  assert.equal(await res.text(), "new");
});

// Each encoding is its own representation: a tag held for one is current only
// while the client is still sent that one.
test("a compressed copy's tag revalidates only that encoding", async () => {
  const etag = (await getBig("br")).headers.get("etag") as string;

  const same = await getBig("br", { headers: { "If-None-Match": etag } });
  assert.equal(same.status, 304);
  assert.equal(same.headers.get("vary"), "Accept-Encoding");

  const other = await getBig("gzip", { headers: { "If-None-Match": etag } });
  assert.equal(other.status, 200);
  assert.equal(other.headers.get("content-encoding"), "gzip");
});

/** The lists of rules that set static files' headers, and what a rule in each calls them. */
const HEADER_LISTS = [["pathRules", "staticHeaders"], ["staticHeaders", "headers"]];

// Each rule covers a part of the fixture: a file by name, a list, `*` one
// segment, `**` the rest. `/jexs/client.js` and `/jexs/extra.css` match none.
for (const [sibling, key] of HEADER_LISTS) test(`${sibling} sets the first matching rule's headers over the defaults`, async () => {
  const other = createResolver([...coreNodes(), new ServerNode()]);
  try {
    const port = await other({
      $listen: 0,
      client: true,
      [sibling]: [
        { path: "/app.css", [key]: { "cache-control": "public, max-age=600", "X-Rule": "first", "Content-Type": "text/css; charset=utf-8" } },
        { path: ["/kick.wav", "/jexs/big.js"], [key]: { "Cache-Control": "public, max-age=86400", Vary: "Origin" } },
        { path: "/chunks/**", [key]: { "X-Rule": "chunks" } },
        { path: "/*", [key]: { "X-Rule": "later", "Access-Control-Max-Age": 600 } },
      ],
      do: [{ response: "routed" }],
    }, {});
    const at = (file: string, init?: RequestInit) => fetch(`http://127.0.0.1:${port}${file}`, init);

    // Written in lower case, it takes the default's place rather than joining it.
    const app = await at("/app.css");
    assert.equal(app.headers.get("cache-control"), "public, max-age=600");
    assert.equal(app.headers.get("x-rule"), "first");
    assert.equal(app.headers.get("content-type"), "text/css; charset=utf-8");
    assert.equal(await app.text(), "body { color: red }");

    const fresh = await at("/app.css", { headers: { "If-None-Match": app.headers.get("etag") as string } });
    assert.equal(fresh.status, 304);
    assert.equal(fresh.headers.get("cache-control"), "public, max-age=600");
    assert.equal(fresh.headers.get("x-rule"), "first");

    assert.equal((await at("/kick.wav")).headers.get("cache-control"), "public, max-age=86400");
    // The rule's Vary keeps the encoding the file's copies turn on.
    const big = await at("/jexs/big.js", { headers: { "Accept-Encoding": "br" } });
    assert.equal(big.headers.get("cache-control"), "public, max-age=86400");
    assert.equal(big.headers.get("vary"), "Origin, Accept-Encoding");
    assert.equal(big.headers.get("content-encoding"), "br");
    assert.equal(await big.text(), BIG);

    const chunk = await at("/chunks/AB12.js");
    assert.equal(chunk.headers.get("cache-control"), "public, max-age=31536000, immutable");
    assert.equal(chunk.headers.get("x-rule"), "chunks");

    const worker = await at("/sw.js");
    assert.equal(worker.headers.get("cache-control"), "public, max-age=0, must-revalidate");
    assert.equal(worker.headers.get("x-rule"), "later");
    assert.equal(worker.headers.get("access-control-max-age"), "600");

    const unmatched = await at("/jexs/client.js");
    assert.equal(unmatched.headers.get("cache-control"), "no-cache");
    assert.equal(unmatched.headers.get("x-rule"), null);
  } finally {
    other.destroy();
  }
});

test("staticHeaders' rules are read after those in pathRules", async () => {
  const other = createResolver([...coreNodes(), new ServerNode()]);
  try {
    const port = await other({
      $listen: 0,
      staticHeaders: [{ path: "/*", headers: { "X-Rule": "staticHeaders" } }],
      pathRules: [{ path: "/app.css", staticHeaders: { "X-Rule": "pathRules" } }],
      do: [{ response: "routed" }],
    }, {});
    const rule = async (file: string) => (await fetch(`http://127.0.0.1:${port}${file}`)).headers.get("x-rule");
    assert.equal(await rule("/app.css"), "pathRules");
    assert.equal(await rule("/kick.wav"), "staticHeaders");
    assert.equal(await rule("/routed"), null, "what the steps yield is no static file");
  } finally {
    other.destroy();
  }
});

for (const [sibling, key] of HEADER_LISTS) test(`listen refuses ${sibling} it cannot use`, async () => {
  const other = createResolver([...coreNodes(), new ServerNode()]);
  try {
    const refused = (rules: unknown, message: RegExp) =>
      assert.rejects(async () => other({ $listen: 0, do: [], [sibling]: rules }, {}), message);
    await refused({ path: "/a", [key]: {} }, new RegExp(`\\$listen: "${sibling}" expects an array, got an object`));
    await refused([{ path: "img/**", [key]: {} }], new RegExp(`${sibling}\\[0\\]: path "img/\\*\\*" is neither a path starting with "/" nor a list of them`));
    await refused([{ path: [], [key]: {} }], new RegExp(`${sibling}\\[0\\]: path \\[\\] is neither`));
    await refused([{ path: "/a" }], new RegExp(`${sibling}\\[0\\] sets neither ${key} nor preload`));
    await refused([{ path: "/a/**/b", [key]: {} }], /"\*\*" takes the rest of the path, so it must come last in "\/a\/\*\*\/b"/);
    await refused([{ path: "/a", [key]: "max-age=60" }], new RegExp(`${key} "max-age=60" is not an object`));
    await refused([{ path: "/a", [key]: { ETag: "x" } }], /ETag is set from the file itself/);
    await refused([{ path: "/a", [key]: { "X-On": true } }], /header X-On true is neither a string nor a number/);
  } finally {
    other.destroy();
  }
});

// `0` takes a free port and the step says which; a value that is no port is an
// error rather than a silent fall back to 3000.
test("listen returns the port it bound, and refuses a non-port", async () => {
  const other = createResolver([...coreNodes(), new ServerNode()]);
  try {
    const port = await other({ $listen: 0, do: [{ response: "here" }] }, {});
    assert.ok(typeof port === "number" && port > 0);
    assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), "here");
    await assert.rejects(async () => other({ $listen: "eighty", do: [] }, {}), /\$listen: its value expects a number, got "eighty"/);
  } finally {
    other.destroy();
  }
});

// A setting the listener cannot use stops it at startup rather than being
// dropped for its default.
test("listen refuses a size, an origin list or a client it cannot use", async () => {
  const other = createResolver([...coreNodes(), new ServerNode()]);
  try {
    const refused = (extra: Record<string, unknown>, message: RegExp) =>
      assert.rejects(async () => other({ $listen: 0, do: [], ...extra }, {}), message);
    await refused({ maxBodySize: -1 }, /maxBodySize -1 is not a positive whole number of bytes/);
    await refused({ maxBodySize: "1mb" }, /\$listen: "maxBodySize" expects a number, got "1mb"/);
    await refused({ trustedOrigins: ["https://ok.example", 5] }, /trustedOrigins \["https:\/\/ok.example",5\] is not a list of origins/);
    await refused({ trustedOrigins: "https://ok.example" }, /\$listen: "trustedOrigins" expects an array, got "https:\/\/ok.example"/);
    await refused({ client: "jexs" }, /client "jexs" is neither true nor a path starting with "\/"/);
  } finally {
    other.destroy();
  }
});
