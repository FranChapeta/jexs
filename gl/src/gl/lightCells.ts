/**
 * The lights of a scene: the directional ones, which shine on everything, and the point and spot
 * lights by the part of the view each reaches (clustered shading).
 * The view is cut into cells, and a pixel is lit only by the lights listed for the cell it is in,
 * so many lights that each reach a little cost no more than the few around each pixel.
 */

import { STRIDE, F_CR, F_FLAGS, FLAG_VISIBLE, type EntityMeta, type EntityStore } from "@jexs/physics";
import type { GlInstance, SceneLights } from "./types.js";
import { setCameraMatrices } from "./camera.js";
import { inSight, viewPlanes } from "./entity3d.js";
import { WIDEST_CONE, bindLightShadows, createLightShadows, placeTiles } from "./lightShadows.js";
import { mat4ModelQuat, mat4Multiply, toLinear, _projM, _viewM } from "./math.js";
import { PICTURE_UNITS } from "./lighting.js";
import { CELLS_ACROSS, CELLS_ALONG, CELLS_UP, CELL_COUNT, CELL_ROW, LIGHT_STRIDE, MOST_SUNS } from "./shaders.js";

/** The most lights drawn at once: the list of a cell has a byte for each. */
const MOST_LIGHTS = 256;

export function createLights(): SceneLights {
  return {
    data: new Float32Array(MOST_LIGHTS * LIGHT_STRIDE), count: 0,
    cells: new Uint32Array(CELL_ROW * 4), used: 0, slices: [0, -1, 0],
    dataTex: null, cellsTex: null, rows: 0, shadows: createLightShadows(),
    suns: 0, sunDirs: new Float32Array(MOST_SUNS * 3), sunColors: new Float32Array(MOST_SUNS * 3),
  };
}

const _turn = new Float32Array(16);

/** The way a light shines, turned with it, as a unit vector. */
function findAim(meta: EntityMeta, [qx, qy, qz, qw]: Iterable<number>): number[] {
  mat4ModelQuat(_turn, 0, 0, 0, 0, 1, 1, 1, qx, qy, qz, qw);
  const dir = [meta.dirX ?? 0, meta.dirY ?? 0, meta.dirZ ?? -1], length = Math.hypot(...dir) || 1;
  return [0, 1, 2].map(i => (_turn[i] * dir[0] + _turn[4 + i] * dir[1] + _turn[8 + i] * dir[2]) / length);
}

/** Its color in linear light, and how bright that looks. */
function readLight({ data }: EntityStore, slot: number): { color: number[]; bright: number } {
  const color = [F_CR, F_CR + 1, F_CR + 2].map(field => toLinear(data[slot * STRIDE + field]));
  const [red, green, blue] = color.map(Math.abs);
  return { color, bright: 0.2126 * red + 0.7152 * green + 0.0722 * blue };
}

/** Collect the directional lights that are on, the brightest with shadows first and then by how bright they are. */
function findSuns(inst: GlInstance): void {
  const { store, lights } = inst;
  const found = inst.lightSlots.flatMap(slot => {
    const meta = store.meta[slot], light = readLight(store, slot);
    if (!meta?.directional || !(store.data[slot * STRIDE + F_FLAGS] & FLAG_VISIBLE) || light.bright === 0) return [];
    return { ...light, meta, dir: findAim(meta, store.getWorldTransform(slot, true).slice(6)) };
  }).sort((a, b) => Number(!!b.meta.castShadow) - Number(!!a.meta.castShadow) || b.bright - a.bright).slice(0, MOST_SUNS);

  lights.suns = found.length;
  lights.sunDirs.set(found[0]?.dir ?? [0, -1, 0]);
  found.forEach(({ dir, color }, i) => {
    lights.sunDirs.set(dir, i * 3);
    lights.sunColors.set(color, i * 3);
  });
  const { castShadow, shadow = {} } = found[0]?.meta ?? {};
  inst.shadow = castShadow ? {
    resolution: Number(shadow.resolution ?? 1024),
    bias: Number(shadow.bias ?? 0.001),
    softness: Number(shadow.softness ?? 2),
    far: Number(shadow.far ?? 100),
  } : null;
}

/** A light that reaches something in view. */
interface NearLight {
  /** What `data` holds for it. */
  data: number[];
  /** The sphere around all it reaches: its center and radius. */
  sphere: [number, number, number, number];
  /** How much it lights of what is seen. */
  gives: number;
  castsShadows: boolean;
}

const _sphere = new Float32Array(4);

/** The visible point and spot lights that reach into the view, in the order they were added. */
function findLights(inst: GlInstance): NearLight[] {
  const { store, camera: cam, lightSlots } = inst, found: NearLight[] = [];
  const planes = viewPlanes(mat4Multiply(_projM, _viewM));
  for (const slot of lightSlots) {
    const meta = store.meta[slot];
    if (!meta || meta.directional || !(store.data[slot * STRIDE + F_FLAGS] & FLAG_VISIBLE)) continue;
    const { color, bright } = readLight(store, slot), radius = meta.radius ?? 30;
    if (bright === 0 || !(radius > 0)) continue;

    // At its center, where its parent puts it
    const [left, bottom, back, w, h, depth, ...turn] = store.getWorldTransform(slot, true);
    const x = left + w / 2, y = bottom + h / 2, z = back + depth / 2, [dx, dy, dz] = findAim(meta, turn);

    // A cone fits in a sphere smaller than all around it, whose center is along it
    const cone = (meta.coneAngle ?? 0) * Math.PI / 180, spot = cone > 0 && cone < Math.PI;
    const ahead = !spot || cone >= Math.PI / 2 ? 0 : cone > Math.PI / 4 ? radius * Math.cos(cone) : radius / (2 * Math.cos(cone));
    const reach = ahead === 0 ? radius : cone > Math.PI / 4 ? radius * Math.sin(cone) : ahead;
    const sphere: NearLight["sphere"] = [x + dx * ahead, y + dy * ahead, z + dz * ahead, reach];
    _sphere.set(sphere);
    if (!inSight(_sphere, 0, planes)) continue;

    // What it lights looks smaller the farther it is, but not in ortho
    const away = cam.ortho ? 1 : Math.max(Math.hypot(x - cam.x, y - cam.y, z - cam.z), 0.001);
    found.push({
      data: [x, y, z, radius, ...color, spot ? Math.cos(cone) : -2, dx, dy, dz, 0],
      sphere, gives: bright * (radius / away) ** 2,
      castsShadows: !!meta.castShadow && spot && cone <= WIDEST_CONE,
    });
  }
  return found;
}

/** Collect the directional lights, and the point and spot lights that reach into the view: list those that reach each cell of it, and place the shadows of those that cast any. */
export function collectLights(inst: GlInstance): void {
  const { store, lights } = inst;
  if (inst.lightsDirty) {
    inst.lightSlots.length = 0;
    for (let slot = 0; slot < store.count; slot++) if (store.meta[slot]?.type === "light") inst.lightSlots.push(slot);
    inst.lightsDirty = false;
  }
  findSuns(inst);
  lights.count = 0;
  lights.shadows.used = [];
  lights.slices = [0, -1, 0]; // where every pixel is in no cell
  if (inst.lightSlots.length === 0) return;

  setCameraMatrices(inst);
  let found = findLights(inst);
  if (found.length > MOST_LIGHTS) found = found.sort((a, b) => b.gives - a.gives).slice(0, MOST_LIGHTS);
  if (found.length === 0) return;
  found.forEach(({ data }, i) => lights.data.set(data, i * LIGHT_STRIDE));
  lights.count = found.length;
  fillCells(inst, found.map(({ sphere }) => sphere));
  placeTiles(lights, found.flatMap((light, i) => light.castsShadows ? i : []).sort((a, b) => found[b].gives - found[a].gives));
}

/** The first and last cell that each light reaches across and up, for every slice along the view. The first is 255 where it reaches none. */
const _reached = new Uint8Array(MOST_LIGHTS * CELLS_ALONG * 4);

/** List the lights that reach each cell, by the spheres around what they reach. */
function fillCells({ lights, camera }: GlInstance, spheres: NearLight["sphere"][]): void {
  const { ortho } = camera;
  // As the camera sees them, with their distance along the view
  const seen = spheres.map(([x, y, z, radius]) => [
    _viewM[0] * x + _viewM[4] * y + _viewM[8] * z + _viewM[12],
    _viewM[1] * x + _viewM[5] * y + _viewM[9] * z + _viewM[13],
    -(_viewM[2] * x + _viewM[6] * y + _viewM[10] * z + _viewM[14]),
    radius,
  ]);
  // The slices cover as much of the view as is lit. In perspective each is as many times deeper than
  // the one before it, for a cell to be about as deep as it is wide
  const near = Math.max(ortho ? camera.near : Math.max(camera.near, 0.001), Math.min(...seen.map(([, , depth, radius]) => depth - radius)));
  const far = Math.min(camera.far, Math.max(...seen.map(([, , depth, radius]) => depth + radius)));
  if (!(far > near)) return;
  const measure = (depth: number) => ortho ? depth : Math.log(depth);
  const scale = CELLS_ALONG / (measure(far) - measure(near)), offset = -measure(near) * scale;
  const edges = Array.from({ length: CELLS_ALONG + 1 }, (_, i) => ortho ? near + (far - near) * i / CELLS_ALONG : near * (far / near) ** (i / CELLS_ALONG));
  const findSlice = (depth: number) => Math.min(Math.max(Math.floor(measure(Math.max(depth, near)) * scale + offset), 0), CELLS_ALONG - 1);

  const { cells } = lights;
  cells.fill(0, 0, CELL_COUNT);
  _reached.fill(255, 0, seen.length * CELLS_ALONG * 4);
  /** Keep the cells from `low` to `high`, as seen from anywhere between two distances. Gives whether there are any. */
  const keepCells = (at: number, low: number, high: number, from: number, to: number, zoom: number, count: number): boolean => {
    const left = ortho ? low : low / (low < 0 ? from : to), right = ortho ? high : high / (high < 0 ? to : from);
    const first = Math.floor((left * zoom + 1) / 2 * count), last = Math.floor((right * zoom + 1) / 2 * count);
    if (last < 0 || first >= count) return false;
    _reached[at] = Math.max(first, 0);
    _reached[at + 1] = Math.min(last, count - 1);
    return true;
  };
  seen.forEach(([x, y, depth, radius], light) => {
    for (let slice = findSlice(depth - radius); slice <= findSlice(depth + radius); slice++) {
      const at = (light * CELLS_ALONG + slice) * 4;
      const from = Math.max(edges[slice], depth - radius), to = Math.max(Math.min(edges[slice + 1], depth + radius), from);
      // How wide the sphere is where it is widest in the slice
      const half = Math.sqrt(Math.max(radius ** 2 - (Math.min(Math.max(depth, from), to) - depth) ** 2, 0));
      if (!keepCells(at + 2, y - half, y + half, from, to, _projM[5], CELLS_UP)) continue;
      if (!keepCells(at, x - half, x + half, from, to, _projM[0], CELLS_ACROSS)) continue;
      for (let up = _reached[at + 2]; up <= _reached[at + 3]; up++) {
        const row = (slice * CELLS_UP + up) * CELLS_ACROSS;
        for (let across = _reached[at]; across <= _reached[at + 1]; across++) cells[row + across]++;
      }
    }
  });

  // Each cell's list comes after that of the cell before it
  let total = 0;
  for (let cell = 0; cell < CELL_COUNT; cell++) {
    const count = cells[cell];
    cells[cell] = total * 512;
    total += count;
  }
  lights.used = CELL_COUNT + Math.ceil(total / 4);
  if (lights.used > cells.length) {
    lights.cells = new Uint32Array(CELL_ROW * 2 ** Math.ceil(Math.log2(lights.used / CELL_ROW)));
    lights.cells.set(cells.subarray(0, CELL_COUNT));
  }
  const listed = lights.cells, list = new Uint8Array(listed.buffer, CELL_COUNT * 4);
  for (let light = 0; light < seen.length; light++) {
    for (let slice = 0; slice < CELLS_ALONG; slice++) {
      const at = (light * CELLS_ALONG + slice) * 4;
      if (_reached[at] === 255) continue;
      for (let up = _reached[at + 2]; up <= _reached[at + 3]; up++) {
        const row = (slice * CELLS_UP + up) * CELLS_ACROSS;
        for (let cell = row + _reached[at]; cell <= row + _reached[at + 1]; cell++) {
          list[(listed[cell] >>> 9) + (listed[cell] & 511)] = light;
          listed[cell]++;
        }
      }
    }
  }
  lights.slices = [scale, offset, ortho ? 1 : 0];
}

/** Make a texture of numbers, which the shader reads one by one. */
function makeTable(gl: WebGL2RenderingContext, old: WebGLTexture | null, format: number, width: number, height: number): WebGLTexture | null {
  if (old) gl.deleteTexture(old);
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texStorage2D(gl.TEXTURE_2D, 1, format, width, height);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  return tex;
}

/** Upload what `collectLights` found, and bind it to the texture units the 3D shaders read it from. */
export function uploadLights(inst: GlInstance): void {
  const { gl, lights } = inst;
  bindLightShadows(inst);
  gl.activeTexture(gl.TEXTURE0 + PICTURE_UNITS.u_lights);
  if (lights.dataTex) gl.bindTexture(gl.TEXTURE_2D, lights.dataTex);
  else lights.dataTex = makeTable(gl, null, gl.RGBA32F, LIGHT_STRIDE / 4, MOST_LIGHTS);
  if (lights.count > 0) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, LIGHT_STRIDE / 4, lights.count, gl.RGBA, gl.FLOAT, lights.data);

  gl.activeTexture(gl.TEXTURE0 + PICTURE_UNITS.u_lightCells);
  const rows = lights.cells.length / CELL_ROW;
  if (lights.rows === rows) gl.bindTexture(gl.TEXTURE_2D, lights.cellsTex);
  else {
    lights.cellsTex = makeTable(gl, lights.cellsTex, gl.R32UI, CELL_ROW, rows);
    lights.rows = rows;
  }
  if (lights.count > 0) {
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, CELL_ROW, Math.ceil(lights.used / CELL_ROW), gl.RED_INTEGER, gl.UNSIGNED_INT, lights.cells);
  }
  gl.activeTexture(gl.TEXTURE0);
}
