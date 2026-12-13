package main

import (
	"encoding/json"
	"fmt"
	"log"
	"math"
	"os"
	"sort"
)

const floatEpsilon = 1e-9

func MergeIntervals(intervals []SilenceInterval) []SilenceInterval {
	if len(intervals) == 0 {
		return []SilenceInterval{}
	}

	sortedIntervals := make([]SilenceInterval, len(intervals))
	copy(sortedIntervals, intervals)
	sort.Slice(sortedIntervals, func(i, j int) bool {
		return sortedIntervals[i].Start < sortedIntervals[j].Start
	})

	merged := []SilenceInterval{}
	if len(sortedIntervals) == 0 {
		return merged
	}

	currentInterval := sortedIntervals[0]
	for i := 1; i < len(sortedIntervals); i++ {
		nextInterval := sortedIntervals[i]
		if nextInterval.Start <= currentInterval.End+floatEpsilon {
			currentInterval.End = math.Max(currentInterval.End, nextInterval.End)
		} else {
			merged = append(merged, currentInterval)
			currentInterval = nextInterval
		}
	}

	merged = append(merged, currentInterval)
	return merged
}

func MapSourceToTimeline(sourceFrameTime float64, clipData ClipData) float64 {
	timelineOffset := clipData.StartFrame - clipData.SourceStartFrame
	return sourceFrameTime + timelineOffset
}

func round(f float64) int64 {
	return int64(math.Round(f))
}

func sourceFramesForTimelineDuration(tlDur int64, sourceFPS, timelineFPS float64) int64 {
	if tlDur <= 0 {
		return 0
	}
	n := int64(math.Ceil(float64(tlDur)*sourceFPS/timelineFPS - floatEpsilon))
	if n < 1 {
		n = 1
	}
	return n
}

func deliverableTimelineDuration(srcDur int64, sourceFPS, timelineFPS float64) int64 {
	if srcDur <= 0 {
		return 0
	}
	n := int64(math.Floor(float64(srcDur)*timelineFPS/sourceFPS + floatEpsilon))
	if n < 1 {
		n = 1
	}
	return n
}

func defaultUncutEditInstruction(item *TimelineItem, timelineFPS float64) []EditInstruction {
	itemFPS := item.SourceFPS
	if itemFPS <= floatEpsilon {
		itemFPS = timelineFPS
	}
	srcToTlRatio := itemFPS / timelineFPS
	tlStart := round(item.StartFrame)
	tlEnd := round(item.EndFrame)
	tlDur := tlEnd - tlStart
	if tlDur <= 0 {
		return []EditInstruction{}
	}
	srcStart := round(item.SourceStartFrame * srcToTlRatio)
	srcEnd := round(item.SourceEndFrame * srcToTlRatio)
	minSrc := sourceFramesForTimelineDuration(tlDur, itemFPS, timelineFPS)
	if srcEnd-srcStart < minSrc {
		srcEnd = srcStart + minSrc
	}
	return []EditInstruction{
		{
			SourceStartFrame: float64(srcStart),
			SourceEndFrame:   float64(srcEnd),
			StartFrame:       float64(tlStart),
			EndFrame:         float64(tlEnd),
			Enabled:          true,
		},
	}
}

func CreateEditsWithOptionalSilence(
	clipData ClipData,
	silences []SilenceInterval,
	sourceFPS float64,
	timelineFPS float64,
	keepSilenceSegments bool,
) []EditInstruction {
	const eps = floatEpsilon
	frameRateRatio := timelineFPS / sourceFPS
	clipStartInt := round(clipData.StartFrame)
	clipSrcStartInt := round(clipData.SourceStartFrame)
	clipSrcEndInt := round(clipData.SourceEndFrame)

	// Cull & clip silences
	var relevant []SilenceInterval
	for _, s := range silences {
		if s.Start < clipData.SourceEndFrame+eps && s.End > clipData.SourceStartFrame-eps {
			start := math.Max(clipData.SourceStartFrame, s.Start)
			end := math.Min(clipData.SourceEndFrame, s.End)
			if end > start+eps {
				relevant = append(relevant, SilenceInterval{Start: start, End: end})
			}
		}
	}
	merged := MergeIntervals(relevant)

	if len(merged) == 0 {
		tlStart := round(clipData.StartFrame)
		tlEnd := round(clipData.EndFrame)
		tlDur := tlEnd - tlStart
		if tlDur <= 0 {
			return []EditInstruction{}
		}
		srcEnd := clipSrcEndInt
		minSrc := sourceFramesForTimelineDuration(tlDur, sourceFPS, timelineFPS)
		if srcEnd-clipSrcStartInt < minSrc {
			srcEnd = clipSrcStartInt + minSrc
		}
		return []EditInstruction{{
			SourceStartFrame: float64(clipSrcStartInt),
			SourceEndFrame:   float64(srcEnd),
			StartFrame:       float64(tlStart),
			EndFrame:         float64(tlEnd),
			Enabled:          true,
		}}
	}

	var edits []EditInstruction

	sourceCursorF := clipData.SourceStartFrame
	timelineCursorF := clipData.StartFrame

	// Emits an edit with exact integer timeline and native source frame boundaries.
	emitEdit := func(srcStart, srcEnd float64, tlStart, tlEnd int64, enabled bool) {
		timelineDurationFrames := tlEnd - tlStart
		if timelineDurationFrames <= 0 {
			return
		}

		srcStartInt := round(srcStart)
		if srcStartInt < clipSrcStartInt {
			srcStartInt = clipSrcStartInt
		}
		if srcStartInt >= clipSrcEndInt {
			return
		}

		minSourceDuration := sourceFramesForTimelineDuration(timelineDurationFrames, sourceFPS, timelineFPS)
		srcEndInt := round(srcEnd)
		if srcEndInt-srcStartInt < minSourceDuration {
			srcEndInt = srcStartInt + minSourceDuration
		}
		if srcEndInt > clipSrcEndInt {
			srcEndInt = clipSrcEndInt
			availSrc := srcEndInt - srcStartInt
			if availSrc <= 0 {
				return
			}
			maxDeliverableTL := deliverableTimelineDuration(availSrc, sourceFPS, timelineFPS)
			if timelineDurationFrames > maxDeliverableTL {
				tlEnd = tlStart + maxDeliverableTL
			}
		}
		if tlEnd <= tlStart || srcEndInt <= srcStartInt {
			return
		}

		edits = append(edits, EditInstruction{
			SourceStartFrame: float64(srcStartInt),
			SourceEndFrame:   float64(srcEndInt),
			StartFrame:       float64(tlStart),
			EndFrame:         float64(tlEnd),
			Enabled:          enabled,
		})
	}

	for _, sil := range merged {
		// --- Process Sound Segment ---
		soundSourceDuration := sil.Start - sourceCursorF
		if soundSourceDuration > eps {
			soundTimelineDuration := soundSourceDuration * frameRateRatio
			startFrame := round(timelineCursorF)
			nextClipStartFrame := round(timelineCursorF + soundTimelineDuration)
			durationInFrames := nextClipStartFrame - startFrame
			endFrame := startFrame + durationInFrames

			if durationInFrames > 0 {
				timelineRoundingOffset := float64(startFrame) - timelineCursorF
				sourceRoundingOffset := timelineRoundingOffset / frameRateRatio

				sourceStart := sourceCursorF + sourceRoundingOffset
				sourceEnd := sil.Start
				if sourceEnd > clipData.SourceEndFrame {
					sourceEnd = clipData.SourceEndFrame
				}

				emitEdit(sourceStart, sourceEnd, startFrame, endFrame, true)
			}
			timelineCursorF += soundTimelineDuration
		}

		// --- Process Silence Segment ---
		// This block is only entered if keepSilenceSegments is true.
		// If false, the timeline cursor does NOT advance, creating the cut.
		silenceSourceDuration := sil.End - sil.Start
		if silenceSourceDuration > eps && keepSilenceSegments {
			silenceTimelineDuration := silenceSourceDuration * frameRateRatio

			startFrame := round(timelineCursorF)
			nextClipStartFrame := round(timelineCursorF + silenceTimelineDuration)
			durationInFrames := nextClipStartFrame - startFrame
			endFrame := startFrame + durationInFrames

			if durationInFrames > 0 {
				timelineRoundingOffset := float64(startFrame) - timelineCursorF
				sourceRoundingOffset := timelineRoundingOffset / frameRateRatio
				sourceStart := sil.Start + sourceRoundingOffset
				sourceEnd := sil.End
				emitEdit(sourceStart, sourceEnd, startFrame, endFrame, false)
			}
			timelineCursorF += silenceTimelineDuration
		}
		sourceCursorF = sil.End
	}

	// --- Process Final Segment ---
	finalSoundSourceDuration := clipData.SourceEndFrame - sourceCursorF
	if finalSoundSourceDuration > eps {
		startFrame := round(timelineCursorF)
		var endFrame int64
		if keepSilenceSegments {
			endFrame = round(clipData.EndFrame)
		} else {
			finalTimelineDuration := finalSoundSourceDuration * frameRateRatio
			endFrame = round(timelineCursorF + finalTimelineDuration)
		}

		if endFrame > startFrame {
			timelineRoundingOffset := float64(startFrame) - timelineCursorF
			sourceRoundingOffset := timelineRoundingOffset / frameRateRatio
			sourceStart := sourceCursorF + sourceRoundingOffset
			sourceEnd := clipData.SourceEndFrame
			emitEdit(sourceStart, sourceEnd, startFrame, endFrame, true)
		}
	}

	// Final Continuity Pass: guarantee zero timeline gaps and Resolve-deliverable durations.
	if keepSilenceSegments {
		if len(edits) > 0 {
			for i := range edits {
				tlOffset := int64(edits[i].StartFrame) - clipStartInt
				srcStart := clipSrcStartInt + round(float64(tlOffset)*sourceFPS/timelineFPS)
				if srcStart < clipSrcStartInt {
					srcStart = clipSrcStartInt
				}
				if srcStart > clipSrcEndInt-1 {
					srcStart = clipSrcEndInt - 1
				}
				edits[i].SourceStartFrame = float64(srcStart)
			}
			for i := 0; i < len(edits)-1; i++ {
				edits[i].EndFrame = edits[i+1].StartFrame
				tlDur := int64(edits[i].EndFrame - edits[i].StartFrame)
				minSrc := sourceFramesForTimelineDuration(tlDur, sourceFPS, timelineFPS)
				curSrcStart := int64(edits[i].SourceStartFrame)
				nextSrcStart := int64(edits[i+1].SourceStartFrame)
				srcEnd := nextSrcStart
				if srcEnd-curSrcStart < minSrc {
					srcEnd = curSrcStart + minSrc
				}
				if srcEnd > clipSrcEndInt {
					srcEnd = clipSrcEndInt
				}
				edits[i].SourceEndFrame = float64(srcEnd)
			}
			last := &edits[len(edits)-1]
			last.SourceEndFrame = float64(clipSrcEndInt)
			avail := int64(last.SourceEndFrame - last.SourceStartFrame)
			if avail > 0 {
				maxTL := deliverableTimelineDuration(avail, sourceFPS, timelineFPS)
				if int64(last.EndFrame-last.StartFrame) > maxTL {
					last.EndFrame = last.StartFrame + float64(maxTL)
				}
			}
			filtered := edits[:0]
			for _, e := range edits {
				if e.EndFrame > e.StartFrame && e.SourceEndFrame > e.SourceStartFrame {
					filtered = append(filtered, e)
				}
			}
			edits = filtered
		}
	} else {
		cursor := round(clipData.StartFrame)
		for i := range edits {
			tlDur := int64(edits[i].EndFrame - edits[i].StartFrame)
			edits[i].StartFrame = float64(cursor)
			edits[i].EndFrame = float64(cursor + tlDur)
			cursor += tlDur
		}
	}

	return edits
}

func (a *App) CalculateAndStoreEditsForTimeline(
	projectData ProjectDataPayload,
	keepSilenceSegments bool,
	allClipSilencesMap map[string][]SilencePeriod,
) (ProjectDataPayload, error) {

	if len(projectData.Timeline.AudioTrackItems) == 0 {
		log.Println("CalculateAndStoreEditsForTimeline: No audio track items to process.")
		return projectData, nil
	}

	timelineFPS := projectData.Timeline.FPS
	projectFPS := projectData.Timeline.ProjectFPS // Use ProjectFPS as the source rate
	if timelineFPS <= floatEpsilon || projectFPS <= floatEpsilon {
		return projectData, fmt.Errorf("invalid FPS values: timeline=%.2f, project=%.2f", timelineFPS, projectFPS)
	}

	for i := range projectData.Timeline.AudioTrackItems {
		item := &projectData.Timeline.AudioTrackItems[i]
		itemFPS := item.SourceFPS
		if itemFPS <= floatEpsilon {
			itemFPS = timelineFPS
		}
		// Ratio to convert source frames FROM timeline domain TO project domain for processing.
		sourceToTimelineFpsRatio := itemFPS / timelineFPS
		itemSpecificSilencesInSeconds, silencesFound := allClipSilencesMap[item.ID]
		if !silencesFound {
			if len(item.EditInstructions) == 0 {
				item.EditInstructions = defaultUncutEditInstruction(item, timelineFPS)
			}
			continue
		}

		var frameBasedSilences []SilenceInterval
		if len(itemSpecificSilencesInSeconds) > 0 {
			for _, silenceInSec := range itemSpecificSilencesInSeconds {
				startFrame := silenceInSec.Start * itemFPS
				endFrame := silenceInSec.End * itemFPS
				if endFrame > startFrame+floatEpsilon {
					frameBasedSilences = append(frameBasedSilences, SilenceInterval{Start: startFrame, End: endFrame})
				}
			}
		}

		clipDataItem := ClipData{
			SourceStartFrame: item.SourceStartFrame * sourceToTimelineFpsRatio,
			SourceEndFrame:   item.SourceEndFrame * sourceToTimelineFpsRatio,
			// Timeline placement frames remain in the TIMELINE domain.
			StartFrame: item.StartFrame,
			EndFrame:   item.EndFrame,
		}

		editInstructions := CreateEditsWithOptionalSilence(clipDataItem, frameBasedSilences, itemFPS, timelineFPS, keepSilenceSegments)
		// NO MORE CONVERSIONS. The returned source frames are already in the
		// correct project FPS domain, which is what the Python script expects.
		item.EditInstructions = editInstructions
	}

	if os.Getenv("HUSHCUT_DEBUG_JSON") == "1" {
		debug_path := "debug_project_data_from_go.json"
		jsonString, err := json.MarshalIndent(projectData, "", " ")
		if err != nil {
			log.Println("Error marshaling project data to JSON:", err)
			return projectData, err
		}
		os.WriteFile(debug_path, jsonString, 0644)
	}
	return projectData, nil
}
