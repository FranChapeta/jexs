/**
 * Point/spot light collection and uniform upload.
 * Extracted from GlNode.ts for modularity.
 */

import {
  STRIDE, F_CR, F_FLAGS, FLAG_VISIBLE,
} from "@jexs/physics";
import type { EntityStore } from "@jexs/physics";
import type { GlInstance } from "./types.js";
import { mat4ModelQuat, toLinear, _plPos, _plCol, _plRad, _plCone, _plDir } from "./math.js";

export interface PointLightLocs {
  uNumPL: WebGLUniformLocation;
  uPlPos: WebGLUniformLocation;
  uPlColor: WebGLUniformLocation;
  uPlRadius: WebGLUniformLocation;
  uPlCone: WebGLUniformLocation;
  uPlDir: WebGLUniformLocation;
}

/**
 * Rebuild light slot cache if dirty, then collect point light data
 * from the entity store into inst.pointLights.
 */
export function collectPointLights(inst: GlInstance, store: EntityStore): void {
  const d = store.data;

  // Rebuild light slot cache when dirty (entity added/removed)
  if (inst.lightsDirty) {
    inst.lightSlots.length = 0;
    for (let si = 0; si < store.count; si++) {
      const meta = store.meta[si];
      if (meta && meta.type === "light") inst.lightSlots.push(si);
    }
    inst.lightsDirty = false;
  }

  // Read light data from cached slots
  inst.pointLightCount = 0;
  const pl = inst.pointLights, m = new Float32Array(16);
  for (let li = 0; li < inst.lightSlots.length && inst.pointLightCount < 8; li++) {
    const si = inst.lightSlots[li];
    const lb = si * STRIDE;
    if (!(d[lb + F_FLAGS] & FLAG_VISIBLE)) continue;
    const meta = store.meta[si]!;
    const oi = inst.pointLightCount * 12;
    // At its center, where its parent puts it, and pointing the way it is turned
    const [x, y, z, w, h, depth, qx, qy, qz, qw] = store.getWorldTransform(si, true);
    mat4ModelQuat(m, 0, 0, 0, 0, 1, 1, 1, qx, qy, qz, qw);
    const dx = meta.dirX ?? 0, dy = meta.dirY ?? 0, dz = meta.dirZ ?? -1;
    pl[oi]     = x + w / 2;
    pl[oi + 1] = y + h / 2;
    pl[oi + 2] = z + depth / 2;
    for (let c = 0; c < 3; c++) pl[oi + 3 + c] = toLinear(d[lb + F_CR + c]);
    pl[oi + 6] = meta.radius ?? 30;
    pl[oi + 7] = (meta.coneAngle ?? 0) * Math.PI / 180;
    pl[oi + 8] = m[0] * dx + m[4] * dy + m[8] * dz;
    pl[oi + 9] = m[1] * dx + m[5] * dy + m[9] * dz;
    pl[oi + 10] = m[2] * dx + m[6] * dy + m[10] * dz;
    pl[oi + 11] = 0;
    inst.pointLightCount++;
  }
}

/**
 * Upload point light uniforms to a shader program using preallocated buffers.
 */
export interface SceneUniformLocs {
  uLightDir: WebGLUniformLocation;
  uEyePos: WebGLUniformLocation;
  uSurface: WebGLUniformLocation; uSurfaceMap: WebGLUniformLocation;
  uLightColor: WebGLUniformLocation; uAmbientColor: WebGLUniformLocation;
  uTexture: WebGLUniformLocation;
  uFogColor: WebGLUniformLocation; uFogNear: WebGLUniformLocation; uFogFar: WebGLUniformLocation;
  uShadowMap: WebGLUniformLocation; uLightViewProj: WebGLUniformLocation;
  uCascadeSplits: WebGLUniformLocation;
  uShadowEnabled: WebGLUniformLocation; uShadowBias: WebGLUniformLocation;
  uShadowTexelSize: WebGLUniformLocation; uShadowSoftness: WebGLUniformLocation;
  uNormalMap: WebGLUniformLocation; uNormalMapEnabled: WebGLUniformLocation;
  uNormalScale: WebGLUniformLocation;
  uGlowMap: WebGLUniformLocation;
  uSsaoMap: WebGLUniformLocation; uSsaoEnabled: WebGLUniformLocation;
  uSsaoRect: WebGLUniformLocation;
}

/** How much of the light that meets it head-on a surface that isn't metal reflects, whatever it is made of. */
const REFLECTANCE = 0.04;

/** `u_surface` for what a mesh's material says of its surface, and for the scene's `shininess` where it says nothing. */
export function surfaceUniform({ shininess }: GlInstance, roughness?: number, metalness = 0): [number, number, number] {
  return roughness !== undefined
    ? [roughness, metalness, REFLECTANCE]
    : [(2 / (shininess + 2)) ** 0.25, metalness, shininess > 0 ? REFLECTANCE : 0];
}

/** Upload shared scene uniforms (lighting, fog, shadow, texture unit) to a 3D program. */
export function setSceneUniforms(
  gl: WebGL2RenderingContext, inst: GlInstance, locs: SceneUniformLocs,
  eyeX: number, eyeY: number, eyeZ: number,
): void {
  gl.uniform3fv(locs.uLightDir, inst.lightDir);
  gl.uniform3f(locs.uEyePos, eyeX, eyeY, eyeZ);
  gl.uniform3fv(locs.uSurface, surfaceUniform(inst));
  gl.uniform1i(locs.uSurfaceMap, 5);
  const setLight = (at: WebGLUniformLocation, [r, g, b]: [number, number, number], strength = 1) =>
    gl.uniform3f(at, toLinear(r * strength), toLinear(g * strength), toLinear(b * strength));
  setLight(locs.uLightColor, inst.lightColor);
  setLight(locs.uAmbientColor, inst.ambientColor, inst.ambient);
  gl.uniform1i(locs.uTexture, 0);
  setLight(locs.uFogColor, inst.fogColor);
  gl.uniform1f(locs.uFogNear, inst.fogNear);
  gl.uniform1f(locs.uFogFar, inst.fogFar);
  // Shadow uniforms (cascaded)
  if (inst.shadow && inst.shadowTex) {
    gl.uniform1f(locs.uShadowEnabled, 1.0);
    gl.uniform1f(locs.uShadowBias, inst.shadow.bias);
    gl.uniform1f(locs.uShadowTexelSize, 1.0 / inst.shadow.resolution);
    gl.uniform1f(locs.uShadowSoftness, inst.shadow.softness);
    gl.uniform3fv(locs.uCascadeSplits, inst.shadowCascadeSplits);
    gl.uniformMatrix4fv(locs.uLightViewProj, false, inst.shadowLightVP);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, inst.shadowTex);
    gl.uniform1i(locs.uShadowMap, 1);
    gl.activeTexture(gl.TEXTURE0);
  } else {
    gl.uniform1f(locs.uShadowEnabled, 0.0);
  }
  // Normal map defaults
  gl.uniform1f(locs.uNormalMapEnabled, 0.0);
  gl.uniform1f(locs.uNormalScale, 1.0);
  gl.uniform1i(locs.uNormalMap, 2);
  gl.uniform1i(locs.uGlowMap, 4);
  // SSAO
  if (inst.ssao && inst.ssaoBlurTex) {
    gl.uniform1f(locs.uSsaoEnabled, 1.0);
    gl.uniform4f(locs.uSsaoRect,
      inst.vpOffsetX, inst.canvas.height - inst.vpOffsetY - inst.vpHeight, 1.0 / inst.vpWidth, 1.0 / inst.vpHeight);
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, inst.ssaoBlurTex);
    gl.uniform1i(locs.uSsaoMap, 3);
    gl.activeTexture(gl.TEXTURE0);
  } else {
    gl.uniform1f(locs.uSsaoEnabled, 0.0);
  }
}

export function uploadPointLights(gl: WebGL2RenderingContext, inst: GlInstance, locs: PointLightLocs): void {
  const n = inst.pointLightCount;
  const pl = inst.pointLights;
  gl.uniform1i(locs.uNumPL, n);
  if (n > 0) {
    for (let i = 0; i < n; i++) {
      const o = i * 12;
      _plPos[i*3] = pl[o]; _plPos[i*3+1] = pl[o+1]; _plPos[i*3+2] = pl[o+2];
      _plCol[i*3] = pl[o+3]; _plCol[i*3+1] = pl[o+4]; _plCol[i*3+2] = pl[o+5];
      _plRad[i] = pl[o+6]; _plCone[i] = pl[o+7];
      _plDir[i*3] = pl[o+8]; _plDir[i*3+1] = pl[o+9]; _plDir[i*3+2] = pl[o+10];
    }
    gl.uniform3fv(locs.uPlPos, _plPos.subarray(0, n * 3));
    gl.uniform3fv(locs.uPlColor, _plCol.subarray(0, n * 3));
    gl.uniform1fv(locs.uPlRadius, _plRad.subarray(0, n));
    gl.uniform1fv(locs.uPlCone, _plCone.subarray(0, n));
    gl.uniform3fv(locs.uPlDir, _plDir.subarray(0, n * 3));
  }
}
