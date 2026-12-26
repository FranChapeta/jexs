/** Which version of a mesh each entity is drawn as, and how the simpler ones are asked for. */

import { startJob, type TaskWorkerLike } from "@jexs/core";
import type { GlCamera, GlInstance, GpuMesh, MeshVersions } from "./types.js";
import type { Geometry, Level } from "./simplify.js";

/** How far a version may be from the mesh on the screen, in pixels. */
const OFF = 1;

/** One goes to a simpler version only once that is off by less than this part of what it may be, or it would go back and forth at the edge. */
const SURE = 0.8;

/** How many triangles a version has to save for a draw of its own, which costs the card about as much as they do. */
const WORTH_DRAWING = 10_000;

/** How long the worker is kept when it has nothing to do, in ms. */
const IDLE_MS = 10_000;

/** Where a camera is, and how many pixels tall something of size 1 is at a distance of 1, or in ortho at any. */
export interface Eye {
  x: number;
  y: number;
  z: number;
  near: number;
  ortho: boolean;
  pixels: number;
}

export function eyeOf({ x, y, z, shakeX, shakeY, near, fov, ortho }: GlCamera, height: number): Eye {
  return { x: x + shakeX, y: y + shakeY, z, near, ortho, pixels: height / (ortho ? fov : 2 * Math.tan(fov * Math.PI / 360)) };
}

export function makeVersions(meshes: GpuMesh[], errors: number[]): MeshVersions {
  return { meshes, errors, copies: meshes.map(() => 0), picked: 0, drawn: meshes.map((_, i) => i) };
}

/**
 * Pick the version of its mesh that does for an entity that is placed: the simplest one that no camera sees the
 * difference of. It is the same one for all of them and for the lights, for shadows to fit and not to be drawn again for each.
 * Gives whether it is the first of its mesh in this frame.
 */
export function pickLevel({ eyes, levels, spheres, models }: GlInstance, slot: number, versions: MeshVersions): boolean {
  const { errors, copies } = versions;
  const s = slot * 4, m = slot * 16;
  let fine = Infinity;
  for (let i = 0; i < eyes.length; i++) {
    const eye = eyes[i], x = spheres[s] - eye.x, y = spheres[s + 1] - eye.y, z = spheres[s + 2] - eye.z;
    const away = eye.ortho ? 1 : Math.max(eye.near, Math.sqrt(x * x + y * y + z * z) - spheres[s + 3]);
    fine = Math.min(fine, away * OFF / eye.pixels);
  }
  let size = 0;
  for (let i = m; i < m + 12; i += 4) size = Math.max(size, models[i] * models[i] + models[i + 1] * models[i + 1] + models[i + 2] * models[i + 2]);
  fine /= Math.sqrt(size);

  let level = Math.min(levels[slot], errors.length - 1);
  while (level > 0 && errors[level] > fine) level--;
  while (level + 1 < errors.length && errors[level + 1] < fine * SURE) level++;
  levels[slot] = level;
  copies[level]++;
  return versions.picked++ === 0;
}

export const countTriangles = ({ ibo, indexCount, vertCount }: GpuMesh): number => (ibo ? indexCount : vertCount) / 3;

/** Settle what is drawn for each version, once one is picked for every entity: those too few to be worth it go along with a finer one that is drawn. */
export function settleVersions(versions: MeshVersions): void {
  const { meshes, copies, drawn } = versions;
  versions.picked = 0;
  let along = 0;
  for (let level = meshes.length - 1; level >= 0; level--) {
    drawn[level] = level;
    along += copies[level];
    copies[level] = 0;
    if (along === 0) continue;
    let finer = level - 1;
    while (finer >= 0 && copies[finer] === 0) finer--;
    if (finer >= 0 && along * (countTriangles(meshes[finer]) - countTriangles(meshes[level])) < WORTH_DRAWING) drawn[level] = finer;
    else along = 0;
  }
  // One that goes along with another may be one of several that do
  for (let level = 1; level < drawn.length; level++) drawn[level] = drawn[drawn[level]];
}

let _last: Promise<unknown> = Promise.resolve();
let _asked = 0, _worker = typeof Worker !== "undefined";

/** Make the simpler versions of a mesh once those asked for before are made. Gives null if it isn't `needed` anymore by then. */
export function simplify(mesh: Geometry, needed: () => boolean): Promise<Level[] | null> {
  const made = _last.then(() => needed() ? makeSimpler(mesh) : null);
  _last = made.catch(() => null);
  return made;
}

async function makeSimpler(mesh: Geometry): Promise<Level[]> {
  if (_worker) {
    try {
      return await askWorker(mesh);
    } catch (error) {
      _worker = false;
      console.warn("[GL] Simpler meshes are made on this thread, as the worker for them failed:", error);
    }
  }
  const [{ makeLevels }, { MeshoptSimplifier }] = await Promise.all([import("./simplify.js"), import("meshoptimizer/simplifier")]);
  await MeshoptSimplifier.ready;
  // Between two meshes, frames can be drawn
  await new Promise(done => setTimeout(done));
  return makeLevels(MeshoptSimplifier, mesh);
}

async function askWorker({ positions, normals, uvs, indices }: Geometry): Promise<Level[]> {
  const { url } = await import("./simplifyWorker.js");
  // Copied on their own, as they may be a part of a whole file, which would all be sent
  const copy = { positions: positions.slice(), normals: normals?.slice(), uvs: uvs?.slice(), indices: indices?.slice() };
  return new Promise((done, fail) => {
    const makeWorker = () => new Worker(url, { type: "module" }) as unknown as TaskWorkerLike;
    const job = startJob(makeWorker, "gl-simplify", `mesh${_asked++}`, null, {
      done: levels => { job.stop(IDLE_MS); done(levels as Level[]); },
      failed: why => { job.stop(); fail(new Error(why)); },
    });
    job.run(copy, Object.values(copy).flatMap(data => data ? [data.buffer] : []));
  });
}
