// components/SilenceControls.tsx

import { defaultParameters, isConstituentClipOverridden, useClipParameter, useClipStore, useHasGroupOverrides, useHasRegionModifications } from '@/stores/clipStore';
import { Info, InfoIcon, Link, PowerIcon, PowerOffIcon, RotateCcw, Unlink } from 'lucide-react';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

// Import your reusable UI components
import { Button, buttonVariants } from '@/components/ui/button';
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Label } from '@/components/ui/label';
import { RotaryKnob } from '@/components/ui/RotaryKnob';
import { DraggableNumber } from '@/components/ui/DraggableNumber';
import ResetButton from './ResetButton';
import { Separator } from '@radix-ui/react-dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';
import { DisplayClip } from '@/lib/clipUtils';
import { main } from '@wails/go/models';
import { Select, SelectContent, SelectItem, SelectSeparator, SelectTrigger, SelectValue } from '../ui/select';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '@/components/ui/context-menu';
import { cn, truncateFilename } from '@/lib/utils';


interface KnobParameterProps {
    label: string;
    tooltipContent: React.ReactNode;
    value: number;
    onChange: (value: number) => void;
    onReset: () => void;
    min: number;
    max: number;
    step?: number;
    fineStep?: number;
    disabled: boolean;
    ariaLabel?: string;
}

const _KnobParameter: React.FC<KnobParameterProps> = React.memo(({
    label,
    tooltipContent,
    value,
    onChange,
    onReset,
    min,
    max,
    step = 0.01,
    fineStep = 0.001,
    disabled,
    ariaLabel,
}) => {
    const [adaptiveMax, setAdaptiveMax] = useState(() => Math.max(max, value));
    const isDraggingRef = useRef(false);
    const latestValueRef = useRef(value);
    latestValueRef.current = value;

    useEffect(() => {
        if (value > adaptiveMax) {
            setAdaptiveMax(value);
        } else if (!isDraggingRef.current && value <= max && adaptiveMax !== max) {
            setAdaptiveMax(max);
        }
    }, [value, max, adaptiveMax]);

    const handleDragStateChange = useCallback((isDragging: boolean) => {
        isDraggingRef.current = isDragging;
        if (!isDragging && latestValueRef.current <= max) {
            setAdaptiveMax(max);
        }
    }, [max]);

    return (
        <div className="relative flex flex-col items-center gap-1.5 min-w-[4.75rem]">
            <Tooltip delayDuration={350}>
                <Label className="font-normal text-xs text-stone-400 flex items-center justify-center gap-1 whitespace-nowrap">
                    <span>{label}</span>
                    <TooltipTrigger asChild>
                        <InfoIcon className="text-zinc-600/60 hover:text-teal-600 w-3 h-3 shrink-0" />
                    </TooltipTrigger>
                </Label>
                <TooltipContent className="max-w-50">
                    {tooltipContent}
                </TooltipContent>
            </Tooltip>

            <ContextMenu>
                <ContextMenuTrigger asChild>
                    <div className="flex flex-col items-center gap-1.5">
                        <RotaryKnob
                            value={value}
                            onChange={onChange}
                            onDragStateChange={handleDragStateChange}
                            onDoubleClick={onReset}
                            min={min}
                            max={adaptiveMax}
                            step={step}
                            fineStep={fineStep}
                            size={52}
                            disabled={disabled}
                            ariaLabel={ariaLabel ?? label}
                        />

                        <DraggableNumber
                            value={value}
                            onChange={onChange}
                            onDragStateChange={handleDragStateChange}
                            onReset={onReset}
                            min={min}
                            max={adaptiveMax}
                            hardMax={Infinity}
                            step={step}
                            fineStep={fineStep}
                            precision={2}
                            unit="s"
                            disabled={disabled}
                            ariaLabel={ariaLabel ?? label}
                        />
                    </div>
                </ContextMenuTrigger>
                <ContextMenuContent>
                    <ContextMenuItem className="text-xs" onSelect={onReset} disabled={disabled}>
                        <RotateCcw className="h-3 w-3" />
                        Reset to Default
                    </ContextMenuItem>
                </ContextMenuContent>
            </ContextMenu>
        </div>
    );
});

const _MinDurationControl = React.memo(() => {
    const currentClipId = useClipStore(s => s.currentClipId);
    const [minDuration, setMinDuration] = useClipParameter('minDuration');

    const resetMinDuration = useCallback(() => {
        if (!currentClipId) return;
        useClipStore.getState().resetParameterToDefault(currentClipId, 'minDuration');
    }, [currentClipId]);

    const isDisabled = !currentClipId;

    return (
        <_KnobParameter
            label="Min Duration"
            ariaLabel="Minimum Duration"
            tooltipContent={
                <>
                    <h1 className='font-semibold tracking-tight'>Minimum Silence Duration</h1>
                    <p>Minimum Duration for a segment to be considered silent.</p>
                </>
            }
            value={minDuration}
            onChange={setMinDuration}
            onReset={resetMinDuration}
            min={0}
            max={2}
            step={0.01}
            fineStep={0.001}
            disabled={isDisabled}
        />
    );
});

const _PaddingControl = React.memo(() => {
    const currentClipId = useClipStore(s => s.currentClipId);
    const [paddingLeft, setPaddingLeft] = useClipParameter('paddingLeft');
    const [paddingRight, setPaddingRight] = useClipParameter('paddingRight');
    const [paddingLocked, setPaddingLocked] = useClipParameter('paddingLocked');

    const handlePaddingChange = useCallback((side: 'left' | 'right', value: number) => {
        const clampedValue = Math.max(0, value);
        if (paddingLocked) {
            setPaddingLeft(clampedValue);
            setPaddingRight(clampedValue);
        } else {
            if (side === 'left') {
                setPaddingLeft(clampedValue);
            } else {
                setPaddingRight(clampedValue);
            }
        }
    }, [paddingLocked, setPaddingLeft, setPaddingRight]);

    const resetLeft = useCallback(() => {
        handlePaddingChange('left', defaultParameters.paddingLeft);
    }, [handlePaddingChange]);

    const resetRight = useCallback(() => {
        handlePaddingChange('right', defaultParameters.paddingRight);
    }, [handlePaddingChange]);

    const isDisabled = !currentClipId;

    return (
        <div className="flex items-start gap-1.5" aria-disabled={isDisabled}>
            <_KnobParameter
                label="Pad Left"
                ariaLabel="Padding Left"
                tooltipContent={
                    <>
                        <h1 className='font-semibold tracking-tight'>Padding Left</h1>
                        <p>Trims the start of the silence.</p>
                        <p>Content before the detected silence extends.</p>
                    </>
                }
                value={paddingLeft}
                onChange={(val) => handlePaddingChange('left', val)}
                onReset={resetLeft}
                min={0}
                max={1}
                step={0.01}
                fineStep={0.001}
                disabled={isDisabled}
            />

            <Tooltip delayDuration={350}>
                <TooltipTrigger asChild>
                    <Button
                        variant="ghost"
                        size="icon"
                        type="button"
                        onClick={() => setPaddingLocked(!paddingLocked)}
                        disabled={isDisabled}
                        aria-label={paddingLocked ? 'Unlink left and right padding' : 'Link left and right padding'}
                        className={cn(
                            'size-7 mt-7 transition-colors cursor-pointer shrink-0',
                            paddingLocked
                                ? 'text-teal-400 hover:text-teal-300'
                                : 'text-zinc-500 hover:text-zinc-300'
                        )}
                    >
                        {paddingLocked ? <Link className="h-3.5 w-3.5" /> : <Unlink className="h-3.5 w-3.5" />}
                    </Button>
                </TooltipTrigger>
                <TooltipContent className="max-w-50">
                    <p>{paddingLocked ? 'Unlink Left & Right Padding' : 'Link Left & Right Padding'}</p>
                </TooltipContent>
            </Tooltip>

            <_KnobParameter
                label="Pad Right"
                ariaLabel="Padding Right"
                tooltipContent={
                    <>
                        <h1 className='font-semibold tracking-tight'>Padding Right</h1>
                        <p>Trims the end of the silence.</p>
                        <p>The content after the detected silence starts sooner.</p>
                    </>
                }
                value={paddingRight}
                onChange={(val) => handlePaddingChange('right', val)}
                onReset={resetRight}
                min={0}
                max={1}
                step={0.01}
                fineStep={0.001}
                disabled={isDisabled}
            />
        </div>
    );
});

const _MinContentControl = React.memo(() => {
    const currentClipId = useClipStore(s => s.currentClipId);
    const [minContent, setMinContent] = useClipParameter('minContent');

    const resetMinContent = useCallback(() => {
        if (!currentClipId) return;
        useClipStore.getState().resetParameterToDefault(currentClipId, 'minContent');
    }, [currentClipId]);

    const isDisabled = !currentClipId;

    return (
        <_KnobParameter
            label="Silence Merge"
            ariaLabel="Silence Merge"
            tooltipContent={
                <>
                    <h1 className='font-semibold tracking-tight'>Silence Merge</h1>
                    <p>Content segments shorter than this will be considered as silence and merged with surrounding silences.</p>
                    <p>Use this to remove mic bumps, lip smacks, etc.</p>
                </>
            }
            value={minContent}
            onChange={setMinContent}
            onReset={resetMinContent}
            min={0}
            max={1}
            step={0.01}
            fineStep={0.001}
            disabled={isDisabled}
        />
    );
});


interface SilenceControlsProps {
    displayClips?: DisplayClip[];
    audioItems?: main.TimelineItem[];
}

export const SilenceControls: React.FC<SilenceControlsProps> = ({ displayClips, audioItems }) => {
    const currentClipId = useClipStore((s) => s.currentClipId);
    const parameters = useClipStore((s) => s.parameters);

    const activeDisplayClip = useMemo(() => {
        if (!displayClips || !currentClipId) return null;
        return (
            displayClips.find(
                (clip) =>
                    clip.id === currentClipId ||
                    Boolean(clip.constituent_item_ids?.includes(currentClipId))
            ) || null
        );
    }, [displayClips, currentClipId]);

    const isGroup = Boolean(activeDisplayClip?.is_linked_group);

    const constituentItems = useMemo(() => {
        if (!isGroup || !audioItems || activeDisplayClip?.link_group_id == null) {
            return [];
        }
        return audioItems
            .filter((it) => it.link_group_id === activeDisplayClip.link_group_id)
            .sort((a, b) => a.track_index - b.track_index);
    }, [isGroup, audioItems, activeDisplayClip]);

    const isLocalView = isGroup && activeDisplayClip != null && currentClipId !== activeDisplayClip.id;
    const hasGroupOverrides = useHasGroupOverrides(activeDisplayClip?.constituent_item_ids);
    const hasRegionMods = useHasRegionModifications(
        currentClipId,
        isGroup && !isLocalView ? activeDisplayClip?.constituent_item_ids : undefined
    );
    const [resetDialogOpen, setResetDialogOpen] = useState(false);

    // Per-clip bypass in Local View
    const [bypassed, setBypassed] = useClipParameter("bypassed");

    const handleGlobalReset = useCallback(() => {
        if (!currentClipId) return;
        if ((isGroup && !isLocalView && hasGroupOverrides) || hasRegionMods) {
            setResetDialogOpen(true);
            return;
        }
        useClipStore.getState().resetAllParametersToDefault(currentClipId);
    }, [currentClipId, isGroup, isLocalView, hasGroupOverrides, hasRegionMods]);

    const handleConfirmGlobalReset = useCallback(() => {
        if (!currentClipId) return;
        useClipStore.getState().resetAllParametersToDefault(currentClipId);
        setResetDialogOpen(false);
    }, [currentClipId]);

    const selectValue = isLocalView ? (currentClipId || "") : (activeDisplayClip?.id || "combined");

    const handleSelectChange = (newVal: string) => {
        if (!activeDisplayClip) return;
        if (newVal === activeDisplayClip.id || newVal === "combined") {
            useClipStore.getState().setCurrentClipId(activeDisplayClip.id);
        } else {
            useClipStore.getState().setCurrentClipId(newVal);
        }
    };

    const clipFullName = useMemo(() => {
        if (isLocalView) {
            const item = constituentItems.find((it) => it.id === currentClipId);
            return item?.name || (item ? `Clip on A${item.track_index}` : "Clip");
        }
        return activeDisplayClip?.name || "Clip";
    }, [isLocalView, constituentItems, currentClipId, activeDisplayClip]);

    return (
        <div className="flex flex-col gap-3 min-w-0 w-full">
            <div>
                <div className="flex items-center justify-between gap-3 mb-2 min-h-8">
                    {/* Left: Dropdown selector (grouped clips) OR Title (normal clips) */}
                    <div className="flex items-center gap-2 min-w-0 flex-1">
                        {!activeDisplayClip ? (
                            <span className="text-sm font-medium text-zinc-400 tracking-tight">
                                Silence Detection
                            </span>
                        ) : isGroup ? (
                            <div className="flex items-center gap-2 min-w-0 flex-1">
                                <Select value={selectValue} onValueChange={handleSelectChange}>
                                    <SelectTrigger className="h-8 min-w-40 max-w-64 w-full">
                                        <SelectValue placeholder="Select view..." />
                                    </SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value={activeDisplayClip.id}>
                                            <span className="font-medium">Combined Overview</span>
                                        </SelectItem>
                                        <SelectSeparator />
                                        {constituentItems.map((item) => {
                                            const itemParams = parameters[item.id];
                                            const isItemBypassed = Boolean(itemParams?.bypassed);
                                            const isItemOverridden = isConstituentClipOverridden(
                                                item.id,
                                                parameters
                                            );
                                            return (
                                                <SelectItem key={item.id} value={item.id}>
                                                    <span className="text-zinc-400 font-mono text-[11px] mr-1.5">
                                                        A{item.track_index}
                                                    </span>
                                                    <span className="truncate">{item.name || `Clip on A${item.track_index}`}</span>
                                                    {isItemBypassed ? (
                                                        <span className="text-orange-400 text-[10px] ml-1.5 font-medium">
                                                            (Bypassed)
                                                        </span>
                                                    ) : isItemOverridden ? (
                                                        <span className="text-teal-400 text-[10px] ml-1.5 font-medium">
                                                            (Custom)
                                                        </span>
                                                    ) : null}
                                                </SelectItem>
                                            );
                                        })}
                                    </SelectContent>
                                </Select>

                                {!isLocalView && (
                                    <Tooltip delayDuration={300}>
                                        <TooltipTrigger asChild>
                                            <InfoIcon className="h-3.5 w-3.5 text-zinc-600/60 hover:text-teal-600 shrink-0" />
                                        </TooltipTrigger>
                                        <TooltipContent className="max-w-xs text-xs">
                                            <p className="font-semibold mb-0.5">Combined Overview</p>
                                            <p className="text-zinc-300">
                                                This overview shows you what the edits are going to be like for all clips in the group.
                                            </p>
                                            <p className="text-zinc-300">
                                                Controls display the average across all clips in this group. Adjusting a parameter offsets all clips relatively, preserving individual adjustments made in Local View.
                                            </p>
                                        </TooltipContent>
                                    </Tooltip>
                                )}
                            </div>
                        ) : (
                            <Tooltip delayDuration={400}>
                                <TooltipTrigger asChild>
                                    <span
                                        className="text-sm font-medium text-zinc-200 tracking-tight truncate block cursor-default"
                                    >
                                        {truncateFilename(clipFullName, 35)}
                                    </span>
                                </TooltipTrigger>
                                <TooltipContent className="max-w-xs text-xs font-mono">
                                    {clipFullName}
                                </TooltipContent>
                            </Tooltip>
                        )}
                    </div>

                    {/* Right: Global Reset + Bypass Button (shown for both grouped and normal clips) */}
                    {activeDisplayClip && (
                        <div className="flex items-center gap-1.5 shrink-0">
                            <ResetButton
                                showPlus
                                onClick={handleGlobalReset}
                                disabled={!currentClipId}
                                title="Reset all parameters to default"
                            />
                            <Button
                                variant="outline"
                                size="sm"
                                type="button"
                                onClick={() => setBypassed(!bypassed)}
                                className={cn(
                                    "h-8 px-2.5 w-26 text-xs flex items-center gap-1.5 border transition-colors cursor-pointer shrink-0",
                                    bypassed
                                        ? "border-orange-500/50 bg-orange-950/30 text-orange-400 hover:bg-orange-950/50 hover:text-orange-300"
                                        : "border-zinc-700 bg-zinc-800/80 text-zinc-300 hover:bg-zinc-700 hover:text-zinc-100"
                                )}
                                title={
                                    bypassed
                                        ? "Enable silence detection for this clip"
                                        : "Disregard (bypass) this clip during silence detection"
                                }
                            >
                                {bypassed ? (
                                    <>
                                        <PowerOffIcon className="h-3.5 w-3.5 text-orange-400" />
                                        <span>Bypassed</span>
                                    </>
                                ) : (
                                    <>
                                        <PowerIcon className="h-3.5 w-3.5 text-zinc-400" />
                                        <span>Bypass Clip</span>
                                    </>
                                )}
                            </Button>
                        </div>
                    )}
                </div>
                <Separator aria-orientation="horizontal" className="h-px bg-zinc-700/80" />
            </div>

            <AlertDialog open={resetDialogOpen} onOpenChange={setResetDialogOpen}>
                <AlertDialogContent className="overflow-hidden rounded-sm">
                    <div className="absolute top-0 w-full h-1 bg-teal-800" />
                    <div className="w-5 h-5 px-0 p-0 absolute top-12 left-5">
                        <Info className="fill-teal-950/60 w-7 h-7 text-teal-700 mb-1 text-center" />
                    </div>
                    <AlertDialogHeader className="pl-11 gap-1 mt-2">
                        <AlertDialogTitle className="mb-0 gap-2">
                            Reset All Parameters?
                        </AlertDialogTitle>
                        <AlertDialogDescription className="mt-0">
                            {isGroup && !isLocalView && hasGroupOverrides && hasRegionMods
                                ? "Individual clips in this group have custom settings and manual silence region adjustments. Resetting in Combined Overview will reset all parameters to their default values and clear all per-clip and manual region adjustments."
                                : isGroup && !isLocalView && hasGroupOverrides
                                ? "Individual clips in this group have custom settings applied. Resetting in Combined Overview will reset all parameters to their default values and overwrite per-clip adjustments."
                                : "This clip has manual silence region adjustments. Resetting will restore all parameters to their default values and clear all manual region adjustments."}
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter className="mt-1">
                        <AlertDialogCancel className="cursor-pointer">
                            Cancel
                        </AlertDialogCancel>
                        <AlertDialogAction
                            onClick={handleConfirmGlobalReset}
                            className={cn(
                                buttonVariants({ variant: "default" }),
                                "bg-teal-700 text-white hover:bg-teal-600 focus-visible:border-0 focus-visible:ring-teal-600 focus-visible:ring-2 cursor-pointer"
                            )}
                        >
                            Reset All
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>

            <div className="flex flex-wrap items-start justify-between gap-x-2 sm:gap-x-3 gap-y-3 pt-0.5 pb-0.5 w-full max-w-md mx-auto md:mx-0">
                <_MinDurationControl />
                <_MinContentControl />
                <div className="h-14 w-px bg-zinc-800/80 self-center hidden sm:block" />
                <_PaddingControl />
            </div>
        </div>
    );
};
