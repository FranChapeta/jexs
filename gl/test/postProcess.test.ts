import { test } from "node:test";
import assert from "node:assert/strict";
import { applyPostProcessing, ensureFBOs, findBlurReads } from "../src/gl/postProcess.js";
import type { GlInstance } from "../src/gl/types.js";

/** What the blur's shader makes of a line, 20 steps to each side of its middle, where the card mixes what is on both sides of a read. */
function blurLine(line: number[], reads: Float32Array): number {
  const read = (at: number) => {
    const low = Math.floor(at), part = at - low;
    return line[20 + low] * (1 - part) + line[20 + low + 1] * part;
  };
  let sum = line[20] * reads[1];
  for (let i = 2; i < 10 && reads[i + 1] > 0; i += 2) sum += (read(reads[i]) + read(-reads[i])) * reads[i + 1];
  return sum;
}

test("a blur weighs each step as a Gaussian does, up to where it reaches", () => {
  for (const reach of [4, 8]) {
    for (const radius of [0.3, 1, 2.5, 4, 40]) {
      const weights = Array.from({ length: 41 }, (_, i) => Math.abs(i - 20) > reach ? 0 : Math.exp(-0.5 * ((i - 20) / radius) ** 2));
      const total = weights.reduce((a, b) => a + b), reads = findBlurReads(radius, reach);
      weights.forEach((weight, i) => {
        const line = weights.map((_, k) => k === i ? 1 : 0);
        assert.ok(Math.abs(blurLine(line, reads) - weight / total) < 1e-6, `radius ${radius}, reach ${reach}, step ${i - 20}`);
      });
    }
  }
});

/** A card that knows which framebuffer draws into which texture, and tells `onDraw` of each draw. */
function createCard(onDraw: (into: unknown, from: unknown[]) => void) {
  const pictures = new Map<unknown, unknown>(), bound: unknown[] = [];
  let unit = 0, frame: unknown = null;
  const calls: Record<string, unknown> = {
    TEXTURE0: 0, TEXTURE1: 1,
    createFramebuffer: () => ({}), createTexture: () => ({}), createRenderbuffer: () => ({}), createBuffer: () => ({}),
    getUniformLocation: (_: unknown, name: string) => name,
    activeTexture: (next: number) => { unit = next; },
    bindTexture: (_: unknown, texture: unknown) => { bound[unit] = texture; },
    bindFramebuffer: (_: unknown, next: unknown) => { frame = next; },
    framebufferTexture2D: (_: unknown, __: unknown, ___: unknown, texture: unknown) => { pictures.set(frame, texture); },
    // The second unit is only read by what puts the glow over the scene
    drawArrays: () => onDraw(pictures.get(frame) ?? frame, unit === 1 ? bound.slice(0, 2) : [bound[0]]),
  };
  return new Proxy(calls, { get: (_, name) => calls[String(name)] ??= /^[A-Z]/.test(String(name)) ? name : () => 0 }) as unknown as WebGL2RenderingContext;
}

test("whichever effects are on, each reads what the one before it drew, and the last is what is shown", () => {
  for (let on = 1; on < 16; on++) {
    const [bloom, blur, fxaa, transition] = [1, 2, 4, 8].map(bit => (on & bit) > 0), canvas = { canvas: true };
    const effects = JSON.stringify({ bloom, blur, fxaa, transition }), drawn: unknown[] = [];
    const gl = createCard((into, from) => {
      assert.ok(!from.includes(into), `${effects}: draw ${drawn.length} reads what it draws into`);
      // The first reads the scene
      if (drawn.length > 0) assert.ok(from.includes(drawn.at(-1)), `${effects}: draw ${drawn.length} leaves out the one before it`);
      drawn.push(into);
    });
    const inst = {
      gl, target: { fbo: canvas, width: 64, height: 32 }, vpHeight: 32, canvasViewHeight: 32, fboA: null, fboB: null, bloomFbos: [], fboScene: null, fboMask: null,
      bloom: bloom ? { threshold: 0.8, intensity: 0.5, radius: 4 } : null, blur: blur ? { radius: 4 } : null, fxaa,
      transition: transition ? { type: "fade", duration: 1, elapsed: 0.5 } : null,
    } as unknown as GlInstance;
    assert.ok(ensureFBOs(inst, () => ({})));
    assert.equal(applyPostProcessing(inst, 64, 32), drawn.length);
    assert.equal(drawn.at(-1), canvas, `${effects}: nothing is shown`);
  }
});

test("a blur of no radius leaves a picture as it is", () => {
  assert.deepEqual([...findBlurReads(0, 8)], [0, 1, 0, 0, 0, 0, 0, 0, 0, 0]);
});
