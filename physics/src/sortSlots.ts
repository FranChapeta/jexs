/** Sorts slots by a number each has, in a few rounds over them however they are mixed up. */

/** How many bits each round goes by, three of which are all 32. */
const DIGIT = 11, DIGITS = 2 ** DIGIT;

const _counts = new Uint32Array(DIGITS * 3);
let _keys = new Uint32Array(0), _otherKeys = new Uint32Array(0), _otherSlots = new Uint32Array(0);

/**
 * Put the first `count` slots in the order of the number each has in `by`, the lowest first or the `highest`. Those that have the same stay
 * in the order they are in. It has -0 before 0.
 */
export function sortSlots(slots: Uint32Array, count: number, by: Float32Array, highest = false): void {
  if (count < 2) return;
  if (count > _keys.length) [_keys, _otherKeys, _otherSlots] = [0, 1, 2].map(() => new Uint32Array(count * 2));
  const bits = new Int32Array(by.buffer, by.byteOffset, by.length), counts = _counts.fill(0), flip = highest ? -1 : 0;
  for (let i = 0; i < count; i++) {
    // The bits of numbers are in the same order as they are, but for those under 0, which are the other way around
    const at = bits[slots[i]], key = ((at < 0 ? ~at : at | 0x80000000) ^ flip) >>> 0;
    _keys[i] = key;
    counts[key & DIGITS - 1]++;
    counts[DIGITS + (key >>> DIGIT & DIGITS - 1)]++;
    counts[DIGITS * 2 + (key >>> DIGIT * 2)]++;
  }
  let keys = _keys, otherKeys = _otherKeys, from = slots, to: Uint32Array = _otherSlots;
  for (let round = 0; round < 3; round++) {
    const first = round * DIGITS, shift = round * DIGIT;
    let total = 0;
    for (let i = first; i < first + DIGITS; i++) {
      const many = counts[i];
      counts[i] = total;
      total += many;
    }
    for (let i = 0; i < count; i++) {
      const at = counts[first + (keys[i] >>> shift & DIGITS - 1)]++;
      otherKeys[at] = keys[i];
      to[at] = from[i];
    }
    [keys, otherKeys] = [otherKeys, keys];
    [from, to] = [to, from];
  }
  slots.set(from.subarray(0, count));
}
