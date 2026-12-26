/** How long the graphics card takes for each pass of a frame. */

/** The passes, in the order they are shown in. What cameras with a name see counts as one. */
const PASSES = ["Cameras", "Culling", "Shadows", "SSAO", "Scene", "Particles", "Outlines", "Effects"] as const;

export type Pass = (typeof PASSES)[number];

/** How many frames may be waiting for their times. Those drawn meanwhile aren't measured. */
const MOST_WAITING = 8;

/** The part of `EXT_disjoint_timer_query_webgl2` that is used, which TypeScript doesn't know. */
interface TimerExtension {
  TIME_ELAPSED_EXT: number;
  GPU_DISJOINT_EXT: number;
}

export class PassTimer {
  /** Null in a browser that doesn't tell. */
  private ext: TimerExtension | null;
  /** The frame being drawn, if it is measured: its queries, each for a part of a pass. */
  private frame: [Pass, WebGLQuery][] | null = null;
  private waiting: [Pass, WebGLQuery][][] = [];
  private running: Pass | null = null;
  private spare: WebGLQuery[] = [];
  /** What each pass took in each of the frames that are measured and weren't shown yet. */
  private times = new Map<Pass, number[]>();
  private shown = "";

  constructor(private gl: WebGL2RenderingContext) {
    this.ext = gl.getExtension("EXT_disjoint_timer_query_webgl2");
  }

  /** Measure the passes of a frame that `draw` draws. */
  measure(draw: () => void): void {
    if (this.ext && this.waiting.length < MOST_WAITING) this.frame = [];
    try {
      draw();
    } finally {
      this.stop();
      if (this.frame) this.waiting.push(this.frame);
      this.frame = null;
    }
  }

  /** Have what is drawn from here on count for a pass. A frame can come back to one. */
  start(pass: Pass): void {
    const { gl, ext, frame } = this;
    if (!ext || !frame || pass === this.running) return;
    this.stop();
    const query = this.spare.pop() ?? gl.createQuery();
    if (!query) return;
    gl.beginQuery(ext.TIME_ELAPSED_EXT, query);
    frame.push([pass, query]);
    this.running = pass;
  }

  private stop(): void {
    if (this.ext && this.running) this.gl.endQuery(this.ext.TIME_ELAPSED_EXT);
    this.running = null;
  }

  /** Take in the times of the frames that the card is done with. */
  collect(): void {
    const { gl, ext, waiting, times } = this;
    if (!ext) return;
    // Something else got in between, such as a change of the card's speed, and none of the times are right
    const wrong: boolean = gl.getParameter(ext.GPU_DISJOINT_EXT);
    while (waiting.length > 0 && (wrong || waiting[0].every(([, query]) => gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)))) {
      const frame = new Map<Pass, number>();
      for (const [pass, query] of waiting.shift() ?? []) {
        if (wrong) gl.deleteQuery(query);
        else {
          frame.set(pass, (frame.get(pass) ?? 0) + gl.getQueryParameter(query, gl.QUERY_RESULT) / 1e6);
          this.spare.push(query);
        }
      }
      for (const [pass, time] of frame) {
        const all = times.get(pass);
        if (all) all.push(time);
        else times.set(pass, [time]);
      }
    }
  }

  /**
   * The time in milliseconds of a frame and of each of its passes, a line each, as they were since this was last asked.
   * It is the middle one of all its times, not their average: what the card does for others in between counts for
   * the pass that is on then, and that can take far longer than the pass.
   */
  describe(): string {
    if (!this.ext) return "GPU: not told by this browser";
    if (this.times.size > 0) {
      let sum = 0;
      const lines = PASSES.flatMap(pass => {
        const all = this.times.get(pass);
        if (!all) return [];
        const middle = all.sort((a, b) => a - b)[all.length >> 1];
        sum += middle;
        return `  ${pass}: ${middle.toFixed(2)}`;
      });
      this.shown = [`GPU: ${sum.toFixed(2)} ms`, ...lines].join("\n");
      this.times.clear();
    }
    return this.shown || "GPU: ...";
  }
}
