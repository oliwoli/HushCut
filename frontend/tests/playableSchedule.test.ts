import assert from "node:assert";
import {
  buildPlayableSegments,
  findNextPlayablePiece,
  parseWavPCM,
  buildChunkSliceUrl,
} from "../src/lib/playableSchedule.ts";

console.log("Running playableSchedule unit tests...");

// 1. buildPlayableSegments
assert.deepStrictEqual(
  buildPlayableSegments(20, [{ start: 5, end: 10 }], 0, false),
  [{ start: 0, end: 20 }]
);
assert.deepStrictEqual(buildPlayableSegments(20, [], 0, true), [
  { start: 0, end: 20 },
]);
assert.deepStrictEqual(
  buildPlayableSegments(
    20,
    [
      { start: 0, end: 2 }, // leading silence
      { start: 5, end: 7 },
      { start: 7.015, end: 9 }, // within mergeGap (<= 0.02)
      { start: 18, end: 25 }, // trailing silence past EOF
    ],
    0,
    true
  ),
  [
    { start: 2, end: 5 },
    { start: 9, end: 18 },
  ]
);
// All-silent clip yields []
assert.deepStrictEqual(
  buildPlayableSegments(10, [{ start: 0, end: 10 }], 0, true),
  []
);
// Non-zero clipStartOffset
assert.deepStrictEqual(
  buildPlayableSegments(10, [{ start: 12, end: 15 }], 10, true),
  [
    { start: 0, end: 2 },
    { start: 5, end: 10 },
  ]
);
console.log("✓ buildPlayableSegments handles skip off, merged silences, all-silent, and offsets");

// 2. findNextPlayablePiece across multi-chunk continuous segment and silence boundaries
const segments = [
  { start: 0, end: 18 }, // spans chunks 0 (0..8), 1 (8..16), 2 (16..18)
  { start: 22, end: 25 }, // after 4s silence
];

const p0 = findNextPlayablePiece(0, segments, 8, 30, false);
assert.deepStrictEqual(p0, {
  mediaStart: 0,
  mediaEnd: 8,
  chunkIndex: 0,
  startsAtCut: false,
  endsAtCut: false,
});

const p1 = findNextPlayablePiece(8, segments, 8, 30, p0!.endsAtCut);
assert.deepStrictEqual(p1, {
  mediaStart: 8,
  mediaEnd: 16,
  chunkIndex: 1,
  startsAtCut: false,
  endsAtCut: false,
});

const p2 = findNextPlayablePiece(16, segments, 8, 30, p1!.endsAtCut);
assert.deepStrictEqual(p2, {
  mediaStart: 16,
  mediaEnd: 18,
  chunkIndex: 2,
  startsAtCut: false,
  endsAtCut: true,
});

const p3 = findNextPlayablePiece(18, segments, 8, 30, p2!.endsAtCut);
assert.deepStrictEqual(p3, {
  mediaStart: 22,
  mediaEnd: 24,
  chunkIndex: 2,
  startsAtCut: true,
  endsAtCut: false,
});

const p4 = findNextPlayablePiece(24, segments, 8, 30, p3!.endsAtCut);
assert.deepStrictEqual(p4, {
  mediaStart: 24,
  mediaEnd: 25,
  chunkIndex: 3,
  startsAtCut: false,
  endsAtCut: true,
});

assert.strictEqual(findNextPlayablePiece(25, segments, 8, 30, p4!.endsAtCut), null);
// Starting inside a silence jumps directly to the next playable segment
const pJump = findNextPlayablePiece(19.5, segments, 8, 30, false);
assert.deepStrictEqual(pJump, {
  mediaStart: 22,
  mediaEnd: 24,
  chunkIndex: 2,
  startsAtCut: true,
  endsAtCut: false,
});
console.log("✓ findNextPlayablePiece splits chunks seamlessly and marks silence cuts accurately");

// 3. parseWavPCM with odd-sized JUNK chunk
function makeTestWav(audioFormat: number, extraBytes: number[]): ArrayBuffer {
  const paddedExtra = extraBytes.length % 2 === 1 ? [...extraBytes, 0] : extraBytes;
  const pcmLen = 8; // 4 frames of 16-bit mono
  const totalLen = 12 + 8 + 16 + (extraBytes.length > 0 ? 8 + paddedExtra.length : 0) + 8 + pcmLen;
  const buf = new ArrayBuffer(totalLen);
  const view = new DataView(buf);
  const u8 = new Uint8Array(buf);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) u8[off + i] = s.charCodeAt(i);
  };
  let off = 0;
  writeStr(off, "RIFF");
  view.setUint32(4, totalLen - 8, true);
  writeStr(8, "WAVE");
  off = 12;
  writeStr(off, "fmt ");
  view.setUint32(off + 4, 16, true);
  view.setUint16(off + 8, audioFormat, true);
  view.setUint16(off + 10, 1, true);
  view.setUint32(off + 12, 48000, true);
  view.setUint32(off + 16, 96000, true);
  view.setUint16(off + 20, 2, true);
  view.setUint16(off + 22, 16, true);
  off += 24;
  if (extraBytes.length > 0) {
    writeStr(off, "JUNK");
    view.setUint32(off + 4, extraBytes.length, true);
    u8.set(paddedExtra, off + 8);
    off += 8 + paddedExtra.length;
  }
  writeStr(off, "data");
  view.setUint32(off + 4, pcmLen, true);
  return buf;
}

const wavBuf = makeTestWav(1, [1, 2, 3]); // odd-length JUNK chunk
const parsed = parseWavPCM(wavBuf);
assert.deepStrictEqual(parsed, {
  audioFormat: 1,
  numChannels: 1,
  sampleRate: 48000,
  bitsPerSample: 16,
  dataOffset: 12 + 24 + 12 + 8,
  dataSize: 8,
});
assert.strictEqual(parseWavPCM(makeTestWav(6, [])), null); // unsupported A-law
console.log("✓ parseWavPCM parses PCM with odd JUNK chunks and rejects unsupported formats");

// 4. buildChunkSliceUrl
const slicedUrl = buildChunkSliceUrl(
  "http://localhost:51234/render_clip?file=test%20clip.wav&start=10&end=25&token=abc",
  8,
  16
);
assert.ok(slicedUrl !== null);
const parsedSliced = new URL(slicedUrl!);
assert.strictEqual(parsedSliced.searchParams.get("file"), "test clip.wav");
assert.strictEqual(parsedSliced.searchParams.get("token"), "abc");
assert.strictEqual(Number(parsedSliced.searchParams.get("start")), 18);
assert.strictEqual(Number(parsedSliced.searchParams.get("end")), 25); // clamped to clipEnd=25
assert.strictEqual(buildChunkSliceUrl("http://localhost:51234/foo.wav", 0, 8), null);
console.log("✓ buildChunkSliceUrl computes offsets, clamps to clipEnd, and preserves params");
