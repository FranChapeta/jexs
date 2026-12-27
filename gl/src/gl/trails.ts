/** The ribbons drawn behind entities in 2D, along where they have been. */

import type { GlInstance } from "./types.js";

/**
 * Update trail positions from entity positions.
 * Auto-removes trails whose entity no longer exists.
 * Returns true if any trails are active (dirty).
 */
export function updateTrails(inst: GlInstance): boolean {
  if (inst.trails.size === 0) return false;

  const store = inst.store;
  for (const [tid, trail] of inst.trails) {
    const slot = store.slot(trail.entityId);
    if (slot === -1) { inst.trails.delete(tid); continue; }
    const [x, y, , w, h] = store.getBox(slot);
    const idx = trail.head * 2;
    trail.points[idx] = x + w / 2;
    trail.points[idx + 1] = y + h / 2;
    trail.head = (trail.head + 1) % trail.length;
    if (trail.count < trail.length) trail.count++;
  }
  return true;
}

/** Draw every trail, fading out from the entity to its end. Returns how many draws that took. */
export function renderTrails({ trails, store, batch }: GlInstance, projCam: Float32Array, projBase: Float32Array): number {
  let drawCalls = 0;
  for (const trail of trails.values()) {
    const segs = trail.count - 1;
    const oldest = (trail.head - trail.count + trail.length) % trail.length;
    for (let i = 0; i < segs; i++) {
      const i0 = ((oldest + i) % trail.length) * 2;
      const i1 = ((oldest + i + 1) % trail.length) * 2;
      batch.addStrip(
        trail.points[i0], trail.points[i0 + 1], trail.points[i1], trail.points[i1 + 1],
        trail.width, trail.color, i / segs, (i + 1) / segs,
      );
    }
    drawCalls += batch.drawStrips(store.isPinned(store.slot(trail.entityId)) ? projBase : projCam);
  }
  return drawCalls;
}
