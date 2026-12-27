/**
 * Text-to-texture rendering via canvas.
 */

import { F_SX, F_SY, type EntityMeta } from "@jexs/physics";
import { entityTextLayout } from "./msdfText.js";
import { createTexture, setTexture } from "./textures.js";
import type { GlInstance } from "./types.js";

/** Give an entity the size of its new text, drawing it first unless it is MSDF text. */
export function measureText(inst: GlInstance, slot: number, meta: EntityMeta, text: NonNullable<EntityMeta["text"]>): void {
  const { store } = inst, { msdf } = text, font = msdf && inst.msdfFonts.get(msdf.font);
  text.drawn = true;
  if (!font) renderTextTexture(inst, meta.id, meta);
  const layout = font && entityTextLayout(text, font.font, msdf.size), picture = font ? undefined : inst.textures.get(meta.textureName ?? "");
  const own = store.ownNumbers(slot), b = store.ownBase(slot);
  own[b + F_SX] = layout?.width ?? picture?.w ?? own[b + F_SX];
  own[b + F_SY] = layout?.height ?? picture?.h ?? own[b + F_SY];
  store.place(slot);
}

/**
 * Render text content to a WebGL texture via an offscreen canvas.
 * Updates inst.textures and meta.textureName.
 */
export function renderTextTexture(inst: GlInstance, id: string, meta: EntityMeta): void {
  if (!meta.text) return;
  const { content, font, fill } = meta.text;
  const texName = `__text_${id}`;

  // Measure & render
  const c = document.createElement("canvas");
  const ctx = c.getContext("2d")!;
  ctx.font = font;
  const m = ctx.measureText(content);
  const w = Math.ceil(m.width) || 1;
  const sizeMatch = font.match(/(\d+(?:\.\d+)?)px/);
  const h = Math.ceil((sizeMatch ? parseFloat(sizeMatch[1]) : 16) * 1.4);
  c.width = w;
  c.height = h;
  ctx.font = font;
  ctx.fillStyle = fill;
  ctx.textBaseline = "top";
  ctx.fillText(content, 0, 0);

  const tex = createTexture(inst.gl, c, true);
  if (tex) {
    // Only this entity shows it, whose look is found again, so all others don't have to be
    const { changes } = inst.textures;
    setTexture(inst, texName, { tex, w, h, clear: true });
    inst.textures.changes = changes;
    meta.textureName = texName;
  }
}
