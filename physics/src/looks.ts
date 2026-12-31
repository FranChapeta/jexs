/**
 * What an entity looks like that its parts do too, and that a mesh may say of itself: how each is read as given.
 */

import { isObject, toBooleanValue, toVec } from "@jexs/core";
import type { EntityMeta, OutlineLook } from "./EntityStore.js";

/** An `outline` as it was given, with what was left out filled in. */
function parseOutline(v: unknown): OutlineLook | false {
  if (!isObject(v) && !toBooleanValue(v)) return false;
  const { color, width, depthTest } = isObject(v) ? v : {};
  const [red, green, blue, alpha = 1] = toVec(color ?? [1, 1, 1], [3, 4]);
  return { color: [red, green, blue, alpha], width: Number(width ?? 3), depthTest: depthTest == null || toBooleanValue(depthTest) };
}

/** A `drawDistance` as it was given. */
function parseDistance(v: unknown): NonNullable<EntityMeta["drawDistance"]> {
  if (!isObject(v)) return Number(v);
  if (v.times == null) throw new Error("A `drawDistance` that goes by size needs `times`, how many times the radius of the entity it is");
  return { times: Number(v.times), least: Number(v.least ?? 0) };
}

interface Look<K extends keyof EntityMeta> { field: K; read: (value: unknown) => EntityMeta[K] }

/** One that `null` takes away. */
const look = <K extends keyof EntityMeta>(field: K, read: (value: unknown) => EntityMeta[K]): Look<K> =>
  ({ field, read: value => value == null ? undefined as EntityMeta[K] : read(value) });
const name = (value: unknown): string | undefined => value ? String(value) : undefined;

/** By the name each is given with. */
export const LOOKS = {
  texture: look("textureName", name),
  normalMap: look("normalMap", name),
  normalScale: look("normalScale", Number),
  alphaCutoff: look("alphaCutoff", Number),
  doubleSided: look("doubleSided", toBooleanValue),
  shader: look("shader", name),
  blend: look("blend", value => name(value) as EntityMeta["blend"]),
  emissive: look("emissive", value => !!value),
  castShadow: look("castShadow", value => value === "only" ? "only" : toBooleanValue(value)),
  depthTest: look("depthTest", toBooleanValue),
  depthBias: look("depthBias", Number),
  drawDistance: look("drawDistance", parseDistance),
  outline: look("outline", parseOutline),
};

export const isLook = (key: string): key is keyof typeof LOOKS => Object.hasOwn(LOOKS, key);

/** Have an entity look as it is told in one of these. */
export function setLook(meta: EntityMeta, key: keyof typeof LOOKS, value: unknown): void {
  const { field, read } = LOOKS[key];
  Object.assign(meta, { [field]: read(value) });
}

/** An RGBA color as it was given, its alpha 1 if left out. */
export function readColor(value: unknown): [number, number, number, number] {
  const [red, green, blue, alpha = 1] = toVec(value, [3, 4]);
  return [red, green, blue, alpha];
}
