/**
 * Lines around entities in 3D, as wide in pixels wherever the entity is.
 *
 * What has the same line is marked in a mask, both all of it and what is seen of it. Two passes then find
 * the nearest marked pixel to each other one, along its row and down its column, and draw the line by how far that is.
 */

import type { EntityStore, OutlineLook } from "@jexs/physics";
import type { CreateProgram, GlInstance, OutlinePasses } from "./types.js";
import { DepthPrograms } from "./depthPass.js";
import { drawSolids, gatherSolids } from "./entity3d.js";
import { _projM, _viewM } from "./math.js";
import { createSceneFBO, drawFullscreenQuad } from "./postProcess.js";
import { MARK_FRAG_SRC, OUTLINE_FRAG_SRC, OUTLINE_ROWS_FRAG_SRC, POST_VERT_SRC, SAME_DEPTH_VERT_SRC } from "./shaders.js";

/** Entities within one line. */
export interface Outlined {
  look: OutlineLook;
  /** Whether they are those with `depthTest: false`, drawn over the rest. */
  over: boolean;
  slots: number[];
}

/** The farthest from a pixel that the passes look, which is what a channel of the mask can hold. */
const MOST_REACH = 255;

/** Every entity with an outline, along with all attached to it that has none of its own, by how the line looks. */
export function findOutlined(store: EntityStore): Outlined[] {
  const found = new Map<string, { look: OutlineLook; over: boolean; slots: Set<number> }>();
  for (let first = 0; first < store.count; first++) {
    const look = store.meta[first]?.outline;
    if (!look || !(look.width > 0)) continue;
    const { color, width, depthTest } = look;
    const slots = [first];
    // It goes on through those that are added along the way
    for (const slot of slots) {
      const meta = store.meta[slot];
      if (!meta) continue;
      const over = meta.depthTest === false, key = [...color, width, depthTest, over].join();
      let group = found.get(key);
      if (!group) found.set(key, group = { look, over, slots: new Set() });
      group.slots.add(slot);
      for (const child of store.findChildren(slot)) if (store.meta[child]?.outline === undefined) slots.push(child);
    }
  }
  return Array.from(found.values(), ({ look, over, slots }) => ({ look, over, slots: [...slots] }));
}

function createPasses(inst: GlInstance, createProgram: CreateProgram): OutlinePasses | null {
  const { gl } = inst;
  const rows = createProgram(gl, POST_VERT_SRC, OUTLINE_ROWS_FRAG_SRC), line = createProgram(gl, POST_VERT_SRC, OUTLINE_FRAG_SRC);
  return rows && line && { mark: new DepthPrograms(gl, SAME_DEPTH_VERT_SRC, MARK_FRAG_SRC, ["u_projection", "u_view"]), rows, line };
}

/**
 * Draw the lines of what was drawn into `fboScene`, over all that is there, and give how many draws it took.
 * It leaves the state as it was, but for what unit 0 has.
 */
export function drawOutlines(inst: GlInstance, outlined: Outlined[], createProgram: CreateProgram): number {
  const { gl, distances, looks, store, fboScene, fboWidth, fboHeight, vpWidth, vpHeight, vpOffsetX } = inst;
  const inView = outlined.filter(({ slots }) => slots.some(slot => distances[slot] !== Infinity));
  if (inView.length === 0 || !fboScene) return 0;
  const passes = inst.outlinePasses ??= createPasses(inst, createProgram);
  const mask = inst.fboMask ??= createSceneFBO(inst, fboWidth, fboHeight, fboScene.depth);
  if (!passes || !mask) return 0;
  inst.passTimer?.start("Outlines");

  const bottom = fboHeight - inst.vpOffsetY - vpHeight;
  const pixel = devicePixelRatio * vpHeight / inst.canvasViewHeight;
  let draws = 0;
  gl.depthMask(false);
  gl.scissor(vpOffsetX, bottom, vpWidth, vpHeight);
  for (const { look, slots } of inView) {
    const [solids] = gatherSolids(inst, 1, into => {
      let found = 0;
      for (const slot of slots) if (distances[slot] !== Infinity && looks.solidIds[slot] !== 0) into[found++] = slot;
      return found;
    });
    if (solids.length === 0) continue;
    const mark = () => {
      drawSolids(inst, solids, passes.mark, at => {
        gl.uniformMatrix4fv(at.u_projection, false, _projM);
        gl.uniformMatrix4fv(at.u_view, false, _viewM);
      });
      draws += solids.length;
    };

    gl.bindFramebuffer(gl.FRAMEBUFFER, mask.fbo);
    gl.viewport(vpOffsetX, bottom, vpWidth, vpHeight);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.clearBufferfv(gl.COLOR, 0, [0, 0, 0, 0]);
    if (look.depthTest) {
      gl.colorMask(true, false, false, false);
      mark();
      // A little nearer than they were drawn, for them not to hide themselves. How much the first number does
      // has no limit where a side is seen edge-on, so with more of it what is behind something would show
      let bias = 0;
      for (const slot of slots) bias = Math.min(bias, store.meta[slot]?.depthBias ?? 0);
      gl.enable(gl.POLYGON_OFFSET_FILL);
      gl.polygonOffset(bias, bias - 2);
      gl.enable(gl.DEPTH_TEST);
      gl.colorMask(false, true, false, false);
      mark();
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.POLYGON_OFFSET_FILL);
      gl.polygonOffset(0, 0);
      gl.colorMask(true, true, true, true);
    } else mark();

    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, mask.fbo);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, inst.fboA);
    gl.blitFramebuffer(0, 0, fboWidth, fboHeight, 0, 0, fboWidth, fboHeight, gl.COLOR_BUFFER_BIT, gl.NEAREST);

    const width = look.width * pixel, reach = Math.min(Math.ceil(width), MOST_REACH);
    const drawPass = (program: WebGLProgram, from: WebGLTexture | null, to: WebGLFramebuffer | null) => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, to);
      gl.bindTexture(gl.TEXTURE_2D, from);
      gl.useProgram(program);
      gl.uniform1i(gl.getUniformLocation(program, "u_texture"), 0);
      gl.uniform1i(gl.getUniformLocation(program, "u_reach"), reach);
      gl.uniform1f(gl.getUniformLocation(program, "u_width"), width);
      gl.uniform4fv(gl.getUniformLocation(program, "u_color"), look.color);
      drawFullscreenQuad(inst, program, gl.getAttribLocation(program, "a_position"));
      draws++;
    };
    gl.viewport(0, 0, fboWidth, fboHeight);
    drawPass(passes.rows, inst.fboTexA, inst.fboB);
    gl.enable(gl.BLEND);
    gl.enable(gl.SCISSOR_TEST);
    drawPass(passes.line, inst.fboTexB, inst.drawnTo);
    gl.disable(gl.SCISSOR_TEST);
  }
  gl.enable(gl.BLEND);
  gl.enable(gl.DEPTH_TEST);
  gl.depthMask(true);
  gl.bindFramebuffer(gl.FRAMEBUFFER, inst.drawnTo);
  gl.viewport(vpOffsetX, bottom, vpWidth, vpHeight);
  return draws;
}

export function deleteOutlinePasses({ gl, outlinePasses }: GlInstance): void {
  outlinePasses?.mark.delete();
  for (const program of [outlinePasses?.rows, outlinePasses?.line]) gl.deleteProgram(program ?? null);
}
