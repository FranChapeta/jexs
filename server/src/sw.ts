import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { bundleFile, type BundleEntryName } from "./bundleManifest.js";

/** Bundle entries whose bytes version the worker: the page's and the worker runtime. */
const VERSIONED_ENTRIES: BundleEntryName[] = ["client", "sw-runtime"];

/**
 * The service worker script for a listener's `sw` config. It starts the runtime
 * shipped beside it in the browser bundle, with the config inline, so a changed
 * config or a rebuilt bundle changes these bytes, which is what makes browsers
 * install the new worker. The same hash names the worker's cache. It is served
 * at a fixed URL, as a registration needs, and imports the runtime by the name
 * the bundle's manifest gives it.
 */
export async function serviceWorkerScript(configJson: string, browserDir: string): Promise<string> {
  const hash = createHash("sha256").update(configJson);
  for (const entry of VERSIONED_ENTRIES) {
    try {
      hash.update(await fs.promises.readFile(path.join(browserDir, bundleFile(browserDir, entry))));
    } catch {
      // Not in this bundle: nothing to version it by.
    }
  }
  const version = hash.digest("hex").slice(0, 12);
  const runtime = JSON.stringify(`./${bundleFile(browserDir, "sw-runtime")}`);
  return `import{startServiceWorker}from${runtime};\nstartServiceWorker(${configJson},${JSON.stringify({ version })});\n`;
}
