import type { TestContext } from "node:test";
import { coreNodes, createResolver } from "@jexs/core";
import { EntityNode, MeshNode } from "@jexs/physics";
import { GlNode } from "../src/nodes/GlNode.js";
import type { GlInstance } from "../src/gl/types.js";

/** What a draw was given: the uniforms of its program, by name. */
type Draw = Map<string, unknown[]>;

/** What was written to buffers, by what they are bound as. Numbers without a fraction are the copies of a pass, see `packCopy`. */
type Uploads = Map<unknown, (Float32Array | Uint32Array)[]>;

type Answers = Record<string, (...args: never[]) => unknown>;

/**
 * A WebGL that does nothing but note the names of its calls, what each draw is given and with which shaders, and what
 * is uploaded. With `progress` it can tell whether a program is made, which each is from when that is `made`.
 * `answers` are calls that do something else.
 */
function createGl(calls: string[], draws: Draw[], shaders: string[], uploads: Uploads, progress?: { made: boolean }, answers?: Answers): object {
  const uniforms = new Map<unknown, Draw>(), sources = new Map<unknown, string>();
  let program: unknown = null;
  const members: Record<string, unknown> = {
    shaderSource: (shader: unknown, source: string) => { sources.set(shader, source); },
    attachShader: (to: unknown, shader: unknown) => { sources.set(to, (sources.get(to) ?? "") + sources.get(shader)); },
    getProgramParameter: (_program: unknown, name: unknown) => name === "LINK_STATUS" ? true : name === "COMPLETION" ? progress?.made : 0,
    getShaderParameter: () => true,
    getExtension: (name: string) => name === "KHR_parallel_shader_compile" && progress ? { COMPLETION_STATUS_KHR: "COMPLETION" } : null,
    getParameter: (name: unknown) => name === "MAX_VIEWPORT_DIMS" ? [4096, 4096] : 16,
    checkFramebufferStatus: () => "FRAMEBUFFER_COMPLETE",
    getUniformLocation: (_program: unknown, name: string) => ({ name }),
    useProgram: (next: unknown) => { program = next; },
    getAttribLocation: () => 0,
    // These are kept as numbers
    TRIANGLES: 4, FRONT: 1, BACK: 2,
    ...answers,
  };
  return new Proxy(members, {
    get: (_, key) => {
      if (typeof key !== "string" || /^[A-Z]/.test(key)) return typeof key === "string" ? members[key] ?? key : key;
      return (...args: unknown[]) => {
        calls.push(key);
        const given = uniforms.get(program) ?? new Map<string, unknown[]>();
        uniforms.set(program, given);
        if (key.startsWith("uniform")) {
          const [at, ...values] = args;
          if (typeof at === "object" && at && "name" in at) given.set(String(at.name), values.flat());
        }
        if (key === "bufferData" && (args[1] instanceof Float32Array || args[1] instanceof Uint32Array)) {
          uploads.set(args[0], [...uploads.get(args[0]) ?? [], args[1].slice()]);
        }
        if (key.startsWith("draw") && key !== "drawBuffers") {
          draws.push(new Map(given));
          shaders.push(sources.get(program) ?? "");
        }
        const answer = members[key];
        return typeof answer === "function" ? answer(...args) : key.startsWith("create") ? {} : undefined;
      };
    },
  });
}

/** A scene whose clock is moved by hand. `frame` runs the frame that was asked for, and gives whether the scene was drawn in it. */
export async function createScene(t: TestContext, init: object = {}, progress?: { made: boolean }, answers?: Answers) {
  const calls: string[] = [], draws: Draw[] = [], shaders: string[] = [], uploads: Uploads = new Map();
  const gl = createGl(calls, draws, shaders, uploads, progress, answers);
  let now = 1000, next: ((time: number) => void) | null = null, resized = () => {};
  class HTMLCanvasElement {
    clientWidth = 100; clientHeight = 100; width = 100; height = 100; style = {};
    getContext() { return gl; }
    addEventListener() {}
    removeEventListener() {}
  }
  const canvas = new HTMLCanvasElement(), before = { ...Object.getOwnPropertyDescriptors(globalThis) };
  const stubs: Record<string, unknown> = {
    HTMLCanvasElement,
    document: { querySelector: () => canvas, getElementById: () => canvas },
    window: { devicePixelRatio: 1 }, devicePixelRatio: 1,
    ResizeObserver: class { constructor(run: () => void) { resized = run; } observe() {} disconnect() {} },
    requestAnimationFrame: (run: (time: number) => void) => { next = run; return 1; },
    cancelAnimationFrame: () => { next = null; },
  };
  for (const [name, value] of Object.entries(stubs)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  t.mock.method(performance, "now", () => now);

  const glNode = new GlNode(), resolve = createResolver([...coreNodes(), new EntityNode(), new MeshNode(), glNode]), context = {};
  await resolve({ $glInit: "#canvas", ...init }, context);
  t.after(async () => {
    if (!inst.destroyed) await resolve({ $glDestroy: true }, context);
    resolve.destroy();
    for (const name of Object.keys(stubs)) {
      if (before[name]) Object.defineProperty(globalThis, name, before[name]);
      else Reflect.deleteProperty(globalThis, name);
    }
  });
  const store = EntityNode.getStore(context, undefined), [inst] = (Reflect.get(glNode, "instances") as Map<string, GlInstance>).values();
  return {
    store,
    inst,
    canvas,
    /** Give the canvas another size on the page. */
    resize: (width: number, height: number) => {
      Object.assign(canvas, { clientWidth: width, clientHeight: height });
      resized();
    },
    /** The calls of the last frame, what it drew and with which shaders, and what it uploaded. */
    calls,
    draws,
    shaders,
    uploads,
    run: (step: object) => resolve(step, context),
    wait: (ms: number) => { now += ms; },
    isAsked: () => next !== null,
    frame: () => {
      const run = next;
      next = null;
      calls.length = draws.length = shaders.length = 0;
      uploads.clear();
      run?.(now += 16);
      return calls.includes("clear");
    },
  };
}
