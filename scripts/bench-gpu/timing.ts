/// <reference lib="dom" />
/** What a frame takes the script, and the work that keeps the card from waiting for it. */
import { PassTimer } from "../../gl/dist/gl/passTimer.js";

/** The number that a part of some are under, 0 if there are none. */
const findPart = (numbers: number[], part: number): number => numbers.sort((a, b) => a - b)[Math.floor(numbers.length * part)] ?? 0;

/** How long the extra work takes, of how long a frame does on its own: enough for all of the frame to be sent meanwhile. */
const EXTRA = 3;
/** How many turns of it for each pixel are tried to know how long they take, and how many times. */
const TRIED = 4096, TRIES = 5;
/** How wide and tall the picture is that the extra work draws. */
const SIDE = 1024;

const EXTRA_VERT = `#version 300 es
void main() {
  gl_Position = vec4(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0, 0.0, 1.0);
}`;
const EXTRA_FRAG = `#version 300 es
precision highp float;
uniform int u_turns;
out vec4 color;
void main() {
  float x = gl_FragCoord.x;
  for (int i = 0; i < u_turns; i++) x = sin(x * 1.7 + gl_FragCoord.y);
  color = vec4(x);
}`;

/** Something for the card to do that nobody sees. */
class ExtraWork {
  private readonly program: WebGLProgram;
  private readonly layout: WebGLVertexArrayObject;
  private readonly frame: WebGLFramebuffer;
  private readonly turns: WebGLUniformLocation | null;

  constructor(private readonly gl: WebGL2RenderingContext) {
    this.program = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, EXTRA_VERT], [gl.FRAGMENT_SHADER, EXTRA_FRAG]] as const) {
      const shader = gl.createShader(type);
      if (!shader) throw new Error("No shader can be made for the extra work");
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(this.program, shader);
    }
    gl.linkProgram(this.program);
    if (!gl.getProgramParameter(this.program, gl.LINK_STATUS)) throw new Error(`The extra work can't be drawn: ${gl.getProgramInfoLog(this.program)}`);
    this.turns = gl.getUniformLocation(this.program, "u_turns");
    this.layout = gl.createVertexArray();

    const picture = gl.createRenderbuffer();
    this.frame = gl.createFramebuffer();
    this.drawInto(() => {
      gl.bindRenderbuffer(gl.RENDERBUFFER, picture);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, SIDE, SIDE);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, picture);
      gl.bindRenderbuffer(gl.RENDERBUFFER, null);
    });
  }

  /** Have the card start on it right away, and leave everything as it was. */
  start(turns: number): void {
    const { gl } = this, program = gl.getParameter(gl.CURRENT_PROGRAM), viewport = gl.getParameter(gl.VIEWPORT);
    this.drawInto(() => {
      gl.viewport(0, 0, SIDE, SIDE);
      gl.bindVertexArray(this.layout);
      gl.useProgram(this.program);
      gl.uniform1i(this.turns, turns);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindVertexArray(null);
    });
    gl.viewport(viewport[0], viewport[1], viewport[2], viewport[3]);
    gl.useProgram(program);
    gl.flush();
  }

  /** How long that many turns take the card, in milliseconds. */
  async time(turns: number): Promise<number> {
    const { gl } = this, ext = gl.getExtension("EXT_disjoint_timer_query_webgl2"), query = gl.createQuery();
    if (!ext) throw new Error("This browser doesn't tell how long the card takes");
    gl.beginQuery(ext.TIME_ELAPSED_EXT, query);
    this.start(turns);
    gl.endQuery(ext.TIME_ELAPSED_EXT);
    while (!gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)) await wait(5);
    const time = gl.getQueryParameter(query, gl.QUERY_RESULT) / 1e6;
    gl.deleteQuery(query);
    return time;
  }

  private drawInto(run: () => void): void {
    const { gl } = this, before = gl.getParameter(gl.FRAMEBUFFER_BINDING);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.frame);
    run();
    gl.bindFramebuffer(gl.FRAMEBUFFER, before);
  }
}

/** What the script took for the frames since they were last asked for, in milliseconds: all of each, and each pass of it. And what the card took for each pass. */
let _frames: number[] = [], _passes = new Map<string, number[]>(), _card = new Map<string, number[]>();
/** The passes of the frame that is being drawn, and the one it is at since `_since`. */
const _drawn = new Map<string, number>();
let _pass: string | null = null, _since = 0;
let _extra: ExtraWork | null = null, _turns = 0;

function add(all: Map<string, number[]>, pass: string, times: number[]): void {
  all.set(pass, [...all.get(pass) ?? [], ...times]);
}

/** Count the time since the last pass started for it, and go on with another. */
function goOn(next: string | null): void {
  const now = performance.now();
  if (_pass) _drawn.set(_pass, (_drawn.get(_pass) ?? 0) + now - _since);
  _pass = next;
  _since = now;
}

/** The frames of the page itself aren't timed, only those the scene asks for. */
export const askFrame = window.requestAnimationFrame.bind(window);

/** Have what the script and the card take for each frame and pass of a scene noted from here on. */
export function watchScenes(): void {
  window.requestAnimationFrame = run => askFrame(time => {
    const from = performance.now();
    run(time);
    _frames.push(performance.now() - from);
  });

  const { start, measure, describe } = PassTimer.prototype;
  PassTimer.prototype.start = function (pass) {
    goOn(pass);
    start.call(this, pass);
  };
  PassTimer.prototype.measure = function (draw) {
    if (_turns > 0) _extra?.start(_turns);
    _drawn.clear();
    measure.call(this, draw);
    goOn(null);
    for (const [pass, time] of _drawn) add(_passes, pass, [time]);
  };
  PassTimer.prototype.describe = function () {
    for (const [pass, times] of this["times"]) add(_card, pass, times);
    return describe.call(this);
  };
}

/** How long it takes until only frames with the extra work are read, as that is done twice a second. */
const SETTLE = 750;

const wait = (ms: number) => new Promise(done => setTimeout(done, ms));

export interface ScriptTimes {
  /** From one frame to the next, whatever it is that takes so long. */
  frame: number;
  script: number;
  passes: Record<string, number>;
}

/** Give what frames take over the next `ms`. */
export async function timeFrames(ms: number): Promise<ScriptTimes> {
  _frames = [];
  _passes = new Map();
  const from = performance.now();
  await wait(ms);
  return {
    frame: (performance.now() - from) / Math.max(1, _frames.length),
    script: findPart(_frames, 0.5),
    passes: Object.fromEntries([..._passes].map(([pass, times]) => [pass, findPart(times, 0.5)])),
  };
}

/**
 * What each pass takes the card, as read over `ms` while it is kept busy: it does something else first in each frame of
 * the scene, for as long as it takes the script to send all of that frame. It then never waits for the script within
 * a pass, which would count as time the pass takes. `alone` is how long a frame takes without it.
 *
 * It isn't the middle of the times but under most of them, as what the card does for others in between only adds to some.
 */
export async function timeCard(gl: WebGL2RenderingContext, alone: number, ms: number): Promise<Record<string, number>> {
  const extra = _extra = new ExtraWork(gl), tries: number[] = [];
  for (let i = 0; i < TRIES; i++) tries.push(await extra.time(TRIED));
  _turns = Math.ceil(TRIED * alone * EXTRA / findPart(tries, 0.5));
  // The frames from before that are read too
  await wait(SETTLE);
  _card = new Map();
  await wait(ms);
  _extra = null;
  _turns = 0;
  return Object.fromEntries([..._card].map(([pass, times]) => [pass, findPart(times, 0.25)]));
}
