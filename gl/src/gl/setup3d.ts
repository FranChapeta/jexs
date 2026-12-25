/**
 * 3D program initialization: main 3D shader, instanced shader, skybox.
 * Extracted from GlNode.ts for modularity.
 */

import type { CreateProgram, GlInstance } from "./types.js";
import {
  VERT_3D_SRC, FRAG_3D_SRC, VERT_3D_INST_SRC,
  SKYBOX_VERT_SRC, SKYBOX_FRAG_SRC,
  POST_QUAD_VERTS,
} from "./shaders.js";

export function init3dProgram(inst: GlInstance, createProgram: CreateProgram): void {
  const gl = inst.gl;
  inst.smoothCuts = gl.getParameter(gl.SAMPLES) > 0;
  const frag = (inst.smoothCuts ? "#define SMOOTH_CUTS\n" : "") + FRAG_3D_SRC;
  const prog = createProgram(gl, VERT_3D_SRC, frag);
  if (!prog) { console.error("[GL] Failed to compile 3D shaders"); return; }
  inst.prog3d = prog;
  inst.prog3dBuf = gl.createBuffer()!;
  inst.prog3dLocs = {
    aPosition:   gl.getAttribLocation(prog, "a_position"),
    aNormal:     gl.getAttribLocation(prog, "a_normal"),
    aColor:      gl.getAttribLocation(prog, "a_color"),
    aUv:         gl.getAttribLocation(prog, "a_uv"),
    aUseTex:     gl.getAttribLocation(prog, "a_useTexture"),
    uEmissive:   gl.getUniformLocation(prog, "u_emissive")!,
    uProjection: gl.getUniformLocation(prog, "u_projection")!,
    uView:       gl.getUniformLocation(prog, "u_view")!,
    uModel:      gl.getUniformLocation(prog, "u_model")!,
    uTexture:    gl.getUniformLocation(prog, "u_texture")!,
    uAlphaCutoff: gl.getUniformLocation(prog, "u_alphaCutoff")!,
    uSuns:       gl.getUniformLocation(prog, "u_suns")!,
    uSunDirs:    gl.getUniformLocation(prog, "u_sunDirs[0]")!,
    uSunColors:  gl.getUniformLocation(prog, "u_sunColors[0]")!,
    uEyePos:     gl.getUniformLocation(prog, "u_eyePos")!,
    uBackward:   gl.getUniformLocation(prog, "u_backward")!,
    uSurface:    gl.getUniformLocation(prog, "u_surface")!,
    uSurfaceMap: gl.getUniformLocation(prog, "u_surfaceMap")!,
    uAmbientColor: gl.getUniformLocation(prog, "u_ambientColor")!,
    uLights:     gl.getUniformLocation(prog, "u_lights")!,
    uLightCells: gl.getUniformLocation(prog, "u_lightCells")!,
    uCellSlices: gl.getUniformLocation(prog, "u_cellSlices")!,
    uLightShadows: gl.getUniformLocation(prog, "u_lightShadows")!,
    uTileViews:  gl.getUniformLocation(prog, "u_tileViews[0]")!,
    uTiles:      gl.getUniformLocation(prog, "u_tiles[0]")!,
    uViewRect:   gl.getUniformLocation(prog, "u_viewRect")!,
    uFogColor: gl.getUniformLocation(prog, "u_fogColor")!,
    uFogNear:  gl.getUniformLocation(prog, "u_fogNear")!,
    uFogFar:   gl.getUniformLocation(prog, "u_fogFar")!,
    uShadowMap:       gl.getUniformLocation(prog, "u_shadowMap")!,
    uLightViewProj:   gl.getUniformLocation(prog, "u_lightViewProj[0]")!,
    uCascadeSplits:   gl.getUniformLocation(prog, "u_cascadeSplits")!,
    uShadowEnabled:   gl.getUniformLocation(prog, "u_shadowEnabled")!,
    uShadowBias:      gl.getUniformLocation(prog, "u_shadowBias")!,
    uShadowTexelSize: gl.getUniformLocation(prog, "u_shadowTexelSize")!,
    uShadowSoftness:  gl.getUniformLocation(prog, "u_shadowSoftness")!,
    uNormalMap:        gl.getUniformLocation(prog, "u_normalMap")!,
    uGlowMap:          gl.getUniformLocation(prog, "u_glowMap")!,
    uNormalMapEnabled: gl.getUniformLocation(prog, "u_normalMapEnabled")!,
    uNormalScale:      gl.getUniformLocation(prog, "u_normalScale")!,
    uSsaoMap:          gl.getUniformLocation(prog, "u_ssaoMap")!,
    uSsaoEnabled:      gl.getUniformLocation(prog, "u_ssaoEnabled")!,
  };

  // ── Instanced rendering setup ──────────────────────────────────────────
  const ip = createProgram(gl, VERT_3D_INST_SRC, frag);
  if (ip) {
    inst.progInst = ip;
    inst.progInstLocs = {
      aPosition: gl.getAttribLocation(ip, "a_position"),
      aNormal:   gl.getAttribLocation(ip, "a_normal"),
      aUv:       gl.getAttribLocation(ip, "a_uv"),
      aModel0:   gl.getAttribLocation(ip, "a_model0"),
      aModel1:   gl.getAttribLocation(ip, "a_model1"),
      aModel2:   gl.getAttribLocation(ip, "a_model2"),
      aModel3:   gl.getAttribLocation(ip, "a_model3"),
      aColor:    gl.getAttribLocation(ip, "a_color"),
      aUvRect:   gl.getAttribLocation(ip, "a_uvRect"),
      aExtra:    gl.getAttribLocation(ip, "a_extra"),
      uProjection: gl.getUniformLocation(ip, "u_projection")!,
      uView:       gl.getUniformLocation(ip, "u_view")!,
      uTexture:    gl.getUniformLocation(ip, "u_texture")!,
      uAlphaCutoff: gl.getUniformLocation(ip, "u_alphaCutoff")!,
      uSuns:       gl.getUniformLocation(ip, "u_suns")!,
      uSunDirs:    gl.getUniformLocation(ip, "u_sunDirs[0]")!,
      uSunColors:  gl.getUniformLocation(ip, "u_sunColors[0]")!,
      uEyePos:     gl.getUniformLocation(ip, "u_eyePos")!,
      uBackward:   gl.getUniformLocation(ip, "u_backward")!,
      uSurface:    gl.getUniformLocation(ip, "u_surface")!,
      uSurfaceMap: gl.getUniformLocation(ip, "u_surfaceMap")!,
      uSurfaceMapEnabled: gl.getUniformLocation(ip, "u_surfaceMapEnabled")!,
      uAmbientColor: gl.getUniformLocation(ip, "u_ambientColor")!,
      uLights:     gl.getUniformLocation(ip, "u_lights")!,
      uLightCells: gl.getUniformLocation(ip, "u_lightCells")!,
      uCellSlices: gl.getUniformLocation(ip, "u_cellSlices")!,
      uLightShadows: gl.getUniformLocation(ip, "u_lightShadows")!,
      uTileViews:  gl.getUniformLocation(ip, "u_tileViews[0]")!,
      uTiles:      gl.getUniformLocation(ip, "u_tiles[0]")!,
      uViewRect:   gl.getUniformLocation(ip, "u_viewRect")!,
      uFogColor: gl.getUniformLocation(ip, "u_fogColor")!,
      uFogNear:  gl.getUniformLocation(ip, "u_fogNear")!,
      uFogFar:   gl.getUniformLocation(ip, "u_fogFar")!,
      uShadowMap:       gl.getUniformLocation(ip, "u_shadowMap")!,
      uLightViewProj:   gl.getUniformLocation(ip, "u_lightViewProj[0]")!,
      uCascadeSplits:   gl.getUniformLocation(ip, "u_cascadeSplits")!,
      uShadowEnabled:   gl.getUniformLocation(ip, "u_shadowEnabled")!,
      uShadowBias:      gl.getUniformLocation(ip, "u_shadowBias")!,
      uShadowTexelSize: gl.getUniformLocation(ip, "u_shadowTexelSize")!,
      uShadowSoftness:  gl.getUniformLocation(ip, "u_shadowSoftness")!,
      uNormalMap:        gl.getUniformLocation(ip, "u_normalMap")!,
      uGlow:             gl.getUniformLocation(ip, "u_glow")!,
      uGlowMap:          gl.getUniformLocation(ip, "u_glowMap")!,
      uGlowMapEnabled:   gl.getUniformLocation(ip, "u_glowMapEnabled")!,
      uNormalMapEnabled: gl.getUniformLocation(ip, "u_normalMapEnabled")!,
      uNormalScale:      gl.getUniformLocation(ip, "u_normalScale")!,
      uSsaoMap:          gl.getUniformLocation(ip, "u_ssaoMap")!,
      uSsaoEnabled:      gl.getUniformLocation(ip, "u_ssaoEnabled")!,
    };
    inst.instanceBuf = gl.createBuffer()!;
  }

  // ── Skybox gradient program ───────────────────────────────────────────
  const skyProg = createProgram(gl, SKYBOX_VERT_SRC, SKYBOX_FRAG_SRC);
  if (skyProg) {
    inst.skyboxProg = skyProg;
    inst.skyboxLocs = {
      aPosition:  gl.getAttribLocation(skyProg, "a_position"),
      uSkyTop:    gl.getUniformLocation(skyProg, "u_skyTop")!,
      uSkyBottom: gl.getUniformLocation(skyProg, "u_skyBottom")!,
      uSunPos:    gl.getUniformLocation(skyProg, "u_sunPos")!,
      uAspect:    gl.getUniformLocation(skyProg, "u_aspect")!,
    };
    const sbuf = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, sbuf);
    gl.bufferData(gl.ARRAY_BUFFER, POST_QUAD_VERTS, gl.STATIC_DRAW);
    inst.skyboxBuf = sbuf;
  }
}
