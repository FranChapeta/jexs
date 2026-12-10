// Loudness as broadcast and streaming measure it: ITU-R BS.1770-4 and EBU R128
// (integrated, momentary and short-term loudness, in LUFS), EBU Tech 3342's
// loudness range, and the true peak, between samples as well as on them. A
// clip's is measured here; a node's live one gates and windows with `summarize`.

import { KWeighting, TruePeak, channelWeights, lufs } from "./worklet/processors/bs1770.js";

/** The loudness of all that was measured: a whole clip, or what a node has played so far. */
export interface Loudness {
  /** All of it, gated so silence and quiet passages don't pull it down, in LUFS. */
  integrated: number;
  /** The loudest 400 ms, in LUFS. */
  momentaryMax: number;
  /** The loudest 3 s, in LUFS. */
  shortTermMax: number;
  /** How much the loudness varies over it (EBU Tech 3342), in LU. */
  range: number;
  /** The highest the signal reaches between samples as well as on them, in dBTP. */
  truePeak: number;
}

const ABSOLUTE_GATE = -70;
/** Below the gated mean, for the integrated loudness and for the range. */
const RELATIVE_GATE = -10;
const RANGE_GATE = -20;

/** The loudness of `channels`, each a channel's samples, at `sampleRate`. */
export function measureLoudness(channels: readonly Float32Array[], sampleRate: number): Loudness {
  // Energy in 100 ms segments: a 400 ms block is four of them, a 3 s window thirty.
  const length = channels[0]?.length ?? 0;
  const segments = Math.floor(length / (sampleRate / 10));
  const bounds = Array.from({ length: segments + 1 }, (_, s) => Math.round(s * sampleRate / 10));
  const energy = new Float64Array(segments);
  const weight = channelWeights(channels.length);
  let peak = 0;
  channels.forEach((samples, c) => {
    if (weight[c] > 0) {
      const filter = new KWeighting(sampleRate);
      for (let s = 0; s < segments; s++) energy[s] += weight[c] * filter.energy(samples, bounds[s], bounds[s + 1]);
    }
    const truePeak = new TruePeak();
    truePeak.push(samples);
    truePeak.end();
    peak = Math.max(peak, truePeak.peak);
  });

  const windows = (size: number): number[] => {
    const out: number[] = [];
    for (let s = 0; s + size <= segments; s++) {
      let sum = 0;
      for (let t = s; t < s + size; t++) sum += energy[t];
      out.push(sum / (bounds[s + size] - bounds[s]));
    }
    return out;
  };
  return summarize(windows(4), windows(30), peak);
}

/**
 * The loudness of a signal from its 400 ms blocks' and 3 s windows' mean
 * squares, each a step of 100 ms on from the one before, and its true peak.
 */
export function summarize(momentary: readonly number[], shortTerm: readonly number[], peak: number): Loudness {
  return {
    integrated: gatedMean(momentary),
    momentaryMax: loudest(momentary),
    shortTermMax: loudest(shortTerm),
    range: loudnessRange(shortTerm),
    truePeak: 20 * Math.log10(peak),
  };
}

/** The blocks above the absolute gate, then above their own mean less `relative` LU. */
function gate(blocks: readonly number[], relative: number): number[] {
  const loud = blocks.filter(e => lufs(e) > ABSOLUTE_GATE);
  if (loud.length === 0) return [];
  const threshold = lufs(mean(loud)) + relative;
  return loud.filter(e => lufs(e) > threshold);
}

/** The loudest of `windows`, in LUFS: -Infinity for none, as for a clip shorter than one. */
function loudest(windows: readonly number[]): number {
  let most = 0;
  for (const e of windows) most = Math.max(most, e);
  return lufs(most);
}

function mean(values: number[]): number {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

/** The mean of the 400 ms blocks the gates keep, in LUFS: -Infinity when none is loud enough. */
function gatedMean(blocks: readonly number[]): number {
  const kept = gate(blocks, RELATIVE_GATE);
  return kept.length === 0 ? -Infinity : lufs(mean(kept));
}

/** The spread between the 10th and 95th percentiles of the gated short-term loudness, in LU. */
function loudnessRange(shortTerm: readonly number[]): number {
  const kept = gate(shortTerm, RANGE_GATE).map(lufs).sort((a, b) => a - b);
  if (kept.length === 0) return 0;
  const at = (share: number) => kept[Math.round(share * (kept.length - 1))];
  return at(0.95) - at(0.1);
}
