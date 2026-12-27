/** The cameras with a name, each of which draws what it sees into a picture that entities show as their texture. */

import { STRIDE, F_FLAGS, F_TX, FLAG_VISIBLE } from "@jexs/physics";
import type { CameraPicture, FrameTarget, GlCamera, GlInstance } from "./types.js";
import { createFBO, createSceneFBO, deleteSceneFBO } from "./postProcess.js";
import { setCameraMatrices, updateCameraFollow, viewSize } from "./camera.js";
import { inSight, makeSlotRoom, updateModel, viewPlanes } from "./entity3d.js";
import { mat4Multiply, _projM, _viewM } from "./math.js";
import { setTexture, smoothSlants } from "./textures.js";

/** The size of a camera's picture until told otherwise. */
export const PICTURE_SIZE: readonly [number, number] = [512, 512];

/** A camera as it is until told otherwise. */
export function createCamera(mode3d: boolean): GlCamera {
  return {
    size: null, x: 0, y: 0, zoom: 1, rotation: 0, follow: null,
    shake: 0, shakeDuration: 0.3, shakeDecay: 1, shakeElapsed: 0, shakeX: 0, shakeY: 0, shakeAngle: 0,
    trauma: 0, traumaDecay: 1, maxShake: 10, maxShakeAngle: 3,
    z: mode3d ? 5 : 0, ortho: false, fov: 60, near: 0.1, far: 1000, lookAt: [0, 0, 0], up: [0, 1, 0],
    pitch: 0, yaw: 0, followMode: null, followOffsetZ: 0, tpsDistance: 8, tpsHeight: 6,
  };
}

/** The canvas as what is drawn to. */
export function canvasTarget({ width, height }: HTMLCanvasElement): FrameTarget {
  return { fbo: null, width, height, transparent: false, effects: true };
}

/** Have what is drawn next be what a camera sees, fit into what is drawn to. */
export function lookThrough(inst: GlInstance, camera: GlCamera, target: FrameTarget): void {
  inst.camera = camera;
  inst.target = target;
  if (camera.size) followSmoothly(inst);

  // A 3D scene without a size of its own fills any shape
  const { width, height } = target, { fit, mode3d, store } = inst;
  let w = width, h = height;
  if ((store.virtualWidth || !mode3d) && fit !== "stretch") {
    const [vw, vh] = viewSize(inst), sx = width / vw, sy = height / vh;
    const scale = fit === "cover" ? Math.max(sx, sy) : Math.min(sx, sy);
    w = Math.round(vw * scale);
    h = Math.round(vh * scale);
  }
  inst.vpOffsetX = Math.round((width - w) / 2);
  inst.vpOffsetY = Math.round((height - h) / 2);
  inst.vpWidth = w;
  inst.vpHeight = h;
  if (!target.fbo) inst.canvasViewHeight = h * inst.pageHeight / height;
}

/** Follow an entity where it is drawn, which between two steps of the physics isn't where it is. */
function followSmoothly(inst: GlInstance): void {
  const { camera: cam, store } = inst;
  if (!cam.follow || !updateCameraFollow(inst)) return;
  const slot = store.slot(cam.follow);
  if (store.meta[slot]?.parent) return;
  const [dx, dy, dz] = [0, 1, 2].map(i => store.renderPos[slot * 3 + i] - store.data[slot * STRIDE + F_TX + i]);
  cam.x += dx;
  cam.y += dy;
  if (!inst.mode3d) return;
  cam.z += dz;
  cam.lookAt = [cam.lookAt[0] + dx, cam.lookAt[1] + dy, cam.lookAt[2] + dz];
}

/** The names of the cameras whose pictures are on something in view. */
export function findShown(inst: GlInstance): string[] {
  const { store, cameras } = inst;
  let planes: Float32Array | undefined;
  if (inst.mode3d) {
    makeSlotRoom(inst);
    setCameraMatrices(inst);
    planes = viewPlanes(mat4Multiply(_projM, _viewM));
  }
  return store.order.flatMap(slot => {
    const meta = store.meta[slot], name = meta?.textureName;
    if (!name || !cameras.has(name) || !(store.data[slot * STRIDE + F_FLAGS] & FLAG_VISIBLE)) return [];
    if (!planes) return name;
    updateModel(inst, slot);
    return meta.castShadow !== "only" && inSight(inst.spheres, slot, planes) ? name : [];
  });
}

/** The picture of a camera, made when it is first drawn and when it has another size. Entities find it among the textures. */
export function findPicture(inst: GlInstance, name: string, [width, height]: [number, number]): CameraPicture | null {
  const { gl } = inst, old = inst.pictures.get(name);
  if (old?.width === width && old.height === height) return old;
  removePicture(inst, name);

  const scene = createSceneFBO(inst, width, height), flat = createFBO(gl, width, height), shown = createFBO(gl, width, height);
  if (!scene || !flat || !shown) return null;
  gl.bindTexture(gl.TEXTURE_2D, shown.tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  smoothSlants(gl);
  // One that sees itself shows it before it is drawn
  gl.generateMipmap(gl.TEXTURE_2D);
  gl.bindTexture(gl.TEXTURE_2D, null);
  const picture = { width, height, scene, flat, shown };
  inst.pictures.set(name, picture);
  setTexture(inst, name, { tex: shown.tex, w: width, h: height, live: true });
  return picture;
}

/** Have entities show what was drawn into a picture's scene. */
export function finishPicture(gl: WebGL2RenderingContext, { width, height, scene, flat, shown }: CameraPicture): void {
  // The samples of each pixel can't become one and be turned the right way up at once
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, scene.fbo);
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, flat.fbo);
  gl.blitFramebuffer(0, 0, width, height, 0, 0, width, height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
  gl.invalidateFramebuffer(gl.READ_FRAMEBUFFER, [gl.COLOR_ATTACHMENT0, gl.DEPTH_ATTACHMENT]);
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, flat.fbo);
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, shown.fbo);
  gl.blitFramebuffer(0, 0, width, height, 0, height, width, 0, gl.COLOR_BUFFER_BIT, gl.NEAREST);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.bindTexture(gl.TEXTURE_2D, shown.tex);
  gl.generateMipmap(gl.TEXTURE_2D);
  gl.bindTexture(gl.TEXTURE_2D, null);
}

/** Let go of a camera's picture, if it has one. What showed it is left without a texture. */
export function removePicture({ gl, pictures, textures }: GlInstance, name: string): void {
  const picture = pictures.get(name);
  if (!picture) return;
  deleteSceneFBO(gl, picture.scene);
  for (const { fbo, tex } of [picture.flat, picture.shown]) {
    gl.deleteFramebuffer(fbo);
    gl.deleteTexture(tex);
  }
  pictures.delete(name);
  textures.delete(name);
}
