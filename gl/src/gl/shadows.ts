/**
 * Cascaded shadow map initialization and cascade computation.
 * Extracted from GlNode.ts for modularity.
 */

import type { CreateProgram, GlInstance } from "./types.js";
import { mat4LookAt, mat4Ortho, mat4Multiply } from "./math.js";
import { SHADOW_VERT_SRC, SHADOW_FRAG_SRC, MODEL_ATTRIBS } from "./shaders.js";
import { drawSolids, gatherSolids } from "./entity3d.js";

export function initShadow(inst: GlInstance, createProgram: CreateProgram): void {
  const gl = inst.gl;
  if (!inst.shadow) return;
  const res = inst.shadow.resolution;
  const atlasW = res * 3;

  const fbo = gl.createFramebuffer();
  const tex = gl.createTexture();
  if (!fbo || !tex) return;

  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, atlasW, res, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);

  const depthBuf = gl.createRenderbuffer();
  gl.bindRenderbuffer(gl.RENDERBUFFER, depthBuf);
  gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, atlasW, res);

  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depthBuf);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.bindTexture(gl.TEXTURE_2D, null);

  inst.shadowFbo = fbo;
  inst.shadowTex = tex;

  const sp = createProgram(gl, SHADOW_VERT_SRC, SHADOW_FRAG_SRC);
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
 * Render the cascaded shadow depth pass.
 * Writes depth into the shadow atlas FBO. Restores GL state afterward, but for the viewport.
 */
export function renderShadowPass(
  inst: GlInstance, needsPost: boolean,
  clearColor: readonly [number, number, number, number],
): void {
  if (!inst.shadow || !inst.shadowFbo || !inst.shadowProg || !inst.shadowLocs) return;

  const gl = inst.gl;
  computeShadowCascades(inst);
  const res = inst.shadow.resolution;

  gl.bindFramebuffer(gl.FRAMEBUFFER, inst.shadowFbo);
  gl.viewport(0, 0, res * 3, res);
  gl.clearColor(1, 1, 1, 1);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  gl.enable(gl.DEPTH_TEST);
  gl.disable(gl.BLEND); // depth is packed into all four channels, alpha included

  const { shadowLightVP: m, spheres, store } = inst;
  // How large a unit across the light and one along it are in each cascade
  const scales = [0, 1, 2].map(c => [0, 2].map(axis => Math.hypot(m[c * 16 + axis], m[c * 16 + axis + 4], m[c * 16 + axis + 8])));
  /** Which cascades hold any of the sphere of a slot that casts a shadow, a bit each. What the others leave out they would have cut off. */
  const findCascades = (slot: number) => {
    const meta = store.meta[slot];
    if (!(meta?.castShadow ?? !meta?.emissive)) return 0;
    const s = slot * 4, x = spheres[s], y = spheres[s + 1], z = spheres[s + 2], radius = spheres[s + 3];
    let found = 0;
    for (let c = 0; c < 3; c++) {
      const o = c * 16, across = 1 + radius * scales[c][0], along = 1 + radius * scales[c][1];
      if (Math.abs(m[o] * x + m[o + 4] * y + m[o + 8] * z + m[o + 12]) > across) continue;
      if (Math.abs(m[o + 1] * x + m[o + 5] * y + m[o + 9] * z + m[o + 13]) > across) continue;
      if (Math.abs(m[o + 2] * x + m[o + 6] * y + m[o + 10] * z + m[o + 14]) > along) continue;
      found |= 1 << c;
    }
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
  gl.enable(gl.BLEND);
  gl.bindFramebuffer(gl.FRAMEBUFFER, needsPost ? inst.fboA : null);
  gl.clearColor(clearColor[0], clearColor[1], clearColor[2], clearColor[3]);
}

export function computeShadowCascades(inst: GlInstance): void {
  if (!inst.shadow) return;
  const cam = inst.camera;
  const near = cam.near;
  const far = Math.min(cam.far, inst.shadow.far);
  const aspect = inst.vpWidth / inst.vpHeight;
  // Half the height of the view, at any distance in ortho and at a distance of 1 in perspective.
  const halfView = inst.ortho ? cam.fov / 2 : Math.tan(cam.fov * Math.PI / 360);
  const ld = inst.lightDir;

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

  for (let c = 0; c < 3; c++) {
    const cNear = c === 0 ? near : splits[c - 1];
    const cFar = splits[c];

    let scx = 0, scy = 0, scz = 0;
    const corners = new Float32Array(24);
    let ci = 0;
    for (let zi = 0; zi < 2; zi++) {
      const z = zi === 0 ? cNear : cFar;
      const hh = inst.ortho ? halfView : z * halfView, hw = hh * aspect;
      for (let sx = -1; sx <= 1; sx += 2) {
        for (let sy = -1; sy <= 1; sy += 2) {
          const px = ex + fx * z + rx * hw * sx + ux * hh * sy;
          const py = ey + fy * z + ry * hw * sx + uy * hh * sy;
          const pz = ez + fz * z + rz * hw * sx + uz * hh * sy;
          corners[ci] = px; corners[ci + 1] = py; corners[ci + 2] = pz;
          scx += px; scy += py; scz += pz;
          ci += 3;
        }
      }
    }
    scx /= 8; scy /= 8; scz /= 8;

    let maxR2 = 0;
    for (let j = 0; j < 24; j += 3) {
      const dx = corners[j] - scx, dy = corners[j + 1] - scy, dz = corners[j + 2] - scz;
      maxR2 = Math.max(maxR2, dx * dx + dy * dy + dz * dz);
    }
    const radius = Math.ceil(Math.sqrt(maxR2) * 16) / 16;

    // Far enough back that what the cascade shows ends where its depth does, leaving the rest for what stands before it
    const back = radius * 3 / (Math.hypot(ld[0], ld[1], ld[2]) || 1);
    const lp = [scx - ld[0] * back, scy - ld[1] * back, scz - ld[2] * back];
    // A light along y needs another axis to be up.
    const lv = mat4LookAt(lp, [scx, scy, scz], ld[0] || ld[2] ? [0, 1, 0] : [0, 0, 1]);
    const lo = mat4Ortho(-radius, radius, -radius, radius, 0.1, radius * 4);
    const lvp = mat4Multiply(lo, lv);

    const res = inst.shadow!.resolution;
    const worldPerTexel = (radius * 2) / res;
    lvp[12] = Math.round(lvp[12] / worldPerTexel) * worldPerTexel;
    lvp[13] = Math.round(lvp[13] / worldPerTexel) * worldPerTexel;

    inst.shadowLightVP.set(lvp, c * 16);
  }
}
