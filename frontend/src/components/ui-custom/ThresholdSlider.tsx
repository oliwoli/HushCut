import { clamp, cn, dbToVisual, snapAndClamp, visualToDb } from "@/lib/utils";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useGlobalStore } from "@/stores/clipStore";
import { useUiStore } from "@/stores/uiStore";

import faderImg from "../../assets/images/ex09.png"

const defaultMarks = [0, -5, -10, -20, -30, -40, -50, -60];
const linearTicks = [0, -1, -2, -3, -4, -5, -6, -7, -8, -9, -10, -11, -12, -14, -15, -16, -18, -20, -25, -30, -40, -60];
const linearLabeled = new Set([0, -3, -6, -10, -15, -20, -60]);
const linearMajor = new Set([0, -3, -6, -10, -20, -60]);

export interface SliderProps {
  marks?: number[];
  defaultDb?: number;
  minDb?: number;
  maxDb?: number;
  onGainChange: (value: number) => void;
  onDoubleClick?: () => void;
}

export function ThresholdSlider({
  marks = defaultMarks,
  minDb = -60,
  maxDb = 0,
  defaultDb = -20,
  onGainChange,
  onDoubleClick = () => { },
}: SliderProps) {
  const [currentDbValue, setCurrentDbValue] = useState(defaultDb);
  const waveformScale = useUiStore((s) => s.waveformScale);

  useEffect(() => {
    setCurrentDbValue(defaultDb);
  }, [defaultDb]);

  const actualMinDb = Math.min(minDb, maxDb);
  const actualMaxDb = Math.max(minDb, maxDb);

  const setIsThresholdDragging = useGlobalStore((s) => s.setIsThresholdDragging);

  const trackRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);
  const dragStateRef = useRef<{
    pointerId: number;
    lastY: number;
    trackHeight: number;
    accumulatedVisual: number;
    lastEmitted: number;
  } | null>(null);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || !trackRef.current) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);

      const rect = trackRef.current.getBoundingClientRect();
      const trackHeight = Math.max(1, rect.height);
      const clickedThumb = thumbRef.current?.contains(e.target as Node) ?? false;

      let startVisual = dbToVisual(currentDbValue, waveformScale, actualMinDb, actualMaxDb);
      let startValue = currentDbValue;
      if (!clickedThumb) {
        startVisual = clamp((rect.bottom - e.clientY) / trackHeight, 0, 1);
        const step = e.shiftKey ? 0.01 : 0.1;
        startValue = snapAndClamp(
          visualToDb(startVisual, waveformScale, actualMinDb, actualMaxDb),
          actualMinDb,
          actualMaxDb,
          step
        );
        setCurrentDbValue(startValue);
        onGainChange(startValue);
      }

      setIsThresholdDragging(true);
      dragStateRef.current = {
        pointerId: e.pointerId,
        lastY: e.clientY,
        trackHeight,
        accumulatedVisual: startVisual,
        lastEmitted: startValue,
      };
    },
    [actualMaxDb, actualMinDb, currentDbValue, onGainChange, setIsThresholdDragging, waveformScale]
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const state = dragStateRef.current;
      if (!state || e.pointerId !== state.pointerId) return;

      const dy = state.lastY - e.clientY;
      state.lastY = e.clientY;
      if (dy === 0) return;

      const multiplier = e.shiftKey ? 0.1 : 1;
      state.accumulatedVisual = clamp(
        state.accumulatedVisual + (dy / state.trackHeight) * multiplier,
        0,
        1
      );

      const activeStep = e.shiftKey ? 0.01 : 0.1;
      const rawDb = visualToDb(state.accumulatedVisual, waveformScale, actualMinDb, actualMaxDb);
      const snapped = snapAndClamp(rawDb, actualMinDb, actualMaxDb, activeStep);
      if (snapped !== state.lastEmitted) {
        state.lastEmitted = snapped;
        setCurrentDbValue(snapped);
        onGainChange(snapped);
      }
    },
    [actualMaxDb, actualMinDb, onGainChange, waveformScale]
  );

  const finishPointerDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const state = dragStateRef.current;
      if (!state || e.pointerId !== state.pointerId) return;
      dragStateRef.current = null;

      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      setIsThresholdDragging(false);
    },
    [setIsThresholdDragging]
  );

  const thumbPct = dbToVisual(currentDbValue, waveformScale, actualMinDb, actualMaxDb) * 100;

  const tickItems = useMemo(() => {
    if (waveformScale === "linear") {
      return linearTicks
        .filter((dB) => dB >= actualMinDb && dB <= actualMaxDb)
        .map((dB) => {
          const isLabeled = linearLabeled.has(dB);
          const isMajor = linearMajor.has(dB);
          const isMedium = dB === -15 || dB === -30 || dB === -40;
          const isSmall = !isMajor && !isMedium;
          return {
            dB,
            pct: dbToVisual(dB, "linear", actualMinDb, actualMaxDb) * 100,
            isLabeled,
            isMajor,
            isMedium,
            isSmall,
            hideOnCompact: dB === -15,
          };
        });
    }

    const count = Math.max(0, Math.floor(actualMaxDb - actualMinDb) + 1);
    return Array.from({ length: count }, (_, i) => {
      const dB = actualMinDb + i;
      const absVal = Math.abs(dB);
      const isLabeled = marks.includes(dB);
      const isMajor = absVal % 10 === 0;
      const isMedium = absVal % 5 === 0 && !isMajor;
      const isSmall = !isMajor && !isMedium;
      return {
        dB,
        pct: dbToVisual(dB, "logarithmic", actualMinDb, actualMaxDb) * 100,
        isLabeled,
        isMajor,
        isMedium,
        isSmall,
        hideOnCompact: dB === -5,
      };
    });
  }, [actualMaxDb, actualMinDb, marks, waveformScale]);

  return (
    <div className="flex items-center h-[calc(100%-5.688rem)] select-none pb-[0.313rem] pt-0 px-5">
      <div
        ref={trackRef}
        role="slider"
        tabIndex={-1}
        aria-orientation="vertical"
        aria-label="Silence Threshold"
        aria-valuemin={actualMinDb}
        aria-valuemax={actualMaxDb}
        aria-valuenow={currentDbValue}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={finishPointerDrag}
        onPointerCancel={finishPointerDrag}
        onDoubleClick={onDoubleClick}
        className="relative flex touch-none select-none h-full w-6 z-10 cursor-default outline-none focus:outline-none focus-visible:outline-none"
      >
        <div className="relative h-full w-full">
          {/* Thumb */}
          <div
            ref={thumbRef}
            style={{
              bottom: `${thumbPct}%`,
              transform: "translateY(50%)",
            }}
            className={cn(
              "absolute left-0 h-12 w-12 flex items-center justify-items-center",
              "outline-none focus:outline-none focus-visible:outline-none",
              "disabled:pointer-events-none disabled:opacity-50"
            )}
          >
            <div
              className="w-full h-full bg-contain bg-center bg-no-repeat relative left-[-0.988rem] outline-none focus:outline-none"
              style={{
                backgroundImage: `url(${faderImg})`,
              }}
            />
          </div>
        </div>
      </div>

      <div className="relative h-[calc(100%+0.313rem)] bottom-0 bg-neutral-950/80 outline-1 outline-zinc-800/80 w-1 z-0 right-4.5 rounded-xs"></div>

      <div
        className="relative h-full w-2 ml-0 top-0 mt-[3.2525%] right-3 font-mono"
        style={{ containerType: "size" }}
      >
        {tickItems.map(({ dB, pct, isLabeled, isMajor, isMedium, isSmall, hideOnCompact }) => {
          const absVal = Math.abs(dB);
          const tickWidth = isMajor
            ? "w-[0.75rem]"
            : isMedium || isLabeled
              ? "w-[0.5rem]"
              : "w-[0.25rem]";

          return (
            <div
              key={`tick-${dB}`}
              className={cn(
                "absolute left-0 -translate-y-1/2",
                {
                  "[@container(max-height:175px)]:hidden": isSmall,
                }
              )}
              style={{ bottom: `${pct}%` }}
            >
              <div
                className={cn("h-px bg-zinc-400/65", tickWidth)}
              />

              {isLabeled && (
                <div
                  className={cn(
                    "absolute left-[0.938rem] top-1/2 -translate-y-1/2 text-xs text-zinc-400/90 select-none",
                    {
                      "[@container(max-height:260px)]:hidden": hideOnCompact,
                    },
                    {
                      "[@container(max-height:200px)]:hidden": !isMajor,
                    }
                  )}
                >
                  <span
                    className={cn(
                      isMajor ? "font-normal" : "font-extralight text-zinc-400/80",
                      "[@container(max-height:220px)]:text-[0.688rem]"
                    )}
                  >
                    {absVal}
                  </span>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}