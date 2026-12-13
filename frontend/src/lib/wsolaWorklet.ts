import wsolaCoreRaw from "./wsolaCore.js?raw";

export const WSOLA_PROCESSOR_NAME = "hushcut-wsola-processor";

export interface ResampledPiece {
  left: Float32Array;
  right: Float32Array;
}

/**
 * Extracts `[offsetSec, offsetSec + durationSec]` from an AudioBuffer's channels,
 * linearly resamples to `dstSampleRate` when source and destination rates differ,
 * and applies linear fade-in/fade-out ramps at cut boundaries.
 */
export function extractResampledPiece(
  ch0: Float32Array,
  ch1: Float32Array | null,
  srcSampleRate: number,
  dstSampleRate: number,
  offsetSec: number,
  durationSec: number,
  fadeInSec: number,
  fadeOutSec: number
): ResampledPiece {
  if (
    !ch0 ||
    ch0.length === 0 ||
    durationSec <= 0 ||
    srcSampleRate <= 0 ||
    dstSampleRate <= 0
  ) {
    return { left: new Float32Array(0), right: new Float32Array(0) };
  }

  const srcStart = Math.max(0, offsetSec * srcSampleRate);
  const srcEnd = Math.min(ch0.length, (offsetSec + durationSec) * srcSampleRate);
  const srcLen = srcEnd - srcStart;
  if (srcLen <= 0) {
    return { left: new Float32Array(0), right: new Float32Array(0) };
  }

  const actualDurationSec = srcLen / srcSampleRate;
  const outLen = Math.max(1, Math.round(actualDurationSec * dstSampleRate));
  const left = new Float32Array(outLen);
  const right = new Float32Array(outLen);
  const srcR = ch1 || ch0;

  if (Math.abs(srcSampleRate - dstSampleRate) < 1) {
    const startIdx = Math.min(ch0.length - 1, Math.round(srcStart));
    const copyLen = Math.min(outLen, ch0.length - startIdx);
    for (let i = 0; i < copyLen; i++) {
      left[i] = ch0[startIdx + i];
      right[i] = srcR[startIdx + i];
    }
  } else {
    const ratio = srcSampleRate / dstSampleRate;
    const maxIdx = ch0.length - 1;
    for (let i = 0; i < outLen; i++) {
      const pos = srcStart + i * ratio;
      const i0 = Math.min(maxIdx, Math.floor(pos));
      const i1 = Math.min(maxIdx, i0 + 1);
      const frac = pos - i0;
      left[i] = ch0[i0] + (ch0[i1] - ch0[i0]) * frac;
      right[i] = srcR[i0] + (srcR[i1] - srcR[i0]) * frac;
    }
  }

  const maxFade = Math.floor(outLen * 0.4);
  const fadeInSamples =
    fadeInSec > 0 ? Math.min(maxFade, Math.round(fadeInSec * dstSampleRate)) : 0;
  const fadeOutSamples =
    fadeOutSec > 0 ? Math.min(maxFade, Math.round(fadeOutSec * dstSampleRate)) : 0;

  for (let i = 0; i < fadeInSamples; i++) {
    const g = i / fadeInSamples;
    left[i] *= g;
    right[i] *= g;
  }

  for (let i = 0; i < fadeOutSamples; i++) {
    const idx = outLen - 1 - i;
    const g = i / fadeOutSamples;
    left[idx] *= g;
    right[idx] *= g;
  }

  return { left, right };
}

function buildWorkletScript(): string {
  const coreSource = wsolaCoreRaw.replace(/^export\s+/gm, "");
  return `${coreSource}

class WsolaWorkletProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.stretcher = new WsolaStretcher(sampleRate);
    this.generation = 0;
    this.active = false;
    this.endedSent = false;
    this.quantumCount = 0;
    this.lastOutL = 0;
    this.lastOutR = 0;
    this.fadeStartL = 0;
    this.fadeStartR = 0;
    this.fadeResetPending = false;

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg || typeof msg.type !== "string") return;

      switch (msg.type) {
        case "reset": {
          if (
            this.active &&
            (Math.abs(this.lastOutL) > 1e-4 || Math.abs(this.lastOutR) > 1e-4)
          ) {
            this.fadeStartL = this.lastOutL;
            this.fadeStartR = this.lastOutR;
            this.fadeResetPending = true;
          }
          this.generation = msg.generation ?? 0;
          this.active = Boolean(msg.active);
          this.endedSent = false;
          this.quantumCount = 0;
          this.stretcher.reset();
          if (typeof msg.rate === "number") {
            this.stretcher.setRate(msg.rate);
          }
          break;
        }
        case "setRate": {
          if (msg.generation != null && msg.generation !== this.generation) {
            return;
          }
          if (typeof msg.rate === "number") {
            this.stretcher.setRate(msg.rate);
          }
          break;
        }
        case "push": {
          if (msg.generation !== this.generation) return;
          this.active = true;
          this.stretcher.push(msg.left, msg.right, msg.mediaStart, msg.mediaEnd);
          break;
        }
        case "eos": {
          if (msg.generation !== this.generation) return;
          this.active = true;
          this.stretcher.markEndOfStream();
          break;
        }
      }
    };
  }

  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output || output.length === 0) {
      return true;
    }
    const outL = output[0];
    const outR = output[1] || null;

    if (!this.active) {
      if (this.fadeResetPending) {
        const n = outL.length;
        for (let i = 0; i < n; i++) {
          const g = 1 - (i + 1) / n;
          outL[i] = this.fadeStartL * g;
          if (outR) outR[i] = this.fadeStartR * g;
        }
        this.fadeResetPending = false;
      } else {
        outL.fill(0);
        if (outR) outR.fill(0);
      }
      this.lastOutL = 0;
      this.lastOutR = 0;
      return true;
    }

    const written = this.stretcher.process(outL, outR);

    if (this.fadeResetPending) {
      const n = outL.length;
      for (let i = 0; i < n; i++) {
        const g = 1 - (i + 1) / n;
        outL[i] += this.fadeStartL * g;
        if (outR) outR[i] += this.fadeStartR * g;
      }
      this.fadeResetPending = false;
    }

    const lastIdx = outL.length - 1;
    this.lastOutL = lastIdx >= 0 ? outL[lastIdx] : 0;
    this.lastOutR = lastIdx >= 0 && outR ? outR[lastIdx] : this.lastOutL;

    this.quantumCount++;
    if (written > 0 && this.quantumCount % 8 === 0) {
      const mediaTime = this.stretcher.getCurrentMediaTime();
      this.port.postMessage({
        type: "position",
        generation: this.generation,
        mediaTime,
        ctxTime: currentTime,
        rate: this.stretcher.rate,
        consumedInputSamples: this.stretcher.consumedInputSamples,
      });
    }

    if (
      this.stretcher.finished &&
      this.stretcher.outLength === 0 &&
      !this.endedSent
    ) {
      this.endedSent = true;
      this.active = false;
      this.port.postMessage({
        type: "ended",
        generation: this.generation,
      });
    }

    return true;
  }
}

registerProcessor("${WSOLA_PROCESSOR_NAME}", WsolaWorkletProcessor);
`;
}

const workletLoadPromises = new WeakMap<AudioContext, Promise<boolean>>();

/**
 * Loads the WSOLA AudioWorkletProcessor onto `audioCtx` via a Blob URL (memoized
 * per AudioContext). Returns `false` if AudioWorklet is unavailable or loading fails.
 */
export function ensureWsolaWorkletLoaded(
  audioCtx: AudioContext
): Promise<boolean> {
  const existing = workletLoadPromises.get(audioCtx);
  if (existing) {
    return existing;
  }

  if (!audioCtx.audioWorklet || typeof Blob === "undefined") {
    const p = Promise.resolve(false);
    workletLoadPromises.set(audioCtx, p);
    return p;
  }

  const loadPromise = (async (): Promise<boolean> => {
    const script = buildWorkletScript();
    const blob = new Blob([script], { type: "application/javascript" });
    const blobUrl = URL.createObjectURL(blob);
    try {
      await audioCtx.audioWorklet.addModule(blobUrl);
      return true;
    } catch (err) {
      console.warn("Failed to load WSOLA AudioWorklet, using fallback:", err);
      return false;
    } finally {
      URL.revokeObjectURL(blobUrl);
    }
  })();

  workletLoadPromises.set(audioCtx, loadPromise);
  return loadPromise;
}
