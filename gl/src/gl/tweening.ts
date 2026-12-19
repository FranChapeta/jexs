/**
 * Tween system for animating entity properties over time.
 * Extracted from GlNode.ts for modularity.
 */

import { STRIDE } from "@jexs/physics";
import type { GlInstance, GlTween } from "./types.js";

/**
 * Tick all active tweens, settling each one that finishes. Returns whether any
 * finished. Marks inst.dirty = true if any tweens were active.
 */
export function tickTweens(inst: GlInstance, dt: number): boolean {
  if (inst.tweens.length === 0) return false;
  const d = inst.store.data;
  let finished = false;

  for (let i = inst.tweens.length - 1; i >= 0; i--) {
    const tw = inst.tweens[i];
    tw.elapsed += dt;
    const done = tw.elapsed >= tw.duration;
    const t = done ? 1 : tw.easing(tw.elapsed / tw.duration);
    const b = tw.slot * STRIDE;
    for (let j = 0; j < tw.fields.length; j++) {
      d[b + tw.fields[j]] = tw.starts[j] + (tw.ends[j] - tw.starts[j]) * t;
    }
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
export function cancelConflictingTweens(tweens: GlTween[], slot: number, fields: number[]): void {
  for (let i = tweens.length - 1; i >= 0; i--) {
    const tw = tweens[i];
    if (tw.slot !== slot) continue;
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
