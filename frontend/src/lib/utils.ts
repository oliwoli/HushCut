import { main } from "@wails/go/models";
import { clsx, type ClassValue } from "clsx"
import Timecode, { FRAMERATE } from "smpte-timecode";
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

export function clamp(value: number, min?: number, max?: number): number {
  if (min !== undefined) {
    value = Math.max(value, min);
  }
  if (max !== undefined) {
    value = Math.min(value, max);
  }
  return value;
}

/** Clamps `value` to `[min, max]` and snaps it to the nearest multiple of `step`. */
export function snapAndClamp(value: number, min: number, max: number, step: number): number {
  const clamped = clamp(value, min, max);
  if (step <= 0 || !Number.isFinite(step)) {
    return clamped;
  }
  const snapped = Math.round(clamped / step) * step;
  return clamp(Number(snapped.toFixed(10)), min, max);
}

export type WaveformScale = 'logarithmic' | 'linear';

/** Maps a dB value in `[minDb, maxDb]` to normalized visual height in `[0, 1]`. */
export function dbToVisual(
  db: number,
  scale: WaveformScale,
  minDb = -60,
  maxDb = 0
): number {
  const range = maxDb - minDb;
  if (range <= 0) return 0;
  if (scale === 'logarithmic') {
    return clamp((db - minDb) / range, 0, 1);
  }
  const minAmp = Math.pow(10, minDb / 20);
  const maxAmp = Math.pow(10, maxDb / 20);
  const ampRange = maxAmp - minAmp;
  if (ampRange <= 0) return 0;
  const amp = Math.pow(10, db / 20);
  return clamp((amp - minAmp) / ampRange, 0, 1);
}

/** Inverse of `dbToVisual`: maps normalized visual height `[0, 1]` back to dB in `[minDb, maxDb]`. */
export function visualToDb(
  visual: number,
  scale: WaveformScale,
  minDb = -60,
  maxDb = 0
): number {
  const v = clamp(visual, 0, 1);
  if (scale === 'logarithmic') {
    return minDb + v * (maxDb - minDb);
  }
  const minAmp = Math.pow(10, minDb / 20);
  const maxAmp = Math.pow(10, maxDb / 20);
  const amp = minAmp + v * (maxAmp - minAmp);
  if (amp <= 0) return minDb;
  return clamp(20 * Math.log10(amp), minDb, maxDb);
}

/** Converts a precomputed logarithmic peak (`[0, 1]`) to the requested display scale. */
export function logPeakToVisual(
  logPeak: number,
  scale: WaveformScale,
  minDb = -60,
  maxDb = 0
): number {
  if (scale === 'logarithmic') return logPeak;
  if (logPeak <= 0) return 0;
  if (logPeak >= 1) return 1;
  return dbToVisual(visualToDb(logPeak, 'logarithmic', minDb, maxDb), 'linear', minDb, maxDb);
}

export function sanitizeProjectDataForComparison(data: main.ProjectDataPayload | null): unknown {
  if (data == null) {
    return null
  }
  
  return {
  project_name: data.project_name,
  timeline: {
    ...data.timeline,
    curr_timecode: "",
  },
  files: data.files
}
}



export function frameToTimecode(
  frame: number,
  fps: number,
  includeFrames: boolean = false
): string {
  if (fps <= 0) {
    throw new Error("FPS must be positive");
  }

  let timecodeObj = Timecode(frame, fps as FRAMERATE, false)
  let finalTimecode = timecodeObj.toString()
  if (!includeFrames) {
    // If frames are not included, remove the frame part from the timecode
    finalTimecode = finalTimecode.replace(/:\d{2}$/, "");
  }
  return finalTimecode

  // Total seconds (floating)
  let totalSecondsFloat = frame / fps;

  // Hours
  let hours   = Math.floor(totalSecondsFloat / 3600);
  let  rem      = totalSecondsFloat - hours * 3600;

  // Minutes
  let minutes = Math.floor(rem / 60);
  rem           = rem - minutes * 60;

  // Seconds
  let seconds = Math.floor(rem);

  // Frames: take the fractional leftover seconds * fps, round to nearest int
  let frames = Math.round((rem - seconds) * fps);

  // Handle rare case where rounding up frames === fps
  if (frames >= Math.round(fps)) {
    frames = 0;
    // increment seconds (and roll over minutes/hours if needed)
    if (++seconds === 60) {
      seconds = 0;
      if (++minutes === 60) {
        minutes = 0;
        if (++hours === 24) {
          hours = 0;
        }
      }
    }
  }

  const pad2 = (n: number) => String(n).padStart(2, "0");

  let tc = `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`;
  if (includeFrames) {
    tc += `:${pad2(frames)}`;
  }

  return tc;
}

export function timecodeToFrame(timecode: string, fps: number = 30): number {
  if (!timecode || typeof timecode !== 'string') {
    return 0;
  }

  const parts = timecode.split(':');
  if (parts.length < 3) {
    console.error("Invalid timecode format. Expected HH:MM:SS.");
    return 0;
  }

  // Note: Using parseFloat to handle potential floating point values from a timecode source.
  const hours = parseFloat(parts[0]);
  const minutes = parseFloat(parts[1]);
  const seconds = parseFloat(parts[2]);

  if (isNaN(hours) || isNaN(minutes) || isNaN(seconds)) {
    console.error("Invalid timecode components. Could not parse numbers.");
    return 0;
  }

  const totalSeconds = (hours * 3600) + (minutes * 60) + seconds;
  const frames = Math.floor(totalSeconds * fps);

  return frames;
}

export function secToFrames(seconds: number, fps: number): number {
  if (fps <= 0) {
    throw new Error("FPS must be positive");
  }
  return Math.ceil(seconds * fps);
}

export interface DurationPart {
  value: number;
  unit: string;
}

export const formatDuration = (totalSeconds: number): DurationPart[] => {
  if (totalSeconds < 1) {
    return [{ value: 0, unit: "sec" }];
  }
  if (totalSeconds < 60) {
    return [{ value: Math.round(totalSeconds), unit: "sec" }];
  }

  const days = Math.floor(totalSeconds / (3600 * 24));
  const hours = Math.floor((totalSeconds % (3600 * 24)) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = Math.floor(totalSeconds % 60);

  const parts: DurationPart[] = [];
  if (days > 0) {
    parts.push({ value: days, unit: `day${days > 1 ? "s" : ""}` });
  }
  if (hours > 0) {
    parts.push({ value: hours, unit: `hr${hours > 1 ? "s" : ""}` });
  }
  if (minutes > 0) {
    parts.push({ value: minutes, unit: "min" });
  }
  if (seconds > 0) {
    parts.push({ value: seconds, unit: "sec" });
  }

  return parts.slice(0, 2);
};

export function truncateFilename(
  name: string,
  maxChars = 17
): string {
  const separator = " - ";

  if (name.length <= maxChars) return name;

  const parts = name.split(separator);

  // If structure doesn't match, let css handle truncation
  if (parts.length !== 2) {
    return name;
  }

  const [left, right] = parts;
  const reserved = right.length + separator.length + 3; // "..." + " - track3"

  if (reserved >= maxChars) {
    // Edge case: right side too long
    return "..." + right.slice(-maxChars + 3);
  }

  const leftChars = maxChars - reserved;
  return (
    left.slice(0, leftChars) +
    "... " +
    right
  );
}
