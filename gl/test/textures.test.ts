import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { decodePicture, isSolidPicture } from "../src/gl/pictureFile.js";
import { keepCoverage, setTexture, uploadPicture } from "../src/gl/textures.js";
import { compressTexture } from "../src/gl/compress.js";
import { takeTurn } from "../src/gl/uploads.js";
import type { GlInstance } from "../src/gl/types.js";
import { createScene } from "./scene.js";

test("a picture is freed when another is loaded under its name", async t => {
  const answers: Record<string, (...args: unknown[]) => void> = { texParameteri: () => {} };
  const { run, calls } = await createScene(t, {}, undefined, { texParameteri: (...args: unknown[]) => answers.texParameteri(...args) });
  const picture = { width: 8, height: 8, close: () => {} };
  const stubs = {
    fetch: async (src: string) => ({ ok: true, blob: async () => new Blob([new Uint8Array(src === "photo.jpg" ? [0xff, 0xd8, 0xff] : [])]) }),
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

  // One that can't be seen through needs only what the card makes of it
  await added({ $glTexture: "photo", src: "photo.jpg" });
  assert.deepEqual([calls.filter(call => call === "createTexture").length, calls.includes("generateMipmap"), calls.includes("drawArrays")], [1, true, false]);
  await added({ $glTexture: "photo", src: "photo.jpg", linear: false });
  assert.ok(!calls.includes("generateMipmap"));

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

test("a picture that comes while shadows are on is made smooth and keeps its coverage without the shadow map in the way", async () => {
  const shadowMap = { shadowMap: true }, scene = { scene: true }, bound: unknown[] = [scene, shadowMap];
  let unit = 0, draws = 0, polls = 0;
  const calls: Record<string, unknown> = {
    TEXTURE0: 0, TEXTURE1: 1,
    createTexture: () => ({}), createFramebuffer: () => ({}), createVertexArray: () => ({}), getExtension: () => null,
    activeTexture: (next: number) => { unit = next; },
    bindTexture: (_: unknown, texture: unknown) => { bound[unit] = texture; },
    getParameter: (what: unknown) => what === "ACTIVE_TEXTURE" ? unit : what === "TEXTURE_BINDING_2D" ? bound[unit] : [0, 0, 0, 0],
    fenceSync: () => ({}),
    clientWaitSync: () => ++polls < 3 ? "TIMEOUT_EXPIRED" : "ALREADY_SIGNALED",
    // The two smaller copies of the three are less solid
    getBufferSubData: (...args: unknown[]) => { const pixels = args[2] as Uint8Array; pixels.fill(255, 0, pixels.length / 3).fill(90, pixels.length / 3); },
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

  const leaf = { tex, w: 4, h: 4 }, textures = new Map([["leaf", leaf], ["gone", { ...leaf, tex: {} }]]);
  let asked = 0;
  const inst = { gl, textures, store: { onChange: () => { asked++; } } } as unknown as GlInstance;
  keepCoverage(inst, leaf, 0.5);
  keepCoverage(inst, leaf, 0.5);
  assert.equal(draws, smoothed + 3, "each copy is looked at, once");
  assert.deepEqual([bound, unit], [[scene, shadowMap], 0], "all is back as it was");
  /** Until the card has told, and what is done then is. */
  const settle = async () => {
    while (polls < 3) await new Promise(done => setTimeout(done, 1));
    await new Promise(done => setTimeout(done, 5));
  };
  await settle();
  assert.ok(polls >= 3 && draws > smoothed + 4, "the smaller copies are made more solid once the card has told");
  assert.deepEqual([bound, unit, asked], [[scene, shadowMap], 0, 1], "all is back as it was");
  assert.notEqual(textures.get("leaf"), leaf, "shadows that are kept are drawn again");

  // One that is freed before that
  const last = { ...leaf, cutoff: undefined };
  polls = 0;
  textures.set("leaf", last);
  keepCoverage(inst, last, 0.5);
  textures.delete("leaf");
  const before = draws;
  await settle();
  assert.deepEqual([draws, asked], [before, 1]);
});

test("the file of a picture tells whether it can be seen through", async () => {
  const text = (value: string) => [...value].map(letter => letter.charCodeAt(0));
  const webp = (kind: string, ...more: number[]) => [...text("RIFF"), 0, 0, 0, 0, ...text("WEBP"), ...text(kind), 0, 0, 0, 0, ...more];
  const chunk = (name: string, ...data: number[]) => [0, 0, 0, data.length, ...text(name), ...data, 0, 0, 0, 0];
  const png = (color: number, ...chunks: number[][]) => [0x89, ...text("PNG"), 13, 10, 26, 10, ...chunk("IHDR", 0, 0, 0, 1, 0, 0, 0, 1, 8, color, 0, 0, 0), ...chunks.flat()];
  const pixels = chunk("IDAT", 1, 2, 3);
  const cases: [string, boolean, number[]][] = [
    ["a JPEG", true, [0xff, 0xd8, 0xff, 0xe0]],
    ["a WebP of a photo", true, webp("VP8 ")],
    ["a WebP that says it is clear", false, webp("VP8X", 0x10)],
    ["a WebP with only a color profile", true, webp("VP8X", 0x20)],
    ["a WebP without loss that is clear", false, webp("VP8L", 0x2f, 0, 0, 0, 0x10)],
    ["a WebP without loss that is solid", true, webp("VP8L", 0x2f, 0xff, 0xff, 0xff, 0x0f)],
    ["a PNG of colors", true, png(2, chunk("gAMA", 0, 0, 0, 1), pixels)],
    ["a PNG of colors, one of which is clear", false, png(2, chunk("tRNS", 0, 0, 0, 0, 0, 0), pixels)],
    ["a PNG with alpha", false, png(6, pixels)],
    ["a PNG with a palette", false, png(3, pixels)],
    ["something else", false, text("<svg></svg>")],
    ["nothing", false, []],
  ];
  for (const [name, solid, bytes] of cases) assert.equal(await isSolidPicture(new Blob([new Uint8Array(bytes)])), solid, name);
});

test("pictures wait for their turn to be decoded, and one that fails gives up its place", async () => {
  let open = 0, most = 0;
  const load = (i: number) => takeTurn(async () => {
    most = Math.max(most, ++open);
    await new Promise(done => setTimeout(done, 1));
    if (i % 5 === 0) { open--; throw new Error(`no ${i}`); }
    return i;
  }, picture => {
    open--;
    if (i % 7 === 0) throw new Error(`not ${i}`);
    return picture * 2;
  });
  const made = await Promise.allSettled(Array.from({ length: 40 }, (_, i) => load(i)));
  assert.ok(most > 1 && most <= 8, `${most} at once`);
  assert.deepEqual(made.map(result => result.status === "fulfilled" ? result.value : null), Array.from({ length: 40 }, (_, i) => i % 5 && i % 7 ? i * 2 : null));
});

test("a picture that is awaited doesn't wait for the others, which may take long to be compressed", async () => {
  let compressed = () => {}, left = 20;
  const work = new Promise<void>(done => { compressed = done; });
  const others = Array.from({ length: 20 }, () => takeTurn(async () => {}, async () => {
    await work;
    left--;
  }));
  for (let i = 0; i < 12; i++) assert.equal(await takeTurn(async () => i, picture => picture, true), i);
  assert.equal(left, 20);
  compressed();
  await Promise.all(others);
  assert.equal(left, 0);
});

test("many textures are compressed at once, each from blocks of its own", async () => {
  const reads: number[] = [], sent = new Map<unknown, { level: number; row: number; height: number; from: number; bytes: number }[]>(), at: number[] = [];
  let bound: unknown, first = 0, viewport: number[] = [], batch: [number, number][] = [];
  const answers: Record<string, (...args: never[]) => unknown> = {
    getExtension: (name: string) => ({ ...COMPUTER, KHR_parallel_shader_compile: undefined } as Record<string, unknown>)[name] ?? null,
    getProgramParameter: () => true, getParameter: () => [0, 0, 0, 0], fenceSync: () => ({}), clientWaitSync: () => "ALREADY_SIGNALED",
    getUniformLocation: (_: unknown, name: string) => name,
    uniform1i: (name: string, value: number) => { if (name === "u_first") first = value; },
    viewport: (...box: number[]) => { viewport = box; },
    bindTexture: (_: unknown, texture: unknown) => { bound = texture; },
    // The first row of what is drawn has the first block that is wanted
    drawArrays: () => { at.push(first + viewport[1] * 256); },
    readPixels: (...args: number[]) => {
      reads.push(args[3]);
      batch = [];
    },
    compressedTexSubImage2D: (_: unknown, level: number, _x: number, row: number, _w: number, height: number, _format: unknown, bytes: number, from: number) => {
      sent.set(bound, [...sent.get(bound) ?? [], { level, row, height, from, bytes }]);
      assert.ok(batch.every(([start, end]) => from >= end || from + bytes <= start), "blocks of one are read as those of another");
      assert.ok(from + bytes <= reads.at(-1)! * 256 * 16, "more is taken than was read");
      batch.push([from, from + bytes]);
    },
  };
  const gl = new Proxy({}, { get: (_, key) => /^[A-Z]/.test(String(key)) ? key : answers[String(key)] ?? (() => String(key).startsWith("create") ? {} : undefined) }) as WebGL2RenderingContext;
  const compress = (size: number, wanted = true) => compressTexture(gl, {}, size, size, "solid", () => wanted);
  const small = await Promise.all([...Array.from({ length: 10 }, () => compress(256)), compress(256, false)]);
  assert.equal(new Set(small.filter(texture => texture)).size, 10);
  assert.equal(small.at(-1), null);
  assert.equal(reads.length, 1);
  assert.ok(at.every(block => block === 0), "each starts with its own first block");

  // One that doesn't fit at once is made of parts, which have all of its rows
  const large = await compress(2048), rows = sent.get(large)!.filter(({ level }) => level === 0);
  assert.ok(rows.length > 1);
  assert.equal(rows.reduce((next, { row, height }) => (assert.equal(row, next), next + height), 0), 2048);
  assert.equal(new Set(sent.get(large)!.map(({ level }) => level)).size, 12);
});

/** A scene in 3D on a card that reads these formats. */
async function createCompressed(t: TestContext, formats: Record<string, object>) {
  const names = ["fetch", "createImageBitmap"], before = names.map(name => Object.getOwnPropertyDescriptor(globalThis, name));
  const stubs = [async () => ({ ok: true, blob: async () => new Blob([new Uint8Array([0xff, 0xd8, 0xff])]) }), async (_: Blob) => ({ width: 128, height: 64, close: () => {} })];
  names.forEach((name, i) => Object.defineProperty(globalThis, name, { value: stubs[i], configurable: true, writable: true }));
  t.after(() => names.forEach((name, i) => { if (before[i]) Object.defineProperty(globalThis, name, before[i]); else Reflect.deleteProperty(globalThis, name); }));
  const made = new Set<unknown>();
  const scene = await createScene(t, { perspective: true }, undefined, {
    getExtension: (name: string) => formats[name] ?? null, fenceSync: () => ({}), clientWaitSync: () => "ALREADY_SIGNALED",
    compressedTexSubImage2D: (...args: unknown[]) => { made.add(args[6]); },
  });
  /** Draw a frame, and check which formats are made once there are as many, or in a while for none. */
  const expect = async (formats: string[], why?: string) => {
    scene.frame();
    const end = Date.now() + (formats.length > 0 ? 10_000 : 60);
    while (Date.now() < end && (formats.length === 0 || made.size < formats.length)) await new Promise(done => setTimeout(done, 5));
    assert.deepEqual([...made].sort(), formats, why);
    made.clear();
  };
  return { ...scene, expect };
}

const COMPUTER = { EXT_texture_compression_bptc: { COMPRESSED_RGBA_BPTC_UNORM_EXT: "BC7" }, EXT_texture_compression_rgtc: { COMPRESSED_RED_GREEN_RGTC2_EXT: "BC5" } };
const PHONE = { WEBGL_compressed_texture_etc: { COMPRESSED_RGB8_ETC2: "ETC2", COMPRESSED_RGBA8_ETC2_EAC: "ETC2 clear", COMPRESSED_RG11_EAC: "EAC" } };

for (const [kind, formats, color, normals] of [["a computer", COMPUTER, "BC7", "BC5"], ["a phone", PHONE, "ETC2", "EAC"]] as const) {
  test(`${kind} compresses a texture by what a 3D entity has it for`, async t => {
    const { run, expect } = await createCompressed(t, formats);
    const box = { type: "quad", translation: [0, 0, -5], scale: [1, 1, 1] };
    await run({ $glTexture: "wood", src: "a.jpg" });
    await expect([], "not before it is known what it is for");
    await run({ $entityAdd: "crate", ...box, texture: "wood" });
    await expect([color]);
    await expect([], "only once");

    await run({ $glTexture: "bumps", src: "b.jpg" });
    await run({ $entityUpdate: "crate", normalMap: "bumps" });
    await expect([normals]);

    // Only two of its colors would be kept, so one that is also shown is compressed for that
    await run({ $glTexture: "both", src: "c.jpg" });
    await run({ $entityAdd: "poster", ...box, translation: [0, 0, 500], texture: "both" });
    await run({ $entityUpdate: "crate", normalMap: "both" });
    await expect([color], "all of its colors are kept");

    for (const exact of [{ compress: false }, { linear: false }]) {
      await run({ $glTexture: "exact", src: "d.jpg", ...exact });
      await run({ $entityUpdate: "crate", texture: "exact", normalMap: null });
      await expect([], JSON.stringify(exact));
    }
  });
}

test("the pictures of a material are compressed as they are loaded", async t => {
  const mesh = {
    $glRegisterMesh: "wall", positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], uvs: [0, 0, 1, 0, 0, 1],
    material: { baseColorUri: "a.jpg", normalUri: "b.jpg", metallicRoughnessUri: "c.jpg" },
  };
  const { run, expect } = await createCompressed(t, COMPUTER);
  await run(mesh);
  await expect(["BC5", "BC7"]);
});

test("a card without a format for them keeps textures as they are", async t => {
  const { run, expect } = await createCompressed(t, {});
  await run({ $glTexture: "wood", src: "a.jpg" });
  await run({ $entityAdd: "crate", type: "quad", translation: [0, 0, -5], scale: [1, 1, 1], texture: "wood" });
  await expect([]);
});

test("a picture is decoded off the main thread, unless that would turn it wrong or lose colors that are needed", async t => {
  const names = ["ImageDecoder", "createImageBitmap"], before = names.map(name => Object.getOwnPropertyDescriptor(globalThis, name));
  t.after(() => names.forEach((name, i) => { if (before[i]) Object.defineProperty(globalThis, name, before[i]); else Reflect.deleteProperty(globalThis, name); }));
  let fails = false, closed = 0;
  const stubs = [class { async decode() { if (fails) throw new Error("not a picture"); return { image: "decoder" }; } close() { closed++; } }, async () => "bitmap"];
  names.forEach((name, i) => Object.defineProperty(globalThis, name, { value: stubs[i], configurable: true, writable: true }));
  const decode = (type: string, clearColors = false) => decodePicture(new Blob([], { type }), clearColors) as unknown as Promise<string>;

  assert.equal(await decode("image/webp"), "decoder");
  assert.equal(await decode("image/png"), "decoder");
  assert.equal(await decode("image/png", true), "bitmap");
  assert.equal(await decode("image/jpeg"), "bitmap", "a photo may say that it is to be turned");
  assert.equal(closed, 2);
  fails = true;
  assert.equal(await decode("image/webp"), "bitmap");
});
