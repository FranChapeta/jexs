/**
 * How long the graphics card takes for a frame and each of its passes, in
 * milliseconds, in Chrome: `npm run bench:gpu`.
 *
 * Name scenes to draw only those: `npm run bench:gpu -- shadows ssao`. With
 * `--pictures <folder>` it also saves how each looks, to compare with after a
 * change. Chrome is looked for where it is usually installed, or is `CHROME`.
 *
 * It bundles the tsc build, so build first. The times are of this machine's
 * card while nothing else uses it: compare them only with others made on it.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { build } from "esbuild";

/** How long it may take in all before it gives up. */
const MOST_TIME = 120_000;

const { values: { pictures }, positionals: scenes } = parseArgs({ options: { pictures: { type: "string" } }, allowPositionals: true });

const chrome = [
  process.env.CHROME,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
].find(path => path && existsSync(path));
if (!chrome) throw new Error("Chrome isn't where it is usually installed: say where in CHROME.");

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL("./page.ts", import.meta.url))],
  bundle: true, write: false, format: "esm", target: "es2022", platform: "browser",
});
const script = outputFiles[0].text;
if (pictures) mkdirSync(pictures, { recursive: true });

// Chrome and its profile go away however this ends
const profile = mkdtempSync(join(tmpdir(), "jexs-bench-"));
let browser: ChildProcess | undefined;
process.on("exit", () => {
  if (browser?.pid) {
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(browser.pid), "/t", "/f"], { stdio: "ignore" });
    else browser.kill("SIGKILL");
  }
  rmSync(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => process.exit(1));

function fail(why: string): never {
  console.error(why);
  process.exit(1);
}
setTimeout(() => fail(`Not done after ${MOST_TIME / 1000} seconds.`), MOST_TIME);

/** Print the middle of what each line of the metrics said. */
function print(name: string, reads: string[]): void {
  const lines = new Map<string, number[]>();
  for (const read of reads) {
    for (const [, label, value] of read.matchAll(/^\s*([\w ]+): ([\d.]+)/gm)) lines.set(label, [...lines.get(label) ?? [], Number(value)]);
  }
  const middle = ([label, values]: [string, number[]]) => `${label} ${values.sort((a, b) => a - b)[values.length >> 1]}`;
  console.log(`${name.padEnd(10)} ${[...lines].filter(([label]) => label !== "Entities").map(middle).join(" | ")}`);
}

const server = createServer(async (request, response) => {
  const url = request.url ?? "/", chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = Buffer.concat(chunks), [, kind, name] = url.split("/");
  if (request.method === "GET") {
    const isScript = url === "/page.js";
    response.setHeader("content-type", isScript ? "text/javascript" : "text/html");
    response.end(isScript ? script : `<!doctype html><meta charset="utf-8"><style>body { margin: 0 }</style><script type="module" src="/page.js"></script>`);
    return;
  }
  response.end();
  if (kind === "card") console.log(body.toString());
  else if (kind === "reads") print(name, JSON.parse(body.toString()));
  else if (kind === "picture" && pictures) writeFileSync(join(pictures, `${name}.png`), body);
  else if (kind === "failed") fail(body.toString());
  else if (kind === "done") process.exit(0);
});
await new Promise<void>(done => { server.listen(0, "127.0.0.1", done); });
const address = server.address();
if (!address || typeof address === "string") fail("The server has no port.");

const query = new URLSearchParams(scenes.map(scene => ["scene", scene]));
if (pictures) query.set("pictures", "");
browser = spawn(chrome, [
  "--headless=new", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--window-size=1280,720",
  // As fast as it can: held to the screen's rate, the card slows down between frames and everything takes longer
  "--disable-frame-rate-limit", "--disable-gpu-vsync",
  `http://127.0.0.1:${address.port}/?${query}`,
], { stdio: "ignore" });
browser.on("exit", () => fail("Chrome closed before it was done."));
