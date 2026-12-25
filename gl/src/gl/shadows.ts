/**
 * Cascaded shadow map initialization and cascade computation.
 * Extracted from GlNode.ts for modularity.
 */

import type { CreateProgram, GlInstance } from "./types.js";
import { mat4LookAt, mat4Ortho, mat4Multiply } from "./math.js";
import { SHADOW_VERT_SRC, SHADOW_FRAG_SRC, MODEL_ATTRIBS } from "./shaders.js";
import { castsShadow, drawSolids, gatherSolids, inSight, viewPlanes } from "./entity3d.js";

/** Make the maps for a resolution, and leave their framebuffer bound. */
function sizeMaps(inst: GlInstance, resolution: number): void {
  const { gl } = inst, width = resolution * 3;
  inst.shadowFbo ??= gl.createFramebuffer();
  inst.shadowTex ??= gl.createTexture();
  inst.shadowDepth ??= gl.createRenderbuffer();
  inst.shadowSize = resolution;

  gl.bindTexture(gl.TEXTURE_2D, inst.shadowTex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, resolution, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.bindTexture(gl.TEXTURE_2D, null);

  gl.bindRenderbuffer(gl.RENDERBUFFER, inst.shadowDepth);
  gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, width, resolution);

  gl.bindFramebuffer(gl.FRAMEBUFFER, inst.shadowFbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, inst.shadowTex, 0);
  gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, inst.shadowDepth);
}

function initShadow(inst: GlInstance, createProgram: CreateProgram): void {
  const { gl } = inst;
  inst.shadowClamp = gl.getExtension("EXT_depth_clamp")?.DEPTH_CLAMP_EXT;
  const define = inst.shadowClamp ? "#define DEPTH_CLAMP\n" : "";
  const sp = createProgram(gl, define + SHADOW_VERT_SRC, define + SHADOW_FRAG_SRC);
  if (sp) {
    inst.shadowProg = sp;
    inst.shadowLocs = {
      aPosition:      gl.getAttribLocation(sp, "a_position"),
      aModel:         MODEL_ATTRIBS.map(name => gl.getAttribLocation(sp, name)),
      uLightViewProj: gl.getUniformLocation(sp, "u_lightViewProj")!,
    };
  }
}

/**
 * Render the cascaded shadow depth pass of the first directional light, if it casts shadows.
 * Writes depth into the shadow atlas FBO. Restores GL state afterward, but for the viewport.
 */
export function renderShadowPass(
  inst: GlInstance, needsPost: boolean,
  clearColor: readonly [number, number, number, number], createProgram: CreateProgram,
): void {
  if (!inst.shadow) return;
  if (!inst.shadowProg) initShadow(inst, createProgram);
  if (!inst.shadowLocs) return;

  const gl = inst.gl;
  const casters = computeShadowCascades(inst);
  const res = inst.shadow.resolution;

  if (inst.shadowSize !== res) sizeMaps(inst, res);
  gl.bindFramebuffer(gl.FRAMEBUFFER, inst.shadowFbo);
  gl.viewport(0, 0, res * 3, res);
  gl.clearColor(1, 1, 1, 1);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  gl.enable(gl.DEPTH_TEST);
  gl.disable(gl.BLEND); // depth is packed into all four channels, alpha included
  if (inst.shadowClamp) gl.enable(inst.shadowClamp);

  const { spheres, store } = inst;
  /** Which cascades a slot may cast a shadow in that is seen, a bit each. */
  const findCascades = (slot: number) => {
    if (!castsShadow(store.meta[slot])) return 0;
    let found = 0;
    for (let c = 0; c < 3; c++) if (inSight(spheres, slot, casters[c])) found |= 1 << c;
    return found;
  };

  const solids = gatherSolids(inst, findCascades);
  gl.useProgram(inst.shadowProg);

  for (let cascade = 0; cascade < 3; cascade++) {
    gl.viewport(cascade * res, 0, res, res);
    gl.uniformMatrix4fv(inst.shadowLocs.uLightViewProj, false, inst.shadowLightVP, cascade * 16, 16);

    drawSolids(inst, solids, cascade, inst.shadowLocs.aPosition, inst.shadowLocs.aModel);
  }

  // Restore state
  if (inst.shadowClamp) gl.disable(inst.shadowClamp);
  gl.enable(gl.BLEND);
  gl.bindFramebuffer(gl.FRAMEBUFFER, needsPost ? inst.fboScene : null);
  gl.clearColor(clearColor[0], clearColor[1], clearColor[2], clearColor[3]);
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
  const halfView = inst.ortho ? cam.fov / 2 : Math.tan(cam.fov * Math.PI / 360);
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
    const hh = inst.ortho ? halfView : z * halfView, hw = hh * aspect;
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

/**
 * The planes around what may cast a shadow on a part of the view: those around what the light's
 * matrix shows, but for the one nearest the light, as what is beyond it casts one too, and those
 * along the light around the part's outline as the light sees it, `margin` further out.
 */
function casterPlanes(lightVP: Float32Array, corners: number[], margin: number): Float32Array {
  const box = viewPlanes(lightVP), planes = [...box.subarray(0, 16), ...box.subarray(20)];
  // Two of the box's planes face right and up across the light
  const [rx, ry, rz] = box, [ux, uy, uz] = box.subarray(8);
  const points: [number, number][] = [];
  for (let i = 0; i < corners.length; i += 3) {
    const x = corners[i], y = corners[i + 1], z = corners[i + 2];
    points.push([rx * x + ry * y + rz * z, ux * x + uy * y + uz * z]);
  }
  for (const [ax, ay] of points) {
    for (const [bx, by] of points) {
      const length = Math.hypot(bx - ax, by - ay);
      if (length < margin * 0.001) continue;
      // A line between two corners is part of the outline when all the others are on its left
      const nx = (ay - by) / length, ny = (bx - ax) / length;
      if (points.some(([x, y]) => nx * (x - ax) + ny * (y - ay) < margin * -0.001)) continue;
      planes.push(nx * rx + ny * ux, nx * ry + ny * uy, nx * rz + ny * uz, margin - nx * ax - ny * ay);
    }
  }
  return new Float32Array(planes);
}
