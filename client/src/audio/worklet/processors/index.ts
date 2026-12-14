// Every processor Jexs runs on the audio thread, in one module that
// `audioWorklet.addModule` loads by URL, once a context, into a scope of its
// own. The processors run there and nowhere else.
//
// The page finds that URL by `import()`ing this module, which exports its own
// (`audioWorkletUrl` in `load.ts`): a bundler follows an `import()`, so it names the file by its
// content and writes the name in. That runs this module's top level on the page
// too, where it registers nothing and its processors extend a stand-in
// (`scope.ts`). The page also imports `wsola.ts`'s helpers and `bs1770.ts`,
// which a clip's loudness measures with too, and the processors' types.

import { inWorklet, register } from "./scope.js";
import { JexsCapture } from "./capture.js";
import { JexsStretch } from "./stretch.js";
import { JexsClips } from "./clips.js";
import { JexsLoudness } from "./loudness.js";
import { JexsPitchShift } from "./pitchShift.js";

/** Where this module is served: what `audioWorklet.addModule` loads. */
export const url = import.meta.url;

if (inWorklet()) {
  /** A raw recording (`$mediaRecord` with `raw`). */
  register("jexs-capture", JexsCapture);
  /** A clip played with `preservesPitch`. */
  register("jexs-stretch", JexsStretch);
  /** The clips those play, held once a context. */
  register("jexs-clips", JexsClips);
  /** A node's live `loudness`. */
  register("jexs-loudness", JexsLoudness);
  /** The `pitchShift` kind. */
  register("jexs-pitch-shift", JexsPitchShift);
}
