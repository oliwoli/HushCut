#!/usr/bin/env python3
"""
Deterministic synthetic test media generator using FFmpeg.

Generates small, self-contained .mov and .wav fixtures across all standard
frame rates (23.976, 24, 25, 29.97, 50, 59.94, 60 fps) and audio layouts
(1ch mono, 2ch stereo, 4x separate mono streams) with known silence windows.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Dict, List, Optional, Tuple


def find_ffmpeg() -> str:
    found = shutil.which("ffmpeg")
    if found:
        return found
    fallback = "/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg"
    if os.path.exists(fallback):
        return fallback
    raise FileNotFoundError("ffmpeg binary not found in PATH or /opt/homebrew/opt/ffmpeg-full/bin/ffmpeg")


def find_ffprobe() -> str:
    found = shutil.which("ffprobe")
    if found:
        return found
    fallback = "/opt/homebrew/opt/ffmpeg-full/bin/ffprobe"
    if os.path.exists(fallback):
        return fallback
    raise FileNotFoundError("ffprobe binary not found in PATH or /opt/homebrew/opt/ffmpeg-full/bin/ffprobe")


def _run_ffmpeg(args: List[str]) -> None:
    ffmpeg = find_ffmpeg()
    cmd = [ffmpeg, "-y", "-hide_banner", "-loglevel", "error", *args]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        raise RuntimeError(f"ffmpeg failed ({res.returncode}): {res.stderr}\nCommand: {' '.join(cmd)}")


def _aeval_mono(freq: int, period: float = 2.0, on_dur: float = 1.0, phase_offset: float = 0.0, dur: float = 10.0) -> str:
    expr = f"0.25*sin(2*PI*{freq}*t)*lt(mod(t+{phase_offset},{period}),{on_dur})"
    return f"aevalsrc='{expr}':s=48000:c=mono:d={dur}"


def _aeval_stereo(freq: int, period: float = 2.0, on_dur: float = 1.0, dur: float = 10.0) -> str:
    mono = f"0.25*sin(2*PI*{freq}*t)*lt(mod(t,{period}),{on_dur})"
    return f"aevalsrc='{mono}|{mono}':s=48000:c=stereo:d={dur}"


def _make_video_clip(
    out_path: str,
    fps_expr: str,
    duration: float,
    audio_layout: str,
) -> str:
    """Generate a synthetic .mov clip with H.264 video and PCM 48kHz audio."""
    args: List[str] = [
        "-f", "lavfi", "-i", f"testsrc=size=320x180:rate={fps_expr}:duration={duration}",
    ]

    if audio_layout == "1ch":
        args += ["-f", "lavfi", "-i", _aeval_mono(440, dur=duration)]
        args += ["-map", "0:v", "-map", "1:a"]
    elif audio_layout == "2ch":
        args += ["-f", "lavfi", "-i", _aeval_stereo(440, dur=duration)]
        args += ["-map", "0:v", "-map", "1:a"]
    elif audio_layout == "4mono":
        freqs_and_phases = [(330, 0.0), (440, 0.5), (550, 1.0), (660, 1.5)]
        for freq, phase in freqs_and_phases:
            args += ["-f", "lavfi", "-i", _aeval_mono(freq, period=2.0, on_dur=1.0, phase_offset=phase, dur=duration)]
        args += ["-map", "0:v", "-map", "1:a", "-map", "2:a", "-map", "3:a", "-map", "4:a"]
    else:
        raise ValueError(f"Unsupported audio_layout: {audio_layout}")

    args += [
        "-c:v", "libx264",
        "-preset", "ultrafast",
        "-pix_fmt", "yuv420p",
        "-g", "10",
        "-c:a", "pcm_s16le",
        "-ar", "48000",
        out_path,
    ]
    _run_ffmpeg(args)
    return out_path


def _make_wav_clip(out_path: str, duration: float = 15.0, freq: int = 523) -> str:
    args = [
        "-f", "lavfi", "-i", _aeval_mono(freq, period=3.0, on_dur=1.5, dur=duration),
        "-c:a", "pcm_s16le",
        "-ar", "48000",
        out_path,
    ]
    _run_ffmpeg(args)
    return out_path


def generate_test_media(output_dir: str) -> Dict[str, str]:
    """
    Generate all synthetic test media fixtures inside `output_dir`.
    Returns a dict mapping fixture key -> absolute file path.
    """
    os.makedirs(output_dir, exist_ok=True)

    specs = {
        "clip_23976_2ch": ("24000/1001", 10.0, "2ch", "clip_23976_2ch.mov"),
        "clip_24_1ch": ("24", 10.0, "1ch", "clip_24_1ch.mov"),
        "clip_25_2ch": ("25", 10.0, "2ch", "clip_25_2ch.mov"),
        "clip_2997_2ch": ("30000/1001", 10.0, "2ch", "clip_2997_2ch.mov"),
        "clip_50_4mono": ("50", 10.0, "4mono", "clip_50_4mono.mov"),
        "clip_5994_2ch": ("60000/1001", 10.0, "2ch", "clip_5994_2ch.mov"),
        "clip_60_2ch": ("60", 10.0, "2ch", "clip_60_2ch.mov"),
    }

    paths: Dict[str, str] = {}
    futures = {}
    with ThreadPoolExecutor(max_workers=4) as pool:
        for key, (fps_expr, dur, layout, fname) in specs.items():
            out_path = os.path.abspath(os.path.join(output_dir, fname))
            paths[key] = out_path
            futures[key] = pool.submit(_make_video_clip, out_path, fps_expr, dur, layout)

        wav_path = os.path.abspath(os.path.join(output_dir, "ext_audio_48k.wav"))
        paths["ext_audio_48k"] = wav_path
        futures["ext_audio_48k"] = pool.submit(_make_wav_clip, wav_path, 15.0, 523)

        for key, fut in futures.items():
            fut.result()

    return paths


def probe_media(path: str) -> Dict[str, Any]:
    """Run ffprobe on a media file and return parsed format + stream metadata."""
    ffprobe = find_ffprobe()
    cmd = [
        ffprobe,
        "-v", "error",
        "-show_format",
        "-show_streams",
        "-of", "json",
        path,
    ]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        raise RuntimeError(f"ffprobe failed for {path}: {res.stderr}")
    return json.loads(res.stdout)


if __name__ == "__main__":
    import tempfile
    with tempfile.TemporaryDirectory() as tmp:
        generated = generate_test_media(tmp)
        for k, p in generated.items():
            info = probe_media(p)
            streams = [(s.get("codec_type"), s.get("r_frame_rate"), s.get("channels")) for s in info.get("streams", [])]
            print(f"{k:16s} -> {os.path.basename(p)} ({os.path.getsize(p)} bytes) streams={streams}")
