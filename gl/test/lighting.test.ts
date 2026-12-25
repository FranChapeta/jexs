import { test } from "node:test";
import assert from "node:assert/strict";
import { setSceneUniforms, type SceneUniformLocs } from "../src/gl/lighting.js";
import { createLightShadows } from "../src/gl/lightShadows.js";
import { FRAG_3D_SRC } from "../src/gl/shaders.js";
import type { GlInstance } from "../src/gl/types.js";

/** Which texture unit each picture the 3D shaders read is read from. */
function findUnits(more: object): Map<string, number> {
  const units = new Map<string, number>();
  const calls: Record<string, unknown> = { uniform1i: (at: string, unit: number) => { units.set(at, unit); } };
  const gl = new Proxy({}, { get: (_, name) => calls[String(name)] ?? (() => 0) }) as unknown as WebGL2RenderingContext;
  // Each uniform is where its own name says
  const locs = new Proxy({}, { get: (_, name) => String(name).replace(/^u(.)/, (_, first: string) => "u_" + first.toLowerCase()) }) as SceneUniformLocs;
  const inst = {
    lights: { suns: 0, sunDirs: [], sunColors: [], slices: [], shadows: createLightShadows() },
    camera: {}, ambientColor: [1, 1, 1], fogColor: [1, 1, 1], shininess: 0, target: { effects: true }, ssao: null, shadow: null, ...more,
  } as unknown as GlInstance;
  setSceneUniforms(gl, inst, locs, 0, 0, 0);
  return units;
}

test("no two kinds of picture are read from one texture unit, which would keep everything from being drawn", () => {
  const pictures = [...FRAG_3D_SRC.matchAll(/uniform (?:\w+ )?(\w*sampler\w+) (\w+);/g)];
  assert.ok(pictures.length > 6);
  const sun = { shadow: { resolution: 1024, bias: 0, softness: 1, far: 100 }, shadowTex: {} };
  for (const more of [{}, sun, { ssao: {}, ssaoBlurTex: {} }, { ...sun, ssao: {}, ssaoBlurTex: {} }]) {
    const units = findUnits(more), kinds = new Map<number, string>();
    for (const [, kind, name] of pictures) {
      // What isn't set is read from the first
      const unit = units.get(name) ?? 0;
      assert.equal(kinds.get(unit) ?? kind, kind, `${name} is read from unit ${unit}`);
      kinds.set(unit, kind);
    }
  }
});
