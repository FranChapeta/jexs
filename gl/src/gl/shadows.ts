/**
 * Cascaded shadow map initialization and cascade computation.
 */

import type { GlInstance } from "./types.js";
import { mat4LookAt, mat4Ortho, mat4Multiply } from "./math.js";
import { CLAMPED_DEPTH_FRAG_SRC, CLAMPED_DEPTH_VERT_SRC } from "./shaders.js";
import { DepthPrograms, createDepthMap } from "./depthPass.js";
import { DrawnPart, drawParts } from "./depthMaps.js";
import { viewPlanes } from "./entity3d.js";

/** Make the maps for a resolution, and leave their framebuffer bound. */
function sizeMaps(inst: GlInstance, resolution: number): void {
  const { gl } = inst;
  gl.deleteTexture(inst.shadowTex);
  // Read as they are, since the shader spreads its reads by itself
  inst.shadowTex = createDepthMap(gl, resolution * 3, resolution, gl.NEAREST);
  inst.shadowSize = resolution;
  inst.shadowDrawn = [new DrawnPart(), new DrawnPart(), new DrawnPart()];
  gl.bindTexture(gl.TEXTURE_2D, null);

  inst.shadowFbo ??= gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, inst.shadowFbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, inst.shadowTex, 0);
  gl.drawBuffers([gl.NONE]);
}

/** What is nearer the light than a map goes back casts its shadow too, so it must not be cut off there: the card sees to that, or the shaders do. */
function findPrograms(inst: GlInstance): DepthPrograms {
  const { gl } = inst;
  if (inst.clampedPrograms) return inst.clampedPrograms;
  inst.shadowClamp ??= gl.getExtension("EXT_depth_clamp")?.DEPTH_CLAMP_EXT;
  if (inst.shadowClamp) return inst.depthPrograms;
  return inst.clampedPrograms = new DepthPrograms(gl, CLAMPED_DEPTH_VERT_SRC, CLAMPED_DEPTH_FRAG_SRC, ["u_viewProjection"]);
}

/**
 * Render the cascaded shadow depth pass of the first directional light, if it casts shadows.
 * Writes depth into the shadow atlas FBO. Restores GL state afterward, but for the viewport.
 */
export function renderShadowPass(inst: GlInstance): void {
  if (!inst.shadow) return;
  const { gl } = inst, programs = findPrograms(inst);
  const casters = computeShadowCascades(inst);
  const res = inst.shadow.resolution;

  if (inst.shadowSize !== res) sizeMaps(inst, res);
  gl.bindFramebuffer(gl.FRAMEBUFFER, inst.shadowFbo);
  if (inst.shadowClamp) gl.enable(inst.shadowClamp);
  drawParts(inst, programs, casters.map((planes, cascade) => ({
    view: inst.shadowLightVP.subarray(cascade * 16, cascade * 16 + 16), planes, x: cascade * res, y: 0, size: res, drawn: inst.shadowDrawn[cascade],
  })), inst.shadowDrawn);

  // Restore state
  if (inst.shadowClamp) gl.disable(inst.shadowClamp);
  gl.bindFramebuffer(gl.FRAMEBUFFER, inst.drawnTo);
}

/** Work out how far each cascade goes and its light matrix. Gives the planes around what may cast a shadow seen in each. */
export function computeShadowCascades(inst: GlInstance): Float32Array[] {
  if (!inst.shadow) return [];
  const { resolution, softness } = inst.shadow;
  const cam = inst.camera;
  const near = cam.near;
  const far = Math.min(cam.far, inst.shadow.far);
  const aspect = inst.vpWidth / inst.vpHeight;
  // Half the height of the view, at any distance in ortho and at a distance of 1 in perspective.
  const halfView = cam.ortho ? cam.fov / 2 : Math.tan(cam.fov * Math.PI / 360);
  const ld = inst.lights.sunDirs;

  const ex = cam.x + cam.shakeX, ey = cam.y + cam.shakeY, ez = cam.z;
  const la = cam.lookAt;
  let fx = la[0] - ex, fy = la[1] - ey, fz = la[2] - ez;
  const fl = Math.sqrt(fx * fx + fy * fy + fz * fz) || 1;
  fx /= fl; fy /= fl; fz /= fl;
  const up = cam.up;
  let rx = fy * up[2] - fz * up[1], ry = fz * up[0] - fx * up[2], rz = fx * up[1] - fy * up[0];
  const rl = Math.sqrt(rx * rx + ry * ry + rz * rz) || 1;
  rx /= rl; ry /= rl; rz /= rl;
  const ux = ry * fz - rz * fy, uy = rz * fx - rx * fz, uz = rx * fy - ry * fx;

  const splits = inst.shadowCascadeSplits;
  for (let i = 0; i < 3; i++) {
    const p = (i + 1) / 3;
    splits[i] = 0.5 * (near * Math.pow(far / near, p)) + 0.5 * (near + (far - near) * p);
  }

  /** The corners of what is seen from one distance to another. */
  const findCorners = (from: number, to: number): number[] => [from, to].flatMap(z => {
    const hh = cam.ortho ? halfView : z * halfView, hw = hh * aspect;
    return [[-1, -1], [-1, 1], [1, -1], [1, 1]].flatMap(([sx, sy]) => [
      ex + fx * z + rx * hw * sx + ux * hh * sy,
      ey + fy * z + ry * hw * sx + uy * hh * sy,
      ez + fz * z + rz * hw * sx + uz * hh * sy,
    ]);
  });

  return [0, 1, 2].map(c => {
    const cNear = c === 0 ? near : splits[c - 1];
    const cFar = splits[c];
    const corners = findCorners(cNear, cFar);
    const middle = (cNear + cFar) / 2;
    const scx = ex + fx * middle, scy = ey + fy * middle, scz = ez + fz * middle;

    let maxR2 = 0;
    for (let j = 0; j < 24; j += 3) {
      const dx = corners[j] - scx, dy = corners[j + 1] - scy, dz = corners[j + 2] - scz;
      maxR2 = Math.max(maxR2, dx * dx + dy * dy + dz * dz);
    }
    const radius = Math.ceil(Math.sqrt(maxR2) * 16) / 16;

    // Far enough back that what the cascade shows ends where its depth does, leaving the rest for what stands before it
    const back = radius * 3;
    const lp = [scx - ld[0] * back, scy - ld[1] * back, scz - ld[2] * back];
    // A light along y needs another axis to be up.
    const lv = mat4LookAt(lp, [scx, scy, scz], ld[0] || ld[2] ? [0, 1, 0] : [0, 0, 1]);
    const lo = mat4Ortho(-radius, radius, -radius, radius, 0.1, radius * 4);
    const lvp = mat4Multiply(lo, lv);

    // Moved by whole texels only, or the edges of shadows would shimmer as the camera moves. The map is 2 across
    const texel = 2 / resolution;
    lvp[12] = Math.round(lvp[12] / texel) * texel;
    lvp[13] = Math.round(lvp[13] / texel) * texel;

    inst.shadowLightVP.set(lvp, c * 16);
    // The last one is read as far as its map goes, which is within four times its radius
    const seen = c === 2 ? findCorners(cNear, middle + radius * 4) : corners;
    // The shader moves a point by as far as it reads around it, 1.25 times its softness, so it reads twice that away at most
    return casterPlanes(lvp, seen, radius * texel * (softness * (1 + c * 0.5) * 2.5 + 2));
  });
}

/** Where the corners of a part of the view are as the light sees them. */
const _across = new Float64Array(8), _along = new Float64Array(8);

/**
 * The planes around what may cast a shadow on a part of the view: those around what the light's
 * matrix shows, but for the one nearest the light, as what is beyond it casts one too, and those
 * along the light around the part's outline as the light sees it, `margin` further out.
 */
function casterPlanes(lightVP: Float32Array, corners: number[], margin: number): Float32Array {
  const box = viewPlanes(lightVP), planes = [...box.subarray(0, 16), ...box.subarray(20)];
  // Two of the box's planes face right and up across the light
  const [rx, ry, rz] = box, [ux, uy, uz] = box.subarray(8);
  const count = corners.length / 3;
  for (let i = 0; i < count; i++) {
    const x = corners[i * 3], y = corners[i * 3 + 1], z = corners[i * 3 + 2];
    _across[i] = rx * x + ry * y + rz * z;
    _along[i] = ux * x + uy * y + uz * z;
  }
  for (let i = 0; i < count; i++) {
    for (let j = 0; j < count; j++) {
      const ax = _across[i], ay = _along[i], dx = _across[j] - ax, dy = _along[j] - ay, length = Math.sqrt(dx * dx + dy * dy);
      if (length < margin * 0.001) continue;
      // A line between two corners is part of the outline when all the others are on its left
      const nx = -dy / length, ny = dx / length;
      let isOutline = true;
      for (let k = 0; k < count && isOutline; k++) isOutline = nx * (_across[k] - ax) + ny * (_along[k] - ay) >= margin * -0.001;
      if (!isOutline) continue;
      planes.push(nx * rx + ny * ux, nx * ry + ny * uy, nx * rz + ny * uz, margin - nx * ax - ny * ay);
    }
  }
  return new Float32Array(planes);
}
