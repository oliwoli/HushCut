import { create } from 'zustand';
import type { WaveformScale } from '@/lib/utils';

export type KnobDragDirection = 'horizontal' | 'vertical';

interface UiState {
  isInfoDialogOpen: boolean;
  setInfoDialogOpen: (isOpen: boolean) => void;
  isSettingsDialogOpen: boolean;
  setSettingsDialogOpen: (isOpen: boolean) => void;
  uiScale: number;
  setUiScale: (uiScale: number) => void;
  confirmOverwritePerClipChanges: boolean;
  setConfirmOverwritePerClipChanges: (confirm: boolean) => void;
  knobDragDirection: KnobDragDirection;
  setKnobDragDirection: (dir: KnobDragDirection) => void;
  waveformScale: WaveformScale;
  setWaveformScale: (scale: WaveformScale) => void;
}

export const useUiStore = create<UiState>((set) => ({
  isInfoDialogOpen: false,
  setInfoDialogOpen: (isOpen) => set({ isInfoDialogOpen: isOpen }),
  isSettingsDialogOpen: false,
  setSettingsDialogOpen: (isOpen) => set({ isSettingsDialogOpen: isOpen }),
  uiScale: 1.0,
  setUiScale: (value) => set({ uiScale: value}),
  confirmOverwritePerClipChanges: true,
  setConfirmOverwritePerClipChanges: (confirm) => set({ confirmOverwritePerClipChanges: confirm }),
  knobDragDirection: 'horizontal',
  setKnobDragDirection: (dir) => set({ knobDragDirection: dir }),
  waveformScale: 'logarithmic',
  setWaveformScale: (scale) => set({ waveformScale: scale }),
}));