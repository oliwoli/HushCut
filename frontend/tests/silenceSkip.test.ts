import assert from "node:assert";
import { findSilenceSkipTarget, type SilenceInterval } from "../src/lib/silenceSkip.ts";

console.log("Running silenceSkip unit tests...");

// 1. Empty / null / invalid inputs
assert.strictEqual(findSilenceSkipTarget(1.0, null, 0, 10), null);
assert.strictEqual(findSilenceSkipTarget(1.0, [], 0, 10), null);
assert.strictEqual(findSilenceSkipTarget(1.0, [{ start: 0, end: 5 }], 0, 0), null);
assert.strictEqual(findSilenceSkipTarget(-0.1, [{ start: 0, end: 5 }], 0, 10), null);
console.log("✓ Handles empty/null/invalid inputs");

// 2. Outside silence or within epsilon of end
const basic: SilenceInterval[] = [
  { start: 2.0, end: 4.0 },
  { start: 6.0, end: 8.0 },
];
assert.strictEqual(findSilenceSkipTarget(1.5, basic, 0, 10), null);
assert.strictEqual(findSilenceSkipTarget(3.995, basic, 0, 10), null); // within default 0.01s epsilon
assert.strictEqual(findSilenceSkipTarget(4.5, basic, 0, 10), null);
console.log("✓ Returns null outside silence or within epsilon of region end");

// 3. Single match with zero and non-zero clipStartOffset
const hitZero = findSilenceSkipTarget(2.5, basic, 0, 10);
assert.deepStrictEqual(hitZero, { targetTime: 4.005, regionEnd: 4.0 });

// Clip starts at 10s in source, so source [12, 14] is segment [2, 4]
const offsetSilences: SilenceInterval[] = [
  { start: 12.0, end: 14.0 },
  { start: 16.0, end: 18.0 },
];
const hitOffset = findSilenceSkipTarget(2.0, offsetSilences, 10.0, 10);
assert.deepStrictEqual(hitOffset, { targetTime: 4.005, regionEnd: 4.0 });
console.log("✓ Matches single silence with zero and non-zero clipStartOffset");

// 4. Adjacent silences within mergeGap (<= 0.02s) merge into a single jump
const adjacent: SilenceInterval[] = [
  { start: 1.0, end: 2.0 },
  { start: 2.015, end: 3.5 },
  { start: 3.52, end: 4.0 },
  { start: 5.0, end: 6.0 },
];
const hitMerged = findSilenceSkipTarget(1.2, adjacent, 0, 10);
assert.deepStrictEqual(hitMerged, { targetTime: 4.005, regionEnd: 4.0 });
console.log("✓ Merges back-to-back silences within mergeGap");

// 5. Silence extending past segmentDuration clamps cleanly
const tail: SilenceInterval[] = [{ start: 8.0, end: 15.0 }];
const hitClamped = findSilenceSkipTarget(8.5, tail, 0, 10.0);
assert.deepStrictEqual(hitClamped, { targetTime: 10.0, regionEnd: 10.0 });
console.log("✓ Clamps silence target to segmentDuration");

// 6. Large array (500 silences): first, middle, last, and gaps
const large: SilenceInterval[] = [];
for (let i = 0; i < 500; i++) {
  large.push({ start: i * 2 + 0.5, end: i * 2 + 1.5 });
}
assert.deepStrictEqual(findSilenceSkipTarget(0.7, large, 0, 1000), {
  targetTime: 1.505,
  regionEnd: 1.5,
});
assert.deepStrictEqual(findSilenceSkipTarget(500.8, large, 0, 1000), {
  targetTime: 501.505,
  regionEnd: 501.5,
});
assert.deepStrictEqual(findSilenceSkipTarget(998.6, large, 0, 1000), {
  targetTime: 999.505,
  regionEnd: 999.5,
});
assert.strictEqual(findSilenceSkipTarget(501.8, large, 0, 1000), null);
console.log("✓ Binary search handles 500 silences accurately");
