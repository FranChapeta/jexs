/** Compiling shaders into programs. */

import { BONE_ATTRIBS, COPY_ATTRIBS, MODEL_ATTRIBS, PART_ATTRIBS, STILL, VERTEX_ATTRIBS, upgradeFrag, upgradeVert } from "./shaders.js";

/** A program on its way. */
export interface ProgramBuild {
  program: WebGLProgram;
  shaders: WebGLShader[];
}

/** Make a program, with what every vertex and copy carries at the same places as in all others. Gives null, and says why, if it can't be. */
export function createProgram(gl: WebGL2RenderingContext, vertSrc: string, fragSrc: string): WebGLProgram | null {
  return finishProgram(gl, startProgram(gl, vertSrc, fragSrc));
}

/** Have a program made while this thread goes on. Those started before the first is finished are made at the same time. */
export function startProgram(gl: WebGL2RenderingContext, vertSrc: string, fragSrc: string): ProgramBuild {
  const program = gl.createProgram()!;
  const shaders = [
    startShader(gl, gl.VERTEX_SHADER, vertSrc.includes("#version") ? vertSrc : upgradeVert(vertSrc)),
    startShader(gl, gl.FRAGMENT_SHADER, fragSrc.includes("#version") ? fragSrc : upgradeFrag(fragSrc)),
  ];
  for (const shader of shaders) gl.attachShader(program, shader);
  VERTEX_ATTRIBS.forEach((name, location) => {
    for (const read of [name, STILL + name]) gl.bindAttribLocation(program, location, read);
  });
  for (const [name, location] of Object.entries({ ...COPY_ATTRIBS, ...PART_ATTRIBS, ...BONE_ATTRIBS })) gl.bindAttribLocation(program, location, name);
  // A copy's matrix is in the same place whether a program reads it whole or by its columns
  MODEL_ATTRIBS.forEach((name, column) => gl.bindAttribLocation(program, COPY_ATTRIBS.u_model + column, name));
  gl.linkProgram(program);
  return { program, shaders };
}

/** Give a program that was started, once it is made, or null, saying why, if it can't be. */
export function finishProgram(gl: WebGL2RenderingContext, { program, shaders }: ProgramBuild): WebGLProgram | null {
  const linked = gl.getProgramParameter(program, gl.LINK_STATUS);
  if (!linked) {
    const failed = shaders.filter(shader => !gl.getShaderParameter(shader, gl.COMPILE_STATUS));
    for (const shader of failed) console.error("[GL] Shader compile error:", gl.getShaderInfoLog(shader));
    if (failed.length === 0) console.error("[GL] Program link error:", gl.getProgramInfoLog(program));
    gl.deleteProgram(program);
  }
  for (const shader of shaders) gl.deleteShader(shader);
  return linked ? program : null;
}

function startShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const shader = gl.createShader(type)!;
  gl.shaderSource(shader, src);
  gl.compileShader(shader);
  return shader;
}

/** Set how what is drawn next goes over what is there, as normal when no mode is given. */
export function setBlendMode(gl: WebGL2RenderingContext, mode: string | undefined): void {
  switch (mode) {
    case "additive": gl.blendFunc(gl.SRC_ALPHA, gl.ONE); break;
    case "multiply": gl.blendFunc(gl.DST_COLOR, gl.ONE_MINUS_SRC_ALPHA); break;
    case "screen": gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_COLOR); break;
    default: gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA); break;
  }
}
