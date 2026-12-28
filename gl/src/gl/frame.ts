/** What is drawn in a frame, in order. */

import type { GlInstance } from "./types.js";
import type { Pass } from "./passTimer.js";
import { setCameraMatrices, viewSize } from "./camera.js";
import { playFrames } from "./frameAnimation.js";
import { collectLights } from "./lightCells.js";
import { renderLightShadows } from "./lightShadows.js";
import { ANIMATED, OUTLINED } from "./looks.js";
import { drawOutlines, findOutlined } from "./outlines.js";
import { renderGpuParticles } from "./particleSystem.js";
import { applyPostProcessing, ensureFBOs, hasEffects } from "./postProcess.js";
import { createProgram } from "./program.js";
import { renderShadowPass } from "./shadows.js";
import { hasSky } from "./skybox.js";

/** Draw the scene as `inst.camera` sees it into `inst.target`, with what moves on its own `delta` seconds further. What entities look like is known. */
export function drawFrame(inst: GlInstance, delta: number): void {
  const { gl, store, target, camera: cam, mode3d, scenePass: scene } = inst;
  inst.dirty = false;

  /** Have the time the card takes from here on count for a pass, when that is measured. */
  const time = (pass: Pass) => inst.passTimer?.start(cam.size ? "Cameras" : pass);
  time("Scene");

  const { width, height, transparent } = target, [red, green, blue, alpha] = inst.clearColor;
  // Nothing is behind the picture of a camera to be seen through it, nor behind a sky
  const isSolid = !target.effects || (mode3d && hasSky(inst));
  const clearColor: GlInstance["clearColor"] = transparent ? [0, 0, 0, 0] : [red, green, blue, isSolid ? 1 : alpha];

  const outlined = scene && target.effects && inst.looks.all & OUTLINED ? findOutlined(store) : [];
  const needsPost = target.effects && (target.fbo !== null || hasEffects(inst) || outlined.length > 0) && ensureFBOs(inst, createProgram);
  inst.drawnTo = needsPost && inst.fboScene ? inst.fboScene.fbo : target.fbo;
  gl.bindFramebuffer(gl.FRAMEBUFFER, inst.drawnTo);
  gl.viewport(0, 0, width, height);
  gl.clearColor(...clearColor);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

  // In 3D only the few that are drawn by their z are sorted, by the pass that draws them
  if (scene) setCameraMatrices(inst);
  else if (store.zDirty) store.sortByZ();
  inst.rowTable.face(inst);

  const useView = () => gl.viewport(inst.vpOffsetX, height - inst.vpOffsetY - inst.vpHeight, inst.vpWidth, inst.vpHeight), [vw, vh] = viewSize(inst);
  if (!scene) {
    useView();
    inst.flatPass.drawScene(vw, vh, delta);
  } else {
    preparePasses(inst, new Set(outlined.flatMap(({ slots }) => [...slots])), delta, time);
    // The passes before it draw to viewports of their own
    useView();
    scene.open();
    scene.drawScene(!transparent && hasSky(inst));
    if (inst.gpuParticles.size > 0) time("Particles");
    inst.metricsDrawCalls += renderGpuParticles(inst, gl, cam.x + cam.shakeX, cam.y + cam.shakeY, cam.z, delta);
    inst.metricsDrawCalls += drawOutlines(inst, outlined.filter(({ over }) => !over), createProgram);
    time("Scene");
    if (scene.drawOver()) {
      inst.metricsDrawCalls += drawOutlines(inst, outlined.filter(({ over }) => over), createProgram);
      time("Scene");
    }

    // What is on the screen isn't in the scene that another camera sees
    if (scene.texts.length > 0 && !cam.size) {
      gl.disable(gl.DEPTH_TEST);
      inst.flatPass.drawTexts(scene.texts, vw, vh);
      gl.enable(gl.DEPTH_TEST);
    }
  }

  if (needsPost) {
    time("Effects");
    gl.viewport(0, 0, width, height);
    gl.disable(gl.DEPTH_TEST);
    inst.metricsDrawCalls += applyPostProcessing(inst, width, height);
  }
}

/** Find what is in view in 3D, all of `kept` with it, and draw the shadows and the occlusion that the scene is drawn with. */
function preparePasses(inst: GlInstance, kept: Set<number>, delta: number, time: (pass: Pass) => void): void {
  const { gl, store, looks, distances, rowTable, target } = inst;
  inst.depthPrograms.finishReady();
  inst.clampedPrograms?.finishReady();
  looks.turn();
  looks.findInView();
  if (looks.all & ANIMATED) {
    for (let slot = 0; slot < store.count; slot++) if (looks.kinds[slot] & ANIMATED && distances[slot] !== Infinity) playFrames(inst, slot, delta);
  }
  rowTable.upload(store);

  // The picture of a camera has too few pixels to be worth it, and a snapshot is of this very moment
  if (inst.culling && !inst.camera.size && !target.fbo) {
    time("Culling");
    if (inst.culling.run(kept)) gl.bindFramebuffer(gl.FRAMEBUFFER, inst.drawnTo);
    time("Scene");
  }
  collectLights(inst);
  if (inst.shadow || inst.lights.shadows.used.length > 0) time("Shadows");
  renderShadowPass(inst);
  renderLightShadows(inst);
  if (inst.ssao && inst.ssaoPass && target.effects) {
    time("SSAO");
    inst.ssaoPass.render();
  }
  time("Scene");
}
