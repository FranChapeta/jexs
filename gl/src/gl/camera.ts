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

  // The center of the box collision reads in x/y, so a body turning about its middle turns about the camera
  const box = store.getBox(slot), drawn = readPlace(store, slot);
  const [x, y, ez] = [0, 1, 2].map(k => box[k] + drawn[k] - store.rows[slot * STRIDE + k]), [, , , w, h, entityH] = box;
  if (inst.mode3d) {
    // ez: entity bottom Z (followOffsetZ is relative to this)
    const cx = x + w / 2;
    const cy = y + h / 2;

    if (cam.followMode === "fps") {
      // FPS: camera at entity + offset, lookAt forward along pitch/yaw
      const camZ = ez + cam.followOffsetZ;
      cam.x = cx;
      cam.y = cy;
      cam.z = camZ;
      const pitchRad = cam.pitch * DEG2RAD, yawRad = cam.yaw * DEG2RAD;
      const cp = Math.cos(pitchRad), sp = Math.sin(pitchRad);
      const sy = Math.sin(yawRad), cy2 = Math.cos(yawRad);
      cam.lookAt[0] = cx + cp * sy;
      cam.lookAt[1] = cy + cp * cy2;
      cam.lookAt[2] = camZ - sp;
    } else if (cam.followMode === "tps") {
      // TPS: camera behind and above entity, looking at upper body
      const yawRad = cam.yaw * DEG2RAD;
      const sy = Math.sin(yawRad), cy2 = Math.cos(yawRad);
      cam.x = cx - sy * cam.tpsDistance;
      cam.y = cy - cy2 * cam.tpsDistance;
      cam.z = ez + cam.tpsHeight;
      cam.lookAt[0] = cx;
      cam.lookAt[1] = cy;
      cam.lookAt[2] = ez + entityH * 0.7;
    } else {
      // Default 3D follow: track entity center, maintain relative offset
      const cz = ez + entityH / 2;
      const la = cam.lookAt;
      const dx = cx - la[0], dy = cy - la[1], dz = cz - la[2];
      la[0] = cx; la[1] = cy; la[2] = cz;
      cam.x += dx;
      cam.y += dy;
      cam.z += dz;
    }
  } else {
    const [vw, vh] = viewSize(inst);
    cam.x = x + w / 2 - vw / 2;
    cam.y = y + h / 2 - vh / 2;
  }
  return true;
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
