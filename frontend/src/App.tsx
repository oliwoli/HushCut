import React, { Activity, startTransition } from "react";
import { scan } from "react-scan";
scan({
  enabled: false,
});

import { useEffect, useMemo, useRef, useState, useCallback } from "react";
import deepEqual from "fast-deep-equal";
import { toast } from "sonner";

import {
  CloseApp,
  DownloadFFmpeg,
  GetFFmpegStatus,
  GetGoServerPort,
  MixdownCompoundClips,
  MixdownLinkedAudio,
  ProcessProjectAudio,
  SyncWithDavinci,
  MakeFinalTimeline,
  OpenDevTools,
  IsDev,
  GetSettings,
  SetDavinciPlayhead,
} from "@wails/go/main/App";

import { GetPythonReadyStatus, GetToken } from "@wails/go/main/App";
import { EventsEmit, EventsOn, isBrowserEnvironment } from "@wails/runtime";
import { main } from "@wails/go/models";

import WaveformPlayer from "./components/audio/waveformPlayer";
import RemoveSilencesButton, {
  deriveAllClipDetectionParams,
  prepareProjectDataWithEdits,
} from "./lib/PythonRunner";
import { ActiveClip, DetectionParams } from "./types";
import {
  buildDisplayClips,
  createActiveFileFromDisplayClip,
  DisplayClip,
} from "./lib/clipUtils";
import { usePrevious, useWindowFocus } from "./hooks/hooks";
import ClipSelector from "./components/ui-custom/clipSelector";
import GlobalAlertDialog from "./components/ui-custom/GlobalAlertDialog";
import { createPortal } from "react-dom";
import { ThresholdControl } from "./components/controls/ThresholdControl";
import { TitleBar } from "./titlebar";

import { useAppState } from "./stores/appSync";

import {
  defaultParameters,
  useClipStore,
  useGlobalStore,
  usePlaybackStore,
  useTimecodeStore,
} from "@/stores/clipStore";
import { SilenceControls } from "./components/controls/SilenceControls";
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from "./components/ui/drawer";

import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"

import { Button } from "./components/ui/button";
import { Progress } from "./components/ui/progress";
import { DavinciSettings } from "./components/controls/DavinciSettings";
import { useUiStore } from "./stores/uiStore";
import { InfoDialog } from "./InfoDialog";
import { SettingsDialog } from "./SettingsDialog";
import Timecode, { FRAMERATE } from "smpte-timecode";
import { Toaster } from "./components/ui/sonner";
import { PeakMeter } from "./components/audio/peakMeter";
import { initializeProgressListeners } from "./stores/progressStore";
import ErrorBoundary from "./components/ErrorBoundary";
import { ChevronRightIcon, LoaderCircleIcon, RefreshCwIcon, CodeIcon } from "lucide-react";
import DownloadPrompt from "./components/ui-custom/DownloadPrompt";
import { sanitizeProjectDataForComparison } from "./lib/utils";

const getDefaultDetectionParams = (): DetectionParams => ({
  loudnessThreshold: defaultParameters.threshold,
  minSilenceDurationSeconds: defaultParameters.minDuration,
  minContent: defaultParameters.minContent,
  paddingLeftSeconds: defaultParameters.paddingLeft,
  paddingRightSeconds: defaultParameters.paddingRight,
  // If you want to store paddingLocked per-clip, add it here:
  // paddingLocked: true,
});

const createActiveFileFromTimelineItem = (
  item: main.TimelineItem,
  port: number,
  fps: number
): ActiveClip | null => {
  if (
    !item.processed_file_name ||
    typeof item.source_start_frame !== "number" ||
    typeof item.source_end_frame !== "number"
  ) {
    console.warn(
      "TimelineItem is missing critical data (ProcessedFileName, SourceStartFrame, or SourceEndFrame):",
      item
    );
    return null;
  }
  const id = item.id || item.processed_file_name; // Prefer item.ID if available and unique
  const clipStartSeconds = item.source_start_frame / fps;
  const clipEndSeconds = item.source_end_frame / fps;

  return {
    id: id,
    name: item.name || "Unnamed Track Item", // Fallback for name
    sourceFilePath: item.source_file_path,
    processedFileName: item.processed_file_name,
    previewUrl: `http://localhost:${port}/render_clip?file=${encodeURIComponent(
      item.processed_file_name
    )}&start=${clipStartSeconds}&end=${clipEndSeconds}`,
    sourceStartFrame: item.source_start_frame,
    sourceEndFrame: item.source_end_frame,
    startFrame: item.start_frame,
    duration: item.duration,
  };
};

function supportsBackdropFilter() {
  const ua = navigator.userAgent;
  const isWebKitGTK = ua.includes("Linux") && ua.includes("WebKit") && !ua.includes("Chrome");
  console.log("user agent: ", ua);
  console.log("is webkit: ", isWebKitGTK);
  if (isWebKitGTK) return false;

  return CSS.supports("backdrop-filter", "blur(5px)");
}

const Status = {
  Unknown: 0,
  Ready: 1,
  Missing: 2,
};

function AppContent() {
  const [isDev, setIsDev] = useState(false);
  const [ffmpegStatus, setFFmpegReady] = useState(Status.Unknown);
  const prevFfmpegStatus = usePrevious(ffmpegStatus);
  const ffmpegStatusRef = useRef(ffmpegStatus);
  ffmpegStatusRef.current = ffmpegStatus;

  // const [hasValidLicense, setHasValidLicense] = useState<boolean | null>(null);
  const [pythonReady, setPythonReady] = useState<boolean | null>(null);
  const pythonReadyRef = useRef<boolean | null>(null);
  pythonReadyRef.current = pythonReady;

  useEffect(() => {
    IsDev().then(setIsDev).catch(() => {});
  }, []);

  useEffect(() => {
    EventsOn("ffmpeg:status", (status) => {
      console.log("Received ffmpeg status from backend:", status);
      setFFmpegReady(status);
      ffmpegStatusRef.current = status;
    });

    // fallback, probably not needed
    const checkInitialStatus = async () => {
      const isFfmpegReady = await GetFFmpegStatus();
      // Only set if status is still unknown
      if (ffmpegStatus === Status.Unknown) {
        setFFmpegReady(isFfmpegReady);
        ffmpegStatusRef.current = isFfmpegReady;
      }
    };
    checkInitialStatus();
  }, []);


  useEffect(() => {
    const checkInitialStatus = async () => {
      const pyReady = await GetPythonReadyStatus();
      setPythonReady(pyReady);
      pythonReadyRef.current = pyReady;
    };
    checkInitialStatus(); // Check status on component mount

    const unsubscribe = EventsOn("pythonStatusUpdate", (data) => {
      if (data && typeof data.isReady === "boolean") {
        console.log(`Event: Python status changed to ${data.isReady}`);
        setPythonReady(data.isReady);
        pythonReadyRef.current = data.isReady;
        if (data.isReady) {
          console.log("Python backend is now ready, triggering automatic initial sync.");
          handleSyncRef.current();
        }
      }
    });

    const unsubscribeCriticalError = EventsOn("app:criticalError", (msg) => {
      console.error("Critical error from backend:", msg);
      toast.error(String(msg));
    });

    const unsubscribeSyncRequest = EventsOn("requestSync", () => {
      console.log("Received requestSync event, initiating sync...");
      handleSyncRef.current();
    });

    return () => {
      if (typeof unsubscribe === "function") unsubscribe(); // Cleanup listener
      if (typeof unsubscribeCriticalError === "function") unsubscribeCriticalError();
      if (typeof unsubscribeSyncRequest === "function") unsubscribeSyncRequest();
    };
  }, []); // runs once on mount

  const [httpPort, setHttpPort] = useState<number | null>(null);
  const setToken = useAppState((s) => s.setToken);

  const syncTaskIDRef = useRef<string | null>(null);
  const finalTimelineTaskID = useRef<string | null>(null);
  const isBusy = useAppState((s) => s.isBusy);
  const setBusy = useAppState((s) => s.setBusy);
  const isSyncPaused = useAppState((s) => s.isSyncPaused);
  const setSyncPaused = useAppState((s) => s.setSyncPaused);

  const syncing = useAppState((s) => s.syncing);
  const setSyncing = useAppState((s) => s.setSyncing);

  const setHasProjectData = useAppState((s) => s.setHasProjectData);
  const setTimelineName = useAppState((s) => s.setTimelineName);

  const currentClipId = useClipStore((s) => s.currentClipId);
  const setCurrentClipId = useClipStore((s) => s.setCurrentClipId);
  const pendingSelectionRef = useRef<string | null>(null);
  const [pendingRemoveSilences, setPendingRemoveSilences] = useState(false);

  const [projectDataVersion, setProjectDataVersion] = useState(0);

  const projectDataRef =
    useRef<main.ProjectDataPayload | null>(null);

  const setTimecode = useTimecodeStore((s) => s.setTimecode);
  const currTimecode = useTimecodeStore((s) => s.timecode);
  const audioItems = projectDataRef.current?.timeline?.audio_track_items || [];
  const linkedAudioGroups = projectDataRef.current?.timeline?.linked_audio_groups;
  const timelineFps = projectDataRef.current?.timeline?.fps || 30;

  const displayClips = useMemo(() => {
    return buildDisplayClips(audioItems, linkedAudioGroups);
  }, [audioItems, linkedAudioGroups, projectDataVersion]);

  useEffect(() => {
    const mapping: Record<string, string> = {};
    const reverseMapping: Record<string, string[]> = {};
    const itemsMap: Record<string, main.TimelineItem> = {};
    for (const item of audioItems) {
      if (item.id) {
        itemsMap[item.id] = item;
      }
    }
    for (const clip of displayClips) {
      if (clip.is_linked_group && clip.constituent_item_ids) {
        reverseMapping[clip.id] = clip.constituent_item_ids;
        for (const cid of clip.constituent_item_ids) {
          mapping[cid] = clip.id;
        }
      }
    }
    useClipStore.getState().setClipToGroupMapping(mapping, reverseMapping, itemsMap);
  }, [displayClips, audioItems]);

  useEffect(() => {
    if (displayClips.length === 0) {
      setCurrentClipId(null);
      return;
    }
    if (currTimecode && !pendingSelectionRef.current) {
      const currentFrame = currTimecode.frameCount;

      const clipAtTimecode = displayClips.find(
        (clip) =>
          currentFrame >= clip.start_frame && currentFrame < clip.end_frame
      );
      if (clipAtTimecode) {
        // Update current clip ID if changed, preserving local view within the active group
        const isCurrentInThisClip =
          clipAtTimecode.id === currentClipId ||
          Boolean(clipAtTimecode.constituent_item_ids?.includes(currentClipId || ""));
        if (!isCurrentInThisClip) {
          setCurrentClipId(clipAtTimecode.id);
        }
      } else if (!currentClipId) {
        setCurrentClipId(displayClips[0]?.id || null);
      }
    } else if (!currentClipId) {
      setCurrentClipId(displayClips[0]?.id || null);
    }
  }, [currTimecode, displayClips, timelineFps]);

  const currentActiveClip = useMemo(() => {
    if (!projectDataRef.current || !httpPort || displayClips.length === 0) {
      return null;
    }

    const fps = projectDataRef.current.timeline.fps;

    if (currentClipId) {
      // 1. Direct match on a display clip (combined group or standalone clip)
      const exactDisplayClip = displayClips.find((clip) => clip.id === currentClipId);
      if (exactDisplayClip) {
        return createActiveFileFromDisplayClip(exactDisplayClip, httpPort, fps);
      }

      // 2. Local view constituent item match (render individual track item audio/waveform)
      const constituentItem = audioItems.find((it) => it.id === currentClipId);
      if (constituentItem) {
        return createActiveFileFromTimelineItem(constituentItem, httpPort, fps);
      }
    }

    let clipToDisplay = currentClipId
      ? displayClips.find(
          (clip) =>
            clip.id === currentClipId ||
            Boolean(clip.constituent_item_ids?.includes(currentClipId))
        )
      : displayClips[0];

    // Fallback if the ID wasn't found (e.g., during a state transition)
    if (!clipToDisplay) {
      clipToDisplay = displayClips[0];
    }

    return createActiveFileFromDisplayClip(
      clipToDisplay,
      httpPort,
      fps
    );
  }, [projectDataRef.current, httpPort, currentClipId, displayClips, audioItems]);

  const handleSync = async (isManual = false) => {
    if (isManual) {
      EventsEmit("clearAlertSuppression");
      setBusy(false);
    }
    if (isBusy && !isManual) {
      console.log("Sync skipped: App is busy.");
      return;
    }
    if (isSyncPaused) {
      console.log("Sync paused. Skipping sync.");
      return;
    }
    if (!pythonReadyRef.current) {
      console.log("python backend not yet ready. Skipping sync.");
      return;
    }
    console.log("syncing...");
    if (ffmpegStatusRef.current == Status.Unknown) {
      return;
    }

    if (ffmpegStatus == Status.Missing) {
      EventsEmit("showDownloadPrompt", {
        title: "FFmpeg Download Needed",
        message:
          "FFmpeg is required for HushCut to work. Would you like to download it now?",
        successTitle: "Done!",
        successMessage: "Download completed.",
        onDownload: async () => {
          ffmpegStatus == Status.Unknown;
          try {
            await DownloadFFmpeg();
            setFFmpegReady(Status.Ready);
          } catch (err) {
            toast.error("Failed to download FFmpeg: " + err);
            setFFmpegReady(Status.Missing);
          }
        },
        taskFileName: "ffmpeg.zip",
      });
      return;
    }
    setBusy(true);
    setSyncing(true);

    const conditionalSetProjectData = async (
      newData: main.ProjectDataPayload | null
    ) => {
      if (newData) {
        const isPlaying = usePlaybackStore.getState().isPlaying;
        if (!isPlaying) {
          const timecode = Timecode(
            newData.timeline.curr_timecode,
            newData.timeline.fps as FRAMERATE
          );
          setTimecode(timecode);
        }
        setHasProjectData(true);
        if (newData.timeline?.name) {
          setTimelineName(newData.timeline.name);
        }
      } else {
        setHasProjectData(false);
        setTimelineName(null);
      }

      const newProjectDataSanitized = sanitizeProjectDataForComparison(newData);
      const currentProjectDataSanitized = sanitizeProjectDataForComparison(projectDataRef?.current)

      if (!deepEqual(currentProjectDataSanitized, newProjectDataSanitized)) {
        projectDataRef.current = newData;
        setProjectDataVersion((v) => v + 1);
        console.log("task result: Project data updated.");

        if (!newData) return;
        const results = await Promise.allSettled([
          ProcessProjectAudio(newData),
          MixdownCompoundClips(newData),
          MixdownLinkedAudio(newData),
        ]);
        results.forEach((result, idx) => {
          if (result.status === "rejected") {
            console.error(`Audio post-processing task ${idx} failed:`, result.reason);
          }
        });
        if (results[0].status === "rejected") {
          toast.warning(
            "Some audio files could not be processed — source media may be offline or missing."
          );
        }
      } else {
        console.log(
          "task result: New project data is identical to current; skipping state update for projectData."
        );
      }
    };

    try {
      const response = await SyncWithDavinci();
      console.log("SyncWithDavinci response from Go:", response);
      setSyncing(false);

      if (response && response.alertIssued) {
        console.warn(
          "Sync operation resulted in an alert (issued by Go). Message:",
          response.message
        );
        conditionalSetProjectData(response.data || null);
        setBusy(false);
        setSyncing(false);
      } else if (response && response.status !== "success") {
        console.error(
          "Sync failed (Python reported error, no global alert by Go):",
          response.message
        );
        projectDataRef.current = null;
        setHasProjectData(false);
        setBusy(false);
        setSyncing(false);
      } else if (response && response.status === "success") {
        syncTaskIDRef.current = response.taskID;
        console.log("syncing started with task ID", response.taskID);
        await conditionalSetProjectData(response.data);
        setBusy(false);
        setSyncing(false);
      } else {
        alert("SyncWithDavinci: Unexpected response structure from Go");
        console.error(
          "SyncWithDavinci: Unexpected response structure from Go",
          response
        );
        projectDataRef.current = null;
        setHasProjectData(false);
        setTimelineName(null);
        setBusy(false);
        setSyncing(false);
      }
    } catch (err: any) {
      console.error("Error calling SyncWithDavinci or Go-level error:", err);
      projectDataRef.current = null;
      setHasProjectData(false);
      setTimelineName(null);
      if (!err.alertIssued) {
        const errorMessage =
          err.message ||
          (typeof err === "string" ? err : "An unknown error occurred.");
        EventsEmit("showAlert", {
          title: "Sync Error",
          message: `Error during Sync operation:\n${errorMessage}`,
          severity: "error",
        });
      }
      setBusy(false);
      setSyncing(false);
    }
  };

  const handleSyncRef = useRef(handleSync);
  handleSyncRef.current = handleSync;

  useEffect(() => {
    if (projectDataRef.current?.timeline?.name)
      setTimelineName(projectDataRef.current?.timeline?.name);
  }, [handleSync]);


  // // TASK RESULT
  // useEffect(() => {
  //   const handler = async (data: any) => {
  //     // SYNC RESULT
  //     if (data.taskID === syncTaskIDRef.current) {
  //       cancelPendingSync();
  //     }

  //     // REMOVE SILENCES ACTION RESULT
  //     if (data.taskID === finalTimelineTaskID.current) {
  //       console.log("got a result for remove silences action. - ", data.taskID);
  //       setPendingRemoveSilences(false);
  //       setBusy(false);
  //       setSyncPaused(false);
  //     }
  //   }

  //   const taskResultEvent = EventsOn("taskResult", handler);

  //   return () => {
  //     if (taskResultEvent) taskResultEvent();
  //   }
  // }, [])


  useEffect(() => {
    console.count("ffmpegReady useEffect ran");
    if (ffmpegStatus === Status.Unknown) {
      return;
    }
    if (ffmpegStatus === Status.Ready && prevFfmpegStatus !== Status.Ready) {
      console.log("FFmpeg is ready, calling handleSync (via ref).");
      handleSyncRef.current();
    }
    // This handles the case where the initial check finds FFmpeg is NOT ready.
    else if (
      ffmpegStatus === Status.Missing &&
      prevFfmpegStatus === Status.Unknown
    ) {
      console.log(
        "Initial FFmpeg check failed, calling handleSync (via ref) to show alert."
      );
      handleSyncRef.current();
    }
  }, [ffmpegStatus, prevFfmpegStatus]);

  useEffect(() => {
    const hasBlur = supportsBackdropFilter();
    document.body.classList.add(hasBlur ? "has-blur" : "no-blur");
    initializeProgressListeners();
  }, []);

  const initHasRun = useRef(false);

  useEffect(() => {
    const initializeApp = async () => {
      // Guard to ensure this logic only runs once
      if (initHasRun.current) return;
      initHasRun.current = true;

      console.log(
        "App.tsx: Backend is ready, proceeding with initialization..."
      );

      try {
        const port = await GetGoServerPort();
        if (!port || port <= 0) {
          throw new Error(`Received invalid port: ${port}`);
        }

        console.log("App.tsx: HTTP Server Port received:", port);
        setHttpPort(port);

        const [isFfmpegReady, pyReady, goToken] = await Promise.all([
          GetFFmpegStatus(),
          GetPythonReadyStatus(),
          GetToken(),
        ]);

        setToken(goToken);
        setFFmpegReady(isFfmpegReady);
        ffmpegStatusRef.current = isFfmpegReady;
        setPythonReady(pyReady);
        pythonReadyRef.current = pyReady;

        console.log("App.tsx: Initial FFmpeg status:", isFfmpegReady);
        console.log("App.tsx: Initial Python status:", pyReady);

        GetSettings().then((settings: any) => {
          if (settings && typeof settings.autoAdvanceClip === "boolean") {
            useGlobalStore.getState().setAutoAdvanceClip(settings.autoAdvanceClip);
          }
          if (settings?.knobDragDirection === "vertical" || settings?.knobDragDirection === "horizontal") {
            useUiStore.getState().setKnobDragDirection(settings.knobDragDirection);
          }
          if (settings?.waveformScale === "linear" || settings?.waveformScale === "logarithmic") {
            useUiStore.getState().setWaveformScale(settings.waveformScale);
          }
        }).catch(() => {});

        if (isFfmpegReady && pyReady) {
          handleSyncRef.current();
        }
      } catch (err) {
        console.error("App.tsx: Error during app initialization:", err);
        setHttpPort(null);
      }
    };

    const unsubscribeGoListener = EventsOn("go:ready", initializeApp);

    const checkIsAlreadyReady = async () => {
      const port = await GetGoServerPort();
      if (port > 0) {
        // fallback, probably not needed
        console.log("App.tsx: Go backend was already ready. Initializing...");
        initializeApp();
      }
    };

    checkIsAlreadyReady();

    return () => {
      unsubscribeGoListener();
    };
  }, []);


  useEffect(() => {
    const handleProjectData = (data: main.ProjectDataPayload) => {
      console.log(
        "Event: projectDataReceived in App.tsx, setting state.",
        data
      );
      projectDataRef.current = data;
      setHasProjectData(!!data);
      if (data?.timeline?.name) {
        setTimelineName(data.timeline.name);
      }
      if (data?.timeline?.curr_timecode) {
        const isPlaying = usePlaybackStore.getState().isPlaying;
        if (!isPlaying) {
          const timecode = Timecode(
            data.timeline.curr_timecode,
            data.timeline.fps as FRAMERATE
          );
          setTimecode(timecode);
        }
      }
      setProjectDataVersion((v) => v + 1);
    };
    const unsubscribe = EventsOn("projectDataReceived", handleProjectData);

    const handleProjectDataUpdated = (data: main.ProjectDataPayload) => {
      console.log(
        "Event: projectDataUpdated in App.tsx, hydrating link groups.",
        data
      );
      projectDataRef.current = data;
      setHasProjectData(!!data);
      if (data?.timeline?.name) {
        setTimelineName(data.timeline.name);
      }
      if (data?.timeline?.curr_timecode) {
        const isPlaying = usePlaybackStore.getState().isPlaying;
        if (!isPlaying) {
          const timecode = Timecode(
            data.timeline.curr_timecode,
            data.timeline.fps as FRAMERATE
          );
          setTimecode(timecode);
        }
      }
      setProjectDataVersion((v) => v + 1);
      if (data) {
        MixdownLinkedAudio(data).catch((err) =>
          console.error("Error pre-mixing linked audio on projectDataUpdated:", err)
        );
      }
    };
    const unsubscribeUpdated = EventsOn("projectDataUpdated", handleProjectDataUpdated);

    return () => {
      if (typeof unsubscribe === "function") unsubscribe();
      if (typeof unsubscribeUpdated === "function") unsubscribeUpdated();
    };
  }, []);

  const syncTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const syncMouseUpListenerRef = useRef<(() => void) | null>(null);

  const cancelPendingSync = () => {
    if (syncTimeoutRef.current) {
      clearTimeout(syncTimeoutRef.current);
      syncTimeoutRef.current = null;
    }
    if (syncMouseUpListenerRef.current) {
      window.removeEventListener("mouseup", syncMouseUpListenerRef.current, {
        capture: true,
      });
      syncMouseUpListenerRef.current = null;
    }
  };

  useEffect(() => {
    if (!isBusy && pendingSelectionRef.current) {
      setCurrentClipId(pendingSelectionRef.current);
      console.log("Applying pending selection:", pendingSelectionRef.current);
      pendingSelectionRef.current = null;
    }
  }, [isBusy, pendingSelectionRef.current, setCurrentClipId]);

  useEffect(() => {
    if (!isBusy && pendingRemoveSilences) {
      console.log("Executing pending Remove Silences action.");
      // Trigger the actual action here
      handleRemoveSilencesAction();
      setPendingRemoveSilences(false);
    }
  }, [isBusy, pendingRemoveSilences]);

  const handleRemoveSilencesAction = async () => {
    if (!projectDataRef.current) {
      console.error("Cannot run Remove Silences: projectData is null.");
      return;
    }
    // This logic is duplicated from PythonRunner.tsx's handleClick
    // It's necessary here because App.tsx is responsible for triggering the action
    // after a pending state.
    const clipStoreState = useClipStore.getState();
    const timelineItems = projectDataRef.current?.timeline?.audio_track_items ?? [];
    const currentClipParams = deriveAllClipDetectionParams(
      timelineItems,
      clipStoreState
    );
    const keepSilence = useGlobalStore.getState().keepSilence;

    try {
      setSyncPaused(true);
      setBusy(true);
      const dataToSend = await prepareProjectDataWithEdits(
        projectDataRef.current,
        currentClipParams,
        keepSilence,
        getDefaultDetectionParams()
      );

      if (dataToSend) {
        console.log("Executing pending: Making final timeline...");
        const makeNewTimeline = useGlobalStore.getState().makeNewTimeline;
        const response = await MakeFinalTimeline(dataToSend, makeNewTimeline);
        if (!response || response.status === "error") {
          const errMessage =
            response?.message ||
            "Unknown error occurred in timeline generation.";
          console.error(
            "Executing pending: Timeline generation failed:",
            errMessage
          );
          // TODO: Add error message
          return;
        }
        console.log(
          "Executing pending: 'HushCut Silences' process finished successfully."
        );
      }
      setBusy(false);
    } catch (error) {
      setBusy(false);
      console.error(
        "Executing pending: Error during 'HushCut Silences' process:",
        error
      );
      // TODO: Add error message
    }
  };

  const handleFocusWithDragDelay = () => {
    cancelPendingSync();

    const executeSyncAndCleanup = () => {
      cancelPendingSync();

      console.log("Drag-friendly delay is over. Executing sync.");
      handleSync(true);
    };

    syncMouseUpListenerRef.current = executeSyncAndCleanup;

    window.addEventListener("mouseup", syncMouseUpListenerRef.current, {
      capture: true,
    });

    // Set a fallback timeout for non-mouse focus (e.g., Alt+Tab).
    syncTimeoutRef.current = setTimeout(() => {
      executeSyncAndCleanup();
    }, 1200);
  };

  const handleBlur = () => {
    console.log("Tab is blurred, cancelling any pending sync operation.");
    cancelPendingSync();
    if (usePlaybackStore.getState().isPlaying) {
      const tc = useTimecodeStore.getState().timecode;
      if (tc) {
        SetDavinciPlayhead(tc.toString()).catch((err) => {
          console.error("Error setting DaVinci playhead on blur:", err);
        });
      }
    }
  };

  useWindowFocus(handleFocusWithDragDelay, handleBlur, {
    fireOnMount: false,
    throttleMs: 500,
  });

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      cancelPendingSync();
    };
  }, []);

  const handleAudioClipSelection = (selectedItemId: string) => {
    // immediately set the current clip id for instant ui update
    setCurrentClipId(selectedItemId);
    if (isBusy) {
      // if the app is currently syncing, the selection might change,
      // so we make sure to change the selection again after it's finished syncing
      pendingSelectionRef.current = selectedItemId;
      console.log("App is busy, pending selection set to:", selectedItemId);
      return;
    }
    console.log(
      "FileSelector onFileChange: currentClipId set to:",
      selectedItemId
    );

    startTransition(() => {
      // anything that eventually leads to waveform update
      // (often nothing else is needed — React will deprioritize renders)
    });
  };

  const titleBarHeight = "2.25rem";

  const getStatusText = () => {
    if (syncing) {
      return (
        <div className="flex-1 flex top-40 h-min pointer-events-none absolute inset-0 z-50 opacity-0 animate-sync-box">
          <div className="bg-[#101012de] p-6 border border-zinc-100/20 rounded-sm items-center mx-auto text-center text-sm text-zinc-400">
            <LoaderCircleIcon
              size={32}
              className="text-teal-500/40 animate-spin mx-auto mb-3"
            />
            <p>Syncing with DaVinci.</p>
            <p> Please wait...</p>
          </div>
        </div>
      );
    } else if (!pythonReady) {
      return (
        <div className="my-auto space-y-4 text-center">
          <LoaderCircleIcon
            size={32}
            className="text-teal-500/60 animate-spin mx-auto mb-2"
          />
          <p className="text-gray-400 font-medium">Connecting to Python backend...</p>
          <p className="text-gray-500 text-xs">Waiting for DaVinci Resolve bridge to initialize.</p>
        </div>
      );
    } else if (!httpPort) {
      return (
        <div className="w-full h-full flex flex-col items-center justify-center rounded-sm text-center px-4">
          <p className="text-gray-400 font-medium">
            {isBrowserEnvironment()
              ? "Browser Preview Mode"
              : "There was a problem setting up the local http server."}
          </p>
          {isBrowserEnvironment() && (
            <p className="text-gray-500 text-xs mt-1 max-w-sm">
              Only UI previews are available in the browser. For full DaVinci Resolve integration and Go backend functionality, run the application in desktop mode.
            </p>
          )}
        </div>
      );
    } else if (projectDataRef.current && currentClipId && httpPort) {
      return;
    } else if (!projectDataRef.current) {
      return (
        <div className="my-auto space-y-8 text-gray-500">
          <div className="w-full gap-2 flex items-center justify-center rounded-sm">
            <p className="text-gray-500 text-xl">No active timeline.</p>
          </div>
          <div className="rounded-sm text-center text-sm">
            <div>Own the free version of DaVinci?</div>
            Make sure to open HushCut from DaVinci by navigating to
            <div className="flex mx-auto gap-1 items-center mt-2 border w-min px-4 py-2 rounded-md text-zinc-400">
              Workspace <ChevronRightIcon size={16} className="text-zinc-700" />
              Scripts <ChevronRightIcon size={16} className="text-zinc-700" />
              Edit <ChevronRightIcon size={16} className="text-zinc-700" />
              HushCut
            </div>
          </div>
          <div className="flex justify-center">
            <Button
              variant="outline"
              size="sm"
              onClick={() => handleSync(true)}
              className="text-xs text-zinc-300 hover:text-white border-zinc-700 bg-zinc-800/60 hover:bg-zinc-800"
            >
              <RefreshCwIcon className="w-3.5 h-3.5 mr-1.5" />
              Sync with DaVinci
            </Button>
          </div>
        </div>
      );
    }
    return (
      <div className="w-full h-full flex flex-col items-center justify-center bg-[#212126] rounded-sm text-center px-4">
        {isBrowserEnvironment() ? (
          <>
            <p className="text-gray-400 text-sm font-medium">Browser Preview Mode</p>
            <p className="text-gray-500 text-xs mt-1 max-w-md">
              Only UI previews are available in the browser. For full DaVinci Resolve integration, run the application in desktop mode.
            </p>
          </>
        ) : (
          <p className="text-gray-500">No audio clips in timeline.</p>
        )}
      </div>
    );
  };
  return (
    <>
      <ContextMenu>
        <ContextMenuTrigger>
          <div
            className="pt-3 bg-[#1b1b1f] border-t-0 border border-zinc-950"
            style={{
              marginTop: titleBarHeight,
              height: `calc(100vh - ${titleBarHeight})`,
              overflowY: "auto", // Make this div scrollable
            }}
          >
            <header className="flex items-center justify-between"></header>
            <main className="flex flex-col max-w-screen select-none h-full">
              {currentActiveClip?.id && httpPort && (
                <div className="shrink-0 px-3">
                  <ClipSelector
                    key={`clip-selector-${projectDataVersion}`}
                    displayClips={displayClips}
                    audioItems={projectDataRef.current?.timeline.audio_track_items}
                    linkedAudioGroups={projectDataRef.current?.timeline.linked_audio_groups}
                    currentFileId={currentClipId}
                    onFileChange={handleAudioClipSelection}
                    fps={projectDataRef.current?.timeline.fps}
                    disabled={
                      !httpPort ||
                      displayClips.length === 0
                    }
                    className="w-full mt-1 overflow-visible"
                  />
                </div>
              )}
              <div className="flex flex-col flex-1 space-y-1 px-3 grow min-h-0 py-2">
                <div className="flex flex-row space-x-1 items-start flex-1 min-h-48">
                  {currentActiveClip && projectDataRef.current?.timeline && (
                    <div className="flex w-min h-full">
                      <ThresholdControl key={currentClipId} />
                      <PeakMeter />
                    </div>
                  )}

                  <div className="flex flex-col space-y-2 w-full min-w-0 p-0 overflow-visible h-full">
                    {getStatusText()}
                    {currentActiveClip && projectDataRef.current?.timeline && httpPort && (
                      <Activity>
                        <ErrorBoundary
                          fallback={
                            <div className="w-full h-full flex items-center justify-center bg-[#212126] rounded-sm">
                              <p className="text-gray-500">
                                Failed to load waveform. Please try again.
                              </p>
                            </div>
                          }
                          maxRetries={3}
                        >
                          <WaveformPlayer
                            key={`${currentActiveClip.id}-${currentActiveClip.startFrame}-${currentActiveClip.sourceStartFrame}-${currentActiveClip.duration}`}
                            activeClip={currentActiveClip}
                            displayClips={displayClips}
                            projectFrameRate={projectDataRef.current.timeline.fps}
                            httpPort={httpPort}
                          />
                        </ErrorBoundary>
                      </Activity>
                    )}
                  </div>
                </div>
                <div className="w-full shrink-0 bg-[#212126] rounded-2xl rounded-tr-[3px] border shadow-xl flex flex-col mx-auto">
                  <div className="w-full max-w-[52rem] mx-auto px-3 py-3 md:px-5 md:py-4 flex flex-col md:flex-row md:flex-nowrap md:items-center justify-between gap-x-6 lg:gap-x-10 gap-y-3">
                    <div className="flex-1 min-w-0 md:max-w-md">
                      <SilenceControls
                        key={currentClipId}
                        displayClips={displayClips}
                        audioItems={audioItems}
                      />
                    </div>
                    {projectDataRef.current &&
                      projectDataRef.current.timeline?.audio_track_items?.length > 0 && (
                        <div className="flex flex-row items-center justify-between gap-3 w-full pt-2 border-t border-zinc-800/70 md:flex-col-reverse md:items-stretch md:justify-center md:w-auto md:shrink-0 md:pt-0 md:border-t-0 md:gap-3">
                          <DavinciSettings />
                          <RemoveSilencesButton
                            projectData={projectDataRef.current}
                            defaultDetectionParams={getDefaultDetectionParams()}
                            onPendingAction={() => setPendingRemoveSilences(true)}
                          />
                        </div>
                      )}
                  </div>
                </div>
              </div>
            </main>
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem onClick={() => handleSync(true)} className="text-xs">
            <RefreshCwIcon className="w-[1.25em]" /> Sync with DaVinci
          </ContextMenuItem>
          {isDev && (
            <ContextMenuItem onClick={() => OpenDevTools()} className="text-xs">
              <CodeIcon className="w-[1.25em]" /> Open Developer Tools
            </ContextMenuItem>
          )}
        </ContextMenuContent>
      </ContextMenu>
    </>
  );
}

interface FinalTimelineProps {
  open: boolean;
  progressPercentage: number | null;
  message: string;
  totalTime: number;
  onOpenChange: (open: boolean) => void; // <-- Add this to your interface
}

export function FinalTimelineProgress({
  open,
  progressPercentage,
  message,
  totalTime,
  onOpenChange,
}: FinalTimelineProps) {
  const displayMessage = progressPercentage === 100 ? "Done" : message;

  const [internalOpen, setInternalOpen] = useState(false);
  const [dialogOpacity, setDialogOpacity] = useState(1);
  const setSyncPaused = useAppState((s) => s.setSyncPaused);


  useEffect(() => {
    if (open) {
      setInternalOpen(true);
      setDialogOpacity(1);
    } else {
      setDialogOpacity(0);
      const fadeOutTimer = setTimeout(() => {
        setInternalOpen(false);
      }, 150); // Match transition duration
      return () => clearTimeout(fadeOutTimer);
    }
  }, [open]);

  if (!internalOpen) return null;

  const handleContinueButton = () => {
    setSyncPaused(false);
    onOpenChange(false);
  }

  return (
    <Drawer open={internalOpen} onOpenChange={onOpenChange}>
      <DrawerContent
        className="maybe-glass"
        style={{
          opacity: dialogOpacity,
          transition: "opacity 150ms ease-in-out",
        }}
        disableRadixAnimations={dialogOpacity === 0}
      >
        <div className="max-w-full p-4 px-8 md:p-12 space-y-4 sm:space-y-6 md:space-y-8">
          <DrawerTitle className="text-2xl sm:text-4xl md:text-5xl mt-12 font-normal tracking-tighter">
            {displayMessage}
          </DrawerTitle>
          {Number.isFinite(progressPercentage) && (
            <Progress value={progressPercentage} className="h-0.5" />
          )}
          <DrawerDescription>
            {progressPercentage === 100 && (
              <>
                Completed in:{" "}
                <span className="text-stone-200 mr-0.5">
                  {totalTime.toFixed(2)}
                </span>
                <span>s</span>
              </>
            )}

            {!progressPercentage ||
              (progressPercentage < 100 && <>Please wait.</>)}
          </DrawerDescription>

          <DrawerFooter className="flex flex-col sm:flex-row sm:justify-start gap-3 pt-6 px-0">
            {progressPercentage === 100 && (
              <Button
                onClick={() => handleContinueButton()}
                className="rounded-2xl text-base px-6 py-2 shadow transition-colors"
              >
                Continue
              </Button>
            )}

            <DrawerClose asChild onClick={CloseApp}>
              <Button
                variant="outline"
                className="rounded-2xl text-base px-6 py-2 border-muted text-muted-foreground hover:bg-muted/20 transition-colors"
              >
                Exit
              </Button>
            </DrawerClose>
          </DrawerFooter>
        </div>
      </DrawerContent>
    </Drawer>
  );
}

interface ClientPortalProps {
  children: React.ReactNode;
  targetId: string;
}

const ClientPortal = ({ children, targetId }: ClientPortalProps) => {
  if (typeof window === "undefined") return null;

  const container = document.getElementById(targetId);
  return container ? createPortal(children, container) : null;
};

export default function App() {
  const isInfoDialogOpen = useUiStore((state) => state.isInfoDialogOpen);
  const setInfoDialogOpen = useUiStore((state) => state.setInfoDialogOpen);
  const isSettingsDialogOpen = useUiStore(
    (state) => state.isSettingsDialogOpen
  );
  const setSettingsDialogOpen = useUiStore(
    (state) => state.setSettingsDialogOpen
  );

  const [showFinalProgress, setShowFinalProgress] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [message, setMessage] = useState("");

  const timeStartedRef = useRef<number | null>(null);
  const timeFinishedRef = useRef<number | null>(null);
  const [totalTime, setTotalTime] = useState(0);

  useEffect(() => {
    const off1 = EventsOn(
      "taskProgressUpdate",
      (data: { message: string; progress: number }) => {
        console.log("taskProgressUpdate", data);

        if (timeStartedRef.current === null) {
          timeStartedRef.current = Date.now();
        }

        if (data.progress != null) {
          // Keep progress below 100 until the "finished" event delivers the elapsed time.
          const capped = Math.min(data.progress, 99);
          setProgress((prev) => {
            if (prev === null) return capped;
            if (prev >= 100) return prev;
            return capped < prev ? prev : capped;
          });
        }

        if (data.message) setMessage(data.message);
      }
    );

    const off2 = EventsOn("showFinalTimelineProgress", () => {
      console.log("showFinalTimelineProgress");
      timeStartedRef.current = Date.now();
      timeFinishedRef.current = null;
      setTotalTime(0);
      setProgress(0);
      setMessage("Preparing");
      setShowFinalProgress(true);
    });

    const off3 = EventsOn("finished", (data?: { elapsed?: number }) => {
      console.log("App.tsx: received finish event!", data);
      timeFinishedRef.current = Date.now();
      if (data && typeof data.elapsed === "number" && data.elapsed > 0) {
        setTotalTime(data.elapsed);
      } else if (timeStartedRef.current) {
        const elapsed =
          (timeFinishedRef.current - timeStartedRef.current) / 1000;
        setTotalTime(elapsed);
      }
      setProgress(100);
      setTimeout(() => {
        setProgress(100);
      }, 50);
    });

    const off4 = EventsOn("hideFinalTimelineProgress", () => {
      console.log("hideFinalTimelineProgress");
      setShowFinalProgress(false);
      setProgress(null);
    });

    // const off5 = EventsOn("ffmpeg:installed", () => {
    //   toast.success("FFmpeg downloaded successfully!");
    // });

    return () => {
      off1();
      off2();
      off3();
      off4();
      //off5();
    };
  }, []);

  const uiScale = useUiStore((s) => s.uiScale);

  useEffect(() => {
    document.documentElement.style.setProperty("--ui-scale", String(uiScale));
  }, [uiScale]);

  return (
    <>
      <ClientPortal targetId="overlays">
        {/* <LicensePrompt /> */}
        <GlobalAlertDialog />
        <DownloadPrompt />
        <FinalTimelineProgress
          open={showFinalProgress}
          progressPercentage={progress}
          message={message}
          totalTime={totalTime}
          onOpenChange={setShowFinalProgress}
        />
        <InfoDialog open={isInfoDialogOpen} onOpenChange={setInfoDialogOpen} />
        <SettingsDialog
          open={isSettingsDialogOpen}
          onOpenChange={setSettingsDialogOpen}
        />
        <Toaster />
      </ClientPortal>

      <ClientPortal targetId="title-bar-root">
        <TitleBar />
      </ClientPortal>
      <AppContent />
    </>
  );
}
