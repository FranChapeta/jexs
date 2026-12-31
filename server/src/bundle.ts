// The client bundler — the build-time consumer of discovery. `jexs bundle` walks
// the project's browser node packages and produces a project-local dist/browser
// containing @jexs/client's runtime PLUS any third-party browser nodes, all
// sharing one @jexs/core (a single bundle, so they register into the one page
// resolver @jexs/client builds rather than each getting their own). It is the
// bundle a listener with `client` serves; no prebuilt one ships.

import { rmSync } from "node:fs";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import path from "node:path";
import * as esbuild from "esbuild";
import { BUNDLE_MANIFEST, type PreloadGroup } from "./bundleManifest.js";
import { walkJexsPackages } from "./discover.js";
import { contributesNodes } from "./manifest.js";
import { stripDescriptions } from "./stripDescriptions.js";

/** A module @jexs/client exports by subpath (`sw`, the service worker's runtime), as a path. */
function clientFile(subpath: string): string {
  return fileURLToPath(import.meta.resolve(`@jexs/client/${subpath}`));
}

/** Whether an optional package is installed in this project. */
function isInstalled(pkg: string): boolean {
  try {
    import.meta.resolve(pkg);
    return true;
  } catch {
    return false;
  }
}

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

/** The outputs worth compressing: text. A binary the bundle emits is left as is. */
const COMPRESSIBLE = /\.(js|css|map|svg)$/;

/**
 * Write `<file>.br` and `<file>.gz` beside each compressible file, at the
 * highest levels: they are made once per build, not per request, so the time
 * is spent where it costs nothing. A copy no smaller than its file is not kept,
 * and one a previous build left beside it is removed, so a copy on disk is
 * always the current bytes and always worth sending.
 */
async function precompress(files: string[]): Promise<void> {
  await Promise.all(files.filter((file) => COMPRESSIBLE.test(file)).map(async (file) => {
    const content = await readFile(file);
    const [br, gz] = await Promise.all([
      brotliAsync(content, {
        params: {
          [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
          [constants.BROTLI_PARAM_SIZE_HINT]: content.length,
        },
      }),
      gzipAsync(content, { level: constants.Z_BEST_COMPRESSION }),
    ]);
    const keep = (copy: string, bytes: Buffer) =>
      bytes.length < content.length ? writeFile(copy, bytes) : rm(copy, { force: true });
    await Promise.all([keep(`${file}.br`, br), keep(`${file}.gz`, gz)]);
  }));
}

/**
 * Bundle the project's browser runtime into `dist/browser`. Generates an entry
 * that boots @jexs/client (which wires core/client/physics/gl) with the nodes of
 * every discovered `browser`/`both` third-party node package — @jexs/* packages
 * are skipped since @jexs/client already wires them. The service worker's runtime
 * is an entry beside the page's, sharing its chunks.
 *
 * Every file is named by a hash of its content (`client-7QX2ABCD.js`,
 * `chunks/LMN3OPQ4.js`), so a URL always means the same bytes and a page links
 * exactly the bundle it was rendered with; `manifest.json` beside them names
 * each entry's file for the server (`bundleFile`), and the chunks behind the ops
 * the page loads on first use (`preloadChunks`). The workers and the audio
 * worklet are chunks like any other: @jexs/client finds each by `import()`ing
 * its module, which exports its URL, and esbuild follows an `import()`. With
 * `watch` the entries keep plain names (`client.js`).
 *
 * Emits only compiled output (no HTML): pages are JSON templates in `src/`,
 * resolved to HTML at runtime. The @jexs/server SSR path renders them directly,
 * and the electron runner resolves a shell template that `{ file }`-imports the
 * page over `app://` — neither needs a build-time page file.
 *
 * The descriptions in the `@jexs/` packages' schemas are left out, as a page
 * reads none of them (`stripDescriptions`).
 *
 * With `compress`, every build (each rebuild too, when watching) also writes a
 * brotli and a gzip copy beside each script, for a server to send in its place.
 */
export async function bundleClient(
  projectDir: string,
  { outDir, watch = false, compress = false }: { outDir?: string; watch?: boolean; compress?: boolean } = {},
): Promise<esbuild.BuildContext | void> {
  const out = outDir ?? path.join(projectDir, "dist", "browser");

  const pkgs = walkJexsPackages(projectDir).filter(
    (p) => contributesNodes(p.manifest, "browser") && !p.name.startsWith("@jexs/"),
  );

  // Each package's nodes module, as discovery loads it: its default export is a
  // factory or an array of nodes. They go to boot(), which registers them before
  // hydrating, so a `mount` handler can use them.
  const imports = [`import { boot } from "@jexs/client";`];
  const lists: string[] = [];
  pkgs.forEach((p, i) => {
    const modPath = path.join(p.dir, p.manifest.nodes!).split(path.sep).join("/");
    imports.push(`import n${i} from ${JSON.stringify(modPath)};`);
    lists.push(`...list(n${i})`);
  });
  const entrySrc =
    `${imports.join("\n")}\n` +
    `const list = (c) => typeof c === "function" ? c({}) : c;\n` +
    `boot({ nodes: [${lists.join(", ")}] });\n`;

  // The page's entry exists only in memory: a plugin answers for its name with
  // the source above, resolving its imports from the project.
  const pageEntry: esbuild.Plugin = {
    name: "jexs-page-entry",
    setup(build) {
      build.onResolve({ filter: /^jexs:page$/ }, () => ({ path: "page", namespace: "jexs" }));
      build.onLoad({ filter: /.*/, namespace: "jexs" }, () => ({ contents: entrySrc, resolveDir: projectDir, loader: "js" }));
    },
  };

  // Only Jexs's own modules: a `description` in another package may be anything.
  const ownDirs = ["@jexs/core", "@jexs/client", "@jexs/physics", "@jexs/gl"].filter(isInstalled)
    .map((pkg) => path.dirname(fileURLToPath(import.meta.resolve(pkg))) + path.sep);
  const leanSchemas: esbuild.Plugin = {
    name: "jexs-lean-schemas",
    setup(build) {
      build.onLoad({ filter: /\.js$/ }, async ({ path: file }) =>
        ownDirs.some((dir) => file.startsWith(dir)) ? { contents: stripDescriptions(await readFile(file, "utf8")) } : undefined);
    },
  };

  const entryPoints: Record<string, string> = {
    client: "jexs:page",
    "sw-runtime": clientFile("sw"),
  };

  /**
   * Each entry's file, from what a build wrote: `{ client: "client-7QX2ABCD.js", ... }`.
   * Found by the name `entryNames` gives it (`<key>-<hash>.js`, or `<key>.js`)
   * rather than by the metafile's `entryPoint`, a path relative to the working
   * directory that would have to be compared with another. Lazily imported
   * modules are entry points too, but go to `chunks/` under a bare hash, which no
   * key matches.
   */
  const entryFiles = (metafile: esbuild.Metafile): Record<string, string> => {
    const files: Record<string, string> = {};
    for (const [file, output] of Object.entries(metafile.outputs)) {
      if (output.entryPoint === undefined) continue;
      const base = path.basename(file);
      const name = Object.keys(entryPoints).find((key) => base === `${key}.js` || new RegExp(`^${key}-[A-Z0-9]+\\.js$`).test(base));
      if (name !== undefined) files[name] = base;
    }
    return files;
  };

  const { lazyGroups }: { lazyGroups: { ops: string[]; modules: string[] }[] } =
    await import(pathToFileURL(clientFile("registerNodes")).href);

  /**
   * The chunks each group of ops the page loads on first use needs beyond the
   * page's own: those of the modules its loader `import()`s, and the chunks these
   * import. The metafile lists a module's imports by the names it writes, so the
   * loaders are found from the page's entry by those, and no path is compared
   * with another. A group whose package is not installed has none to load, so it
   * is left out.
   */
  const preloadGroups = ({ inputs, outputs }: esbuild.Metafile): PreloadGroup[] => {
    const imported = (from: string, name: string) => inputs[from]?.imports.find((i) => i.original === name)?.path ?? "";
    const findOutput = (source: string) => Object.keys(outputs).find((file) => outputs[file].entryPoint === source);
    const reach = (file: string | undefined, into: Set<string>): Set<string> => {
      if (file === undefined || into.has(file)) return into;
      into.add(file);
      for (const i of outputs[file].imports) if (i.kind === "import-statement" && !i.external) reach(i.path, into);
      return into;
    };
    const page = "jexs:page";
    const loaders = imported(imported(page, "@jexs/client"), "./registerNodes.js");
    const firstLoad = reach(findOutput(page), new Set());

    return lazyGroups.flatMap(({ ops, modules }) => {
      const entries = modules.map((name) => findOutput(imported(loaders, name)));
      if (entries.includes(undefined)) return [];
      const reached = new Set<string>();
      for (const file of entries) reach(file, reached);
      // Every output but the page's and the service worker's entries is in `chunks/`.
      return [{ ops, chunks: [...reached].filter((file) => !firstLoad.has(file)).map((file) => `chunks/${path.basename(file)}`) }];
    });
  };

  // After each build: the manifest, and the compressed copies of what it
  // emitted and nothing older.
  const afterBuild: esbuild.Plugin = {
    name: "jexs-after-build",
    setup(build) {
      build.onEnd(async (result) => {
        if (!result.metafile) return;
        // Written beside and renamed into place, so a server reading it while
        // a rebuild runs sees the old manifest or the new one, never part of one.
        const manifest = path.join(out, BUNDLE_MANIFEST);
        const contents = { ...sortedByKey(entryFiles(result.metafile)), preload: preloadGroups(result.metafile) };
        await writeFile(`${manifest}.tmp`, `${JSON.stringify(contents, null, 2)}\n`);
        await rename(`${manifest}.tmp`, manifest);
        if (compress) await precompress(Object.keys(result.metafile.outputs).map((file) => path.resolve(projectDir, file)));
      });
    },
  };

  const buildOptions: esbuild.BuildOptions = {
    entryPoints,
    bundle: true,
    format: "esm",
    splitting: true,
    outdir: out,
    entryNames: "[name]-[hash]",
    chunkNames: "chunks/[hash]",
    minify: true,
    target: "es2022",
    absWorkingDir: projectDir,
    metafile: true,
    // The physics worker imports @jexs/physics statically, which no `.catch()`
    // can rescue, so without the package installed the import is left for the
    // browser: nothing loads that chunk unless a physics op runs, which fails
    // first, with the package's name, on its own `import()` of it.
    external: isInstalled("@jexs/physics") ? [] : ["@jexs/physics"],
    plugins: [pageEntry, leanSchemas, afterBuild],
  };

  // Watching is for development, where nothing is cached for long: the entries
  // keep plain names, and the manifest says so, so one an earlier build left
  // does not send the server to files this build no longer writes.
  if (watch) {
    const ctx = await esbuild.context({ ...buildOptions, entryNames: "[name]" });
    await ctx.watch();
    console.error(`jexs bundle: watching → ${out}`);
    return ctx;
  }

  rmSync(out, { recursive: true, force: true });
  await esbuild.build(buildOptions);
  console.error(`jexs bundle: ${pkgs.length} third-party browser package(s) → ${out}${compress ? " (with .br and .gz copies)" : ""}`);
}

function sortedByKey(files: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)));
}
