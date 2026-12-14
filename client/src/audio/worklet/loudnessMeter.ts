// A node's live `loudness`: the `jexs-loudness` processor fed what the node
// outputs, and on the page, the segments it posts windowed and gated as a
// clip's are, so a song as it plays reads what its export does.

import { loadWorklet, type WorkletSource } from "./load.js";
import { summarize, type Loudness } from "../loudness.js";
import { lufs } from "./processors/bs1770.js";

export interface LiveLoudness extends Loudness {
  /** The last 400 ms, in LUFS. */
  momentary: number;
  /** The last 3 s, in LUFS. */
  shortTerm: number;
}

/** 100 ms segments in a 400 ms block, and in a 3 s window. */
const BLOCK = 4;
const WINDOW = 30;

export class LoudnessMeter {
  /** What the node feeds: made at once, while the processor waits on the module. */
  readonly input: GainNode;
  #node: AudioWorkletNode | undefined;
  #failure: { error: unknown } | undefined;
  #released = false;
  /** The latest segments' energy and frames, up to a window's. */
  readonly #recent: [number, number][] = [];
  /** Each 400 ms block's and 3 s window's mean square, a segment apart. */
  readonly #momentary: number[] = [];
  readonly #shortTerm: number[] = [];
  #peak = 0;
  /** What a read gives until the next segment comes. */
  #measured: LiveLoudness | undefined;

  constructor(ctx: BaseAudioContext, url: WorkletSource) {
    this.input = ctx.createGain();
    loadWorklet(ctx, url, "$audio: `loudness`").then(() => {
      if (this.#released) return;
      const node = new AudioWorkletNode(ctx, "jexs-loudness", { numberOfInputs: 1, numberOfOutputs: 1 });
      node.port.onmessage = (e: MessageEvent) => this.#receive(e.data);
      this.input.connect(node);
      // An output to the speakers, never written to, so every browser runs it.
      node.connect(ctx.destination);
      this.#node = node;
    }, (error: unknown) => {
      this.#failure = { error };
    });
  }

  /** What it has measured, silence until the processor posts; throws once the module failed to load. */
  get loudness(): LiveLoudness {
    if (this.#failure) throw this.#failure.error;
    return this.#measured ??= this.#measure();
  }

  /** Measure afresh from now. */
  reset(): void {
    this.#recent.length = 0;
    this.#momentary.length = 0;
    this.#shortTerm.length = 0;
    this.#peak = 0;
    this.#measured = undefined;
  }

  release(): void {
    this.#released = true;
    this.input.disconnect();
    this.#node?.port.postMessage("stop");
    this.#node?.disconnect();
  }

  #receive(data: unknown): void {
    if (!Array.isArray(data)) return;
    const [energy, frames, peak]: unknown[] = data;
    if (typeof energy !== "number" || typeof frames !== "number" || typeof peak !== "number") return;
    const recent = this.#recent;
    recent.push([energy, frames]);
    if (recent.length > WINDOW) recent.shift();
    if (recent.length >= BLOCK) this.#momentary.push(meanSquare(recent.slice(-BLOCK)));
    if (recent.length === WINDOW) this.#shortTerm.push(meanSquare(recent));
    this.#peak = Math.max(this.#peak, peak);
    this.#measured = undefined;
  }

  #measure(): LiveLoudness {
    const last = (blocks: number[]) => blocks.length === 0 ? -Infinity : lufs(blocks[blocks.length - 1]);
    return {
      ...summarize(this.#momentary, this.#shortTerm, this.#peak),
      momentary: last(this.#momentary),
      shortTerm: last(this.#shortTerm),
    };
  }
}

function meanSquare(segments: [number, number][]): number {
  let energy = 0, frames = 0;
  for (const [e, f] of segments) { energy += e; frames += f; }
  return energy / frames;
}
