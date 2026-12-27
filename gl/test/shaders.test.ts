import { test } from "node:test";
import assert from "node:assert/strict";
import { createScene } from "./scene.js";
import {
  cutOut, readPerCopy, readScene, CLAMPED_DEPTH_FRAG_SRC, CLAMPED_DEPTH_VERT_SRC, DEPTH_FRAG_SRC, DEPTH_VERT_SRC, MARK_FRAG_SRC, READ_COPY, SAME_DEPTH_VERT_SRC,
} from "../src/gl/shaders.js";

test("every depth pass can leave out what isn't there of a picture", () => {
  for (const [vert, frag] of [[DEPTH_VERT_SRC, DEPTH_FRAG_SRC], [CLAMPED_DEPTH_VERT_SRC, CLAMPED_DEPTH_FRAG_SRC], [SAME_DEPTH_VERT_SRC, MARK_FRAG_SRC]]) {
    const cut = cutOut(vert, frag);
    assert.match(cut.vert, /void main\(\) \{\n {2}v_uv = /);
    assert.match(cut.frag, /void main\(\) \{\n {2}if \(texture2D\(u_texture, v_uv\)\.a < u_alphaCutoff\) discard;/);
  }
});

test("a custom shader reads its entity's matrix and color per copy", () => {
  const { vert, frag } = readPerCopy(
    "uniform mat4 u_view, u_model;\nuniform highp vec4 u_color;\nuniform float u_time;\nvoid main(void) { gl_Position = u_view * u_model * u_color; }",
    "uniform vec4 u_tint;\nvoid main() { gl_FragColor = u_tint; }",
  );
  assert.equal(vert, `mat4 u_model; uniform mat4 u_view;\nhighp vec4 u_color;\nuniform float u_time;\n${READ_COPY}\nvoid main(void) { u_model = copy_model(); u_color = copy_color(); gl_Position = u_view * u_model * u_color; }`);
  assert.equal(frag, "uniform vec4 u_tint;\nvoid main() { gl_FragColor = u_tint; }");
});

test("a fragment shader is handed what it reads of its entity, whether or not the vertex shader reads it", () => {
  const frag = "uniform vec4 u_color;\nvoid main() { gl_FragColor = u_color; }";
  const handed = "flat in vec4 copy_u_color;\nvoid main() { gl_FragColor = copy_u_color; }";
  const alone = readPerCopy("void main() { gl_Position = vec4(0.0); }", frag);
  assert.equal(alone.frag, handed);
  assert.equal(alone.vert, `${READ_COPY}\nflat out vec4 copy_u_color;\nvoid main() { copy_u_color = copy_color(); gl_Position = vec4(0.0); }`);
  const both = readPerCopy("uniform vec4 u_color;\nvoid main() { gl_Position = u_color; }", frag);
  assert.equal(both.frag, handed);
  assert.equal(both.vert, `vec4 u_color;\n${READ_COPY}\nflat out vec4 copy_u_color;\nvoid main() { u_color = copy_color(); copy_u_color = copy_color(); gl_Position = u_color; }`);
});

test("a custom shader reads the color and the part of a picture that its entity has as if each vertex had them", () => {
  const { vert } = readPerCopy("attribute vec2 a_uv;\nin mediump vec4 a_color;\nvoid main() { gl_Position = a_color + a_uv.xyxy; }", "void main() {}");
  assert.equal(vert, `in vec2 still_a_uv; vec2 a_uv;\nmediump vec4 a_color;\n${READ_COPY}\nvoid main() { a_uv = copy_uv(still_a_uv); a_color = copy_color(); gl_Position = a_color + a_uv.xyxy; }`);
});

test("a uniform in a comment is left out", () => {
  const { vert } = readPerCopy("// uniform mat4 u_model\n/* uniform\n vec4 u_color; */\nvoid main() {}", "void main() {}");
  assert.doesNotMatch(vert, /u_model|u_color/);
  assert.equal(vert.replace(READ_COPY, "").split("\n").length, 5);
});

test("a custom shader that reads the scene gets its block in both sources, in one precision", () => {
  const { vert, frag } = readScene(
    "#version 300 es\nuniform mat4 u_projection, u_view;\nuniform float u_time, u_fogFar;\nvoid main() {}",
    "precision mediump float;\nuniform highp vec3 u_sunColors[8];\nuniform vec3 u_fogColors;\nvoid main() {}",
  );
  const head = /^(#version 300 es\n)?precision highp float;\nprecision highp int;\nlayout\(std140\) uniform Scene \{[^}]*\};\n/;
  assert.match(vert, head);
  assert.match(frag, head);
  assert.equal(vert.replace(head, ""), "\nuniform float u_time;\nvoid main() {}");
  assert.equal(frag.replace(head, ""), "\n\nuniform vec3 u_fogColors;\nvoid main() {}");
});

test("only a shader that asks for the scene is bound to its block", async t => {
  let sources = "", bound: string[] = [];
  const { run } = await createScene(t, { mode3d: true }, undefined, {
    shaderSource: (_: unknown, source: string) => { sources += source; },
    getUniformBlockIndex: (_: unknown, name: string) => sources.includes(`uniform ${name} {`) ? name : "INVALID_INDEX",
    uniformBlockBinding: (_: unknown, block: string) => { bound.push(block); },
  });
  const findBlocks = async (more: object) => {
    sources = "";
    bound = [];
    await run({ $glShader: "leaf", vert: "void main() {}", frag: "void main() {}", ...more });
    await new Promise(done => setTimeout(done));
    return bound.sort();
  };
  // Every one is told how entities are placed
  assert.deepEqual(await findBlocks({}), ["Copies"]);
  assert.deepEqual(await findBlocks({ scene: true }), ["Copies", "Scene"]);
});
