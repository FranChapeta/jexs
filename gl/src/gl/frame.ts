/** What is drawn in a frame, in order. */

import {
  STRIDE, F_SX, F_SY, F_FLAGS, F_U, F_V, F_UW, F_UH, FLAG_VISIBLE, DIRTY_TEXT, type EntityMeta, type EntityStore,
} from "@jexs/physics";
import type { GlInstance } from "./types.js";
import type { Pass } from "./passTimer.js";
import { viewSize } from "./camera.js";
import { placeModels, updateModel } from "./entity3d.js";
import { FlatPass } from "./flatPass.js";
import { collectLights } from "./lightCells.js";
import { renderLightShadows } from "./lightShadows.js";
import { entityTextLayout } from "./msdfText.js";
import { drawOutlines, findOutlined } from "./outlines.js";
import { renderGpuParticles } from "./particleSystem.js";
import { applyPostProcessing, ensureFBOs, hasEffects } from "./postProcess.js";
import { createProgram } from "./program.js";
import { renderShadowPass } from "./shadows.js";
import { hasSky } from "./skybox.js";
import { renderTextTexture } from "./textRendering.js";
import { createTexture } from "./textures.js";

/** Draw the scene as `inst.camera` sees it into `inst.target`, with what moves on its own `delta` seconds further. */
export function drawFrame(inst: GlInstance, delta: number): void {
  const { gl, store, target, camera: cam, mode3d } = inst;
  inst.dirty = false;

  /** Have the time the card takes from here on count for a pass, when that is measured. */
  const time = (pass: Pass) => inst.passTimer?.start(cam.size ? "Cameras" : pass);
  time("Scene");

  const { width, height, transparent } = target, [red, green, blue, alpha] = inst.clearColor;
  // Nothing is behind the picture of a camera to be seen through it, nor behind a sky
  const isSolid = !target.effects || (mode3d && hasSky(inst));
  const clearColor: GlInstance["clearColor"] = transparent ? [0, 0, 0, 0] : [red, green, blue, isSolid ? 1 : alpha];
  const [vw, vh] = viewSize(inst);

  const outlined = mode3d && target.effects ? findOutlined(store) : [];
  const needsPost = target.effects && (target.fbo !== null || hasEffects(inst) || outlined.length > 0) && ensureFBOs(inst, createProgram);
  inst.drawnTo = needsPost && inst.fboScene ? inst.fboScene.fbo : target.fbo;
  gl.bindFramebuffer(gl.FRAMEBUFFER, inst.drawnTo);
  gl.viewport(0, 0, width, height);
  gl.clearColor(...clearColor);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

  if (store.zDirty) store.sortByZ();

  if (mode3d) {
    inst.depthPrograms.finishReady();
    placeModels(inst);
    // The picture of a camera has too few pixels to be worth it, and a snapshot is of this very moment
    if (inst.culling && !cam.size && !target.fbo) {
      time("Culling");
      if (inst.culling.run(new Set(outlined.flatMap(({ slots }) => [...slots])))) gl.bindFramebuffer(gl.FRAMEBUFFER, inst.drawnTo);
      time("Scene");
    }
    collectLights(inst);
    inst.casters.known = undefined;
    if (inst.shadow || inst.lights.shadows.used.length > 0) time("Shadows");
    renderShadowPass(inst);
    renderLightShadows(inst);
    if (inst.ssao && inst.ssaoPass && target.effects) {
      time("SSAO");
      inst.ssaoPass.render();
    }
    time("Scene");
  }

  // The passes above draw to viewports of their own
  gl.viewport(inst.vpOffsetX, height - inst.vpOffsetY - inst.vpHeight, inst.vpWidth, inst.vpHeight);
  const flat = inst.flatPass ??= new FlatPass(inst), scene = inst.scenePass;
  scene?.open();
  flat.open(vw, vh);
  if (!scene) flat.drawGround();

  /** MSDF text is over the whole scene in 3D. */
  const texts: number[] = [];
  for (const slot of store.order) {
    if (scene ? inst.distances[slot] === Infinity : !(store.data[slot * STRIDE + F_FLAGS] & FLAG_VISIBLE)) continue;
    const meta = store.meta[slot];
    if (!meta || meta.type === "pivot" || meta.model) continue;
    const pinned = !scene && store.isPinned(slot);
    // What is on the screen isn't in the scene that another camera sees
    if (cam.size && (pinned || (scene && meta.text?.msdf))) continue;
    // New text has another size, which may bring it into view
    if (meta.dirty & DIRTY_TEXT && meta.text) {
      measureText(inst, slot, meta, meta.text);
      if (scene) updateModel(inst, slot);
    }
    if (!scene && !flat.isInView(slot, meta, pinned)) continue;
    if (meta.type === "light") continue;
    if (meta.anim) {
      playFrames(store, slot, meta, meta.anim, delta);
      inst.playing ||= !!meta.anim;
    }
    meta.dirty = 0;

    if (meta.text?.msdf) {
      if (scene) texts.push(slot);
      else flat.addText(slot, meta);
    } else if (scene) scene.add(slot, meta);
    else flat.add(slot, meta, pinned);
  }
  flat.flush();

  if (scene) {
    scene.drawScene(!transparent && hasSky(inst));
    if (inst.gpuParticles.size > 0) time("Particles");
    inst.metricsDrawCalls += renderGpuParticles(inst, gl, cam.x + cam.shakeX, cam.y + cam.shakeY, cam.z, delta);
    inst.metricsDrawCalls += drawOutlines(inst, outlined.filter(({ over }) => !over), createProgram);
    time("Scene");
    if (scene.drawOver()) {
      inst.metricsDrawCalls += drawOutlines(inst, outlined.filter(({ over }) => over), createProgram);
      time("Scene");
    }

    gl.disable(gl.DEPTH_TEST);
    for (const slot of texts) flat.addText(slot, store.meta[slot]!);
    flat.flush();
    gl.enable(gl.DEPTH_TEST);
  }

  if (needsPost) {
    time("Effects");
    gl.viewport(0, 0, width, height);
    gl.disable(gl.DEPTH_TEST);
    inst.metricsDrawCalls += applyPostProcessing(inst, width, height);
  }
}

/** Give an entity the size of its new text, drawing it first unless it is MSDF text. */
function measureText(inst: GlInstance, slot: number, meta: EntityMeta, text: NonNullable<EntityMeta["text"]>): void {
  const { store } = inst, d = store.data, b = slot * STRIDE;
  const { msdf } = text, font = msdf && inst.msdfFonts.get(msdf.font);
  if (font) {
    const { width, height } = entityTextLayout(text, font.font, msdf.size);
    d[b + F_SX] = width;
    d[b + F_SY] = height;
  } else {
    renderTextTexture(inst, meta.id, meta, createTexture);
    const picture = inst.textures.get(meta.textureName!);
    if (picture) {
      d[b + F_SX] = picture.w;
      d[b + F_SY] = picture.h;
    }
  }
  meta.dirty &= ~DIRTY_TEXT;
  store.invalidateWorldTransform(slot);
}

/** Go on with an entity's animation, which ends with its last frame unless it loops. */
function playFrames(store: EntityStore, slot: number, meta: EntityMeta, anim: NonNullable<EntityMeta["anim"]>, delta: number): void {
  if (anim.frames.length === 0) return;
  const lasts = 1 / anim.fps;
  anim.elapsed += delta;
  if (anim.elapsed < lasts) return;
  anim.elapsed -= lasts;
  anim.current++;
  if (anim.current >= anim.frames.length) {
    if (!anim.loop) {
      meta.anim = undefined;
      return;
    }
    anim.current = 0;
  }
  const d = store.data, b = slot * STRIDE;
  [d[b + F_U], d[b + F_V], d[b + F_UW], d[b + F_UH]] = anim.frames[anim.current];
}
