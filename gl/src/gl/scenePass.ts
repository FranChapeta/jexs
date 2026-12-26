/** Draws the entities of a 3D scene, those of one shape and look together. */

import {
  STRIDE, F_SZ, F_CA, F_U, F_V, F_UW, F_UH, F_OPACITY, type EntityMeta,
} from "@jexs/physics";
import type { CustomShader, GlInstance, GpuMesh, TextureInfo } from "./types.js";
import { setCameraMatrices } from "./camera.js";
import {
  drawCopies, entityColor, entityDrawMode, entityGeometry, findCutoff, instanceRoom, isOutline, meshOf, pictureOf, shapeBuffer, sortNearest,
} from "./entity3d.js";
import { CUBE_VERTS } from "./geometry.js";
import { uploadLights } from "./lightCells.js";
import { setSceneUniforms, surfaceUniform } from "./lighting.js";
import { _projM, _viewM, bindTex } from "./math.js";
import { setBlendMode } from "./program.js";
import { COPY_ATTRIBS, INST_STRIDE_BYTES, MESH_STRIDE, MESH_STRIDE_BYTES, STRIDE_3D, STRIDE_3D_BYTES } from "./shaders.js";
import { keepCoverage } from "./textures.js";

type Shape = Float32Array | GpuMesh;

/** The vertices of an entity drawn on its own. It grows as needed. */
let _corners = new Float32Array(120 * STRIDE_3D);

/** Entities to be drawn over one another as they are far from the camera. */
class Layer {
  /** Solid shapes and meshes. */
  solids: number[] = [];
  /**
   * What keeps its place in the order: flat shapes, outlines, and all that has a custom shader, which
   * may let what is behind it show. Solid copies with one shader and picture are drawn along with the first of them.
   */
  inOrder: number[][] = [];
  shaded = new Map<Shape, { shader: CustomShader; picture?: string; slots: number[] }[]>();
  /** What can be seen through is drawn after the rest, the farthest first. */
  seeThrough: { slot: number; solid: boolean }[] = [];

  clear(): void {
    this.solids.length = this.inOrder.length = this.seeThrough.length = 0;
    this.shaded.clear();
  }

  isEmpty(): boolean {
    return this.solids.length + this.inOrder.length + this.seeThrough.length === 0;
  }
}

export class ScenePass {
  /** The scene, and what nothing in it hides. */
  private readonly scene = new Layer();
  private readonly over = new Layer();
  private vw = 0;
  private vh = 0;
  private texture: WebGLTexture | null = null;
  private bias = 0;

  // ── What the copies to be drawn together share ──
  private shape: Shape = CUBE_VERTS;
  private shader: CustomShader | undefined;
  private picture: WebGLTexture | null = null;
  private blend: string | undefined;
  private normalMap: WebGLTexture | null = null;
  private normalScale = 1;
  /** As the shader has it, under 0 for none. */
  private cutoff = -1;
  /** Whether it is cut out with smooth edges. */
  private smoothCut = false;
  private copies = 0;
  /** What is told of each, and how much of that is written. */
  private data: Float32Array;
  private written = 0;

  private constructor(
    private readonly inst: GlInstance,
    /** The program of what is drawn on its own, and that of copies. */
    private readonly prog: WebGLProgram, private readonly locs: NonNullable<GlInstance["prog3dLocs"]>,
    private readonly progInst: WebGLProgram, private readonly locsInst: NonNullable<GlInstance["progInstLocs"]>,
  ) {
    this.data = inst.instanceData;
  }

  /** The pass of a scene in 3D, or null where its programs couldn't be made. */
  static create(inst: GlInstance): ScenePass | null {
    const { prog3d, prog3dLocs, progInst, progInstLocs } = inst;
    return prog3d && prog3dLocs && progInst && progInstLocs ? new ScenePass(inst, prog3d, prog3dLocs, progInst, progInstLocs) : null;
  }

  /** Start a frame of `vw` by `vh`, whose lights and shadows are known. */
  open(vw: number, vh: number): void {
    const { inst } = this, { gl, camera: cam } = inst;
    this.vw = vw;
    this.vh = vh;
    this.scene.clear();
    this.over.clear();
    this.texture = null;
    this.bias = 0;
    this.copies = this.written = 0;
    this.data = instanceRoom(inst);

    gl.enable(gl.DEPTH_TEST);
    uploadLights(inst);
    setCameraMatrices(inst);
    for (const [prog, locs] of [[this.prog, this.locs], [this.progInst, this.locsInst]] as const) {
      gl.useProgram(prog);
      gl.uniformMatrix4fv(locs.uProjection, false, _projM);
      gl.uniformMatrix4fv(locs.uView, false, _viewM);
      setSceneUniforms(gl, inst, locs, cam.x + cam.shakeX, cam.y + cam.shakeY, cam.z);
    }
  }

  /** Take in an entity, to be drawn with its layer. */
  add(slot: number, meta: EntityMeta): void {
    const { inst } = this, { store } = inst, d = store.data, b = slot * STRIDE;
    const { solids, inOrder, shaded, seeThrough } = meta.depthTest === false ? this.over : this.scene;
    // One that is see-through all over hides nothing, and a picture only where it is solid
    const mesh = meshOf(store, meta), opacity = d[b + F_CA] * d[b + F_OPACITY] * (mesh?.color[3] ?? 1);
    const solid = opacity >= 1 && (meta.blend ?? "normal") === "normal";
    if (!solid || (findCutoff(meta, mesh) === undefined && pictureOf(inst, meta, mesh)?.clear)) {
      seeThrough.push({ slot, solid });
      return;
    }
    // The first of the flat shapes in one plane is the one that is seen
    if ((!meta.meshId && !(d[b + F_SZ] > 0)) || this.isAlone(slot, meta)) {
      inOrder.push([slot]);
      return;
    }
    const shader = this.findShader(meta);
    if (!shader) {
      solids.push(slot);
      return;
    }
    const shape = this.findShape(slot, meta);
    if (!shape) return;
    let looks = shaded.get(shape);
    if (!looks) shaded.set(shape, looks = []);
    const same = looks.find(look => look.shader === shader && look.picture === meta.textureName);
    if (same) {
      same.slots.push(slot);
      return;
    }
    const slots = [slot];
    looks.push({ shader, picture: meta.textureName, slots });
    inOrder.push(slots);
  }

  drawScene(): void {
    this.drawLayer(this.scene);
    // What is drawn between the layers binds textures of its own
    this.texture = null;
  }

  /** Draw what nothing in the scene hides. Gives whether there is any. */
  drawOver(): boolean {
    if (this.over.isEmpty()) return false;
    const { gl } = this.inst;
    // With no depth left, nothing drawn so far hides it
    gl.clear(gl.DEPTH_BUFFER_BIT);
    // The occlusion at a pixel is that of what is behind it
    for (const [prog, locs] of [[this.progInst, this.locsInst], [this.prog, this.locs]] as const) {
      gl.useProgram(prog);
      gl.uniform1f(locs.uSsaoEnabled, 0);
    }
    this.drawLayer(this.over);
    return true;
  }

  /** Draw the entities of a layer, those that are nearer over the others. */
  private drawLayer({ solids, inOrder, seeThrough }: Layer): void {
    const { gl, distances } = this.inst;
    for (const slots of inOrder) for (const slot of slots) this.draw(slot);

    // The nearest solids first, for the pixels they cover not to be worked out for what is behind them,
    // and the copies of a shape or mesh that show the same picture together
    const copies = new Map<Shape, Map<string | undefined, number[]>>();
    for (const slot of sortNearest(solids, distances)) {
      const meta = this.inst.store.meta[slot], shape = meta && this.findShape(slot, meta);
      if (!shape) continue;
      let looks = copies.get(shape);
      if (!looks) copies.set(shape, looks = new Map());
      const slots = looks.get(meta.textureName);
      if (slots) slots.push(slot);
      else looks.set(meta.textureName, [slot]);
    }
    for (const looks of copies.values()) {
      for (const slots of looks.values()) for (const slot of slots) this.draw(slot);
    }

    let writes = true;
    for (const { slot, solid } of seeThrough.sort((a, b) => distances[b.slot] - distances[a.slot])) {
      if (solid !== writes) {
        this.flush();
        gl.depthMask(solid);
        writes = solid;
      }
      this.draw(slot);
    }
    this.flush();
    gl.depthMask(true);
    this.useDepthBias(0);
  }

  /** The mesh or built-in shape of an entity, or none while its mesh isn't there. */
  private findShape(slot: number, meta: EntityMeta): Shape | undefined {
    const { store } = this.inst;
    return meta.meshId ? meshOf(store, meta) : entityGeometry(meta, store.data[slot * STRIDE + F_SZ]);
  }

  /** The shader an entity names, if there is one of that name. */
  private findShader(meta: EntityMeta): CustomShader | undefined {
    return meta.shader ? this.inst.shaders.get(meta.shader) : undefined;
  }

  /**
   * Whether an entity is drawn on its own, once whatever is batched is flushed. A shape with a custom
   * shader is when it shows part of its picture, since the shader is given where in the picture a corner is.
   */
  private isAlone(slot: number, meta: EntityMeta): boolean {
    if (meta.meshId) return false;
    const d = this.inst.store.data, b = slot * STRIDE;
    return !!meta.vertices || isOutline(meta)
      || (!!this.findShader(meta) && !(d[b + F_U] === 0 && d[b + F_V] === 0 && d[b + F_UW] === 1 && d[b + F_UH] === 1));
  }

  /** Whether an entity is cut out by its picture with smooth edges. One that fades is blended instead. */
  private isSmoothCut(meta: EntityMeta, cutoff: number, picture: TextureInfo | undefined, alpha: number): boolean {
    if (!picture || !(cutoff > 0)) return false;
    keepCoverage(this.inst.gl, picture, cutoff);
    return this.inst.smoothCuts && alpha >= 1 && (meta.blend ?? "normal") === "normal";
  }

  /** Draw an entity after those before it: on its own, or along with the ones that share its shape and look. */
  private draw(slot: number): void {
    const { inst } = this, { store, models } = inst, d = store.data, b = slot * STRIDE, meta = store.meta[slot];
    if (!meta) return;
    const mesh = meshOf(store, meta);
    if (meta.meshId && !mesh) return;
    this.useDepthBias(meta.depthBias ?? 0);
    if (this.isAlone(slot, meta)) {
      this.flush();
      this.drawAlone(slot, meta);
      return;
    }

    const shape = mesh ?? entityGeometry(meta, d[b + F_SZ]);
    const shader = this.findShader(meta);
    const picture = pictureOf(inst, meta, mesh), tex = picture?.tex ?? null, color = entityColor(store, slot, mesh);
    const cutoff = shader ? -1 : findCutoff(meta, mesh) ?? -1, smoothCut = this.isSmoothCut(meta, cutoff, picture, color[3]);
    // A custom shader isn't given a normal map
    const normalName = shader ? undefined : meta.normalMap ?? mesh?.normalMap;
    const normalMap = (normalName && inst.textures.get(normalName)?.tex) || null;
    const normalScale = normalMap ? meta.normalScale ?? mesh?.normalScale ?? 1 : 1;
    // The default shader is told per copy whether to show the picture, a custom one per draw
    if (shape !== this.shape || shader !== this.shader || ((tex || shader) && tex !== this.picture) || meta.blend !== this.blend
      || (tex && (cutoff !== this.cutoff || smoothCut !== this.smoothCut)) || normalMap !== this.normalMap || normalScale !== this.normalScale) {
      this.flush();
    }
    if (this.copies === 0) {
      this.shape = shape;
      this.shader = shader;
      this.picture = tex;
      this.blend = meta.blend;
      this.normalMap = normalMap;
      this.normalScale = normalScale;
      this.cutoff = cutoff;
      this.smoothCut = smoothCut;
    }

    const o = this.data, m = slot * 16;
    let at = this.written;
    for (let i = 0; i < 16; i++) o[at++] = models[m + i];
    for (let i = 0; i < 4; i++) o[at++] = color[i];
    // The part of its picture a shape shows. A mesh has its own laid out
    o[at++] = mesh ? 0 : d[b + F_U]; o[at++] = mesh ? 0 : d[b + F_V];
    o[at++] = mesh ? 1 : d[b + F_UW]; o[at++] = mesh ? 1 : d[b + F_UH];
    // One over its size along each axis squared, a parent's included, for its normals
    for (let col = m; col < m + 12; col += 4) o[at++] = 1 / (models[col] ** 2 + models[col + 1] ** 2 + models[col + 2] ** 2 || 1);
    o[at++] = (tex ? 1 : 0) + (meta.emissive ? 2 : 0);
    this.written = at;
    this.copies++;
  }

  /** Draw the copies taken in so far. */
  private flush(): void {
    if (this.copies === 0) return;
    const { inst, shape, shader, locsInst: at } = this, { gl } = inst;
    // Every program has what a vertex carries at the same places
    const mesh = shape instanceof Float32Array ? undefined : shape;
    if (shader) {
      this.useShader(shader);
      gl.disableVertexAttribArray(this.locs.aUseTex);
      gl.vertexAttrib1f(this.locs.aUseTex, this.picture ? 1 : 0);
    } else {
      gl.useProgram(this.progInst);
      gl.uniform1f(at.uAlphaCutoff, this.cutoff);
      this.useMaps(mesh);
    }

    gl.bindBuffer(gl.ARRAY_BUFFER, shape instanceof Float32Array ? shapeBuffer(inst, shape) : shape.vbo);
    gl.enableVertexAttribArray(at.aPosition);
    gl.vertexAttribPointer(at.aPosition, 3, gl.FLOAT, false, MESH_STRIDE_BYTES, 0);
    gl.enableVertexAttribArray(at.aNormal);
    gl.vertexAttribPointer(at.aNormal, 3, gl.FLOAT, false, MESH_STRIDE_BYTES, 12);
    if (!mesh || mesh.hasUvs) {
      gl.enableVertexAttribArray(at.aUv);
      gl.vertexAttribPointer(at.aUv, 2, gl.FLOAT, false, MESH_STRIDE_BYTES, 24);
    } else {
      gl.disableVertexAttribArray(at.aUv);
      gl.vertexAttrib2f(at.aUv, 0, 0);
    }

    gl.bindBuffer(gl.ARRAY_BUFFER, inst.instanceBuf);
    gl.bufferData(gl.ARRAY_BUFFER, this.data.subarray(0, this.written), gl.DYNAMIC_DRAW);

    // What is told of each copy, by where its 4 numbers start
    const { u_model: aModel, u_color: aColor } = COPY_ATTRIBS;
    const attrs = shader
      ? [[aModel, 0], [aModel + 1, 4], [aModel + 2, 8], [aModel + 3, 12], [aColor, 16], [at.aColor, 16]]
      : [[at.aModel0, 0], [at.aModel1, 4], [at.aModel2, 8], [at.aModel3, 12], [at.aColor, 16], [at.aUvRect, 20], [at.aExtra, 24]];
    for (const [attr, from] of attrs) {
      gl.enableVertexAttribArray(attr);
      gl.vertexAttribPointer(attr, 4, gl.FLOAT, false, INST_STRIDE_BYTES, from * 4);
      gl.vertexAttribDivisor(attr, 1);
    }

    if (this.picture) this.texture = bindTex(gl, this.picture, this.texture);
    this.openBlend(this.blend, this.smoothCut);
    drawCopies(gl, shape, gl.TRIANGLES, this.copies);
    this.closeBlend(this.blend, this.smoothCut);

    for (const [attr] of attrs) gl.vertexAttribDivisor(attr, 0);
    this.copies = this.written = 0;
  }

  /** Draw an entity that has no mesh on its own. */
  private drawAlone(slot: number, meta: EntityMeta): void {
    const { inst, locs } = this, { gl, store } = inst, d = store.data, b = slot * STRIDE;
    const verts = entityGeometry(meta, d[b + F_SZ]), count = verts.length / MESH_STRIDE;
    if (count * STRIDE_3D > _corners.length) _corners = new Float32Array(count * STRIDE_3D * 2);
    const picture = meta.textureName ? inst.textures.get(meta.textureName) : undefined, tex = picture?.tex;
    const color = entityColor(store, slot), shader = this.findShader(meta);
    const cutoff = shader ? -1 : meta.alphaCutoff ?? -1, smoothCut = this.isSmoothCut(meta, cutoff, picture, color[3]);
    for (let i = 0; i < count; i++) {
      const from = i * MESH_STRIDE, to = i * STRIDE_3D;
      for (let j = 0; j < 6; j++) _corners[to + j] = verts[from + j]; // position and normal
      _corners.set(color, to + 6);
      _corners[to + 10] = d[b + F_U] + verts[from + 6] * d[b + F_UW];
      _corners[to + 11] = d[b + F_V] + verts[from + 7] * d[b + F_UH];
      _corners[to + 12] = tex ? 1 : 0;
    }

    if (shader) this.useShaderAlone(shader, slot, color);
    else this.useProgramAlone(slot, meta, cutoff);
    gl.bindBuffer(gl.ARRAY_BUFFER, inst.prog3dBuf);
    gl.bufferData(gl.ARRAY_BUFFER, _corners.subarray(0, count * STRIDE_3D), gl.DYNAMIC_DRAW);
    for (const [attr, size, from] of [[locs.aPosition, 3, 0], [locs.aNormal, 3, 3], [locs.aColor, 4, 6], [locs.aUv, 2, 10], [locs.aUseTex, 1, 12]]) {
      gl.enableVertexAttribArray(attr);
      gl.vertexAttribPointer(attr, size, gl.FLOAT, false, STRIDE_3D_BYTES, from * 4);
    }
    if (tex) this.texture = bindTex(gl, tex, this.texture);
    if (isOutline(meta) && meta.lineWidth) gl.lineWidth(meta.lineWidth);
    this.openBlend(meta.blend, smoothCut);
    gl.drawArrays(entityDrawMode(gl, meta), 0, count);
    this.closeBlend(meta.blend, smoothCut);
  }

  /** Use a custom shader. A uniform it doesn't have is null, which these calls ignore. */
  private useShader({ program, uniforms: u }: CustomShader): void {
    const { inst } = this, { gl } = inst;
    gl.useProgram(program);
    gl.uniformMatrix4fv(u.u_projection, false, _projM);
    gl.uniformMatrix4fv(u.u_view, false, _viewM);
    gl.uniform3fv(u.u_lightDir, inst.lights.sunDirs, 0, 3);
    gl.uniform1f(u.u_ambient, inst.ambient);
    gl.uniform1f(u.u_time, inst.lastTime / 1000);
    if (u.u_time) inst.playing = true;
    gl.uniform2f(u.u_resolution, this.vw, this.vh);
    gl.uniform1i(u.u_texture, 0);
  }

  /** Use a custom shader for one entity, which is told of it as of a copy. */
  private useShaderAlone(shader: CustomShader, slot: number, color: Float32Array): void {
    const { gl, models } = this.inst, { u_model: aModel, u_color: aColor } = COPY_ATTRIBS;
    this.useShader(shader);
    for (let i = 0; i < 4; i++) {
      gl.disableVertexAttribArray(aModel + i);
      gl.vertexAttrib4fv(aModel + i, models.subarray((slot * 4 + i) * 4, (slot * 4 + i + 1) * 4));
    }
    gl.disableVertexAttribArray(aColor);
    gl.vertexAttrib4fv(aColor, color);
  }

  /** Use the default program for one entity. */
  private useProgramAlone(slot: number, meta: EntityMeta, cutoff: number): void {
    const { inst, locs } = this, { gl } = inst;
    gl.useProgram(this.prog);
    gl.uniformMatrix4fv(locs.uModel, false, inst.models, slot * 16, 16);
    gl.uniform1f(locs.uEmissive, meta.emissive ? 1 : 0);
    gl.uniform1f(locs.uAlphaCutoff, cutoff);
    this.useNormalMap(locs, (meta.normalMap && inst.textures.get(meta.normalMap)?.tex) || null, meta.normalScale ?? 1);
  }

  private useNormalMap(locs: Pick<NonNullable<GlInstance["prog3dLocs"]>, "uNormalMapEnabled" | "uNormalScale">, map: WebGLTexture | null, scale: number): void {
    const { gl } = this.inst;
    gl.uniform1f(locs.uNormalMapEnabled, map ? 1 : 0);
    if (!map) return;
    gl.uniform1f(locs.uNormalScale, scale);
    this.bindMap(gl.TEXTURE2, map);
  }

  private bindMap(unit: number, map: WebGLTexture): void {
    const { gl } = this.inst;
    gl.activeTexture(unit);
    gl.bindTexture(gl.TEXTURE_2D, map);
    gl.activeTexture(gl.TEXTURE0);
  }

  /** Set the maps of the default look for the copies taken in. */
  private useMaps(mesh: GpuMesh | undefined): void {
    const { inst, locsInst: at } = this, { gl } = inst;
    this.useNormalMap(at, this.normalMap, this.normalScale);
    // A mesh with a picture of its glow has none until that is loaded, or it would light up all over
    const glowTex = mesh?.glowMap ? inst.textures.get(mesh.glowMap)?.tex : null;
    const [r, g, b] = mesh?.glow && (glowTex || !mesh.glowMap) ? mesh.glow : [0, 0, 0];
    gl.uniform3f(at.uGlow, r, g, b);
    gl.uniform1f(at.uGlowMapEnabled, glowTex ? 1 : 0);
    if (glowTex) this.bindMap(gl.TEXTURE4, glowTex);
    // Nor is one metal until the picture of where is loaded
    const surfaceTex = mesh?.surfaceMap ? inst.textures.get(mesh.surfaceMap)?.tex : null;
    gl.uniform3fv(at.uSurface, surfaceUniform(inst, mesh?.roughness, mesh?.surfaceMap && !surfaceTex ? 0 : mesh?.metalness));
    gl.uniform1f(at.uSurfaceMapEnabled, surfaceTex ? 1 : 0);
    if (surfaceTex) this.bindMap(gl.TEXTURE5, surfaceTex);
  }

  /**
   * Have a draw go over what is there by its blend mode. A smooth cut has its edges cover as many of a pixel's samples as it is
   * of the pixel, in its own color, so what is behind it shows through the others whether it was drawn before or not.
   */
  private openBlend(mode: string | undefined, smoothCut: boolean): void {
    const { gl } = this.inst;
    setBlendMode(gl, mode);
    if (!smoothCut) return;
    gl.enable(gl.SAMPLE_ALPHA_TO_COVERAGE);
    gl.blendFuncSeparate(gl.ONE, gl.ZERO, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }

  /** Go back to normal after a draw, and count it. */
  private closeBlend(mode: string | undefined, smoothCut: boolean): void {
    const { gl } = this.inst;
    this.inst.metricsDrawCalls++;
    if (smoothCut) gl.disable(gl.SAMPLE_ALPHA_TO_COVERAGE);
    if (mode || smoothCut) setBlendMode(gl, undefined);
  }

  /** Draw what follows as if it were this much farther from the camera, or nearer when it is under 0. */
  private useDepthBias(bias: number): void {
    if (bias === this.bias) return;
    const { gl } = this.inst;
    this.flush();
    this.bias = bias;
    if (bias === 0) gl.disable(gl.POLYGON_OFFSET_FILL);
    else gl.enable(gl.POLYGON_OFFSET_FILL);
    gl.polygonOffset(bias, bias);
  }
}
