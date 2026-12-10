// The audio thread's side of the clip store: each clip's samples by id, once a
// context, dropped when `jexs-clips` is told the page let the clip go.

import { Processor } from "./scope.js";

export interface ClipOptions {
  clip: number;
  /** Its samples, from the first node of it in a context only. */
  channels?: Float32Array[];
  /** Its sample rate, which may not be the context's. */
  rate: number;
}

const clips = new Map<number, Float32Array[]>();

/** The clip's samples, kept when they come with `options`; none for one dropped. */
export function takeClip(options: ClipOptions): Float32Array[] {
  if (options.channels) clips.set(options.clip, options.channels);
  return clips.get(options.clip) ?? [];
}

export class JexsClips extends Processor {
  constructor() {
    super();
    this.port.onmessage = (e: MessageEvent<{ drop: number }>) => { clips.delete(e.data.drop); };
  }

  /** It plays nothing, so the audio thread needn't run it. */
  process(): boolean { return false; }
}
