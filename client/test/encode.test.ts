import { test } from "node:test";
import assert from "node:assert/strict";
import { muxOgg, oggCrc, preSkip } from "../src/audio/ogg.js";
import { muxM4a } from "../src/audio/mp4.js";

const text = (bytes: Uint8Array): string => String.fromCharCode(...bytes);

/** An `OpusHead` as Chrome's encoder gives it: stereo, 312 samples of pre-skip, 48 kHz. */
const HEAD = Uint8Array.from([..."OpusHead"].map(c => c.charCodeAt(0)).concat([1, 2, 0x38, 0x01, 0x80, 0xbb, 0, 0, 0, 0, 0]));

interface Page { flags: number; granule: bigint; serial: number; sequence: number; crcOk: boolean; packets: Uint8Array[] }

/** Read an Ogg file's pages, and the packets each holds whole. */
function pages(bytes: Uint8Array): Page[] {
  const out: Page[] = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  while (at < bytes.length) {
    assert.equal(text(bytes.subarray(at, at + 4)), "OggS", `a page at ${at}`);
    const count = bytes[at + 26];
    const lacing = bytes.subarray(at + 27, at + 27 + count);
    const size = 27 + count + lacing.reduce((n, l) => n + l, 0);
    const copy = bytes.slice(at, at + size);
    new DataView(copy.buffer).setUint32(22, 0, true);
    const packets: Uint8Array[] = [];
    let body = at + 27 + count;
    let length = 0;
    for (const l of lacing) {
      length += l;
      if (l < 255) {
        packets.push(bytes.subarray(body, body + length));
        body += length;
        length = 0;
      }
    }
    out.push({
      flags: bytes[at + 5],
      granule: view.getBigInt64(at + 6, true),
      serial: view.getUint32(at + 14, true),
      sequence: view.getUint32(at + 18, true),
      crcOk: view.getUint32(at + 22, true) === oggCrc(copy),
      packets,
    });
    at += size;
  }
  return out;
}

test("Ogg's checksum is CRC-32 over 0x04c11db7 from 0, unreflected", () => {
  // CRC-32/POSIX's check value, which ends inverted, inverted back.
  assert.equal(oggCrc(new TextEncoder().encode("123456789")), ~0x765e7680 >>> 0);
});

test("an Ogg Opus file: the head, the tags, then the packets, each page counted and checked", async () => {
  // 120 packets of 20 ms, one of 300 bytes to span two lacing values.
  const packets = Array.from({ length: 120 }, (_, i) => ({ data: new Uint8Array(i === 5 ? 300 : 40).fill(i), samples: 960 }));
  const blob = muxOgg(HEAD, packets, 100000);
  assert.equal(blob.type, "audio/ogg; codecs=opus");
  const read = pages(new Uint8Array(await blob.arrayBuffer()));

  assert.ok(read.every(p => p.crcOk), "every page's checksum holds");
  assert.deepEqual(read.map(p => p.sequence), read.map((_, i) => i));
  assert.equal(new Set(read.map(p => p.serial)).size, 1);
  assert.equal(read[0].flags, 0x02, "the first page begins the stream");
  assert.deepEqual(read[0].packets, [HEAD]);
  assert.equal(text(read[1].packets[0].subarray(0, 8)), "OpusTags");
  assert.equal(read.at(-1)?.flags, 0x04, "the last ends it");

  const audio = read.slice(2).flatMap(p => p.packets);
  assert.deepEqual(audio, packets.map(p => p.data), "the packets, whole and in order");
  assert.ok(read.every(p => p.packets.length <= 255));
  // A page's count is the samples decoded by its end; the last stops at the
  // clip's end past the pre-skip, before the last packet's.
  let decoded = 0n;
  for (const p of read.slice(2, -1)) {
    decoded += BigInt(p.packets.length * 960);
    assert.equal(p.granule, decoded);
  }
  assert.equal(preSkip(HEAD), 312);
  assert.equal(read.at(-1)?.granule, 312n + 100000n);
});

test("an Ogg page holds 255 segments at most, so many packets take several pages", async () => {
  const packets = Array.from({ length: 600 }, () => ({ data: new Uint8Array(10), samples: 960 }));
  const read = pages(new Uint8Array(await muxOgg(HEAD, packets, 600 * 960 - 312).arrayBuffer()));
  assert.ok(read.length >= 5);
  assert.ok(read.every(p => p.packets.length <= 255));
  assert.equal(read.slice(2).flatMap(p => p.packets).length, 600);
  assert.equal(read.at(-1)?.granule, 600n * 960n, "a clip filling every packet ends on the last");
});

interface Box { type: string; at: number; size: number; body: Uint8Array }

/** The boxes in `bytes`, by type, read into those that hold boxes. */
function boxes(bytes: Uint8Array, base = 0): Map<string, Box> {
  const found = new Map<string, Box>();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const parents = new Set(["moov", "trak", "edts", "mdia", "minf", "dinf", "stbl"]);
  for (let at = 0; at < bytes.length;) {
    const size = view.getUint32(at);
    const type = text(bytes.subarray(at + 4, at + 8));
    const body = bytes.subarray(at + 8, at + size);
    found.set(type, { type, at: base + at, size, body });
    if (parents.has(type)) for (const [k, v] of boxes(body, base + at + 8)) found.set(k, v);
    at += size;
  }
  return found;
}

test("an M4A file: one audio track timed in samples, its frames where the table says, cut at the clip's end", async () => {
  const frames = Array.from({ length: 5 }, (_, i) => ({ data: new Uint8Array(100 + i).fill(i + 1), samples: 1024 }));
  const config = Uint8Array.of(0x11, 0x90);
  const blob = muxM4a({ config, sampleRate: 48000, channels: 2, bitrate: 192000, length: 4800 }, frames);
  assert.equal(blob.type, "audio/mp4");
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const found = boxes(bytes);
  const u32 = (box: string, at: number): number => {
    const b = found.get(box);
    assert.ok(b, `a ${box} box`);
    return new DataView(b.body.buffer, b.body.byteOffset).getUint32(at);
  };

  assert.equal(text(found.get("ftyp")?.body.subarray(0, 4) ?? new Uint8Array()), "M4A ");
  assert.equal(text(found.get("hdlr")?.body.subarray(8, 12) ?? new Uint8Array()), "soun");
  assert.equal(u32("mdhd", 12), 48000, "timed in samples");
  assert.equal(u32("mdhd", 16), 5 * 1024, "the media is every frame");
  assert.equal(u32("mvhd", 16), 4800, "the movie is the clip");
  assert.equal(u32("elst", 8), 4800, "the edit plays the clip's length");
  assert.equal(u32("elst", 12), 0, "from the first sample");
  assert.deepEqual([u32("stts", 4), u32("stts", 8), u32("stts", 12)], [1, 5, 1024]);
  assert.deepEqual([1, 2, 3, 4, 5].map(i => u32("stsz", 8 + i * 4)), [100, 101, 102, 103, 104]);

  const mdat = found.get("mdat");
  assert.ok(mdat);
  assert.equal(u32("stco", 8), mdat.at + 8, "the chunk offset is where the frames start");
  assert.deepEqual(bytes.subarray(mdat.at + 8, mdat.at + 8 + 100), frames[0].data);
  assert.equal(mdat.size, 8 + 510);

  // `stsd` holds the one `mp4a` entry, its `esds` after its own fields.
  const stsd = found.get("stsd")?.body ?? new Uint8Array();
  assert.equal(text(stsd.subarray(12, 16)), "mp4a");
  const mp4a = stsd.subarray(16);
  const at = (n: number): number => new DataView(mp4a.buffer, mp4a.byteOffset).getUint16(n);
  assert.equal(at(16), 2, "two channels");
  assert.equal(new DataView(mp4a.buffer, mp4a.byteOffset).getUint32(24), 48000 * 0x10000, "at 48 kHz");
  const ascAt = mp4a.findIndex((b, i) => b === 0x05 && mp4a[i + 4] === 2);
  assert.deepEqual(mp4a.subarray(ascAt + 5, ascAt + 7), config, "the encoder's AudioSpecificConfig is in esds");
});
