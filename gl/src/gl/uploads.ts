/**
 * Takes the pictures that are loaded to the card a few at a time, for frames to be drawn in between,
 * and keeps only so many decoded at once, as they are far larger than their files.
 */

/** For how long pictures are uploaded before anything else gets its turn, in ms. */
const SLICE_MS = 6;

/** How many pictures of a line may be decoded and not be on the card yet. */
const MOST_DECODED = 8;

/** Pictures that take turns: how many are decoded, and what tells each of the others that it is its turn. */
interface Line {
  decoded: number;
  waiting: (() => void)[];
}

const _awaited: Line = { decoded: 0, waiting: [] }, _others: Line = { decoded: 0, waiting: [] };
let _isRunning = false;
const _uploads: (() => void)[] = [];

/**
 * Decode a picture once there is room for it, and have `upload` make something of it when it is its turn. Gives what that
 * gives. Those that are awaited, by an app that goes on once they are there, have a line of their own, as the others
 * may be many and can take long until they are compressed.
 */
export async function takeTurn<Picture, Made>(
  decode: () => Promise<Picture>, upload: (picture: Picture) => Made | Promise<Made>, isAwaited = false,
): Promise<Made> {
  const line = isAwaited ? _awaited : _others;
  if (line.decoded < MOST_DECODED) line.decoded++;
  // The place of the one before is handed on
  else await new Promise<void>(done => { line.waiting.push(done); });
  try {
    const picture = await decode();
    return await runInSlice(() => upload(picture));
  } finally {
    const next = line.waiting.shift();
    if (next) next();
    else line.decoded--;
  }
}

/** Do a part of the work in one of the slices, outside of any frame. Gives what it gives. */
export function runInSlice<Made>(work: () => Made): Promise<Made> {
  return new Promise((done, fail) => {
    _uploads.push(() => {
      try {
        done(work());
      } catch (error) {
        fail(error);
      }
    });
    if (!_isRunning) setTimeout(runSlice);
    _isRunning = true;
  });
}

function runSlice(): void {
  const start = performance.now();
  while (_uploads.length > 0 && performance.now() - start < SLICE_MS) _uploads.shift()?.();
  _isRunning = _uploads.length > 0;
  if (_isRunning) setTimeout(runSlice);
}
