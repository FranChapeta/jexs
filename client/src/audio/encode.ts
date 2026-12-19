// A clip compressed by the browser's own encoder (WebCodecs), faster than
// realtime, into a file: Opus in Ogg, or AAC in M4A. What the browser can
// encode is asked of it, never assumed.

import { muxOgg } from "./ogg.js";
import { muxM4a } from "./mp4.js";
import { describe } from "../values.js";

/** The formats `$audioEncode` writes: WAV by itself, the others through an encoder. */
export const ENCODE_FORMATS = ["wav", "opus", "aac"] as const;
export type EncodeFormat = typeof ENCODE_FORMATS[number];
export type CompressedFormat = Exclude<EncodeFormat, "wav">;

const CODECS: Record<CompressedFormat, string> = { opus: "opus", aac: "mp4a.40.2" };

/** Bits a second for each channel when no `bitrate` is given: about as good as
 *  either gets for music, 128 and 192 kb/s in stereo. */
const BITRATE_PER_CHANNEL: Record<CompressedFormat, number> = { opus: 64000, aac: 96000 };

/** Opus is always decoded at 48 kHz, so its packets are counted in those samples. */
const OPUS_RATE = 48000;

/** Frames fed to the encoder at once: a second at 48 kHz, so a long song isn't copied whole. */
const BLOCK = 48000;

/** Silence fed after the clip, in seconds: an encoder that converts the rate
 *  holds the last of it back otherwise. The file is cut at the clip's end. */
const TAIL = 0.1;

function encoderConfig(format: CompressedFormat, sampleRate: number, channels: number, bitrate: number): AudioEncoderConfig {
  return { codec: CODECS[format], sampleRate, numberOfChannels: channels, bitrate };
}

/** Whether this browser encodes `format` at that rate, channel count and bitrate. */
async function canEncode(format: CompressedFormat, sampleRate: number, channels: number, bitrate: number): Promise<boolean> {
  if (typeof AudioEncoder === "undefined") return false;
  try {
    return (await AudioEncoder.isConfigSupported(encoderConfig(format, sampleRate, channels, bitrate))).supported === true;
  } catch {
    return false;
  }
}

/** The formats this browser can write a stereo clip at 48 kHz in: WAV always,
 *  Opus and AAC as its encoders allow. */
export async function encodableFormats(): Promise<EncodeFormat[]> {
  const compressed = await Promise.all((["opus", "aac"] as const).map(async f =>
    await canEncode(f, 48000, 2, BITRATE_PER_CHANNEL[f] * 2) ? [f] : []));
  return ["wav", ...compressed.flat()];
}

/** The clip at another rate, for an encoder that takes only that one. */
async function resampled(clip: AudioBuffer, sampleRate: number): Promise<AudioBuffer> {
  const ctx = new OfflineAudioContext(clip.numberOfChannels, Math.ceil(clip.length * sampleRate / clip.sampleRate), sampleRate);
  const source = ctx.createBufferSource();
  source.buffer = clip;
  source.connect(ctx.destination);
  source.start();
  return ctx.startRendering();
}

/** What an encoder gave: each packet with the samples it decodes to, and the
 *  codec's setup a container carries. */
interface Encoded {
  packets: { data: Uint8Array<ArrayBuffer>; samples: number }[];
  description: Uint8Array<ArrayBuffer> | undefined;
}

/** Wait for the encoder to take a block, or a moment where it doesn't say. */
function dequeued(encoder: AudioEncoder): Promise<void> {
  return new Promise(done => {
    const go = (): void => {
      clearTimeout(timer);
      encoder.removeEventListener("dequeue", go);
      done();
    };
    const timer = setTimeout(go, 50);
    encoder.addEventListener("dequeue", go);
  });
}

function getBytes(source: AllowSharedBufferSource): Uint8Array<ArrayBuffer> {
  return ArrayBuffer.isView(source) ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength).slice() : new Uint8Array(source).slice();
}

/** Feed `clip` and a moment of silence through an encoder a block at a time,
 *  holding only a few blocks queued. */
async function runEncoder(clip: AudioBuffer, config: AudioEncoderConfig, clock: number): Promise<Encoded> {
  const encoded: Encoded = { packets: [], description: undefined };
  let failed: unknown;
  const encoder = new AudioEncoder({
    output: (chunk, meta) => {
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      encoded.packets.push({ data, samples: Math.round((chunk.duration ?? 0) * clock / 1e6) });
      const description = meta?.decoderConfig?.description;
      if (description && !encoded.description) encoded.description = getBytes(description);
    },
    error: err => { failed = err; },
  });
  const channels = clip.numberOfChannels;
  const total = clip.length + Math.round(TAIL * clip.sampleRate);
  try {
    encoder.configure(config);
    for (let at = 0; at < total && failed === undefined; at += BLOCK) {
      const frames = Math.min(BLOCK, total - at);
      // Past the clip's end the block stays silent.
      const data = new Float32Array(frames * channels);
      for (let c = 0; c < channels; c++) data.set(clip.getChannelData(c).subarray(at, at + frames), c * frames);
      const audio = new AudioData({ format: "f32-planar", sampleRate: clip.sampleRate, numberOfFrames: frames, numberOfChannels: channels, timestamp: Math.round(at * 1e6 / clip.sampleRate), data });
      encoder.encode(audio);
      audio.close();
      while (encoder.encodeQueueSize > 2 && failed === undefined) await dequeued(encoder);
    }
    if (failed === undefined) await encoder.flush();
  } catch (err) {
    failed ??= err;
  } finally {
    if (encoder.state !== "closed") encoder.close();
  }
  if (failed !== undefined) {
    throw new Error(`$audioEncode: the ${config.codec} encoder failed: ${failed instanceof Error ? failed.message : describe(failed)}`, { cause: failed });
  }
  return encoded;
}

/** The `OpusHead` an encoder that gives none would have: libopus's usual 312 samples of pre-skip. */
function opusHead(channels: number, sampleRate: number): Uint8Array<ArrayBuffer> {
  const head = new Uint8Array(19);
  const view = new DataView(head.buffer);
  head.set(Uint8Array.from("OpusHead", c => c.charCodeAt(0)));
  view.setUint8(8, 1);
  view.setUint8(9, channels);
  view.setUint16(10, 312, true);
  view.setUint32(12, sampleRate, true);
  return head;
}

/** AAC-LC's rates by their index in an `AudioSpecificConfig`. */
const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

/** The `AudioSpecificConfig` an encoder that gives none would have: AAC-LC at the clip's rate. */
function aacConfig(channels: number, sampleRate: number): Uint8Array<ArrayBuffer> {
  const rate = AAC_RATES.indexOf(sampleRate);
  return Uint8Array.of((2 << 3) | (rate >> 1), ((rate & 1) << 7) | (channels << 3));
}

/**
 * `clip` compressed as `format`, at `bitrate` bits a second (or about the best
 * either gets for music), into the file a player opens: Ogg Opus, or M4A.
 */
export async function encodeCompressed(clip: AudioBuffer, format: CompressedFormat, bitrate: number | undefined): Promise<Blob> {
  const channels = clip.numberOfChannels;
  if (channels > 2) {
    throw new Error(`$audioEncode: ${format} takes a mono or stereo clip, not ${channels} channels; render it with \`channels: 2\` first`);
  }
  const rate = bitrate ?? BITRATE_PER_CHANNEL[format] * channels;
  let source = clip;
  if (!await canEncode(format, clip.sampleRate, channels, rate)) {
    // Opus is made at 48 kHz, which an encoder may want given.
    if (format === "opus" && clip.sampleRate !== OPUS_RATE && await canEncode(format, OPUS_RATE, channels, rate)) {
      source = await resampled(clip, OPUS_RATE);
    } else {
      const can = await encodableFormats();
      throw new Error(`$audioEncode: this browser can't encode ${format} ${channels === 1 ? "mono" : "stereo"} at ${clip.sampleRate} Hz and ${rate} bits a second; it encodes ${can.join(", ")}`);
    }
  }
  const config = encoderConfig(format, source.sampleRate, channels, rate);
  if (format === "opus") {
    const { packets, description } = await runEncoder(source, config, OPUS_RATE);
    return muxOgg(description ?? opusHead(channels, source.sampleRate), packets, Math.round(clip.length * OPUS_RATE / clip.sampleRate));
  }
  const { packets, description } = await runEncoder(source, config, source.sampleRate);
  return muxM4a({ config: description ?? aacConfig(channels, source.sampleRate), sampleRate: source.sampleRate, channels, bitrate: rate, length: source.length }, packets);
}
