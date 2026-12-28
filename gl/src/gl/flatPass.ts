/** Draws what is flat: the entities of a 2D scene with its tilemaps and trails, and the MSDF text over a 3D one. */

import {
  STRIDE, F_CR, F_FLAGS, F_OPACITY, F_PQX, F_PX, F_QZ, F_SX, F_SY, F_TZ, F_U, FLAG_ORIGIN, FLAG_PINNED, FLAG_VISIBLE, sortSlots, type EntityMeta,
} from "@jexs/physics";
import type { GlInstance, TextureInfo } from "./types.js";
import { CIRCLE_VERTS, QUAD_VERTS, TRI_VERTS, flatShape } from "./geometry.js";
import { readPlace } from "./entity3d.js";
import { KINDS, type FlatDraw } from "./flatBatch.js";
import { playFrames } from "./frameAnimation.js";
import { bindTex } from "./math.js";
import { entityTextLayout } from "./msdfText.js";
import { setBlendMode } from "./program.js";
import { measureText } from "./textRendering.js";
import { renderTrails } from "./trails.js";

/** The geometry of each flat shape when it is drawn alone. */
const FLAT_VERTS = { circle: CIRCLE_VERTS, triangle: TRI_VERTS, quad: QUAD_VERTS };
/** The types drawn on their own, not along with others. */
const isLoose = ({ type }: EntityMeta) => type === "points" || type === "line" || type === "line-strip" || type === "mesh";

/** How many frames an entity's own vertices are kept on the card after they were last drawn. */
const KEPT = 8;

const _color = new Float32Array(4), _uv = new Float32Array(4), _place = new Float32Array(9);

/** What a slot is drawn as. */
interface FlatLook {
  /** Which of `KINDS`, or -1 for one that is drawn on its own. */
  kind: number;
  picture: TextureInfo | undefined;
  /** None for `normal`. */
  blend: string | undefined;
  /** Whether its vertices can put it anywhere. */
  anywhere: boolean;
  animated: boolean;
}

/** What is drawn at once: copies, or a slot on its own. */
interface Step {
  draw: FlatDraw | null;
  slot: number;
  pinned: boolean;
  blend: string | undefined;
}

export class FlatPass {
  /** From where entities are to the screen as the camera has it, and for pinned ones, as if there were none. */
  private readonly projCam = new Float32Array(9);
  private readonly projBase = new Float32Array(9);
  private width = 0;
  private height = 0;
  /** What the camera sees, as the box around it when it is turned. */
  private left = 0;
  private right = 0;
  private top = 0;
  private bottom = 0;

  /** What each slot is drawn as, and what the clock of the store and all that this is found by besides it were by then. */
  private readonly looks: (FlatLook | null)[] = [];
  private seen = -1;
  private changes = -1;

  /** The slots of a 2D scene in the order they are drawn, as `update` left it: by their own z, and by slot where that is the same. */
  order = new Uint32Array(0);
  /** The z each slot is sorted by. */
  private depths = new Float32Array(0);

  /** What is drawn in this frame, in order, and what all that is in the batch shares. */
  private readonly steps: Step[] = [];
  private pinned = false;
  private blend: string | undefined;

  /** The vertices of what is drawn on its own, by the array they were given in, which is replaced and never changed. */
  private readonly vertices = new Map<number[] | Float32Array, { buffer: WebGLBuffer; count: number; frame: number }>();
  private frame = 0;
  /** Whether the program of entities drawn alone is in use, and the texture bound for it. */
  private alone = false;
  private texture: WebGLTexture | null = null;

  constructor(private readonly inst: GlInstance) {}

  delete(): void {
    for (const { buffer } of this.vertices.values()) this.inst.gl.deleteBuffer(buffer);
    this.vertices.clear();
  }

  /** Start a frame of `vw` by `vh`, in the units entities are placed in. */
  private open(vw: number, vh: number): void {
    const { camera: cam, batch } = this.inst, turned = -(cam.rotation + cam.shakeAngle) * Math.PI / 180;
    const cos = Math.cos(turned), sin = Math.sin(turned), zoom = cam.zoom || 1;
    this.width = vw;
    this.height = vh;

    // Moved by the camera, then turned and scaled about the middle of the view
    const cx = vw / 2, cy = vh / 2, tx = -cam.x + cam.shakeX, ty = -cam.y + cam.shakeY;
    const ox = tx - cx, oy = ty - cy;
    const fx = zoom * cos * ox - zoom * sin * oy + cx, fy = zoom * sin * ox + zoom * cos * oy + cy;
    const c = this.projCam;
    c[0] = 2 * zoom * cos / vw; c[1] = -2 * zoom * sin / vh; c[2] = 0;
    c[3] = -2 * zoom * sin / vw; c[4] = -2 * zoom * cos / vh; c[5] = 0;
    c[6] = 2 * fx / vw - 1; c[7] = -2 * fy / vh + 1; c[8] = 1;
    const p = this.projBase;
    p[0] = 2 / vw; p[1] = 0; p[2] = 0;
    p[3] = 0; p[4] = -2 / vh; p[5] = 0;
    p[6] = -1; p[7] = 1; p[8] = 1;

    const halfW = (vw * Math.abs(cos) + vh * Math.abs(sin)) / (2 * zoom);
    const halfH = (vw * Math.abs(sin) + vh * Math.abs(cos)) / (2 * zoom);
    this.left = cx - tx - halfW; this.right = cx - tx + halfW;
    this.top = cy - ty - halfH; this.bottom = cy - ty + halfH;

    batch.start();
    this.steps.length = 0;
    this.pinned = false;
    this.blend = undefined;
    this.alone = false;
    this.texture = null;
    this.frame++;
  }

  /** Take in what has changed in the store of a 2D scene, or in what it is drawn with. Do it before anything of a frame is drawn. */
  update(): void {
    const { inst, looks, seen } = this, { store, textures, shaders, msdfFonts } = inst, { rows, meta: metas, lookTouched, count } = store;
    if (store.clock !== seen) {
      for (let slot = 0; slot < count; slot++) {
        const meta = metas[slot];
        if (lookTouched[slot] > seen && meta?.text && !meta.text.drawn && rows[slot * STRIDE + F_FLAGS] & FLAG_VISIBLE) measureText(inst, slot, meta, meta.text);
      }
    }
    const changes = textures.changes + shaders.changes + msdfFonts.changes, again = changes !== this.changes;
    if (store.clock === seen && !again) return;
    if (this.depths.length < count) {
      const { depths } = this;
      this.order = new Uint32Array(store.capacity);
      this.depths = new Float32Array(store.capacity);
      this.depths.set(depths);
    }
    const { depths } = this, { placed } = store;
    let reordered = looks.length !== count;
    for (let slot = 0; slot < count; slot++) {
      if (again || lookTouched[slot] > seen) looks[slot] = this.findLook(slot, metas[slot]);
      if (placed[slot] <= seen) continue;
      // With 0 added, there is no -0 to be sorted before it
      const z = store.ownNumbers(slot)[store.ownBase(slot) + F_TZ] + 0;
      if (z === depths[slot]) continue;
      depths[slot] = z;
      reordered = true;
    }
    looks.length = count;
    if (reordered) this.sort(count);
    this.seen = store.clock;
    this.changes = changes;
  }

  private sort(count: number): void {
    const { order, depths } = this;
    let isSorted = true;
    for (let slot = 0; slot < count; slot++) {
      order[slot] = slot;
      if (slot > 0 && depths[slot] < depths[slot - 1]) isSorted = false;
    }
    if (!isSorted) sortSlots(order, count, depths);
  }

  /** What a slot is drawn as, or null when it isn't. */
  private findLook(slot: number, meta: EntityMeta | null): FlatLook | null {
    const { store: { rows }, textures, msdfFonts } = this.inst;
    if (!meta || !(rows[slot * STRIDE + F_FLAGS] & FLAG_VISIBLE) || meta.type === "pivot" || meta.type === "light" || meta.model) return null;
    const blend = meta.blend === "normal" ? undefined : meta.blend, anywhere = !!meta.vertices, animated = !!meta.anim;
    const msdf = meta.text?.msdf;
    if (msdf) return msdfFonts.has(msdf.font) ? { kind: KINDS.letter, picture: undefined, blend, anywhere, animated } : null;
    const picture = meta.textureName ? textures.get(meta.textureName) : undefined;
    return { kind: meta.shader || meta.vertices || isLoose(meta) ? -1 : KINDS[flatShape(meta.type)], picture, blend, anywhere, animated };
  }

  /** Draw a 2D scene of `vw` by `vh`, with its animations `delta` seconds further. */
  drawScene(vw: number, vh: number, delta: number): void {
    const { inst, looks, order } = this, { store, batch, camera } = inst, { rows, parents, count } = store;
    this.open(vw, vh);
    // What is drawn is on its way from where it was a step before
    const back = store.between ? 1 - store.interpolationAlpha : 0;
    for (let i = 0; i < count; i++) {
      const slot = order[i], look = looks[slot];
      if (!look) continue;
      const b = slot * STRIDE, pinned = (rows[b + F_FLAGS] & FLAG_PINNED) !== 0 || (parents[slot] !== -1 && store.isPinned(slot));
      // What is on the screen isn't in the scene that another camera sees
      if ((pinned && camera.size) || !(look.anywhere || this.isInView(rows, b, back, pinned))) continue;
      if (look.animated) playFrames(inst, slot, delta);
      if (look.kind === -1) {
        this.close();
        this.steps.push({ draw: null, slot, pinned, blend: look.blend });
      } else if (look.kind === KINDS.letter) this.addText(slot, pinned);
      else {
        this.join(pinned, look.blend, look.picture?.tex);
        batch.add(slot, look.kind, look.picture?.tex);
      }
    }
    this.close();
    inst.rowTable.upload(store);
    batch.upload();
    this.drawGround();
    this.drawSteps();
  }

  /** Draw the MSDF text of these slots over what is there. */
  drawTexts(slots: number[], vw: number, vh: number): void {
    this.open(vw, vh);
    for (const slot of slots) this.addText(slot, this.inst.store.isPinned(slot));
    this.close();
    this.inst.batch.upload();
    this.drawSteps();
  }

  /** Draw the tilemaps and trails, which are under all entities. */
  private drawGround(): void {
    const { inst } = this;
    for (const { tiles, vbo, textureName } of inst.tilemaps.values()) {
      if (tiles > 0) inst.metricsDrawCalls += inst.batch.drawBuffer(vbo, tiles, inst.textures.get(textureName)?.tex ?? null, this.projCam);
    }
    inst.metricsDrawCalls += renderTrails(inst, this.projCam, this.projBase);
  }

  /** Whether an entity may be in view. */
  private isInView(rows: Float32Array, b: number, back: number, pinned: boolean): boolean {
    const w = rows[b + F_SX], h = rows[b + F_SY];
    const midX = rows[b] + (rows[b + F_PX] - rows[b]) * back + w / 2, midY = rows[b + 1] + (rows[b + F_PX + 1] - rows[b + 1]) * back + h / 2;
    // Turned, it reaches half its diagonal from its center
    const reach = rows[b + F_QZ] !== 0 || (back > 0 && rows[b + F_PQX + 2] !== 0) ? Math.sqrt(w * w + h * h) / 2 : 0;
    const reachX = reach || Math.abs(w) / 2, reachY = reach || Math.abs(h) / 2;
    if (pinned) return !(midX + reachX < 0 || midX - reachX > this.width || midY + reachY < 0 || midY - reachY > this.height);
    return !(midX + reachX < this.left || midX - reachX > this.right || midY + reachY < this.top || midY - reachY > this.bottom);
  }

  /** Have an entity's MSDF text drawn after what is before it. */
  private addText(slot: number, pinned: boolean): void {
    const { inst } = this, { text, blend } = inst.store.meta[slot] ?? {}, msdf = text?.msdf, font = msdf && inst.msdfFonts.get(msdf.font);
    if (!text || !font) return;
    this.join(pinned, blend === "normal" ? undefined : blend, font.tex);
    inst.batch.addText(slot, entityTextLayout(text, font.font, msdf.size), font.font, font.tex);
  }

  /** Have what is in the batch drawn after the steps so far. */
  private close(): void {
    const draw = this.inst.batch.close();
    if (draw) this.steps.push({ draw, slot: -1, pinned: this.pinned, blend: this.blend });
  }

  /** Get the batch ready for an entity, by closing it first if that can't be drawn along with what is in it. */
  private join(pinned: boolean, blend: string | undefined, picture: WebGLTexture | undefined): void {
    if (pinned === this.pinned && blend === this.blend && (!picture || this.inst.batch.hasRoom(picture))) return;
    this.close();
    this.pinned = pinned;
    this.blend = blend;
  }

  private drawSteps(): void {
    const { inst } = this, { gl, batch } = inst;
    for (const { draw, slot, pinned, blend } of this.steps) {
      const projection = pinned ? this.projBase : this.projCam;
      setBlendMode(gl, blend);
      if (draw) {
        batch.draw(draw, projection, blend === "multiply" || blend === "screen");
        this.alone = false;
        this.texture = null; // the batch binds its own
      } else this.drawAlone(slot, projection);
      if (blend) setBlendMode(gl, undefined);
      inst.metricsDrawCalls++;
    }
    for (const [given, { buffer, frame }] of this.vertices) {
      if (frame > this.frame - KEPT) continue;
      gl.deleteBuffer(buffer);
      this.vertices.delete(given);
    }
  }

  /** Bind these vertices for a program that reads them at `location`, and give how many there are. */
  private bindVertices(given: number[] | Float32Array, location: number): number {
    const { gl } = this.inst;
    let kept = this.vertices.get(given);
    if (kept) gl.bindBuffer(gl.ARRAY_BUFFER, kept.buffer);
    else {
      this.vertices.set(given, kept = { buffer: gl.createBuffer(), count: given.length / 2, frame: 0 });
      gl.bindBuffer(gl.ARRAY_BUFFER, kept.buffer);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(given), gl.STATIC_DRAW);
    }
    kept.frame = this.frame;
    gl.enableVertexAttribArray(location);
    gl.vertexAttribPointer(location, 2, gl.FLOAT, false, 0, 0);
    return kept.count;
  }

  /** Set `_place`, `_color` and `_uv` to where an entity is, its color, and the part of its picture it shows. */
  private read(slot: number): void {
    const { store } = this.inst, { rows } = store, b = slot * STRIDE, place = readPlace(store, slot);
    const qz = place[5], qw = place[6], cos = qw * qw - qz * qz, sin = 2 * qz * qw;
    const w = rows[b + F_SX], h = rows[b + F_SY], inPlace = rows[b + F_FLAGS] & FLAG_ORIGIN ? 0 : 0.5;
    _place[0] = w * cos; _place[1] = w * sin; _place[2] = 0;
    _place[3] = -h * sin; _place[4] = h * cos; _place[5] = 0;
    _place[6] = place[0] + (w - w * cos + h * sin) * inPlace;
    _place[7] = place[1] + (h - w * sin - h * cos) * inPlace;
    _place[8] = 1;
    for (let k = 0; k < 4; k++) {
      _color[k] = rows[b + F_CR + k];
      _uv[k] = rows[b + F_U + k];
    }
    _color[3] *= rows[b + F_OPACITY];
  }

  /** Draw an entity that has a shader or vertices of its own, or is made of points or lines. */
  private drawAlone(slot: number, projection: Float32Array): void {
    const { inst } = this, { gl } = inst, meta = inst.store.meta[slot];
    if (!meta) return;
    const shader = meta.shader ? inst.shaders.get(meta.shader)?.find() : undefined, own = shader?.uniforms;
    if (shader && own) {
      this.alone = false;
      gl.useProgram(shader.program);
      if (own.u_projection) gl.uniformMatrix3fv(own.u_projection, false, projection);
      if (own.u_time) {
        gl.uniform1f(own.u_time, inst.lastTime / 1000);
        inst.playing = true;
      }
      if (own.u_resolution) gl.uniform2f(own.u_resolution, inst.vpWidth, inst.vpHeight);
      if (own.u_texture) gl.uniform1i(own.u_texture, 0);
    } else {
      if (!this.alone) {
        gl.useProgram(inst.program);
        gl.uniform1i(inst.uTexture, 0);
        this.alone = true;
      }
      gl.uniformMatrix3fv(inst.uProjection, false, projection);
    }

    const shape = flatShape(meta.type), count = this.bindVertices(meta.vertices ?? FLAT_VERTS[shape], shader?.aPosition ?? inst.aPosition);
    this.read(slot);
    gl.uniform4fv(own ? own.u_color : inst.uColor, _color);
    gl.uniform4fv(own ? own.u_uvRect : inst.uUvRect, _uv);
    const picture = this.looks[slot]?.picture;
    if (picture) this.texture = bindTex(gl, picture.tex, this.texture);
    gl.uniform1i(own ? own.u_useTexture : inst.uUseTexture, picture ? 1 : 0);
    if (meta.type === "points") gl.uniform1f(own ? own.u_pointSize : inst.uPointSize, 4 * inst.vpHeight / inst.canvasViewHeight);
    gl.uniformMatrix3fv(own ? own.u_transform : inst.uTransform, false, _place);

    if ((meta.type === "line" || meta.type === "line-strip") && meta.lineWidth) gl.lineWidth(meta.lineWidth);
    const mode = meta.type === "points" ? gl.POINTS
      : (meta.vertices ? meta.type : shape) === "circle" ? gl.TRIANGLE_FAN
        : meta.type === "line" ? gl.LINES
          : meta.type === "line-strip" ? gl.LINE_STRIP
            : gl.TRIANGLES;
    gl.drawArrays(mode, 0, count);
  }
}
