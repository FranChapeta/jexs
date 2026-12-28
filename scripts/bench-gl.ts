/**
 * What a frame costs in JavaScript, and what it asks of WebGL: `npm run bench:gl`.
 *
 * WebGL is a stub that only counts, so the times leave out the browser's own
 * work for each call and the graphics card's: judge those by the calls, the
 * draws and the bytes. Each scene is drawn as everything in it moves, as only
 * the camera does, as in a game (the camera, and an update of 20 entities), as one
 * entity does, and as nothing does. Name scenes to run only those:
 * `npm run bench:gl -- circles`.
 *
 * It imports the tsc build, so build first. Never time the sources through tsx:
 * its `keepNames` wraps every function expression in a call.
 */
import { createResolver, coreNodes } from "@jexs/core";
import { EntityNode, STRIDE, F_TX } from "@jexs/physics";

const FRAMES = 100, WARM_UP = 60;

/** What moves from one frame to the next. */
const MOVES = ["all", "camera", "game", "one", "nothing"] as const;
type Moves = (typeof MOVES)[number];

// ─── WebGL that only counts ─────────────────────────────────────────────────

let calls = 0, draws = 0, bytes = 0, nextConstant = 1;

const attributes = new Map<string, number>();
const answers: Record<string, (...args: never[]) => unknown> = {
  getShaderParameter: () => true,
  getProgramParameter: (_program: unknown, name: unknown) => name === stub.LINK_STATUS || name === stub.COMPLETION_STATUS_KHR ? true : 0,
  // What Chrome has of what changes how a scene is drawn
  getExtension: (name: string) => name === "WEBGL_multi_draw" ? { multiDrawElementsInstancedWEBGL: () => { calls++; draws++; } }
    : name === "KHR_parallel_shader_compile" ? { COMPLETION_STATUS_KHR: stub.COMPLETION_STATUS_KHR } : null,
  getParameter: () => 16,
  isEnabled: () => false,
  // What is read back is how far away things are: in every other 16 cells there is a wall, about 60 from the camera, and nothing elsewhere
  getBufferSubData: (_target: unknown, _from: number, into: Uint8Array) => {
    const wall = (Math.log2(60) + 6) * 2048;
    for (let i = 0; i < into.length; i += 4) {
      const code = i >> 6 & 1 ? wall : 0xffff;
      into[i] = into[i + 2] = code >> 8;
      into[i + 1] = into[i + 3] = code & 255;
    }
  },
  fenceSync: () => ({}),
  clientWaitSync: () => stub.ALREADY_SIGNALED,
  checkFramebufferStatus: () => stub.FRAMEBUFFER_COMPLETE,
  getUniformLocation: (_program: unknown, name: string) => ({ name }),
  getAttribLocation: (_program: unknown, name: string) => {
    if (!attributes.has(name)) attributes.set(name, attributes.size);
    return attributes.get(name);
  },
};

function countBytes(args: unknown[]): void {
  for (const arg of args) if (ArrayBuffer.isView(arg)) bytes += arg.byteLength;
}

const members: Record<string, unknown> = {};
const stub = new Proxy(members, {
  get(_, key) {
    if (typeof key !== "string") return undefined;
    if (key in members) return members[key];
    if (/^[A-Z]/.test(key)) return members[key] = nextConstant++;
    const uploads = /^(buffer|tex)(Sub)?(Data|Image)/.test(key), isDraw = key.startsWith("draw") && key !== "drawBuffers";
    return members[key] = (...args: never[]) => {
      calls++;
      if (isDraw) draws++;
      // The part of the array sent, where a call names one
      if (key === "bufferSubData" && args.length > 3) {
        const [, , data, , length] = args as unknown[];
        const size = data instanceof Float32Array || data instanceof Uint32Array ? 4 : data instanceof Uint16Array ? 2 : 1;
        bytes += typeof length === "number" ? length * size : 0;
      } else if (key === "texSubImage2D" && args.length > 9) {
        const [, , , , width, height, format] = args as unknown[];
        // Numbers of 4 bytes: four for each texel of the rows of the store, one for each of a list
        bytes += Number(width) * Number(height) * (format === stub.RED_INTEGER ? 4 : 16);
      } else if (uploads) countBytes(args);
      return answers[key] ? answers[key](...args) : key.startsWith("create") ? { key } : undefined;
    };
  },
});

class HTMLCanvasElement {
  clientWidth = 1280; clientHeight = 720; width = 1280; height = 720;
  style = { setProperty(): void {} };
  getContext(): unknown { return stub; }
  addEventListener(): void {}
  removeEventListener(): void {}
}

let nextFrame: ((time: number) => void) | null = null;
const canvas = new HTMLCanvasElement();
Object.assign(globalThis, {
  HTMLCanvasElement,
  document: { querySelector: () => canvas, getElementById: () => canvas, createElement: () => new HTMLCanvasElement() },
  window: { devicePixelRatio: 1 },
  ResizeObserver: class { observe(): void {} disconnect(): void {} },
  requestAnimationFrame: (run: (time: number) => void) => { nextFrame = run; return 1; },
  cancelAnimationFrame: () => { nextFrame = null; },
});

// ─── The scenes ─────────────────────────────────────────────────────────────

/** The same numbers in every run. */
let seed = 7;
const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;

type Step = Record<string, unknown>;

const init3d = [
  { $glInit: "#canvas", perspective: true },
  { $glCamera: true, x: 0, y: 30, z: 80, lookAt: [0, 0, 0] },
];
const spread = () => [random() * 60 - 30, random() * 10, random() * 60 - 30];

const flat = (type: string): Step[] => [
  { $glInit: "#canvas", width: 1280, height: 720 },
  ...Array.from({ length: 5000 }, (_, i) => ({ $entityAdd: `e${i}`, type, translation: [random() * 1200, random() * 700, 0], scale: [10, 10] })),
];

const solids = (): Step[] => Array.from({ length: 5000 }, (_, i) => ({
  $entityAdd: `e${i}`, type: ["quad", "sphere", "cylinder", "cone"][i % 4], translation: spread(), scale: [1, 1, 1],
}));

/** As many meshes as entities, so nothing is drawn together. */
const meshes = (): Step[] => [
  ...Array.from({ length: 500 }, (_, i) => ({
    $glRegisterMesh: `m${i}`,
    positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
    normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
    bounds: { min: [0, 0, 0], max: [1, 1, 1] },
  })),
  ...Array.from({ length: 500 }, (_, i) => ({ $entityAdd: `e${i}`, type: "mesh", mesh: `m${i}`, translation: spread(), scale: [1, 1, 1] })),
];

const sun: Step = { $entityAdd: "sun", type: "light", directional: true, dirX: -0.4, dirY: -1, dirZ: -0.3, castShadow: true };

/** An open world seen from the ground: things that are only drawn up to some distance, a few with a shader of their own, lamps, and walls that hide others. */
const world = (): Step[] => [
  { $glInit: "#canvas", perspective: true, far: 420 },
  { $glCamera: true, x: 0, y: 2, z: 0, lookAt: [100, 2, 20] },
  sun,
  { $glShader: "leaf", vert: "void main() {}", frag: "void main() {}" },
  ...Array.from({ length: 200 }, (_, i) => ({
    $glRegisterMesh: `m${i}`,
    positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
    normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
    bounds: { min: [0, 0, 0], max: [1, 1, 1] },
  })),
  ...Array.from({ length: 30 }, (_, i) => ({ $entityAdd: `wall${i}`, type: "sphere", translation: [40 + random() * 40, 0, random() * 80 - 40], scale: [10, 10, 10] })),
  ...Array.from({ length: 20 }, (_, i) => ({ $entityAdd: `lamp${i}`, type: "light", translation: [random() * 200, 4, random() * 200 - 100], radius: 12 })),
  ...Array.from({ length: 13_000 }, (_, i) => ({
    $entityAdd: `e${i}`, type: "mesh", mesh: `m${i % 200}`, translation: [random() * 600 - 300, random() * 3, random() * 600 - 300], scale: [2, 2, 2],
    drawDistance: 80 + i % 3 * 100, ...i % 40 === 0 ? { shader: "leaf" } : {},
  })),
];

const scenes: Record<string, () => Step[]> = {
  quads: () => flat("quad"),
  circles: () => flat("circle"),
  solids: () => [...init3d, ...solids()],
  shadows: () => [...init3d, sun, ...solids()],
  occlusion: () => [...init3d, { $glSettings: true, ssao: true }, ...solids()],
  meshes: () => [...init3d, ...meshes()],
  // In the depth of the sun's shadows and of the occlusion too
  meshShadows: () => [...init3d, sun, { $glSettings: true, ssao: true }, ...meshes()],
  world,
};

// ─── The runs ───────────────────────────────────────────────────────────────

const { GlNode } = await import("@jexs/gl");
const asked = process.argv.slice(2);
for (const name of asked) if (!scenes[name]) throw new Error(`No scene "${name}". There are: ${Object.keys(scenes).join(", ")}`);

console.log(`${"scene".padEnd(20)} ${"ms".padStart(7)} ${"calls".padStart(7)} ${"draws".padStart(6)} ${"KB sent".padStart(8)}`);
for (const [name, build] of Object.entries(scenes)) {
  if (asked.length > 0 && !asked.includes(name)) continue;
  seed = 7;
  const resolve = createResolver([...coreNodes(), new EntityNode(), new GlNode()]), context = {};
  for (const step of build()) await resolve(step, context);
  const store = EntityNode.getStore(context, undefined);
  if (!store) throw new Error(`${name}: no store to draw from`);

  let time = 0;
  /** Draw a frame. Returns how long it took, which is nothing if none was asked for. */
  const draw = async (moves: Moves): Promise<number> => {
    if (moves === "camera" || moves === "game") await resolve({ $glCamera: true, x: Math.sin(time) }, context);
    for (let i = 0; i < (moves === "game" ? 20 : 0); i++) {
      const slot = store.slot(`e${i * 7}`), [x, y, z] = store.rows.subarray(slot * STRIDE + F_TX);
      await resolve({ $entityUpdate: `e${i * 7}`, translation: [x, y, z + Math.sin(time + i) * 0.01] }, context);
    }
    for (let slot = 0; slot < (moves === "all" ? store.count : moves === "one" ? 1 : 0); slot++) {
      store.rows[slot * STRIDE + F_TX] += Math.sin(time + slot) * 0.01;
      store.place(slot);
    }
    store.onStep?.();
    const run = nextFrame;
    nextFrame = null;
    if (!run) return 0;
    const start = performance.now();
    run(time += 1000 / 60);
    return performance.now() - start;
  };

  for (const moves of MOVES) {
    for (let i = 0; i < WARM_UP; i++) await draw(moves);
    calls = draws = bytes = 0;
    const times: number[] = [];
    for (let i = 0; i < FRAMES; i++) times.push(await draw(moves));
    times.sort((a, b) => a - b);
    console.log([
      `${name}, ${moves}`.padEnd(20),
      times[FRAMES / 2].toFixed(2).padStart(7),
      (calls / FRAMES).toFixed(0).padStart(7),
      (draws / FRAMES).toFixed(0).padStart(6),
      (bytes / FRAMES / 1024).toFixed(0).padStart(8),
    ].join(" "));
  }
  await resolve({ $glDestroy: true }, context);
  resolve.destroy();
}
process.exit(0);
