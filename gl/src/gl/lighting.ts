/** The uniforms that say how a scene is lit, for every 3D program alike. */

import type { GlInstance } from "./types.js";
import { toLinear, _viewM } from "./math.js";

export interface SceneUniformLocs {
  uSuns: WebGLUniformLocation; uSunDirs: WebGLUniformLocation; uSunColors: WebGLUniformLocation;
  uEyePos: WebGLUniformLocation; uBackward: WebGLUniformLocation;
  uSurface: WebGLUniformLocation; uSurfaceMap: WebGLUniformLocation;
  uAmbientColor: WebGLUniformLocation;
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
  uViewRect: WebGLUniformLocation;
  uLights: WebGLUniformLocation; uLightCells: WebGLUniformLocation; uCellSlices: WebGLUniformLocation;
  uLightShadows: WebGLUniformLocation; uTileViews: WebGLUniformLocation; uTiles: WebGLUniformLocation;
}

/** How much of the light that meets it head-on a surface that isn't metal reflects, whatever it is made of. */
const REFLECTANCE = 0.04;

/** `u_surface` for what a mesh's material says of its surface, and for the scene's `shininess` where it says nothing. */
export function surfaceUniform({ shininess }: GlInstance, roughness?: number, metalness = 0): [number, number, number] {
  return roughness !== undefined
    ? [roughness, metalness, REFLECTANCE]
    : [(2 / (shininess + 2)) ** 0.25, metalness, shininess > 0 ? REFLECTANCE : 0];
}

/** Upload shared scene uniforms (lighting, fog, shadow, texture unit) to a 3D program, once `_viewM` is the camera's. */
export function setSceneUniforms(
  gl: WebGL2RenderingContext, inst: GlInstance, locs: SceneUniformLocs,
  eyeX: number, eyeY: number, eyeZ: number,
): void {
  gl.uniform1i(locs.uSuns, inst.lights.suns);
  gl.uniform3fv(locs.uSunDirs, inst.lights.sunDirs);
  gl.uniform3fv(locs.uSunColors, inst.lights.sunColors);
  gl.uniform3f(locs.uEyePos, eyeX, eyeY, eyeZ);
  gl.uniform3fv(locs.uBackward, inst.camera.ortho ? [_viewM[2], _viewM[6], _viewM[10]] : [0, 0, 0]);
  gl.uniform3fv(locs.uSurface, surfaceUniform(inst));
  gl.uniform1i(locs.uSurfaceMap, 5);
  const setLight = (at: WebGLUniformLocation, [r, g, b]: [number, number, number], strength = 1) =>
    gl.uniform3f(at, toLinear(r * strength), toLinear(g * strength), toLinear(b * strength));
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
    // Nothing is read from it, but a program only draws with a picture of depth there: that of the other lights
    gl.uniform1i(locs.uShadowMap, 6);
  }
  // Normal map defaults
  gl.uniform1f(locs.uNormalMapEnabled, 0.0);
  gl.uniform1f(locs.uNormalScale, 1.0);
  gl.uniform1i(locs.uNormalMap, 2);
  gl.uniform1i(locs.uGlowMap, 4);
  // SSAO
  if (inst.ssao && inst.ssaoBlurTex && inst.target.effects) {
    gl.uniform1f(locs.uSsaoEnabled, 1.0);
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, inst.ssaoBlurTex);
    gl.uniform1i(locs.uSsaoMap, 3);
    gl.activeTexture(gl.TEXTURE0);
  } else {
    gl.uniform1f(locs.uSsaoEnabled, 0.0);
  }
  // Which point and spot lights reach a pixel
  gl.uniform4f(locs.uViewRect,
    inst.vpOffsetX, inst.target.height - inst.vpOffsetY - inst.vpHeight, 1.0 / inst.vpWidth, 1.0 / inst.vpHeight);
  gl.uniform3fv(locs.uCellSlices, inst.lights.slices);
  gl.uniform1i(locs.uLights, 8);
  gl.uniform1i(locs.uLightCells, 9);
  gl.uniform1i(locs.uLightShadows, 6);
  const { used, across, views, tiles } = inst.lights.shadows;
  if (used.length > 0) {
    gl.uniformMatrix4fv(locs.uTileViews, false, views, 0, across * across * 16);
    gl.uniform4fv(locs.uTiles, tiles, 0, across * across * 4);
  }
}
