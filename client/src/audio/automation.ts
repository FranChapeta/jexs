import type { JexsPropertySchema } from "@jexs/core";
import { checkNumber, checkSiblings, describe } from "../values.js";

/** How a point is reached from the one before it. */
const CURVES = ["linear", "exponential", "step"] as const;
type Curve = typeof CURVES[number];

interface Point {
  time: number;
  value: number;
  curve: Curve;
}

/** A param's schema as a sibling and a field: a value now, or points to reach on the graph's clock. */
export function paramSchema(description: string): JexsPropertySchema {
  return { type: ["number", "array"], items: { $ref: "#/$defs/_audioPoint" }, description };
}

/**
 * What is scheduled on each param points were set on, as the browser holds it:
 * the value before the first point, and the points in time order, those set
 * again from a later time having replaced the ones from then on. Kept so the
 * value scheduled for any moment is known, as no browser tells it.
 */
interface Schedule {
  before: number;
  points: Point[];
}

const schedules = new WeakMap<AudioParam, Schedule>();

/** The value `schedule` gives at `time`: the last point reached by then, or on
 *  the way from it to the next by that one's curve. */
function valueAt({ before, points }: Schedule, time: number): number {
  let from: Point | undefined;
  let to: Point | undefined;
  for (const point of points) {
    if (point.time <= time) from = point;
    else {
      to = point;
      break;
    }
  }
  if (!from) return before;
  if (!to || to.curve === "step" || to.time === from.time) return from.value;
  const f = (time - from.time) / (to.time - from.time);
  return to.curve === "exponential" ? from.value * (to.value / from.value) ** f : from.value + (to.value - from.value) * f;
}

/**
 * Drop what was scheduled on `param` from `time` on, holding the value it had
 * reached there. A browser without `cancelAndHoldAtTime` (Firefox) only drops,
 * which cuts short a ramp under way at `time`, so that ramp is ended again
 * there by its curve, at the value `schedule` says it had reached.
 */
function cancelFrom(param: AudioParam, time: number, schedule: Schedule | undefined): void {
  if (typeof param.cancelAndHoldAtTime === "function") {
    param.cancelAndHoldAtTime(time);
    return;
  }
  param.cancelScheduledValues(time);
  const crossing = schedule?.points.find(p => p.time >= time);
  if (!schedule || !crossing || crossing.curve === "step" || !schedule.points.some(p => p.time < time)) return;
  const reached = valueAt(schedule, time);
  if (crossing.curve === "exponential") param.exponentialRampToValueAtTime(reached, time);
  else param.linearRampToValueAtTime(reached, time);
}

/** Before a value is set live: what points scheduled on `param` from `now` on
 *  is dropped, so the value set isn't overtaken by them. */
export function cancelAutomation(param: AudioParam, now: number): void {
  const schedule = schedules.get(param);
  if (!schedule) return;
  cancelFrom(param, now, schedule);
  schedules.delete(param);
}

/** `raw` as points of the param `name`, each value checked by `check`. The
 *  first may leave out its value, to start from `startAt` its time gives. */
function toPoints(name: string, raw: readonly unknown[], check: (name: string, value: unknown) => number, startAt: (time: number) => number): Point[] {
  const points: Point[] = [];
  for (const [i, item] of raw.entries()) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new Error(`$audio: \`${name}\` is a number, or a list of points like \`{ "time": 2, "value": 0.5 }\`; point ${i} is ${describe(item)}`);
    }
    const given: Record<string, unknown> = Object.fromEntries(Object.entries(item));
    checkSiblings("audio", `a point of \`${name}\``, given, ["time", "value", "curve"]);
    const time = checkNumber("audio", `${name}.${i}.time`, given.time, { min: 0 });
    if (given.value === undefined && i > 0) {
      throw new Error(`$audio: \`${name}.${i}\` needs a \`value\`; only the first point leaves it out, to start from where the param is then`);
    }
    const value = given.value === undefined ? startAt(time) : check(`${name}.${i}.value`, given.value);
    const curve = given.curve === undefined ? "linear" : CURVES.find(c => c === given.curve);
    if (!curve) {
      throw new Error(`$audio: \`${name}.${i}.curve\` is ${CURVES.map(c => `"${c}"`).join(", ")}, not ${describe(given.curve)}`);
    }
    const before = points.at(-1);
    if (before && time < before.time) {
      throw new Error(`$audio: \`${name}\`'s points go in time order; point ${i} at ${time} comes before point ${i - 1} at ${before.time}`);
    }
    if (before && curve === "exponential" && (value === 0 || before.value === 0 || Math.sign(value) !== Math.sign(before.value))) {
      throw new Error(`$audio: \`${name}.${i}\` is reached by an exponential curve, which goes between values of one sign, neither 0; for silence, curve to 0.0001`);
    }
    points.push({ time, value, curve });
  }
  return points;
}

/**
 * Schedule `raw` points on `param`, the param `name`, on its graph's clock. What
 * was scheduled from the first point's time on is dropped, holding the value it
 * had reached there, so points set again from a later time leave the earlier
 * ones be. The first point is jumped to, or without a value starts from what
 * was scheduled for its time, and each later one is reached from the one
 * before by its `curve`. No points drops what was scheduled from `now` on.
 */
export function automate(param: AudioParam, name: string, raw: readonly unknown[], now: number, check: (name: string, value: unknown) => number): void {
  const old = schedules.get(param);
  const scheduled = (time: number) => old ? valueAt(old, time) : param.value;
  const points = toPoints(name, raw, check, scheduled);
  const from = points[0]?.time ?? now;
  cancelFrom(param, from, old);
  for (const [i, point] of points.entries()) {
    if (i === 0 || point.curve === "step") param.setValueAtTime(point.value, point.time);
    else if (point.curve === "exponential") param.exponentialRampToValueAtTime(point.value, point.time);
    else param.linearRampToValueAtTime(point.value, point.time);
  }
  if (points.length === 0) {
    schedules.delete(param);
    return;
  }
  // What was scheduled before `from` stays, held there on the way to the next
  // old point as the browser holds it, so a later start reads it as it plays.
  const kept = old ? old.points.filter(p => p.time < from) : [];
  const crossing = old?.points.find(p => p.time >= from);
  const held: Point[] = old ? [{ time: from, value: scheduled(from), curve: crossing?.curve === "exponential" ? "exponential" : "linear" }] : [];
  schedules.set(param, { before: old?.before ?? param.value, points: [...kept, ...held, ...points] });
}
