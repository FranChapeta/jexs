/** Pictures that change with time, as `$glAnimate` has them. */

import { F_U, STRIDE } from "@jexs/physics";
import type { GlInstance } from "./types.js";

/** Go on with an entity's animation, which ends with its last frame unless it loops. */
export function playFrames(inst: GlInstance, slot: number, delta: number): void {
  const { store } = inst, meta = store.meta[slot], anim = meta?.anim;
  if (!anim || anim.frames.length === 0) return;
  const lasts = 1 / anim.fps;
  anim.elapsed += delta;
  if (anim.elapsed >= lasts) {
    anim.elapsed -= lasts;
    anim.current++;
    if (anim.current >= anim.frames.length && !anim.loop) {
      meta.anim = undefined;
      store.touchLook(slot);
      return;
    }
    anim.current %= anim.frames.length;
    store.rows.set(anim.frames[anim.current], slot * STRIDE + F_U);
    store.touch(slot);
  }
  inst.playing = true;
}
