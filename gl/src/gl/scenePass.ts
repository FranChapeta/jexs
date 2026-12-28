/** Draws the entities of a 3D scene, those of one shape and look together. */

import { F_TZ } from "@jexs/physics";
import type { GlInstance } from "./types.js";
import { setCameraMatrices } from "./camera.js";
import type { CustomProgram } from "./customShader.js";
import { cullSide, drawCopies, groupCopies, sortByDistance, uploadCopies } from "./entity3d.js";
import { uploadLights } from "./lightCells.js";
import { PICTURE_UNITS, SceneBlock, bindShared } from "./lighting.js";
import { ALONG, CLEAR_ALL, CLEAR_PARTS, LAID, OVER, TEXT, type Look } from "./looks.js";
import { _projM, _viewM, bindTex } from "./math.js";
import { MultiDraw, findMaterial, type ManyDraws, type ShapeCopies } from "./multiDraw.js";
import { createProgram, finishProgram, setBlendMode, startProgram, type ProgramBuild } from "./program.js";
import { FRAG_3D_SRC, VERTEX_ATTRIBS, VERT_3D_SRC, bend, drawMany, packCopy } from "./shaders.js";
import { drawSky } from "./skybox.js";

/** A program that draws entities, and where the uniforms that differ between them are, by name. */
interface EntityProgram {
  program: WebGLProgram;
  at: Record<string, WebGLUniformLocation | null>;
}

/** One that may not be made yet, or can't be. */
interface Making {
  build: ProgramBuild | null;
  made: EntityProgram | null;
}

const ENTITY_UNIFORMS = [
  "copy_tint", "copy_draws", "u_eitherWay", "u_alphaCutoff", "u_surface", "u_surfaceMapEnabled", "u_glow", "u_glowMapEnabled", "u_normalMapEnabled", "u_normalScale",
];

const USE_TEXTURE = VERTEX_ATTRIBS.indexOf("a_useTexture");

const WHITE = [1, 1, 1, 1];

/** Have a program read what all of them do from where it is, and find the rest. */
function setUp(gl: WebGL2RenderingContext, program: WebGLProgram): EntityProgram {
  bindShared(gl, program, PICTURE_UNITS);
  return { program, at: Object.fromEntries(ENTITY_UNIFORMS.map(name => [name, gl.getUniformLocation(program, name)])) };
}

/** The fragment shader with the parts of these names in it, see `FRAG_3D_SRC`. */
const fragWith = (parts: string[]): string => parts.map(part => `#define ${part}\n`).join("") + FRAG_3D_SRC;

const allParts = (smoothCuts: boolean): string[] => ["HOLES", "LIGHT_SHADOWS", ...smoothCuts ? ["SMOOTH_CUTS"] : []];

/** Copies that are drawn together: of one shape, or of `many` that only differ in that and in their material. */
interface Batch {
  /** What the first of them have. */
  look: Look;
  parts: ShapeCopies[];
  many: ManyDraws | null;
  /** Whether parts of any may not be there. */
  holes: boolean;
  /** Whether they hide what is behind them. */
  writes: boolean;
}

/** Whether two looks only differ in their shape, material and picture. */
const isAlike = (a: Look, b: Look): boolean =>
  !a.shader && !b.shader && a.mode === b.mode && a.blend === b.blend && a.normalMap === b.normalMap && a.normalScale === b.normalScale
  && a.depthBias === b.depthBias && a.unseen === b.unseen && a.lineWidth === b.lineWidth && a.eitherWay === b.eitherWay;

/** Whether one call can draw the copies of both looks, whose shapes are others. */
const canShareCall = (a: Look, b: Look): boolean =>
  isAlike(a, b) && a.picture === b.picture && a.cutoff === b.cutoff && a.smoothCut === b.smoothCut && !a.mesh?.skin && !b.mesh?.skin
  && a.mesh?.glowMap === b.mesh?.glowMap && a.mesh?.surfaceMap === b.mesh?.surfaceMap && MultiDraw.canJoin(a.shape, b.shape);

export class ScenePass {
  private texture: WebGLTexture | null = null;
  /** The program that is in use, unless it is a custom one. */
  private using: EntityProgram | null = null;
  /** Whether a pixel has the samples it takes for what is cut out by its picture to have smooth edges. */
  private readonly smoothCuts: boolean;
  /** The program with all parts. */
  private readonly whole: Making;
  /** The program of meshes that bend, made once there is such a mesh. */
  private bent: Making | null = null;
  /** Programs that do less, by which of `HOLES` and `LIGHT_SHADOWS` they have and whether they bend. The one with both draws until they are made. */
  private readonly lighter = new Map<string, Making>();
  /** Tells whether a program is made without waiting for it. Where nothing does, all is drawn by the ones with all parts. */
  private readonly progress: KHR_parallel_shader_compile | null;
  /** Whether any point or spot light casts shadows in this frame. */
  private lightShadows = false;
  /** What the uniforms that differ between looks were last given. */
  private readonly told = new Map<WebGLUniformLocation | null, number[]>();
  private bias = 0;
  private unseen = 0;

  /** The slots of the solids of a layer, and of what in it is see-through, and all of it as it is uploaded. */
  private solids = new Uint32Array(0);
  private clear = new Uint32Array(0);
  /** The slots of what is drawn by its own z, and that z of each slot of them. */
  private ordered = new Uint32Array(0);
  private depths = new Float32Array(0);
  private copies = new Uint32Array(0);
  private written = 0;
  /** The slots of the MSDF text that is in view, by its own z. */
  readonly texts: number[] = [];
  /** What every program is told of the scene. */
  private readonly block: SceneBlock;

  constructor(private readonly inst: GlInstance) {
    this.smoothCuts = inst.samples > 0;
    this.whole = this.start(VERT_3D_SRC, allParts(this.smoothCuts));
    this.progress = inst.gl.getExtension("KHR_parallel_shader_compile");
    this.block = new SceneBlock(inst.gl);
  }

  delete(): void {
    for (const { build, made } of [this.whole, ...this.bent ? [this.bent] : [], ...this.lighter.values()]) {
      const program = build?.program ?? made?.program;
      if (program) this.inst.gl.deleteProgram(program);
    }
    this.block.delete();
  }

  private start(vert: string, parts: string[]): Making {
    return { build: startProgram(this.inst.gl, vert, fragWith(parts)), made: null };
  }

  /** Give a program that was started, which is waited for if it isn't made yet. Null if it can't be. */
  private finish(making: Making): EntityProgram | null {
    if (making.build) {
      const { gl } = this.inst, program = finishProgram(gl, making.build);
      making.build = null;
      making.made = program && setUp(gl, program);
      this.using = null;
    }
    return making.made;
  }

  /** Have the program for meshes that bend made, for the first of them not to wait for all of it. */
  startBent(): Making {
    return this.bent ??= this.start(bend(VERT_3D_SRC), allParts(this.smoothCuts));
  }

  /** The program that does the least of those that are made. Null if none could be. */
  private findProgram(holes: boolean, bends: boolean): EntityProgram | null {
    const { lightShadows, smoothCuts } = this, all = bends ? this.startBent() : this.whole;
    if (!this.progress || (holes && lightShadows)) return this.finish(all);
    // It has one of the two at the most
    const part = holes ? "HOLES" : lightShadows ? "LIGHT_SHADOWS" : "", key = bends ? `${part} bent` : part;
    let lighter = this.lighter.get(key);
    if (!lighter) {
      const parts = [part, holes && smoothCuts ? "SMOOTH_CUTS" : ""].filter(part => part);
      this.lighter.set(key, lighter = this.start(bends ? bend(VERT_3D_SRC) : VERT_3D_SRC, parts));
    }
    return lighter.made ?? this.finish(all);
  }

  /** The program for many shapes at once, or null while it isn't made. */
  private findMany(holes: boolean): EntityProgram | null {
    const { lightShadows, smoothCuts } = this, key = `${holes} ${lightShadows} many`;
    let many = this.lighter.get(key);
    if (!many) {
      const parts = allParts(smoothCuts).filter(part => part === "LIGHT_SHADOWS" ? lightShadows : holes), { vert, frag } = drawMany(VERT_3D_SRC, fragWith(parts), true);
      this.lighter.set(key, many = { build: startProgram(this.inst.gl, vert, frag), made: null });
    }
    return many.made;
  }

  /** Take in the lighter programs that were made since the last frame. */
  private finishLighter(): void {
    const { inst: { gl }, progress } = this;
    for (const lighter of this.lighter.values()) {
      if (progress && lighter.build && gl.getProgramParameter(lighter.build.program, progress.COMPLETION_STATUS_KHR)) this.finish(lighter);
    }
  }

  /** Start a frame, whose lights and shadows are known. */
  open(): void {
    const { inst } = this, { gl } = inst;
    this.texture = null;
    this.bias = this.unseen = 0;
    gl.enable(gl.DEPTH_TEST);
    uploadLights(inst);
    this.lightShadows = inst.lights.shadows.used.length > 0;
    this.finishLighter();
    setCameraMatrices(inst);
    this.block.upload(inst);
  }

  /** Draw the scene, with the sky behind it if `sky`. */
  drawScene(sky: boolean): void {
    this.texts.length = 0;
    this.drawLayer(0, sky);
    // What is drawn between the layers binds textures of its own
    this.texture = null;
  }

  /** Draw what nothing in the scene hides. Gives whether there is any. */
  drawOver(): boolean {
    const { inst: { gl, looks, distances, store } } = this;
    if (!(looks.all & OVER)) return false;
    let isAny = false;
    for (let slot = 0; slot < store.count && !isAny; slot++) isAny = distances[slot] !== Infinity && (looks.kinds[slot] & (OVER | TEXT)) === OVER;
    if (!isAny) return false;
    // With no depth left, nothing drawn so far hides it
    gl.clear(gl.DEPTH_BUFFER_BIT);
    // The occlusion at a pixel is that of what is behind it
    this.block.clearOcclusion();
    this.drawLayer(OVER, false);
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

  /** Draw the entities in view that are of a layer, those that are nearer over the others. */
  private drawLayer(layer: number, sky: boolean): void {
    const { inst, solids, clear, ordered, depths } = this, { gl, distances, looks, store } = inst, { count } = store, { kinds, numbers } = looks;
    if (count > solids.length) {
      [this.solids, this.clear, this.ordered] = [0, 1, 2].map(() => new Uint32Array(count * 2));
      this.depths = new Float32Array(count * 2);
      this.copies = new Uint32Array(MultiDraw.roomFor(count * 2));
      return this.drawLayer(layer, sky);
    }
    let many = 0, rest = 0, isSorted = true;
    for (let slot = 0; slot < count; slot++) {
      if (distances[slot] === Infinity) continue;
      const kind = kinds[slot];
      if (kind & TEXT ? layer !== 0 : (kind & OVER) !== layer) continue;
      if (!(kind & (LAID | CLEAR_ALL | CLEAR_PARTS | TEXT))) {
        solids[many++] = slot;
        continue;
      }
      // Sorting goes by the bits of it, which aren't the same for 0 and -0 unless something is added
      depths[slot] = store.ownNumbers(slot)[store.ownBase(slot) + F_TZ] + 0;
      if (rest > 0 && depths[slot] < depths[ordered[rest - 1]]) isSorted = false;
      ordered[rest++] = slot;
    }
    // What is flat may be one over another in one plane, and a custom shader may let what is behind it show
    const laid: number[] = [], along = new Map<number, number[]>();
    let seeThrough = 0;
    if (!isSorted) sortByDistance(ordered, rest, depths);
    for (let i = 0; i < rest; i++) {
      const slot = ordered[i], kind = kinds[slot];
      if (kind & TEXT) this.texts.push(slot);
      else if (kind & (CLEAR_ALL | CLEAR_PARTS)) clear[seeThrough++] = slot;
      else if (!(kind & ALONG)) laid.push(slot);
      else {
        // Solids with one shader and picture are drawn along with the first of them
        const others = along.get(numbers[slot]);
        if (others) others.push(slot);
        else {
          along.set(numbers[slot], [slot]);
          laid.push(slot);
        }
      }
    }

    this.written = 0;
    const under: Batch[] = [], middle: Batch[] = [], over: Batch[] = [];
    for (const slot of laid) {
      const others = kinds[slot] & ALONG ? along.get(numbers[slot]) : undefined;
      if (others) for (const other of others) this.write(under, other, true, true);
      else this.write(under, slot, true, true);
    }
    // The nearest solids first, for the pixels they cover not to be worked out for what is behind them,
    // and those that look the same together
    sortByDistance(solids, many, distances);
    this.writeSolids(middle, many);
    sortByDistance(clear, seeThrough, distances, true);
    for (let i = 0; i < seeThrough; i++) this.write(over, clear[i], true, (kinds[clear[i]] & CLEAR_PARTS) !== 0);
    this.upload([...under, ...middle, ...over]);

    this.using = null;
    setBlendMode(gl, undefined);
    // After the solids it is only worked out where it is seen. What it may be seen through needs it to be there before
    const skyFirst = under.length > 0 || middle.some(({ look: { picture, holes, cutoff } }) => picture && holes && cutoff < 0);
    if (sky && skyFirst) this.drawBehind();
    for (const batch of under) this.drawBatch(batch);
    for (const batch of middle) this.drawBatch(batch);
    if (sky && !skyFirst) this.drawBehind();

    // The occlusion at a pixel is that of the solid behind it
    if (over.length > 0) this.block.clearOcclusion();
    let writes = true;
    for (const batch of over) {
      if (batch.writes !== writes) gl.depthMask(batch.writes);
      writes = batch.writes;
      this.drawBatch(batch);
    }
    gl.bindVertexArray(null);
    gl.depthMask(true);
    this.useDepthBias(0);
    this.leaveOut(0);
  }

  /** Upload all that was written, and what draws of many shapes need to know. */
  private upload(batches: Batch[]): void {
    const { inst, copies, written } = this, { multiDraw } = inst;
    if (written === 0) return;
    let end = written;
    multiDraw?.start();
    for (const batch of batches) {
      if (!multiDraw || batch.parts.length === 1) continue;
      batch.many = multiDraw.take(batch.parts, copies, end);
      end = batch.many.end;
    }
    uploadCopies(inst, copies, written, end);
    if (end > written) multiDraw?.uploadMaterials(inst);
  }

  /** Take in copies that were written after those before them, to be drawn along with them if they can be. */
  private join(batches: Batch[], look: Look, first: number, count: number, holes: boolean, writes: boolean): void {
    const batch = batches[batches.length - 1], last = batch?.parts[batch.parts.length - 1], part = { shape: look.shape, first, count, look: look.id };
    if (last && batch.writes === writes && (batch.holes || !holes)) {
      const now = this.inst.looks.looks.list[last.look];
      // Each copy tells whether it shows the picture
      if (look === now || (now && !look.picture && look.shape === now.shape && isAlike(look, now))) {
        last.count += count;
        return;
      }
      if (this.inst.multiDraw && canShareCall(batch.look, look)) {
        batch.parts.push(part);
        return;
      }
    }
    batches.push({ look, parts: [part], many: null, holes, writes });
  }

  /** Take in an entity after those before it. */
  private write(batches: Batch[], slot: number, holes: boolean, writes: boolean): void {
    const { looks, gone } = this.inst, look = looks.looks.list[looks.numbers[slot]];
    if (!look) return;
    this.copies[this.written] = packCopy(slot, !!look.picture, gone[slot]);
    this.join(batches, look, this.written, 1, holes, writes);
    this.written++;
  }

  /** Take in the first of the solids, those that look the same next to each other. */
  private writeSolids(batches: Batch[], many: number): void {
    const { inst: { looks, gone }, copies, solids } = this;
    for (const { id, first, count } of groupCopies(solids, many, looks.numbers, copies, this.written)) {
      const look = looks.looks.list[id];
      if (!look) continue;
      // Those that fade out come last, as only they need the slower program
      let whole = 0;
      const fading: number[] = [];
      for (let i = first; i < first + count; i++) {
        const slot = copies[i];
        if (gone[slot] > 0) fading.push(slot);
        else copies[first + whole++] = packCopy(slot, !!look.picture, 0);
      }
      fading.forEach((slot, i) => { copies[first + whole + i] = packCopy(slot, !!look.picture, gone[slot]); });
      if (whole > 0) this.join(batches, look, first, whole, look.holes, true);
      if (fading.length > 0) this.join(batches, look, first + whole, fading.length, true, true);
    }
    this.written += many;
  }

  /** Draw copies that are uploaded: all at once, or those of each shape while that can't be. */
  private drawBatch({ look, parts, many, holes }: Batch): void {
    const program = many && this.findMany(holes);
    if (program) this.draw(look, holes, program, () => this.inst.multiDraw?.draw(this.inst, look.shape, look.mode, many, program.at.copy_draws));
    else for (const { shape, first, count, look: id } of parts) {
      const own = parts.length === 1 ? look : this.inst.looks.looks.list[id] ?? look;
      this.draw(own, holes, null, () => drawCopies(this.inst, shape, look.mode, first, count));
    }
  }

  /** Draw something with a look, by the program that is given or the one that does for it. */
  private draw(look: Look, holes: boolean, given: EntityProgram | null, run: () => void): void {
    const { inst } = this, { gl } = inst;
    this.useDepthBias(look.depthBias);
    this.leaveOut(look.unseen);
    const { mesh, shader, picture, blend, smoothCut, lineWidth } = look, bends = !!mesh?.skin;
    if (shader) {
      const custom = shader.find(bends);
      if (!custom) return;
      this.useShader(custom, mesh?.color ?? WHITE);
      gl.vertexAttrib1f(USE_TEXTURE, picture ? 1 : 0);
      this.using = null;
    } else {
      const program = given ?? this.findProgram(holes, bends);
      if (!program) return;
      if (program !== this.using) gl.useProgram(program.program);
      this.using = program;
      this.useLook(look, program);
    }

    if (picture) this.texture = bindTex(gl, picture.tex, this.texture);
    if (lineWidth > 0) gl.lineWidth(lineWidth);
    if (blend) setBlendMode(gl, blend);
    if (smoothCut) {
      // Its edges cover as many of a pixel's samples as it is of the pixel, in its own color, so what is behind it shows
      // through the others whether it was drawn before or not
      gl.enable(gl.SAMPLE_ALPHA_TO_COVERAGE);
      gl.blendFuncSeparate(gl.ONE, gl.ZERO, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    }
    run();
    inst.metricsDrawCalls++;
    if (smoothCut) gl.disable(gl.SAMPLE_ALPHA_TO_COVERAGE);
    if (blend || smoothCut) setBlendMode(gl, undefined);
  }

  /** Give a uniform of the program in use one number, three or four, unless it has them. */
  private tell(at: WebGLUniformLocation | null, x: number, y = 0, z = 0, w?: number): void {
    if (!at) return;
    const last = this.told.get(at);
    if (!last) this.told.set(at, [x, y, z, w ?? 0]);
    else if (last[0] === x && last[1] === y && last[2] === z && last[3] === (w ?? 0)) return;
    else {
      last[0] = x;
      last[1] = y;
      last[2] = z;
      last[3] = w ?? 0;
    }
    if (w !== undefined) this.inst.gl.uniform4f(at, x, y, z, w);
    else this.inst.gl.uniform3f(at, x, y, z);
  }

  private tellOne(at: WebGLUniformLocation | null, x: number): void {
    if (!at) return;
    const last = this.told.get(at);
    if (last?.[0] === x) return;
    if (last) last[0] = x;
    else this.told.set(at, [x]);
    this.inst.gl.uniform1f(at, x);
  }

  /** Use a custom shader. A uniform it doesn't have is null, which these calls ignore. */
  private useShader({ program, uniforms: u }: CustomProgram, tint: number[]): void {
    const { inst } = this, { gl } = inst;
    gl.useProgram(program);
    gl.uniform4fv(u.copy_tint, tint);
    gl.uniformMatrix4fv(u.u_projection, false, _projM);
    gl.uniformMatrix4fv(u.u_view, false, _viewM);
    gl.uniform3fv(u.u_lightDir, inst.lights.sunDirs, 0, 3);
    gl.uniform1f(u.u_ambient, inst.ambient);
    gl.uniform1f(u.u_time, inst.lastTime / 1000);
    if (u.u_time) inst.playing = true;
    gl.uniform2f(u.u_resolution, this.inst.vpWidth, this.inst.vpHeight);
    gl.uniform1i(u.u_texture, 0);
  }

  private bindMap(name: keyof typeof PICTURE_UNITS, map: WebGLTexture): void {
    const { gl } = this.inst;
    gl.activeTexture(gl.TEXTURE0 + PICTURE_UNITS[name]);
    gl.bindTexture(gl.TEXTURE_2D, map);
    gl.activeTexture(gl.TEXTURE0);
  }

  /** Give the program in use what all copies with a look share. */
  private useLook(look: Look, { at }: EntityProgram): void {
    const { cutoff, normalMap, normalScale, eitherWay } = look, { tint: [red, green, blue, alpha], surface, glow, glowTex, surfaceTex } = findMaterial(this.inst, look);
    this.tell(at.copy_tint, red, green, blue, alpha);
    this.tell(at.u_surface, ...surface);
    this.tell(at.u_glow, glow[0], glow[1], glow[2]);
    this.tellOne(at.u_eitherWay, eitherWay ? 1 : 0);
    this.tellOne(at.u_alphaCutoff, cutoff);
    this.tellOne(at.u_normalMapEnabled, normalMap ? 1 : 0);
    if (normalMap) {
      this.tellOne(at.u_normalScale, normalScale);
      this.bindMap("u_normalMap", normalMap.tex);
    }
    this.tellOne(at.u_glowMapEnabled, glowTex ? 1 : 0);
    if (glowTex) this.bindMap("u_glowMap", glowTex);
    this.tellOne(at.u_surfaceMapEnabled, surfaceTex ? 1 : 0);
    if (surfaceTex) this.bindMap("u_surfaceMap", surfaceTex);
  }

  /** Draw what follows as if it were this much farther from the camera, or nearer when it is under 0. */
  private useDepthBias(bias: number): void {
    if (bias === this.bias) return;
    const { gl } = this.inst;
    this.bias = bias;
    if (bias === 0) gl.disable(gl.POLYGON_OFFSET_FILL);
    else gl.enable(gl.POLYGON_OFFSET_FILL);
    gl.polygonOffset(bias, bias);
  }

  /** Leave out this side of the triangles that are drawn next. */
  private leaveOut(unseen: number): void {
    if (unseen !== this.unseen) cullSide(this.inst.gl, unseen);
    this.unseen = unseen;
  }
}
