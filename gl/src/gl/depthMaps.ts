/**
 * What lights see, as depth, in the parts of a shadow map. Each is drawn only when it would look
 * different: when its light moves, or what casts a shadow in it changes.
 */

import type { GlInstance } from "./types.js";
import type { DepthPrograms } from "./depthPass.js";
import { drawSolids, gatherSolids } from "./entity3d.js";

/** A square of a shadow map, for what one view of the scene shows. */
export interface MapPart {
  /** The view and projection matrix. */
  view: Float32Array;
  /** The planes around what may cast a shadow in it. */
  planes: Float32Array;
  /** Its corner and size in the map, in pixels. */
  x: number; y: number; size: number;
  drawn: DrawnPart;
}

/** What is in a part of a map. */
export class DrawnPart {
  view = new Float32Array(16);
  planes: Float32Array = new Float32Array(0);
  /** Whether nothing that casts a shadow in it has changed since it was drawn, which `Looks` sees to. */
  fresh = false;

  shows({ view, planes }: MapPart): boolean {
    return view.every((v, i) => v === this.view[i]) && planes.length === this.planes.length && planes.every((v, i) => v === this.planes[i]);
  }
}

/** Draw the parts of a map that would look different into the framebuffer that is bound. `whole` is what is in all of the map, with the parts that aren't in use. */
export function drawParts(inst: GlInstance, programs: DepthPrograms, parts: MapPart[], whole: DrawnPart[]): void {
  const { gl, looks } = inst, changed = parts.filter(part => !part.drawn.fresh || !part.drawn.shows(part));
  if (changed.length === 0) return;
  gl.enable(gl.DEPTH_TEST);
  // A card that draws tile by tile first loads what is there, unless all of it is cleared
  const all = changed.length === parts.length;
  if (all) {
    gl.clear(gl.DEPTH_BUFFER_BIT);
    for (const part of whole) part.fresh = false;
  }

  const solids = gatherSolids(inst, changed.length, (into, i) => looks.listCasters(into, changed[i].planes));
  changed.forEach(({ view, planes, x, y, size, drawn }, i) => {
    if (!all) {
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(x, y, size, size);
      gl.clear(gl.DEPTH_BUFFER_BIT);
      gl.disable(gl.SCISSOR_TEST);
    }
    gl.viewport(x, y, size, size);
    drawSolids(inst, solids[i], programs, at => gl.uniformMatrix4fv(at.u_viewProjection, false, view));
    drawn.view.set(view);
    Object.assign(drawn, { planes, fresh: true });
  });
}
