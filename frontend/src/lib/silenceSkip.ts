export interface SilenceInterval {
  start: number;
  end: number;
}

export interface SilenceSkipHit {
  targetTime: number;
  regionEnd: number;
}

export interface SilenceSkipOptions {
  epsilon?: number;
  mergeGap?: number;
  seekNudge?: number;
}

const DEFAULT_EPSILON = 0.01;
const DEFAULT_MERGE_GAP = 0.02;
const DEFAULT_SEEK_NUDGE = 0.005;

/**
 * Finds whether `currentTime` (in segment-relative seconds) falls inside a silence
 * interval and returns the seek target past the silence (merging adjacent silences
 * separated by at most `mergeGap`), or `null` if no skip is needed.
 *
 * Assumes `silences` is sorted in ascending order of `start` (in source-clip seconds).
 */
export function findSilenceSkipTarget(
  currentTime: number,
  silences: readonly SilenceInterval[] | null | undefined,
  clipStartOffset: number,
  segmentDuration: number,
  options?: SilenceSkipOptions
): SilenceSkipHit | null {
  if (!silences || silences.length === 0 || segmentDuration <= 0 || currentTime < 0) {
    return null;
  }

  const epsilon = options?.epsilon ?? DEFAULT_EPSILON;
  const mergeGap = options?.mergeGap ?? DEFAULT_MERGE_GAP;
  const seekNudge = options?.seekNudge ?? DEFAULT_SEEK_NUDGE;

  // Binary search for the last interval whose segment-relative start <= currentTime.
  let lo = 0;
  let hi = silences.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const midStart = silences[mid].start - clipStartOffset;
    if (midStart <= currentTime) {
      idx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  if (idx === -1) {
    return null;
  }

  const region = silences[idx];
  const periodStart = Math.max(0, region.start - clipStartOffset);
  const periodEnd = Math.min(segmentDuration, region.end - clipStartOffset);

  if (
    periodEnd <= periodStart ||
    currentTime < periodStart ||
    currentTime >= periodEnd - epsilon
  ) {
    return null;
  }

  // Merge adjacent silence regions separated by <= mergeGap so we don't micro-play
  // a tiny gap only to immediately seek again.
  let mergedEnd = periodEnd;
  let nextIdx = idx + 1;
  while (nextIdx < silences.length) {
    const nextStart = Math.max(0, silences[nextIdx].start - clipStartOffset);
    const nextEnd = Math.min(segmentDuration, silences[nextIdx].end - clipStartOffset);
    if (nextEnd <= nextStart) {
      nextIdx++;
      continue;
    }
    if (nextStart <= mergedEnd + mergeGap) {
      if (nextEnd > mergedEnd) {
        mergedEnd = nextEnd;
      }
      nextIdx++;
    } else {
      break;
    }
  }

  let targetTime = Math.min(segmentDuration, mergedEnd + seekNudge);
  if (nextIdx < silences.length) {
    const subsequentStart = Math.max(0, silences[nextIdx].start - clipStartOffset);
    if (subsequentStart > mergedEnd) {
      targetTime = Math.min(targetTime, subsequentStart);
    }
  }

  return {
    targetTime,
    regionEnd: mergedEnd,
  };
}
