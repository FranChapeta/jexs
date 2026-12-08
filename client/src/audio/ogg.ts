// Opus packets into an Ogg file, as `.opus` files are: a page holding the
// `OpusHead`, one holding `OpusTags`, then the packets, each page stamped with
// how many samples are decoded by its end.

/** A packet as the encoder gave it, and how many samples it decodes to, at 48 kHz. */
export interface OpusPacket {
  data: Uint8Array;
  samples: number;
}

/** Ogg's checksum: CRC-32 with the polynomial 0x04c11db7, unreflected, from 0. */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let bit = 0; bit < 8; bit++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
    table[i] = r >>> 0;
  }
  return table;
})();

export function oggCrc(bytes: Uint8Array): number {
  let crc = 0;
  for (const byte of bytes) crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ byte) & 0xff]) >>> 0;
  return crc;
}

const BEGINS = 0x02;
const ENDS = 0x04;
/** Segments a page holds at most, each 255 bytes or fewer. */
const MAX_SEGMENTS = 255;

/** The lacing values of one packet: 255 for each full segment, then the rest,
 *  0 when it is a multiple of 255, so the packet's end is seen. */
function lacing(length: number): number[] {
  return [...Array<number>(Math.floor(length / 255)).fill(255), length % 255];
}

function page(packets: Uint8Array[], granule: bigint, sequence: number, serial: number, flags: number): Uint8Array<ArrayBuffer> {
  const segments = packets.flatMap(p => lacing(p.length));
  const body = packets.reduce((n, p) => n + p.length, 0);
  const bytes = new Uint8Array(27 + segments.length + body);
  const view = new DataView(bytes.buffer);
  bytes.set([0x4f, 0x67, 0x67, 0x53]); // "OggS"
  view.setUint8(5, flags);
  view.setBigInt64(6, granule, true);
  view.setUint32(14, serial, true);
  view.setUint32(18, sequence, true);
  view.setUint8(26, segments.length);
  bytes.set(segments, 27);
  let at = 27 + segments.length;
  for (const p of packets) {
    bytes.set(p, at);
    at += p.length;
  }
  view.setUint32(22, oggCrc(bytes), true);
  return bytes;
}

/** `OpusTags` naming the encoder, with no comments. */
function opusTags(): Uint8Array {
  const vendor = new TextEncoder().encode("Jexs");
  const bytes = new Uint8Array(8 + 4 + vendor.length + 4);
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode("OpusTags"));
  view.setUint32(8, vendor.length, true);
  bytes.set(vendor, 12);
  return bytes;
}

/** The pre-skip an `OpusHead` holds: samples the decoder drops from the start. */
export function preSkip(head: Uint8Array): number {
  return new DataView(head.buffer, head.byteOffset, head.byteLength).getUint16(10, true);
}

/**
 * The Ogg file of `packets` after `head` (the encoder's `OpusHead`), ending
 * after `length` samples at 48 kHz: the last page's count stops there, so a
 * player drops the rest of the last packet.
 */
export function muxOgg(head: Uint8Array, packets: OpusPacket[], length: number): Blob {
  const serial = (Math.random() * 0x100000000) >>> 0;
  const pages: Uint8Array<ArrayBuffer>[] = [page([head], 0n, 0, serial, BEGINS), page([opusTags()], 0n, 1, serial, 0)];
  const end = BigInt(preSkip(head) + length);
  let decoded = 0n;
  let held: Uint8Array[] = [];
  let segments = 0;
  const flush = (last: boolean): void => {
    const granule = last && decoded > end ? end : decoded;
    pages.push(page(held, granule, pages.length, serial, last ? ENDS : 0));
    held = [];
    segments = 0;
  };
  for (const packet of packets) {
    const needs = lacing(packet.data.length).length;
    if (segments + needs > MAX_SEGMENTS) flush(false);
    held.push(packet.data);
    segments += needs;
    decoded += BigInt(packet.samples);
  }
  flush(true);
  return new Blob(pages, { type: "audio/ogg; codecs=opus" });
}
