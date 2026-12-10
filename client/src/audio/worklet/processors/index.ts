// Every processor Jexs runs on the audio thread, in one module that
// `audioWorklet.addModule` loads by URL (`audioWorklet.js` in a bundle), once a
// context, into a scope of its own. Everything in this folder runs there and
// nowhere else: the page imports only its types, and `wsola.ts`'s helpers.

import { register } from "./scope.js";
import { JexsCapture } from "./capture.js";
import { JexsStretch } from "./stretch.js";
import { JexsClips } from "./clips.js";

/** A raw recording (`$mediaRecord` with `raw`). */
register("jexs-capture", JexsCapture);
/** A clip played with `preservesPitch`. */
register("jexs-stretch", JexsStretch);
/** The clips those play, held once a context. */
register("jexs-clips", JexsClips);
