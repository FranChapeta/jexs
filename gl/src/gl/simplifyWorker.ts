/**
 * Makes simpler versions of meshes on a worker. What starts it finds this module's URL by
 * `import()`ing it, which a bundler follows: so its top level runs there too, and only
 * exports the URL.
 */
import { runJobs } from "@jexs/core";
import { MeshoptSimplifier } from "meshoptimizer/simplifier";
import { makeLevels, type Geometry } from "./simplify.js";

/** Where this module is served: what the worker is started from. */
export const url = import.meta.url;

// Only a worker has `importScripts`, and its `location` is the URL it was started with
if ("importScripts" in globalThis && location.href === url) {
  runJobs(
    () => (mesh) => {
      const levels = makeLevels(MeshoptSimplifier, mesh as Geometry);
      return { data: levels, transfer: levels.map(({ indices }) => indices.buffer) };
    },
    receive => { self.onmessage = ({ data }) => { void MeshoptSimplifier.ready.then(() => receive(data)); }; },
    (reply, transfer) => self.postMessage(reply, { transfer }),
  );
}
