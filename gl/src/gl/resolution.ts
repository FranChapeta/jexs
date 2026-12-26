/** How many pixels the scene is drawn with, which needn't be as many as the canvas has on the page. */

import type { GlInstance } from "./types.js";

/** Give the canvas the pixels to draw with. That clears it, so it is for right before a frame. */
export function fitCanvas({ canvas, pageWidth, pageHeight, resolution, renderScale }: GlInstance): void {
  const { clientWidth, clientHeight } = canvas, density = window.devicePixelRatio || 1;
  // One that isn't shown may go by its pixels once it is, so it has those of its size on the page
  const scale = !clientWidth ? 1 / density : renderScale * (resolution > 0 ? Math.min(1, resolution / pageHeight) : 1);
  const [width, height] = [pageWidth, pageHeight].map(side => Math.max(1, Math.round(side * scale)));
  if (canvas.width === width && canvas.height === height) return;
  canvas.width = width;
  canvas.height = height;
  // Where CSS leaves a side open it goes by the pixels, but the size on the page is to stay
  const wider = canvas.clientWidth !== clientWidth, taller = canvas.clientHeight !== clientHeight;
  if (wider || taller) canvas.style.aspectRatio = `${pageWidth} / ${pageHeight}`;
  if (wider && taller) canvas.style.width = `${pageWidth / density}px`;
}
