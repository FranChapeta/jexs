/** Giving up the WebGL context of a canvas, and getting it back: a canvas only ever has one. */

interface GivenUp {
  /** Set once the browser has let go of it, which it can't be asked to undo before. */
  lost: Promise<WEBGL_lose_context>;
  /** Set while it is on its way back. */
  back?: Promise<void>;
}

const _givenUp = new WeakMap<HTMLCanvasElement, GivenUp>();

/** Release all that the card holds for a canvas. */
export function giveUpContext(canvas: HTMLCanvasElement, gl: WebGL2RenderingContext): void {
  const extension = gl.getExtension("WEBGL_lose_context");
  if (!extension) return;
  const lost = new Promise<WEBGL_lose_context>(done => canvas.addEventListener("webglcontextlost", event => {
    // Without this the browser never gives it back. It takes note of it once the event is over
    event.preventDefault();
    setTimeout(done, 0, extension);
  }, { once: true }));
  _givenUp.set(canvas, { lost });
  extension.loseContext();
}

/** Get back what `giveUpContext` gave up, as new. Undefined when there is nothing to wait for. */
export function takeBackContext(canvas: HTMLCanvasElement): Promise<void> | undefined {
  const given = _givenUp.get(canvas);
  if (!given) return undefined;
  return given.back ??= given.lost.then(extension => new Promise(done => {
    canvas.addEventListener("webglcontextrestored", () => {
      _givenUp.delete(canvas);
      done();
    }, { once: true });
    extension.restoreContext();
  }));
}
