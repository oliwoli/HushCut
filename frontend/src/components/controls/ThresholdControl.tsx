// ThresholdControl.tsx
import React, { useCallback } from 'react';
import { ThresholdSlider } from "@/components/ui-custom/ThresholdSlider";
import { DraggableNumber } from "@/components/ui/DraggableNumber";
import {
    ContextMenu,
    ContextMenuContent,
    ContextMenuItem,
    ContextMenuLabel,
    ContextMenuRadioGroup,
    ContextMenuRadioItem,
    ContextMenuSeparator,
    ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { RotateCcw } from 'lucide-react';
import { useClipStore, useClipParameter, useGlobalStore } from '@/stores/clipStore';
import { useUiStore } from '@/stores/uiStore';
import { GetSettings, SaveSettings } from '@wails/go/main/App';
import type { WaveformScale } from '@/lib/utils';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';
import { Label } from '../ui/label';
import { Separator } from '@radix-ui/react-dropdown-menu';

interface ThresholdControlProps {
}


const _ThresholdControl: React.FC<ThresholdControlProps> = () => {
    const clipId = useClipStore(s => s.currentClipId);
    const setIsThresholdDragging = useGlobalStore((s) => s.setIsThresholdDragging);
    const waveformScale = useUiStore((s) => s.waveformScale);
    const setWaveformScale = useUiStore((s) => s.setWaveformScale);

    const resetThreshold = useCallback(() => {
        if (!clipId) return;
        useClipStore.getState().resetParameterToDefault(clipId, 'threshold');
    }, [clipId]);

    const handleScaleChange = useCallback((value: string) => {
        const nextScale: WaveformScale = value === 'linear' ? 'linear' : 'logarithmic';
        setWaveformScale(nextScale);
        GetSettings()
            .then((settings: any) =>
                SaveSettings({
                    ...(settings || {}),
                    waveformScale: nextScale,
                })
            )
            .catch((err) => {
                console.error('Failed to persist waveformScale setting:', err);
            });
    }, [setWaveformScale]);

    if (!clipId) return null;
    const [threshold, setThreshold] = useClipParameter("threshold");

    return (
        <ContextMenu>
            <ContextMenuTrigger asChild>
                <div className="h-full">
                    <ThresholdSlider
                        defaultDb={threshold}
                        onGainChange={setThreshold}
                        onDoubleClick={resetThreshold}
                    />
                    <div className="h-10 flex flex-col items-center text-center mt-0 text-base/tight text-zinc-400 hover:text-zinc-300 pl-2 pt-3 pr-0">
                        <Tooltip delayDuration={950}>
                            <TooltipTrigger asChild>
                                <Label className="font-[185] text-stone-300 flex text-center gap-2 text-sm/tight">
                                    Silence Threshold
                                </Label>
                            </TooltipTrigger>
                            <TooltipContent className='max-w-[20rem]'>
                                <h1 className='font-semibold tracking-tight'>Silence Threshold</h1>
                                <p>Audio louder than this threshold is considered <b>content</b>.</p>
                                <p>Anything below is considered <b>silence</b>.</p>
                                <Separator className='h-px w-full bg-zinc-700/80 mb-1 mt-2 rounded-full' />
                                <p>Use the Silence Detection controls below to fine tune.</p>

                            </TooltipContent>
                        </Tooltip>

                        <DraggableNumber
                            value={threshold}
                            onChange={setThreshold}
                            onDragStateChange={setIsThresholdDragging}
                            onReset={resetThreshold}
                            min={-60}
                            max={0}
                            step={0.1}
                            fineStep={0.01}
                            precision={2}
                            unit="dB"
                            ariaLabel="Silence Threshold"
                            className="text-xs mt-1 w-[5rem] whitespace-nowrap"
                        />
                    </div>
                </div>
            </ContextMenuTrigger>
            <ContextMenuContent>
                <ContextMenuItem className="text-xs" onSelect={resetThreshold}>
                    <RotateCcw className="h-3 w-3" />
                    Reset to Default
                </ContextMenuItem>
                <ContextMenuSeparator />
                <ContextMenuLabel className="text-[11px] font-normal text-zinc-400">
                    Waveform Scale
                </ContextMenuLabel>
                <ContextMenuRadioGroup value={waveformScale} onValueChange={handleScaleChange}>
                    <ContextMenuRadioItem value="logarithmic" className="text-xs">
                        Logarithmic (dB)
                    </ContextMenuRadioItem>
                    <ContextMenuRadioItem value="linear" className="text-xs">
                        Linear
                    </ContextMenuRadioItem>
                </ContextMenuRadioGroup>
            </ContextMenuContent>
        </ContextMenu>
    );
};

export const ThresholdControl = React.memo(_ThresholdControl);
