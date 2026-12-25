import { test } from "node:test";
import assert from "node:assert/strict";
import { emitGpuParticles, hasActiveParticles, initGpuParticleProgram, removeSpentBursts, renderGpuParticles } from "../src/gl/particleSystem.js";
import { GPU_PARTICLE_INST_STRIDE } from "../src/gl/shaders.js";
import type { GlInstance, GpuParticleEmitter } from "../src/gl/types.js";

/** An instance on a card that keeps what is in its buffers, and counts what it is sent and draws. */
function createScene() {
  const card = { sent: 0, drawn: 0, deleted: 0 };
  let bound: { floats: Float32Array } | null = null;
  const calls: Record<string, unknown> = {
    createBuffer: () => ({ floats: new Float32Array(0) }),
    deleteBuffer: () => { card.deleted++; },
    bindBuffer: (_: number, buffer: typeof bound) => { bound = buffer; },
    bufferData: (_: number, data: Float32Array) => { bound!.floats = data.slice(); },
    bufferSubData: (_: number, bytes: number, data: Float32Array, first: number, length: number) => {
      card.sent += length / GPU_PARTICLE_INST_STRIDE;
      bound!.floats.set(data.subarray(first, first + length), bytes / 4);
    },
    drawArraysInstanced: () => { card.drawn++; },
  };
  const gl = new Proxy({}, { get: (_, name) => calls[String(name)] ?? (() => 0) }) as unknown as WebGL2RenderingContext;
  const inst = { gl, lastTime: 0, gpuParticles: new Map(), textures: new Map(), gpuParticleProg: null, gpuParticleLocs: null } as unknown as GlInstance;
  initGpuParticleProgram(inst, () => ({}));

  const add = (id: string, more: Partial<GpuParticleEmitter> = {}): GpuParticleEmitter => {
    const data = new Float32Array(8 * GPU_PARTICLE_INST_STRIDE).fill(-1e6), vbo = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
    const em: GpuParticleEmitter = {
      id, maxParticles: 8, lifetime: 1, gravity: [0, 0, 0], head: 0, lastEmit: -Infinity, burst: false, data, vbo,
      x: 0, y: 0, z: 0, speed: 1, spread: 1, dirX: 0, dirY: 1, dirZ: 0, size: 1, sizeEnd: 0, color: [1, 1, 1, 1], colorEnd: [1, 1, 1, 0],
      continuous: false, rate: 10, accumulator: 0, texture: null, blend: "additive", ...more,
    };
    inst.gpuParticles.set(id, em);
    return em;
  };
  const drawnIn = (delta = 0): number => {
    const before = card.drawn;
    assert.equal(renderGpuParticles(inst, gl, 0, 0, 0, delta), card.drawn - before);
    return card.drawn - before;
  };
  return { inst, card, add, drawnIn };
}

test("the card has every particle, and is sent only those that are new", () => {
  const { inst, card, add } = createScene();
  const em = add("fire");
  // Within the ring, up to its end, past its end, as many as fit, and more than that
  for (const [count, sent] of [[3, 3], [5, 5], [6, 6], [4, 4], [8, 8], [30, 8], [0, 0]]) {
    card.sent = 0;
    inst.lastTime += 100;
    emitGpuParticles(inst, em, count, 0, 0, count);
    assert.equal(card.sent, sent, `${count} emitted`);
    assert.deepEqual((em.vbo as unknown as { floats: Float32Array }).floats, em.data, `${count} emitted`);
  }
});

test("a burst is removed with its last particle, and an emitter stays", () => {
  const { inst, card, add } = createScene();
  const burst = add("a", { burst: true }), long = add("b", { burst: true, lifetime: 3 });
  const named = add("c"), endless = add("d", { burst: true, continuous: true });
  for (const em of [burst, long, named, endless]) emitGpuParticles(inst, em, 0, 0, 0, 2);
  const left = (time: number) => {
    inst.lastTime = time;
    removeSpentBursts(inst);
    return [...inst.gpuParticles.keys()].join("");
  };
  assert.equal(left(999), "abcd");
  assert.equal(left(1000), "bcd");
  assert.equal(left(3000), "cd");
  assert.equal(card.deleted, 2);
});

test("an emitter is drawn, and asks for frames, only while a particle lives", () => {
  const { inst, add, drawnIn } = createScene();
  const em = add("puff");
  assert.deepEqual([drawnIn(), hasActiveParticles(inst)], [0, false]);

  inst.lastTime = 5000;
  emitGpuParticles(inst, em, 0, 0, 0, 1);
  inst.lastTime = 5600;
  emitGpuParticles(inst, em, 0, 0, 0, 1);
  // The first has died by now, the second hasn't
  inst.lastTime = 6500;
  assert.deepEqual([drawnIn(), hasActiveParticles(inst)], [1, true]);
  inst.lastTime = 6600;
  assert.deepEqual([drawnIn(), hasActiveParticles(inst)], [0, false]);
});

test("an emitter that goes on asks for frames before its first particle, and is drawn from then on", () => {
  const { inst, add, drawnIn } = createScene();
  add("smoke", { continuous: true });
  inst.lastTime = 1000;
  assert.deepEqual([drawnIn(0.05), hasActiveParticles(inst)], [0, true]);
  inst.lastTime = 1050;
  assert.equal(drawnIn(0.05), 1);
});
