/**
 * Tween system for animating entity properties over time.
 */

import { MOTION, STRIDE, F_CA, F_OPACITY, F_QX, F_QW, F_SZ, F_TZ, type EntityStore } from "@jexs/physics";
import type { GlInstance, GlTween } from "./types.js";

/** The array with a field of an entity that tweens change, and where in that it is. */
export function findField(store: EntityStore, slot: number, field: number): [Float32Array | Float64Array, number] {
  if (field >= STRIDE) return [store.motion, slot * MOTION + field - STRIDE];
  if (field <= F_SZ) return [store.ownNumbers(slot), store.ownBase(slot) + field];
  return [store.rows, slot * STRIDE + field];
}

/** Tell the store that these fields of an entity were written. */
function tellWritten(store: EntityStore, slot: number, fields: number[]): void {
  // How see-through it is decides how it is drawn
  if (fields.some(field => field === F_CA || field === F_OPACITY)) store.touchLook(slot);
  else store.touch(slot);
  if (fields.some(field => field <= F_SZ)) store.place(slot);
  if (fields.some(field => field >= F_QX && field <= F_QW)) store.settle(slot);
  if (fields.includes(F_TZ)) { store.zDirty = true; store.zDirtyCount++; }
}

/**
 * Tick all active tweens, settling each one that finishes or whose entity is
 * gone. Returns whether any did. Marks inst.dirty = true if any tweens were active.
 */
export function tickTweens(inst: GlInstance, dt: number): boolean {
  if (inst.tweens.length === 0) return false;
  const { store } = inst;
  let finished = false;

  for (let i = inst.tweens.length - 1; i >= 0; i--) {
    const tw = inst.tweens[i], slot = store.slot(tw.id);
    tw.elapsed += dt;
    const over = tw.elapsed >= tw.duration, done = over || slot === -1;
    const t = over ? 1 : tw.easing(tw.elapsed / tw.duration);
    // Too small an angle has nothing to divide by, and is as good as straight
    const angle = tw.turn && tw.turn > 1e-4 ? tw.turn : 0;
    for (let j = 0; slot !== -1 && j < tw.fields.length; j++) {
      const field = tw.fields[j], start = tw.starts[j], end = tw.ends[j], [numbers, at] = findField(store, slot, field);
      numbers[at] = angle && field >= F_QX && field <= F_QW
        ? (start * Math.sin((1 - t) * angle) + end * Math.sin(t * angle)) / Math.sin(angle)
        : start + (end - start) * t;
    }
    if (slot !== -1) tellWritten(store, slot, tw.fields);
    if (done) {
      inst.tweens[i] = inst.tweens[inst.tweens.length - 1]; inst.tweens.pop();
      tw.done();
      finished = true;
    }
  }
  inst.dirty = true;
  return finished;
}

/** Settle every pending tween without finishing it, for a scene being destroyed. */
export function settleTweens(tweens: GlTween[]): void {
  for (const tw of tweens) tw.done();
  tweens.length = 0;
}

/**
 * Cancel existing tweens on the same fields for an entity (conflict resolution).
 */
export function cancelConflictingTweens(tweens: GlTween[], id: string, fields: number[]): void {
  for (let i = tweens.length - 1; i >= 0; i--) {
    const tw = tweens[i];
    if (tw.id !== id) continue;
    const keptF: number[] = [], keptS: number[] = [], keptE: number[] = [];
    for (let j = 0; j < tw.fields.length; j++) {
      if (!fields.includes(tw.fields[j])) {
        keptF.push(tw.fields[j]);
        keptS.push(tw.starts[j]);
        keptE.push(tw.ends[j]);
      }
    }
    if (keptF.length === 0) { tweens[i] = tweens[tweens.length - 1]; tweens.pop(); tw.done(); continue; }
    tw.fields = keptF; tw.starts = keptS; tw.ends = keptE;
  }
}
