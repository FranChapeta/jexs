import fs from "node:fs";
import path from "node:path";
import { isObject } from "@jexs/core";

/**
 * The file in a browser bundle (`dist/browser`) that names its entries:
 * `{ "client": "client-7QX2ABCD.js", "sw-runtime": ..., "preload": [...] }`.
 * `jexs bundle` names each entry by a hash of its content, as esbuild names the
 * chunks, so a page links the bundle it was rendered with and a browser holding
 * an older one can never take it for this one. Only the build knows the hashes,
 * hence the manifest. `preload` names the chunks behind the ops the page loads
 * on first use (`PreloadGroup`).
 */
export const BUNDLE_MANIFEST = "manifest.json";

/** An entry `jexs bundle` writes: the page's, and the service worker's runtime. */
export type BundleEntryName = "client" | "sw-runtime";

/** Ops the page loads together on first use, and the chunks they need beyond the page's first load. */
export interface PreloadGroup {
  ops: string[];
  chunks: string[];
}

interface Manifest {
  files: Record<string, string>;
  /** Each lazily loaded op's chunks. */
  preload: Map<string, string[]>;
}

/** Each directory's manifest as last read, with the stat it was read at. */
const manifests = new Map<string, { mtimeMs: number; size: number; manifest: Manifest }>();

/**
 * What `dir`'s manifest names, which is nothing where it has none (a bundle from
 * an older `jexs bundle`). Checked against a stat on every call and parsed again
 * only when the file changed, so a server that outlives a rebuild of its bundle
 * links the rebuilt files.
 */
function readManifest(dir: string): Manifest {
  const file = path.join(dir, BUNDLE_MANIFEST);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    manifests.delete(dir);
    return { files: {}, preload: new Map() };
  }
  const kept = manifests.get(dir);
  if (kept && kept.mtimeMs === stat.mtimeMs && kept.size === stat.size) return kept.manifest;
  const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!isObject(parsed)) throw new Error(`${file} is not a map of bundle entries to file names`);
  const { preload = [], ...entries } = parsed;
  const files: Record<string, string> = {};
  for (const [name, value] of Object.entries(entries)) {
    // A name with a directory in it would let the manifest point outside the bundle.
    if (typeof value !== "string" || value !== path.basename(value)) {
      throw new Error(`${file}: entry ${JSON.stringify(name)} is not a file name`);
    }
    files[name] = value;
  }
  const manifest: Manifest = { files, preload: readPreload(preload, file) };
  manifests.set(dir, { mtimeMs: stat.mtimeMs, size: stat.size, manifest });
  return manifest;
}

function readPreload(groups: unknown, file: string): Map<string, string[]> {
  const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");
  const byOp = new Map<string, string[]>();
  for (const group of Array.isArray(groups) ? groups : [groups]) {
    if (!isObject(group) || !isStrings(group.ops) || !isStrings(group.chunks)) {
      throw new Error(`${file}: "preload" is not a list of expressions and their chunks`);
    }
    for (const op of group.ops) byOp.set(op, group.chunks);
  }
  return byOp;
}

/** The file entry `name` of the bundle in `dir` was written to: as its manifest names it, else `<name>.js`. */
export function bundleFile(dir: string, name: BundleEntryName): string {
  return readManifest(dir).files[name] ?? `${name}.js`;
}

/** The ops the page of the bundle in `dir` loads on first use. */
export function lazyOps(dir: string): string[] {
  return [...readManifest(dir).preload.keys()];
}

/** The chunks `ops` need beyond the page's first load, each once. */
export function preloadChunks(dir: string, ops: readonly string[]): Set<string> {
  const { preload } = readManifest(dir);
  return new Set(ops.flatMap((op) => preload.get(op) ?? []));
}

/**
 * Whether `file`, a name in the bundle in `dir`, is an entry its manifest names
 * by content (any name other than `<entry>.js`): its URL then always means the
 * same bytes, so it can be cached for good, as the chunks are.
 */
export function isContentNamedEntry(dir: string, file: string): boolean {
  return Object.entries(readManifest(dir).files).some(([name, value]) => value === file && value !== `${name}.js`);
}
