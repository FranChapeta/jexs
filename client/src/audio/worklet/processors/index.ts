// Every processor Jexs runs on the audio thread, in one module that
// `audioWorklet.addModule` loads by URL (`audioWorklet.js` in a bundle), once a
// context, into a scope of its own. Everything in this folder runs there and
// nowhere else: the page imports only its types, `wsola.ts`'s helpers, and
// `bs1770.ts`, which a clip's loudness measures with too.

import { register } from "./scope.js";
import { JexsCapture } from "./capture.js";
import { JexsStretch } from "./stretch.js";
import { JexsClips } from "./clips.js";
import { JexsLoudness } from "./loudness.js";
import { JexsPitchShift } from "./pitchShift.js";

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
