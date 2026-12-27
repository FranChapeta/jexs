/** Draws the entities of a 3D scene, those of one shape and look together. */

import {
  STRIDE, F_SZ, F_CR, F_CG, F_CB, F_CA, F_U, F_V, F_UW, F_UH, F_OPACITY, type EntityMeta,
} from "@jexs/physics";
import type { CustomShader, GlInstance, GpuMesh, TextureInfo } from "./types.js";
import { setCameraMatrices } from "./camera.js";
import {
  cullSide, drawCopies, entityColor, entityDrawMode, entityGeometry, findCutoff, findSeeThrough, findShapeBuffers, findUnseen, instanceRoom, isOutline, meshOf, pictureOf, skinOf, sortNearest,
} from "./entity3d.js";
import { bindFollows } from "./boneTable.js";
import { bindVertices } from "./vertices.js";
import { CUBE_VERTS } from "./geometry.js";
import { uploadLights } from "./lightCells.js";
import { PICTURE_UNITS, SceneBlock, surfaceUniform } from "./lighting.js";
import { _projM, _viewM, bindTex } from "./math.js";
import { createProgram, finishProgram, setBlendMode, startProgram, type ProgramBuild } from "./program.js";
import {
  BONE_ATTRIBS, COPY_ATTRIBS, FRAG_3D_SRC, INST_STRIDE, INST_STRIDE_BYTES, MESH_STRIDE, MODEL_ATTRIBS, STRIDE_3D, STRIDE_3D_BYTES, VERTEX_ATTRIBS,
  PART_ATTRIBS, VERT_3D_INST_SRC, VERT_3D_SRC, bend,
} from "./shaders.js";
import { drawSky } from "./skybox.js";
import { compressPicture, keepCoverage } from "./textures.js";

type Shape = Float32Array | GpuMesh;

/** A program that draws entities, and where its attributes and the uniforms that differ between them are, by name. */
interface EntityProgram {
  program: WebGLProgram;
  attribs: Record<string, number>;
  at: Record<string, WebGLUniformLocation | null>;
}

const ENTITY_UNIFORMS = [
  "u_model", "u_emissive", "u_alphaCutoff", "u_surface", "u_surfaceMapEnabled", "u_glow", "u_glowMapEnabled", "u_normalMapEnabled", "u_normalScale",
];

function findPlaces(gl: WebGL2RenderingContext, program: WebGLProgram): EntityProgram {
  return {
    program,
    attribs: Object.fromEntries([...VERTEX_ATTRIBS, ...MODEL_ATTRIBS, "a_uvRect", "a_extra"].map(name => [name, gl.getAttribLocation(program, name)])),
    at: Object.fromEntries(ENTITY_UNIFORMS.map(name => [name, gl.getUniformLocation(program, name)])),
  };
}

/** The fragment shader with the parts of these names in it, see `FRAG_3D_SRC`. */
const fragWith = (parts: string[]): string => parts.map(part => `#define ${part}\n`).join("") + FRAG_3D_SRC;

const allParts = (smoothCuts: boolean): string[] => ["HOLES", "LIGHT_SHADOWS", ...smoothCuts ? ["SMOOTH_CUTS"] : []];

const WHITE = [1, 1, 1, 1];

/** The vertices of an entity drawn on its own. It grows as needed. */
let _corners = new Float32Array(120 * STRIDE_3D);

/** What copies that are drawn together share. */
interface Look {
  shape: Shape;
  shader: CustomShader | undefined;
  picture: WebGLTexture | null;
  /** None for `normal`. */
  blend: string | undefined;
  /** As the shader has it, under 0 for none. */
  cutoff: number;
  /** Whether it is cut out with smooth edges. */
  smoothCut: boolean;
  /** Whether parts of it may not be there, by its picture or as it fades out. */
  holes: boolean;
  normalMap: WebGLTexture | null;
  normalScale: number;
  depthBias: number;
  /** The side of its triangles that isn't drawn, see `findUnseen`. */
  unseen: number;
  /** Whether anything had it in this frame. One that nothing did isn't kept. */
  used: boolean;
  /** The solids that have it, in the scene and in what nothing hides. */
  slots: [number[], number[]];
}

/** How copies of a shape are read, from the one at `first` of the instance buffer on. */
interface Layout {
  vao: WebGLVertexArrayObject;
  first: number;
}

/** Copies that are drawn together, and which of those in the instance buffer is the first. */
interface Batch {
  look: Look;
  first: number;
  copies: number;
}

/** What an entity looks like, before it is known whether there is a look like it. The next entity's is written over it. */
const _look: Look = {
  shape: CUBE_VERTS, shader: undefined, picture: null, blend: undefined, cutoff: -1, smoothCut: false, holes: false,
  normalMap: null, normalScale: 1, depthBias: 0, unseen: 0, used: false, slots: [[], []],
};

function isSame(a: Look, b: Look): boolean {
  return a.shape === b.shape && a.shader === b.shader && a.picture === b.picture && a.blend === b.blend && a.cutoff === b.cutoff
    && a.smoothCut === b.smoothCut && a.holes === b.holes && a.normalMap === b.normalMap && a.normalScale === b.normalScale && a.depthBias === b.depthBias
    && a.unseen === b.unseen;
}

/** Entities to be drawn over one another as they are far from the camera. */
class Layer {
  /** The looks of solid shapes and meshes. */
  solids: Look[] = [];
  /**
   * What keeps its place in the order: flat shapes, outlines, and all that has a custom shader, which
   * may let what is behind it show. Solid copies with one shader and picture are drawn along with the first of them.
   */
  inOrder: number[][] = [];
  /** What can be seen through is drawn after the rest, the farthest first. */
  seeThrough: { slot: number; solid: boolean }[] = [];

  /** `at` is which of the lists of a look are its own. */
  constructor(readonly at: 0 | 1) {}

  clear(): void {
    this.solids.length = this.inOrder.length = this.seeThrough.length = 0;
  }

  isEmpty(): boolean {
    return this.solids.length + this.inOrder.length + this.seeThrough.length === 0;
  }
}

export class ScenePass {
  /** The scene, and what nothing in it hides. */
  private readonly scene = new Layer(0);
  private readonly over = new Layer(1);
  /** The looks there are, by shape, and the one each slot last had. */
  private readonly looks = new Map<Shape, Look[]>();
  private readonly lastLooks: (Look | undefined)[] = [];
  private texture: WebGLTexture | null = null;
  /** The program of copies that is in use, with the buffer of what is told of them bound. */
  private using: EntityProgram | null = null;
  /** The program of copies of meshes that bend, made once there is such a mesh. */
  private bent: { build: ProgramBuild | null; made: EntityProgram | null } | null = null;
  /** Programs of copies that do less, by which of `HOLES` and `LIGHT_SHADOWS` they have and whether they bend. The one with both draws until they are made. */
  private readonly lighter = new Map<string, { build: ProgramBuild | null; made: EntityProgram | null }>();
  /** Tells whether a program is made without waiting for it. Where nothing does, all is drawn by the ones with all parts. */
  private readonly progress: KHR_parallel_shader_compile | null;
  /** Whether any point or spot light casts shadows in this frame. */
  private lightShadows = false;
  /** Whether what is being drawn hides all that is behind it, but for the holes of its picture. */
  private hiding = false;
  /** How copies of each shape are read: by the default program, and by custom ones, which have all at the same places. */
  private readonly layouts = new WeakMap<Shape, [Layout?, Layout?]>();
  /** What the uniforms that differ between looks were last given. */
  private readonly told = new Map<WebGLUniformLocation | null, number[]>();
  private bias = 0;
  private unseen = 0;
  /** The meshes that were told to be missing. */
  private readonly missing = new Set<string>();

  /** The look of the copies to be drawn together, and how many there are. */
  private look: Look | null = null;
  private copies = 0;
  /** What is told of each, and how much of that is written. */
  private data: Float32Array;
  private written = 0;
  /** While solids are taken in, what is to be drawn once all of them are uploaded. */
  private batches: Batch[] | null = null;
  /** What every program is told of the scene. */
  private readonly block: SceneBlock;

  private constructor(
    private readonly inst: GlInstance,
    /** The program of what is drawn on its own, and that of copies. */
    private readonly single: EntityProgram,
    private readonly copied: EntityProgram,
    /** Whether a pixel has the samples it takes for what is cut out by its picture to have smooth edges. */
    private readonly smoothCuts: boolean,
  ) {
    const { gl } = inst;
    this.data = inst.instanceData;
    this.progress = gl.getExtension("KHR_parallel_shader_compile");
    this.block = new SceneBlock(gl);
    for (const { program } of [single, copied]) this.block.bind(program);
  }

  /** The pass of a scene in 3D, or null where its programs couldn't be made. */
  static create(inst: GlInstance): ScenePass | null {
    const { gl } = inst, smoothCuts = inst.samples > 0, frag = fragWith(allParts(smoothCuts));
    const [single, copied] = [VERT_3D_SRC, VERT_3D_INST_SRC].map(vert => startProgram(gl, vert, frag)).map(build => finishProgram(gl, build));
    return single && copied && new ScenePass(inst, findPlaces(gl, single), findPlaces(gl, copied), smoothCuts);
  }

  delete(): void {
    const { gl } = this.inst;
    const lighter = [...this.lighter.values(), ...this.bent ? [this.bent] : []].map(({ build, made }) => build?.program ?? made?.program);
    for (const program of [this.single.program, this.copied.program, ...lighter]) if (program) gl.deleteProgram(program);
    this.block.delete();
  }

  /** Have the program for meshes that bend made, for the first of them not to wait for all of it. */
  startBent(): void {
    this.bent ??= { build: startProgram(this.inst.gl, bend(VERT_3D_INST_SRC), fragWith(allParts(this.smoothCuts))), made: null };
  }

  private findBent(): EntityProgram | null {
    this.startBent();
    const { bent, inst: { gl } } = this;
    if (bent?.build) {
      const program = finishProgram(gl, bent.build);
      bent.build = null;
      if (program) {
        bent.made = findPlaces(gl, program);
        this.block.bind(program);
      }
    }
    return bent?.made ?? null;
  }

  /** The program to draw copies with that does the least, of those that are made. Null if none could be. */
  private findCopied(holes: boolean, bends: boolean): EntityProgram | null {
    const { lightShadows, smoothCuts } = this, all = bends ? this.findBent() : this.copied;
    if (!this.progress || (holes && lightShadows)) return all;
    // It has one of the two at the most
    const part = holes ? "HOLES" : lightShadows ? "LIGHT_SHADOWS" : "", key = bends ? `${part} bent` : part;
    let lighter = this.lighter.get(key);
    if (!lighter) {
      const parts = [part, holes && smoothCuts ? "SMOOTH_CUTS" : ""].filter(part => part);
      this.lighter.set(key, lighter = { build: startProgram(this.inst.gl, bends ? bend(VERT_3D_INST_SRC) : VERT_3D_INST_SRC, fragWith(parts)), made: null });
    }
    return lighter.made ?? all;
  }

  /** Take in the lighter programs that were made since the last frame. */
  private finishLighter(): void {
    const { inst: { gl }, progress } = this;
    for (const lighter of this.lighter.values()) {
      if (!progress || !lighter.build || !gl.getProgramParameter(lighter.build.program, progress.COMPLETION_STATUS_KHR)) continue;
      const program = finishProgram(gl, lighter.build);
      lighter.build = null;
      if (!program) continue;
      lighter.made = findPlaces(gl, program);
      this.block.bind(program);
    }
  }

  /** Start a frame, whose lights and shadows are known. */
  open(): void {
    const { inst } = this, { gl } = inst;
    this.scene.clear();
    this.over.clear();
    this.clearLooks();
    this.texture = null;
    this.bias = this.unseen = 0;
    this.look = null;
    this.copies = this.written = 0;
    this.data = instanceRoom(inst);

    gl.enable(gl.DEPTH_TEST);
    uploadLights(inst);
    this.lightShadows = inst.lights.shadows.used.length > 0;
    this.finishLighter();
    setCameraMatrices(inst);
    this.block.upload(inst);
  }

  /** Say once that a mesh isn't there. */
  private tellMissing(id: string, mesh: string): void {
    if (this.missing.has(mesh)) return;
    this.missing.add(mesh);
    console.warn(`[GL] '${id}' isn't drawn: no mesh '${mesh}' (register it with $glRegisterMesh)`);
  }

  /** Take in an entity, to be drawn with its layer. */
  add(slot: number, meta: EntityMeta): void {
    const { inst } = this, { store } = inst, d = store.data, b = slot * STRIDE;
    const { at, solids, inOrder, seeThrough } = meta.depthTest === false ? this.over : this.scene;
    const mesh = meshOf(inst, slot);
    if (meta.meshId && !mesh) {
      this.tellMissing(meta.id, meta.meshId);
      return;
    }
    // One that is see-through all over hides nothing, and a picture only where it is solid
    const clear = findSeeThrough(inst, slot, meta, mesh);
    if (clear) {
      seeThrough.push({ slot, solid: clear === "parts" });
      return;
    }
    // The first of the flat shapes in one plane is the one that is seen
    if ((!meta.meshId && !(d[b + F_SZ] > 0)) || this.isAlone(slot, meta)) {
      inOrder.push([slot]);
      return;
    }
    const look = this.findLook(slot, meta, mesh), slots = look.slots[at];
    if (slots.length === 0) {
      if (look.shader) inOrder.push(slots);
      else solids.push(look);
    }
    slots.push(slot);
  }

  /** Forget the slots of the looks, and those looks that nothing had. */
  private clearLooks(): void {
    for (const [shape, looks] of this.looks) {
      if (!looks.every(({ used }) => used)) {
        const kept = looks.filter(({ used }) => used);
        if (kept.length > 0) this.looks.set(shape, kept);
        else this.looks.delete(shape);
      }
      for (const look of looks) {
        look.used = false;
        look.slots[0].length = look.slots[1].length = 0;
      }
    }
  }

  /** How an entity that isn't drawn on its own looks. All that look the same are given the same one. */
  private findLook(slot: number, meta: EntityMeta, mesh: GpuMesh | undefined): Look {
    const { inst } = this, d = inst.store.data, b = slot * STRIDE;
    const shader = this.findShader(meta), picture = pictureOf(inst, meta, mesh);
    _look.shape = mesh ?? entityGeometry(meta, d[b + F_SZ]);
    _look.shader = shader;
    _look.picture = picture?.tex ?? null;
    _look.blend = meta.blend === "normal" ? undefined : meta.blend;
    // One without a picture isn't cut out
    _look.cutoff = shader || !picture ? -1 : findCutoff(meta, mesh) ?? -1;
    _look.smoothCut = this.isSmoothCut(meta, _look.cutoff, picture, d[b + F_CA] * d[b + F_OPACITY] * (mesh?.color[3] ?? 1));
    // Where it isn't known whether a picture can be seen through, it may be
    _look.holes = !!picture && _look.cutoff !== 0 && (_look.cutoff > 0 || picture.clear !== false)
      || inst.gone[slot] > 0;
    // A custom shader isn't given a normal map
    const normalName = shader ? undefined : meta.normalMap ?? mesh?.normalMap;
    const normals = normalName ? inst.textures.get(normalName) : undefined;
    _look.normalMap = normals?.tex ?? null;
    if (picture?.loose) void compressPicture(inst, picture, picture.solid || picture.clear === false ? "solid" : "clear");
    // Only two of its colors are kept, which doesn't do for one that is also shown
    if (normals?.loose && !inst.store.meta.some(other => other?.textureName === normalName)) void compressPicture(inst, normals, "normals");
    _look.normalScale = _look.normalMap ? meta.normalScale ?? mesh?.normalScale ?? 1 : 1;
    _look.depthBias = meta.depthBias ?? 0;
    _look.unseen = findUnseen(inst, slot, meta, mesh);

    const last = this.lastLooks[slot];
    if (last?.used && isSame(last, _look)) return last;
    let looks = this.looks.get(_look.shape);
    if (!looks) this.looks.set(_look.shape, looks = []);
    let look = looks.find(look => isSame(look, _look));
    if (!look) looks.push(look = { ..._look, slots: [[], []] });
    look.used = true;
    this.lastLooks[slot] = look;
    return look;
  }

  /** Draw the scene, with the sky behind it if `sky`. */
  drawScene(sky: boolean): void {
    this.drawLayer(this.scene, sky);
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
    this.block.clearOcclusion();
    this.drawLayer(this.over, false);
    return true;
  }

  /** Draw the sky where nothing is drawn yet. */
  private drawBehind(): void {
    const { inst } = this;
    this.useDepthBias(0);
    this.leaveOut(0);
    inst.gl.bindVertexArray(null);
    this.using = this.texture = null;
    inst.metricsDrawCalls += drawSky(inst, createProgram);
  }

  /** Draw the entities of a layer, those that are nearer over the others. */
  private drawLayer({ at, solids, inOrder, seeThrough }: Layer, sky: boolean): void {
    const { gl, distances } = this.inst;
    this.using = null;
    setBlendMode(gl, undefined);
    // After the solids it is only worked out where it is seen. What it may be seen through needs it to be there before
    const skyFirst = inOrder.length > 0 || solids.some(({ picture, holes, cutoff }) => picture && holes && cutoff < 0);
    if (sky && skyFirst) this.drawBehind();
    for (const slots of inOrder) for (const slot of slots) this.draw(slot);

    // The nearest solids first, for the pixels they cover not to be worked out for what is behind them,
    // and those that look the same together
    this.flush();
    this.hiding = true;
    const batches: Batch[] = this.batches = [];
    for (const { slots } of solids) sortNearest(slots[at], distances);
    for (const look of solids.sort((a, b) => distances[a.slots[at][0]] - distances[b.slots[at][0]])) {
      this.useLook(look);
      for (const slot of look.slots[at]) this.write(slot, look);
    }
    this.flush();
    this.batches = null;
    if (batches.length > 0) this.upload();
    for (const batch of batches) this.drawBatch(batch);
    this.hiding = false;
    if (sky && !skyFirst) this.drawBehind();

    // The occlusion at a pixel is that of the solid behind it
    if (seeThrough.length > 0) this.block.clearOcclusion();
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
    gl.bindVertexArray(null);
    gl.depthMask(true);
    this.useDepthBias(0);
    this.leaveOut(0);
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
    keepCoverage(this.inst, picture, cutoff);
    return this.smoothCuts && alpha >= 1 && (meta.blend ?? "normal") === "normal";
  }

  /** Draw an entity after those before it: on its own, or along with the ones that share its shape and look. */
  private draw(slot: number): void {
    const { store } = this.inst, meta = store.meta[slot];
    if (!meta) return;
    if (this.isAlone(slot, meta)) {
      this.flush();
      this.useDepthBias(meta.depthBias ?? 0);
      this.leaveOut(0);
      this.drawAlone(slot, meta);
      return;
    }
    const look = this.findLook(slot, meta, meshOf(this.inst, slot));
    this.useLook(look);
    this.write(slot, look);
  }

  /** Have what is taken in next look like this, once what is there is drawn unless it can be along with it. */
  private useLook(look: Look): void {
    const now = this.look;
    if (look === now) return;
    // The default shader is told per copy whether to show the picture, a custom one per draw
    if (now && !look.picture && !look.shader && (!look.holes || now.holes) && look.shape === now.shape && !now.shader && look.blend === now.blend
      && look.normalMap === now.normalMap && look.normalScale === now.normalScale && look.depthBias === now.depthBias
      && look.unseen === now.unseen) return;
    this.flush();
    this.look = look;
  }

  /** Take in an entity with this look as a copy. */
  private write(slot: number, { shape, picture }: Look): void {
    const { store, models, gone, bones } = this.inst, d = store.data, b = slot * STRIDE, meta = store.meta[slot];
    if (!meta) return;
    const mesh = shape instanceof Float32Array ? undefined : shape, tint = mesh?.color ?? WHITE;
    const o = this.data, m = slot * 16;
    let at = this.written;
    for (let i = 0; i < 16; i++) o[at++] = models[m + i];
    o[at++] = d[b + F_CR] * tint[0]; o[at++] = d[b + F_CG] * tint[1]; o[at++] = d[b + F_CB] * tint[2];
    o[at++] = d[b + F_CA] * tint[3] * d[b + F_OPACITY];
    // The part of its picture a shape shows. A mesh has its own laid out, and one that bends has where its bones start
    o[at++] = mesh ? mesh.skin ? bones.starts[slot] : 0 : d[b + F_U]; o[at++] = mesh ? 0 : d[b + F_V];
    o[at++] = mesh ? 1 : d[b + F_UW]; o[at++] = mesh ? 1 : d[b + F_UH];
    // One over its size along each axis squared, a parent's included, for its normals
    for (let col = m; col < m + 12; col += 4) o[at++] = 1 / (models[col] ** 2 + models[col + 1] ** 2 + models[col + 2] ** 2 || 1);
    // Whole numbers for what it is, and how much of it is gone between them
    o[at++] = (picture ? 1 : 0) + (meta.emissive ? 2 : 0) + gone[slot] * 0.99;
    this.written = at;
    this.copies++;
  }

  /** Draw the copies taken in so far, or have them drawn along with the other solids. */
  private flush(): void {
    const { look, copies, batches } = this;
    this.look = null;
    this.copies = 0;
    if (!look || copies === 0) return;
    const batch = { look, copies, first: this.written / INST_STRIDE - copies };
    if (batches) {
      batches.push(batch);
      return;
    }
    this.upload();
    this.drawBatch(batch);
  }

  /** Upload what is written of the copies. */
  private upload(): void {
    const { gl, instanceBuf } = this.inst;
    gl.bindBuffer(gl.ARRAY_BUFFER, instanceBuf);
    gl.bufferData(gl.ARRAY_BUFFER, this.data.subarray(0, this.written), gl.DYNAMIC_DRAW);
    this.written = 0;
  }

  /** Draw copies that are uploaded. */
  private drawBatch({ look, first, copies }: Batch): void {
    const { inst } = this, { gl } = inst;
    this.useDepthBias(look.depthBias);
    this.leaveOut(look.unseen);
    const { shape, shader, picture, blend, smoothCut, holes } = look, bends = !!skinOf(shape);
    const copied = shader ? null : this.findCopied(holes || !this.hiding, bends);
    if (shader) {
      if (bends && shader.bent === undefined) shader.bent = shader.makeBent?.() ?? null;
      this.useShader((bends && shader.bent) || shader);
      gl.vertexAttrib1f(this.single.attribs.a_useTexture, picture ? 1 : 0);
    } else if (copied) {
      if (copied !== this.using) gl.useProgram(copied.program);
      this.useMaps(look, copied);
      // All of its picture, for a layout that has no part of it
      if (bends) gl.vertexAttrib4f(PART_ATTRIBS.a_uvRect, 0, 0, 1, 1);
    } else return;
    this.using = copied;
    this.useLayout(shape, shader ? 1 : 0, first);

    if (picture) this.texture = bindTex(gl, picture, this.texture);
    this.openBlend(blend, smoothCut);
    drawCopies(gl, shape, gl.TRIANGLES, copies);
    this.closeBlend(blend, smoothCut);
  }

  /** Have copies of a shape read from its buffers and, from the `first` on, that of what is told of them, which is left bound. */
  private useLayout(shape: Shape, custom: 0 | 1, first: number): void {
    const { inst, copied: { attribs: at } } = this, { gl } = inst;
    let layouts = this.layouts.get(shape);
    if (!layouts) this.layouts.set(shape, layouts = []);
    const known = layouts[custom], layout = known ?? (layouts[custom] = { vao: gl.createVertexArray(), first });
    gl.bindVertexArray(layout.vao);
    if (known?.first === first) return;
    layout.first = first;

    // Every program has what a vertex carries at the same places
    const mesh = shape instanceof Float32Array ? null : shape;
    if (!known) {
      mesh?.vaos.push(layout.vao);
      const { vbo, ibo } = shape instanceof Float32Array ? findShapeBuffers(inst, shape) : shape;
      bindVertices(gl, vbo, mesh, true);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
      if (mesh) bindFollows(gl, mesh);
      gl.bindBuffer(gl.ARRAY_BUFFER, inst.instanceBuf);
    }

    // What is told of each copy, by where its 4 numbers start
    const { u_model: aModel, u_color: aColor } = COPY_ATTRIBS;
    const bends = skinOf(shape), start = first * INST_STRIDE_BYTES;
    const attrs = custom
      ? [[aModel, 0], [aModel + 1, 4], [aModel + 2, 8], [aModel + 3, 12], [aColor, 16], [at.a_color, 16]]
      : [...MODEL_ATTRIBS.map((name, i) => [at[name], i * 4]), [at.a_color, 16], ...bends ? [] : [[at.a_uvRect, 20]], [at.a_extra, 24]];
    for (const [attr, from] of attrs) {
      gl.vertexAttribPointer(attr, 4, gl.FLOAT, false, INST_STRIDE_BYTES, start + from * 4);
      if (known) continue;
      gl.enableVertexAttribArray(attr);
      gl.vertexAttribDivisor(attr, 1);
    }
    if (bends) gl.vertexAttribPointer(BONE_ATTRIBS.a_firstBone, 1, gl.FLOAT, false, INST_STRIDE_BYTES, start + 80);
  }

  /** Give a uniform of the program in use one number or three, unless it has them. */
  private tell(at: WebGLUniformLocation | null, x: number, y?: number, z?: number): void {
    const last = this.told.get(at), { gl } = this.inst;
    if (last && last[0] === x && last[1] === y && last[2] === z) return;
    if (y === undefined || z === undefined) gl.uniform1f(at, x);
    else gl.uniform3f(at, x, y, z);
    this.told.set(at, y === undefined || z === undefined ? [x] : [x, y, z]);
  }

  /** Draw an entity that has no mesh on its own. */
  private drawAlone(slot: number, meta: EntityMeta): void {
    const { inst, single: { attribs: at } } = this, { gl, store } = inst, d = store.data, b = slot * STRIDE;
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

    gl.bindVertexArray(null);
    this.using = null;
    if (shader) this.useShaderAlone(shader, slot, color);
    else this.useProgramAlone(slot, meta, cutoff);
    gl.bindBuffer(gl.ARRAY_BUFFER, inst.prog3dBuf);
    gl.bufferData(gl.ARRAY_BUFFER, _corners.subarray(0, count * STRIDE_3D), gl.DYNAMIC_DRAW);
    for (const [attr, size, from] of [[at.a_position, 3, 0], [at.a_normal, 3, 3], [at.a_color, 4, 6], [at.a_uv, 2, 10], [at.a_useTexture, 1, 12]]) {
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
    gl.uniform2f(u.u_resolution, this.inst.vpWidth, this.inst.vpHeight);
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
    const { inst, single: { program, at } } = this, { gl } = inst;
    gl.useProgram(program);
    gl.uniformMatrix4fv(at.u_model, false, inst.models, slot * 16, 16);
    this.tell(at.u_emissive, meta.emissive ? 1 : 0);
    this.tell(at.u_alphaCutoff, cutoff);
    this.tell(at.u_surface, ...surfaceUniform(inst));
    this.useNormalMap(at, (meta.normalMap && inst.textures.get(meta.normalMap)?.tex) || null, meta.normalScale ?? 1);
  }

  private useNormalMap(at: EntityProgram["at"], map: WebGLTexture | null, scale: number): void {
    this.tell(at.u_normalMapEnabled, map ? 1 : 0);
    if (!map) return;
    this.tell(at.u_normalScale, scale);
    this.bindMap("u_normalMap", map);
  }

  private bindMap(name: keyof typeof PICTURE_UNITS, map: WebGLTexture): void {
    const { gl } = this.inst;
    gl.activeTexture(gl.TEXTURE0 + PICTURE_UNITS[name]);
    gl.bindTexture(gl.TEXTURE_2D, map);
    gl.activeTexture(gl.TEXTURE0);
  }

  /** Give a program of copies what it doesn't read per copy. */
  private useMaps({ shape, cutoff, normalMap, normalScale }: Look, { at }: EntityProgram): void {
    const { inst } = this, { gl } = inst, mesh = shape instanceof Float32Array ? undefined : shape;
    this.tell(at.u_alphaCutoff, cutoff);
    this.useNormalMap(at, normalMap, normalScale);
    // A mesh with a picture of its glow has none until that is loaded, or it would light up all over
    const glowTex = mesh?.glowMap ? inst.textures.get(mesh.glowMap)?.tex : null;
    const [r, g, b] = mesh?.glow && (glowTex || !mesh.glowMap) ? mesh.glow : [0, 0, 0];
    this.tell(at.u_glow, r, g, b);
    this.tell(at.u_glowMapEnabled, glowTex ? 1 : 0);
    if (glowTex) this.bindMap("u_glowMap", glowTex);
    // Nor is one metal until the picture of where is loaded
    const surfaceTex = mesh?.surfaceMap ? inst.textures.get(mesh.surfaceMap)?.tex : null;
    this.tell(at.u_surface, ...surfaceUniform(inst, mesh?.roughness, mesh?.surfaceMap && !surfaceTex ? 0 : mesh?.metalness));
    this.tell(at.u_surfaceMapEnabled, surfaceTex ? 1 : 0);
    if (surfaceTex) this.bindMap("u_surfaceMap", surfaceTex);
  }

  /**
   * Have a draw go over what is there by its blend mode. A smooth cut has its edges cover as many of a pixel's samples as it is
   * of the pixel, in its own color, so what is behind it shows through the others whether it was drawn before or not.
   */
  private openBlend(mode: string | undefined, smoothCut: boolean): void {
    const { gl } = this.inst;
    if (mode) setBlendMode(gl, mode);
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

  /** Leave out this side of the triangles that are drawn next. What was taken in before is drawn already. */
  private leaveOut(unseen: number): void {
    if (unseen !== this.unseen) cullSide(this.inst.gl, unseen);
    this.unseen = unseen;
  }
}
