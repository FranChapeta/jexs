/** Draws what is flat: the entities of a 2D scene with its tilemaps and trails, and the MSDF text over a 3D one. */

import {
  STRIDE, F_SX, F_SY, F_CR, F_CG, F_CB, F_CA, F_U, F_V, F_UW, F_UH, F_OPACITY, type EntityMeta,
} from "@jexs/physics";
import type { GlInstance } from "./types.js";
import { CIRCLE_VERTS, QUAD_VERTS, TRI_VERTS, flatShape } from "./geometry.js";
import { bindTex } from "./math.js";
import { entityTextLayout } from "./msdfText.js";
import { setBlendMode } from "./program.js";
import { renderTrails } from "./trails.js";

/** The geometry of each flat shape when it is drawn alone. */
const FLAT_VERTS = { circle: CIRCLE_VERTS, triangle: TRI_VERTS, quad: QUAD_VERTS };
/** The types drawn on their own, not along with others. */
const isLoose = ({ type }: EntityMeta) => type === "points" || type === "line" || type === "line-strip" || type === "mesh";

const _color = new Float32Array(4), _uv = new Float32Array(4), _place = new Float32Array(9);

/** The vertices entities have of their own. `meta.vertices` is only ever replaced whole, so each array is converted once. */
const _customVerts = new WeakMap<number[], Float32Array>();
function customVerts(v: number[]): Float32Array {
  let f = _customVerts.get(v);
  if (!f) _customVerts.set(v, f = new Float32Array(v));
  return f;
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
  /** What all that is in the batch shares. */
  private pinned = false;
  private blend: string | undefined;
  /** Whether the program of entities drawn alone is in use, and the texture bound for it. */
  private alone = false;
  private texture: WebGLTexture | null = null;

  constructor(private readonly inst: GlInstance) {}

  /** Start a frame of `vw` by `vh`, in the units entities are placed in. */
  open(vw: number, vh: number): void {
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

    batch.open();
    this.pinned = false;
    this.blend = undefined;
    this.alone = false;
    this.texture = null;
  }

  /** Draw the tilemaps and trails, which are under all entities. */
  drawGround(): void {
    const { inst } = this;
    for (const { tiles, vbo, textureName } of inst.tilemaps.values()) {
      if (tiles === 0) continue;
      inst.batch.drawBuffer(vbo, tiles, inst.textures.get(textureName)?.tex ?? null, this.projCam);
      inst.metricsDrawCalls++;
    }
    inst.metricsDrawCalls += renderTrails(inst, this.projCam, this.projBase);
  }

  /** Whether an entity may be in view. Vertices of its own can put it anywhere. */
  isInView(slot: number, meta: EntityMeta, pinned: boolean): boolean {
    if (meta.vertices) return true;
    const { store } = this.inst, d = store.data, b = slot * STRIDE;
    const wt = meta.parent ? store.getWorldTransform(slot, true) : null;
    const w = d[b + F_SX], h = d[b + F_SY];
    const midX = (wt ? wt[0] : store.renderPos[slot * 3]) + w / 2, midY = (wt ? wt[1] : store.renderPos[slot * 3 + 1]) + h / 2;
    // Turned, it reaches half its diagonal from its center
    const reach = (wt ? wt[8] : store.renderRot[slot * 4 + 2]) !== 0 ? Math.hypot(w, h) / 2 : 0;
    const reachX = reach || Math.abs(w) / 2, reachY = reach || Math.abs(h) / 2;
    if (pinned) return !(midX + reachX < 0 || midX - reachX > this.width || midY + reachY < 0 || midY - reachY > this.height);
    return !(midX + reachX < this.left || midX - reachX > this.right || midY + reachY < this.top || midY - reachY > this.bottom);
  }

  /** Draw an entity after those before it: along with them, or on its own. */
  add(slot: number, meta: EntityMeta, pinned: boolean): void {
    if (meta.shader || meta.vertices || isLoose(meta)) {
      this.flush();
      this.drawAlone(slot, meta, pinned);
      return;
    }
    const { inst } = this, d = inst.store.data, b = slot * STRIDE;
    const picture = (meta.textureName && inst.textures.get(meta.textureName)?.tex) || null;
    this.join(pinned, meta.blend, picture);
    this.place(slot, meta, d[b + F_SX], d[b + F_SY]);
    this.readLook(slot);
    inst.batch.add(flatShape(meta.type), _place, _color, _uv, picture);
  }

  /** Draw an entity's MSDF text after what is before it. */
  addText(slot: number, meta: EntityMeta): void {
    const { inst } = this, msdf = meta.text?.msdf, font = msdf && inst.msdfFonts.get(msdf.font);
    if (!meta.text || !font) return;
    this.join(inst.store.isPinned(slot), meta.blend, font.tex);
    this.place(slot, meta, 1, 1);
    this.readLook(slot);
    inst.batch.addText(entityTextLayout(meta.text, font.font, msdf.size), _place, _color, font.font, font.tex);
  }

  /** Draw what is in the batch. */
  flush(): void {
    const { gl, batch } = this.inst;
    setBlendMode(gl, this.blend);
    const draws = batch.flush(this.pinned ? this.projBase : this.projCam, this.blend === "multiply" || this.blend === "screen");
    if (this.blend) setBlendMode(gl, undefined);
    if (draws === 0) return;
    this.inst.metricsDrawCalls += draws;
    this.alone = false;
    this.texture = null; // the batch binds its own
  }

  /** Get the batch ready for an entity, by drawing what is in it first if the two can't be drawn together. */
  private join(pinned: boolean, mode: string | undefined, picture: WebGLTexture | null): void {
    const blend = mode === "normal" ? undefined : mode;
    if (pinned === this.pinned && blend === this.blend && (!picture || this.inst.batch.hasRoom(picture))) return;
    this.flush();
    this.pinned = pinned;
    this.blend = blend;
  }

  /** Set `_place` to put an entity's geometry, made at `w` by `h` to the unit, where the entity is. */
  private place(slot: number, meta: EntityMeta, w: number, h: number): void {
    const { store } = this.inst, d = store.data, b = slot * STRIDE, wt = meta.parent ? store.getWorldTransform(slot, true) : null;
    const qz = wt ? wt[8] : store.renderRot[slot * 4 + 2], qw = wt ? wt[9] : store.renderRot[slot * 4 + 3];
    const cos = qw * qw - qz * qz, sin = 2 * qz * qw;
    const ew = d[b + F_SX], eh = d[b + F_SY], inPlace = store.turnsInPlace(slot) ? 0.5 : 0;
    _place[0] = w * cos; _place[1] = w * sin; _place[2] = 0;
    _place[3] = -h * sin; _place[4] = h * cos; _place[5] = 0;
    _place[6] = (wt ? wt[0] : store.renderPos[slot * 3]) + (ew - ew * cos + eh * sin) * inPlace;
    _place[7] = (wt ? wt[1] : store.renderPos[slot * 3 + 1]) + (eh - ew * sin - eh * cos) * inPlace;
    _place[8] = 1;
  }

  /** Set `_color` to an entity's color, and `_uv` to the part of its picture it shows. */
  private readLook(slot: number): void {
    const d = this.inst.store.data, b = slot * STRIDE;
    _color[0] = d[b + F_CR]; _color[1] = d[b + F_CG]; _color[2] = d[b + F_CB]; _color[3] = d[b + F_CA] * d[b + F_OPACITY];
    _uv[0] = d[b + F_U]; _uv[1] = d[b + F_V]; _uv[2] = d[b + F_UW]; _uv[3] = d[b + F_UH];
  }

  /** Use the plain program, with an entity's geometry in its buffer. */
  private useProgram(): void {
    const { gl, program, positionBuf, aPosition } = this.inst;
    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER, positionBuf);
    gl.enableVertexAttribArray(aPosition);
    gl.vertexAttribPointer(aPosition, 2, gl.FLOAT, false, 0, 0);
  }

  /** Draw an entity that has a shader or vertices of its own, or is made of points or lines. */
  private drawAlone(slot: number, meta: EntityMeta, pinned: boolean): void {
    const { inst } = this, { gl, store } = inst, d = store.data, b = slot * STRIDE;
    if (!this.alone) {
      this.useProgram();
      gl.uniform1i(inst.uTexture, 0);
      this.alone = true;
    }

    const projection = pinned ? this.projBase : this.projCam;
    const shader = meta.shader ? inst.shaders.get(meta.shader) : undefined, own = shader?.uniforms;
    if (shader && own) {
      gl.useProgram(shader.program);
      if (own.u_projection) gl.uniformMatrix3fv(own.u_projection, false, projection);
      if (own.u_time) {
        gl.uniform1f(own.u_time, inst.lastTime / 1000);
        inst.playing = true;
      }
      if (own.u_resolution) gl.uniform2f(own.u_resolution, inst.vpWidth, inst.vpHeight);
      if (own.u_texture) gl.uniform1i(own.u_texture, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, inst.positionBuf);
      gl.enableVertexAttribArray(shader.aPosition);
      gl.vertexAttribPointer(shader.aPosition, 2, gl.FLOAT, false, 0, 0);
    } else {
      gl.uniformMatrix3fv(inst.uProjection, false, projection);
    }

    const verts = meta.vertices ? customVerts(meta.vertices) : FLAT_VERTS[flatShape(meta.type)];
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.DYNAMIC_DRAW);

    this.readLook(slot);
    gl.uniform4fv(own ? own.u_color : inst.uColor, _color);
    gl.uniform4fv(own ? own.u_uvRect : inst.uUvRect, _uv);
    const picture = meta.textureName ? inst.textures.get(meta.textureName) : undefined;
    if (picture) this.texture = bindTex(gl, picture.tex, this.texture);
    gl.uniform1i(own ? own.u_useTexture : inst.uUseTexture, picture ? 1 : 0);
    if (meta.type === "points") gl.uniform1f(own ? own.u_pointSize : inst.uPointSize, 4 * inst.vpHeight / inst.canvasViewHeight);
    this.place(slot, meta, d[b + F_SX], d[b + F_SY]);
    gl.uniformMatrix3fv(own ? own.u_transform : inst.uTransform, false, _place);

    if ((meta.type === "line" || meta.type === "line-strip") && meta.lineWidth) gl.lineWidth(meta.lineWidth);
    const mode = meta.type === "points" ? gl.POINTS
      : (meta.vertices ? meta.type : flatShape(meta.type)) === "circle" ? gl.TRIANGLE_FAN
        : meta.type === "line" ? gl.LINES
          : meta.type === "line-strip" ? gl.LINE_STRIP
            : gl.TRIANGLES;
    setBlendMode(gl, meta.blend);
    gl.drawArrays(mode, 0, verts.length / 2);
    inst.metricsDrawCalls++;
    if (meta.blend) setBlendMode(gl, undefined);
    if (shader) this.useProgram();
  }
}
