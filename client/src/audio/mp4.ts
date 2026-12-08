// AAC frames into an M4A file: an MP4 with one audio track, its frames in one
// run of `mdat`, and an edit list that ends it at the clip's last sample, the
// encoder's last frame running past it.

/** A frame as the encoder gave it, and how many samples it decodes to. */
export interface AacFrame {
  data: Bytes;
  samples: number;
}

export interface AacTrack {
  /** The encoder's `AudioSpecificConfig`. */
  config: Bytes;
  sampleRate: number;
  channels: number;
  bitrate: number;
  /** The clip's length in samples. */
  length: number;
}

/** Bytes over an ordinary ArrayBuffer, which a Blob takes. */
type Bytes = Uint8Array<ArrayBuffer>;

const ascii = (text: string): Bytes => Uint8Array.from(text, c => c.charCodeAt(0));

function u16(n: number): Bytes {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, n);
  return b;
}

function u32(n: number): Bytes {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n);
  return b;
}

function join(parts: Bytes[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function box(type: string, ...parts: Bytes[]): Bytes {
  return join([u32(8 + parts.reduce((n, p) => n + p.length, 0)), ascii(type), ...parts]);
}

/** A box with a version and flags before its fields. */
function fullBox(type: string, version: number, flags: number, ...parts: Bytes[]): Bytes {
  return box(type, Uint8Array.of(version, (flags >> 16) & 0xff, (flags >> 8) & 0xff, flags & 0xff), ...parts);
}

/** An MPEG-4 descriptor, its length in the four-byte form every reader takes. */
function descriptor(tag: number, ...parts: Bytes[]): Bytes {
  const body = join(parts);
  const n = body.length;
  return join([Uint8Array.of(tag, ((n >> 21) & 0x7f) | 0x80, ((n >> 14) & 0x7f) | 0x80, ((n >> 7) & 0x7f) | 0x80, n & 0x7f), body]);
}

/** The identity matrix, as tracks and movies carry one. */
const MATRIX = join([0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000].map(u32));

/** Runs of equal durations, as `stts` lists them. */
function runs(frames: AacFrame[]): Bytes[] {
  const out: { count: number; samples: number }[] = [];
  for (const { samples } of frames) {
    const last = out.at(-1);
    if (last?.samples === samples) last.count++;
    else out.push({ count: 1, samples });
  }
  return [u32(out.length), ...out.flatMap(r => [u32(r.count), u32(r.samples)])];
}

function moov(track: AacTrack, frames: AacFrame[], dataAt: number): Bytes {
  const { sampleRate: rate, channels, length } = track;
  const media = frames.reduce((n, f) => n + f.samples, 0);
  const esds = fullBox("esds", 0, 0, descriptor(3, u16(1), Uint8Array.of(0),
    descriptor(4, Uint8Array.of(0x40, 0x15, 0, 0, 0), u32(track.bitrate), u32(track.bitrate), descriptor(5, track.config)),
    descriptor(6, Uint8Array.of(2))));
  const mp4a = box("mp4a", new Uint8Array(6), u16(1), new Uint8Array(8), u16(channels), u16(16), new Uint8Array(4), u32(rate * 0x10000), esds);
  const stbl = box("stbl",
    fullBox("stsd", 0, 0, u32(1), mp4a),
    fullBox("stts", 0, 0, ...runs(frames)),
    fullBox("stsc", 0, 0, u32(1), u32(1), u32(frames.length), u32(1)),
    fullBox("stsz", 0, 0, u32(0), u32(frames.length), ...frames.map(f => u32(f.data.length))),
    fullBox("stco", 0, 0, u32(1), u32(dataAt)));
  const minf = box("minf",
    fullBox("smhd", 0, 0, new Uint8Array(4)),
    box("dinf", fullBox("dref", 0, 0, u32(1), fullBox("url ", 0, 1))),
    stbl);
  const mdia = box("mdia",
    fullBox("mdhd", 0, 0, u32(0), u32(0), u32(rate), u32(media), u16(0x55c4), u16(0)),
    fullBox("hdlr", 0, 0, u32(0), ascii("soun"), new Uint8Array(12), ascii("SoundHandler\0")),
    minf);
  const edts = box("edts", fullBox("elst", 0, 0, u32(1), u32(length), u32(0), u16(1), u16(0)));
  const tkhd = fullBox("tkhd", 0, 3, u32(0), u32(0), u32(1), u32(0), u32(length), new Uint8Array(8), u16(0), u16(0), u16(0x0100), u16(0), MATRIX, u32(0), u32(0));
  const mvhd = fullBox("mvhd", 0, 0, u32(0), u32(0), u32(rate), u32(length), u32(0x00010000), u16(0x0100), new Uint8Array(10), MATRIX, new Uint8Array(24), u32(2));
  return box("moov", mvhd, box("trak", tkhd, edts, mdia));
}

/** The M4A file of `frames`, one track timed in samples. */
export function muxM4a(track: AacTrack, frames: AacFrame[]): Blob {
  const ftyp = box("ftyp", ascii("M4A "), u32(0x200), ascii("M4A "), ascii("isom"), ascii("mp42"));
  // `stco` points into `mdat`, after `moov`, whose size doesn't depend on where.
  const size = moov(track, frames, 0).length;
  const header = u32(8 + frames.reduce((n, f) => n + f.data.length, 0));
  return new Blob([ftyp, moov(track, frames, ftyp.length + size + 8), header, ascii("mdat"), ...frames.map(f => f.data)], { type: "audio/mp4" });
}
