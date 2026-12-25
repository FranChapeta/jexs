/** The shadows of spot lights: what each light sees of the scene, as depth, in a tile of one picture. */

import type { CreateProgram, GlInstance, LightShadows, SceneLights } from "./types.js";
import { castsShadow, drawSolids, gatherSolids, inSight, viewPlanes } from "./entity3d.js";
import { mat4LookAt, mat4Multiply, mat4Perspective } from "./math.js";
import { DEPTH_FRAG_SRC, DEPTH_VERT_SRC, LIGHT_STRIDE, MOST_TILES, TILES_SIZE } from "./shaders.js";
import { DepthPass } from "./depthPass.js";

/** The widest cone, in radians from its middle to its edge, that one flat picture shows well. */
export const WIDEST_CONE = 75 * Math.PI / 180;
/** How many pixels of a tile are left around what the cone reaches, for its edge to be read around too. */
const MARGIN = 4;

export function createLightShadows(): LightShadows {
  return {
    count: 0, across: 2, views: new Float32Array(MOST_TILES * 16), tiles: new Float32Array(MOST_TILES * 4),
    tex: null, size: 0, fbo: null, pass: null,
  };
}

/** Give a tile to each of the lights that cast shadows, `casting` by their place in `data` with the most important first. */
export function placeTiles({ data, shadows }: SceneLights, casting: number[]): void {
  shadows.count = Math.min(casting.length, MOST_TILES);
  // The fewer there are, the sharper
  shadows.across = shadows.count > 4 ? 4 : 2;
  const { across, views, tiles } = shadows, pixels = TILES_SIZE / across;
  for (let tile = 0; tile < shadows.count; tile++) {
    const at = casting[tile] * LIGHT_STRIDE;
    const [x, y, z, radius, , , , cosine, dx, dy, dz] = data.subarray(at);
    // How wide half of what the tile shows is, at a distance of 1
    const half = Math.tan(Math.acos(cosine)) * pixels / (pixels - 2 * MARGIN);
    const view = mat4LookAt([x, y, z], [x + dx, y + dy, z + dz], Math.abs(dy) < 0.99 ? [0, 1, 0] : [0, 0, 1]);
    views.set(mat4Multiply(mat4Perspective(Math.atan(half) * 360 / Math.PI, 1, radius / 1000, radius), view), tile * 16);
    tiles.set([tile % across / across, Math.floor(tile / across) / across, 1 / across, 2 * half / pixels], tile * 4);
    data[at + 11] = tile + 1;
  }
}

/** Make the picture of the tiles, and bind it to the unit the 3D shaders read it from. They need one there even without shadows. */
function makeTiles(gl: WebGL2RenderingContext, shadows: LightShadows, size: number): void {
  if (shadows.tex) gl.deleteTexture(shadows.tex);
  shadows.tex = gl.createTexture();
  shadows.size = size;
  gl.activeTexture(gl.TEXTURE6);
  gl.bindTexture(gl.TEXTURE_2D, shadows.tex);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT24, size, size);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_FUNC, gl.LEQUAL);
  gl.activeTexture(gl.TEXTURE0);
}

export function bindLightShadows({ gl, lights: { shadows } }: GlInstance): void {
  if (!shadows.tex) return makeTiles(gl, shadows, 1);
  gl.activeTexture(gl.TEXTURE6);
  gl.bindTexture(gl.TEXTURE_2D, shadows.tex);
  gl.activeTexture(gl.TEXTURE0);
}

/** Draw what each light with a tile sees. It leaves the state as it was, but for the viewport. */
export function renderLightShadows(inst: GlInstance, needsPost: boolean, createProgram: CreateProgram): void {
  const { gl, spheres, store, lights: { shadows } } = inst;
  if (shadows.count === 0) return;
  const pass = shadows.pass ??= new DepthPass(gl, DEPTH_VERT_SRC, DEPTH_FRAG_SRC, ["u_viewProjection"], createProgram);
  if (!shadows.fbo) {
    makeTiles(gl, shadows, TILES_SIZE);
    shadows.fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, shadows.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, shadows.tex, 0);
    gl.drawBuffers([gl.NONE]);
  }

  const { across, views } = shadows, pixels = shadows.size / across;
  gl.bindFramebuffer(gl.FRAMEBUFFER, shadows.fbo);
  gl.enable(gl.DEPTH_TEST);
  gl.clear(gl.DEPTH_BUFFER_BIT);
  // What is drawn is gathered for three tiles at a time
  for (let first = 0; first < shadows.count; first += 3) {
    const planes = [first, first + 1, first + 2].filter(tile => tile < shadows.count).map(tile => viewPlanes(views.subarray(tile * 16)));
    const solids = gatherSolids(inst, slot => {
      if (!castsShadow(store.meta[slot])) return 0;
      return planes.reduce((found, around, i) => inSight(spheres, slot, around) ? found | 1 << i : found, 0);
    });
    planes.forEach((_, i) => {
      const tile = first + i;
      gl.viewport(tile % across * pixels, Math.floor(tile / across) * pixels, pixels, pixels);
      drawSolids(inst, solids, i, pass, at => gl.uniformMatrix4fv(at.u_viewProjection, false, views, tile * 16, 16));
    });
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, needsPost ? inst.fboScene : null);
}
