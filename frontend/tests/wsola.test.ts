import assert from "node:assert";
import { WsolaStretcher, extractResampledPiece } from "../src/lib/wsolaCore.js";

console.log("Running WSOLA unit tests...");

function makeSine(sampleRate: number, freqHz: number, durationSec: number): Float32Array {
  const n = Math.round(sampleRate * durationSec);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = 0.8 * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
  }
  return out;
}

function estimateFreqHz(samples: Float32Array, sampleRate: number, start: number, end: number): number {
  let crossings = 0;
  let firstCross = -1;
  let lastCross = -1;
  for (let i = start + 1; i < end; i++) {
    const prev = samples[i - 1];
    const curr = samples[i];
    if (prev <= 0 && curr > 0) {
      const frac = -prev / (curr - prev);
      const pos = i - 1 + frac;
      if (firstCross < 0) firstCross = pos;
      lastCross = pos;
      crossings++;
    }
  }
  if (crossings < 2 || lastCross <= firstCross) return 0;
  const cycles = crossings - 1;
  return (cycles * sampleRate) / (lastCross - firstCross);
}

// 1. Pitch preservation across 0.25x, 0.5x, 1.5x, 2.0x, 3.0x
const sr = 48000;
const freq = 440;
const dur = 1.5;
const input = makeSine(sr, freq, dur);

for (const rate of [0.25, 0.5, 1.5, 2.0, 3.0]) {
  const stretcher = new WsolaStretcher(sr);
  stretcher.setRate(rate);
  stretcher.push(input, input, 0, dur);
  stretcher.markEndOfStream();

  const chunks: Float32Array[] = [];
  let totalOut = 0;
  let maxAbs = 0;
  while (!stretcher.finished || stretcher.outLength > 0) {
    const outL = new Float32Array(128);
    const outR = new Float32Array(128);
    const written = stretcher.process(outL, outR);
    if (written === 0) break;
    const slice = outL.subarray(0, written);
    for (let i = 0; i < written; i++) {
      const v = slice[i];
      assert.ok(Number.isFinite(v), `non-finite sample at rate ${rate}`);
      const a = Math.abs(v);
      if (a > maxAbs) maxAbs = a;
    }
    chunks.push(new Float32Array(slice));
    totalOut += written;
  }

  assert.ok(maxAbs <= 1.05, `peak amplitude ${maxAbs} too high at rate ${rate}`);

  const expectedOut = input.length / rate;
  const lenRatio = totalOut / expectedOut;
  assert.ok(
    lenRatio >= 0.92 && lenRatio <= 1.08,
    `output length ratio ${lenRatio.toFixed(3)} out of bounds at rate ${rate}`
  );

  const merged = new Float32Array(totalOut);
  let off = 0;
  for (const c of chunks) {
    merged.set(c, off);
    off += c.length;
  }

  const measureStart = Math.floor(totalOut * 0.2);
  const measureEnd = Math.floor(totalOut * 0.8);
  const measuredFreq = estimateFreqHz(merged, sr, measureStart, measureEnd);
  const freqErr = Math.abs(measuredFreq - freq) / freq;
  assert.ok(
    freqErr <= 0.03,
    `measured frequency ${measuredFreq.toFixed(2)} Hz deviated by ${(freqErr * 100).toFixed(2)}% at rate ${rate}`
  );
  console.log(
    `✓ Rate ${rate}x: lenRatio=${lenRatio.toFixed(3)}, measuredFreq=${measuredFreq.toFixed(1)}Hz`
  );
}

// 2. Silence-skip getCurrentMediaTime() mapping across two spans at 2.0x
{
  const stretcher = new WsolaStretcher(sr);
  stretcher.setRate(2.0);
  const seg1 = makeSine(sr, 440, 1.0);
  const seg2 = makeSine(sr, 440, 1.0);
  stretcher.push(seg1, seg1, 0.0, 1.0);
  stretcher.push(seg2, seg2, 5.0, 6.0);
  stretcher.markEndOfStream();

  const mediaTimes: number[] = [];
  const outL = new Float32Array(128);
  const outR = new Float32Array(128);
  while (!stretcher.finished || stretcher.outLength > 0) {
    const written = stretcher.process(outL, outR);
    if (written === 0) break;
    const t = stretcher.getCurrentMediaTime();
    if (t !== null) {
      mediaTimes.push(t);
    }
  }

  assert.ok(mediaTimes.length > 10, "expected multiple media time samples");
  assert.ok(mediaTimes[0] < 0.1, `expected start near 0, got ${mediaTimes[0]}`);
  const hasSeg1 = mediaTimes.some((t) => t > 0.3 && t < 0.9);
  const hasGap = mediaTimes.some((t) => t > 1.05 && t < 4.95);
  const hasSeg2 = mediaTimes.some((t) => t > 5.1 && t <= 6.0);
  assert.ok(hasSeg1, "expected mediaTime inside first segment");
  assert.ok(!hasGap, "expected mediaTime to jump over [1.0, 5.0] silence gap");
  assert.ok(hasSeg2, "expected mediaTime inside second segment");
  assert.ok(
    mediaTimes[mediaTimes.length - 1] >= 5.9,
    `expected end near 6.0, got ${mediaTimes[mediaTimes.length - 1]}`
  );
  console.log("✓ Silence-skip getCurrentMediaTime maps across skipped gaps cleanly");
}

// 3. extractResampledPiece (44100 Hz -> 48000 Hz + fades)
{
  const srcSr = 44100;
  const dstSr = 48000;
  const src = makeSine(srcSr, 440, 1.0);
  const { left, right } = extractResampledPiece(
    src,
    null,
    srcSr,
    dstSr,
    0.1,
    0.5,
    0.004,
    0.004
  );

  assert.strictEqual(left.length, Math.round(0.5 * dstSr));
  assert.strictEqual(right.length, left.length);
  assert.ok(Math.abs(left[0]) < 1e-5, `expected fade-in start near 0, got ${left[0]}`);
  assert.ok(
    Math.abs(left[left.length - 1]) < 1e-5,
    `expected fade-out end near 0, got ${left[left.length - 1]}`
  );

  const resampledFreq = estimateFreqHz(
    left,
    dstSr,
    Math.floor(left.length * 0.2),
    Math.floor(left.length * 0.8)
  );
  assert.ok(
    Math.abs(resampledFreq - 440) / 440 <= 0.01,
    `expected ~440Hz after resampling, got ${resampledFreq.toFixed(2)}Hz`
  );
  console.log("✓ extractResampledPiece resamples 44.1kHz->48kHz accurately with fades");
}
