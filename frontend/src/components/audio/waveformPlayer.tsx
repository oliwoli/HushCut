import { AudioWaveformIcon, ChevronLeftIcon, ChevronRightIcon, EyeIcon, EyeOffIcon, FastForwardIcon, LoaderCircleIcon, PauseIcon, PlayIcon, RedoDotIcon, RotateCcwIcon, SkipForwardIcon } from "lucide-react";
import React, { useRef, useEffect, useState, useCallback, useMemo, memo } from "react";
import { createPortal } from "react-dom";
import { useDebounce } from "use-debounce";
import WaveSurfer, { WaveSurferOptions } from "wavesurfer.js";
import RegionsPlugin from "wavesurfer.js/dist/plugins/regions.js";
import Minimap from "wavesurfer.js/dist/plugins/minimap.js";

import { useClipParameter, useClipStore, useGlobalStore, usePlaybackStore, useTimecodeStore } from "@/stores/clipStore";

import { ActiveClip, SilencePeriod } from "@/types";
import { DisplayClip } from "@/lib/clipUtils";
import { useSilenceData } from "@/hooks/useSilenceData";
//import { frameToTimecode, secToFrames } from "@/lib/utils";

import Timecode, { FRAMERATE } from "smpte-timecode";

import { SetDavinciPlayhead } from "@wails/go/main/App";
import { dbToVisual, formatDuration, logPeakToVisual, secToFrames, type WaveformScale } from "@/lib/utils";
import { useUiStore } from "@/stores/uiStore";
import { useResizeObserver } from "@/hooks/hooks";
import { ZoomSlider } from "@/components/ui/zoomSlider";
import { useWaveformStore } from "@/stores/waveformStore";
import { useWaveformData } from "@/hooks/useWaveformData";
import { ChunkedWebAudioPlayer } from "@/lib/chunkedWebAudioPlayer";

function usePlaybackControls({
  wavesurfer,
  onPlayPause,
  onRateChange,
  onJumpToPreviousSilencePoint,
  onJumpToNextSilencePoint,
}: {
  wavesurfer: WaveSurfer | null;
  onPlayPause: () => void;
  onRateChange: (newRate: number) => void;
  onJumpToPreviousSilencePoint: () => void;
  onJumpToNextSilencePoint: () => void;
}) {
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // Ignore shortcuts if user is typing in an input field
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) {
        return;
      }

      const key = e.key.toLowerCase();

      switch (key) {
        // Play and Pause
        case 'k':
          e.preventDefault();
          onPlayPause();
          break;

        // Decrease/Increase Playback Speed
        case 'j':
        case 'l': {
          e.preventDefault();
          if (!wavesurfer) return;

          const currentRate = wavesurfer.getPlaybackRate();
          const step = 0.5;
          let newRate;

          if (key === 'j') {
            // Decrease speed, clamped at 0.25x
            newRate = Math.max(0.25, currentRate - step);
          } else { // 'l'
            // Increase speed, clamped at 4x
            if (currentRate == 0.25) newRate = 0.5;
            else {
              newRate = Math.min(3, currentRate + step);
            }
          }

          wavesurfer.setPlaybackRate(newRate, true); // `true` preserves pitch
          onRateChange(newRate); // Notify component of the change
          break;
        }
        case 'arrowup':
          e.preventDefault();
          onJumpToPreviousSilencePoint();
          break;
        case 'arrowdown':
          e.preventDefault();
          onJumpToNextSilencePoint();
          break;
        default:
          break;
      }
    };

    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [wavesurfer, onPlayPause, onRateChange, onJumpToPreviousSilencePoint, onJumpToNextSilencePoint]);
}

const formatAudioTime = (
  totalSeconds: number,
  frameRate: number,
  showHours: boolean = false
): string => {
  if (isNaN(totalSeconds) || totalSeconds < 0) {
    return showHours ? "00:00:00" : "00:00";
  }
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = Math.floor(totalSeconds % 60);
  const frameNumber = Math.floor((totalSeconds % 1) * frameRate);
  const paddedFrameNumber = String(frameNumber).padStart(2, "0");
  const paddedSeconds = String(seconds).padStart(2, "0");
  const paddedMinutes = String(minutes).padStart(2, "0");
  if (showHours || hours > 0) {
    const paddedHours = String(hours).padStart(2, "0");
    return `${paddedHours}:${paddedMinutes}:${paddedSeconds};${paddedFrameNumber}`;
  } else {
    return `${paddedMinutes}:${paddedSeconds};${paddedFrameNumber}`;
  }
};

interface TimecodeDisplayProps {
  time?: number;
  duration: number;
  frameRate: number;
}

export const TimecodeDisplay: React.FC<TimecodeDisplayProps> = React.memo(({
  time,
  duration,
  frameRate,
}) => {
  // Determine if the hour format is needed based on the total duration
  const showHours = duration >= 3600;
  const timeSpanRef = useRef<HTMLSpanElement>(null);
  const lastFrameKeyRef = useRef<number>(-1);

  useEffect(() => {
    const updateFromTime = (t: number) => {
      const span = timeSpanRef.current;
      if (!span) return;
      const frameKey = Math.floor((Number.isFinite(t) ? t : 0) * frameRate);
      if (frameKey !== lastFrameKeyRef.current) {
        lastFrameKeyRef.current = frameKey;
        span.textContent = formatAudioTime(t, frameRate, showHours);
      }
    };

    lastFrameKeyRef.current = -1;
    updateFromTime(usePlaybackStore.getState().currentTime);

    return usePlaybackStore.subscribe((state) => {
      updateFromTime(state.currentTime);
    });
  }, [frameRate, showHours]);

  // Initial formatted time; subsequent playback updates mutate timeSpanRef directly
  const formattedTime = formatAudioTime(time ?? 0, frameRate, showHours);
  const formattedDuration = formatAudioTime(duration, frameRate, showHours);

  return (
    <span className="ml-2 flex gap-1.5 pt-1 text-xs font-mono tracking-tighter text-gray-400/80 mb-0.75">
      <span ref={timeSpanRef}>{formattedTime}</span>
      <span>/</span>
      <span>{formattedDuration}</span>
    </span>
  );
});

TimecodeDisplay.displayName = "TimecodeDisplay";


interface WaveformPlayerProps {
  activeClip: ActiveClip | null;
  displayClips?: DisplayClip[];
  projectFrameRate?: number | 30.0;
  httpPort: number;
}

const WaveformPlayer: React.FC<WaveformPlayerProps> = ({
  activeClip,
  displayClips,
  projectFrameRate,
  httpPort,
}) => {
  if (!activeClip || !projectFrameRate) {
    // You can return a placeholder here if you want, e.g., <div>Select a clip</div>
    return null;
  }

  const { peakData, cutAudioSegmentUrl } = useWaveformData(
    activeClip,
    projectFrameRate,
    httpPort
  );

  const setWaveform = useWaveformStore((s) => s.setWaveform);

  useEffect(() => {
    setWaveform(cutAudioSegmentUrl ?? undefined, peakData ?? null);
  }, [activeClip, cutAudioSegmentUrl, peakData, setWaveform]);


  const { silenceData } = useSilenceData(activeClip, projectFrameRate || null);
  const activeSilences = useMemo(
    () => (silenceData ?? []).filter((s) => !s.isIgnored),
    [silenceData]
  );
  const totalSilenceDuration = useMemo(() => {
    return activeSilences.reduce((acc, curr) => acc + (curr.end - curr.start), 0);
  }, [activeSilences]);

  const clipOriginalStartSeconds =
    activeClip.sourceStartFrame / projectFrameRate;
  const clipOriginalStartSecondsRef = useRef(clipOriginalStartSeconds);
  useEffect(() => {
    clipOriginalStartSecondsRef.current = clipOriginalStartSeconds;
  }, [clipOriginalStartSeconds]);

  const audioUrl = activeClip?.previewUrl;

  const [threshold] = useClipParameter("threshold");
  const isThresholdDragging = useGlobalStore(s => s.isThresholdDragging);
  const waveformScale = useUiStore(s => s.waveformScale);
  const lastAppliedScaleRef = useRef<WaveformScale | null>(null);

  const waveformContainerRef = useRef<HTMLDivElement>(null);
  const minimapContainerRef = useRef<HTMLDivElement>(null); // 2. Add a Ref for Minimap container
  const wavesurferRef = useRef<WaveSurfer | null>(null);
  const regionsPluginRef = useRef<InstanceType<typeof RegionsPlugin> | null>(null);
  const addRegionsTimeoutRef = useRef<any | null>(null); // Ref to manage the timeout for adding regions

  const setPlaybackState = usePlaybackStore.setState;

  const [isPlaying, setIsPlaying] = useState(false);
  const isPlayingRef = useRef(false);
  const [isLoading, setIsLoading] = useState(true);
  const isLoadingRef = useRef(true);
  useEffect(() => {
    isLoadingRef.current = isLoading;
  }, [isLoading]);

  const activeClipStartFrameRef = useRef(activeClip.startFrame);
  const projectFrameRateRef = useRef(projectFrameRate);
  useEffect(() => {
    activeClipStartFrameRef.current = activeClip.startFrame;
    projectFrameRateRef.current = projectFrameRate;
  }, [activeClip.startFrame, projectFrameRate]);

  const clipFrameDuration = activeClip.sourceEndFrame - activeClip.sourceStartFrame
  const duration = peakData?.duration || clipFrameDuration;

  const currTimecode = useTimecodeStore((s) => s.timecode);
  const setTimecode = useTimecodeStore((s) => s.setTimecode);
  const maxTimecode = Timecode(
    activeClip.startFrame + clipFrameDuration,
    projectFrameRate as FRAMERATE,
    false
  );

  const currentTimeRef = useRef(0);
  const isUserSeekingRef = useRef(false);
  const isScrubbingPlayheadRef = useRef(false);
  const currTimelineFrameRef = useRef<number | null>(null);

  const lastTimecodeRef = useRef<string | null>(null);
  const lastCallTimeRef = useRef<number>(0);
  const timerRef = useRef<number | null>(null);
  const isUpdatingRef = useRef(false);
  const cooldown = 200; // ms

  const syncCurrentTime = useCallback((time: number) => {
    currentTimeRef.current = time;
    if (!isLoadingRef.current) {
      currTimelineFrameRef.current =
        secToFrames(time, projectFrameRateRef.current) + activeClipStartFrameRef.current;
    }
    setPlaybackState({ currentTime: time });
  }, [setPlaybackState]);

  const cancelScheduledDavinciSync = useCallback(() => {
    if (timerRef.current != null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const scheduleDavinciPlayheadSync = useCallback((time: number) => {
    if (isPlayingRef.current || isLoadingRef.current || !isUserSeekingRef.current) {
      cancelScheduledDavinciSync();
      return;
    }

    const fps = projectFrameRateRef.current;
    const frame = secToFrames(time, fps) + activeClipStartFrameRef.current;
    currTimelineFrameRef.current = frame;

    const makeUpdate = async () => {
      if (isUpdatingRef.current) return;
      if (!isUserSeekingRef.current) return;

      const f = Math.round(currTimelineFrameRef.current!);
      const tcStr = Timecode(f, projectFrameRateRef.current as FRAMERATE, false).toString();

      if (tcStr === lastTimecodeRef.current) {
        isUserSeekingRef.current = false;
        return;
      }

      let activeCursorOverride = false;

    const endPointerInteraction = () => {
      if (isScrubbingPlayheadRef.current) {
        isScrubbingPlayheadRef.current = false;
        waveformContainerRef.current?.classList.remove("is-scrubbing-playhead");
      }
      if (activeCursorOverride) {
        activeCursorOverride = false;
        if (
          document.body.style.cursor === "w-resize" ||
          document.body.style.cursor === "e-resize"
        ) {
          document.body.style.cursor = "";
        }
      }
      document.removeEventListener("pointerup", endPointerInteraction);
      document.removeEventListener("pointercancel", endPointerInteraction);
    };

    const handleWrapperPointerDown = (event: PointerEvent) => {
      if (event.button !== 0 && event.button !== 1) return;

      const handleEl = event
        .composedPath()
        .find(
          (node): node is HTMLElement =>
            node instanceof HTMLElement &&
            (node.getAttribute("part") || "").includes("region-handle")
        );

      if (handleEl && event.button === 0) {
        const part = handleEl.getAttribute("part") || "";
        document.body.style.cursor = part.includes("region-handle-left")
          ? "w-resize"
          : "e-resize";
        activeCursorOverride = true;
      } else {
        isScrubbingPlayheadRef.current = true;
        waveformContainerRef.current?.classList.add("is-scrubbing-playhead");
      }

      document.addEventListener("pointerup", endPointerInteraction);
      document.addEventListener("pointercancel", endPointerInteraction);
    };

    try {
        isUpdatingRef.current = true;
        lastCallTimeRef.current = Date.now();
        lastTimecodeRef.current = tcStr;
        isUserSeekingRef.current = false;

        await SetDavinciPlayhead(tcStr);
      } catch (err) {
        console.error("Wails error:", err);
      } finally {
        isUpdatingRef.current = false;
      }
    };

    const now = Date.now();
    const elapsed = now - lastCallTimeRef.current;

    if (elapsed >= cooldown) {
      cancelScheduledDavinciSync();
      makeUpdate();
    } else {
      cancelScheduledDavinciSync();
      timerRef.current = window.setTimeout(() => {
        makeUpdate();
        timerRef.current = null;
      }, cooldown - elapsed);
    }
  }, [cancelScheduledDavinciSync]);

  //update the player time if timecode fits
  useEffect(() => {
    if (!wavesurferRef.current || !currTimecode) return;
    if (isPlayingRef.current) return;
    if (
      currTimecode.frameCount >= activeClip.startFrame &&
      currTimecode.frameCount < maxTimecode.frameCount
    ) {
      console.log("curr timecode: ", currTimecode);
      const clipTime =
        (currTimecode.frameCount - activeClip.startFrame) / projectFrameRate;
      console.log("we can use the timecode! ", clipTime);
      isUserSeekingRef.current = false;
      lastTimecodeRef.current = currTimecode.toString();
      syncCurrentTime(clipTime);
      wavesurferRef.current?.setTime(clipTime);
    }
  }, [currTimecode, syncCurrentTime]);

  // Reset current time when activeClip changes
  useEffect(() => {
    isUserSeekingRef.current = false;
    syncCurrentTime(0);
  }, [activeClip, syncCurrentTime]);

  // Sync DaVinci playhead when leaving focus during playback
  useEffect(() => {
    const handleWindowBlur = () => {
      if (isPlayingRef.current && activeClip && projectFrameRate) {
        const currentTime = wavesurferRef.current
          ? wavesurferRef.current.getCurrentTime()
          : currentTimeRef.current;
        const frame =
          secToFrames(currentTime, projectFrameRate) + activeClip.startFrame;
        const tc = Timecode(frame, projectFrameRate as FRAMERATE, false);
        const tcStr = tc.toString();
        lastTimecodeRef.current = tcStr;
        SetDavinciPlayhead(tcStr).catch((err) => {
          console.error("Error setting DaVinci playhead on blur:", err);
        });
      }
    };
    window.addEventListener("blur", handleWindowBlur);
    return () => window.removeEventListener("blur", handleWindowBlur);
  }, [activeClip, projectFrameRate]);

  // Cancel any pending DaVinci playhead sync when playback/loading starts or clip changes
  useEffect(() => {
    if (isPlaying || isLoading) {
      cancelScheduledDavinciSync();
    }
    return () => {
      cancelScheduledDavinciSync();
    };
  }, [isPlaying, isLoading, activeClip, cancelScheduledDavinciSync]);

  const activeSilencesRef = useRef(activeSilences);
  useEffect(() => {
    activeSilencesRef.current = activeSilences;
  }, [activeSilences]);
  const [zoomTrigger, setZoomTrigger] = useState(0);
  const [debouncedZoomTrigger] = useDebounce(zoomTrigger, 150); // adjust delay as needed

  const skipRegionsEnabled = useGlobalStore((s) => s.skipSilences);
  const setSkipSilences = useGlobalStore((s) => s.setSkipSilences);
  const skipRegionsEnabledRef = useRef(skipRegionsEnabled);
  useEffect(() => {
    skipRegionsEnabledRef.current = skipRegionsEnabled;
  }, [skipRegionsEnabled]);

  const chunkedPlayerRef = useRef<ChunkedWebAudioPlayer | null>(null);

  useEffect(() => {
    chunkedPlayerRef.current?.setSilenceConfig(
      activeSilences,
      clipOriginalStartSeconds,
      skipRegionsEnabled
    );
  }, [activeSilences, clipOriginalStartSeconds, skipRegionsEnabled]);

  const currentProjectFrameRate = projectFrameRate || 30;

  const isPanningRef = useRef(false);
  const panStartXRef = useRef(0); // To store initial mouse X position
  const panInitialScrollLeftRef = useRef(0); // To store initial scrollLeft of the waveform
  const originalCursorRef = useRef(""); // To store the original cursor style
  const scrollPositionRef = useRef(0);
  const userScrolledAwayRef = useRef(false);
  const lastUserScrollTimeRef = useRef(0);
  const isProgrammaticScrollRef = useRef(false);
  const prevAudioUrlRef = useRef<string | undefined>(undefined);
  const isNewClipRef = useRef(false);

  const [playbackRate, setPlaybackRate] = useState(1);

  const dimensions = useResizeObserver(waveformContainerRef)

  useEffect(() => {
    // if (!cutAudioSegmentUrl) return;
    if (!peakData) return;

    const audioUrlChanged = prevAudioUrlRef.current !== audioUrl;

    if (wavesurferRef.current) {
      if (!audioUrlChanged) { // Only save scroll if it's the same clip being resized
        scrollPositionRef.current = wavesurferRef.current.getScroll();
      } else { // If audioUrl changed, reset scroll position
        scrollPositionRef.current = 0;
        isNewClipRef.current = true; // Mark as new clip
      }
      wavesurferRef.current.destroy();
      wavesurferRef.current = null;
      regionsPluginRef.current = null;
    }
    if (chunkedPlayerRef.current) {
      chunkedPlayerRef.current.destroy();
      chunkedPlayerRef.current = null;
    }
    // Update prevAudioUrlRef for the next render
    prevAudioUrlRef.current = audioUrl;

    if (addRegionsTimeoutRef.current) {
      clearTimeout(addRegionsTimeoutRef.current);
      addRegionsTimeoutRef.current = null;
    }

    if (!waveformContainerRef.current || !minimapContainerRef.current) {
      return;
    }

    if (
      !audioUrl ||
      !peakData ||
      !peakData.peaks ||
      peakData.peaks.length === 0 ||
      peakData.duration <= 0
    ) {
      if (audioUrl && (!audioUrl || !peakData))
        setIsLoading(true); // Keep loading if URL exists but data not ready
      else if (!audioUrl) setIsLoading(false); // No URL, not loading
      return;
    }

    if (wavesurferRef.current) { return }

    console.log("WS Init: Initializing WaveSurfer with precomputed peaks.");
    setIsLoading(true);
    //setCurrentTime(0);

    const initialScale = useUiStore.getState().waveformScale;
    lastAppliedScaleRef.current = initialScale;
    const initialScaledPeaks =
      initialScale === "logarithmic"
        ? peakData.peaks
        : peakData.peaks.map((p) => logPeakToVisual(p, initialScale));

    const wsRegions = RegionsPlugin.create();
    regionsPluginRef.current = wsRegions;

    const wsMinimap = Minimap.create({
      container: minimapContainerRef.current,
      waveColor: "#444444",
      progressColor: "#444444",
      height: 40,
      dragToSeek: true,
      cursorWidth: 2,
      cursorColor: "#e64b3d",
      peaks: [initialScaledPeaks],
      duration: peakData.duration,
      normalize: false,
      barAlign: "bottom",
    });

    const containerHeight = waveformContainerRef.current?.clientHeight || 128;

    const chunkedPlayer = new ChunkedWebAudioPlayer({ duration: peakData.duration });
    chunkedPlayer.setSilenceConfig(
      activeSilencesRef.current,
      clipOriginalStartSecondsRef.current,
      skipRegionsEnabledRef.current
    );
    chunkedPlayerRef.current = chunkedPlayer;

    const wsOptions: WaveSurferOptions = {
      container: waveformContainerRef.current,
      dragToSeek: true,
      waveColor: peakData.duration < 1 ? "#9d9c9e" : "#6f7175",
      progressColor: peakData.duration < 1 ? "#9d9c9e" : "#6f7175",
      cursorColor: "#e64b3d",
      cursorWidth: 2,
      height: containerHeight,
      width: "auto",
      fillParent: true,
      barAlign: "bottom",
      interact: true,
      url: cutAudioSegmentUrl || audioUrl,
      peaks: [initialScaledPeaks],
      duration: peakData.duration,
      normalize: false,
      plugins: [wsRegions, wsMinimap],
      media: chunkedPlayer as unknown as HTMLMediaElement,
      mediaControls: false,
      autoCenter: false,
      autoScroll: false,
      hideScrollbar: true,
      minPxPerSec: 15,
    };
    const handleGlobalMouseMove = (event: MouseEvent) => {
      if (!isPanningRef.current || !wavesurferRef.current) return;

      event.preventDefault();
      lastUserScrollTimeRef.current = Date.now();
      userScrolledAwayRef.current = true;
      const wsInstance = wavesurferRef.current;
      const deltaX = event.clientX - panStartXRef.current;
      const newScrollLeft = panInitialScrollLeftRef.current - deltaX;
      wsInstance.setScroll(newScrollLeft);
    };

    const handleGlobalMouseUp = () => {
      if (!isPanningRef.current) return;

      isPanningRef.current = false;
      const scrollWrapper = wavesurferRef.current?.getWrapper();
      if (scrollWrapper) {
        scrollWrapper.style.cursor = originalCursorRef.current;
      }

      // Clean up immediately after the pan is finished
      document.removeEventListener("mousemove", handleGlobalMouseMove);
      document.removeEventListener("mouseup", handleGlobalMouseUp);
    };

    const handleWaveformMouseDown = (event: MouseEvent) => {
      const wsInstance = wavesurferRef.current;
      if (!wsInstance) return;

      // Middle mouse button
      if (event.button === 1) {
        event.preventDefault();
        event.stopPropagation();

        const scrollWrapper = wsInstance.getWrapper();
        if (!scrollWrapper) return;

        isPanningRef.current = true;
        lastUserScrollTimeRef.current = Date.now();
        userScrolledAwayRef.current = true;
        panStartXRef.current = event.clientX;
        panInitialScrollLeftRef.current = wsInstance.getScroll();

        scrollWrapper.style.cursor = "grabbing";

        document.addEventListener("mousemove", handleGlobalMouseMove);
        document.addEventListener("mouseup", handleGlobalMouseUp);
      }
    };

    let activeCursorOverride = false;

    const endPointerInteraction = () => {
      if (isScrubbingPlayheadRef.current) {
        isScrubbingPlayheadRef.current = false;
        waveformContainerRef.current?.classList.remove("is-scrubbing-playhead");
      }
      if (activeCursorOverride) {
        activeCursorOverride = false;
        if (
          document.body.style.cursor === "w-resize" ||
          document.body.style.cursor === "e-resize"
        ) {
          document.body.style.cursor = "";
        }
      }
      document.removeEventListener("pointerup", endPointerInteraction);
      document.removeEventListener("pointercancel", endPointerInteraction);
    };

    const handleWrapperPointerDown = (event: PointerEvent) => {
      if (event.button !== 0 && event.button !== 1) return;

      const handleEl = event
        .composedPath()
        .find(
          (node): node is HTMLElement =>
            node instanceof HTMLElement &&
            (node.getAttribute("part") || "").includes("region-handle")
        );

      if (handleEl && event.button === 0) {
        const part = handleEl.getAttribute("part") || "";
        document.body.style.cursor = part.includes("region-handle-left")
          ? "w-resize"
          : "e-resize";
        activeCursorOverride = true;
      } else {
        isScrubbingPlayheadRef.current = true;
        waveformContainerRef.current?.classList.add("is-scrubbing-playhead");
      }

      document.addEventListener("pointerup", endPointerInteraction);
      document.addEventListener("pointercancel", endPointerInteraction);
    };

    try {
      const ws = WaveSurfer.create(wsOptions);
      wavesurferRef.current = ws;

      // Protect against WaveSurfer v8 resetting scrollLeft to 0 on canvas innerHTML clear
      const renderer = (ws as any).renderer;
      if (renderer && typeof renderer.reRender === "function") {
        const origReRender = renderer.reRender.bind(renderer);
        renderer.reRender = () => {
          const prevScroll = ws.getScroll();
          origReRender();
          if (prevScroll > 0 && ws.getScroll() === 0) {
            ws.setScroll(prevScroll);
          }
        };
      }

      // Override scrollIntoView so that user horizontal scrolling during playback is uninterrupted
      if (renderer && typeof renderer.scrollIntoView === "function") {
        renderer.scrollIntoView = (
          progress: number,
          duration: number,
          isPlaying: boolean,
          _previousProgress?: number
        ) => {
          if (!renderer.scrollContainer || duration <= 0 || !isPlaying) return;

          const { scrollLeft, scrollWidth, clientWidth } = renderer.scrollContainer;
          const progressWidth = progress * scrollWidth;
          const startEdge = scrollLeft;
          const endEdge = scrollLeft + clientWidth;

          // 1. If user is actively scrolling / panning, or scrolled recently (within 1.5s), never snap back
          const isRecentlyScrolled = Date.now() - lastUserScrollTimeRef.current < 1500;
          if (isRecentlyScrolled || isPanningRef.current) {
            userScrolledAwayRef.current = true;
            return;
          }

          // 2. Check if playhead is currently inside the visible viewport
          const isInView = progressWidth >= startEdge && progressWidth <= endEdge;
          if (isInView) {
            userScrolledAwayRef.current = false;
            return;
          }

          // 3. If user intentionally scrolled away from playhead, do not snap back
          if (userScrolledAwayRef.current) {
            return;
          }

          // 4. Playhead naturally advanced past the right edge while following playback
          if (progressWidth > endEdge) {
            isProgrammaticScrollRef.current = true;
            renderer.scrollContainer.scrollLeft = Math.max(0, progressWidth - 50);
            requestAnimationFrame(() => {
              isProgrammaticScrollRef.current = false;
            });
          }
        };
      }

      // Override renderProgress to move only the cursor via GPU-composited transform
      // (waveColor === progressColor, so clipPath & progressWrapper width updates are visual no-ops)
      if (renderer) {
        if (renderer.progressWrapper) {
          renderer.progressWrapper.style.display = "none";
        }
        if (renderer.canvasWrapper) {
          renderer.canvasWrapper.style.clipPath = "none";
        }
        if (renderer.cursor) {
          renderer.cursor.style.left = "0px";
          renderer.cursor.style.willChange = "transform";
        }

        let cachedWrapperWidth = renderer.wrapper?.clientWidth || 0;
        const refreshWrapperWidth = () => {
          cachedWrapperWidth = renderer.wrapper?.clientWidth || 0;
        };

        renderer.renderProgress = (progress: number, isPlaying?: boolean) => {
          if (isNaN(progress)) return;
          const clamped = Math.max(0, Math.min(1, progress));
          const previousProgress = renderer.lastProgress;
          renderer.lastProgress = clamped;

          if (
            renderer.isScrollable?.value &&
            renderer.options.autoScroll &&
            renderer.audioData &&
            renderer.audioData.duration > 0
          ) {
            renderer.scrollIntoView(
              clamped,
              renderer.audioData.duration,
              Boolean(isPlaying),
              previousProgress
            );
          }

          if (cachedWrapperWidth <= 0) {
            refreshWrapperWidth();
          }
          if (renderer.cursor) {
            const cursorWidth = renderer.options.cursorWidth || 0;
            const x = clamped * Math.max(0, cachedWrapperWidth - cursorWidth);
            renderer.cursor.style.transform = `translate3d(${x}px, 0, 0)`;
          }
        };

        const syncCursorAfterLayout = () => {
          refreshWrapperWidth();
          renderer.renderProgress(renderer.lastProgress ?? 0, ws.isPlaying());
        };
        ws.on("redraw", syncCursorAfterLayout);
        ws.on("redrawcomplete", syncCursorAfterLayout);
        ws.on("resize", syncCursorAfterLayout);
      }

      // Restore time and scroll if it's a resize of the same clip
      if (!audioUrlChanged) {
        if (currentTimeRef.current > 0) {
          ws.setTime(currentTimeRef.current);
        }
        if (scrollPositionRef.current > 0) {
          ws.setScroll(scrollPositionRef.current);
        }
        syncCurrentTime(currentTimeRef.current);
      }

      ws.on("scroll", () => {
        scrollPositionRef.current = ws.getScroll();
        if (!isProgrammaticScrollRef.current) {
          lastUserScrollTimeRef.current = Date.now();
        }
      });

      ws.on("ready", () => {
        setPlaybackRate(1.0);
        isLoadingRef.current = false;
        setIsLoading(false);
        if (currTimecode && currTimecode.frameCount < maxTimecode.frameCount && currTimecode.frameCount >= activeClip.startFrame) {
          const clipTime =
            (currTimecode.frameCount - activeClip.startFrame) /
            projectFrameRate;
          syncCurrentTime(clipTime);
          ws.setTime(clipTime);
        } else if (currTimelineFrameRef.current) {
          const currTimelineFrameRefTC = Timecode(
            currTimelineFrameRef.current,
            projectFrameRate as FRAMERATE,
            false
          );

          if (currTimelineFrameRefTC.frameCount > maxTimecode.frameCount) {
            syncCurrentTime(0);
          } else {
            const clipTime =
              (currTimelineFrameRefTC.frameCount - activeClip.startFrame) /
              projectFrameRate;
            console.log("we can keep current time! ", clipTime);
            syncCurrentTime(clipTime);
            ws.setTime(clipTime);
          }
        } else {
          syncCurrentTime(0);
        }

        if ('mediaSession' in navigator) {
          navigator.mediaSession.metadata = new MediaMetadata({
            title: activeClip.name,
            artist: 'HushCut',
            album: 'HushCut App',
            artwork: [
              {
                src: `http://localhost:${httpPort}/logo`,
                sizes: '512x512',
                type: 'image/png'
              }
            ]
          });
        }

        const pendingAutoPlay = useClipStore.getState().pendingAutoPlay;
        if (pendingAutoPlay) {
          useClipStore.getState().setPendingAutoPlay(false);
          ws.play().catch((err: any) => console.error("Auto-play error:", err));
        }
      });
      ws.on("play", () => {
        cancelScheduledDavinciSync();
        ws.options.autoScroll = true;
        isPlayingRef.current = true;
        setPlaybackState({ isPlaying: true });
        setIsPlaying(true);
        // cursed webkit fix
        ws.setVolume(1);

        const r = (ws as any).renderer;
        if (r?.scrollContainer) {
          const { scrollLeft, scrollWidth, clientWidth } = r.scrollContainer;
          const playheadPx = (ws.getCurrentTime() / (ws.getDuration() || 1)) * scrollWidth;
          userScrolledAwayRef.current = playheadPx < scrollLeft || playheadPx > scrollLeft + clientWidth;
        } else {
          userScrolledAwayRef.current = false;
        }
      });
      ws.on("pause", () => {
        ws.options.autoScroll = false;
        if (wavesurferRef.current) {
          wavesurferRef.current.setPlaybackRate(1.0, true);
        }
        // Then, update the React state so the UI display is correct
        setPlaybackRate(1.0);
        if (isPlayingRef.current) {
          const pauseTime = wavesurferRef.current
            ? wavesurferRef.current.getCurrentTime()
            : currentTimeRef.current;
          const autoAdvance = useGlobalStore.getState().autoAdvanceClip;
          const wsDuration = wavesurferRef.current?.getDuration() || duration || 0;
          const isAtEnd = wsDuration > 0 && pauseTime >= wsDuration - 0.05;

          if (isAtEnd && !autoAdvance) {
            // End reached with auto-advance disabled: reset to start of current clip, do not advance
            syncCurrentTime(0);
            currTimelineFrameRef.current = activeClip.startFrame;
            const tc = Timecode(activeClip.startFrame, projectFrameRate as FRAMERATE, false);
            setTimecode(tc);
            lastTimecodeRef.current = tc.toString();
            SetDavinciPlayhead(tc.toString()).catch((err) => {
              console.error("Error setting DaVinci playhead on clip end:", err);
            });
            isPlayingRef.current = false;
            setPlaybackState({ isPlaying: false, currentTime: 0 });
            setIsPlaying(false);
            return;
          }

          syncCurrentTime(pauseTime);

          const frame =
            secToFrames(pauseTime, projectFrameRate) + activeClip.startFrame;
          currTimelineFrameRef.current = frame;

          const tc = Timecode(frame, projectFrameRate as FRAMERATE, false);
          setTimecode(tc);

          const tcStr = tc.toString();
          lastTimecodeRef.current = tcStr;
          isUserSeekingRef.current = false;
          SetDavinciPlayhead(tcStr).catch((err) => {
            console.error("Error setting DaVinci playhead on pause:", err);
          });
        }
        isPlayingRef.current = false;
        setPlaybackState({ isPlaying: false });
        setIsPlaying(false);
      });
      ws.on("finish", () => {
        ws.options.autoScroll = false;
        isPlayingRef.current = false;
        setPlaybackState({ isPlaying: false, currentTime: 0 });
        setIsPlaying(false);
        ws.setTime(0);
        syncCurrentTime(0);

        const autoAdvance = useGlobalStore.getState().autoAdvanceClip;
        if (autoAdvance && displayClips && displayClips.length > 0) {
          const currentIdx = displayClips.findIndex(
            (c) => c.id === activeClip.id || c.constituent_item_ids?.includes(activeClip.id)
          );
          if (currentIdx !== -1 && currentIdx < displayClips.length - 1) {
            const nextClip = displayClips[currentIdx + 1];
            useClipStore.getState().setCurrentClipId(nextClip.id);
            useClipStore.getState().setPendingAutoPlay(true);
          }
        }
      }); // Reset to start on finish

      ws.on("interaction", (newTime: number) => {
        isUserSeekingRef.current = true;
        userScrolledAwayRef.current = false;
        ws.setTime(newTime); // Ensure wavesurfer time is set
        syncCurrentTime(newTime);
        scheduleDavinciPlayheadSync(newTime);
      });

      ws.on("drag", () => {
        isUserSeekingRef.current = true;
      });

      ws.on("timeupdate", (time: number) => {
        currentTimeRef.current = time;
        currTimelineFrameRef.current =
          secToFrames(time, projectFrameRate) + activeClip.startFrame;
        setPlaybackState({ currentTime: time });
      });

      ws.on("error", (err: Error) => {
        console.error("WaveSurfer error:", err);
        setIsLoading(false);
        setIsPlaying(false);
      });

      const scrollWrapper = ws.getWrapper();

      if (scrollWrapper) {
        originalCursorRef.current = scrollWrapper.style.cursor;

        scrollWrapper.addEventListener("mousedown", handleWaveformMouseDown);
        scrollWrapper.addEventListener("pointerdown", handleWrapperPointerDown, {
          capture: true,
        });

        scrollWrapper.addEventListener("wheel", (e) => {
          const ws = wavesurferRef.current;
          if (!ws) return;

          // 1. Shift + Wheel is standard horizontal scrolling
          if (e.shiftKey) {
            e.preventDefault();
            const delta = e.deltaY || e.deltaX;
            ws.setScroll(ws.getScroll() + delta);
            lastUserScrollTimeRef.current = Date.now();
            userScrolledAwayRef.current = true;
            return;
          }

          // 2. Trackpad / horizontal mouse swipe
          const absX = Math.abs(e.deltaX);
          const absY = Math.abs(e.deltaY);

          const isHorizontalGesture = absX > 0 && !e.ctrlKey;
          const recentlyScrolledHorizontally = Date.now() - lastUserScrollTimeRef.current < 200;

          if (isHorizontalGesture) {
            lastUserScrollTimeRef.current = Date.now();
            userScrolledAwayRef.current = true;
            // Allow native horizontal trackpad scroll to operate without interference
            return;
          }

          if (recentlyScrolledHorizontally && !e.ctrlKey) {
            // Guard against trailing vertical jitter when lifting fingers from trackpad swipe
            return;
          }

          // 3. Zoom gestures:
          // Either pinch-to-zoom (e.ctrlKey on trackpad) or pure vertical mouse wheel
          const isPinchToZoom = e.ctrlKey;
          const isVerticalWheelZoom = absY > 0 && absX === 0;

          if (!isPinchToZoom && !isVerticalWheelZoom) {
            return;
          }

          e.preventDefault();

          const zoomFactor = Math.exp(-e.deltaY * 0.0025);
          const currentZoom = ws.options.minPxPerSec || 15;
          const newZoom = currentZoom * zoomFactor;

          const maxZoom = 150;
          const minZoom = 1;
          const finalZoom = Math.max(minZoom, Math.min(newZoom, maxZoom));

          if (Math.abs(finalZoom - currentZoom) < 0.001) return;

          const currentScroll = ws.getScroll();
          const containerWidth = ws.getWidth();
          const centerX = containerWidth / 2;
          const scale = finalZoom / currentZoom;
          const targetScroll = (currentScroll + centerX) * scale - centerX;

          ws.zoom(finalZoom);
          ws.setScroll(Math.max(0, targetScroll));
          scrollPositionRef.current = Math.max(0, targetScroll);

          setZoomTrigger((p) => p + 1);
        }, { passive: false });
      }
    } catch (error: any) {
      console.error(
        "Error during WaveSurfer create/load:",
        error.message || error
      );
      setIsLoading(false);
      setIsPlaying(false);
    }

    // --- Event listeners for the MINIMAP plugin instance ---
    if (wsMinimap) {
      const minimapWrapper = minimapContainerRef.current;
      if (minimapWrapper) {
        minimapWrapper.addEventListener("wheel", (e) => {
          const ws = wavesurferRef.current;
          if (!ws) return;

          if (e.shiftKey || Math.abs(e.deltaX) > 0) {
            e.preventDefault();
            const delta = e.deltaX || e.deltaY;
            ws.setScroll(ws.getScroll() + delta);
            lastUserScrollTimeRef.current = Date.now();
            userScrolledAwayRef.current = true;
            return;
          }

          e.preventDefault();

          const zoomFactor = Math.exp(-e.deltaY * 0.0025);
          const currentZoom = ws.options.minPxPerSec || 15;
          const newZoom = currentZoom * zoomFactor;

          const maxZoom = 150;
          const minZoom = 1;
          const finalZoom = Math.max(minZoom, Math.min(newZoom, maxZoom));

          if (Math.abs(finalZoom - currentZoom) < 0.001) return;

          const currentScroll = ws.getScroll();
          const containerWidth = ws.getWidth();
          const centerX = containerWidth / 2;
          const scale = finalZoom / currentZoom;
          const targetScroll = (currentScroll + centerX) * scale - centerX;

          ws.zoom(finalZoom);
          ws.setScroll(Math.max(0, targetScroll));
          scrollPositionRef.current = Math.max(0, targetScroll);

          setZoomTrigger((p) => p + 1);
        }, { passive: false });
      }

      const onMinimapDrag = (relativeX: number) => {
        const mainWs = wavesurferRef.current;
        if (!mainWs) return;
        const mainDuration = mainWs.getDuration();
        if (mainDuration > 0) {
          isUserSeekingRef.current = true;
          lastUserScrollTimeRef.current = Date.now();
          userScrolledAwayRef.current = true;
          const newTime = relativeX * mainDuration;
          syncCurrentTime(newTime);
          // Update the last rendered frame immediately to prevent a double update
          mainWs.setTime(newTime);
          scheduleDavinciPlayheadSync(newTime);
          const pixelsPerSecond = mainWs.options.minPxPerSec;
          const timeToCenter = mainWs.getCurrentTime();
          const pixelPositionOfTimeToCenter = timeToCenter * pixelsPerSecond;
          const containerWidth = mainWs.getWidth();
          let targetScrollPx = pixelPositionOfTimeToCenter - containerWidth / 2;
          mainWs.setScroll(targetScrollPx);
        }
      };
      wsMinimap.on("drag", onMinimapDrag);

      const onMinimapClick = (relativeX: number, _relativeY: number) => {
        const mainWs = wavesurferRef.current;
        if (mainWs) {
          const mainDuration = mainWs.getDuration();
          if (mainDuration > 0) {
            isUserSeekingRef.current = true;
            lastUserScrollTimeRef.current = Date.now();
            userScrolledAwayRef.current = true;
            const newTime = relativeX * mainDuration;
            // console.log(`Minimap Click event: newTime ${newTime.toFixed(3)}`);
            syncCurrentTime(newTime);
            // Update the last rendered frame immediately to prevent a double update
            mainWs.setTime(newTime);
            scheduleDavinciPlayheadSync(newTime);
            const pixelsPerSecond = mainWs.options.minPxPerSec;
            const timeToCenter = mainWs.getCurrentTime();
            const pixelPositionOfTimeToCenter = timeToCenter * pixelsPerSecond;
            const containerWidth = mainWs.getWidth();
            let targetScrollPx =
              pixelPositionOfTimeToCenter - containerWidth / 2;
            mainWs.setScroll(targetScrollPx);
          }
        }
      };
      wsMinimap.on("click", onMinimapClick);
    }

    return () => {
      document.removeEventListener("mousemove", handleGlobalMouseMove);
      document.removeEventListener("mouseup", handleGlobalMouseUp);
      document.removeEventListener("pointerup", endPointerInteraction);
      document.removeEventListener("pointercancel", endPointerInteraction);
      isScrubbingPlayheadRef.current = false;
      waveformContainerRef.current?.classList.remove("is-scrubbing-playhead");
      if (
        document.body.style.cursor === "w-resize" ||
        document.body.style.cursor === "e-resize"
      ) {
        document.body.style.cursor = "";
      }

      if (addRegionsTimeoutRef.current) {
        clearTimeout(addRegionsTimeoutRef.current);
        addRegionsTimeoutRef.current = null;
      }
      if (wavesurferRef.current) {
        wavesurferRef.current.destroy();
        wavesurferRef.current = null;
        regionsPluginRef.current = null;
      }
      lastAppliedScaleRef.current = null;
      if (chunkedPlayerRef.current) {
        chunkedPlayerRef.current.destroy();
        chunkedPlayerRef.current = null;
      }
    };
  }, [audioUrl, cutAudioSegmentUrl, peakData]);

  useEffect(() => {
    const ws = wavesurferRef.current;
    if (!ws || !peakData?.peaks?.length || peakData.duration <= 0) return;
    if (lastAppliedScaleRef.current === waveformScale) return;
    lastAppliedScaleRef.current = waveformScale;

    const scaledPeaks =
      waveformScale === "logarithmic"
        ? peakData.peaks
        : peakData.peaks.map((p) => logPeakToVisual(p, waveformScale));

    const prevScroll = ws.getScroll();
    ws.setOptions({
      peaks: [scaledPeaks],
      duration: peakData.duration,
    });
    const decoded = ws.getDecodedData();
    if (decoded) {
      (ws.getRenderer() as any).render(decoded);
      if (peakData.duration > 0) {
        ws.getRenderer().renderProgress(
          ws.getCurrentTime() / peakData.duration,
          ws.isPlaying()
        );
      }
    }
    (ws as any).emit("decode", peakData.duration);
    if (prevScroll > 0 && ws.getScroll() !== prevScroll) {
      ws.setScroll(prevScroll);
    }
    (ws as any).emit("redraw");
  }, [waveformScale, peakData]);

  const prevDimensionsRef = useRef<{ width: number; height: number } | null>(null);

  useEffect(() => {
    const ws = wavesurferRef.current;
    if (!ws || !dimensions) return;
    const prev = prevDimensionsRef.current;
    if (prev && prev.width === dimensions.width && prev.height === dimensions.height) {
      return;
    }
    prevDimensionsRef.current = { width: dimensions.width, height: dimensions.height };
    if (!prev) return;

    const prevScroll = ws.getScroll();
    if (dimensions.height) {
      ws.options.height = dimensions.height;
    }
    const currentZoom = ws.options.minPxPerSec || 15;
    ws.zoom(currentZoom);
    if (prevScroll > 0) {
      requestAnimationFrame(() => {
        ws.setScroll(prevScroll);
      });
    }
  }, [dimensions]);

  const [regionContextMenu, setRegionContextMenu] = useState<{
    x: number;
    y: number;
    isIgnored: boolean;
    isModified: boolean;
    modificationIds: string[];
    centerTimes: number[];
  } | null>(null);

  useEffect(() => {
    if (!regionContextMenu) return;
    const handleClose = () => setRegionContextMenu(null);
    const handleKeyDownClose = (e: KeyboardEvent) => {
      if (e.key === "Escape") setRegionContextMenu(null);
    };
    window.addEventListener("mousedown", handleClose);
    window.addEventListener("wheel", handleClose, { passive: true });
    window.addEventListener("keydown", handleKeyDownClose);
    return () => {
      window.removeEventListener("mousedown", handleClose);
      window.removeEventListener("wheel", handleClose);
      window.removeEventListener("keydown", handleKeyDownClose);
    };
  }, [regionContextMenu]);

  const handleToggleIgnoreRegion = useCallback(() => {
    if (!regionContextMenu || !activeClip?.id) return;
    useClipStore
      .getState()
      .setRegionsIgnored(
        activeClip.id,
        regionContextMenu.centerTimes,
        !regionContextMenu.isIgnored
      );
    setRegionContextMenu(null);
  }, [regionContextMenu, activeClip?.id]);

  const handleResetModifiedRegion = useCallback(() => {
    if (!regionContextMenu || !activeClip?.id) return;
    useClipStore
      .getState()
      .removeRegionModifications(activeClip.id, regionContextMenu.modificationIds);
    setRegionContextMenu(null);
  }, [regionContextMenu, activeClip?.id]);

  const updateSilenceRegions = useCallback(
    (sDataToProcess: SilencePeriod[] | null | undefined) => {
      const currentRegionsPlugin = regionsPluginRef.current;
      if (!currentRegionsPlugin) return;
      const regionsContainerEl = (currentRegionsPlugin as any)
        .regionsContainer as HTMLElement | undefined;

      if (waveformContainerRef.current) {
        if (sDataToProcess && sDataToProcess.length > 200) {
          waveformContainerRef.current.classList.add("performance-mode");
        } else {
          waveformContainerRef.current.classList.remove("performance-mode");
        }
      }

      currentRegionsPlugin.clearRegions();
      if (regionsContainerEl) {
        regionsContainerEl.innerHTML = "";
      }

      if (addRegionsTimeoutRef.current) {
        clearTimeout(addRegionsTimeoutRef.current);
        addRegionsTimeoutRef.current = null;
      }

      if (!sDataToProcess || sDataToProcess.length === 0 || duration <= 0) {
        return;
      }
      addRegionsTimeoutRef.current = setTimeout(() => {
        if (!regionsPluginRef.current) return;

        sDataToProcess.forEach((period, index) => {
          const regionStartRelativeToWaveform =
            period.start - clipOriginalStartSeconds;
          const regionEndRelativeToWaveform =
            period.end - clipOriginalStartSeconds;

          if (
            regionEndRelativeToWaveform > 0 &&
            regionStartRelativeToWaveform < duration
          ) {
            const finalStart = Math.max(0, regionStartRelativeToWaveform);
            const finalEnd = Math.min(duration, regionEndRelativeToWaveform);

            if (finalStart < finalEnd) {
              try {
                const isModified = Boolean(period.isModified);
                const isIgnored = Boolean(period.isIgnored);
                const baseRegionId = `silence-marker_${index}_${period.start}-${period.end}`;
                const regionIdParts = [baseRegionId];
                if (isModified) regionIdParts.push("region-modified");
                if (isIgnored) regionIdParts.push("region-ignored");
                const regionId = regionIdParts.join(" ");

                const region = regionsPluginRef.current!.addRegion({
                  id: regionId,
                  start: finalStart,
                  end: finalEnd,
                  color: isIgnored
                    ? "rgba(113, 113, 122, 0.08)"
                    : isModified
                      ? "rgba(139, 92, 246, 0.25)"
                      : "rgba(250, 7, 2, 0.15)",
                  drag: false,
                  resize: !isIgnored,
                  minLength: 0.01,
                });

                const el = region.element;
                if (el) {
                  // Allow left-clicks and drag-to-seek on the region body (not on handles) to pass through to WaveSurfer
                  el.addEventListener(
                    "pointerdown",
                    (ev: PointerEvent) => {
                      if (ev.target === el && ev.button === 0) {
                        Object.defineProperty(ev, "button", {
                          value: -1,
                          configurable: true,
                        });
                      }
                    },
                    { capture: true }
                  );
                  el.addEventListener(
                    "pointerdown",
                    (ev: PointerEvent) => {
                      if (ev.target === el && ev.button === -1) {
                        Object.defineProperty(ev, "button", {
                          value: 0,
                          configurable: true,
                        });
                      }
                    },
                    { capture: false }
                  );

                  el.addEventListener("contextmenu", (e: MouseEvent) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const fallbackCenter =
                      ((period.rawStart ?? period.start) +
                        (period.rawEnd ?? period.end)) /
                      2;
                    const centerTimes =
                      period.constituentCenterTimes &&
                      period.constituentCenterTimes.length > 0
                        ? period.constituentCenterTimes
                        : [fallbackCenter];
                    setRegionContextMenu({
                      x: e.clientX,
                      y: e.clientY,
                      isIgnored,
                      isModified,
                      modificationIds: period.modificationIds || [],
                      centerTimes,
                    });
                  });
                }

                if (!isIgnored) {
                  const setHandlesVisible = (visible: boolean) => {
                    if (visible && isScrubbingPlayheadRef.current) return;
                    if (!region.element) return;
                    const handles = region.element.querySelectorAll(
                      '[part*="region-handle"]'
                    );
                    handles.forEach((h) => {
                      const currentPart = h.getAttribute("part") || "";
                      const tokens = currentPart.split(/\s+/).filter(Boolean);
                      const hasToken = tokens.includes("region-handle-visible");
                      if (visible && !hasToken) {
                        h.setAttribute(
                          "part",
                          [...tokens, "region-handle-visible"].join(" ")
                        );
                      } else if (!visible && hasToken) {
                        h.setAttribute(
                          "part",
                          tokens
                            .filter((t) => t !== "region-handle-visible")
                            .join(" ")
                        );
                      }
                    });
                  };

                  region.on("over", () => setHandlesVisible(true));
                  region.on("leave", () => setHandlesVisible(false));

                  region.on("update-end", (side?: "start" | "end") => {
                    if (!activeClip?.id) return;

                    region.setOptions({
                      color: "rgba(139, 92, 246, 0.25)",
                      id: `${baseRegionId} region-modified`,
                    });

                    const fallbackCenter =
                      ((period.rawStart ?? period.start) +
                        (period.rawEnd ?? period.end)) /
                      2;

                    const newSourceStart =
                      region.start + clipOriginalStartSecondsRef.current;
                    const baseStart = period.baseStart ?? period.start;
                    const deltaStart = newSourceStart - baseStart;

                    const newSourceEnd =
                      region.end + clipOriginalStartSecondsRef.current;
                    const baseEnd = period.baseEnd ?? period.end;
                    const deltaEnd = newSourceEnd - baseEnd;

                    const startChanged = Math.abs(deltaStart) > 0.005;
                    const endChanged = Math.abs(deltaEnd) > 0.005;

                    if (side === "start" || (!side && startChanged)) {
                      const centerTime = period.startCenterTime ?? fallbackCenter;
                      useClipStore
                        .getState()
                        .upsertRegionModification(activeClip.id, {
                          id: period.startModId,
                          centerTime,
                          deltaStart,
                        });
                    }
                    if (side === "end" || (!side && endChanged)) {
                      const centerTime = period.endCenterTime ?? fallbackCenter;
                      useClipStore
                        .getState()
                        .upsertRegionModification(activeClip.id, {
                          id: period.endModId,
                          centerTime,
                          deltaEnd,
                        });
                    }
                  });
                }
              } catch (e) {
                console.warn(`Failed to add region: ${(e as Error).message}`);
              }
            }
          }
        });
        addRegionsTimeoutRef.current = null;
      }, 0);
    },
    [clipOriginalStartSeconds, duration, activeClip?.id]
  );

  useEffect(() => {
    if (
      !isLoading &&
      wavesurferRef.current &&
      regionsPluginRef.current &&
      activeClip &&
      duration > 0
    ) {
      updateSilenceRegions(silenceData);
    }
  }, [silenceData, isLoading, updateSilenceRegions, duration, activeClip]);

  useEffect(() => {
    const ws = wavesurferRef.current;
    if (ws) {
      const currentZoom = ws.options.minPxPerSec || 15;
      setZoomLevel(currentZoom);
    }
  }, [debouncedZoomTrigger]);

  const [zoomLevel, setZoomLevel] = useState(1);

  const handleZoom = (newZoom: number) => {
    const ws = wavesurferRef.current;
    if (!ws) return;

    const minZoom = 1;
    const maxZoom = 150;
    const finalZoom = Math.max(minZoom, Math.min(newZoom, maxZoom));

    if (finalZoom !== ws.options.minPxPerSec) {
      const currentZoom = ws.options.minPxPerSec || 15;
      const currentScroll = ws.getScroll();
      const containerWidth = ws.getWidth();
      const centerX = containerWidth / 2;
      const scale = finalZoom / currentZoom;
      const targetScroll = (currentScroll + centerX) * scale - centerX;

      ws.zoom(finalZoom);
      ws.setScroll(Math.max(0, targetScroll));
      scrollPositionRef.current = Math.max(0, targetScroll);

      setZoomTrigger((p) => p + 1);
    }
  };

  const handlePlayPause = useCallback(() => {
    if (wavesurferRef.current && !isLoading) {
      const promise = wavesurferRef.current.playPause();
      if (promise) {
        promise.catch((err) => {
          if (err.name !== "AbortError") {
            console.error("Playback error:", err);
          }
        });
      }
    }
  }, [isLoading]);

  const getSilencePoints = useCallback(() => {
    const points: number[] = [];
    activeSilences.forEach(period => {
      points.push(period.start - clipOriginalStartSecondsRef.current);
      points.push(period.end - clipOriginalStartSecondsRef.current);
    });
    return points.sort((a, b) => a - b);
  }, [activeSilences]);

  const handleJumpToPreviousSilencePoint = useCallback(() => {
    if (!wavesurferRef.current || activeSilences.length === 0) return;

    const currentTime = wavesurferRef.current.getCurrentTime();
    const points = getSilencePoints();

    const epsilon = 0.001; // Small value to avoid floating point issues and ensure movement

    let targetTime = 0;
    for (let i = points.length - 1; i >= 0; i--) {
      if (points[i] < currentTime - epsilon) {
        targetTime = points[i];
        break;
      }
    }
    isUserSeekingRef.current = true;
    syncCurrentTime(targetTime);
    wavesurferRef.current.setTime(targetTime);
    scheduleDavinciPlayheadSync(targetTime);
  }, [activeSilences, getSilencePoints, syncCurrentTime, scheduleDavinciPlayheadSync]);

  const handleJumpToNextSilencePoint = useCallback(() => {
    if (!wavesurferRef.current || activeSilences.length === 0) return;

    const currentTime = wavesurferRef.current.getCurrentTime();
    const points = getSilencePoints();

    const epsilon = 0.001; // Small value to avoid floating point issues and ensure movement

    let targetTime = wavesurferRef.current.getDuration();
    for (let i = 0; i < points.length; i++) {
      if (points[i] > currentTime + epsilon) {
        targetTime = points[i];
        break;
      }
    }
    isUserSeekingRef.current = true;
    syncCurrentTime(targetTime);
    wavesurferRef.current.setTime(targetTime);
    scheduleDavinciPlayheadSync(targetTime);
  }, [activeSilences, getSilencePoints, syncCurrentTime, scheduleDavinciPlayheadSync]);

  usePlaybackControls({
    wavesurfer: wavesurferRef.current,
    onPlayPause: handlePlayPause,
    onRateChange: setPlaybackRate,
    onJumpToPreviousSilencePoint: handleJumpToPreviousSilencePoint,
    onJumpToNextSilencePoint: handleJumpToNextSilencePoint,
  });

  const toggleSkipRegions = useCallback(
    () => setSkipSilences(!useGlobalStore.getState().skipSilences),
    [setSkipSilences]
  );

  const handleKeyDown = useCallback(
    (event: KeyboardEvent) => {
      if (event.key === " ") {
        event.preventDefault();
        handlePlayPause();
        return;
      }
      if (
        !wavesurferRef.current ||
        isLoading ||
        !duration ||
        isPlaying ||
        currentProjectFrameRate <= 0
      )
        return;
    },
    [isLoading, duration, isPlaying, currentProjectFrameRate, handlePlayPause]
  );

  useEffect(() => {
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [handleKeyDown]);

  const skipClass = useMemo(() => {
    return skipRegionsEnabled
      ? "text-amber-500 hover:text-amber-400"
      : "text-stone-500 dark:hover:text-gray-400";
  }, [skipRegionsEnabled]);

  const skipTitle = useMemo(() => {
    return skipRegionsEnabled
      ? "Disable skipping silent regions"
      : "Enable skipping silent regions";
  }, [skipRegionsEnabled]);

  const SkipButton = useMemo(() => {
    return memo(function SkipButton() {
      return (
        <button
          onClick={toggleSkipRegions}
          className={`p-1.5 rounded flex items-center text-xs whitespace-nowrap gap-1`}
          title={skipTitle}
        >
          <RedoDotIcon className={`mr-1 ${skipClass} w-5 h-5`} />
          <span className={`hidden [@media(min-width:30rem)]:flex ${skipRegionsEnabled ? "text-stone-300" : "text-stone-500"} w-12 `}>
            {skipRegionsEnabled ? (
              <div><span className="text-stone-400 font-light">Skip</span> <span className="font-medium text-stone-300">ON</span></div>
            )
              : "Skip OFF"}
          </span>
        </button>
      );
    });
  }, [toggleSkipRegions, skipClass, skipTitle, skipRegionsEnabled]);

  const sliderClassName =
    "absolute top-2 right-2 z-10 transition-opacity duration-300 ease-in-out";

  const maxZoomSteps = 10;
  const handleZoomInClick = () => {
    const currentZoom = zoomLevel;
    const newZoom = Math.min(150, currentZoom + 150 / maxZoomSteps);
    handleZoom(newZoom);
    setZoomLevel(newZoom);
  };

  const handleZoomOutClick = () => {
    const currentZoom = zoomLevel;
    const newZoom = Math.max(1, currentZoom - 150 / maxZoomSteps);
    handleZoom(newZoom);
    setZoomLevel(newZoom);
  };

  return (
    <div className="h-full flex flex-col">
      <div className="grow min-h-0 min-w-0">
        <div
          ref={waveformContainerRef}
          id="waveform"
          className="h-full w-full bg-[#212126] border border-b-0 rounded-tr-sm rounded-tl-sm box-border overflow-hidden relative min-w-1 min-h-1"
        >
          <div
            className={`${sliderClassName} p-1 ${!isPlaying && !isThresholdDragging ? "opacity-100" : "opacity-0 pointer-events-none"
              }`}
          >
            <ZoomSlider
              min={1}
              max={150}
              step={1}
              value={[zoomLevel]}
              onValueChange={(value) => {
                setZoomLevel(value[0]);
                handleZoom(value[0]);
              }}
              onZoomIn={handleZoomInClick}
              onZoomOut={handleZoomOutClick}
              className="w-18 sm:w-24"
            />
          </div>

          {/* Threshold overlay line */}
          {isThresholdDragging && (
            <div
              className="absolute w-full h-px rounded-full bg-teal-500 z-20 opacity-100 shadow-[0_0_10px_rgba(61,191,251,0.9)]"
              style={{ top: `${(1 - dbToVisual(threshold, waveformScale)) * 100}%` }}
            />
          )}

          {isLoading && (
            <div className="absolute inset-0 flex items-end justify-end p-5 bg-gray-800/20 bg-opacity-50 text-white/60 z-10">
              <LoaderCircleIcon className="text-gray-500/40 animate-spin" />
            </div>
          )}
        </div>
      </div>

      <div className="rounded-none border-0 mt-0 pt-1 overflow-hidden shrink-0">
        <div
          ref={minimapContainerRef}
          className="max-h-10 w-full bg-[#131316] border rounded-b-xs box-border overflow-hidden"
        ></div>
        <div className="flex items-center gap-1">
          <div className="w-full items-center flex justify-start py-2 gap-0.5 md:gap-2 p-1">
            <button
              onClick={handlePlayPause}
              disabled={isLoading || !duration}
              className="text-gray-400 hover:text-amber-50 focus-visible:outline-0 focus-visible:text-amber-50"
            >
              {isPlaying ? (
                <PauseIcon className="p-1.5 w-8 h-8" />
              ) : (
                <PlayIcon className="p-1.5 w-8 h-8" />
              )}
            </button>
            {!isLoading && duration > 0 && <SkipButton />}
            {!isLoading && duration > 0 && (
              <TimecodeDisplay
                duration={duration}
                frameRate={projectFrameRate}
              />
            )}
          </div>
          {!isLoading && playbackRate !== 1 && (
            <div className="p-1.5 gap-1 rounded flex items-center text-xs font-mono text-zinc-400" title="Playback Speed">
              {playbackRate > 1 ?
                (<FastForwardIcon className="text-amber-500 w-4 h-4" />) :
                (<FastForwardIcon className="text-teal-500 rotate-180 w-4 h-4" />)
              }

              <span>{playbackRate.toFixed(2)}x</span>
            </div>
          )}
          <div className="flex justify-end pr-2 sm:pr-2 w-full gap-2 font-mono text-sm items-center">
            <div className="flex justify-end pr-0 w-full gap-2 font-mono text-sm items-center">
              <div className="flex items-center gap-1 text-sm">
                {activeSilences.length > 0 && (
                  <button
                    onClick={handleJumpToPreviousSilencePoint}
                    className="text-gray-500 hover:text-zinc-300"
                    title="Jump to previous silence point"
                  >
                    <ChevronLeftIcon className="w-4 h-4" />
                  </button>
                )}
                <AudioWaveformIcon className="text-gray-500 w-5 h-5" />
                {activeSilences.length > 0 && (
                  <button
                    onClick={handleJumpToNextSilencePoint}
                    className="text-gray-500 hover:text-zinc-300"
                    title="Jump to next silence point"
                  >
                    <ChevronRightIcon className="w-4 h-4" />
                  </button>
                )}
              </div>
              <span>{silenceData ? activeSilences.length : undefined}</span>
              <span className="text-gray-600 invisible sm:visible">|</span>
              <span className="hidden sm:flex space-x-0 gap-1">
                {formatDuration(totalSilenceDuration).map((part, index) => (
                  <React.Fragment key={index}>
                    <span className="text-white">{part.value}</span>
                    <span className="text-gray-400">{part.unit}</span>
                    {index < formatDuration(totalSilenceDuration).length - 1 &&
                      " "}
                  </React.Fragment>
                ))}
              </span>
            </div>
          </div>
        </div>
      </div>
      {regionContextMenu &&
        createPortal(
          <div
            style={{
              position: "fixed",
              top: Math.min(regionContextMenu.y, window.innerHeight - 84),
              left: Math.min(regionContextMenu.x, window.innerWidth - 190),
            }}
            onMouseDown={(e) => e.stopPropagation()}
            className="bg-popover text-popover-foreground z-50 min-w-[8rem] overflow-hidden rounded-md border p-1 shadow-md animate-in fade-in-0 zoom-in-95"
          >
            <button
              type="button"
              onClick={handleToggleIgnoreRegion}
              className="hover:bg-accent hover:text-accent-foreground relative flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-xs outline-hidden select-none"
            >
              {regionContextMenu.isIgnored ? (
                <>
                  <EyeIcon className="h-3 w-3 text-teal-400" />
                  <span>Restore Silence</span>
                </>
              ) : (
                <>
                  <EyeOffIcon className="h-3 w-3 text-zinc-400" />
                  <span>Ignore Silence</span>
                </>
              )}
            </button>
            {regionContextMenu.isModified &&
              regionContextMenu.modificationIds.length > 0 && (
                <button
                  type="button"
                  onClick={handleResetModifiedRegion}
                  className="hover:bg-accent hover:text-accent-foreground relative flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-xs outline-hidden select-none"
                >
                  <RotateCcwIcon className="h-3 w-3 text-violet-400" />
                  <span>Reset Region</span>
                </button>
              )}
          </div>,
          document.body
        )}
    </div>
  );
};

export default WaveformPlayer;
