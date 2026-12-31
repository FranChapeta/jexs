/**
 * What a physics step costs, in milliseconds: `npm run bench:physics`.
 *
 * Each scene is stepped until it is as busy as it gets, then timed. The hash is
 * of everything the store holds at the end, so a change that only makes it
 * faster leaves every hash as it was. Name scenes to run only those:
 * `npm run bench:physics -- boxes rays`.
 *
 * It imports the tsc build, so build first. Never time the sources through tsx:
 * its `keepNames` wraps every function expression in a call.
 */
import { EntityStore, MOTION, STRIDE, physicsStep, raycastBodies, raycastStore, type Constraint, type EntityType, type PhysicsConfig } from "@jexs/physics";

/** The same numbers in every run. */
let seed = 7;
const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;

type Vec = [number, number, number];

interface Scene {
  gravity?: PhysicsConfig["gravity"];
  bounds?: PhysicsConfig["bounds"];
  /** How many steps to go through before it is timed, and how many to time. */
  before: number;
  timed: number;
  build: (add: (type: EntityType, translation: Vec, scale: Vec, more?: Partial<Parameters<EntityStore["add"]>[5]>) => string) => Constraint[] | void;
}

const join = (id: string, type: Constraint["type"], entityA: string, entityB: string, restLength: number): Constraint =>
  ({ id, type, entityA, entityB, restLength, stiffness: 0, damping: 0, minAngle: NaN, maxAngle: NaN });

const pile = (types: EntityType[], count: number): Scene => ({
  before: 180, timed: 100,
  build(add) {
    add("quad", [-200, -1, -200], [400, 1, 400], { fixed: true });
    for (let i = 0; i < count; i++) add(types[i % types.length], [random() * 12, 1 + i * 0.05, random() * 12], [1, 1, 1]);
  },
});

const scenes: Record<string, Scene> = {
  boxes: pile(["quad"], 600),
  spheres: pile(["sphere"], 600),
  mixed: pile(["quad", "sphere", "cylinder", "cone", "ramp"], 300),
  // Timed while they settle, as they sleep after
  stacks: {
    before: 0, timed: 60,
    build(add) {
      add("quad", [-200, -1, -200], [400, 1, 400], { fixed: true });
      for (let i = 0; i < 100; i++) for (let k = 0; k < 5; k++) add("quad", [i % 10 * 3, k * 1.02, Math.floor(i / 10) * 3], [1, 1, 1]);
    },
  },
  // Nothing touches, so only moving them and looking for pairs is left
  free: {
    gravity: [0, 0, 0], before: 30, timed: 150,
    build(add) {
      for (let i = 0; i < 4000; i++) add("sphere", [i % 16 * 4, Math.floor(i / 16) % 16 * 4, Math.floor(i / 256) * 4], [1, 1, 1], { vx: random() - 0.5, vy: random() - 0.5, vz: random() - 0.5 });
    },
  },
  // In the plane, held in by the world's bounds
  flat: {
    gravity: [0, 980], bounds: { x: 0, y: 0, w: 800, h: 600 }, before: 180, timed: 100,
    build(add) {
      for (let i = 0; i < 400; i++) add(i % 2 ? "circle" : "quad", [random() * 760, random() * 500, 0], [20, 20, 0]);
    },
  },
  // Boxes that settle on the water
  water: {
    before: 120, timed: 100,
    build(add) {
      add("quad", [-100, -10, -100], [200, 10, 200], { fixed: true, trigger: true, density: 1000 });
      for (let i = 0; i < 100; i++) add("quad", [i % 10 * 4, random(), Math.floor(i / 10) * 4], [2, 0.5, 1], { mass: 200 + 700 * random(), vx: random() });
    },
  },
  // People who walk over a field of low boxes
  walkers: {
    before: 60, timed: 100,
    build(add) {
      add("quad", [-200, -1, -200], [400, 1, 400], { fixed: true });
      for (let i = 0; i < 400; i++) add("quad", [i % 20 * 2, 0, Math.floor(i / 20) * 2], [1, 0.1 + 0.2 * random(), 1], { fixed: true });
      const h = Math.SQRT1_2;
      for (let i = 0; i < 100; i++) add("capsule", [i % 10 * 3, 0.5, Math.floor(i / 10) * 3], [0.6, 0.6, 1.8], { mass: 80, rotation: [-h, 0, 0, h], stepHeight: 0.35, moveX: random() * 2 - 1, moveZ: random() * 2 - 1 });
    },
  },
  chains: {
    before: 60, timed: 100,
    build(add) {
      const joints: Constraint[] = [];
      for (let c = 0; c < 20; c++) {
        let last = add("quad", [c * 3, 20, 0], [0.5, 0.5, 0.5], { fixed: true });
        for (let i = 1; i <= 12; i++) {
          const next = add("quad", [c * 3 + i, 20, 0], [0.5, 0.5, 0.5]);
          joints.push(join(`j${c}-${i}`, i % 2 ? "distance" : "ball", last, next, 1));
          last = next;
        }
      }
      return joints;
    },
  },
};

/** What the store holds, as one number (FNV-1a). */
function readHash(store: EntityStore): string {
  const { rows, motion, count } = store;
  let hash = 0x811c9dc5;
  for (const view of [rows.subarray(0, count * STRIDE), motion.subarray(0, count * MOTION)]) {
    for (const word of new Uint32Array(view.buffer, view.byteOffset, view.byteLength / 4)) hash = Math.imul(hash ^ word, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function print(name: string, times: number[], unit: string, note: string): void {
  times.sort((a, b) => a - b);
  const mean = times.reduce((sum, time) => sum + time, 0) / times.length;
  console.log(`${name.padEnd(10)} ${times[times.length >> 1].toFixed(2).padStart(8)} ${mean.toFixed(2).padStart(8)} ${times[times.length - 1].toFixed(2).padStart(8)}  ${unit.padEnd(8)} ${note}`);
}

const asked = process.argv.slice(2), known = [...Object.keys(scenes), "rays", "bodyrays"];
for (const name of asked) if (!known.includes(name)) throw new Error(`No scene "${name}". There are: ${known.join(", ")}`);
const wanted = (name: string) => asked.length === 0 || asked.includes(name);

console.log(`${"scene".padEnd(10)} ${"median".padStart(8)} ${"mean".padStart(8)} ${"most".padStart(8)}`);
for (const [name, { gravity, bounds = null, before, timed, build }] of Object.entries(scenes)) {
  if (!wanted(name)) continue;
  seed = 7;
  const store = new EntityStore();
  const joints = build((type, translation, scale, more) => {
    const id = `e${store.count}`;
    store.add(id, type, "all", ["all"], undefined, { translation, scale, physics: true, ...more });
    return id;
  }) ?? [];
  const config: PhysicsConfig = { gravity: gravity ?? [0, -9.8, 0], damping: 0, bounds };
  let contacts = 0;
  const step = (): number => {
    const start = performance.now();
    contacts = physicsStep(store, config, 1 / 60, joints).length;
    return performance.now() - start;
  };
  for (let i = 0; i < before; i++) step();
  const times = Array.from({ length: timed }, step);
  print(name, times, "ms/step", `${store.count} bodies, ${contacts} contacts, hash ${readHash(store)}`);
}

for (const [name, cast] of [["rays", raycastStore], ["bodyrays", raycastBodies]] as const) {
  if (!wanted(name)) continue;
  seed = 7;
  const store = new EntityStore();
  for (let i = 0; i < 5000; i++) {
    store.add(`e${i}`, i % 2 ? "sphere" : "quad", "all", ["all"], undefined, { translation: [random() * 200, random() * 20, random() * 200], scale: [1, 1, 1], physics: true, fixed: true });
  }
  let hits = 0, far = 0;
  const time = (): number => {
    const angle = random() * Math.PI / 2, start = performance.now();
    for (const { distance } of cast(store, 0, 5, 0, Math.cos(angle), 0, Math.sin(angle))) { hits++; far += distance; }
    return performance.now() - start;
  };
  for (let i = 0; i < 100; i++) time();
  print(name, Array.from({ length: 400 }, time), "ms/ray", `${store.count} bodies, ${hits} hits, ${far.toFixed(6)} in all`);
}
