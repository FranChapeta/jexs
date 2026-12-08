/** The quietest level a meter shows, in dBFS: anything at or below it reads 0. */
const FLOOR_DB = -60;

/** The lowest band's lower edge, in Hz: below it is rumble a meter has no use for. */
const LOWEST_HZ = 40;

/**
 * A frame of samples as one level from 0 to 1: its RMS in decibels, with
 * -60 dBFS or quieter reading 0 and full scale reading 1. Linear in decibels,
 * so the reading moves as loudness is heard rather than as amplitude.
 */
export function measureLevel(samples: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return onScale(Math.sqrt(sum / samples.length));
}

/**
 * A frame of samples as its sample peak, the largest magnitude in it, on
 * `measureLevel`'s scale: full scale reads 1, as does anything clipping past it.
 */
export function measurePeak(samples: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i]));
  return onScale(peak);
}

/** An amplitude from 0 to 1 and over as 0 to 1, linear in dB from -60 dBFS to full scale. */
function onScale(amplitude: number): number {
  if (amplitude === 0) return 0;
  return clamp01((20 * Math.log10(amplitude) - FLOOR_DB) / -FLOOR_DB);
}

/**
 * An analyser's frequency data (decibels per bin) as `bins` bands from 40 Hz
 * to the Nyquist frequency, spaced logarithmically as pitch is heard. Each band
 * is the mean of its bins, mapped from the analyser's decibel range to 0 to 1.
 * A band narrower than a bin, at the low end, takes the bin it falls in.
 */
export function measureBands(data: Float32Array, bins: number, sampleRate: number, minDb: number, maxDb: number): number[] {
  const nyquist = sampleRate / 2;
  const hzPerBin = nyquist / data.length;
  const ratio = nyquist / LOWEST_HZ;
  const out = new Array<number>(bins);
  for (let b = 0; b < bins; b++) {
    const end = Math.min(data.length, Math.max(1, Math.ceil(LOWEST_HZ * ratio ** ((b + 1) / bins) / hzPerBin)));
    const start = Math.min(end - 1, Math.floor(LOWEST_HZ * ratio ** (b / bins) / hzPerBin));
    let sum = 0;
    for (let i = start; i < end; i++) sum += data[i];
    out[b] = clamp01((sum / (end - start) - minDb) / (maxDb - minDb));
  }
  return out;
}

/** A silent bin reads -Infinity, which clamps to 0 like any other quiet one. */
function clamp01(n: number): number {
  return n > 0 ? Math.min(1, n) : 0;
}
