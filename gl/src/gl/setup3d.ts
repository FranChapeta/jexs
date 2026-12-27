/**
 * 3D program initialization: the pass that draws entities, and the skybox.
 */

import type { CreateProgram, GlInstance } from "./types.js";
import { MeshPool } from "./meshPool.js";
import { MultiDraw } from "./multiDraw.js";
import { ScenePass } from "./scenePass.js";
import { SKYBOX_VERT_SRC, SKYBOX_FRAG_SRC, POST_QUAD_VERTS } from "./shaders.js";

export function init3dProgram(inst: GlInstance, createProgram: CreateProgram): void {
  const gl = inst.gl;
  inst.depthPrograms.start(false);
  inst.scenePass = ScenePass.create(inst);
  if (!inst.scenePass) { console.error("[GL] Failed to compile 3D shaders"); return; }
  inst.multiDraw = MultiDraw.create(gl);
  inst.meshPool = inst.multiDraw && new MeshPool(gl);

  // ── Skybox gradient program ───────────────────────────────────────────
  const skyProg = createProgram(gl, SKYBOX_VERT_SRC, SKYBOX_FRAG_SRC);
  if (skyProg) {
    inst.skyboxProg = skyProg;
    inst.skyboxLocs = {
      aPosition:  gl.getAttribLocation(skyProg, "a_position"),
      uSkyTop:    gl.getUniformLocation(skyProg, "u_skyTop")!,
      uSkyBottom: gl.getUniformLocation(skyProg, "u_skyBottom")!,
      uSunPos:    gl.getUniformLocation(skyProg, "u_sunPos")!,
      uAspect:    gl.getUniformLocation(skyProg, "u_aspect")!,
    };
    const sbuf = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, sbuf);
    gl.bufferData(gl.ARRAY_BUFFER, POST_QUAD_VERTS, gl.STATIC_DRAW);
    inst.skyboxBuf = sbuf;
  }
}
