/** The shadows of spot lights: what each light sees of the scene, as depth, in a tile of one picture. */

import type { CreateProgram, GlInstance, LightShadows, SceneLights } from "./types.js";
import { DrawnPart, drawParts } from "./depthMaps.js";
import { viewPlanes } from "./entity3d.js";
import { mat4LookAt, mat4Multiply, mat4Perspective } from "./math.js";
import { PICTURE_UNITS } from "./lighting.js";
import { DEPTH_FRAG_SRC, DEPTH_VERT_SRC, LIGHT_STRIDE, MOST_TILES, TILES_SIZE } from "./shaders.js";
import { DepthPass, createDepthMap } from "./depthPass.js";

/** The widest cone, in radians from its middle to its edge, that one flat picture shows well. */
export const WIDEST_CONE = 75 * Math.PI / 180;
/** How many pixels of a tile are left around what the cone reaches, for its edge to be read around too. */
const MARGIN = 4;

export function createLightShadows(): LightShadows {
  return {
    used: [], across: 0, views: new Float32Array(MOST_TILES * 16), tiles: new Float32Array(MOST_TILES * 4), drawn: [],
    tex: null, size: 0, fbo: null, pass: null,
  };
}

/** Give a tile to each of the lights that cast shadows, `casting` by their place in `data` with the most important first. */
export function placeTiles({ data, shadows }: SceneLights, casting: number[]): void {
  shadows.used = [];
  if (casting.length === 0) return;
  // The fewer there are, the sharper
  const across = casting.length > 4 ? 4 : 2, pixels = TILES_SIZE / across, { views, tiles } = shadows;
  if (shadows.across !== across) {
    shadows.across = across;
    shadows.drawn = Array.from({ length: across * across }, () => new DrawnPart());
  }
  const lights = casting.slice(0, MOST_TILES).map(light => {
    const at = light * LIGHT_STRIDE, [x, y, z, radius, , , , cosine, dx, dy, dz] = data.subarray(at);
    // How wide half of what the tile shows is, at a distance of 1
    const half = Math.tan(Math.acos(cosine)) * pixels / (pixels - 2 * MARGIN);
    const view = mat4LookAt([x, y, z], [x + dx, y + dy, z + dz], Math.abs(dy) < 0.99 ? [0, 1, 0] : [0, 0, 1]);
    return { at, half, view: mat4Multiply(mat4Perspective(Math.atan(half) * 360 / Math.PI, 1, radius / 1000, radius), view).slice() };
  });
  // One that is as it was keeps its tile, with what is drawn there. The others share the rest
  const free = Array.from({ length: across * across }, (_, tile) => tile);
  const kept = lights.map(({ view }) => {
    const found = free.findIndex(tile => view.every((v, i) => v === views[tile * 16 + i]));
    return found === -1 ? undefined : free.splice(found, 1)[0];
  });
  shadows.used = lights.map(({ at, half, view }, i) => {
    const tile = kept[i] ?? free.shift()!;
    views.set(view, tile * 16);
    tiles.set([tile % across / across, Math.floor(tile / across) / across, 1 / across, 2 * half / pixels], tile * 4);
    data[at + 11] = tile + 1;
    return tile;
  });
}

/** Make the picture of the tiles, and bind it to the unit the 3D shaders read it from. They need one there even without shadows. */
function makeTiles(gl: WebGL2RenderingContext, shadows: LightShadows, size: number): void {
  if (shadows.tex) gl.deleteTexture(shadows.tex);
  gl.activeTexture(gl.TEXTURE0 + PICTURE_UNITS.u_lightShadows);
  shadows.tex = createDepthMap(gl, size, size, gl.LINEAR);
  shadows.size = size;
  gl.activeTexture(gl.TEXTURE0);
}

export function bindLightShadows({ gl, lights: { shadows } }: GlInstance): void {
  if (!shadows.tex) return makeTiles(gl, shadows, 1);
  gl.activeTexture(gl.TEXTURE0 + PICTURE_UNITS.u_lightShadows);
  gl.bindTexture(gl.TEXTURE_2D, shadows.tex);
  gl.activeTexture(gl.TEXTURE0);
}

/** Draw what each light with a tile sees. It leaves the state as it was, but for the viewport. */
export function renderLightShadows(inst: GlInstance, createProgram: CreateProgram): void {
  const { gl, lights: { shadows } } = inst;
  if (shadows.used.length === 0) return;
  const pass = shadows.pass ??= new DepthPass(gl, DEPTH_VERT_SRC, DEPTH_FRAG_SRC, ["u_viewProjection"], createProgram);
  if (!shadows.fbo) {
    makeTiles(gl, shadows, TILES_SIZE);
    shadows.fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, shadows.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, shadows.tex, 0);
    gl.drawBuffers([gl.NONE]);
  }

  const { across, views, drawn } = shadows, size = shadows.size / across;
  gl.bindFramebuffer(gl.FRAMEBUFFER, shadows.fbo);
  drawParts(inst, pass, shadows.used.map(tile => {
    const view = views.subarray(tile * 16, tile * 16 + 16);
    return { view, planes: viewPlanes(view), x: tile % across * size, y: Math.floor(tile / across) * size, size, drawn: drawn[tile] };
  }), drawn);
  gl.bindFramebuffer(gl.FRAMEBUFFER, inst.drawnTo);
}
