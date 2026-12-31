/** How a scene is drawn, whatever camera it is seen through. */

import { isObject, toVec } from "@jexs/core";
import type { GlInstance } from "./types.js";
import { createProgram } from "./program.js";
import { SsaoPass } from "./ssao.js";

type Color = [number, number, number];

function readColor(value: unknown): Color {
  const [r, g, b] = toVec(value);
  return [r, g, b];
}

/** The numbers of an effect that is on, each its default unless told. One that is off has none. */
function readEffect<K extends string>(value: unknown, defaults: Record<K, number>): Record<K, number> | null {
  if (!value) return null;
  const effect = { ...defaults };
  if (isObject(value)) for (const key in defaults) if (value[key] != null) effect[key] = Number(value[key]);
  return effect;
}

function readSkybox(value: unknown): GlInstance["envSky"] {
  if (typeof value === "string") return { texture: value, intensity: 1, rotation: 0 };
  if (!isObject(value)) return null;
  return { texture: String(value.texture ?? ""), intensity: Number(value.intensity ?? 1), rotation: Number(value.rotation ?? 0) };
}

/** Take the settings that are given, and leave the others as they are. */
export function readSettings(inst: GlInstance, r: Readonly<Record<string, unknown>>): void {
  if (r.resolution !== undefined) inst.resolution = Number(r.resolution) || 0;
  if (r.renderScale !== undefined) inst.renderScale = Math.min(Math.max(Number(r.renderScale), 0.1), 2);
  if (r.distanceScale !== undefined) inst.distanceScale = Math.min(Math.max(Number(r.distanceScale), 0.1), 10);
  if (r.maxFps !== undefined) inst.store.maxFps = Math.max(0, Number(r.maxFps) || 0);
  if (r.ambient !== undefined) inst.ambient = Number(r.ambient);
  if (r.ambientColor !== undefined) inst.ambientColor = readColor(r.ambientColor);
  if (r.shininess !== undefined) inst.shininess = Number(r.shininess);
  if (r.skyTop !== undefined) inst.skyTop = r.skyTop === null ? null : readColor(r.skyTop);
  if (r.skyBottom !== undefined) inst.skyBottom = r.skyBottom === null ? null : readColor(r.skyBottom);
  if (r.skybox !== undefined) inst.envSky = readSkybox(r.skybox);
  if (r.fogColor !== undefined) inst.fogColor = readColor(r.fogColor);
  if (r.fogNear !== undefined) inst.fogNear = Number(r.fogNear);
  if (r.fogFar !== undefined) inst.fogFar = Number(r.fogFar);
  if (r.fxaa !== undefined) inst.fxaa = !!r.fxaa;
  if (r.bloom !== undefined) inst.bloom = readEffect(r.bloom, { threshold: 0.8, intensity: 0.5, radius: 4 });
  if (r.blur !== undefined) inst.blur = Number(r.blur) > 0 ? { radius: Number(r.blur) } : null;
  if (r.ssao !== undefined) {
    inst.ssao = readEffect(r.ssao, { radius: 0.5, bias: 0.025, intensity: 1.5 });
    if (inst.ssao && inst.mode3d) inst.ssaoPass ??= SsaoPass.create(inst, createProgram);
  }
}
