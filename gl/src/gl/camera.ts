/**
 * Camera follow and shake logic.
 */

import type { GlCamera, GlInstance } from "./types.js";
import { STRIDE } from "@jexs/physics";
import { readPlace } from "./entity3d.js";
import { mat4LookAt, mat4Ortho, mat4Perspective } from "./math.js";

const DEG2RAD = Math.PI / 180;

/** How wide and tall what the camera shows is in 2D, in the space entities are placed in. */
export function viewSize({ camera, pageWidth, pageHeight, store }: GlInstance): [number, number] {
  return camera.size ?? [store.virtualWidth || pageWidth, store.virtualHeight || pageHeight];
}

/** Set `_projM` and `_viewM` to what the 3D camera sees, shake included. */
export function setCameraMatrices(inst: GlInstance): void {
  const cam = inst.camera, aspect = inst.vpWidth / inst.vpHeight;
  if (cam.ortho) {
    const halfH = cam.fov / 2, halfW = halfH * aspect;
    mat4Ortho(-halfW, halfW, -halfH, halfH, cam.near, cam.far);
  } else {
    mat4Perspective(cam.fov, aspect, cam.near, cam.far);
  }
  mat4LookAt([cam.x + cam.shakeX, cam.y + cam.shakeY, cam.z], cam.lookAt, cam.up);
}

/**
 * Update camera position to follow the target entity, where that is drawn: between two steps of the physics.
 * Returns true if camera moved (dirty).
 */
export function updateCameraFollow(inst: GlInstance): boolean {
  const { camera: cam, store } = inst;
  if (!cam.follow) return false;

  const slot = store.slot(cam.follow);
  if (slot === -1) return false;

  // The center of its box, so a body turning about its middle turns about the camera
  const box = store.getBox(slot), drawn = readPlace(store, slot);
  const [x, y, z] = [0, 1, 2].map(k => box[k] + box[k + 3] / 2 + drawn[k] - store.rows[slot * STRIDE + k]);
  if (!inst.mode3d) {
    const [vw, vh] = viewSize(inst);
    cam.x = x - vw / 2;
    cam.y = y - vh / 2;
  } else if (cam.followMode) {
    const up = unitUp(cam), way = lookWay(cam, up), distance = cam.followMode === "tps" ? cam.followDistance : 0;
    const at = [x, y, z].map((v, k) => v + up[k] * cam.followHeight);
    [cam.x, cam.y, cam.z] = at.map((v, k) => v - way[k] * distance);
    cam.lookAt = [at[0] + way[0], at[1] + way[1], at[2] + way[2]];
  } else {
    // It stays as far from the entity as it was
    const [fromX, fromY, fromZ] = cam.lookAt;
    cam.x += x - fromX;
    cam.y += y - fromY;
    cam.z += z - fromZ;
    cam.lookAt = [x, y, z];
  }
  return true;
}

function unitUp({ up }: GlCamera): number[] {
  const length = Math.hypot(...up);
  return length === 0 ? [0, 1, 0] : up.map(v => v / length);
}

/**
 * The way a camera with a `followMode` looks, as a unit vector. With neither pitch nor yaw it is level, with x to its
 * right: along -z where y is up, and along y where z is. Yaw turns it to the right, and pitch down.
 */
function lookWay({ pitch, yaw, followMode }: GlCamera, up: number[]): number[] {
  const [, uy, uz] = up, length = Math.hypot(uy, uz);
  const ahead = length === 0 ? [0, 0, -1] : [0, uz / length, -uy / length];
  const right = [ahead[1] * up[2] - ahead[2] * up[1], ahead[2] * up[0] - ahead[0] * up[2], ahead[0] * up[1] - ahead[1] * up[0]];
  // Straight up or down, nothing would say which way the picture is turned
  const down = Math.max(-89, Math.min(89, pitch ?? (followMode === "tps" ? 30 : 0))) * DEG2RAD, turn = yaw * DEG2RAD;
  return ahead.map((v, k) => Math.cos(down) * (Math.cos(turn) * v + Math.sin(turn) * right[k]) - Math.sin(down) * up[k]);
}

/**
 * Update camera shake (legacy duration-based + trauma Vlambeer-style).
 * Returns true if shake is active (dirty).
 */
export function updateCameraShake(cam: GlCamera, delta: number): boolean {
  let dirty = false;
  cam.shakeAngle = 0;

  // Legacy duration-based shake
  if (cam.shake > 0) {
    cam.shakeElapsed += delta;
    if (cam.shakeElapsed >= cam.shakeDuration) {
      cam.shake = 0;
      cam.shakeX = 0;
      cam.shakeY = 0;
    } else {
      const t = 1 - Math.pow(cam.shakeElapsed / cam.shakeDuration, cam.shakeDecay);
      cam.shakeX = (Math.random() * 2 - 1) * cam.shake * t;
      cam.shakeY = (Math.random() * 2 - 1) * cam.shake * t;
    }
    dirty = true;
  }

  // Trauma shake (Vlambeer-style): offset = maxShake * trauma^2
  if (cam.trauma > 0) {
    cam.trauma = Math.max(0, cam.trauma - cam.traumaDecay * delta);
    const t2 = cam.trauma * cam.trauma;
    cam.shakeX += (Math.random() * 2 - 1) * cam.maxShake * t2;
    cam.shakeY += (Math.random() * 2 - 1) * cam.maxShake * t2;
    cam.shakeAngle = (Math.random() * 2 - 1) * cam.maxShakeAngle * t2;
    dirty = true;
  }

  return dirty;
}
