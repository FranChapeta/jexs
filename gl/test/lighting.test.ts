import { test } from "node:test";
import assert from "node:assert/strict";
import { EntityStore } from "@jexs/physics";
import { collectPointLights } from "../src/gl/lighting.js";
import type { GlInstance } from "../src/gl/types.js";

test("a light's cone is given in degrees, and one without a cone shines every way", () => {
  const store = new EntityStore();
  store.add("lamp", "light", "", [], undefined, { translation: [0, 0, 0], scale: [1, 1, 1] }, true);
  store.add("bulb", "light", "", [], undefined, { translation: [0, 0, 0], scale: [1, 1, 1] }, true);
  store.meta[0]!.coneAngle = 30;
  const inst = { lightsDirty: true, lightSlots: [], pointLights: new Float32Array(96), pointLightCount: 0 } as unknown as GlInstance;
  collectPointLights(inst, store);
  assert.equal(inst.pointLightCount, 2);
  assert.ok(Math.abs(Math.cos(inst.pointLights[7]) - Math.sqrt(3) / 2) < 1e-6);
  assert.equal(inst.pointLights[12 + 7], 0);
});
