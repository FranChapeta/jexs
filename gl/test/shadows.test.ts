import { test } from "node:test";
import assert from "node:assert/strict";
import { computeShadowCascades } from "../src/gl/shadows.js";
import { inSight } from "../src/gl/entity3d.js";
import type { GlInstance } from "../src/gl/types.js";

type Vec = [number, number, number];

/** As much of an instance as working out its cascades reads. */
function createInstance(eye: Vec, lookAt: Vec, lightDir: Vec, ortho = false): GlInstance {
  return {
    ortho, vpWidth: 1600, vpHeight: 900, lights: { sunDirs: lightDir.map(v => v / Math.hypot(...lightDir)) },
    camera: { x: eye[0], y: eye[1], z: eye[2], shakeX: 0, shakeY: 0, fov: ortho ? 30 : 60, near: 0.1, far: 500, lookAt, up: [0, 1, 0] },
    shadow: { resolution: 1024, bias: 0.005, softness: 2, far: 100 },
    shadowCascadeSplits: new Float32Array(3), shadowLightVP: new Float32Array(48),
  } as unknown as GlInstance;
}

/** Where a light matrix puts a point, each from -1 to 1 when its map shows it. */
const project = (m: Float32Array, cascade: number, [x, y, z]: Vec): number[] =>
  [0, 1, 2].map(i => cascade * 16 + i).map(i => m[i] * x + m[i + 4] * y + m[i + 8] * z + m[i + 12]);

test("whatever stands between the light and a point that is seen casts a shadow in the cascade the point is read from", () => {
  // The same numbers every time (mulberry32)
  let seed = 3;
  const random = () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const between = (from: number, to: number) => from + random() * (to - from);
  const point = (size: number): Vec => [between(-size, size), between(-size, size), between(-size, size)];
  const read = [0, 0, 0];

  for (let i = 0; i < 600; i++) {
    const eye = point(50), lookAt = point(50), light: Vec = i % 50 === 0 ? [0, -1, 0] : point(1), ortho = i % 4 === 0;
    const inst = createInstance(eye, lookAt, light, ortho), casters = computeShadowCascades(inst);
    const ahead = lookAt.map((v, k) => v - eye[k]), length = Math.hypot(...ahead);
    const [fx, fy, fz] = ahead.map(v => v / length), flat = Math.hypot(fx, fz);
    const right = [-fz / flat, 0, fx / flat], up = [-fx * fy / flat, flat, -fz * fy / flat];
    const steep = Math.hypot(...light);

    for (let j = 0; j < 100; j++) {
      // Beyond the last cascade too, whose map goes on past it
      const depth = between(0.1, 130), half = ortho ? 15 : depth * Math.tan(Math.PI / 6);
      const across = between(-1, 1) * half * 16 / 9, high = between(-1, 1) * half;
      const seen = eye.map((v, k) => v + [fx, fy, fz][k] * depth + right[k] * across + up[k] * high) as Vec;
      const cascade = depth < inst.shadowCascadeSplits[0] ? 0 : depth < inst.shadowCascadeSplits[1] ? 1 : 2;
      // The shader moves the point off its surface, then reads around it, each by up to as many texels
      const texel = 2 / 1024 / Math.hypot(...[0, 4, 8].map(k => inst.shadowLightVP[cascade * 16 + k]));
      const aim = point(1), reach = 2 * texel * (2 * (1 + cascade * 0.5) * 1.25 + 0.75) / Math.hypot(...aim);
      const moved = seen.map((v, k) => v + aim[k] * reach) as Vec;
      // Only what the map shows is read from it
      if (project(inst.shadowLightVP, cascade, moved).some(v => Math.abs(v) > 1)) continue;

      // Nearer the light than the map goes back too
      const away = between(0, 500), radius = between(0.1, 5);
      const nearest = moved.map((v, k) => v - light[k] / steep * away) as Vec;
      const aside = point(1), offset = between(0, radius) / Math.hypot(...aside);
      const sphere = new Float32Array([...nearest.map((v, k) => v + aside[k] * offset), radius]);
      assert.ok(inSight(sphere, 0, casters[cascade]), `view ${i}, point ${j}, cascade ${cascade}`);
      read[cascade]++;
    }
  }
  assert.ok(read.every(count => count > 1000), `cascades read: ${read}`);
});

test("what casts its shadow out of sight is left out of the cascades it would fall in", () => {
  // Looking along -z from the origin with the light straight down, the view is a wedge from above
  const casters = computeShadowCascades(createInstance([0, 5, 0], [0, 5, -1], [0, -1, 0]));
  const find = (x: number, y: number, z: number) =>
    [0, 1, 2].filter(c => inSight(new Float32Array([x, y, z, 1]), 0, casters[c]));
  assert.deepEqual(find(0, 8, -2), [0]);
  assert.deepEqual(find(0, 8, -80), [2]);
  assert.deepEqual(find(0, 8, 5), [], "behind the camera");
  assert.deepEqual(find(40, 8, -10), [], "beside the view");
});

test("shadow maps move by whole texels and stay centered on what they cover, wherever the camera goes", () => {
  for (let i = 0; i < 200; i++) {
    // It turns as it goes
    const x = i * 0.0371, eye: Vec = [x, 4 + x * 0.3, x * 0.7], ahead = [Math.sin(x), 0, -Math.cos(x)];
    const inst = createInstance(eye, eye.map((v, k) => v + ahead[k]) as Vec, [-0.4, -1, -0.3]);
    computeShadowCascades(inst);
    [0, 1, 2].forEach(cascade => {
      const [across, up] = project(inst.shadowLightVP, cascade, [0, 0, 0]);
      for (const texels of [across * 512, up * 512]) {
        assert.ok(Math.abs(texels - Math.round(texels)) < 0.02, `cascade ${cascade} is at ${texels} texels`);
      }
      const from = cascade === 0 ? 0.1 : inst.shadowCascadeSplits[cascade - 1], middle = (from + inst.shadowCascadeSplits[cascade]) / 2;
      const center = project(inst.shadowLightVP, cascade, eye.map((v, k) => v + ahead[k] * middle) as Vec);
      assert.ok(Math.abs(center[0]) < 0.0011 && Math.abs(center[1]) < 0.0011, `cascade ${cascade} is centered at ${center}`);
    });
  }
});
