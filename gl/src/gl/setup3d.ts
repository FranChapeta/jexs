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
  const prog = createProgram(gl, VERT_3D_SRC, FRAG_3D_SRC);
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
    uLightDir:   gl.getUniformLocation(prog, "u_lightDir")!,
    uEyePos:     gl.getUniformLocation(prog, "u_eyePos")!,
    uSurface:    gl.getUniformLocation(prog, "u_surface")!,
    uSurfaceMap: gl.getUniformLocation(prog, "u_surfaceMap")!,
    uLightColor:   gl.getUniformLocation(prog, "u_lightColor")!,
    uAmbientColor: gl.getUniformLocation(prog, "u_ambientColor")!,
    uNumPL:    gl.getUniformLocation(prog, "u_numPL")!,
    uPlPos:    gl.getUniformLocation(prog, "u_plPos")!,
    uPlColor:  gl.getUniformLocation(prog, "u_plColor")!,
    uPlRadius: gl.getUniformLocation(prog, "u_plRadius")!,
    uPlCone:   gl.getUniformLocation(prog, "u_plCone")!,
    uPlDir:    gl.getUniformLocation(prog, "u_plDir")!,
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
    uSsaoRect:         gl.getUniformLocation(prog, "u_ssaoRect")!,
  };

  // ── Instanced rendering setup ──────────────────────────────────────────
  const ip = createProgram(gl, VERT_3D_INST_SRC, FRAG_3D_SRC);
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
      uLightDir:   gl.getUniformLocation(ip, "u_lightDir")!,
      uEyePos:     gl.getUniformLocation(ip, "u_eyePos")!,
      uSurface:    gl.getUniformLocation(ip, "u_surface")!,
      uSurfaceMap: gl.getUniformLocation(ip, "u_surfaceMap")!,
      uSurfaceMapEnabled: gl.getUniformLocation(ip, "u_surfaceMapEnabled")!,
      uLightColor:   gl.getUniformLocation(ip, "u_lightColor")!,
      uAmbientColor: gl.getUniformLocation(ip, "u_ambientColor")!,
      uNumPL:    gl.getUniformLocation(ip, "u_numPL")!,
      uPlPos:    gl.getUniformLocation(ip, "u_plPos")!,
      uPlColor:  gl.getUniformLocation(ip, "u_plColor")!,
      uPlRadius: gl.getUniformLocation(ip, "u_plRadius")!,
      uPlCone:   gl.getUniformLocation(ip, "u_plCone")!,
      uPlDir:    gl.getUniformLocation(ip, "u_plDir")!,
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
      uSsaoRect:         gl.getUniformLocation(ip, "u_ssaoRect")!,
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
