/// <reference lib="dom" />
/** What `scripts/bench-gpu/bench.ts` opens in Chrome: draws each scene for a while, and sends back what it took. */
import { createResolver, coreNodes } from "@jexs/core";
import { EntityNode, STRIDE, F_TX } from "@jexs/physics";
import { GlNode } from "@jexs/gl";

/** How long each scene is drawn before it is measured, and how many times it is read, twice a second. */
const WARM_UP = 1000, READS = 5;

/** The same numbers in every run. */
let seed = 7;
const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;

type Step = Record<string, unknown>;

const init = (more: Step = {}): Step[] => [
  { $glInit: "#stage", perspective: true, metrics: true, clear: [0.1, 0.12, 0.16, 1], ...more },
  { $glCamera: true, x: 0, y: 14, z: 34, lookAt: [0, 0, 0] },
];
const sun: Step = { $entityAdd: "sun", type: "light", directional: true, dirX: -0.4, dirY: -1, dirZ: -0.3, castShadow: true };
const color = () => [0.3 + random() * 0.7, 0.3 + random() * 0.7, 0.3 + random() * 0.7, 1];
const solids = (): Step[] => [
  { $entityAdd: "ground", type: "quad", translation: [-60, -1, -60], scale: [120, 1, 120], color: [0.6, 0.6, 0.6, 1] },
  ...Array.from({ length: 2000 }, (_, i) => ({
    $entityAdd: `e${i}`, type: ["quad", "sphere", "cylinder", "cone"][i % 4], translation: [random() * 50 - 25, random() * 4, random() * 50 - 25], scale: [1, 1, 1], color: color(),
  })),
];

/** A picture of a sky all around, as a file. */
function paintPanorama(): string {
  const canvas = document.createElement("canvas"), context = canvas.getContext("2d");
  canvas.width = 2048;
  canvas.height = 1024;
  if (!context) throw new Error("No panorama can be painted");
  const sky = context.createLinearGradient(0, 0, 0, canvas.height);
  for (const [at, shade] of [[0, "#2255aa"], [0.5, "#cce0f5"], [0.51, "#665544"], [1, "#332211"]] as const) sky.addColorStop(at, shade);
  context.fillStyle = sky;
  context.fillRect(0, 0, canvas.width, canvas.height);
  return canvas.toDataURL();
}

/** A pyramid of its own for each entity, so nothing is drawn together. */
const meshes = (): Step[] => Array.from({ length: 500 }, (_, i) => {
  const corners = [[0, 1, 0], [-1, 0, 1], [1, 0, 1], [1, 0, -1], [-1, 0, -1]].map(at => at.map(x => x * (0.5 + random())));
  const positions = [[0, 1, 2], [0, 2, 3], [0, 3, 4], [0, 4, 1]].flatMap(side => side.flatMap(corner => corners[corner]));
  return [
    { $glRegisterMesh: `m${i}`, positions: new Float32Array(positions), normals: new Float32Array(positions.map((_, at) => at % 3 === 1 ? 1 : 0)) },
    { $entityAdd: `e${i}`, type: "mesh", mesh: `m${i}`, translation: [random() * 50 - 25, random() * 4, random() * 50 - 25], scale: [1, 1, 1], color: color() },
  ];
}).flat();

const scenes: Record<string, () => Step[]> = {
  flat: () => [
    { $glInit: "#stage", metrics: true },
    ...Array.from({ length: 5000 }, (_, i) => ({
      $entityAdd: `e${i}`, type: i % 2 ? "circle" : "quad", translation: [random() * 1240, random() * 680, 0], scale: [30, 30], color: color(),
    })),
  ],
  solids: () => [...init(), ...solids()],
  sky: () => [...init(), ...solids(), { $glTexture: "panorama", src: paintPanorama() }, { $glSettings: true, skybox: "panorama" }],
  gradient: () => [...init({ skyTop: [0.1, 0.3, 0.7], skyBottom: [0.8, 0.7, 0.6] }), sun, ...solids()],
  meshes: () => [...init(), ...meshes()],
  // The same, but the camera goes around, so what is nearest changes
  around: () => [...init(), ...meshes()],
  lights: () => [
    ...init(), ...solids(),
    ...Array.from({ length: 200 }, (_, i) => ({ $entityAdd: `l${i}`, type: "light", translation: [random() * 50 - 25, 3 + random() * 2, random() * 50 - 25], radius: 6, color: color() })),
  ],
  shadows: () => [...init(), sun, ...solids()],
  // The same, but everything moves, so the shadows are drawn again every frame
  moving: () => [...init(), sun, ...solids()],
  ssao: () => [...init(), sun, ...solids(), { $glSettings: true, ssao: true }],
  effects: () => [...init({ bloom: true, fxaa: true }), sun, ...solids()],
  particles: () => [...init(), { $glParticle: "create", id: "p", max: 100000, life: 2, speed: 8, size: 0.1, continuous: true, rate: 50000 }],
};

/** What is asked for in the address: the scenes to draw, all of them by default, and whether to send pictures. */
const asked = new URLSearchParams(location.search);
const send = (path: string, body: BodyInit) => fetch(path, { method: "POST", body });
const wait = (ms: number) => new Promise(done => setTimeout(done, ms));

function readCard(): string {
  const gl = document.createElement("canvas").getContext("webgl2"), info = gl?.getExtension("WEBGL_debug_renderer_info");
  return gl && info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : "unknown card";
}

async function draw(name: string): Promise<void> {
  seed = 7;
  const stage = document.createElement("div");
  stage.id = "stage";
  stage.style.cssText = "width:1280px;height:720px";
  document.body.append(stage);
  const resolve = createResolver([...coreNodes(), new EntityNode(), new GlNode()]), context = {};
  for (const step of scenes[name]()) await resolve(step, context);
  const store = EntityNode.getStore(context, undefined);
  let drawing = true;
  const ask = (time: number) => {
    if (!drawing || !store) return;
    for (let slot = 0; name === "moving" && slot < store.count; slot++) {
      store.data[slot * STRIDE + F_TX] += Math.sin(time / 500 + slot) * 0.01;
      store.invalidateWorldTransform(slot);
    }
    if (name === "around") void resolve({ $glCamera: true, x: Math.sin(time / 500) * 34, z: Math.cos(time / 500) * 34 }, context);
    // A still scene isn't drawn again, so have it asked for every frame
    store.onChange?.();
    requestAnimationFrame(ask);
  };
  ask(0);
  await wait(WARM_UP);
  const reads: string[] = [];
  for (let i = 0; i < READS; i++) { await wait(500); reads.push(stage.innerText); }
  if (asked.has("pictures") && !["particles", "moving", "around"].includes(name)) {
    const picture = await resolve({ $glSnapshot: true }, context);
    if (picture instanceof Blob) await send(`/picture/${name}`, picture);
  }
  drawing = false;
  await resolve({ $glDestroy: true }, context);
  resolve.destroy();
  stage.remove();
  await send(`/reads/${name}`, JSON.stringify(reads));
}

try {
  await send("/card", readCard());
  const names = asked.getAll("scene");
  for (const name of names) if (!scenes[name]) throw new Error(`No scene "${name}". There are: ${Object.keys(scenes).join(", ")}`);
  for (const name of names.length > 0 ? names : Object.keys(scenes)) await draw(name);
  await send("/done", "");
} catch (error) {
  await send("/failed", String(error));
}
