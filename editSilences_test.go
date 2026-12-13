package main

import (
	"math"
	"testing"
)

func TestCreateEditsWithOptionalSilence_FinalSegmentKeptWhenRemovingSilence(t *testing.T) {
	// 60 fps clip of 1000 frames (approx 16.6 seconds)
	// Silences at:
	// 100..200
	// 500..600
	// After 600, sound continues until 1000.
	clip := ClipData{
		SourceStartFrame: 0,
		SourceEndFrame:   1000,
		StartFrame:       0,
		EndFrame:         1000,
	}
	silences := []SilenceInterval{
		{Start: 100, End: 200},
		{Start: 500, End: 600},
	}

	fps := 60.0
	edits := CreateEditsWithOptionalSilence(clip, silences, fps, fps, false)

	// Should have 3 sound segments:
	// Segment 1: 0..100
	// Segment 2: 200..500
	// Segment 3: 600..1000 (THIS MUST NOT BE DROPPED!)
	if len(edits) != 3 {
		t.Fatalf("Expected 3 edits when removing silences, got %d", len(edits))
	}

	// Verify timeline contiguity (no black gaps)
	for i := 0; i < len(edits)-1; i++ {
		if edits[i+1].StartFrame != edits[i].EndFrame {
			t.Errorf("Timeline gap between edit %d and %d: end=%.2f, next start=%.2f",
				i, i+1, edits[i].EndFrame, edits[i+1].StartFrame)
		}
	}

	// Verify the last edit covers up to clip end
	lastEdit := edits[len(edits)-1]
	if math.Abs(lastEdit.SourceEndFrame-clip.SourceEndFrame) > 1.0 {
		t.Errorf("Expected last edit SourceEndFrame near %.2f, got %.2f",
			clip.SourceEndFrame, lastEdit.SourceEndFrame)
	}
}

func TestCreateEditsWithOptionalSilence_PreserveSilencesContiguity(t *testing.T) {
	clip := ClipData{
		SourceStartFrame: 0,
		SourceEndFrame:   1000,
		StartFrame:       0,
		EndFrame:         1000,
	}
	silences := []SilenceInterval{
		{Start: 100, End: 200},
		{Start: 500, End: 600},
	}

	fps := 60.0
	edits := CreateEditsWithOptionalSilence(clip, silences, fps, fps, true)

	// Should have 5 segments alternating sound and silence:
	// 1: Sound (0..100)
	// 2: Silence (100..200)
	// 3: Sound (200..500)
	// 4: Silence (500..600)
	// 5: Sound (600..1000)
	if len(edits) != 5 {
		t.Fatalf("Expected 5 edits in preserve silences mode, got %d", len(edits))
	}

	// Check total timeline duration matches original clip
	if edits[0].StartFrame != clip.StartFrame {
		t.Errorf("First startFrame = %.2f, expected %.2f", edits[0].StartFrame, clip.StartFrame)
	}
	if edits[len(edits)-1].EndFrame != clip.EndFrame {
		t.Errorf("Last endFrame = %.2f, expected %.2f", edits[len(edits)-1].EndFrame, clip.EndFrame)
	}

	// Check through-edit requirement: adjacent source frames must match exactly!
	for i := 0; i < len(edits)-1; i++ {
		if edits[i+1].StartFrame != edits[i].EndFrame {
			t.Errorf("Timeline gap between edit %d and %d: end=%.2f, next start=%.2f",
				i, i+1, edits[i].EndFrame, edits[i+1].StartFrame)
		}
		if edits[i+1].SourceStartFrame != edits[i].SourceEndFrame {
			t.Errorf("Source frames not adjacent between edit %d and %d: end=%.6f, next start=%.6f (diff=%.6f)",
				i, i+1, edits[i].SourceEndFrame, edits[i+1].SourceStartFrame,
				edits[i+1].SourceStartFrame-edits[i].SourceEndFrame)
		}
	}
}

func TestCreateEditsWithOptionalSilence_MismatchedFramerate_NoGaps(t *testing.T) {
	// Source is 59.94 fps, Timeline is 24.0 fps
	sourceFPS := 59.94
	timelineFPS := 24.0

	// 10 seconds of source media = 599.4 source frames, 240 timeline frames
	clip := ClipData{
		SourceStartFrame: 0,
		SourceEndFrame:   599.4,
		StartFrame:       0,
		EndFrame:         240,
	}

	silences := []SilenceInterval{
		{Start: 59.94, End: 119.88},  // 1s to 2s
		{Start: 239.76, End: 359.64}, // 4s to 6s
	}

	for _, keepSilence := range []bool{false, true} {
		edits := CreateEditsWithOptionalSilence(clip, silences, sourceFPS, timelineFPS, keepSilence)

		if len(edits) == 0 {
			t.Fatalf("keepSilence=%v: expected edits, got 0", keepSilence)
		}

		// Verify zero timeline gaps between all edits
		for i := 0; i < len(edits)-1; i++ {
			if edits[i+1].StartFrame != edits[i].EndFrame {
				t.Errorf("keepSilence=%v: Timeline gap between edit %d and %d: end=%.2f, next start=%.2f",
					keepSilence, i, i+1, edits[i].EndFrame, edits[i+1].StartFrame)
			}
		}

		// Verify every edit has positive duration
		for i, edit := range edits {
			tlDur := edit.EndFrame - edit.StartFrame
			srcDur := edit.SourceEndFrame - edit.SourceStartFrame
			if tlDur <= 0 {
				t.Errorf("keepSilence=%v: Edit %d has non-positive timeline duration %.2f", keepSilence, i, tlDur)
			}
			if srcDur <= 0 {
				t.Errorf("keepSilence=%v: Edit %d has non-positive source duration %.2f", keepSilence, i, srcDur)
			}
		}
	}
}

func TestCalculateAndStoreEditsForTimeline_MultiTrack_PreserveSilencesAndUnlinked(t *testing.T) {
	app := &App{}

	// Setup a timeline with:
	// - 1 Video item (linked group 1)
	// - 1 Audio item (linked group 1)
	// - 2 Audio items unlinked (link_group_id == nil)
	linkGroup1 := 1
	pd := ProjectDataPayload{
		Timeline: Timeline{
			Name:       "Test Timeline",
			FPS:        60.0,
			ProjectFPS: 60.0,
			VideoTrackItems: []TimelineItem{
				{
					ID:               "v1_item",
					Name:             "camera.mov",
					TrackIndex:       1,
					TrackType:        "video",
					StartFrame:       1000,
					EndFrame:         3000,
					SourceStartFrame: 0,
					SourceEndFrame:   2000,
					SourceFPS:        60.0,
					LinkGroupID:      &linkGroup1,
				},
			},
			AudioTrackItems: []TimelineItem{
				{
					ID:               "a1_linked",
					Name:             "camera.mov",
					TrackIndex:       1,
					TrackType:        "audio",
					StartFrame:       1000,
					EndFrame:         3000,
					SourceStartFrame: 0,
					SourceEndFrame:   2000,
					SourceFPS:        60.0,
					LinkGroupID:      &linkGroup1,
				},
				{
					ID:               "a2_unlinked",
					Name:             "mic1.wav",
					TrackIndex:       2,
					TrackType:        "audio",
					StartFrame:       1000,
					EndFrame:         3000,
					SourceStartFrame: 0,
					SourceEndFrame:   2000,
					SourceFPS:        60.0,
					LinkGroupID:      nil, // unlinked
				},
				{
					ID:               "a3_unlinked",
					Name:             "mic2.wav",
					TrackIndex:       3,
					TrackType:        "audio",
					StartFrame:       1000,
					EndFrame:         3000,
					SourceStartFrame: 0,
					SourceEndFrame:   2000,
					SourceFPS:        60.0,
					LinkGroupID:      nil, // unlinked
				},
			},
		},
	}

	silencesMap := map[string][]SilencePeriod{
		"a1_linked": {
			{Start: 2.0, End: 5.0},   // 120 frames to 300 frames
			{Start: 10.0, End: 15.0}, // 600 frames to 900 frames
		},
		"a2_unlinked": {
			{Start: 4.0, End: 8.0}, // 240 frames to 480 frames
		},
	}

	// 1. TEST PRESERVE SILENCES MODE
	resPreserve, err := app.CalculateAndStoreEditsForTimeline(pd, true, silencesMap)
	if err != nil {
		t.Fatalf("CalculateAndStoreEditsForTimeline failed: %v", err)
	}

	// Unlinked items must STAY unlinked (nil)
	if resPreserve.Timeline.AudioTrackItems[1].LinkGroupID != nil {
		t.Errorf("Expected a2_unlinked LinkGroupID to be nil, got %v", *resPreserve.Timeline.AudioTrackItems[1].LinkGroupID)
	}
	if resPreserve.Timeline.AudioTrackItems[2].LinkGroupID != nil {
		t.Errorf("Expected a3_unlinked LinkGroupID to be nil, got %v", *resPreserve.Timeline.AudioTrackItems[2].LinkGroupID)
	}

	// Linked item must keep its group ID
	if resPreserve.Timeline.AudioTrackItems[0].LinkGroupID == nil || *resPreserve.Timeline.AudioTrackItems[0].LinkGroupID != 1 {
		t.Errorf("Expected a1_linked LinkGroupID to be 1, got %v", resPreserve.Timeline.AudioTrackItems[0].LinkGroupID)
	}

	// Verify a1_linked edits in preserve mode
	a1Edits := resPreserve.Timeline.AudioTrackItems[0].EditInstructions
	if len(a1Edits) != 5 {
		t.Fatalf("Expected 5 edits for a1_linked in preserve mode, got %d", len(a1Edits))
	}

	// Check timeline contiguity (zero gaps) AND through-edit adjacent source frames
	for i := 0; i < len(a1Edits)-1; i++ {
		if a1Edits[i+1].StartFrame != a1Edits[i].EndFrame {
			t.Errorf("Timeline gap at edit %d: end=%.2f, next start=%.2f", i, a1Edits[i].EndFrame, a1Edits[i+1].StartFrame)
		}
		if a1Edits[i+1].SourceStartFrame != a1Edits[i].SourceEndFrame {
			t.Errorf("Source frames not adjacent at edit %d: end=%.6f, next start=%.6f",
				i, a1Edits[i].SourceEndFrame, a1Edits[i+1].SourceStartFrame)
		}
	}

	// Check total timeline duration preserved
	origDur := pd.Timeline.AudioTrackItems[0].EndFrame - pd.Timeline.AudioTrackItems[0].StartFrame
	totalDur := a1Edits[len(a1Edits)-1].EndFrame - a1Edits[0].StartFrame
	if math.Abs(totalDur-origDur) > 0.01 {
		t.Errorf("Preserve mode duration mismatch: expected %.2f, got %.2f", origDur, totalDur)
	}

	// Check Enabled flags alternate between true (sound) and false (silence)
	expectedEnabled := []bool{true, false, true, false, true}
	for i, edit := range a1Edits {
		if edit.Enabled != expectedEnabled[i] {
			t.Errorf("Edit %d enabled expected %v, got %v", i, expectedEnabled[i], edit.Enabled)
		}
	}

	// 2. TEST NORMAL MODE (SILENCES REMOVED)
	resNormal, err := app.CalculateAndStoreEditsForTimeline(pd, false, silencesMap)
	if err != nil {
		t.Fatalf("CalculateAndStoreEditsForTimeline (normal) failed: %v", err)
	}

	a1NormalEdits := resNormal.Timeline.AudioTrackItems[0].EditInstructions
	if len(a1NormalEdits) != 3 {
		t.Fatalf("Expected 3 sound edits in normal mode, got %d", len(a1NormalEdits))
	}

	// In normal mode: zero timeline gaps between remaining clips
	for i := 0; i < len(a1NormalEdits)-1; i++ {
		if a1NormalEdits[i+1].StartFrame != a1NormalEdits[i].EndFrame {
			t.Errorf("Normal mode timeline gap at edit %d: end=%.2f, next start=%.2f",
				i, a1NormalEdits[i].EndFrame, a1NormalEdits[i+1].StartFrame)
		}
	}

	// All normal mode edits must be Enabled=true
	for i, edit := range a1NormalEdits {
		if !edit.Enabled {
			t.Errorf("Normal mode edit %d should be enabled, got false", i)
		}
	}

	// Duration should be shorter than original by the silence durations
	normalDur := a1NormalEdits[len(a1NormalEdits)-1].EndFrame - a1NormalEdits[0].StartFrame
	if normalDur >= origDur {
		t.Errorf("Normal mode duration should be less than original (%.2f), got %.2f", origDur, normalDur)
	}
}

func TestCalculateAndStoreEditsForTimeline_MixedFPSMatrixAndUncutNativeScaling(t *testing.T) {
	app := &App{}
	sourceRates := []float64{23.976, 24.0, 25.0, 29.97, 50.0, 59.94, 60.0}
	timelineRates := []float64{24.0, 25.0, 30.0, 60.0}

	for _, tlFPS := range timelineRates {
		for _, srcFPS := range sourceRates {
			for _, keepSilence := range []bool{false, true} {
				// 12 second clip starting at 2.0s into source and 100 timeline frames in
				tlDur := 12.0 * tlFPS
				srcOffsetInTL := 2.0 * tlFPS
				pd := ProjectDataPayload{
					Timeline: Timeline{
						Name:       "Matrix",
						FPS:        tlFPS,
						ProjectFPS: tlFPS,
						AudioTrackItems: []TimelineItem{
							{
								ID:               "cut_item",
								Name:             "clip.mov",
								TrackIndex:       1,
								TrackType:        "audio",
								StartFrame:       100.0,
								EndFrame:         100.0 + tlDur,
								SourceStartFrame: srcOffsetInTL,
								SourceEndFrame:   srcOffsetInTL + tlDur,
								SourceFPS:        srcFPS,
							},
							{
								ID:               "uncut_item",
								Name:             "uncut.mov",
								TrackIndex:       1,
								TrackType:        "audio",
								StartFrame:       100.0 + tlDur,
								EndFrame:         100.0 + 2*tlDur,
								SourceStartFrame: srcOffsetInTL,
								SourceEndFrame:   srcOffsetInTL + tlDur,
								SourceFPS:        srcFPS,
							},
						},
					},
				}

				// Dense 1-frame to 15-frame cuts + longer segments
				silences := map[string][]SilencePeriod{
					"cut_item": {
						{Start: 2.0 + 1.0/tlFPS, End: 2.25},
						{Start: 2.25 + 2.0/tlFPS, End: 2.60},
						{Start: 2.60 + 3.0/tlFPS, End: 3.10},
						{Start: 3.10 + 1.0/tlFPS, End: 4.00},
						{Start: 5.50, End: 8.00},
					},
				}

				res, err := app.CalculateAndStoreEditsForTimeline(pd, keepSilence, silences)
				if err != nil {
					t.Fatalf("tlFPS=%.3f srcFPS=%.3f keep=%v err=%v", tlFPS, srcFPS, keepSilence, err)
				}

				// Check uncut item got native FPS integer source coordinates
				uncutEdits := res.Timeline.AudioTrackItems[1].EditInstructions
				if len(uncutEdits) != 1 {
					t.Fatalf("tlFPS=%.3f srcFPS=%.3f uncut len=%d", tlFPS, srcFPS, len(uncutEdits))
				}
				expectedUncutSrcStart := float64(round(srcOffsetInTL * (srcFPS / tlFPS)))
				if uncutEdits[0].SourceStartFrame != expectedUncutSrcStart {
					t.Errorf("tlFPS=%.3f srcFPS=%.3f uncut SourceStartFrame=%.2f != %.2f",
						tlFPS, srcFPS, uncutEdits[0].SourceStartFrame, expectedUncutSrcStart)
				}

				// Check cut item invariants
				edits := res.Timeline.AudioTrackItems[0].EditInstructions
				if len(edits) < 4 {
					t.Fatalf("tlFPS=%.3f srcFPS=%.3f keep=%v expected >=4 edits, got %d", tlFPS, srcFPS, keepSilence, len(edits))
				}

				clipSrcEndInt := round((srcOffsetInTL + tlDur) * (srcFPS / tlFPS))
				isIntRatio := math.Abs(srcFPS/tlFPS-math.Round(srcFPS/tlFPS)) < 1e-6
				for i, e := range edits {
					for _, v := range []float64{e.StartFrame, e.EndFrame, e.SourceStartFrame, e.SourceEndFrame} {
						if v != math.Trunc(v) {
							t.Errorf("tlFPS=%.3f srcFPS=%.3f edit %d has non-integer frame %.6f", tlFPS, srcFPS, i, v)
						}
					}
					if e.SourceEndFrame > float64(clipSrcEndInt) {
						t.Errorf("tlFPS=%.3f srcFPS=%.3f edit %d overflows sourceEnd %.1f > %d",
							tlFPS, srcFPS, i, e.SourceEndFrame, clipSrcEndInt)
					}
					eTLDur := int64(e.EndFrame - e.StartFrame)
					eSrcDur := int64(e.SourceEndFrame - e.SourceStartFrame)
					if eTLDur <= 0 || eSrcDur <= 0 {
						t.Errorf("tlFPS=%.3f srcFPS=%.3f edit %d non-positive dur tl=%d src=%d", tlFPS, srcFPS, i, eTLDur, eSrcDur)
					}
					deliverable := deliverableTimelineDuration(eSrcDur, srcFPS, tlFPS)
					if srcFPS >= tlFPS && deliverable != eTLDur {
						t.Errorf("tlFPS=%.3f srcFPS=%.3f edit %d deliverable=%d != tlDur=%d",
							tlFPS, srcFPS, i, deliverable, eTLDur)
					} else if deliverable != eTLDur {
						t.Errorf("tlFPS=%.3f srcFPS=%.3f edit %d deliverable=%d != tlDur=%d (Resolve would place different duration!)",
							tlFPS, srcFPS, i, deliverable, eTLDur)
					}
					if i < len(edits)-1 {
						if edits[i+1].StartFrame != e.EndFrame {
							t.Errorf("tlFPS=%.3f srcFPS=%.3f gap between %d and %d: %.1f vs %.1f",
								tlFPS, srcFPS, i, i+1, e.EndFrame, edits[i+1].StartFrame)
						}
						if keepSilence {
							diff := math.Abs(edits[i+1].SourceStartFrame - e.SourceEndFrame)
							if isIntRatio && diff != 0 {
								t.Errorf("tlFPS=%.3f srcFPS=%.3f preserve source gap (int ratio) between %d and %d: %.1f vs %.1f",
									tlFPS, srcFPS, i, i+1, e.SourceEndFrame, edits[i+1].SourceStartFrame)
							} else if diff > 1.0 {
								t.Errorf("tlFPS=%.3f srcFPS=%.3f preserve source drift between %d and %d: %.1f vs %.1f",
									tlFPS, srcFPS, i, i+1, e.SourceEndFrame, edits[i+1].SourceStartFrame)
							}
						}
					}
				}
			}
		}
	}
}

func TestCreateEditsWithOptionalSilence_Dense2997To25PreserveSilenceNoOverflow(t *testing.T) {
	// Reproduces live DaVinci E2E Scenario 2 (clip_2997_2ch.mov: 29.97fps -> 25fps, 45 dense 1-5f cuts).
	// Previously, pushing edits[i+1].SourceStartFrame forward caused +13f cumulative drift overflowing 180.
	sourceFPS := 29.97
	timelineFPS := 25.0
	clipData := ClipData{
		StartFrame:       25.0,
		EndFrame:         175.0,
		SourceStartFrame: 0.0,
		SourceEndFrame:   180.0,
	}

	var silences []SilenceInterval
	cursor := 5.0
	for idx := 0; idx < 45 && cursor+4.0 < 175.0; idx++ {
		dur := float64(1 + (idx % 5))
		if idx%2 == 1 {
			silences = append(silences, SilenceInterval{
				Start: cursor,
				End:   cursor + dur,
			})
		}
		cursor += dur
	}

	edits := CreateEditsWithOptionalSilence(clipData, silences, sourceFPS, timelineFPS, true)
	if len(edits) < 40 {
		t.Fatalf("expected >= 40 edits for dense 1-5f preserve-silence cuts, got %d", len(edits))
	}

	if edits[0].StartFrame != 25.0 {
		t.Fatalf("expected first StartFrame=25, got %.1f", edits[0].StartFrame)
	}
	last := edits[len(edits)-1]
	if last.EndFrame != 175.0 {
		t.Fatalf("expected last EndFrame=175 (no dropped tail edits), got %.1f", last.EndFrame)
	}
	if last.SourceEndFrame != 180.0 {
		t.Fatalf("expected last SourceEndFrame=180, got %.1f", last.SourceEndFrame)
	}

	for i, e := range edits {
		if e.StartFrame >= e.EndFrame {
			t.Errorf("edit %d invalid timeline span [%.1f, %.1f)", i, e.StartFrame, e.EndFrame)
		}
		if e.SourceStartFrame < 0 || e.SourceEndFrame > 180.0 || e.SourceStartFrame >= e.SourceEndFrame {
			t.Errorf("edit %d invalid/overflow source span [%.1f, %.1f)", i, e.SourceStartFrame, e.SourceEndFrame)
		}
		tlDur := int64(e.EndFrame - e.StartFrame)
		srcDur := int64(e.SourceEndFrame - e.SourceStartFrame)
		if deliverableTimelineDuration(srcDur, sourceFPS, timelineFPS) != tlDur {
			t.Errorf("edit %d deliverable=%d != tlDur=%d", i, deliverableTimelineDuration(srcDur, sourceFPS, timelineFPS), tlDur)
		}
		if i < len(edits)-1 && edits[i+1].StartFrame != e.EndFrame {
			t.Errorf("timeline gap between %d and %d: %.1f vs %.1f", i, i+1, e.EndFrame, edits[i+1].StartFrame)
		}
	}
}

func TestCreateEditsWithOptionalSilence_FractionalFFmpegSilencesNoOvershoot(t *testing.T) {
	// Reproduces the exact bug observed with low minDuration on hushcut-test:
	// hundreds of fractional sub-frame FFmpeg silence timestamps at 25/23.976/24/29.97/50/59.94/60 fps
	// must NEVER produce source spans whose deliverable timeline duration exceeds (EndFrame - StartFrame).
	sourceRates := []float64{23.976, 24.0, 25.0, 29.97, 50.0, 59.94, 60.0}
	timelineRates := []float64{24.0, 25.0}

	for _, tlFPS := range timelineRates {
		for _, srcFPS := range sourceRates {
			// ~120 seconds of source media, placed at non-zero timeline offset
			tlDur := 120.0 * tlFPS
			srcDur := 120.0 * srcFPS
			clip := ClipData{
				StartFrame:       10524.0,
				EndFrame:         10524.0 + tlDur,
				SourceStartFrame: 0.0,
				SourceEndFrame:   srcDur,
			}

			// Generate 300 fractional silences simulating low minDuration (0.04s .. 0.19s)
			// with irrational/sub-frame boundaries in seconds -> fractional source frames.
			var silences []SilenceInterval
			tSec := 0.037
			for k := 0; k < 300 && tSec+0.25 < 119.5; k++ {
				soundSec := 0.073 + float64(k%7)*0.031
				silSec := 0.041 + float64(k%5)*0.029
				sStart := (tSec + soundSec) * srcFPS
				sEnd := (tSec + soundSec + silSec) * srcFPS
				silences = append(silences, SilenceInterval{Start: sStart, End: sEnd})
				tSec += soundSec + silSec
			}

			for _, keepSilence := range []bool{false, true} {
				edits := CreateEditsWithOptionalSilence(clip, silences, srcFPS, tlFPS, keepSilence)
				if len(edits) < 100 {
					t.Fatalf("tlFPS=%.2f srcFPS=%.3f keep=%v expected >=100 edits, got %d", tlFPS, srcFPS, keepSilence, len(edits))
				}

				for i, e := range edits {
					eTLDur := int64(e.EndFrame - e.StartFrame)
					eSrcDur := int64(e.SourceEndFrame - e.SourceStartFrame)
					if eTLDur <= 0 || eSrcDur <= 0 {
						t.Fatalf("tlFPS=%.2f srcFPS=%.3f keep=%v edit %d non-positive tl=%d src=%d", tlFPS, srcFPS, keepSilence, i, eTLDur, eSrcDur)
					}
					deliv := deliverableTimelineDuration(eSrcDur, srcFPS, tlFPS)
					if deliv != eTLDur {
						t.Fatalf("tlFPS=%.2f srcFPS=%.3f keep=%v edit %d: deliverable=%d != tlDur=%d (src=[%.0f..%.0f), tl=[%.0f..%.0f))",
							tlFPS, srcFPS, keepSilence, i, deliv, eTLDur, e.SourceStartFrame, e.SourceEndFrame, e.StartFrame, e.EndFrame)
					}
					if i < len(edits)-1 && edits[i+1].StartFrame != e.EndFrame {
						t.Fatalf("tlFPS=%.2f srcFPS=%.3f keep=%v gap/overlap between %d and %d: %.0f vs %.0f",
							tlFPS, srcFPS, keepSilence, i, i+1, e.EndFrame, edits[i+1].StartFrame)
					}
				}
			}
		}
	}
}
