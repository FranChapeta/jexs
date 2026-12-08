/** The sample sizes a WAV is written in: 16- and 24-bit whole numbers, or 32-bit floats. */
export const WAV_BITS = [16, 24, 32] as const;
export type WavBits = typeof WAV_BITS[number];

/**
 * A clip as a WAV file at the clip's own rate and channel count, its channels
 * interleaved: 16- or 24-bit PCM, or with 32 bits the clip's own float samples,
 * lossless. The browser has no clip-to-file API, and WAV is the one format that
 * needs no codec: a header, then the samples.
 */
export function encodeWav(clip: AudioBuffer, bits: WavBits = 16): Blob {
  const channels = clip.numberOfChannels;
  const frames = clip.length;
  const bytes = bits / 8;
  const data = frames * channels * bytes;
  // Floats are a format of their own, whose header carries two more fields of
  // `fmt ` and a `fact` chunk with the length in frames, as the format asks.
  const float = bits === 32;
  const header = float ? 58 : 44;
  const view = new DataView(new ArrayBuffer(header + data));
  const ascii = (at: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(at + i, text.charCodeAt(i));
  };
  ascii(0, "RIFF");
  view.setUint32(4, header - 8 + data, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, float ? 18 : 16, true);
  view.setUint16(20, float ? 3 : 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, clip.sampleRate, true);
  view.setUint32(28, clip.sampleRate * channels * bytes, true);
  view.setUint16(32, channels * bytes, true);
  view.setUint16(34, bits, true);
  if (float) {
    view.setUint16(36, 0, true);
    ascii(38, "fact");
    view.setUint32(42, 4, true);
    view.setUint32(46, frames, true);
  }
  ascii(header - 8, "data");
  view.setUint32(header - 4, data, true);

  const samples = Array.from({ length: channels }, (_, c) => clip.getChannelData(c));
  let at = header;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < channels; c++) {
      const s = samples[c][i];
      if (bits === 16) view.setInt16(at, toInt16(s), true);
      else if (bits === 32) view.setFloat32(at, s, true);
      else {
        const n = toInt24(s);
        view.setUint8(at, n & 0xff);
        view.setUint8(at + 1, (n >> 8) & 0xff);
        view.setUint8(at + 2, (n >> 16) & 0xff);
      }
      at += bytes;
    }
  }
  return new Blob([view.buffer], { type: "audio/wav" });
}

/** A sample from -1 to 1 as a 16-bit integer, clipped rather than wrapped. */
export function toInt16(sample: number): number {
  const s = sample > 1 ? 1 : sample < -1 ? -1 : sample;
  return s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
}

function toInt24(sample: number): number {
  const s = sample > 1 ? 1 : sample < -1 ? -1 : sample;
  return s < 0 ? Math.round(s * 0x800000) : Math.round(s * 0x7fffff);
}
