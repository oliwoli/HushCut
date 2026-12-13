import { clamp, cn, snapAndClamp } from "@/lib/utils";
import { useCallback, useEffect, useRef, useState } from "react";
import { useGlobalStore } from "@/stores/clipStore";

import faderImg from "../../assets/images/ex09.png"

const defaultMarks = [0, -5, -10, -20, -30, -40, -50, -60];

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

  useEffect(() => {
    setCurrentDbValue(defaultDb);
  }, [defaultDb]);

  const actualMinDb = Math.min(minDb, maxDb);
  const actualMaxDb = Math.max(minDb, maxDb);
  const rangeDb = actualMaxDb - actualMinDb;

  const setIsThresholdDragging = useGlobalStore((s) => s.setIsThresholdDragging);

  const trackRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);
  const dragStateRef = useRef<{
    pointerId: number;
    lastY: number;
    trackHeight: number;
    accumulated: number;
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

      let startValue = currentDbValue;
      if (!clickedThumb) {
        const clickPct = clamp((rect.bottom - e.clientY) / trackHeight, 0, 1);
        const step = e.shiftKey ? 0.01 : 0.1;
        startValue = snapAndClamp(
          actualMinDb + clickPct * rangeDb,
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
        accumulated: startValue,
        lastEmitted: startValue,
      };
    },
    [actualMaxDb, actualMinDb, currentDbValue, onGainChange, rangeDb, setIsThresholdDragging]
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const state = dragStateRef.current;
      if (!state || e.pointerId !== state.pointerId) return;

      const dy = state.lastY - e.clientY;
      state.lastY = e.clientY;
      if (dy === 0) return;

      const baseRate = rangeDb / state.trackHeight;
      const multiplier = e.shiftKey ? 0.1 : 1;
      state.accumulated = clamp(
        state.accumulated + dy * baseRate * multiplier,
        actualMinDb,
        actualMaxDb
      );

      const activeStep = e.shiftKey ? 0.01 : 0.1;
      const snapped = snapAndClamp(state.accumulated, actualMinDb, actualMaxDb, activeStep);
      if (snapped !== state.lastEmitted) {
        state.lastEmitted = snapped;
        setCurrentDbValue(snapped);
        onGainChange(snapped);
      }
    },
    [actualMaxDb, actualMinDb, onGainChange, rangeDb]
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

  const thumbPct =
    rangeDb > 0
      ? clamp(((currentDbValue - actualMinDb) / rangeDb) * 100, 0, 100)
      : 0;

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
        className="relative flex touch-none select-none h-full w-6 z-10 cursor-default focus-visible:outline-none"
      >
        <div className="relative h-full w-full">
          {/* Thumb */}
          <div
            ref={thumbRef}
            tabIndex={-1}
            style={{
              bottom: `${thumbPct}%`,
              transform: "translateY(50%)",
            }}
            className={cn(
              "absolute left-0 h-12 w-12 flex items-center justify-items-center",
              "focus-visible:outline-none",
              "disabled:pointer-events-none disabled:opacity-50"
            )}
          >
            <div
              className="w-full h-full bg-contain bg-center bg-no-repeat relative left-[-0.988rem]"
              style={{
                backgroundImage: `url(${faderImg})`,
              }}
              tabIndex={-1}
            />
          </div>
        </div>
      </div>

      <div className="relative h-[calc(100%+0.313rem)] bottom-0 bg-neutral-950/80 outline-1 outline-zinc-800/80 w-1 z-0 right-4.5 rounded-xs"></div>

      <div
        className="relative h-full w-2 ml-0 top-0 mt-[3.2525%] right-3 font-mono"
        style={{ containerType: "size" }}
      >
        {Array.from({ length: actualMaxDb - actualMinDb + 1 }, (_, i) => {
          const dB = actualMinDb + i;
          const pct =
            rangeDb > 0
              ? ((dB - actualMinDb) / rangeDb) * 100
              : dB === actualMinDb
                ? 0
                : 100;

          const absVal = Math.abs(dB);
          const isLabeled = marks.includes(dB);

          // Refined logic for tick types
          const isMajor = absVal % 10 === 0;
          const isMedium = absVal % 5 === 0 && !isMajor;
          const isSmall = !isMajor && !isMedium;

          const tickWidth = isMajor
            ? "w-[0.75rem]"
            : isMedium || isLabeled
              ? "w-[0.5rem]"
              : "w-[0.25rem]";
          const tickColor = isMajor
            ? "bg-zinc-400"
            : isMedium
              ? "bg-zinc-500"
              : "bg-zinc-600";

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
                className={cn("h-px", tickColor, tickWidth)}
              />

              {isLabeled && (
                <div
                  className={cn(
                    "absolute left-[0.938rem] top-1/2 -translate-y-1/2 text-xs text-zinc-400/90 select-none",
                    {
                      "[@container(max-height:260px)]:hidden": dB === -5,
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