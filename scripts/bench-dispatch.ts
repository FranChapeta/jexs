/**
 * What one step costs to dispatch and run, in nanoseconds: `npm run bench`.
 *
 * Each kind is measured at the margin: one `resolve` over a container holding K
 * of them, minus the same container empty, divided by K, so the entry into
 * `resolve` and the container itself drop out. The container is an array: an
 * object adds a cost per key of its own. Each figure is the median of 7 runs.
 *
 * It imports `@jexs/core`, the tsc build, so build first. Never time the
 * sources through tsx: its `keepNames` wraps every function expression in a
 * call, which inflates any closure made per step.
 */
import { createResolver, coreNodes, freezeData, Node } from "@jexs/core";

class BenchNode extends Node {
  static schema = { noop: { markdownDescription: "Returns 1, so a step costs its dispatch and nothing more." } };
  noop(): number { return 1; }
}

// `--validate all` also checks each op's output against its schema.
// `--no-compile` walks every template every time instead of compiling it once.
const validate = process.argv.includes("--validate") ? process.argv[process.argv.indexOf("--validate") + 1] : undefined;
const resolve = createResolver([...coreNodes(), new BenchNode()], {
  validate: validate === "all" ? "all" : "inputs",
  compile: !process.argv.includes("--no-compile"),
});
const context = { a: [1, 2, 3], n: 5, s: "hello", fl: "i", pair: [1, 2], ten: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], user: { profile: { name: "Ada" } } };
const K = 50;

function nsPerCall(run: () => unknown, calls: number): number {
  for (let i = 0; i < calls / 10; i++) run();
  const start = performance.now();
  for (let i = 0; i < calls; i++) run();
  return ((performance.now() - start) * 1e6) / calls;
}

function median(run: () => unknown, calls: number): number {
  const runs = Array.from({ length: 7 }, () => nsPerCall(run, calls)).sort((x, y) => x - y);
  return runs[3];
}

const kinds: Record<string, () => unknown> = {
  "a number": () => 3,
  "a literal [2, 3]": () => [2, 3],
  "a plain object { x: 1 }": () => ({ x: 1 }),
  "$noop (dispatch alone)": () => ({ $noop: true }),
  "$var \"a\"": () => ({ $var: "a" }),
  "$var \"user.profile.name\"": () => ({ $var: "user.profile.name" }),
  "$add [1, 2]": () => ({ $add: [1, 2] }),
  "$noop with $as": () => ({ $noop: true, $as: "out" }),
  "$noop with $as, dotted": () => ({ $noop: true, $as: "made.at.path" }),
  "$noop with $as, $bubble": () => ({ $noop: true, $as: "out", $bubble: true }),
  "$setVars, 1 name": () => ({ $setVars: { out: { $var: "n" } } }),
  "$setVars, 4 names": () => ({ $setVars: { o1: { $var: "n" }, o2: { $var: "n" }, o3: { $var: "n" }, o4: { $var: "n" } } }),
  "$setVars, dotted": () => ({ $setVars: { "made.at.path": { $var: "n" } } }),
  "$setVars, $bubble": () => ({ $setVars: { out: { $var: "n" } }, $bubble: true }),
  "$setVars, readonly": () => ({ $setVars: { out: { $var: "n" } }, readonly: true }),
  "$vectorAdd [[1, 2, 3], [4, 5, 6]]": () => ({ $vectorAdd: [[1, 2, 3], [4, 5, 6]] }),
  "$vectorAdd [$var, $var]": () => ({ $vectorAdd: [{ $var: "a" }, { $var: "a" }] }),
  "$upper $var": () => ({ $upper: { $var: "s" } }),
  "$gt [$var, 3]": () => ({ $gt: [{ $var: "n" }, 3] }),
  "$if $var then/else": () => ({ $if: { $var: "n" }, then: "yes", else: "no" }),
  "$if $var then/else steps": () => ({ $if: { $var: "n" }, then: { $upper: { $var: "s" } }, else: { $var: "s" } }),
  "$replace [..] all, regex, flags": () => ({ $replace: [{ $var: "s" }, "l+", "L"], all: true, regex: true, flags: "i" }),
  "$replace [..] all, regex, flags $var": () => ({ $replace: [{ $var: "s" }, "l+", "L"], all: true, regex: true, flags: { $var: "fl" } }),
  "$add $var (tuple from a variable)": () => ({ $add: { $var: "pair" } }),
  "$normalize $var (form default)": () => ({ $normalize: { $var: "s" } }),
  "$map 10 items, do $add": () => ({ $map: { $var: "ten" }, do: { $add: [{ $var: "item" }, 1] } }),
  "$tag li, class, [text, $var]": () => ({ $tag: "li", class: "row", content: ["Hello, ", { $var: "s" }] }),
};

// Frozen, as a template loaded from a file is, so it is compiled once
// (`--no-compile` walks it every time all the same).
const empty = freezeData({ v: [] });
const base = median(() => resolve(empty, context), 400_000);
console.log(`${"resolve({ v: [] }), the whole call".padEnd(36)} ${base.toFixed(0).padStart(5)} ns`);
for (const [label, make] of Object.entries(kinds)) {
  const template = freezeData({ v: Array.from({ length: K }, make) });
  const each = (median(() => resolve(template, context), 40_000) - base) / K;
  console.log(`${label.padEnd(36)} ${each.toFixed(0).padStart(5)} ns each`);
}

// A template built anew for every call, as one made at runtime would be: not
// frozen, so walked as it is. Measured with the building included.
console.log("fresh template per call:");
for (const label of ["$setVars, 1 name", "$setVars, 4 names", "$gt [$var, 3]", "$if $var then/else", "$if $var then/else steps", "$replace [..] all, regex, flags", "$tag li, class, [text, $var]"]) {
  const make = kinds[label];
  const each = (median(() => resolve({ v: Array.from({ length: K }, make) }, context), 40_000) - base) / K;
  console.log(`${label.padEnd(36)} ${each.toFixed(0).padStart(5)} ns each`);
}
resolve.destroy();
