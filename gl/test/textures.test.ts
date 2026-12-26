import { test } from "node:test";
import assert from "node:assert/strict";
import { keepCoverage, setTexture, uploadPicture } from "../src/gl/textures.js";
import type { GlInstance } from "../src/gl/types.js";
import { createScene } from "./scene.js";

test("a picture is freed when another is loaded under its name", async t => {
  const answers: Record<string, (...args: unknown[]) => void> = { texParameteri: () => {} };
  const { run, calls } = await createScene(t, {}, undefined, { texParameteri: (...args: unknown[]) => answers.texParameteri(...args) });
  const picture = { width: 8, height: 8, close: () => {} };
  const stubs = {
    fetch: async () => ({ ok: true, blob: async () => ({}) }),
    createImageBitmap: async () => picture,
    Image: class { width = 8; height = 8; onload = () => {}; set src(_: string) { setImmediate(() => this.onload()); } },
  };
  for (const [name, value] of Object.entries(stubs)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    t.after(() => { if (before) Object.defineProperty(globalThis, name, before); else Reflect.deleteProperty(globalThis, name); });
  }
  /** How many more textures there are than before a step. */
  const added = async (step: object) => {
    calls.length = 0;
    await run(step);
    const count = (name: string) => calls.filter(call => call === name).length;
    return count("createTexture") - count("deleteTexture");
  };
  assert.equal(await added({ $glTexture: "wood", src: "a.png" }), 1);
  assert.equal(await added({ $glTexture: "wood", src: "b.png" }), 0);
  assert.equal(await added({ $glTexture: "stone", src: "a.png" }), 1);

  const wraps: unknown[] = [];
  answers.texParameteri = (_, what, how) => { if (String(what).startsWith("TEXTURE_WRAP")) wraps.push(how); };
  assert.equal(await added({ $glTexture: "wood", src: "a.png", wrap: ["repeat", "mirror"] }), 0);
  assert.deepEqual(wraps.slice(-2), ["REPEAT", "MIRRORED_REPEAT"]);
  await added({ $glTexture: "wood", src: "a.png" });
  assert.deepEqual(wraps.slice(-2), ["CLAMP_TO_EDGE", "CLAMP_TO_EDGE"]);

  const sheet = { $glAtlas: "tiles", src: "a.png", cols: 2, rows: 2 };
  assert.equal(await added(sheet), 2, "the sheet, and its frames with margins");
  assert.equal(await added(sheet), 0);
  assert.equal(await added({ ...sheet, linear: false }), -1, "hard pixels need no margins");
});

test("a font goes on with the picture that takes the place of its own, and a camera keeps its own", () => {
  const freed: unknown[] = [], calls: Record<string, unknown> = { deleteTexture: (tex: unknown) => { freed.push(tex); } };
  const gl = new Proxy(calls, { get: (_, name) => calls[String(name)] ??= () => 0 });
  const [first, second, seen] = ["first", "second", "seen"].map(name => ({ name }));
  const font = { tex: first, w: 4, h: 4 }, textures = new Map([["letters", { tex: first, w: 4, h: 4 }], ["gate", { tex: seen, w: 4, h: 4, live: true }]]);
  const inst = { gl, textures, msdfFonts: new Map([["sans", font]]) } as unknown as GlInstance;

  setTexture(inst, "letters", { tex: second, w: 8, h: 8 });
  assert.deepEqual([font, freed], [{ tex: second, w: 8, h: 8 }, [first]]);
  setTexture(inst, "gate", { tex: first, w: 4, h: 4 });
  assert.deepEqual(freed, [first], "the camera frees its picture");
});

test("a picture that comes while shadows are on is made smooth and keeps its coverage without the shadow map in the way", () => {
  const shadowMap = { shadowMap: true }, scene = { scene: true }, bound: unknown[] = [scene, shadowMap];
  let unit = 0, draws = 0;
  const calls: Record<string, unknown> = {
    TEXTURE0: 0, TEXTURE1: 1,
    createTexture: () => ({}), createFramebuffer: () => ({}), createVertexArray: () => ({}), getExtension: () => null,
    activeTexture: (next: number) => { unit = next; },
    bindTexture: (_: unknown, texture: unknown) => { bound[unit] = texture; },
    getParameter: (what: unknown) => what === "ACTIVE_TEXTURE" ? unit : what === "TEXTURE_BINDING_2D" ? bound[unit] : [0, 0, 0, 0],
    getTexParameter: () => 2,
    // The smaller of the two copies is less solid
    readPixels: (...args: unknown[]) => { const pixels = args[6] as Uint8Array; pixels.fill(255, 0, pixels.length / 2).fill(90, pixels.length / 2); },
    drawArrays: () => {
      draws++;
      assert.ok(!bound.includes(shadowMap), `draw ${draws} has the shadow map bound`);
    },
  };
  const gl = new Proxy(calls, { get: (_, name) => calls[String(name)] ??= /^[A-Z]/.test(String(name)) ? name : () => 0 }) as unknown as WebGL2RenderingContext;

  const tex = uploadPicture(gl, { width: 4, height: 4 } as HTMLCanvasElement, true, () => ({}));
  const smoothed = draws;
  assert.ok(tex && smoothed > 0);
  assert.deepEqual([bound, unit], [[scene, shadowMap], 0], "all is back as it was");

  keepCoverage(gl, { tex, w: 4, h: 4 }, 0.5);
  assert.ok(draws > smoothed + 2, "the smaller copy is made more solid");
  assert.deepEqual([bound, unit], [[scene, shadowMap], 0], "all is back as it was");
});
