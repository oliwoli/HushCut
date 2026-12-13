/**
 * Self-contained WSOLA (Waveform Similarity Overlap-Add) time-stretcher and
 * piece resampler. Written in dependency-free ES2020 JS so it can be tested
 * directly in Node and loaded inside an AudioWorklet via Vite `?raw`.
 */

export function extractResampledPiece(
  ch0,
  ch1,
  srcSampleRate,
  dstSampleRate,
  offsetSec,
  durationSec,
  fadeInSec,
  fadeOutSec
) {
  if (!ch0 || ch0.length === 0 || durationSec <= 0 || srcSampleRate <= 0 || dstSampleRate <= 0) {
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

export class WsolaStretcher {
  constructor(sampleRate) {
    this.sampleRate = sampleRate || 48000;
    this.windowLen = Math.max(64, Math.round(this.sampleRate * 0.04));
    this.overlapLen = Math.max(16, Math.round(this.sampleRate * 0.012));
    if (this.overlapLen >= this.windowLen) {
      this.overlapLen = Math.floor(this.windowLen / 3);
    }
    this.synthHop = this.windowLen - this.overlapLen;
    this.searchRadius = Math.max(8, Math.round(this.sampleRate * 0.008));

    this.fadeIn = new Float32Array(this.overlapLen);
    this.fadeOut = new Float32Array(this.overlapLen);
    for (let i = 0; i < this.overlapLen; i++) {
      const w = 0.5 * (1 - Math.cos((Math.PI * (i + 0.5)) / this.overlapLen));
      this.fadeIn[i] = w;
      this.fadeOut[i] = 1 - w;
    }

    this.rate = 1.0;
    this.inL = new Float32Array(this.sampleRate * 4);
    this.inR = new Float32Array(this.sampleRate * 4);
    this.outL = new Float32Array(this.sampleRate * 2);
    this.outR = new Float32Array(this.sampleRate * 2);
    this.prevTailL = new Float32Array(this.overlapLen);
    this.prevTailR = new Float32Array(this.overlapLen);

    this.reset();
  }

  reset() {
    this.inHead = 0;
    this.inLength = 0;
    this.inReadBase = 0;
    this.totalInputPushed = 0;

    this.outHead = 0;
    this.outLength = 0;
    this.totalOutputPopped = 0;
    this.totalOutputGenerated = 0;

    this.analysisCursor = 0;
    this.started = false;
    this.endOfStream = false;
    this.finished = false;

    this.prevTailL.fill(0);
    this.prevTailR.fill(0);

    this.spans = [];
    this.outFrames = [];
  }

  setRate(nextRate) {
    if (typeof nextRate !== "number" || !Number.isFinite(nextRate)) return;
    this.rate = Math.max(0.1, Math.min(8.0, nextRate));
  }

  get bufferedInputSamples() {
    return Math.max(0, this.totalInputPushed - this.analysisCursor);
  }

  get consumedInputSamples() {
    return Math.min(this.totalInputPushed, Math.floor(this.analysisCursor));
  }

  push(left, right, mediaStart, mediaEnd) {
    if (!left || left.length === 0) return;
    const n = left.length;
    const srcR = right && right.length === n ? right : left;

    this.ensureInputCapacity(n);
    const writeIdx = this.inHead + this.inLength;
    this.inL.set(left, writeIdx);
    this.inR.set(srcR, writeIdx);
    this.inLength += n;

    const startSample = this.totalInputPushed;
    const endSample = startSample + n;
    this.totalInputPushed = endSample;

    if (typeof mediaStart === "number" && typeof mediaEnd === "number") {
      this.spans.push({ startSample, endSample, mediaStart, mediaEnd });
    }
  }

  markEndOfStream() {
    this.endOfStream = true;
  }

  ensureInputCapacity(extra) {
    if (this.inHead + this.inLength + extra <= this.inL.length) {
      return;
    }
    if (this.inLength + extra <= this.inL.length) {
      this.compactInput();
      return;
    }
    const newCap = Math.max(this.inL.length * 2, this.inLength + extra);
    const nextL = new Float32Array(newCap);
    const nextR = new Float32Array(newCap);
    if (this.inLength > 0) {
      nextL.set(this.inL.subarray(this.inHead, this.inHead + this.inLength), 0);
      nextR.set(this.inR.subarray(this.inHead, this.inHead + this.inLength), 0);
    }
    this.inL = nextL;
    this.inR = nextR;
    this.inHead = 0;
  }

  compactInput() {
    if (this.inHead === 0) return;
    if (this.inLength > 0) {
      this.inL.copyWithin(0, this.inHead, this.inHead + this.inLength);
      this.inR.copyWithin(0, this.inHead, this.inHead + this.inLength);
    }
    this.inHead = 0;
  }

  ensureOutputCapacity(extra) {
    if (this.outHead + this.outLength + extra <= this.outL.length) {
      return;
    }
    if (this.outLength + extra <= this.outL.length) {
      if (this.outLength > 0) {
        this.outL.copyWithin(0, this.outHead, this.outHead + this.outLength);
        this.outR.copyWithin(0, this.outHead, this.outHead + this.outLength);
      }
      this.outHead = 0;
      return;
    }
    const newCap = Math.max(this.outL.length * 2, this.outLength + extra);
    const nextL = new Float32Array(newCap);
    const nextR = new Float32Array(newCap);
    if (this.outLength > 0) {
      nextL.set(this.outL.subarray(this.outHead, this.outHead + this.outLength), 0);
      nextR.set(this.outR.subarray(this.outHead, this.outHead + this.outLength), 0);
    }
    this.outL = nextL;
    this.outR = nextR;
    this.outHead = 0;
  }

  findBestOverlapOffset(minAbs, maxAbs, nominalAbs) {
    const overlapLen = this.overlapLen;
    const prevTailL = this.prevTailL;
    const inL = this.inL;
    const baseOffset = this.inHead - this.inReadBase;

    let refEnergy = 0;
    for (let i = 0; i < overlapLen; i += 4) {
      const s = prevTailL[i];
      refEnergy += s * s;
    }
    if (refEnergy < 1e-8) {
      return Math.max(minAbs, Math.min(maxAbs, nominalAbs));
    }

    let bestCoarse = Math.max(minAbs, Math.min(maxAbs, nominalAbs));
    let bestScore = -Infinity;

    for (let off = minAbs; off <= maxAbs; off += 4) {
      const idx = baseOffset + off;
      let dot = 0;
      let candEnergy = 0;
      for (let i = 0; i < overlapLen; i += 4) {
        const c = inL[idx + i];
        dot += prevTailL[i] * c;
        candEnergy += c * c;
      }
      const score = dot / Math.sqrt(candEnergy + 1e-12);
      if (score > bestScore) {
        bestScore = score;
        bestCoarse = off;
      }
    }

    const fineStart = Math.max(minAbs, bestCoarse - 4);
    const fineEnd = Math.min(maxAbs, bestCoarse + 4);
    let bestAbs = bestCoarse;
    let bestFineScore = -Infinity;

    for (let off = fineStart; off <= fineEnd; off++) {
      const idx = baseOffset + off;
      let dot = 0;
      let candEnergy = 0;
      for (let i = 0; i < overlapLen; i += 2) {
        const c = inL[idx + i];
        dot += prevTailL[i] * c;
        candEnergy += c * c;
      }
      const score = dot / Math.sqrt(candEnergy + 1e-12);
      if (score > bestFineScore) {
        bestFineScore = score;
        bestAbs = off;
      }
    }

    return bestAbs;
  }

  synthesizeOneFrame() {
    if (this.finished) return false;

    const availableEnd = this.inReadBase + this.inLength;

    if (!this.started) {
      if (this.inLength < this.windowLen) {
        if (!this.endOfStream) {
          return false;
        }
        if (this.inLength === 0) {
          this.finished = true;
          return false;
        }
        const n = this.inLength;
        this.ensureOutputCapacity(n);
        const outWrite = this.outHead + this.outLength;
        this.outL.set(this.inL.subarray(this.inHead, this.inHead + n), outWrite);
        this.outR.set(this.inR.subarray(this.inHead, this.inHead + n), outWrite);
        this.outLength += n;
        this.outFrames.push({
          outStart: this.totalOutputGenerated,
          outEnd: this.totalOutputGenerated + n,
          inputStart: this.inReadBase,
          inputEnd: this.inReadBase + n,
        });
        this.totalOutputGenerated += n;
        this.inHead += n;
        this.inLength = 0;
        this.analysisCursor = this.totalInputPushed;
        this.started = true;
        this.finished = true;
        return true;
      }

      const hop = this.synthHop;
      this.ensureOutputCapacity(hop);
      const outWrite = this.outHead + this.outLength;
      this.outL.set(this.inL.subarray(this.inHead, this.inHead + hop), outWrite);
      this.outR.set(this.inR.subarray(this.inHead, this.inHead + hop), outWrite);
      this.outLength += hop;

      this.prevTailL.set(
        this.inL.subarray(this.inHead + hop, this.inHead + hop + this.overlapLen)
      );
      this.prevTailR.set(
        this.inR.subarray(this.inHead + hop, this.inHead + hop + this.overlapLen)
      );

      this.outFrames.push({
        outStart: this.totalOutputGenerated,
        outEnd: this.totalOutputGenerated + hop,
        inputStart: this.inReadBase,
        inputEnd: this.inReadBase + hop,
      });
      this.totalOutputGenerated += hop;
      this.analysisCursor = this.inReadBase + hop * this.rate;
      this.started = true;
      return true;
    }

    const nominalAbs = Math.round(this.analysisCursor);
    const minAbs = Math.max(this.inReadBase, nominalAbs - this.searchRadius);
    let maxAbs = nominalAbs + this.searchRadius;

    if (availableEnd < maxAbs + this.windowLen) {
      if (!this.endOfStream) {
        return false;
      }
      if (availableEnd >= minAbs + this.windowLen) {
        maxAbs = availableEnd - this.windowLen;
      } else {
        // Flush tail cleanly with fade-out
        const ov = this.overlapLen;
        this.ensureOutputCapacity(ov);
        const outWrite = this.outHead + this.outLength;
        for (let i = 0; i < ov; i++) {
          const g = this.fadeOut[i];
          this.outL[outWrite + i] = this.prevTailL[i] * g;
          this.outR[outWrite + i] = this.prevTailR[i] * g;
        }
        this.outLength += ov;
        const lastInputEnd = Math.min(this.totalInputPushed, availableEnd);
        const lastInputStart = Math.max(this.inReadBase, lastInputEnd - ov);
        this.outFrames.push({
          outStart: this.totalOutputGenerated,
          outEnd: this.totalOutputGenerated + ov,
          inputStart: lastInputStart,
          inputEnd: lastInputEnd,
        });
        this.totalOutputGenerated += ov;
        this.analysisCursor = this.totalInputPushed;
        this.finished = true;
        return true;
      }
    }

    const bestAbs = this.findBestOverlapOffset(minAbs, maxAbs, nominalAbs);
    const candIdx = this.inHead + (bestAbs - this.inReadBase);
    const hop = this.synthHop;
    const ov = this.overlapLen;

    this.ensureOutputCapacity(hop);
    const outWrite = this.outHead + this.outLength;

    for (let i = 0; i < ov; i++) {
      const fOut = this.fadeOut[i];
      const fIn = this.fadeIn[i];
      this.outL[outWrite + i] = this.prevTailL[i] * fOut + this.inL[candIdx + i] * fIn;
      this.outR[outWrite + i] = this.prevTailR[i] * fOut + this.inR[candIdx + i] * fIn;
    }

    const directCount = hop - ov;
    if (directCount > 0) {
      this.outL.set(this.inL.subarray(candIdx + ov, candIdx + hop), outWrite + ov);
      this.outR.set(this.inR.subarray(candIdx + ov, candIdx + hop), outWrite + ov);
    }

    this.outLength += hop;

    this.prevTailL.set(this.inL.subarray(candIdx + hop, candIdx + hop + ov));
    this.prevTailR.set(this.inR.subarray(candIdx + hop, candIdx + hop + ov));

    this.outFrames.push({
      outStart: this.totalOutputGenerated,
      outEnd: this.totalOutputGenerated + hop,
      inputStart: bestAbs,
      inputEnd: bestAbs + hop,
    });
    this.totalOutputGenerated += hop;
    this.analysisCursor += hop * this.rate;

    // Drop consumed input samples well behind the search window
    const safeKeepAbs = Math.floor(this.analysisCursor) - this.searchRadius - 64;
    if (safeKeepAbs > this.inReadBase + 4096) {
      const drop = Math.min(this.inLength, safeKeepAbs - this.inReadBase);
      if (drop > 0) {
        this.inHead += drop;
        this.inLength -= drop;
        this.inReadBase += drop;
        if (this.inHead > 4096) {
          this.compactInput();
        }
      }
    }

    return true;
  }

  getCurrentMediaTime() {
    if (this.spans.length === 0) return null;

    let inputPos;
    if (this.outFrames.length > 0) {
      const pos = this.totalOutputPopped;
      let frame = this.outFrames[this.outFrames.length - 1];
      for (let i = 0; i < this.outFrames.length; i++) {
        if (pos < this.outFrames[i].outEnd) {
          frame = this.outFrames[i];
          break;
        }
      }
      const outSpan = Math.max(1, frame.outEnd - frame.outStart);
      const frac = Math.max(0, Math.min(1, (pos - frame.outStart) / outSpan));
      inputPos = frame.inputStart + frac * (frame.inputEnd - frame.inputStart);
    } else {
      inputPos = this.analysisCursor;
    }

    for (let i = 0; i < this.spans.length; i++) {
      const s = this.spans[i];
      if (inputPos < s.endSample || i === this.spans.length - 1) {
        const spanSamples = Math.max(1, s.endSample - s.startSample);
        const frac = Math.max(0, Math.min(1, (inputPos - s.startSample) / spanSamples));
        return s.mediaStart + frac * (s.mediaEnd - s.mediaStart);
      }
    }

    return null;
  }

  pruneTracking() {
    const popped = this.totalOutputPopped;
    while (this.outFrames.length > 1 && this.outFrames[0].outEnd <= popped) {
      this.outFrames.shift();
    }
    const minActiveInput =
      this.outFrames.length > 0
        ? Math.min(this.inReadBase, this.outFrames[0].inputStart)
        : this.inReadBase;
    while (this.spans.length > 1 && this.spans[0].endSample <= minActiveInput) {
      this.spans.shift();
    }
  }

  process(outLeft, outRight) {
    const needed = outLeft.length;
    while (this.outLength < needed && !this.finished) {
      if (!this.synthesizeOneFrame()) {
        break;
      }
    }

    const toCopy = Math.min(needed, this.outLength);
    if (toCopy > 0) {
      outLeft.set(this.outL.subarray(this.outHead, this.outHead + toCopy), 0);
      if (outRight) {
        outRight.set(this.outR.subarray(this.outHead, this.outHead + toCopy), 0);
      }
      this.outHead += toCopy;
      this.outLength -= toCopy;
      this.totalOutputPopped += toCopy;
      if (this.outLength === 0) {
        this.outHead = 0;
      }
    }

    if (toCopy < needed) {
      outLeft.fill(0, toCopy);
      if (outRight) {
        outRight.fill(0, toCopy);
      }
    }

    this.pruneTracking();
    return toCopy;
  }
}
