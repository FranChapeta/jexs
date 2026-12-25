import { test } from "node:test";
import assert from "node:assert/strict";
import { keepCoverage, uploadPicture } from "../src/gl/textures.js";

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
