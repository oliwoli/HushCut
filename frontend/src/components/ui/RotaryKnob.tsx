import React, { useCallback, useId, useMemo, useRef, useState } from 'react';
import { clamp, cn, snapAndClamp } from '@/lib/utils';
import { useUiStore, type KnobDragDirection } from '@/stores/uiStore';

export interface RotaryKnobProps {
  value: number;
  onChange: (value: number) => void;
  onChangeEnd?: (value: number) => void;
  onDragStateChange?: (dragging: boolean) => void;
  onDoubleClick?: () => void;
  min: number;
  max: number;
  step?: number;
  fineStep?: number;
  size?: number;
  disabled?: boolean;
  dragDirection?: KnobDragDirection;
  showTicks?: boolean;
  tickCount?: number;
  ariaLabel?: string;
  className?: string;
}

const START_ANGLE = -135;
const END_ANGLE = 135;
const SWEEP_ANGLE = END_ANGLE - START_ANGLE;
const CENTER = 32;
const ARC_RADIUS = 23;
const KNOB_RADIUS = 17.5;
const DRAG_THRESHOLD_PX = 2;
const PIXELS_PER_FULL_RANGE = 160;

function polarToCartesian(cx: number, cy: number, radius: number, angleDeg: number) {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  return {
    x: cx + radius * Math.cos(rad),
    y: cy + radius * Math.sin(rad),
  };
}

function describeArc(cx: number, cy: number, radius: number, startAngle: number, endAngle: number): string {
  const start = polarToCartesian(cx, cy, radius, endAngle);
  const end = polarToCartesian(cx, cy, radius, startAngle);
  const largeArcFlag = endAngle - startAngle <= 180 ? '0' : '1';
  return `M ${end.x.toFixed(3)} ${end.y.toFixed(3)} A ${radius} ${radius} 0 ${largeArcFlag} 1 ${start.x.toFixed(3)} ${start.y.toFixed(3)}`;
}

/**
 * Clean DAW-style matte rotary knob with a radial teal value arc, subtle tick
 * marks, horizontal/vertical drag support, Shift fine precision, and double-click reset.
 */
export const RotaryKnob: React.FC<RotaryKnobProps> = ({
  value,
  onChange,
  onChangeEnd,
  onDragStateChange,
  onDoubleClick,
  min,
  max,
  step = 0.01,
  fineStep,
  size = 52,
  disabled = false,
  dragDirection,
  showTicks = true,
  tickCount = 11,
  ariaLabel,
  className,
}) => {
  const storeDragDirection = useUiStore((s) => s.knobDragDirection);
  const resolvedDirection = dragDirection ?? storeDragDirection;
  const resolvedFineStep = fineStep ?? step / 10;

  const rawId = useId();
  const gradientId = `knob-cap-${rawId.replace(/:/g, '')}`;

  const [dragging, setDragging] = useState(false);
  const [activeDragMax, setActiveDragMax] = useState<number | null>(null);

  const dragStateRef = useRef<{
    pointerId: number;
    startPos: number;
    lastPos: number;
    dragMax: number;
    accumulated: number;
    lastEmitted: number;
    hasDragged: boolean;
  } | null>(null);

  const effectiveMax = activeDragMax ?? Math.max(max, value);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (disabled || e.button !== 0) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);

      const pos = resolvedDirection === 'horizontal' ? e.clientX : e.clientY;
      dragStateRef.current = {
        pointerId: e.pointerId,
        startPos: pos,
        lastPos: pos,
        dragMax: Math.max(max, value),
        accumulated: value,
        lastEmitted: value,
        hasDragged: false,
      };
    },
    [disabled, max, resolvedDirection, value]
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const state = dragStateRef.current;
      if (!state || e.pointerId !== state.pointerId) return;

      const pos = resolvedDirection === 'horizontal' ? e.clientX : e.clientY;
      if (!state.hasDragged) {
        if (Math.abs(pos - state.startPos) < DRAG_THRESHOLD_PX) {
          return;
        }
        state.hasDragged = true;
        state.lastPos = pos;
        setDragging(true);
        setActiveDragMax(state.dragMax);
        onDragStateChange?.(true);
        return;
      }

      const deltaPx =
        resolvedDirection === 'horizontal' ? pos - state.lastPos : state.lastPos - pos;
      state.lastPos = pos;
      if (deltaPx === 0) return;

      const range = Math.max(0.0001, state.dragMax - min);
      const baseRate = range / PIXELS_PER_FULL_RANGE;
      const multiplier = e.shiftKey ? 0.1 : 1;
      state.accumulated = clamp(state.accumulated + deltaPx * baseRate * multiplier, min, state.dragMax);

      const activeStep = e.shiftKey ? resolvedFineStep : step;
      const snapped = snapAndClamp(state.accumulated, min, state.dragMax, activeStep);
      if (snapped !== state.lastEmitted) {
        state.lastEmitted = snapped;
        onChange(snapped);
      }
    },
    [min, onChange, onDragStateChange, resolvedDirection, resolvedFineStep, step]
  );

  const finishPointerDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const state = dragStateRef.current;
      if (!state || e.pointerId !== state.pointerId) return;
      dragStateRef.current = null;

      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      setDragging(false);
      setActiveDragMax(null);

      if (state.hasDragged) {
        onDragStateChange?.(false);
        onChangeEnd?.(state.lastEmitted);
      }
    },
    [onChangeEnd, onDragStateChange]
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (disabled) return;
      let dir = 0;
      if (e.key === 'ArrowRight' || e.key === 'ArrowUp') dir = 1;
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') dir = -1;
      else return;

      e.preventDefault();
      const activeStep = e.shiftKey ? resolvedFineStep : step;
      const next = snapAndClamp(value + dir * activeStep, min, effectiveMax, activeStep);
      if (next !== value) {
        onChange(next);
        onChangeEnd?.(next);
      }
    },
    [disabled, effectiveMax, min, onChange, onChangeEnd, resolvedFineStep, step, value]
  );

  const range = Math.max(0.0001, effectiveMax - min);
  const normalized = clamp((value - min) / range, 0, 1);
  const currentAngle = START_ANGLE + normalized * SWEEP_ANGLE;

  const trackPath = useMemo(
    () => describeArc(CENTER, CENTER, ARC_RADIUS, START_ANGLE, END_ANGLE),
    []
  );

  const valueArcPath = useMemo(() => {
    if (normalized <= 0.001) return null;
    return describeArc(CENTER, CENTER, ARC_RADIUS, START_ANGLE, currentAngle);
  }, [currentAngle, normalized]);

  const ticks = useMemo(() => {
    if (!showTicks || tickCount < 2) return [];
    const midIndex = Math.floor((tickCount - 1) / 2);
    return Array.from({ length: tickCount }, (_, i) => {
      const t = i / (tickCount - 1);
      const angle = START_ANGLE + t * SWEEP_ANGLE;
      const isMajor = i === 0 || i === tickCount - 1 || (tickCount % 2 === 1 && i === midIndex);
      const innerR = isMajor ? 26.2 : 26.8;
      const outerR = isMajor ? 30.2 : 29.3;
      const p1 = polarToCartesian(CENTER, CENTER, innerR, angle);
      const p2 = polarToCartesian(CENTER, CENTER, outerR, angle);
      return { p1, p2, isMajor };
    });
  }, [showTicks, tickCount]);

  return (
    <div
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={ariaLabel}
      aria-valuemin={min}
      aria-valuemax={effectiveMax}
      aria-valuenow={value}
      aria-disabled={disabled}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishPointerDrag}
      onPointerCancel={finishPointerDrag}
      onDoubleClick={disabled ? undefined : onDoubleClick}
      onKeyDown={handleKeyDown}
      style={{
        width: size,
        height: size,
      }}
      className={cn(
        'group/rotary relative inline-flex items-center justify-center rounded-full select-none touch-none outline-none',
        disabled ? 'opacity-45 cursor-not-allowed' : 'cursor-default',
        className
      )}
    >
      <svg viewBox="0 0 64 64" className="w-full h-full overflow-visible">
        <defs>
          <linearGradient id={gradientId} x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stopColor="#2e2e34" />
            <stop offset="100%" stopColor="#1c1c20" />
          </linearGradient>
        </defs>

        {/* Outer Tick Marks */}
        {ticks.map((tick, i) => (
          <line
            key={i}
            x1={tick.p1.x}
            y1={tick.p1.y}
            x2={tick.p2.x}
            y2={tick.p2.y}
            stroke={tick.isMajor ? '#a1a1aa' : '#52525b'}
            strokeWidth={tick.isMajor ? 1.25 : 1}
            strokeLinecap="round"
          />
        ))}

        {/* Recessed Track Arc */}
        <path
          d={trackPath}
          fill="none"
          stroke="#09090b"
          strokeWidth={3.5}
          strokeLinecap="round"
        />

        {/* Active Value Arc */}
        {valueArcPath && (
          <path
            d={valueArcPath}
            fill="none"
            stroke={dragging ? '#14b8a6' : '#0f766e'}
            strokeWidth={3.5}
            strokeLinecap="round"
            className="transition-colors duration-75"
          />
        )}

        {/* Matte Knob Cap */}
        <circle
          cx={CENTER}
          cy={CENTER}
          r={KNOB_RADIUS}
          fill={`url(#${gradientId})`}
          stroke={dragging ? '#14b8a6' : '#3f3f46'}
          strokeWidth={1.25}
          className="transition-colors duration-75 group-hover/rotary:stroke-zinc-500"
        />

        {/* Subtle Inner Cap Ring */}
        <circle
          cx={CENTER}
          cy={CENTER}
          r={KNOB_RADIUS - 2}
          fill="none"
          stroke="rgba(255,255,255,0.04)"
          strokeWidth={1}
        />

        {/* Rotating Indicator Notch */}
        <g transform={`rotate(${currentAngle} ${CENTER} ${CENTER})`}>
          <line
            x1={CENTER}
            y1={CENTER - 6.5}
            x2={CENTER}
            y2={CENTER - 14.5}
            stroke={dragging ? '#5eead4' : '#e4e4e7'}
            strokeWidth={2.2}
            strokeLinecap="round"
          />
        </g>
      </svg>
    </div>
  );
};
