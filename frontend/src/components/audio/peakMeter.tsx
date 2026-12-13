import { usePlaybackStore } from '@/stores/clipStore';
import { useWaveformStore } from '@/stores/waveformStore';
import { useUiStore } from '@/stores/uiStore';
import { logPeakToVisual, visualToDb } from '@/lib/utils';
import React, { useEffect, useRef } from 'react';

// Helper functions can live in this file or a shared utils file
const computePeakEnvelope = (data: number[], duration: number, fps = 60) => {
    const frameCount = Math.ceil(duration * fps);
    if (frameCount <= 0) return [];
    const samplesPerFrame = data.length / frameCount;
    const envelope = new Array(frameCount);
    for (let i = 0; i < frameCount; i++) {
        let max = 0;
        const start = Math.floor(i * samplesPerFrame);
        const end = Math.floor((i + 1) * samplesPerFrame);
        for (let j = start; j < end; j++) {
            max = Math.max(max, Math.abs(data[j] ?? 0));
        }
        envelope[i] = max;
    }
    return envelope;
};

const getColorForDb = (db: number) => {
    if (db > -8) return '#ef4444'; // Red
    if (db > -18) return '#facc15'; // Yellow
    return '#22c55e'; // Green
};


export const PeakMeter: React.FC = () => {

    const { peakData } = useWaveformStore();
    const waveformScale = useUiStore((s) => s.waveformScale);

    const peakMeterRef = useRef<HTMLDivElement>(null);
    const peakHoldRef = useRef<HTMLDivElement>(null);

    const heldPeakValueRef = useRef(0);
    const heldPeakTimeRef = useRef(0);
    const peakMeterDisplayValueRef = useRef(0);
    const peakIsVisibleRef = useRef(false);

    useEffect(() => {
        if (!peakData?.peaks?.length || !peakData.duration || !peakMeterRef.current) {
            if (peakMeterRef.current) {
                peakMeterRef.current.style.transform = 'scaleY(0)';
            }
            if (peakHoldRef.current) {
                peakHoldRef.current.style.opacity = '0';
            }
            return;
        }

        const { peaks: rawWaveformDataPoints, duration } = peakData;
        const waveformDataPoints =
            waveformScale === 'logarithmic'
                ? rawWaveformDataPoints
                : rawWaveformDataPoints.map((p) => logPeakToVisual(p, waveformScale));
        const peakEnvelope = computePeakEnvelope(waveformDataPoints, duration);
        if (peakEnvelope.length === 0) return;

        heldPeakValueRef.current = 0;
        peakMeterDisplayValueRef.current = 0;
        peakIsVisibleRef.current = false;

        const peakBar = peakMeterRef.current;
        const parentEl = peakBar.parentElement;
        let containerHeight = parentEl?.clientHeight || 1;
        let resizeObserver: ResizeObserver | null = null;
        if (parentEl && typeof ResizeObserver === 'function') {
            resizeObserver = new ResizeObserver(() => {
                containerHeight = parentEl.clientHeight || 1;
            });
            resizeObserver.observe(parentEl);
        }

        let animationFrameId: number | null = null;
        let isDisposed = false;
        let lastPeakOpacity = '';
        let lastPeakColor = '';

        let holdDuration = 1000;
        const falloffRate = 0.005;
        const attackRate = 0.6;
        const releaseRate = 0.1;
        const minDisplayDb = -60.0;
        const maxDisplayDb = 0.0;

        const updatePeakMeter = () => {
            animationFrameId = null;
            if (isDisposed) return;

            const now = performance.now();
            // Non-reactively get the latest value from the store
            const { currentTime, isPlaying } = usePlaybackStore.getState();

            const frameIndex = Math.max(
                0,
                Math.min(
                    Math.floor((currentTime / duration) * peakEnvelope.length),
                    peakEnvelope.length - 1
                )
            );

            const targetValue = peakEnvelope[frameIndex] ?? 0;
            let displayValue = peakMeterDisplayValueRef.current;

            if (isPlaying) {
                holdDuration = 1000;
                displayValue = targetValue > displayValue
                    ? attackRate * targetValue + (1 - attackRate) * displayValue
                    : releaseRate * targetValue + (1 - releaseRate) * displayValue;
            } else {
                displayValue = Math.max(0, displayValue - falloffRate);
                holdDuration = 2500;
            }

            const peakHasExpired = now - heldPeakTimeRef.current > holdDuration;

            if (isPlaying && targetValue > heldPeakValueRef.current) {
                heldPeakValueRef.current = targetValue;
                heldPeakTimeRef.current = now;
                peakIsVisibleRef.current = true;
            } else if (peakHasExpired) {
                if (isPlaying) {
                    heldPeakValueRef.current = displayValue;
                } else {
                    peakIsVisibleRef.current = false;
                }
            }

            const shouldContinue =
                isPlaying || displayValue > 0.0001 || peakIsVisibleRef.current;

            if (!shouldContinue) {
                displayValue = 0;
                peakMeterDisplayValueRef.current = 0;
                peakBar.style.transform = 'scaleY(0)';
                if (peakHoldRef.current && lastPeakOpacity !== '0') {
                    peakHoldRef.current.style.opacity = '0';
                    lastPeakOpacity = '0';
                }
                return;
            }

            peakMeterDisplayValueRef.current = displayValue;
            peakBar.style.transform = `scaleY(${displayValue})`;

            if (peakHoldRef.current) {
                const markerY = containerHeight * (1 - heldPeakValueRef.current);
                const heldPeakDb = visualToDb(heldPeakValueRef.current, waveformScale, minDisplayDb, maxDisplayDb);
                const peakColor = getColorForDb(heldPeakDb);
                const nextOpacity = peakIsVisibleRef.current ? '1' : '0';

                if (nextOpacity !== lastPeakOpacity) {
                    peakHoldRef.current.style.opacity = nextOpacity;
                    lastPeakOpacity = nextOpacity;
                }
                peakHoldRef.current.style.transform = `translate3d(0, ${markerY}px, 0)`;
                if (peakColor !== lastPeakColor) {
                    peakHoldRef.current.style.borderTopColor = peakColor;
                    lastPeakColor = peakColor;
                }
            }

            animationFrameId = requestAnimationFrame(updatePeakMeter);
        };

        const startLoop = () => {
            if (!isDisposed && animationFrameId === null) {
                animationFrameId = requestAnimationFrame(updatePeakMeter);
            }
        };

        const unsubscribe = usePlaybackStore.subscribe((state) => {
            if (state.isPlaying && animationFrameId === null) {
                startLoop();
            }
        });

        const { isPlaying } = usePlaybackStore.getState();
        if (isPlaying || peakMeterDisplayValueRef.current > 0.0001 || peakIsVisibleRef.current) {
            startLoop();
        } else {
            peakBar.style.transform = 'scaleY(0)';
            if (peakHoldRef.current) {
                peakHoldRef.current.style.opacity = '0';
            }
        }

        return () => {
            isDisposed = true;
            unsubscribe();
            if (resizeObserver) {
                resizeObserver.disconnect();
            }
            if (animationFrameId !== null) {
                cancelAnimationFrame(animationFrameId);
            }
        };
    }, [peakData, waveformScale]);

    return (
        <div className="h-full w-2">
            <div className="relative h-[calc(100%-5.711rem)] w-1 overflow-hidden bg-zinc-800 right-0 sm:right-1 rounded-sm">
                <div
                    ref={peakHoldRef}
                    className="pointer-events-none absolute z-10 h-full w-full border-t-2 bg-none"
                    style={{ transform: 'translateY(100%)', borderTopColor: '#22c55e' }}
                />
                <div
                    ref={peakMeterRef}
                    className="peak-meter-bar absolute bottom-0 z-0 w-full origin-bottom bg-teal-800"
                    style={{ transform: 'scaleY(0)' }}
                />
            </div>
        </div>
    );
};