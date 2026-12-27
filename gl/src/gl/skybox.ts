/**
 * Equirectangular env skybox — draws a registered texture (LDR panorama or float
 * HDR) as a backdrop sampled by the camera's view direction. Complements the
 * procedural `skyTop`/`skyBottom` gradient sky (shaders.ts): when `inst.envSky`
 * is set, this textured backdrop is drawn instead. `drawSky` draws whichever there is.
 *
 * A fullscreen triangle is drawn at the far plane; each fragment reconstructs its
 * world-space view direction from the inverse view-projection, converts it to
 * equirectangular UV (atan2 longitude / asin latitude), and samples the env map.
 */

import type { CreateProgram, GlInstance } from "./types.js";
import { _projM, _viewM, mat4Invert, mat4Multiply } from "./math.js";
import { TO_SCREEN } from "./shaders.js";

export interface EquirectSkyProgram {
  program: WebGLProgram;
  aPos: number;
  uInvViewProj: WebGLUniformLocation | null;
  uEnv: WebGLUniformLocation | null;
  uIntensity: WebGLUniformLocation | null;
  uRotation: WebGLUniformLocation | null;
  uLinear: WebGLUniformLocation | null;
  buffer: WebGLBuffer;
  sampler: WebGLSampler;
}

const VERT = `
attribute vec2 a_pos;
varying vec2 v_ndc;
void main() {
  v_ndc = a_pos;
  gl_Position = vec4(a_pos, 1.0, 1.0); // z=1 → far plane (behind everything)
}`;

const FRAG = `
precision highp float;
uniform mat4 u_invViewProj;
uniform sampler2D u_env;
uniform float u_intensity;
uniform float u_rotation;
uniform bool u_linear;
varying vec2 v_ndc;
const float PI = 3.14159265359;
${TO_SCREEN}
void main() {
  // Reconstruct world-space view ray from this NDC point.
  vec4 near = u_invViewProj * vec4(v_ndc, -1.0, 1.0);
  vec4 far  = u_invViewProj * vec4(v_ndc,  1.0, 1.0);
  vec3 dir = normalize(far.xyz / far.w - near.xyz / near.w);
  // Direction → equirectangular UV (with yaw rotation).
  float lon = atan(dir.z, dir.x) + u_rotation;
  float lat = asin(clamp(dir.y, -1.0, 1.0));
  vec2 uv = vec2(lon / (2.0 * PI) + 0.5, 0.5 - lat / PI);
  vec3 c = texture2D(u_env, uv).rgb * u_intensity;
  gl_FragColor = vec4(u_linear ? toScreen(c) : c, 1.0);
}`;

/** Build the equirect skybox program (lazily, once per instance). */
export function initEquirectSky(
  gl: WebGL2RenderingContext, createProgram: CreateProgram,
): EquirectSkyProgram | null {
  const program = createProgram(gl, VERT, FRAG);
  if (!program) return null;
  // Fullscreen triangle.
  const buffer = gl.createBuffer()!;
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  // Read at its full size: where its ends meet, it would look as if it were shrunk to nothing
  const sampler = gl.createSampler()!;
  gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.samplerParameteri(sampler, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.samplerParameteri(sampler, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  return {
    program,
    sampler,
    aPos: gl.getAttribLocation(program, "a_pos"),
    uInvViewProj: gl.getUniformLocation(program, "u_invViewProj"),
    uEnv: gl.getUniformLocation(program, "u_env"),
    uIntensity: gl.getUniformLocation(program, "u_intensity"),
    uRotation: gl.getUniformLocation(program, "u_rotation"),
    uLinear: gl.getUniformLocation(program, "u_linear"),
    buffer,
  };
}

/** Draw the equirect skybox. `invViewProj` is inverse(projection*view); `linear` says its colors are in linear light, as an HDR one's are. */
export function drawEquirectSky(
  gl: WebGL2RenderingContext, sky: EquirectSkyProgram, env: WebGLTexture,
  invViewProj: Float32Array, intensity: number, rotation: number, linear: boolean,
): void {
  gl.useProgram(sky.program);
  gl.bindBuffer(gl.ARRAY_BUFFER, sky.buffer);
  gl.enableVertexAttribArray(sky.aPos);
  gl.vertexAttribPointer(sky.aPos, 2, gl.FLOAT, false, 0, 0);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, env);
  gl.bindSampler(0, sky.sampler);
  gl.uniform1i(sky.uEnv, 0);
  gl.uniformMatrix4fv(sky.uInvViewProj, false, invViewProj);
  gl.uniform1f(sky.uIntensity, intensity);
  gl.uniform1f(sky.uRotation, rotation);
  gl.uniform1i(sky.uLinear, linear ? 1 : 0);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  gl.bindSampler(0, null);
}

/** The panorama of a scene, once it is loaded. */
const findPanorama = ({ envSky, textures }: GlInstance) => envSky ? textures.get(envSky.texture) : undefined;

/** Whether there is anything behind the scene for `drawSky` to draw. */
export function hasSky(inst: GlInstance): boolean {
  return !!findPanorama(inst) || !!(inst.skyTop && inst.skyBottom && inst.skyboxProg);
}

/**
 * Draw what is behind the scene, if it has anything: its panorama, or else its gradient. It is as far as can be, so what
 * is drawn already hides it. Gives how many draws it took.
 */
export function drawSky(inst: GlInstance, createProgram: CreateProgram): number {
  const { gl } = inst;
  // Where nothing is drawn, the depth is that of the sky
  gl.depthFunc(gl.LEQUAL);
  gl.depthMask(false);
  const draws = drawBackdrop(inst, createProgram);
  gl.depthMask(true);
  gl.depthFunc(gl.LESS);
  return draws;
}

function drawBackdrop(inst: GlInstance, createProgram: CreateProgram): number {
  const { gl, envSky } = inst, picture = findPanorama(inst);
  if (!envSky || !picture) return drawGradientSky(inst);
  inst.envSkyProg ??= initEquirectSky(gl, createProgram);
  const invViewProj = mat4Invert(mat4Multiply(_projM, _viewM));
  if (!inst.envSkyProg || !invViewProj) return 0;
  drawEquirectSky(gl, inst.envSkyProg, picture.tex, invViewProj, envSky.intensity, envSky.rotation, !!picture.float);
  return 1;
}

function drawGradientSky(inst: GlInstance): number {
  const { gl, camera: cam, skyTop, skyBottom, skyboxProg, skyboxLocs: at, skyboxBuf } = inst;
  if (!skyTop || !skyBottom || !skyboxProg || !at || !skyboxBuf) return 0;
  // Where the sun is on the screen: a point far toward the first directional light
  const sun = inst.lights.sunDirs, v = _viewM, p = _projM;
  const x = cam.x + cam.shakeX - sun[0] * 1000, y = cam.y + cam.shakeY - sun[1] * 1000, z = cam.z - sun[2] * 1000;
  const vx = v[0] * x + v[4] * y + v[8] * z + v[12];
  const vy = v[1] * x + v[5] * y + v[9] * z + v[13];
  const vz = v[2] * x + v[6] * y + v[10] * z + v[14];
  const vw = v[3] * x + v[7] * y + v[11] * z + v[15];
  const w = p[3] * vx + p[7] * vy + p[11] * vz + p[15] * vw;
  // Far off the screen when it is behind the camera, or there is none
  const ahead = inst.lights.suns > 0 && vz < 0;
  const sunX = ahead ? (p[0] * vx + p[4] * vy + p[8] * vz + p[12] * vw) / w : 100;
  const sunY = ahead ? (p[1] * vx + p[5] * vy + p[9] * vz + p[13] * vw) / w : 100;

  gl.useProgram(skyboxProg);
  gl.uniform3fv(at.uSkyTop, skyTop);
  gl.uniform3fv(at.uSkyBottom, skyBottom);
  gl.uniform2f(at.uSunPos, sunX, sunY);
  gl.uniform1f(at.uAspect, inst.vpWidth / inst.vpHeight);
  gl.bindBuffer(gl.ARRAY_BUFFER, skyboxBuf);
  gl.enableVertexAttribArray(at.aPosition);
  gl.vertexAttribPointer(at.aPosition, 2, gl.FLOAT, false, 0, 0);
  gl.drawArrays(gl.TRIANGLES, 0, 6);
  gl.disableVertexAttribArray(at.aPosition);
  return 1;
}
