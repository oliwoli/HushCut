import React, { useCallback, useEffect, useRef, useState } from 'react';
import { cn, snapAndClamp } from '@/lib/utils';

export interface DraggableNumberProps {
  value: number;
  onChange: (value: number) => void;
  onChangeEnd?: (value: number) => void;
  onDragStateChange?: (dragging: boolean) => void;
  onReset?: () => void;
  min: number;
  max: number;
  hardMax?: number;
  step?: number;
  fineStep?: number;
  precision?: number;
  unit?: string;
  pixelsPerFullRange?: number;
  disabled?: boolean;
  className?: string;
  inputClassName?: string;
  ariaLabel?: string;
}

const DRAG_THRESHOLD_PX = 3;

/**
 * Figma/Blender-style scrubbable numeric readout: drag horizontally to scrub
 * (hold Shift for fine precision), click to type an exact value, Alt-click to reset.
 */
export const DraggableNumber: React.FC<DraggableNumberProps> = ({
  value,
  onChange,
  onChangeEnd,
  onDragStateChange,
  onReset,
  min,
  max,
  hardMax = max,
  step = 0.01,
  fineStep,
  precision = 2,
  unit,
  pixelsPerFullRange = 180,
  disabled = false,
  className,
  inputClassName,
  ariaLabel,
}) => {
  const resolvedFineStep = fineStep ?? step / 10;

  const [editing, setEditing] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [draftText, setDraftText] = useState('');

  const inputRef = useRef<HTMLInputElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const skipNextBlurCommitRef = useRef(false);

  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    lastX: number;
    dragMax: number;
    accumulated: number;
    lastEmitted: number;
    hasDragged: boolean;
  } | null>(null);

  useEffect(() => {
    if (editing && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [editing]);

  const startEditing = useCallback(() => {
    if (disabled) return;
    skipNextBlurCommitRef.current = false;
    setDraftText(value.toFixed(precision));
    setEditing(true);
  }, [disabled, precision, value]);

  const commitText = useCallback(
    (raw: string) => {
      const cleaned = unit
        ? raw.trim().replace(new RegExp(`${unit.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'), '').trim()
        : raw.trim();
      const parsed = Number.parseFloat(cleaned);
      if (Number.isFinite(parsed)) {
        const next = snapAndClamp(parsed, min, hardMax, resolvedFineStep);
        onChange(next);
        onChangeEnd?.(next);
      }
      setEditing(false);
    },
    [hardMax, min, onChange, onChangeEnd, resolvedFineStep, unit]
  );

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (disabled || editing || e.button !== 0) return;

      if (e.altKey && onReset) {
        e.preventDefault();
        onReset();
        return;
      }

      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);

      dragStateRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        lastX: e.clientX,
        dragMax: Math.max(max, value),
        accumulated: value,
        lastEmitted: value,
        hasDragged: false,
      };
    },
    [disabled, editing, max, onReset, value]
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const state = dragStateRef.current;
      if (!state || e.pointerId !== state.pointerId) return;

      if (!state.hasDragged) {
        if (Math.abs(e.clientX - state.startX) < DRAG_THRESHOLD_PX) {
          return;
        }
        state.hasDragged = true;
        state.lastX = e.clientX;
        setDragging(true);
        onDragStateChange?.(true);
        return;
      }

      const dx = e.clientX - state.lastX;
      state.lastX = e.clientX;
      if (dx === 0) return;

      const range = Math.max(0.0001, state.dragMax - min);
      const baseRate = range / pixelsPerFullRange;
      const multiplier = e.shiftKey ? 0.1 : 1;
      state.accumulated = Math.min(state.dragMax, Math.max(min, state.accumulated + dx * baseRate * multiplier));

      const activeStep = e.shiftKey ? resolvedFineStep : step;
      const snapped = snapAndClamp(state.accumulated, min, state.dragMax, activeStep);
      if (snapped !== state.lastEmitted) {
        state.lastEmitted = snapped;
        onChange(snapped);
      }
    },
    [min, onChange, onDragStateChange, pixelsPerFullRange, resolvedFineStep, step]
  );

  const finishPointerDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const state = dragStateRef.current;
      if (!state || e.pointerId !== state.pointerId) return;
      dragStateRef.current = null;

      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }

      if (state.hasDragged) {
        setDragging(false);
        onDragStateChange?.(false);
        onChangeEnd?.(state.lastEmitted);
      } else if (e.type === 'pointerup') {
        startEditing();
      }
    },
    [onChangeEnd, onDragStateChange, startEditing]
  );

  const handleInputKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        skipNextBlurCommitRef.current = true;
        commitText(draftText);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        skipNextBlurCommitRef.current = true;
        setEditing(false);
      } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        e.preventDefault();
        const parsed = Number.parseFloat(draftText);
        const base = Number.isFinite(parsed) ? parsed : value;
        const activeStep = e.shiftKey ? resolvedFineStep : step;
        const delta = e.key === 'ArrowUp' ? activeStep : -activeStep;
        const next = snapAndClamp(base + delta, min, hardMax, activeStep);
        setDraftText(next.toFixed(precision));
        onChange(next);
      }
    },
    [commitText, draftText, hardMax, min, onChange, precision, resolvedFineStep, step, value]
  );

  const handleInputBlur = useCallback(() => {
    if (skipNextBlurCommitRef.current) {
      skipNextBlurCommitRef.current = false;
      return;
    }
    commitText(draftText);
  }, [commitText, draftText]);

  return (
    <div
      ref={containerRef}
      role={editing ? undefined : 'spinbutton'}
      aria-label={ariaLabel}
      aria-valuemin={min}
      aria-valuemax={Math.max(max, value)}
      aria-valuenow={value}
      aria-disabled={disabled}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishPointerDrag}
      onPointerCancel={finishPointerDrag}
      title={disabled ? undefined : 'Drag horizontally to adjust (Shift: fine), click to type, Alt+click to reset'}
      className={cn(
        'inline-flex items-center justify-center rounded px-1.5 py-0.5 font-mono text-xs tabular-nums tracking-tighter select-none border transition-colors',
        disabled
          ? 'opacity-45 cursor-not-allowed border-transparent text-zinc-500'
          : dragging || editing
            ? 'border-teal-600/70 bg-zinc-900/90 text-zinc-100 cursor-default'
            : 'border-transparent text-zinc-100 hover:bg-zinc-800/80 hover:border-zinc-700/70 cursor-default',
        className
      )}
    >
      {editing ? (
        <input
          ref={inputRef}
          type="text"
          inputMode="decimal"
          aria-label={ariaLabel}
          value={draftText}
          onChange={(e) => setDraftText(e.target.value)}
          onKeyDown={handleInputKeyDown}
          onBlur={handleInputBlur}
          style={{ width: `${Math.max(4, draftText.length + 1)}ch` }}
          className={cn(
            'bg-transparent text-center font-mono tabular-nums tracking-tighter text-zinc-100 outline-none select-text',
            inputClassName
          )}
        />
      ) : (
        <>
          <span>{value.toFixed(precision)}</span>
          {unit && <span className="text-zinc-400 ml-0.5">{unit}</span>}
        </>
      )}
    </div>
  );
};
