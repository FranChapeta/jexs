import fs from "node:fs";
import path from "node:path";

/**
 * The file in a browser bundle (`dist/browser`) that names its entries:
 * `{ "client": "client-7QX2ABCD.js", "sw-runtime": ..., ... }`. `jexs bundle`
 * names each entry by a hash of its content, as esbuild names the chunks, so a
 * page links the bundle it was rendered with and a browser holding an older
 * one can never take it for this one. Only the build knows the hashes, hence
 * the manifest.
 */
export const BUNDLE_MANIFEST = "manifest.json";

/** An entry `jexs bundle` writes: the page's, and the service worker's runtime. */
export type BundleEntryName = "client" | "sw-runtime";

/** Each directory's manifest as last read, with the stat it was read at. */
const manifests = new Map<string, { mtimeMs: number; size: number; files: Record<string, string> }>();

/**
 * The entries `dir`'s manifest names, or `{}` where it has none (a bundle from
 * an older `jexs bundle`). Checked against a stat on every call and parsed again
 * only when the file changed, so a server that outlives a rebuild of its bundle
 * links the rebuilt files.
 */
function readManifest(dir: string): Record<string, string> {
  const file = path.join(dir, BUNDLE_MANIFEST);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    manifests.delete(dir);
    return {};
  }
  const kept = manifests.get(dir);
  if (kept && kept.mtimeMs === stat.mtimeMs && kept.size === stat.size) return kept.files;
  const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${file} is not a map of bundle entries to file names`);
  }
  const files: Record<string, string> = {};
  for (const [name, value] of Object.entries(parsed)) {
    // A name with a directory in it would let the manifest point outside the bundle.
    if (typeof value !== "string" || value !== path.basename(value)) {
      throw new Error(`${file}: entry ${JSON.stringify(name)} is not a file name`);
    }
    files[name] = value;
  }
  manifests.set(dir, { mtimeMs: stat.mtimeMs, size: stat.size, files });
  return files;
}

/** The file entry `name` of the bundle in `dir` was written to: as its manifest names it, else `<name>.js`. */
export function bundleFile(dir: string, name: BundleEntryName): string {
  return readManifest(dir)[name] ?? `${name}.js`;
}

/**
 * Whether `file`, a name in the bundle in `dir`, is an entry its manifest names
 * by content (any name other than `<entry>.js`): its URL then always means the
 * same bytes, so it can be cached for good, as the chunks are.
 */
export function isContentNamedEntry(dir: string, file: string): boolean {
  return Object.entries(readManifest(dir)).some(([name, value]) => value === file && value !== `${name}.js`);
}
