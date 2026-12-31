/** Drawing to textures of its own in the middle of anything else. */

/**
 * Get ready to draw something else than what is being drawn. Gives what puts all of that back as it was.
 * That goes by what the browser knows without asking the card, which would be waited for: where colors are written
 * and how they are blended is as it always is between passes, and so is that the first unit is the active one:
 * Firefox has to ask the card for that, and the page waits for all it was sent until then.
 * The second unit is left empty: a shadow map there, which the copier can't read, would have the card refuse to draw.
 */
export function stepAside(gl: WebGL2RenderingContext): () => void {
  const program = gl.getParameter(gl.CURRENT_PROGRAM), vao = gl.getParameter(gl.VERTEX_ARRAY_BINDING), fbo = gl.getParameter(gl.FRAMEBUFFER_BINDING);
  const viewport = gl.getParameter(gl.VIEWPORT);
  const on = [gl.BLEND, gl.DEPTH_TEST, gl.SCISSOR_TEST, gl.CULL_FACE, gl.STENCIL_TEST].filter(cap => gl.isEnabled(cap));
  gl.activeTexture(gl.TEXTURE1);
  const bound1 = gl.getParameter(gl.TEXTURE_BINDING_2D);
  gl.bindTexture(gl.TEXTURE_2D, null);
  gl.activeTexture(gl.TEXTURE0);
  const bound0 = gl.getParameter(gl.TEXTURE_BINDING_2D);
  for (const cap of on) gl.disable(cap);

  return () => {
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, bound1);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, bound0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.bindVertexArray(vao);
    gl.useProgram(program);
    gl.viewport(viewport[0], viewport[1], viewport[2], viewport[3]);
    gl.disable(gl.BLEND);
    for (const cap of on) gl.enable(cap);
  };
}
