/** Compiling shaders into programs. */

import { COPY_ATTRIBS, MODEL_ATTRIBS, VERTEX_ATTRIBS, upgradeFrag, upgradeVert } from "./shaders.js";

/** Make a program, with what every vertex and copy carries at the same places as in all others. Gives null, and says why, if it can't be. */
export function createProgram(gl: WebGL2RenderingContext, vertSrc: string, fragSrc: string): WebGLProgram | null {
  const vert = compileShader(gl, gl.VERTEX_SHADER, vertSrc.includes("#version") ? vertSrc : upgradeVert(vertSrc));
  const frag = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc.includes("#version") ? fragSrc : upgradeFrag(fragSrc));
  if (!vert || !frag) return null;

  const prog = gl.createProgram()!;
  gl.attachShader(prog, vert);
  gl.attachShader(prog, frag);
  VERTEX_ATTRIBS.forEach((name, location) => gl.bindAttribLocation(prog, location, name));
  for (const [name, location] of Object.entries(COPY_ATTRIBS)) gl.bindAttribLocation(prog, location, name);
  // A copy's matrix is in the same place whether a program reads it whole or by its columns
  MODEL_ATTRIBS.forEach((name, column) => gl.bindAttribLocation(prog, COPY_ATTRIBS.u_model + column, name));
  gl.linkProgram(prog);

  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    console.error("[GL] Program link error:", gl.getProgramInfoLog(prog));
    return null;
  }

  gl.deleteShader(vert);
  gl.deleteShader(frag);
  return prog;
}

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader | null {
  const shader = gl.createShader(type)!;
  gl.shaderSource(shader, src);
  gl.compileShader(shader);

  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    console.error("[GL] Shader compile error:", gl.getShaderInfoLog(shader));
    gl.deleteShader(shader);
    return null;
  }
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
