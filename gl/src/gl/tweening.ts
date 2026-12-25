/**
 * Tween system for animating entity properties over time.
 * Extracted from GlNode.ts for modularity.
 */

import { STRIDE, F_QW, F_TZ } from "@jexs/physics";
import type { GlInstance, GlTween } from "./types.js";

/**
 * Tick all active tweens, settling each one that finishes or whose entity is
 * gone. Returns whether any did. Marks inst.dirty = true if any tweens were active.
 */
export function tickTweens(inst: GlInstance, dt: number): boolean {
  if (inst.tweens.length === 0) return false;
  const { store } = inst, d = store.data;
  let finished = false;

  for (let i = inst.tweens.length - 1; i >= 0; i--) {
    const tw = inst.tweens[i], slot = store.slot(tw.id);
    tw.elapsed += dt;
    const over = tw.elapsed >= tw.duration, done = over || slot === -1;
    const t = over ? 1 : tw.easing(tw.elapsed / tw.duration);
    const b = slot * STRIDE;
    for (let j = 0; slot !== -1 && j < tw.fields.length; j++) {
      d[b + tw.fields[j]] = tw.starts[j] + (tw.ends[j] - tw.starts[j]) * t;
    }
    // Its place, size and rotation come first of all its fields
    if (tw.fields.some(field => field <= F_QW)) store.invalidateWorldTransform(slot);
    if (tw.fields.includes(F_TZ)) { store.zDirty = true; store.zDirtyCount++; }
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
