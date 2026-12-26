/**
 * What is hidden behind what, told from a picture of how far things are that was taken a moment ago.
 *
 * The picture has the nearest and the farthest distance in every cell of 8 by 8 pixels, and is
 * kept at smaller sizes too, for anything to be told by a few cells. An entity is hidden if all
 * that is seen where it is, and around it as far as things may have shifted since, is nearer.
 */

/** How many pixels a cell is wide and tall. */
export const CELL = 8;

/** Distances are whole numbers of 16 bits: how many times 1 is doubled for one, in parts of 2048. This is that of 1. */
const ONE = 6 * 2048;

/** What stands for nothing being there. */
export const NOTHING = 0xffff;

/** GLSL for the number of a distance. */
export const ENCODE_DISTANCE = `log2(max(d, 1e-6)) * 2048.0 + ${ONE}.0`;

export const encodeDistance = (distance: number): number =>
  distance > 0 ? Math.min(NOTHING - 1, Math.max(0, Math.log2(distance) * 2048 + ONE)) : 0;

const decodeDistance = (code: number): number => 2 ** ((code - ONE) / 2048);

/** Where a picture is taken from. */
export interface CoverView {
  /** View and projection, for a picture with room around what the camera shows. */
  matrix: Float32Array;
  /** The row of the view that gives how far something is. */
  back: [number, number, number, number];
  eye: [number, number, number];
  /** In ortho, distances are from in front of the near plane, for none to be negative. */
  ortho: boolean;
  near: number;
  /** The size in pixels, and how many pixels something of size 1 is at a distance of 1, or in ortho at any. */
  width: number;
  height: number;
  pixels: number;
}

interface Size {
  cols: number;
  rows: number;
  near: Uint16Array;
  far: Uint16Array;
}

const _corner = new Float64Array(16);

export class CoverMap {
  private readonly sizes: Size[];
  /** How much longer the way to a corner of the picture is than the one to its middle, at the most. */
  private readonly slope: number;

  /** `cells` has 4 bytes for each, from the lowest row up: the nearest distance and the farthest one, the high byte first. */
  constructor(readonly view: CoverView, cells: Uint8Array) {
    const cols = Math.ceil(view.width / CELL), rows = Math.ceil(view.height / CELL);
    const near = new Uint16Array(cols * rows), far = new Uint16Array(cols * rows);
    for (let i = 0; i < near.length; i++) {
      near[i] = cells[i * 4] << 8 | cells[i * 4 + 1];
      far[i] = cells[i * 4 + 2] << 8 | cells[i * 4 + 3];
    }
    this.slope = view.ortho ? 1 : Math.hypot(1, view.width / 2 / view.pixels, view.height / 2 / view.pixels);
    this.sizes = [{ cols, rows, near, far }];
    for (let last = this.sizes[0]; last.cols > 1 || last.rows > 1;) this.sizes.push(last = halve(last));
  }

  /**
   * How many pixels around the picture are left of what it shows, for a camera that now has this place and these
   * axes, each with how far it sees along it at a distance of 1. Negative if it sees beyond the picture, and null
   * if the picture tells nothing of what it sees.
   */
  findMargin(eye: ArrayLike<number>, right: ArrayLike<number>, up: ArrayLike<number>, ahead: ArrayLike<number>): number | null {
    const { matrix: m, back, ortho, width, height } = this.view;
    // One that looks another way in ortho sees along other lines
    if (ortho && ahead[0] * back[0] + ahead[1] * back[1] + ahead[2] * back[2] > -0.999999) return null;
    let margin = Infinity;
    for (const [i, j] of [[-1, -1], [-1, 1], [1, -1], [1, 1]]) {
      const [x, y, z] = [0, 1, 2].map(k => (ortho ? eye[k] : ahead[k]) + right[k] * i + up[k] * j);
      const by = ortho ? 1 : 0, w = ortho ? 1 : m[3] * x + m[7] * y + m[11] * z;
      if (!(w > 0)) return -1;
      const across = Math.abs(m[0] * x + m[4] * y + m[8] * z + m[12] * by) / w, along = Math.abs(m[1] * x + m[5] * y + m[9] * z + m[13] * by) / w;
      margin = Math.min(margin, (1 - across) * width / 2, (1 - along) * height / 2);
    }
    return margin;
  }

  /**
   * Whether a box is hidden: what the matrix at `at` of `models` makes of the one from `low` to `high`. The camera
   * has moved by `shift` since the picture, and `margin` is what `findMargin` gives for it.
   */
  hides(models: Float32Array, at: number, low: ArrayLike<number>, high: ArrayLike<number>, shift: number, margin: number): boolean {
    const { matrix: v, back, ortho, near, width, height, pixels } = this.view, c = _corner;
    // The lowest corner and the three edges from it: across, along, w and how far it is
    for (let k = 0; k < 4; k++) {
      const o = at + k * 4, scale = k < 3 ? high[k] - low[k] : 1;
      let x = models[o] * scale, y = models[o + 1] * scale, z = models[o + 2] * scale;
      if (k === 3) {
        for (let i = 0; i < 3; i++) {
          x += models[at + i * 4] * low[i];
          y += models[at + i * 4 + 1] * low[i];
          z += models[at + i * 4 + 2] * low[i];
        }
      }
      const by = k === 3 ? 1 : 0;
      c[k * 4] = v[0] * x + v[4] * y + v[8] * z + v[12] * by;
      c[k * 4 + 1] = v[1] * x + v[5] * y + v[9] * z + v[13] * by;
      c[k * 4 + 2] = v[3] * x + v[7] * y + v[11] * z + v[15] * by;
      c[k * 4 + 3] = -(back[0] * x + back[1] * y + back[2] * z + back[3] * by) + (ortho ? (1 - near) * by : 0);
    }

    let left = Infinity, right = -Infinity, bottom = Infinity, top = -Infinity, nearest = Infinity;
    for (let corner = 0; corner < 8; corner++) {
      let x = c[12], y = c[13], w = c[14], distance = c[15];
      for (let k = 0; k < 3; k++) {
        if (!(corner >> k & 1)) continue;
        x += c[k * 4]; y += c[k * 4 + 1]; w += c[k * 4 + 2]; distance += c[k * 4 + 3];
      }
      x /= w; y /= w;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < bottom) bottom = y;
      if (y > top) top = y;
      if (distance < nearest) nearest = distance;
    }
    // It reaches behind the camera
    if (!(nearest > 0)) return false;

    left = (left / 2 + 0.5) * width; right = (right / 2 + 0.5) * width;
    bottom = (bottom / 2 + 0.5) * height; top = (top / 2 + 0.5) * height;
    if (right <= 0 || top <= 0 || left >= width || bottom >= height) return false;

    const code = encodeDistance(nearest);
    if (this.read("far", left, right, bottom, top) >= code) return false;
    const cover = decodeDistance(this.read("near", left, right, bottom, top));
    // The camera may be past what hid it, or so close that it looks into it
    if (cover <= shift + (ortho ? 1 : near * this.slope)) return false;
    // The nearer what hides it is, the further its edges shift. In ortho they don't
    const over = ortho ? 0 : shift * this.slope * pixels / cover;
    // What of it is beyond the picture isn't in view, unless the camera has turned or moved that far
    if ((left < over || bottom < over || right > width - over || top > height - over) && !(over * 2 <= margin)) return false;
    return over === 0 || this.read("far", left - over, right + over, bottom - over, top + over) < code;
  }

  /** The nearest or the farthest distance in a part of the picture, or a little around it, as a number. */
  private read(which: "near" | "far", left: number, right: number, bottom: number, top: number): number {
    // One pixel more, for what is between those that were looked at
    const { width, height } = this.view;
    const x0 = Math.max(0, left - 1) / CELL, x1 = Math.min(width - 1, right + 1) / CELL, y0 = Math.max(0, bottom - 1) / CELL, y1 = Math.min(height - 1, top + 1) / CELL;
    const level = Math.min(this.sizes.length - 1, Math.max(0, Math.ceil(Math.log2(Math.max(x1 - x0, y1 - y0) / 4))));
    const { cols, rows, [which]: data } = this.sizes[level], scale = 2 ** -level;
    const lastCol = Math.min(cols - 1, Math.floor(x1 * scale)), lastRow = Math.min(rows - 1, Math.floor(y1 * scale));
    let found = which === "far" ? 0 : NOTHING;
    for (let row = Math.floor(y0 * scale); row <= lastRow; row++) {
      for (let col = Math.floor(x0 * scale); col <= lastCol; col++) {
        const code = data[row * cols + col];
        if (which === "far" ? code > found : code < found) found = code;
      }
    }
    return found;
  }
}

/** The same picture at half the size, each cell with the nearest and farthest of four. */
function halve({ cols, rows, near, far }: Size): Size {
  const half: Size = { cols: Math.ceil(cols / 2), rows: Math.ceil(rows / 2), near: new Uint16Array(0), far: new Uint16Array(0) };
  half.near = new Uint16Array(half.cols * half.rows).fill(NOTHING);
  half.far = new Uint16Array(half.cols * half.rows);
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const from = row * cols + col, to = (row >> 1) * half.cols + (col >> 1);
      half.near[to] = Math.min(half.near[to], near[from]);
      half.far[to] = Math.max(half.far[to], far[from]);
    }
  }
  return half;
}
