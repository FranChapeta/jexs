/**
 * What lights see, as depth, in the parts of a shadow map. Each is drawn only when it would look
 * different: when its light moves, or what casts a shadow in it changes.
 */

import type { GlInstance } from "./types.js";
import type { DepthPass } from "./depthPass.js";
import { castsShadow, drawSolids, findSolid, gatherSolids, inSight } from "./entity3d.js";

/** What of a see-through picture casts a shadow, for one that is told to: what is more solid than this. */
const CLEAR_CUTOFF = 0.5;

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
  /** Whether all in it is as `Casters` last found it. */
  fresh = false;

  shows({ view, planes }: MapPart): boolean {
    return view.every((v, i) => v === this.view[i]) && planes.length === this.planes.length && planes.every((v, i) => v === this.planes[i]);
  }
}

/** How many numbers `Casters` keeps for a slot: its model matrix, the part of its picture it shows, at what it is cut out, how it is drawn, how it is bent and the side that isn't seen. */
const KEPT = 24;

/** What casts shadows, as last found. */
export class Casters {
  /** Whether that is all of them in the frame that is being drawn, or undefined if none were looked at in it yet. */
  known?: boolean;
  private shapes: unknown[] = [];
  private pictures: unknown[] = [];
  private numbers = new Float64Array(0);
  private spheres = new Float32Array(0);

  /**
   * Find them as they are now. A part of a map where any was or is that has changed isn't fresh anymore.
   * Once none is, the rest are left for the next time.
   */
  find(inst: GlInstance): void {
    const { store, models, spheres, bones: { versions } } = inst, { shapes, pictures } = this;
    if (store.count * 4 > this.spheres.length) {
      const numbers = new Float64Array(store.count * KEPT * 2), around = new Float32Array(store.count * 8);
      numbers.set(this.numbers);
      around.set(this.spheres);
      Object.assign(this, { numbers, spheres: around });
    }
    const { numbers, spheres: oldSpheres } = this;
    let fresh = [...inst.shadowDrawn, ...inst.lights.shadows.drawn].filter(part => part.fresh);
    this.known = fresh.length === 0;
    const change = (around: Float32Array, slot: number) => {
      if (!fresh.some(part => inSight(around, slot, part.planes))) return;
      for (const part of fresh) part.fresh = !inSight(around, slot, part.planes);
      fresh = fresh.filter(part => part.fresh);
    };

    for (let slot = 0; slot < Math.max(store.count, shapes.length); slot++) {
      if (!this.known && fresh.length === 0) return;
      const m = slot * 16, s = slot * 4, at = slot * KEPT;
      // The sphere of one that is hidden has no size
      const casts = slot < store.count && spheres[s + 3] !== -Infinity && castsShadow(inst, slot);
      const found = casts ? findSolid(inst, slot, CLEAR_CUTOFF) : null;
      if (!found && !shapes[slot]) continue;

      if (found) {
        const { shape, mode, picture, rect, cutoff, unseen } = found;
        let same = shapes[slot] === shape && pictures[slot] === picture && !picture?.live && numbers[at + 21] === mode && numbers[at + 22] === (versions[slot] ?? 0) && numbers[at + 23] === unseen;
        for (let i = 0; same && i < 16; i++) same = numbers[at + i] === models[m + i];
        if (same && picture) same = numbers[at + 20] === cutoff && [0, 1, 2, 3].every(i => numbers[at + 16 + i] === rect[i]);
        if (same) continue;
      }
      if (shapes[slot]) change(oldSpheres, slot);
      shapes[slot] = found?.shape;
      pictures[slot] = found?.picture;
      if (!found) continue;
      change(spheres, slot);
      for (let i = 0; i < 16; i++) numbers[at + i] = models[m + i];
      for (let i = 0; i < 4; i++) {
        oldSpheres[s + i] = spheres[s + i];
        numbers[at + 16 + i] = found.rect[i];
      }
      numbers[at + 20] = found.cutoff;
      numbers[at + 21] = found.mode;
      numbers[at + 22] = versions[slot] ?? 0;
      numbers[at + 23] = found.unseen;
    }
    shapes.length = pictures.length = store.count;
    this.known = true;
  }
}

/** Draw the parts of a map that would look different into the framebuffer that is bound. `whole` is what is in all of the map, with the parts that aren't in use. */
export function drawParts(inst: GlInstance, pass: DepthPass, parts: MapPart[], whole: DrawnPart[]): void {
  const { gl, casters, spheres, store } = inst;
  // Where every light has moved, all is drawn whatever else has changed
  if (casters.known === undefined && parts.some(part => part.drawn.shows(part))) casters.find(inst);
  const changed = parts.filter(part => !part.drawn.fresh || !part.drawn.shows(part));
  gl.enable(gl.DEPTH_TEST);
  // A card that draws tile by tile first loads what is there, unless all of it is cleared
  const all = changed.length === parts.length;
  if (all) {
    gl.clear(gl.DEPTH_BUFFER_BIT);
    for (const part of whole) part.fresh = false;
  }

  // What is in them is gathered for three at a time
  for (let first = 0; first < changed.length; first += 3) {
    const some = changed.slice(first, first + 3);
    const solids = gatherSolids(inst, slot => {
      if (!castsShadow(inst, slot)) return 0;
      let views = 0;
      for (let i = 0; i < some.length; i++) if (inSight(spheres, slot, some[i].planes)) views |= 1 << i;
      return views;
    }, CLEAR_CUTOFF);
    some.forEach(({ view, planes, x, y, size, drawn }, i) => {
      if (!all) {
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(x, y, size, size);
        gl.clear(gl.DEPTH_BUFFER_BIT);
        gl.disable(gl.SCISSOR_TEST);
      }
      gl.viewport(x, y, size, size);
      drawSolids(inst, solids, i, pass, at => gl.uniformMatrix4fv(at.u_viewProjection, false, view));
      drawn.view.set(view);
      Object.assign(drawn, { planes, fresh: casters.known === true });
    });
  }
}
