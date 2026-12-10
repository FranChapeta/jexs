// Every processor Jexs runs on the audio thread, in one module that
// `audioWorklet.addModule` loads by URL (`audioWorklet.js` in a bundle), once a
// context, into a scope of its own. Everything in this folder runs there and
// nowhere else: the page imports only its types.

import { register } from "./scope.js";
import { JexsCapture } from "./capture.js";

/** A raw recording (`$mediaRecord` with `raw`). */
register("jexs-capture", JexsCapture);
