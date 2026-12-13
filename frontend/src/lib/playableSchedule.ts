export interface SilenceInterval {
  start: number;
  end: number;
}

export interface PlayableSegment {
  start: number;
  end: number;
}

export interface ScheduledPieceSpec {
  mediaStart: number;
  mediaEnd: number;
  chunkIndex: number;
  startsAtCut: boolean;
  endsAtCut: boolean;
}

export interface ParsedWavHeader {
  audioFormat: number;
  numChannels: number;
  sampleRate: number;
  bitsPerSample: number;
  dataOffset: number;
  dataSize: number;
}

const DEFAULT_MERGE_GAP = 0.02;
const DEFAULT_MIN_SEGMENT = 0.001;
const BOUNDARY_EPSILON = 0.0005;

/**
 * Converts sorted silence intervals into sorted non-silent playable segments
 * within `[0, duration]`. When `skipSilences` is false or no silences exist,
 * returns `[{ start: 0, end: duration }]`.
 */
export function buildPlayableSegments(
  duration: number,
  silences: readonly SilenceInterval[] | null | undefined,
  clipStartOffset: number,
  skipSilences: boolean,
  options?: { mergeGap?: number; minSegment?: number }
): PlayableSegment[] {
  if (!Number.isFinite(duration) || duration <= 0) {
    return [];
  }
  if (!skipSilences || !silences || silences.length === 0) {
    return [{ start: 0, end: duration }];
  }

  const mergeGap = options?.mergeGap ?? DEFAULT_MERGE_GAP;
  const minSegment = options?.minSegment ?? DEFAULT_MIN_SEGMENT;

  const relativeSilences: SilenceInterval[] = [];
  for (const s of silences) {
    const start = Math.max(0, s.start - clipStartOffset);
    const end = Math.min(duration, s.end - clipStartOffset);
    if (end > start) {
      relativeSilences.push({ start, end });
    }
  }

  if (relativeSilences.length === 0) {
    return [{ start: 0, end: duration }];
  }

  relativeSilences.sort((a, b) => a.start - b.start);

  const mergedSilences: SilenceInterval[] = [];
  for (const interval of relativeSilences) {
    const last = mergedSilences[mergedSilences.length - 1];
    if (!last || interval.start > last.end + mergeGap) {
      mergedSilences.push({ start: interval.start, end: interval.end });
    } else if (interval.end > last.end) {
      last.end = interval.end;
    }
  }

  const playable: PlayableSegment[] = [];
  let cursor = 0;
  for (const silence of mergedSilences) {
    if (silence.start - cursor > minSegment) {
      playable.push({ start: cursor, end: silence.start });
    }
    if (silence.end > cursor) {
      cursor = silence.end;
    }
  }

  if (duration - cursor > minSegment) {
    playable.push({ start: cursor, end: duration });
  }

  return playable;
}

/**
 * Finds the next chunk-aligned playable piece at or after `cursorTime`.
 * Splits continuous playable segments on `chunkDuration` boundaries without
 * inserting fade cuts at internal chunk seams.
 */
export function findNextPlayablePiece(
  cursorTime: number,
  segments: readonly PlayableSegment[],
  chunkDuration: number,
  duration: number,
  prevEndedAtCut?: boolean
): ScheduledPieceSpec | null {
  if (
    !segments ||
    segments.length === 0 ||
    chunkDuration <= 0 ||
    duration <= 0 ||
    cursorTime >= duration - BOUNDARY_EPSILON
  ) {
    return null;
  }

  let searchCursor = Math.max(0, cursorTime);

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.end <= searchCursor + BOUNDARY_EPSILON) {
      continue;
    }

    const jumpedOverSilence = seg.start > searchCursor + BOUNDARY_EPSILON;
    const mediaStart = jumpedOverSilence
      ? seg.start
      : Math.max(seg.start, searchCursor);
    const chunkIndex = Math.floor(mediaStart / chunkDuration);
    const chunkEnd = Math.min(duration, (chunkIndex + 1) * chunkDuration);
    const mediaEnd = Math.min(seg.end, chunkEnd, duration);

    if (mediaEnd <= mediaStart + BOUNDARY_EPSILON) {
      searchCursor = seg.end;
      continue;
    }

    const startsAtCut = jumpedOverSilence || Boolean(prevEndedAtCut);
    const endsAtCut = Math.abs(mediaEnd - seg.end) < 1e-6;

    return {
      mediaStart,
      mediaEnd,
      chunkIndex,
      startsAtCut,
      endsAtCut,
    };
  }

  return null;
}

/**
 * Parses a standard RIFF/WAVE header (supporting 16-bit PCM and 32-bit IEEE float
 * and walking arbitrary subchunks with RIFF even-byte padding).
 * Returns `null` for non-RIFF or compressed formats so callers can fall back to `decodeAudioData`.
 */
export function parseWavPCM(arrayBuffer: ArrayBuffer): ParsedWavHeader | null {
  if (!arrayBuffer || arrayBuffer.byteLength < 44) {
    return null;
  }

  const view = new DataView(arrayBuffer);
  const bytes = new Uint8Array(arrayBuffer);

  // "RIFF" and "WAVE"
  if (
    bytes[0] !== 0x52 ||
    bytes[1] !== 0x49 ||
    bytes[2] !== 0x46 ||
    bytes[3] !== 0x46 ||
    bytes[8] !== 0x57 ||
    bytes[9] !== 0x41 ||
    bytes[10] !== 0x56 ||
    bytes[11] !== 0x45
  ) {
    return null;
  }

  let audioFormat = 0;
  let numChannels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let hasFmt = false;
  let dataOffset = 0;
  let dataSize = 0;
  let hasData = false;

  let offset = 12;
  const totalBytes = arrayBuffer.byteLength;

  while (offset + 8 <= totalBytes) {
    const id0 = bytes[offset];
    const id1 = bytes[offset + 1];
    const id2 = bytes[offset + 2];
    const id3 = bytes[offset + 3];
    const chunkSize = view.getUint32(offset + 4, true);
    offset += 8;

    // "fmt "
    if (id0 === 0x66 && id1 === 0x6d && id2 === 0x74 && id3 === 0x20) {
      if (chunkSize < 16 || offset + 16 > totalBytes) {
        return null;
      }
      audioFormat = view.getUint16(offset, true);
      numChannels = view.getUint16(offset + 2, true);
      sampleRate = view.getUint32(offset + 4, true);
      bitsPerSample = view.getUint16(offset + 14, true);

      const isSupportedPcm =
        (audioFormat === 1 && bitsPerSample === 16) ||
        (audioFormat === 3 && bitsPerSample === 32);
      if (!isSupportedPcm || numChannels === 0 || sampleRate === 0) {
        return null;
      }
      hasFmt = true;
    } else if (id0 === 0x64 && id1 === 0x61 && id2 === 0x74 && id3 === 0x61) {
      // "data"
      dataOffset = offset;
      dataSize =
        chunkSize === 0xffffffff || offset + chunkSize > totalBytes
          ? Math.max(0, totalBytes - offset)
          : chunkSize;
      hasData = true;
      if (hasFmt) {
        break;
      }
    }

    offset += chunkSize + (chunkSize & 1);
  }

  if (!hasFmt || !hasData) {
    return null;
  }

  return {
    audioFormat,
    numChannels,
    sampleRate,
    bitsPerSample,
    dataOffset,
    dataSize,
  };
}

/**
 * Rewrites a `/render_clip?file=...&start=...&end=...` URL to fetch only
 * `[chunkStart, chunkEnd]` (relative to the clip) while preserving auth tokens
 * and other query parameters. Returns `null` for non-`/render_clip` URLs.
 */
export function buildChunkSliceUrl(
  baseClipUrl: string,
  chunkStart: number,
  chunkEnd: number
): string | null {
  let parsed: URL;
  try {
    parsed = new URL(baseClipUrl);
  } catch {
    return null;
  }

  if (!parsed.pathname.endsWith("/render_clip")) {
    return null;
  }

  const file = parsed.searchParams.get("file");
  const startRaw = parsed.searchParams.get("start");
  const endRaw = parsed.searchParams.get("end");
  if (!file || startRaw === null || endRaw === null) {
    return null;
  }

  const clipStart = Number(startRaw);
  const clipEnd = Number(endRaw);
  if (!Number.isFinite(clipStart) || !Number.isFinite(clipEnd)) {
    return null;
  }

  const safeStart = Math.max(0, chunkStart);
  const absStart = clipStart + safeStart;
  const absEnd = Math.min(clipEnd, clipStart + chunkEnd);
  if (absEnd <= absStart) {
    return null;
  }

  parsed.searchParams.set("start", absStart.toFixed(6));
  parsed.searchParams.set("end", absEnd.toFixed(6));
  return parsed.toString();
}
