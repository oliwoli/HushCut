import {
  buildChunkSliceUrl,
  buildPlayableSegments,
  findNextPlayablePiece,
  parseWavPCM,
  type PlayableSegment,
  type SilenceInterval,
} from "./playableSchedule";
import {
  WSOLA_PROCESSOR_NAME,
  ensureWsolaWorkletLoaded,
  extractResampledPiece,
} from "./wsolaWorklet";

const CHUNK_DURATION_SEC = 8.0;
const LOOKAHEAD_SEC = 3.0;
const SCHEDULER_INTERVAL_MS = 100;
const FADE_SEC = 0.004;
const MAX_CACHED_CHUNKS = 16;

let sharedAudioContext: AudioContext | null = null;

function setWebAudioSessionPlayback(): void {
  const nav = globalThis.navigator as
    | (Navigator & { audioSession?: { type: string } })
    | undefined;
  if (!nav?.audioSession) return;
  try {
    nav.audioSession.type = "playback";
  } catch {
    // Ignore unsupported audioSession mutation
  }
}

export function getSharedAudioContext(): AudioContext {
  setWebAudioSessionPlayback();
  if (!sharedAudioContext || sharedAudioContext.state === "closed") {
    sharedAudioContext = new AudioContext();
  }
  return sharedAudioContext;
}

async function decodeWavToAudioBuffer(
  audioCtx: AudioContext,
  arrayBuffer: ArrayBuffer
): Promise<AudioBuffer | null> {
  const wav = parseWavPCM(arrayBuffer);
  if (wav) {
    const bytesPerSample = wav.bitsPerSample / 8;
    const blockAlign = wav.numChannels * bytesPerSample;
    const frameCount = Math.floor(wav.dataSize / blockAlign);
    if (frameCount <= 0) {
      return null;
    }

    const audioBuffer = audioCtx.createBuffer(
      wav.numChannels,
      frameCount,
      wav.sampleRate
    );

    if (wav.audioFormat === 1 && wav.bitsPerSample === 16) {
      if (wav.numChannels === 1 && wav.dataOffset % 2 === 0) {
        const src = new Int16Array(arrayBuffer, wav.dataOffset, frameCount);
        const dst = audioBuffer.getChannelData(0);
        const inv = 1 / 32768;
        for (let i = 0; i < frameCount; i++) {
          dst[i] = src[i] * inv;
        }
      } else {
        const view = new DataView(arrayBuffer);
        const inv = 1 / 32768;
        for (let ch = 0; ch < wav.numChannels; ch++) {
          const dst = audioBuffer.getChannelData(ch);
          for (let i = 0; i < frameCount; i++) {
            const byteOff = wav.dataOffset + (i * wav.numChannels + ch) * 2;
            dst[i] = view.getInt16(byteOff, true) * inv;
          }
        }
      }
      return audioBuffer;
    }

    if (wav.audioFormat === 3 && wav.bitsPerSample === 32) {
      if (wav.numChannels === 1 && wav.dataOffset % 4 === 0) {
        const src = new Float32Array(arrayBuffer, wav.dataOffset, frameCount);
        audioBuffer.getChannelData(0).set(src);
      } else {
        const view = new DataView(arrayBuffer);
        for (let ch = 0; ch < wav.numChannels; ch++) {
          const dst = audioBuffer.getChannelData(ch);
          for (let i = 0; i < frameCount; i++) {
            const byteOff = wav.dataOffset + (i * wav.numChannels + ch) * 4;
            dst[i] = view.getFloat32(byteOff, true);
          }
        }
      }
      return audioBuffer;
    }
  }

  return audioCtx.decodeAudioData(arrayBuffer.slice(0));
}

interface ScheduledPiece {
  source: AudioBufferSourceNode;
  gainNode: GainNode;
  mediaStart: number;
  mediaEnd: number;
  startWhen: number;
  endWhen: number;
  playbackRate: number;
  isLastPiece: boolean;
}

interface ListenerEntry {
  fn: EventListenerOrEventListenerObject;
  once: boolean;
}

export interface ChunkedWebAudioPlayerOptions {
  duration?: number;
}

/**
 * Chunked look-ahead Web Audio media implementation compatible with WaveSurfer v8's
 * `options.media` contract. Streams 8-second PCM WAV windows on demand and schedules
 * upcoming non-silent segments ahead of time on `AudioContext.currentTime` with
 * click-free boundary fades.
 */
export class ChunkedWebAudioPlayer {
  private audioCtx: AudioContext;
  private masterGain: GainNode;
  private listeners = new Map<string, Set<ListenerEntry>>();

  private _currentSrc = "";
  private _duration = 0;
  private _paused = true;
  private _ended = false;
  private _volume = 1;
  private _muted = false;
  private _playbackRate = 1;

  public controls = false;
  public autoplay = false;
  public seeking = false;
  public preservesPitch = true;
  public error: Error | null = null;

  private _destroyed = false;
  private srcGeneration = 0;
  private playGeneration = 0;

  private silences: readonly SilenceInterval[] | null | undefined = null;
  private clipStartOffset = 0;
  private skipSilences = true;
  private playableSegments: PlayableSegment[] = [];

  private anchorMediaTime = 0;
  private scheduleMediaCursor = 0;
  private scheduleAudioCursor = 0;
  private prevEndedAtCut = true;
  private reachedEnd = false;

  private scheduledPieces: ScheduledPiece[] = [];
  private schedulerIntervalId: number | null = null;
  private isScheduling = false;
  private needsReschedule = false;
  private pendingScheduleGen: number | null = null;

  private wsolaNode: AudioWorkletNode | null = null;
  private usingWsola = false;
  private wsolaPositionAnchor: {
    mediaTime: number;
    ctxTime: number;
    rate: number;
  } | null = null;
  private wsolaConsumedSamples = 0;
  private wsolaPushedSamples = 0;
  private wsolaReachedEnd = false;

  private chunkCache = new Map<number, AudioBuffer>();
  private inFlightChunks = new Map<
    number,
    { promise: Promise<AudioBuffer | null>; controller: AbortController }
  >();
  private fullClipBuffer: AudioBuffer | null = null;
  private fullClipPromise: Promise<AudioBuffer | null> | null = null;
  private fullClipAbort: AbortController | null = null;

  constructor(options?: ChunkedWebAudioPlayerOptions) {
    this.audioCtx = getSharedAudioContext();
    this.masterGain = this.audioCtx.createGain();
    this.masterGain.gain.value = this._volume;
    this.masterGain.connect(this.audioCtx.destination);
    if (options?.duration != null && Number.isFinite(options.duration)) {
      this._duration = Math.max(0, options.duration);
    }
    this.rebuildPlayableSegments();
  }

  // --- EventTarget surface ---

  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions
  ): void {
    if (!listener) return;
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    const once = typeof options === "object" && Boolean(options?.once);
    for (const existing of set) {
      if (existing.fn === listener && existing.once === once) {
        return;
      }
    }
    set.add({ fn: listener, once });
  }

  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null
  ): void {
    if (!listener) return;
    const set = this.listeners.get(type);
    if (!set) return;
    for (const entry of set) {
      if (entry.fn === listener) {
        set.delete(entry);
      }
    }
  }

  private emit(type: string): void {
    const set = this.listeners.get(type);
    if (!set || set.size === 0) return;
    const entries = [...set];
    const event = new Event(type);
    for (const entry of entries) {
      if (entry.once) {
        set.delete(entry);
      }
      try {
        if (typeof entry.fn === "function") {
          entry.fn.call(this, event);
        } else {
          entry.fn.handleEvent(event);
        }
      } catch (err) {
        console.error(`ChunkedWebAudioPlayer listener error (${type}):`, err);
      }
    }
  }

  // --- HTMLMediaElement properties ---

  get readyState(): number {
    return this._currentSrc ? 4 : 0;
  }

  get currentSrc(): string {
    return this._currentSrc;
  }

  get src(): string {
    return this._currentSrc;
  }

  set src(value: string) {
    const next = value || "";
    if (next === this._currentSrc) return;

    this.stopPlaybackInternal();
    this.abortAndClearCache();
    this._currentSrc = next;
    this.error = null;
    this._ended = false;
    this.anchorMediaTime = 0;
    const gen = ++this.srcGeneration;

    if (!next) {
      this.emit("emptied");
      return;
    }

    // Prefetch chunk 0 immediately and notify metadata readiness asynchronously
    void this.prefetchChunk(0);
    Promise.resolve().then(() => {
      if (this._destroyed || gen !== this.srcGeneration || !this._currentSrc) {
        return;
      }
      this.emit("loadedmetadata");
      this.emit("canplay");
      if (this.autoplay) {
        void this.play();
      }
    });
  }

  get duration(): number {
    return this._duration;
  }

  set duration(value: number) {
    if (Number.isFinite(value) && value >= 0) {
      const changed = value !== this._duration;
      this._duration = value;
      this.rebuildPlayableSegments();
      if (changed) {
        this.emit("durationchange");
      }
    }
  }

  get paused(): boolean {
    return this._paused;
  }

  get ended(): boolean {
    return this._ended;
  }

  get volume(): number {
    return this._volume;
  }

  set volume(value: number) {
    const clamped = Math.max(0, Math.min(1, value));
    this._volume = clamped;
    if (!this._muted) {
      this.masterGain.gain.setValueAtTime(clamped, this.audioCtx.currentTime);
    }
    this.emit("volumechange");
  }

  get muted(): boolean {
    return this._muted;
  }

  set muted(value: boolean) {
    const next = Boolean(value);
    if (this._muted === next) return;
    this._muted = next;
    this.masterGain.gain.setValueAtTime(
      next ? 0 : this._volume,
      this.audioCtx.currentTime
    );
    this.emit("volumechange");
  }

  get playbackRate(): number {
    return this._playbackRate;
  }

  set playbackRate(value: number) {
    if (!Number.isFinite(value) || value <= 0) return;
    if (value === this._playbackRate) return;

    const wasPlaying = !this._paused;
    const cur = wasPlaying ? this.currentTime : this.anchorMediaTime;
    const wasUsingWsola = this.usingWsola;
    this._playbackRate = value;
    const willUseWsola = this.shouldUseWsola();

    if (wasPlaying) {
      if (wasUsingWsola && willUseWsola && this.wsolaNode) {
        this.wsolaPositionAnchor = {
          mediaTime: cur,
          ctxTime: this.audioCtx.currentTime,
          rate: value,
        };
        this.wsolaNode.port.postMessage({
          type: "setRate",
          generation: this.playGeneration,
          rate: value,
        });
        void this.feedWsolaAhead(this.playGeneration);
      } else {
        const gen = ++this.playGeneration;
        this.stopSchedulerInterval();
        this.stopScheduledNodes(wasUsingWsola ? 0 : FADE_SEC);
        if (wasUsingWsola) {
          this.resetWsola(gen, false);
        }
        this.anchorMediaTime = cur;
        this.beginSchedulingFrom(cur, gen);
      }
    }

    this.emit("ratechange");
  }

  get currentTime(): number {
    if (this._paused) {
      return this.anchorMediaTime;
    }

    if (this.usingWsola) {
      if (!this.wsolaPositionAnchor) {
        return this.anchorMediaTime;
      }
      const { mediaTime, ctxTime, rate } = this.wsolaPositionAnchor;
      const dt = Math.min(0.05, Math.max(0, this.audioCtx.currentTime - ctxTime));
      const est = mediaTime + dt * rate;
      return this._duration > 0 ? Math.min(this._duration, est) : est;
    }

    if (this.scheduledPieces.length === 0) {
      return this.anchorMediaTime;
    }

    const now = this.audioCtx.currentTime;
    for (let i = 0; i < this.scheduledPieces.length; i++) {
      const p = this.scheduledPieces[i];
      if (now < p.startWhen) {
        return p.mediaStart;
      }
      if (now <= p.endWhen) {
        const elapsed = (now - p.startWhen) * p.playbackRate;
        return Math.min(p.mediaEnd, p.mediaStart + elapsed);
      }
    }

    return this.scheduledPieces[this.scheduledPieces.length - 1].mediaEnd;
  }

  set currentTime(value: number) {
    const clamped =
      Number.isFinite(this._duration) && this._duration > 0
        ? Math.max(0, Math.min(value, this._duration))
        : Math.max(0, value);

    this._ended = false;
    this.anchorMediaTime = clamped;

    if (!this._paused) {
      const gen = ++this.playGeneration;
      this.stopSchedulerInterval();
      this.stopScheduledNodes(0);
      this.beginSchedulingFrom(clamped, gen);
    } else if (this._currentSrc) {
      const chunkIdx = Math.floor(clamped / CHUNK_DURATION_SEC);
      void this.prefetchChunk(chunkIdx);
    }

    this.emit("seeking");
    this.emit("seeked");
    this.emit("timeupdate");
  }

  // --- Silence configuration ---

  setSilenceConfig(
    silences: readonly SilenceInterval[] | null | undefined,
    clipStartOffset: number,
    skipSilences: boolean
  ): void {
    this.silences = silences;
    this.clipStartOffset = clipStartOffset;
    this.skipSilences = skipSilences;
    this.rebuildPlayableSegments();

    if (!this._paused && !this._destroyed) {
      const cur = this.currentTime;
      this.anchorMediaTime = cur;
      const gen = ++this.playGeneration;
      this.stopSchedulerInterval();
      this.stopScheduledNodes(this.usingWsola ? 0 : 0.005);
      this.beginSchedulingFrom(cur, gen);
    }
  }

  private rebuildPlayableSegments(): void {
    this.playableSegments = buildPlayableSegments(
      this._duration,
      this.silences,
      this.clipStartOffset,
      this.skipSilences
    );
  }

  // --- Playback controls ---

  async play(): Promise<void> {
    if (this._destroyed || !this._paused) return;

    this._paused = false;
    this._ended = false;

    if (
      this.anchorMediaTime >= this._duration - 0.001 ||
      this.anchorMediaTime < 0
    ) {
      this.anchorMediaTime = 0;
    }

    const gen = ++this.playGeneration;
    this.emit("play");

    if (this.audioCtx.state === "suspended") {
      try {
        await this.audioCtx.resume();
      } catch {
        // Continue best-effort if resume fails
      }
    }

    if (this._destroyed || this._paused || gen !== this.playGeneration) {
      return;
    }

    this.beginSchedulingFrom(this.anchorMediaTime, gen);
  }

  pause(): void {
    if (this._paused) return;
    this.anchorMediaTime = this.currentTime;
    this.stopPlaybackInternal();
    this.emit("pause");
  }

  async load(): Promise<void> {
    return;
  }

  canPlayType(mimeType: string): string {
    return /^(audio|video)\//.test(mimeType) ? "maybe" : "";
  }

  removeAttribute(attrName: string): void {
    switch (attrName) {
      case "src":
        this.src = "";
        break;
      case "playbackRate":
        this.playbackRate = 1;
        break;
      case "currentTime":
        this.currentTime = 0;
        break;
      case "duration":
        this.duration = 0;
        break;
      case "volume":
        this.volume = 0;
        break;
      case "muted":
        this.muted = false;
        break;
    }
  }

  remove(): void {
    this.destroy();
  }

  destroy(): void {
    if (this._destroyed) return;
    this._destroyed = true;
    this.srcGeneration++;
    this.stopPlaybackInternal();
    this.abortAndClearCache();
    if (this.wsolaNode) {
      this.wsolaNode.port.onmessage = null;
      try {
        this.wsolaNode.disconnect();
      } catch {
        // Ignore disconnect errors
      }
      this.wsolaNode = null;
    }
    try {
      this.masterGain.disconnect();
    } catch {
      // Ignore disconnect errors
    }
    this.listeners.clear();
  }

  // --- Internal scheduling & chunk fetching ---

  private shouldUseWsola(): boolean {
    return this.preservesPitch && Math.abs(this._playbackRate - 1.0) > 0.001;
  }

  private resetWsola(generation: number, active: boolean): void {
    this.usingWsola = active;
    this.wsolaPositionAnchor = null;
    this.wsolaConsumedSamples = 0;
    this.wsolaPushedSamples = 0;
    this.wsolaReachedEnd = false;
    if (this.wsolaNode) {
      this.wsolaNode.port.postMessage({
        type: "reset",
        generation,
        rate: this._playbackRate,
        active,
      });
    }
  }

  private async ensureWsolaNode(): Promise<AudioWorkletNode | null> {
    if (this._destroyed) return null;
    if (this.wsolaNode) return this.wsolaNode;

    const loaded = await ensureWsolaWorkletLoaded(this.audioCtx);
    if (!loaded || this._destroyed) {
      return null;
    }
    if (this.wsolaNode) {
      return this.wsolaNode;
    }

    try {
      const node = new AudioWorkletNode(this.audioCtx, WSOLA_PROCESSOR_NAME, {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
      });
      node.connect(this.masterGain);
      node.port.onmessage = (event) => {
        const msg = event.data;
        if (
          !msg ||
          this._destroyed ||
          this._paused ||
          !this.usingWsola ||
          msg.generation !== this.playGeneration
        ) {
          return;
        }
        if (msg.type === "position") {
          if (typeof msg.consumedInputSamples === "number") {
            this.wsolaConsumedSamples = msg.consumedInputSamples;
          }
          if (typeof msg.mediaTime === "number") {
            this.wsolaPositionAnchor = {
              mediaTime: msg.mediaTime,
              ctxTime:
                typeof msg.ctxTime === "number"
                  ? msg.ctxTime
                  : this.audioCtx.currentTime,
              rate: typeof msg.rate === "number" ? msg.rate : this._playbackRate,
            };
            this.anchorMediaTime = msg.mediaTime;
          }
        } else if (msg.type === "ended") {
          this.handlePlaybackReachedEnd(this.playGeneration);
        }
      };
      this.wsolaNode = node;
      return node;
    } catch (err) {
      console.warn("Failed to create WSOLA AudioWorkletNode:", err);
      return null;
    }
  }

  private stopPlaybackInternal(): void {
    this.playGeneration++;
    this._paused = true;
    this.stopSchedulerInterval();
    this.stopScheduledNodes(0);
    this.resetWsola(this.playGeneration, false);
  }

  private stopSchedulerInterval(): void {
    if (this.schedulerIntervalId !== null) {
      window.clearInterval(this.schedulerIntervalId);
      this.schedulerIntervalId = null;
    }
  }

  private stopScheduledNodes(fadeOutSec: number): void {
    const pieces = this.scheduledPieces;
    this.scheduledPieces = [];
    if (pieces.length === 0) return;

    const now = this.audioCtx.currentTime;
    for (const piece of pieces) {
      piece.source.onended = null;
      if (fadeOutSec > 0 && now < piece.endWhen) {
        try {
          piece.gainNode.gain.cancelScheduledValues(now);
          piece.gainNode.gain.setValueAtTime(piece.gainNode.gain.value, now);
          piece.gainNode.gain.linearRampToValueAtTime(0, now + fadeOutSec);
          piece.source.stop(now + fadeOutSec + 0.002);
        } catch {
          try {
            piece.source.stop();
          } catch {
            // Ignore
          }
        }
        window.setTimeout(() => {
          try {
            piece.source.disconnect();
            piece.gainNode.disconnect();
          } catch {
            // Ignore
          }
        }, Math.ceil((fadeOutSec + 0.02) * 1000));
      } else {
        try {
          piece.source.stop();
        } catch {
          // Ignore InvalidStateError if already stopped
        }
        try {
          piece.source.disconnect();
          piece.gainNode.disconnect();
        } catch {
          // Ignore
        }
      }
    }
  }

  private beginSchedulingFrom(mediaTime: number, generation: number): void {
    this.stopSchedulerInterval();
    if (this.shouldUseWsola()) {
      void this.beginWsolaSchedulingFrom(mediaTime, generation);
      return;
    }
    if (this.usingWsola) {
      this.resetWsola(generation, false);
    }
    this.beginDirectSchedulingFrom(mediaTime, generation);
  }

  private beginDirectSchedulingFrom(
    mediaTime: number,
    generation: number
  ): void {
    this.usingWsola = false;
    this.scheduleMediaCursor = mediaTime;
    this.scheduleAudioCursor = this.audioCtx.currentTime + 0.015;
    this.prevEndedAtCut = true;
    this.reachedEnd = false;

    this.schedulerIntervalId = window.setInterval(() => {
      void this.scheduleAhead(generation);
    }, SCHEDULER_INTERVAL_MS);

    void this.scheduleAhead(generation);
  }

  private async beginWsolaSchedulingFrom(
    mediaTime: number,
    generation: number
  ): Promise<void> {
    this.usingWsola = true;
    this.anchorMediaTime = mediaTime;
    this.wsolaPositionAnchor = {
      mediaTime,
      ctxTime: this.audioCtx.currentTime,
      rate: this._playbackRate,
    };
    this.wsolaConsumedSamples = 0;
    this.wsolaPushedSamples = 0;
    this.wsolaReachedEnd = false;

    const node = await this.ensureWsolaNode();
    if (this._destroyed || this._paused || generation !== this.playGeneration) {
      return;
    }
    if (!node) {
      this.beginDirectSchedulingFrom(mediaTime, generation);
      return;
    }

    this.resetWsola(generation, true);
    this.wsolaPositionAnchor = {
      mediaTime,
      ctxTime: this.audioCtx.currentTime,
      rate: this._playbackRate,
    };
    this.scheduleMediaCursor = mediaTime;
    this.prevEndedAtCut = true;

    this.schedulerIntervalId = window.setInterval(() => {
      void this.feedWsolaAhead(generation);
    }, SCHEDULER_INTERVAL_MS);

    void this.feedWsolaAhead(generation);
  }

  private async feedWsolaAhead(generation: number): Promise<void> {
    if (
      this._destroyed ||
      this._paused ||
      !this.usingWsola ||
      !this.wsolaNode ||
      generation !== this.playGeneration ||
      this.wsolaReachedEnd
    ) {
      return;
    }

    if (this.isScheduling) {
      this.needsReschedule = true;
      this.pendingScheduleGen = generation;
      return;
    }

    this.isScheduling = true;
    try {
      do {
        this.needsReschedule = false;
        this.pendingScheduleGen = null;

        const targetBufferedSamples = Math.round(
          this.audioCtx.sampleRate *
            LOOKAHEAD_SEC *
            Math.max(1, this._playbackRate)
        );

        while (
          !this._destroyed &&
          !this._paused &&
          this.usingWsola &&
          this.wsolaNode &&
          generation === this.playGeneration &&
          !this.wsolaReachedEnd &&
          this.wsolaPushedSamples - this.wsolaConsumedSamples <
            targetBufferedSamples
        ) {
          const piece = findNextPlayablePiece(
            this.scheduleMediaCursor,
            this.playableSegments,
            CHUNK_DURATION_SEC,
            this._duration,
            this.prevEndedAtCut
          );

          if (!piece) {
            this.wsolaReachedEnd = true;
            this.wsolaNode.port.postMessage({ type: "eos", generation });
            break;
          }

          const chunkResult = await this.getChunkBuffer(piece.chunkIndex);
          if (
            this._destroyed ||
            this._paused ||
            !this.usingWsola ||
            !this.wsolaNode ||
            generation !== this.playGeneration
          ) {
            return;
          }

          if (!chunkResult) {
            this.pause();
            return;
          }

          const { buffer, chunkStart } = chunkResult;
          const offsetInChunk = Math.max(0, piece.mediaStart - chunkStart);
          const available = Math.max(0, buffer.duration - offsetInChunk);
          const mediaLen = Math.min(
            piece.mediaEnd - piece.mediaStart,
            available
          );

          if (mediaLen <= 0.0005) {
            this.scheduleMediaCursor = piece.mediaEnd;
            this.prevEndedAtCut = piece.endsAtCut;
            continue;
          }

          const ch0 = buffer.getChannelData(0);
          const ch1 =
            buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : null;
          const { left, right } = extractResampledPiece(
            ch0,
            ch1,
            buffer.sampleRate,
            this.audioCtx.sampleRate,
            offsetInChunk,
            mediaLen,
            piece.startsAtCut ? FADE_SEC : 0,
            piece.endsAtCut ? FADE_SEC : 0
          );

          if (left.length > 0) {
            this.wsolaNode.port.postMessage(
              {
                type: "push",
                generation,
                left,
                right,
                mediaStart: piece.mediaStart,
                mediaEnd: piece.mediaStart + mediaLen,
              },
              [left.buffer, right.buffer]
            );
            this.wsolaPushedSamples += left.length;
          }

          this.scheduleMediaCursor = piece.mediaEnd;
          this.prevEndedAtCut = piece.endsAtCut;
        }
      } while (
        this.needsReschedule &&
        !this._destroyed &&
        !this._paused &&
        this.usingWsola &&
        generation === this.playGeneration
      );

      if (
        !this.wsolaReachedEnd &&
        !this._destroyed &&
        !this._paused &&
        this.usingWsola &&
        generation === this.playGeneration
      ) {
        const upcoming = findNextPlayablePiece(
          this.scheduleMediaCursor,
          this.playableSegments,
          CHUNK_DURATION_SEC,
          this._duration,
          this.prevEndedAtCut
        );
        if (upcoming) {
          void this.prefetchChunk(upcoming.chunkIndex);
        }
      }
    } finally {
      this.isScheduling = false;
      const pendingGen = this.pendingScheduleGen;
      this.pendingScheduleGen = null;
      if (
        pendingGen !== null &&
        pendingGen === this.playGeneration &&
        !this._destroyed &&
        !this._paused
      ) {
        if (this.usingWsola) {
          void this.feedWsolaAhead(pendingGen);
        } else {
          void this.scheduleAhead(pendingGen);
        }
      }
    }
  }

  private async scheduleAhead(generation: number): Promise<void> {
    if (
      this._destroyed ||
      this._paused ||
      generation !== this.playGeneration ||
      this.reachedEnd
    ) {
      return;
    }

    if (this.isScheduling) {
      this.needsReschedule = true;
      this.pendingScheduleGen = generation;
      return;
    }

    this.isScheduling = true;
    try {
      do {
        this.needsReschedule = false;
        this.pendingScheduleGen = null;

        while (
          !this._destroyed &&
          !this._paused &&
          generation === this.playGeneration &&
          !this.reachedEnd &&
          this.scheduleAudioCursor < this.audioCtx.currentTime + LOOKAHEAD_SEC
        ) {
          const piece = findNextPlayablePiece(
            this.scheduleMediaCursor,
            this.playableSegments,
            CHUNK_DURATION_SEC,
            this._duration,
            this.prevEndedAtCut
          );

          if (!piece) {
            this.reachedEnd = true;
            if (this.scheduledPieces.length === 0) {
              this.handlePlaybackReachedEnd(generation);
            } else {
              this.scheduledPieces[this.scheduledPieces.length - 1].isLastPiece =
                true;
            }
            break;
          }

          const chunkResult = await this.getChunkBuffer(piece.chunkIndex);
          if (
            this._destroyed ||
            this._paused ||
            generation !== this.playGeneration
          ) {
            return;
          }

          if (!chunkResult) {
            this.pause();
            return;
          }

          const { buffer, chunkStart } = chunkResult;
          const offsetInChunk = Math.max(0, piece.mediaStart - chunkStart);
          const available = Math.max(0, buffer.duration - offsetInChunk);
          const mediaLen = Math.min(
            piece.mediaEnd - piece.mediaStart,
            available
          );

          if (mediaLen <= 0.0005) {
            this.scheduleMediaCursor = piece.mediaEnd;
            this.prevEndedAtCut = piece.endsAtCut;
            continue;
          }

          const now = this.audioCtx.currentTime;
          if (this.scheduleAudioCursor < now + 0.005) {
            this.scheduleAudioCursor = now + 0.005;
          }

          const rate = this._playbackRate;
          const realDuration = mediaLen / rate;
          const startWhen = this.scheduleAudioCursor;
          const endWhen = startWhen + realDuration;

          const source = this.audioCtx.createBufferSource();
          source.buffer = buffer;
          source.playbackRate.value = rate;

          const gainNode = this.audioCtx.createGain();
          const fade = Math.min(FADE_SEC, realDuration * 0.4);
          if (piece.startsAtCut) {
            gainNode.gain.setValueAtTime(0, startWhen);
            gainNode.gain.linearRampToValueAtTime(1, startWhen + fade);
          } else {
            gainNode.gain.setValueAtTime(1, startWhen);
          }
          if (piece.endsAtCut) {
            gainNode.gain.setValueAtTime(
              1,
              Math.max(startWhen + fade, endWhen - fade)
            );
            gainNode.gain.linearRampToValueAtTime(0, endWhen);
          }

          source.connect(gainNode);
          gainNode.connect(this.masterGain);

          const scheduledEntry: ScheduledPiece = {
            source,
            gainNode,
            mediaStart: piece.mediaStart,
            mediaEnd: piece.mediaStart + mediaLen,
            startWhen,
            endWhen,
            playbackRate: rate,
            isLastPiece: false,
          };

          this.scheduledPieces.push(scheduledEntry);

          source.onended = () => {
            const idx = this.scheduledPieces.indexOf(scheduledEntry);
            if (idx !== -1) {
              this.scheduledPieces.splice(idx, 1);
            }
            try {
              source.disconnect();
              gainNode.disconnect();
            } catch {
              // Ignore
            }
            if (
              scheduledEntry.isLastPiece &&
              !this._destroyed &&
              !this._paused &&
              generation === this.playGeneration &&
              this.reachedEnd
            ) {
              this.handlePlaybackReachedEnd(generation);
            }
          };

          source.start(startWhen, offsetInChunk, mediaLen);

          this.scheduleAudioCursor = endWhen;
          this.scheduleMediaCursor = piece.mediaEnd;
          this.prevEndedAtCut = piece.endsAtCut;
        }
      } while (
        this.needsReschedule &&
        !this._destroyed &&
        !this._paused &&
        generation === this.playGeneration
      );

      // Prefetch the next chunk beyond the lookahead window so it's warm in cache
      if (
        !this.reachedEnd &&
        !this._destroyed &&
        !this._paused &&
        generation === this.playGeneration
      ) {
        const upcoming = findNextPlayablePiece(
          this.scheduleMediaCursor,
          this.playableSegments,
          CHUNK_DURATION_SEC,
          this._duration,
          this.prevEndedAtCut
        );
        if (upcoming) {
          void this.prefetchChunk(upcoming.chunkIndex);
        }
      }
    } finally {
      this.isScheduling = false;
      const pendingGen = this.pendingScheduleGen;
      this.pendingScheduleGen = null;
      if (
        pendingGen !== null &&
        pendingGen === this.playGeneration &&
        !this._destroyed &&
        !this._paused
      ) {
        if (this.usingWsola) {
          void this.feedWsolaAhead(pendingGen);
        } else {
          void this.scheduleAhead(pendingGen);
        }
      }
    }
  }

  private handlePlaybackReachedEnd(generation: number): void {
    if (this._destroyed || generation !== this.playGeneration) return;
    this.stopPlaybackInternal();
    this.anchorMediaTime = this._duration;
    this.emit("pause");
    if (this._destroyed) return;
    this._ended = true;
    this.emit("ended");
  }

  private abortAndClearCache(): void {
    for (const entry of this.inFlightChunks.values()) {
      entry.controller.abort();
    }
    this.inFlightChunks.clear();
    this.chunkCache.clear();
    if (this.fullClipAbort) {
      this.fullClipAbort.abort();
      this.fullClipAbort = null;
    }
    this.fullClipBuffer = null;
    this.fullClipPromise = null;
  }

  private touchCache(chunkIndex: number, buffer: AudioBuffer): void {
    if (this.chunkCache.has(chunkIndex)) {
      this.chunkCache.delete(chunkIndex);
    }
    this.chunkCache.set(chunkIndex, buffer);
    while (this.chunkCache.size > MAX_CACHED_CHUNKS) {
      const oldestKey = this.chunkCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.chunkCache.delete(oldestKey);
    }
  }

  private async prefetchChunk(chunkIndex: number): Promise<void> {
    try {
      await this.getChunkBuffer(chunkIndex);
    } catch {
      // Prefetch failures are handled when playback actually needs the chunk
    }
  }

  private async getChunkBuffer(
    chunkIndex: number
  ): Promise<{ buffer: AudioBuffer; chunkStart: number } | null> {
    if (!this._currentSrc || this._destroyed) return null;

    const chunkStart = chunkIndex * CHUNK_DURATION_SEC;
    const chunkEnd =
      this._duration > 0
        ? Math.min(this._duration, (chunkIndex + 1) * CHUNK_DURATION_SEC)
        : (chunkIndex + 1) * CHUNK_DURATION_SEC;

    const sliceUrl = buildChunkSliceUrl(this._currentSrc, chunkStart, chunkEnd);
    if (!sliceUrl) {
      const fullBuf = await this.getFullClipBuffer();
      return fullBuf ? { buffer: fullBuf, chunkStart: 0 } : null;
    }

    const cached = this.chunkCache.get(chunkIndex);
    if (cached) {
      this.touchCache(chunkIndex, cached);
      return { buffer: cached, chunkStart };
    }

    const existing = this.inFlightChunks.get(chunkIndex);
    if (existing) {
      const buf = await existing.promise;
      return buf ? { buffer: buf, chunkStart } : null;
    }

    const gen = this.srcGeneration;
    const controller = new AbortController();

    const promise = (async (): Promise<AudioBuffer | null> => {
      try {
        const resp = await fetch(sliceUrl, { signal: controller.signal });
        if (!resp.ok) {
          throw new Error(
            `Failed to fetch audio chunk ${chunkIndex}: ${resp.status} (${resp.statusText})`
          );
        }
        const arrayBuffer = await resp.arrayBuffer();
        if (this._destroyed || gen !== this.srcGeneration) {
          return null;
        }
        const decoded = await decodeWavToAudioBuffer(this.audioCtx, arrayBuffer);
        if (this._destroyed || gen !== this.srcGeneration) {
          return null;
        }
        if (decoded) {
          this.touchCache(chunkIndex, decoded);
        }
        return decoded;
      } catch (err) {
        if (
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === "AbortError")
        ) {
          return null;
        }
        if (gen === this.srcGeneration && !this._destroyed) {
          console.error("ChunkedWebAudioPlayer chunk load error:", err);
          this.error = err instanceof Error ? err : new Error(String(err));
          this.emit("error");
        }
        return null;
      } finally {
        const cur = this.inFlightChunks.get(chunkIndex);
        if (cur && cur.controller === controller) {
          this.inFlightChunks.delete(chunkIndex);
        }
      }
    })();

    this.inFlightChunks.set(chunkIndex, { promise, controller });
    const buf = await promise;
    return buf ? { buffer: buf, chunkStart } : null;
  }

  private async getFullClipBuffer(): Promise<AudioBuffer | null> {
    if (this.fullClipBuffer) return this.fullClipBuffer;
    if (this.fullClipPromise) return this.fullClipPromise;
    if (!this._currentSrc || this._destroyed) return null;

    const gen = this.srcGeneration;
    const controller = new AbortController();
    this.fullClipAbort = controller;

    this.fullClipPromise = (async (): Promise<AudioBuffer | null> => {
      try {
        const resp = await fetch(this._currentSrc, {
          signal: controller.signal,
        });
        if (!resp.ok) {
          throw new Error(
            `Failed to fetch audio ${this._currentSrc}: ${resp.status}`
          );
        }
        const arrayBuffer = await resp.arrayBuffer();
        if (this._destroyed || gen !== this.srcGeneration) return null;
        const decoded = await decodeWavToAudioBuffer(this.audioCtx, arrayBuffer);
        if (this._destroyed || gen !== this.srcGeneration) return null;
        this.fullClipBuffer = decoded;
        return decoded;
      } catch (err) {
        if (
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === "AbortError")
        ) {
          return null;
        }
        if (gen === this.srcGeneration && !this._destroyed) {
          console.error("ChunkedWebAudioPlayer full load error:", err);
          this.error = err instanceof Error ? err : new Error(String(err));
          this.emit("error");
        }
        return null;
      } finally {
        if (this.fullClipAbort === controller) {
          this.fullClipAbort = null;
        }
      }
    })();

    return this.fullClipPromise;
  }
}
