#!/usr/bin/env python3

from __future__ import annotations
from collections import Counter, defaultdict
import json
import http.client
from http.client import HTTPConnection
from http.server import HTTPServer, BaseHTTPRequestHandler

import math
import signal
import socket
import threading
from time import time, sleep
import traceback
from typing import Any, Dict, List, Literal, Optional, Set, Tuple, TypedDict, Sequence

import logging
import re
import os
import sys
import subprocess
import argparse
from concurrent.futures import ThreadPoolExecutor
import atexit
import urllib.parse
import uuid
import copy
from subprocess import CompletedProcess


# GLOBALS
SCRIPT_DIR = os.path.dirname(os.path.abspath(sys.argv[0]))
TEMP_DIR: str = os.path.join(os.path.dirname(os.path.abspath(sys.argv[0])), "tmp")

if sys.platform.startswith("win"):
    TEMP_DIR = os.path.join(str(os.environ.get("LOCALAPPDATA")), "HushCut", "tmp")

elif sys.platform.startswith("darwin"):
    TEMP_DIR = os.path.join(
        os.path.expanduser("~/Library/Caches"), "HushCut", "tmp"
    )
else:
    cache_home = os.environ.get("XDG_CACHE_HOME") or os.path.expanduser("~/.cache")
    TEMP_DIR = os.path.join(cache_home, "HushCut", "tmp")

TEMP_DIR = os.path.abspath(TEMP_DIR)
if not os.path.exists(TEMP_DIR):
    os.makedirs(TEMP_DIR)
PROJECT = None
TIMELINE = None
MEDIA_POOL = None

# This will be the token Go sends, which Python expects for Go-to-Python commands (future)
AUTH_TOKEN: str = ""
ENABLE_COMMAND_AUTH = False  # Master switch for auth on Python's command server
GO_SERVER_PORT = 0
PYTHON_LISTEN_PORT = 0
SERVER_INSTANCE_HOLDER = []
SHUTDOWN_EVENT = threading.Event()

STANDALONE_MODE = False
RESOLVE = None
FFMPEG = "ffmpeg"
MAKE_NEW_TIMELINE = True
MAX_RETRIES = 100
created_timelines = {}


def uuid_from_path(path: str) -> uuid.UUID:
    return uuid.uuid5(uuid.NAMESPACE_URL, path)


def uuid4() -> uuid.UUID:
    return uuid.uuid4()


def sec_to_frames(seconds: float, fps: float) -> float:
    """Converts time in seconds to frame number using ceiling."""
    if fps <= 0:
        raise ValueError("FPS must be positive")
    return seconds * fps


def make_project_data_serializable(
    original_project_data: Any,
) -> Dict[str, Any]:
    """
    Creates a deep, serializable copy of ProjectData, replacing or removing
    non-serializable DaVinci Resolve objects.
    """
    serializable_data = copy.deepcopy(original_project_data)  # Start with a deep copy

    # Process Timeline field
    if "timeline" in serializable_data:
        for track_type_key in ["video_track_items", "audio_track_items"]:
            if track_type_key in serializable_data["timeline"]:
                for i, item in enumerate(serializable_data["timeline"][track_type_key]):
                    if "bmd_item" in item:
                        # Replace with something identifiable or just remove
                        # For OTIO, often the source_file_path and frame info are more important
                        item["bmd_item_placeholder"] = (
                            f"ResolveTimelineItem_Track{item.get('track_index', 'N/A')}_Index{i}"
                        )
                        del item["bmd_item"]  # Or item["bmd_item"] = None

    # Process Files field
    if "files" in serializable_data:
        for file_path_key, file_data_dict in serializable_data["files"].items():
            # Process FileSource within FileData
            if (
                "fileSource" in file_data_dict
                and "bmd_media_pool_item" in file_data_dict["fileSource"]
            ):
                # Replace with placeholder or path, or just remove
                file_data_dict["fileSource"]["bmd_media_pool_item_placeholder"] = (
                    f"ResolveMediaPoolItem_SourcePath_{file_data_dict['fileSource'].get('file_path', 'N/A')}"
                )
                del file_data_dict["fileSource"]["bmd_media_pool_item"]  # Or = None

            # Process TimelineItems within FileData
            if "timelineItems" in file_data_dict:
                for i, item in enumerate(file_data_dict["timelineItems"]):
                    if "bmd_item" in item:
                        item["bmd_item_placeholder"] = (
                            f"ResolveTimelineItem_InFileData_File_{file_path_key}_Index{i}"
                        )
                        del item["bmd_item"]  # Or item["bmd_item"] = None

    return serializable_data


def is_valid_audio(filepath: str) -> bool:
    """Check if a file exists and has a valid audio stream."""
    if not os.path.exists(filepath):
        return False
    try:
        result: CompletedProcess[str] = subprocess.run(
            [
                "ffprobe",
                "-v",
                "error",
                "-show_entries",
                "format=duration",
                "-of",
                "default=noprint_wrappers=1:nokey=1",
                filepath,
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        duration = float(result.stdout.strip())
        return duration > 0.1
    except Exception as e:
        print(f"Error checking audio file {filepath}: {e}")
        return False


def export_to_json(data: Any, output_path: str) -> None:
    def fallback_serializer(obj):
        return "<BMDObject>"

    # make output dir if it doesn't exist
    os.makedirs(os.path.dirname(output_path), exist_ok=True)

    with open(output_path, "w", encoding="utf-8") as json_file:
        json.dump(data, json_file, indent=4, default=fallback_serializer)


def send_message(message_type, payload=None):
    """Sends a structured message to stdout."""
    message = {"type": message_type, "payload": payload}
    print(json.dumps(message))
    sys.stdout.flush()  # Important to ensure the message is sent immediately


class ClipData(TypedDict):
    source_start_frame: float
    source_end_frame: float  # Inclusive end point/time
    start_frame: float
    end_frame: float


class SilenceInterval(TypedDict):
    start: float  # Inclusive source frame/time
    end: float  # Exclusive source frame/time


class FileProperties(TypedDict):
    FPS: float


class EditInstruction(TypedDict):
    source_start_frame: float  # Precise source start point/time (inclusive)
    source_end_frame: float  # Precise source end point/time (inclusive)
    start_frame: float  # Calculated timeline start frame (inclusive)
    end_frame: float  # Calculated timeline end frame (inclusive)
    enabled: bool


class NestedAudioTimelineItem(TypedDict):
    source_file_path: str
    processed_file_name: Optional[str]
    start_frame: float
    end_frame: float
    source_start_frame: float
    source_end_frame: float
    duration: float
    edit_instructions: list[EditInstruction]
    source_channel: SourceChannel
    nested_items: Optional[list["NestedAudioTimelineItem"]]


class SourceChannel(TypedDict):
    stream_idx: int
    channel_idx: int


class TimelineItem(TypedDict):
    bmd_item: Any
    bmd_mpi: Any
    name: str
    id: str
    track_type: Literal["video", "audio", "subtitle"]
    track_index: int
    source_file_path: str
    processed_file_name: Optional[str]
    start_frame: float
    end_frame: float
    source_fps: float
    source_start_frame: float
    source_end_frame: float
    duration: float
    edit_instructions: list[EditInstruction]
    source_channel: Optional[SourceChannel]
    link_group_id: Optional[int]
    type: Optional[Literal["Compound", "Timeline"]]
    nested_clips: Optional[list[NestedAudioTimelineItem]]


def make_empty_timeline_item() -> TimelineItem:
    return {
        "bmd_item": None,
        "bmd_mpi": None,
        "name": "",
        "id": "",
        "track_type": "video",  # or some default
        "track_index": 0,
        "source_file_path": "",
        "processed_file_name": None,
        "start_frame": 0.0,
        "end_frame": 0.0,
        "source_fps": 30.0,
        "source_start_frame": 0.0,
        "source_end_frame": 0.0,
        "duration": 0.0,
        "edit_instructions": [],
        "source_channel": None,
        "link_group_id": None,
        "type": None,
        "nested_clips": [],
    }


class TimelineProperties(TypedDict):
    name: str
    FPS: float
    item_usages: List[TimelineItem]


class EditFrames(TypedDict):
    start_frame: float
    end_frame: float
    source_start_frame: float
    source_end_frame: float
    duration: float


class FileSource(TypedDict):
    bmd_media_pool_item: Any
    file_path: str
    uuid: str


class FileData(TypedDict):
    properties: FileProperties
    processed_audio_path: Optional[str]
    silenceDetections: Optional[List[SilenceInterval]]
    timelineItems: list[TimelineItem]
    fileSource: FileSource


class Timeline(TypedDict):
    name: str
    fps: float
    project_fps: float  # New field for project's default framerate
    start_timecode: str
    curr_timecode: str
    video_track_items: List[TimelineItem]
    audio_track_items: List[TimelineItem]


class ProjectData(TypedDict):
    project_name: str
    timeline: Timeline
    files: Dict[str, FileData]


class Track(TypedDict):
    name: str
    type: Literal["video", "audio"]
    index: int
    items: List[Any]


class ItemsByTracks(TypedDict):
    videotrack: List[Track]
    audiotrack: List[Track]


class AudioFromVideo(TypedDict):
    video_bmd_media_pool_item: Any
    video_file_path: str
    audio_file_path: str
    audio_file_uuid: str
    audio_file_name: str
    silence_intervals: List[SilenceInterval]


PROJECT_DATA: Optional[ProjectData] = None

TASKS: dict[str, int] = {
    "prepare": 5,
    "append": 45,
    "verify": 10,
    "link": 40,
}


def _create_nested_audio_item_from_otio(
    otio_clip: Dict[str, Any],
    clip_start_in_container: float,
    timeline_fps: float,
    max_duration: Optional[float] = None,
) -> Optional[NestedAudioTimelineItem]:
    """
    (REVISED) Parses an OTIO clip, correctly converting RationalTime values
    into the timeline's frame rate domain.
    """
    media_refs = otio_clip.get("media_references", {})
    if not media_refs:
        return None

    active_media_key = otio_clip.get("active_media_reference_key", "DEFAULT_MEDIA")
    media_ref = media_refs.get(active_media_key)

    if not media_ref or not str(media_ref.get("OTIO_SCHEMA", "")).lower().startswith(
        "externalreference"
    ):
        return None

    source_path_uri = media_ref.get("target_url", "")
    if not source_path_uri:
        return None

    if source_path_uri.startswith("file://"):
        source_file_path = os.path.normpath(source_path_uri[7:])
    else:
        source_file_path = os.path.normpath(source_path_uri)

    source_uuid = uuid_from_path(source_file_path).hex

    source_range = otio_clip.get("source_range")
    available_range = media_ref.get("available_range")
    if not source_range or not available_range:
        return None

    # --- RATIONAL TIME CONVERSION ---
    clip_start_rt = source_range.get("start_time", {})
    clip_duration_rt = source_range.get("duration", {})
    media_start_rt = available_range.get("start_time", {})

    # Get values, using timeline_fps as a fallback for the rate
    clip_start_val = clip_start_rt.get("value", 0.0)
    clip_start_rate = clip_start_rt.get("rate", timeline_fps)
    duration_val = clip_duration_rt.get("value", 0.0)
    duration_rate = clip_duration_rt.get("rate", timeline_fps)
    media_start_val = media_start_rt.get("value", 0.0)
    media_start_rate = media_start_rt.get("rate", timeline_fps)

    # Convert all rational time components to seconds
    clip_start_sec = clip_start_val / clip_start_rate
    media_start_sec = media_start_val / media_start_rate
    duration_sec = duration_val / duration_rate

    # Normalize the start time in seconds, then convert to timeline frames
    normalized_start_sec = clip_start_sec - media_start_sec
    normalized_source_start_frame = normalized_start_sec * timeline_fps

    # Convert duration to timeline frames
    duration_frames = duration_sec * timeline_fps

    source_channel: SourceChannel = {"stream_idx": 1, "channel_idx": 0}
    processed_file_name = f"{source_uuid}.wav"

    resolve_meta = otio_clip.get("metadata", {}).get("Resolve_OTIO", {})
    mapping_str = resolve_meta.get("AudioMapping")

    if mapping_str:
        try:
            mapping = json.loads(mapping_str)
            track_mappings = mapping.get("track_mapping", {})
            if track_mappings:
                first_key = next(iter(track_mappings))
                clip_track_map = track_mappings.get(first_key, {})
                clip_type = clip_track_map.get("type")
                channel_indices = clip_track_map.get("channel_idx", [])

                if clip_type and channel_indices:
                    resolve_channel_raw = channel_indices[0]
                    if isinstance(resolve_channel_raw, int):
                        resolve_channel = resolve_channel_raw
                    else:
                        resolve_channel = 1  # fallback
                    ffmpeg_ch = resolve_channel - 1
                    stream_idx = 0  # only one stream exists

                    source_channel = {
                        "stream_idx": stream_idx,
                        "channel_idx": ffmpeg_ch,
                    }
                    processed_file_name = f"{source_uuid}_ch{ffmpeg_ch}.wav"
        except Exception as e:
            logging.warning(
                f"Could not parse audio mapping for '{otio_clip.get('name')}'. "
                f"Defaulting to mono mixdown. Error: {e}"
            )

    nested_item: NestedAudioTimelineItem = {
        "source_file_path": source_file_path,
        "processed_file_name": processed_file_name,
        "source_channel": source_channel,
        "start_frame": clip_start_in_container,
        "end_frame": clip_start_in_container + duration_frames,
        "source_start_frame": normalized_source_start_frame,
        "source_end_frame": normalized_source_start_frame + duration_frames,
        "duration": duration_frames,
        "edit_instructions": [],
        "nested_items": None,
    }
    return nested_item


def _recursive_otio_parser(
    otio_composable: Dict[str, Any],
    timeline_fps: float,
    active_angle_name: Optional[str] = None,
    container_duration: Optional[float] = None,
) -> List[NestedAudioTimelineItem]:
    """
    Recursively traverses an OTIO composable, respecting both Multicam
    active angles and container duration constraints.
    """
    found_clips: List[NestedAudioTimelineItem] = []

    for track in otio_composable.get("children", []):
        if track.get("kind", "").lower() != "audio":
            continue

        # FIX 2: For Multicam clips, only process the single active audio track.
        if active_angle_name and track.get("name") != active_angle_name:
            continue

        playhead = 0.0
        for item_in_track in track.get("children", []):
            # if container_duration is not None and playhead >= container_duration:
            #     break

            schema = str(item_in_track.get("OTIO_SCHEMA", "")).lower()
            item_duration = (
                (item_in_track.get("source_range") or {})
                .get("duration", {})
                .get("value", 0.0)
            )

            effective_duration = item_duration
            if container_duration is not None:
                remaining_time = container_duration - playhead
                if item_duration > remaining_time:
                    effective_duration = max(0, remaining_time)

            if "gap" in schema:
                playhead += item_duration
                continue

            # if effective_duration <= 0:
            #     playhead += item_duration
            #     continue

            if "clip" in schema:
                item = _create_nested_audio_item_from_otio(
                    item_in_track,
                    playhead,
                    timeline_fps,
                    max_duration=effective_duration,
                )
                if item:
                    found_clips.append(item)

            elif "stack" in schema:
                # Pass both constraints down in the recursion.
                nested_clips = _recursive_otio_parser(
                    item_in_track,
                    timeline_fps,
                    active_angle_name=active_angle_name,
                    container_duration=container_duration,
                )
                for nested_clip in nested_clips:
                    nested_clip["start_frame"] += playhead
                    nested_clip["end_frame"] += playhead
                    found_clips.append(nested_clip)

            playhead += item_duration

    return found_clips


def populate_nested_clips(input_otio_path: str) -> None:
    """
    Reads an OTIO file and populates nested clip data. This version combines
    all fixes: single-pass processing, specific item matching, and multicam angle detection.
    """
    global PROJECT_DATA

    project_data = PROJECT_DATA
    if not project_data or "timeline" not in project_data:
        logging.error("Cannot populate nested clips: PROJECT_DATA is not configured.")
        return

    try:
        with open(input_otio_path, "r", encoding="utf-8") as f:
            otio_data = json.load(f)
    except (IOError, json.JSONDecodeError) as e:
        logging.error(f"Failed to read or parse OTIO file at {input_otio_path}: {e}")
        return

    pd_timeline = project_data["timeline"]
    all_pd_items = pd_timeline.get("video_track_items", []) + pd_timeline.get(
        "audio_track_items", []
    )
    timeline_start_frame = float(
        otio_data.get("global_start_time", {}).get("value", 0.0)
    )
    FRAME_MATCH_TOLERANCE = 0.5
    audio_track_counter = 0

    for track in otio_data.get("tracks", {}).get("children", []):
        if track.get("kind", "").lower() != "audio":
            continue

        audio_track_counter += 1
        current_track_index = audio_track_counter

        playhead_frames = 0
        for item in track.get("children", []):
            duration_val = (
                (item.get("source_range") or {}).get("duration", {}).get("value", 0.0)
            )
            item_schema = str(item.get("OTIO_SCHEMA", "")).lower()

            if "gap" in item_schema:
                playhead_frames += duration_val
                continue

            if "stack" in item_schema:
                container_duration = duration_val

                # FIX 2 (RESTORED): Check for multicam clips and get active angle.
                resolve_meta = item.get("metadata", {}).get("Resolve_OTIO", {})
                sequence_type = resolve_meta.get("Sequence Type")
                active_angle_name = None
                if sequence_type == "Multicam Clip":
                    item_name = item.get("name", "")
                    match = re.search(r"Angle \d+", item_name)
                    if match:
                        active_angle_name = match.group(0)
                        logging.info(
                            f"Detected Multicam clip. Active audio angle: '{active_angle_name}'"
                        )
                    else:
                        logging.warning(
                            f"Could not parse active angle from Multicam name: '{item_name}'."
                        )

                nested_clips_for_this_instance = _recursive_otio_parser(
                    item,
                    pd_timeline["fps"],
                    active_angle_name=active_angle_name,
                    container_duration=container_duration,
                )

                if nested_clips_for_this_instance:
                    record_frame_float = playhead_frames + timeline_start_frame
                    otio_item_name = item.get("name")

                    # FIX 3: Use high-specificity matching to prevent data collision.
                    corresponding_pd_items = [
                        pd_item
                        for pd_item in all_pd_items
                        if (
                            pd_item.get("type")
                            and pd_item.get("track_index") == current_track_index
                            and abs(pd_item.get("start_frame", -1) - record_frame_float)
                            < FRAME_MATCH_TOLERANCE
                            and pd_item.get("name") == otio_item_name
                        )
                    ]

                    if not corresponding_pd_items:
                        logging.warning(
                            f"Could not find corresponding project item for OTIO stack '{otio_item_name}' on track {current_track_index}"
                        )

                    for pd_item in corresponding_pd_items:
                        pd_item["nested_clips"] = nested_clips_for_this_instance

            playhead_frames += duration_val


def _round_half_up(val: float) -> int:
    if val >= 0:
        return int(math.floor(val + 0.5))
    return -int(math.floor(-val + 0.5))


def _source_frames_for_tl_dur(tl_dur: int, source_fps: float, timeline_fps: float) -> int:
    if tl_dur <= 0:
        return 0
    if timeline_fps <= 1e-9 or source_fps <= 1e-9:
        return max(1, tl_dur)
    return max(1, int(math.ceil(tl_dur * (source_fps / timeline_fps) - 1e-9)))


def _deliverable_tl_dur(src_dur: int, source_fps: float, timeline_fps: float) -> int:
    if src_dur <= 0:
        return 0
    if timeline_fps <= 1e-9 or source_fps <= 1e-9:
        return max(1, src_dur)
    return max(1, int(math.floor(src_dur * (timeline_fps / source_fps) + 1e-9)))


def _make_native_uncut_instruction(item: TimelineItem, timeline_fps: float) -> EditInstruction:
    src_fps = item.get("source_fps") or timeline_fps
    if src_fps < 1e-9:
        src_fps = timeline_fps
    tl_start = _round_half_up(item.get("start_frame", 0.0))
    tl_end = _round_half_up(item.get("end_frame", 0.0))
    tl_dur = max(0, tl_end - tl_start)
    src_to_tl = src_fps / timeline_fps if timeline_fps > 1e-9 else 1.0
    src_start = _round_half_up(item.get("source_start_frame", 0.0) * src_to_tl)
    raw_src_end = _round_half_up(item.get("source_end_frame", 0.0) * src_to_tl)
    min_src = _source_frames_for_tl_dur(tl_dur, src_fps, timeline_fps)
    src_end = raw_src_end
    if src_end - src_start < min_src or _deliverable_tl_dur(src_end - src_start, src_fps, timeline_fps) > tl_dur:
        src_end = src_start + min_src
    return {
        "source_start_frame": float(src_start),
        "source_end_frame": float(src_end),
        "start_frame": float(tl_start),
        "end_frame": float(tl_end),
        "enabled": True,
    }


def find_exact_otio_matches(
    pd_items: list,
    record_frame: float,
    duration_val: float,
    track_index: int,
    consumed_indices: Set[int],
) -> list:
    """
    Deterministically matches an OTIO clip/stack to unconsumed ProjectData items
    on `track_index` using exact integer timeline start frame.
    """
    target_start = _round_half_up(record_frame)
    exact_matches: List[Tuple[int, Any]] = []
    best_idx: Optional[int] = None
    best_dur_diff = float("inf")

    for idx, item in enumerate(pd_items):
        if idx in consumed_indices:
            continue
        if item.get("track_index") != track_index:
            continue
        if _round_half_up(item.get("start_frame", -1)) == target_start:
            dur_diff = abs(item.get("duration", -1) - duration_val)
            if dur_diff < 0.5:
                exact_matches.append((idx, item))
            elif dur_diff < best_dur_diff:
                best_dur_diff = dur_diff
                best_idx = idx

    if exact_matches:
        for idx, _ in exact_matches:
            consumed_indices.add(idx)
        return [it for _, it in exact_matches]
    if best_idx is not None:
        consumed_indices.add(best_idx)
        return [pd_items[best_idx]]
    return []


def process_track_items(
    items: list,
    pd_timeline: Timeline,
    pd_timeline_key: str,
    timeline_start_rate: float,
    timeline_start_frame: float = 0.0,
    max_id: int = 0,
    track_index: int = 0,
) -> int:
    """
    First pass: Iterates through an OTIO track's children to deterministically match
    corresponding items in project data and assign `link_group_id`.
    """
    timeline_fps = pd_timeline.get("fps") or timeline_start_rate or 30.0
    start_scale = (timeline_fps / timeline_start_rate) if (timeline_start_rate and timeline_start_rate > 0) else 1.0
    tl_start_in_tl_fps = timeline_start_frame * start_scale
    playhead_frames = 0.0
    consumed_indices: Set[int] = set()

    for item in items:
        if not item:
            continue
        item_schema = str(item.get("OTIO_SCHEMA", "")).lower()
        dur_rt = (item.get("source_range") or {}).get("duration", {})
        duration_val = dur_rt.get("value", 0.0)
        dur_rate = dur_rt.get("rate")
        if dur_rate and dur_rate > 0 and timeline_fps > 0:
            duration_val = duration_val * (timeline_fps / dur_rate)

        if "gap" in item_schema:
            playhead_frames += duration_val
            continue

        if "clip" in item_schema or "stack" in item_schema:
            record_frame_float = playhead_frames + tl_start_in_tl_fps

            corresponding_items = find_exact_otio_matches(
                pd_timeline.get(pd_timeline_key, []),
                record_frame_float,
                duration_val,
                track_index,
                consumed_indices,
            )

            if not corresponding_items:
                logging.warning(
                    f"Could not find a corresponding project item for OTIO item at frame {record_frame_float} on track {track_index}"
                )
                playhead_frames += duration_val
                continue

            link_group_id = (
                item.get("metadata", {}).get("Resolve_OTIO", {}).get("Link Group ID")
            )
            audio_mapping = (
                item.get("metadata", {}).get("Resolve_OTIO", {}).get("AudioMapping")
            )
            print(
                f"Processing item '{item.get('name')}' on track {track_index} with link group ID: {link_group_id}"
            )

            if link_group_id is not None:
                for corresponding_item in corresponding_items:
                    corresponding_item["link_group_id"] = link_group_id
                max_id = max(max_id, link_group_id)

            if audio_mapping:
                for corresponding_item in corresponding_items:
                    if not corresponding_item.get("source_audio_mapping"):
                        corresponding_item["source_audio_mapping"] = audio_mapping

            playhead_frames += duration_val

    return max_id


def unify_edit_instructions(
    items: Sequence[TimelineItem], project_fps: float
) -> List[Tuple[float, float, bool]]:
    """
    Takes a list of linked items and unifies their edit instructions. It flattens
    all intervals into a common `project_fps` domain, preserving their
    enabled/disabled state, and merges them so any region covered by at least one
    'enabled' clip is marked as enabled.

    Args:
        items: A sequence of timeline items to unify.
        project_fps: The canonical frame rate of the project to use for unification.

    Returns:
        A list of unified edit segments as tuples of
        (project_start_frame, project_end_frame, is_enabled). The frame numbers
        are in the absolute project_fps domain.
    """
    has_any_edits = any(item.get("edit_instructions") for item in items)
    if not has_any_edits:
        # If no items have edits, the entire group is one enabled segment.
        # We find the earliest start and latest end across all clips in the project domain.
        min_start_proj = float("inf")
        max_end_proj = float("-inf")
        for item in items:
            source_fps = item.get("source_fps", project_fps)
            if source_fps < 1e-9:
                source_fps = project_fps
            conversion_ratio = project_fps / source_fps
            min_start_proj = min(
                min_start_proj, item.get("source_start_frame", 0.0) * conversion_ratio
            )
            max_end_proj = max(
                max_end_proj, item.get("source_end_frame", 0.0) * conversion_ratio
            )
        return (
            [(min_start_proj, max_end_proj, True)]
            if min_start_proj < max_end_proj
            else []
        )

    events = []
    for item in items:
        if not item.get("edit_instructions"):
            continue

        source_fps = item.get("source_fps")
        if not source_fps or source_fps < 1e-9:
            logging.warning(
                f"Item '{item.get('id')}' has invalid source_fps. Assuming project_fps ({project_fps})."
            )
            source_fps = project_fps

        # Convert this item's source frames into the common project frame domain.
        conversion_ratio = project_fps / source_fps

        for edit in item["edit_instructions"]:
            if (
                edit.get("source_start_frame") is not None
                and edit.get("source_end_frame") is not None
            ):
                # Convert absolute source frames to the absolute project frame domain
                proj_start = edit["source_start_frame"] * conversion_ratio
                proj_end = edit["source_end_frame"] * conversion_ratio
                is_enabled = edit.get("enabled", True)
                # Create start/end "event points" with enabled status
                events.append((proj_start, 1, is_enabled))  # Type 1 for start
                events.append((proj_end, -1, is_enabled))  # Type -1 for end

    if not events:
        return []

    events.sort(key=lambda x: (x[0], -x[1]))

    merged_segments = []
    active_enabled_count = 0
    active_disabled_count = 0
    last_frame = events[0][0]

    for frame, type_val, is_enabled in events:
        segment_duration = frame - last_frame
        if segment_duration > 1e-9:
            is_segment_enabled = active_enabled_count > 0
            is_segment_active = active_enabled_count > 0 or active_disabled_count > 0
            if is_segment_active:
                merged_segments.append((last_frame, frame, is_segment_enabled))

        if type_val == 1:
            if is_enabled:
                active_enabled_count += 1
            else:
                active_disabled_count += 1
        else:
            if is_enabled:
                active_enabled_count -= 1
            else:
                active_disabled_count -= 1
        last_frame = frame

    if not merged_segments:
        return []

    # Coalesce adjacent segments with the same 'enabled' status
    final_edits = []
    current_start, current_end, current_enabled = merged_segments[0]
    for next_start, next_end, next_enabled in merged_segments[1:]:
        if abs(next_start - current_end) < 1e-9 and next_enabled == current_enabled:
            current_end = next_end
        else:
            final_edits.append((current_start, current_end, current_enabled))
            current_start, current_end, current_enabled = (
                next_start,
                next_end,
                next_enabled,
            )
    final_edits.append((current_start, current_end, current_enabled))

    min_duration_in_frames = 1.0  # Minimum duration in project_fps domain
    return [(s, e, en) for s, e, en in final_edits if (e - s) >= min_duration_in_frames]


def _unify_timeline_domain_intervals(
    items: Sequence[TimelineItem], timeline_fps: float
) -> List[Tuple[float, float, bool]]:
    """
    Sweep-line union of edit instructions in the original timeline frame domain,
    so staggered or differing-FPS linked items align by timeline position rather
    than raw source frame numbers.
    """
    events = []
    for item in items:
        edits = item.get("edit_instructions")
        if not edits:
            continue
        src_fps = item.get("source_fps") or timeline_fps
        if src_fps < 1e-9:
            src_fps = timeline_fps
        orig_tl_start = item.get("start_frame", 0.0)
        orig_src_native = item.get("source_start_frame", 0.0) * (src_fps / timeline_fps)
        src_to_tl = timeline_fps / src_fps

        for edit in edits:
            if edit.get("source_start_frame") is not None and edit.get("source_end_frame") is not None:
                tl_s = orig_tl_start + (edit["source_start_frame"] - orig_src_native) * src_to_tl
                tl_e = orig_tl_start + (edit["source_end_frame"] - orig_src_native) * src_to_tl
                is_enabled = edit.get("enabled", True)
                events.append((tl_s, 1, is_enabled))
                events.append((tl_e, -1, is_enabled))

    if not events:
        return []

    events.sort(key=lambda x: (x[0], -x[1]))

    merged_segments = []
    active_enabled_count = 0
    active_disabled_count = 0
    last_frame = events[0][0]

    for frame, type_val, is_enabled in events:
        if frame - last_frame > 1e-9:
            is_segment_enabled = active_enabled_count > 0
            is_segment_active = active_enabled_count > 0 or active_disabled_count > 0
            if is_segment_active:
                merged_segments.append((last_frame, frame, is_segment_enabled))

        if type_val == 1:
            if is_enabled:
                active_enabled_count += 1
            else:
                active_disabled_count += 1
        else:
            if is_enabled:
                active_enabled_count -= 1
            else:
                active_disabled_count -= 1
        last_frame = frame

    if not merged_segments:
        return []

    final_edits = []
    current_start, current_end, current_enabled = merged_segments[0]
    for next_start, next_end, next_enabled in merged_segments[1:]:
        if abs(next_start - current_end) < 1e-9 and next_enabled == current_enabled:
            current_end = next_end
        else:
            final_edits.append((current_start, current_end, current_enabled))
            current_start, current_end, current_enabled = next_start, next_end, next_enabled
    final_edits.append((current_start, current_end, current_enabled))

    return [(s, e, en) for s, e, en in final_edits if (e - s) >= 1.0 - 1e-6]


def clip_is_uncut(item: TimelineItem, timeline_fps: Optional[float] = None) -> bool:
    edits = item.get("edit_instructions")
    if not edits:
        return True
    if len(edits) != 1:
        return False
    edit_instruction = edits[0]
    if edit_instruction.get("enabled", True) is False:
        return False

    tl_fps = timeline_fps
    if not tl_fps or tl_fps < 1e-9:
        tl_fps = (PROJECT_DATA or {}).get("timeline", {}).get("fps") or item.get("source_fps") or 30.0
    src_fps = item.get("source_fps") or tl_fps
    if src_fps < 1e-9:
        src_fps = tl_fps

    tl_start = _round_half_up(item.get("start_frame", 0.0))
    tl_end = _round_half_up(item.get("end_frame", 0.0))
    tl_dur = max(0, tl_end - tl_start)
    src_to_tl = src_fps / tl_fps
    expected_src_start = _round_half_up(item.get("source_start_frame", 0.0) * src_to_tl)
    expected_src_end = _round_half_up(item.get("source_end_frame", 0.0) * src_to_tl)
    min_src = _source_frames_for_tl_dur(tl_dur, src_fps, tl_fps)
    expected_src_end_max = max(expected_src_end, expected_src_start + min_src)

    e_tl_start = _round_half_up(edit_instruction.get("start_frame", 0.0))
    e_tl_end = _round_half_up(edit_instruction.get("end_frame", 0.0))
    e_src_start = edit_instruction.get("source_start_frame", 0.0)
    e_src_end = edit_instruction.get("source_end_frame", 0.0)

    if e_tl_start == tl_start and e_tl_end == tl_end and abs(e_src_start - expected_src_start) <= 1.0:
        if abs(e_src_end - expected_src_end) <= 1.0 or abs(e_src_end - expected_src_end_max) <= 1.0:
            return True

    return False


def are_edits_equivalent(item1: TimelineItem, item2: TimelineItem) -> bool:
    edits1 = item1.get("edit_instructions") or []
    edits2 = item2.get("edit_instructions") or []
    if len(edits1) != len(edits2):
        return False
    for e1, e2 in zip(edits1, edits2):
        if (
            _round_half_up(e1.get("start_frame", 0)) != _round_half_up(e2.get("start_frame", 0))
            or _round_half_up(e1.get("end_frame", 0)) != _round_half_up(e2.get("end_frame", 0))
            or e1.get("enabled", True) != e2.get("enabled", True)
        ):
            return False
    return True


def unify_linked_items_in_project_data(input_otio_path: str) -> None:
    """
    Reads an OTIO file to find linked clips, unifies their edit instructions
    with exact integer timeline/source boundaries, and preserves uncut linked
    groups so linked video and audio never drift or lose links.
    """
    global PROJECT_DATA
    project_data = PROJECT_DATA
    if not project_data or "timeline" not in project_data:
        logging.error("Could not initialize or find project data.")
        raise ValueError("PROJECT_DATA is not properly configured.")

    pd_timeline = project_data["timeline"]
    timeline_fps = pd_timeline.get("fps")
    project_fps = pd_timeline.get("project_fps")

    if not timeline_fps or not project_fps or project_fps < 1e-9:
        logging.warning("Timeline or Project FPS not found or invalid. Cannot unify.")
        return

    logging.info(f"Using Timeline FPS: {timeline_fps}, Project FPS: {project_fps}")

    try:
        with open(input_otio_path, "r", encoding="utf-8") as f:
            otio_data = json.load(f)
    except (IOError, json.JSONDecodeError) as e:
        logging.error(f"Failed to read or parse OTIO file at {input_otio_path}: {e}")
        return

    max_link_group_id = 0
    track_type_counters = {"video": 0, "audio": 0, "subtitle": 0}
    timeline_rate = otio_data.get("global_start_time", {}).get("rate", 24)
    start_time_value = otio_data.get("global_start_time", {}).get("value", 0.0)
    timeline_start_frame = float(start_time_value)
    for track in otio_data.get("tracks", {}).get("children", []):
        kind = str(track.get("kind", "")).lower()
        if kind not in track_type_counters:
            continue
        track_type_counters[kind] += 1
        current_track_index = track_type_counters[kind]
        pd_key = f"{kind}_track_items"
        max_link_group_id = max(
            max_link_group_id,
            process_track_items(
                items=track.get("children", []),
                pd_timeline=pd_timeline,
                pd_timeline_key=pd_key,
                timeline_start_rate=timeline_rate,
                timeline_start_frame=timeline_start_frame,
                max_id=max_link_group_id,
                track_index=current_track_index,
            ),
        )

    all_pd_items = pd_timeline.get("video_track_items", []) + pd_timeline.get(
        "audio_track_items", []
    )

    items_by_link_group: Dict[int, List[TimelineItem]] = {}
    for item in all_pd_items:
        link_group_id = item.get("link_group_id")
        if link_group_id is not None:
            items_by_link_group.setdefault(link_group_id, []).append(item)

    # Note: Unlinked items (link_group_id is None) are left untouched here.

    for link_id, group_items in items_by_link_group.items():
        if len(group_items) <= 1:
            continue

        edited_items = [
            item for item in group_items
            if item.get("edit_instructions") and not clip_is_uncut(item, timeline_fps)
        ]

        # Uncut linked group: ensure EVERY linked member (e.g., video paired with uncut audio)
        # has its exact native uncut EditInstruction so video is never dropped.
        if not edited_items:
            has_any_inst = any(item.get("edit_instructions") for item in group_items)
            if has_any_inst:
                for item in group_items:
                    if not item.get("edit_instructions") or clip_is_uncut(item, timeline_fps):
                        item["edit_instructions"] = [_make_native_uncut_instruction(item, timeline_fps)]
                logging.info(f"Group {link_id}: Normalized uncut linked group across {len(group_items)} items.")
            else:
                logging.info(f"Group {link_id} has no edits to unify. Skipping.")
            continue

        is_keep_silence = any(
            not inst.get("enabled", True)
            for it in edited_items
            for inst in it.get("edit_instructions", [])
        )

        # Case 1: Simple Inheritance (only 1 item has cuts, or all cut items have equivalent edits).
        if len(edited_items) <= 1 or all(are_edits_equivalent(edited_items[0], it) for it in edited_items[1:]):
            template_item = edited_items[0]
            template_instructions = template_item["edit_instructions"]
            template_fps = template_item.get("source_fps") or project_fps
            if template_fps < 1e-9:
                template_fps = project_fps
            template_orig_src_native = template_item.get("source_start_frame", 0.0) * (template_fps / timeline_fps)

            # Normalize template_item's own instructions so exact integer source bounds
            # never overshoot timeline duration and stay identical to linked peers.
            normalized_template = []
            for inst in template_instructions:
                tl_start = _round_half_up(inst["start_frame"])
                tl_end = _round_half_up(inst["end_frame"])
                tl_dur = tl_end - tl_start
                if tl_dur <= 0:
                    continue
                src_start = _round_half_up(inst["source_start_frame"])
                src_end = _round_half_up(inst["source_end_frame"])
                min_src = _source_frames_for_tl_dur(tl_dur, template_fps, timeline_fps)
                if src_end - src_start < min_src or _deliverable_tl_dur(src_end - src_start, template_fps, timeline_fps) > tl_dur:
                    src_end = src_start + min_src
                normalized_template.append(
                    {
                        "source_start_frame": float(src_start),
                        "source_end_frame": float(src_end),
                        "start_frame": float(tl_start),
                        "end_frame": float(tl_end),
                        "enabled": inst.get("enabled", True),
                    }
                )
            if is_keep_silence:
                for i in range(len(normalized_template) - 1):
                    normalized_template[i]["end_frame"] = normalized_template[i + 1]["start_frame"]
                    tl_dur = int(normalized_template[i]["end_frame"] - normalized_template[i]["start_frame"])
                    min_src = _source_frames_for_tl_dur(tl_dur, template_fps, timeline_fps)
                    cur_s = int(normalized_template[i]["source_start_frame"])
                    next_s = int(normalized_template[i + 1]["source_start_frame"])
                    if next_s - cur_s < min_src or _deliverable_tl_dur(next_s - cur_s, template_fps, timeline_fps) > tl_dur:
                        normalized_template[i]["source_end_frame"] = float(cur_s + min_src)
                    else:
                        normalized_template[i]["source_end_frame"] = float(next_s)
            template_item["edit_instructions"] = normalized_template
            template_instructions = normalized_template

            logging.info(
                f"Group {link_id}: Applying template edits from item '{template_item['id']}'."
            )

            for target_item in group_items:
                if target_item["id"] == template_item["id"]:
                    continue

                new_instructions = []
                target_fps = target_item.get("source_fps") or project_fps
                if target_fps < 1e-9:
                    target_fps = project_fps
                target_orig_src_native = target_item.get("source_start_frame", 0.0) * (target_fps / timeline_fps)
                stagger_sec = (template_item.get("start_frame", 0.0) - target_item.get("start_frame", 0.0)) / timeline_fps

                for inst in template_instructions:
                    tl_start = _round_half_up(inst["start_frame"])
                    tl_end = _round_half_up(inst["end_frame"])
                    tl_dur = tl_end - tl_start
                    if tl_dur <= 0:
                        continue

                    rel_start_sec = (inst["source_start_frame"] - template_orig_src_native) / template_fps
                    new_src_start = _round_half_up(target_orig_src_native + (rel_start_sec + stagger_sec) * target_fps)
                    min_src = _source_frames_for_tl_dur(tl_dur, target_fps, timeline_fps)
                    new_src_end = new_src_start + min_src

                    new_instructions.append(
                        {
                            "source_start_frame": float(new_src_start),
                            "source_end_frame": float(new_src_end),
                            "start_frame": float(tl_start),
                            "end_frame": float(tl_end),
                            "enabled": inst.get("enabled", True),
                        }
                    )

                if is_keep_silence:
                    for i in range(len(new_instructions) - 1):
                        new_instructions[i]["end_frame"] = new_instructions[i + 1]["start_frame"]
                        tl_dur = int(new_instructions[i]["end_frame"] - new_instructions[i]["start_frame"])
                        min_src = _source_frames_for_tl_dur(tl_dur, target_fps, timeline_fps)
                        cur_s = int(new_instructions[i]["source_start_frame"])
                        next_s = int(new_instructions[i + 1]["source_start_frame"])
                        if next_s - cur_s < min_src or _deliverable_tl_dur(next_s - cur_s, target_fps, timeline_fps) > tl_dur:
                            new_instructions[i]["source_end_frame"] = float(cur_s + min_src)
                        else:
                            new_instructions[i]["source_end_frame"] = float(next_s)

                target_item["edit_instructions"] = new_instructions
                logging.info(
                    f"Copied {len(new_instructions)} edits to item '{target_item['id']}'."
                )

        # Case 2: Complex Merge (multiple items have conflicting edits).
        else:
            logging.warning(
                f"Group {link_id}: Found {len(edited_items)} items with conflicting edits. "
                "Performing complex merge."
            )
            unified_tl_intervals = _unify_timeline_domain_intervals(edited_items, timeline_fps)

            group_timeline_anchor = min(
                (item.get("start_frame", float("inf")) for item in group_items),
                default=0.0,
            )

            final_timeline_segments = []
            timeline_playhead = _round_half_up(group_timeline_anchor)

            for orig_tl_s, orig_tl_e, is_enabled in unified_tl_intervals:
                if not is_keep_silence and not is_enabled:
                    continue

                seg_dur = _round_half_up(orig_tl_e - orig_tl_s)
                if seg_dur < 1:
                    continue

                tl_start = timeline_playhead
                tl_end = timeline_playhead + seg_dur

                final_timeline_segments.append(
                    {
                        "orig_tl_start": orig_tl_s,
                        "orig_tl_end": orig_tl_e,
                        "tl_start": float(tl_start),
                        "tl_end": float(tl_end),
                        "enabled": is_enabled,
                    }
                )
                timeline_playhead = tl_end

            for item in group_items:
                new_edit_instructions = []
                source_fps = item.get("source_fps") or project_fps
                if source_fps < 1e-9:
                    source_fps = project_fps
                orig_src_native = item.get("source_start_frame", 0.0) * (source_fps / timeline_fps)
                item_orig_tl_start = item.get("start_frame", 0.0)

                for segment in final_timeline_segments:
                    tl_dur = int(segment["tl_end"] - segment["tl_start"])
                    rel_sec = (segment["orig_tl_start"] - item_orig_tl_start) / timeline_fps
                    source_start = _round_half_up(orig_src_native + rel_sec * source_fps)
                    min_src = _source_frames_for_tl_dur(tl_dur, source_fps, timeline_fps)
                    source_end = source_start + min_src

                    new_edit_instructions.append(
                        {
                            "source_start_frame": float(source_start),
                            "source_end_frame": float(source_end),
                            "start_frame": segment["tl_start"],
                            "end_frame": segment["tl_end"],
                            "enabled": segment["enabled"],
                        }
                    )

                if is_keep_silence:
                    for i in range(len(new_edit_instructions) - 1):
                        new_edit_instructions[i]["end_frame"] = new_edit_instructions[i + 1]["start_frame"]
                        tl_dur = int(new_edit_instructions[i]["end_frame"] - new_edit_instructions[i]["start_frame"])
                        min_src = _source_frames_for_tl_dur(tl_dur, source_fps, timeline_fps)
                        cur_s = int(new_edit_instructions[i]["source_start_frame"])
                        next_s = int(new_edit_instructions[i + 1]["source_start_frame"])
                        if next_s - cur_s < min_src or _deliverable_tl_dur(next_s - cur_s, source_fps, timeline_fps) > tl_dur:
                            new_edit_instructions[i]["source_end_frame"] = float(cur_s + min_src)
                        else:
                            new_edit_instructions[i]["source_end_frame"] = float(next_s)

                item["edit_instructions"] = new_edit_instructions
                logging.info(
                    f"Updated item '{item['id']}' in group {link_id} with {len(new_edit_instructions)} merged edits."
                )


class ProgressTracker:
    def __init__(self):
        """
        Initializes the tracker and a background thread pool for sending updates.
        """
        self.task_id = ""
        self._tasks = {}
        self._total_weight = 0.0
        self._task_progress = {}
        self._last_report: float = time()

        # 1. Create a thread pool that will handle our HTTP requests.
        #    max_workers can be tuned, but 2-3 is fine for this kind of task.
        self._executor = ThreadPoolExecutor(
            max_workers=3, thread_name_prefix="ProgressUpdater"
        )

        # 2. Register a function to be called when the program exits to ensure
        #    threads are cleaned up gracefully.
        atexit.register(self.shutdown)

    def shutdown(self):
        """Shuts down the thread pool executor."""
        print("\nShutting down progress updater threads...")
        # wait=True ensures we wait for pending updates to be sent before exiting.
        # Set to False if you want the program to exit immediately.
        self._executor.shutdown(wait=True)
        print("Shutdown complete.")

    def start_new_run(self, weighted_tasks: dict[str, int], task_id: str):
        # This method's logic remains the same.
        print(f"Initializing tracker for Task ID: {task_id}")
        self.task_id = task_id
        original_total = sum(weighted_tasks.values())
        if original_total == 0:
            self._tasks, self._total_weight = {}, 0.0
        else:
            scaling_factor = 100 / original_total
            self._tasks = {
                name: weight * scaling_factor for name, weight in weighted_tasks.items()
            }
            self._total_weight = 100.0
        self._task_progress = {task: 0.0 for task in self._tasks}
        # self._report_progress("Initialized")

    def _report_progress(self, message: str, important: bool = False):
        """
        Submits the send_progress_update function to the thread pool
        to be executed in the background.
        """
        # 3. Instead of calling the function directly, submit it to the executor.
        #    The main thread will not wait for this to complete.
        if self.get_percentage() == 100.0:
            important = True  # Always report completion immediately

        if (time() - self._last_report > 0.125) or important:
            self._executor.submit(
                send_progress_update, self.task_id, self.get_percentage(), message
            )
            self._last_report = time()

    def update_task_progress(
        self, task_name: str, percentage: float, message: str = ""
    ):
        if not self.task_id:
            print("Warning: Tracker not initialized. Call start_new_run() first.")
            return
        if task_name not in self._tasks:
            print(f"Warning: Task '{task_name}' not found.")
            return
        percentage = max(0, min(100, percentage))
        important = percentage == 100.0
        if message and not important:
            important = True

        self._task_progress[task_name] = self._tasks[task_name] * (percentage / 100.0)
        update_message = message if message is not None else task_name
        print(
            f"Updating '{task_name}' to {percentage:.1f}%. Overall: {self.get_percentage():.2f}%"
        )
        self._report_progress(update_message, important=important)

    def complete_task(self, task_name: str):
        self.update_task_progress(task_name, 100.0)

    def get_percentage(self) -> float:
        if self._total_weight == 0:
            return 0.0
        return (sum(self._task_progress.values()) / self._total_weight) * 100

    def __str__(self):
        return (
            f"Task ID '{self.task_id}' | Overall Progress: {self.get_percentage():.2f}%"
        )


TRACKER = ProgressTracker()


def send_message_to_go(message_type: str, payload: Any, task_id: Optional[str] = None):
    global GO_SERVER_PORT
    global AUTH_TOKEN

    if GO_SERVER_PORT == 0:
        print("Python Error: Go server port not configured. Cannot send message to Go.")
        return False

    # Use http.client for sending messages to Go
    conn = None
    try:
        conn = HTTPConnection("localhost", GO_SERVER_PORT, timeout=5)
        auth_bearer = f"Bearer {AUTH_TOKEN}"
        headers = {"Content-Type": "application/json", "Authorization": auth_bearer}

        # Helper to serialize objects that might not be directly JSON serializable
        def fallback_serializer(obj):
            if hasattr(obj, "__dict__"):
                return obj.__dict__
            return str(obj)  # Fallback to string representation

        # Construct the message as expected by the Go backend
        go_message = {"Type": message_type, "Payload": payload}
        json_payload = json.dumps(go_message, default=fallback_serializer)

        path = f"/msg?task_id={task_id}" if task_id else "/msg"
        conn.request("POST", path, body=json_payload, headers=headers)
        response = conn.getresponse()

        if response.status >= 200 and response.status < 300:
            print(
                f"Python (to Go): Message type '{message_type}' sent. Task id: {task_id}. Go responded: {response.status}"
            )
            return True
        else:
            print(
                f"Python (to Go): Error sending message type '{message_type}'. Go responded with status {response.status}: {response.read().decode()}"
            )
            return False
    except Exception as e:
        print(f"Python (to Go): HTTP error sending message type '{message_type}': {e}")
        return False
    finally:
        if conn:
            conn.close()


def resolve_import_error_msg(e: Exception, task_id: str = "") -> None:
    print(f"Failed to import GetResolve: {e}")
    print("Check and ensure DaVinci Resolve installation is correct.")

    send_message_to_go(
        "showAlert",
        {
            "title": "DaVinci Resolve Error",
            "message": "Failed to import DaVinci Resolve Python API.",
            "severity": "error",
        },
        task_id=task_id,
    )
    return None


def get_resolve(task_id: str = "") -> None:
    global RESOLVE
    resolve_modules_path: str = ""
    davinci_folder_path_from_settings: Optional[str] = None

    # Try to load settings.json
    settings_file_path = os.path.join(
        os.getcwd(), "settings.json"
    )  # In production, settings.json is next to the binary
    settings_file_path = os.path.abspath(settings_file_path)

    if os.path.exists(settings_file_path):
        try:
            with open(settings_file_path, "r") as f:
                settings = json.load(f)
                davinci_folder_path_from_settings = settings.get("davinciFolderPath")
                if davinci_folder_path_from_settings:
                    print(
                        f"Found davinciFolderPath in settings.json: {davinci_folder_path_from_settings}"
                    )
        except json.JSONDecodeError:
            print(f"Error decoding settings.json at {settings_file_path}. Skipping.")
        except Exception as e:
            print(
                f"Error reading settings.json at {settings_file_path}: {e}. Skipping."
            )

    if davinci_folder_path_from_settings:
        # Normalize path and handle potential 'bin' directory for Linux
        normalized_path = os.path.normpath(davinci_folder_path_from_settings)
        if (
            sys.platform.startswith("linux")
            and os.path.basename(normalized_path) == "bin"
        ):
            # If it's /opt/resolve/bin, we want /opt/resolve
            normalized_path = os.path.dirname(normalized_path)
            print(
                f"Adjusted davinciFolderPath for Linux 'bin' directory: {normalized_path}"
            )

        # Construct the full path to the scripting modules
        if sys.platform.startswith("darwin"):
            resolve_modules_path = os.path.join(
                normalized_path,
                "Library/Application Support/Blackmagic Design/DaVinci Resolve/Developer/Scripting/Modules/",
            )
        elif sys.platform.startswith("win") or sys.platform.startswith("cygwin"):
            # On Windows, the path from settings might be the Resolve install dir (e.g., C:\Program Files\Blackmagic Design\DaVinci Resolve)
            # We need to append the rest of the path
            resolve_modules_path = os.path.join(
                normalized_path, "Support", "Developer", "Scripting", "Modules"
            )
        elif sys.platform.startswith("linux"):
            resolve_modules_path = os.path.join(
                normalized_path, "Developer", "Scripting", "Modules"
            )

        print(f"Using davinciFolderPath from settings: {resolve_modules_path}")
    else:
        # Fallback to existing platform-specific paths if no path from settings or error
        if sys.platform.startswith("darwin"):
            resolve_modules_path = "/Library/Application Support/Blackmagic Design/DaVinci Resolve/Developer/Scripting/Modules/"
        elif sys.platform.startswith("win") or sys.platform.startswith("cygwin"):
            resolve_modules_path = os.path.join(
                str(os.getenv("PROGRAMDATA"))
                if os.getenv("PROGRAMDATA") is not None
                else "",
                "Blackmagic Design",
                "DaVinci Resolve",
                "Support",
                "Developer",
                "Scripting",
                "Modules",
            )
        elif sys.platform.startswith("linux"):
            resolve_modules_path = "/opt/resolve/Developer/Scripting/Modules/"

    if resolve_modules_path and resolve_modules_path not in sys.path:
        sys.path.insert(0, resolve_modules_path)
        print(f"Added to sys.path: {resolve_modules_path}")
    else:
        print(f"Already in sys.path: {resolve_modules_path}")

    try:
        # Attempt to import after modifying sys.path
        import DaVinciResolveScript as bmd  # type: ignore
    except ImportError as e:
        # resolve_import_error_msg(e, task_id)
        return None
    except Exception as e:
        # resolve_import_error_msg(e, task_id)
        return None
    print("Imported DaVinciResolveScript successfully")

    resolve_obj = bmd.scriptapp("Resolve")
    if not resolve_obj:
        try:
            resolve_obj = resolve  # type: ignore  # noqa: F821
        except Exception as e:
            print(f"could not get resolve_obj by calling resolve var directly. {e}")
            return None

    RESOLVE = resolve_obj


def export_timeline_to_otio(timeline: Any, file_path: str) -> None:
    """
    Export the current timeline to an XML file.

    Args:
        timeline (Any): The timeline object to export.
        file_path (str): The path where the XML file will be saved.
    """
    global RESOLVE

    if not RESOLVE:
        return

    if not timeline:
        print("No timeline to export.")
        return

    success = timeline.Export(file_path, RESOLVE.EXPORT_OTIO)
    if success:
        print(f"Timeline exported successfully to {file_path}")
    else:
        print("Failed to export timeline.")


ResolvePage = Literal["edit", "color", "fairlight", "fusion", "deliver"]


def switch_to_page(page: ResolvePage) -> None:
    global RESOLVE
    if not RESOLVE:
        return

    current_page = RESOLVE.GetCurrentPage()
    if current_page != page:
        RESOLVE.OpenPage(page)
        print(f"Switched to {page} page.")
    else:
        print(f"Already on {page} page.")


def resolve_media_file_path(media_pool_item: Any) -> str:
    """Resolve the media file path, falling back to Proxy Media Path if the original is offline."""
    if not media_pool_item:
        return ""

    file_path: str = media_pool_item.GetClipProperty("File Path") or ""
    if file_path and os.path.isfile(file_path):
        return file_path

    proxy_path: str = media_pool_item.GetClipProperty("Proxy Media Path") or ""
    if proxy_path and os.path.isfile(proxy_path):
        print(f"Original media offline ({file_path}), falling back to proxy media: {proxy_path}")
        return proxy_path

    return file_path


def get_items_by_tracktype(
    track_type: Literal["video", "audio"],
    timeline: Any,
    timeline_fps: Optional[float] = None,
) -> list[TimelineItem]:
    if timeline_fps is None and timeline:
        try:
            fps_setting = timeline.GetSetting("timelineFrameRate")
            if fps_setting:
                timeline_fps = float(fps_setting)
        except Exception:
            pass
    if not timeline_fps or timeline_fps <= 0:
        timeline_fps = 30.0

    items: list[TimelineItem] = []
    track_count = timeline.GetTrackCount(track_type)
    for i in range(1, track_count + 1):
        track_items = timeline.GetItemListInTrack(track_type, i) or []
        for item_bmd in track_items:
            start_frame = item_bmd.GetStart(True)
            item_name = item_bmd.GetName()
            media_pool_item = item_bmd.GetMediaPoolItem()
            left_offset = item_bmd.GetLeftOffset(True)
            duration = item_bmd.GetDuration(True)
            source_start_float = left_offset or 0
            source_end_float = (left_offset + duration) if left_offset else duration

            source_file_path: str = resolve_media_file_path(media_pool_item)

            source_fps: float = float(timeline_fps)
            if media_pool_item:
                try:
                    clip_fps = media_pool_item.GetClipProperty("FPS")
                    if clip_fps:
                        parsed_fps = float(clip_fps)
                        if parsed_fps > 0:
                            source_fps = parsed_fps
                except (ValueError, TypeError):
                    pass

            timeline_item: TimelineItem = {
                "bmd_item": item_bmd,
                "bmd_mpi": media_pool_item,
                "duration": duration,
                "name": item_name,
                "edit_instructions": [],
                "start_frame": start_frame,
                "end_frame": item_bmd.GetEnd(True),
                "id": get_item_id(item_bmd, item_name, start_frame, track_type, i),
                "track_type": track_type,
                "track_index": i,
                "source_fps": source_fps,
                "source_file_path": source_file_path,
                "processed_file_name": None,  # Initialized as None
                "source_start_frame": source_start_float,
                "source_end_frame": source_end_float,
                "source_channel": {"stream_idx": 1, "channel_idx": 0},
                "link_group_id": None,  # Default value
                "type": None,  # Default value, changed from "Clip"
                "nested_clips": [],  # Default value
            }
            if media_pool_item and not source_file_path:
                # This branch means it's likely a compound clip, generator, or title.
                # Capture its type, and initialize nested_clips for later OTIO population.
                clip_type = media_pool_item.GetClipProperty("Type")
                # print(f"Detected clip type: {clip_type} for item: {item_name}")
                timeline_item["type"] = clip_type
                timeline_item["nested_clips"] = []  # Initialize as empty list

            items.append(timeline_item)

    return items


def _verify_timeline_state(
    timeline: Any, expected_clips: List[Dict], attempt_num: int
) -> bool:
    """
    Verifies that every expected clip landed on the timeline at its exact
    integer timeline frame on the expected mediaType and trackIndex (0-frame tolerance).
    """
    print("Verifying timeline state...")
    TRACKER.update_task_progress("verify", 1.0, message="Verifying")

    expected_cuts = Counter()
    for clip in expected_clips:
        key = (clip["mediaType"], clip["trackIndex"], _round_half_up(clip["recordFrame"]))
        expected_cuts[key] += 1

    actual_video_items = get_items_by_tracktype("video", timeline)
    actual_audio_items = get_items_by_tracktype("audio", timeline)
    actual_counts = Counter()
    for item in actual_video_items + actual_audio_items:
        media_type = 1 if item["track_type"] == "video" else 2
        actual_counts[(media_type, item["track_index"], _round_half_up(item["start_frame"]))] += 1

    missing = []
    for key, count in expected_cuts.items():
        found = actual_counts.get(key, 0)
        if found < count:
            missing.append((key, count - found))

    if not missing:
        print("  - Verification successful. All expected clips matched exact integer frames.")
        return True

    print("  - Verification FAILED. The following clips are missing:")
    for (media_type, track_index, frame), count in missing:
        track_type = "video" if media_type == 1 else "audio"
        print(
            f"    - Missing {count} clip(s) on {track_type} track {track_index} at frame {frame}"
        )
    return False


def generate_uuid_from_nested_clips(
    top_level_item: TimelineItem, nested_clips: list[NestedAudioTimelineItem]
) -> str:
    """
    Generates a deterministic, content-based UUID for a compound or multicam clip.

    The UUID is derived from the top-level item's properties and a sorted,
    canonical representation of all its nested audio clips. Any change to the
    nested content (e.g., trimming a clip, changing a multicam angle) will
    result in a new UUID.

    Args:
        top_level_item: The timeline item for the compound/multicam clip.
        nested_clips: The list of resolved nested audio clips.

    Returns:
        A unique and stable UUID string based on the clip's content.
    """
    # 1. Start with the top-level clip's unique properties.
    # The BMD Unique ID ensures we're starting from the correct source media pool item.
    bmd_item = top_level_item.get("bmd_mpi")
    seed_string = (
        f"bmd_id:{bmd_item.GetUniqueId()};" if bmd_item else "bmd_id:<unknown>;"
    )

    # 2. Add properties from all nested clips.
    # We must sort the clips to ensure the order is always the same,
    # otherwise the same content could produce different UUIDs.
    # We sort by the clip's start time within the container.
    sorted_nested_clips = sorted(nested_clips, key=lambda x: x["start_frame"])

    nested_strings = []
    for clip in sorted_nested_clips:
        # Create a unique signature for each nested clip
        clip_signature = (
            f"path:{clip['source_file_path']},"
            f"start:{clip['start_frame']},"
            f"end:{clip['end_frame']},"
            f"s_start:{clip['source_start_frame']},"
            f"s_end:{clip['source_end_frame']}"
        )
        nested_strings.append(clip_signature)

    # Combine all nested signatures into the main seed string
    seed_string += "nested_clips[" + "||".join(nested_strings) + "]"

    # 3. Generate a UUIDv5 hash from the canonical seed string.
    # UUIDv5 is perfect for this as it's designed to create a deterministic
    # UUID from a name within a namespace.
    content_uuid = uuid.uuid5(uuid.NAMESPACE_DNS, seed_string)

    return str(content_uuid)


def mixdown_compound_clips(
    audio_timeline_items: list[TimelineItem],
    curr_processed_file_names: list[str],
):
    """
    Finds unique compound/multicam content on the timeline, and for each,
    either renders a mixdown (standalone mode) or prepares the data for Go.
    """
    global TEMP_DIR

    # --- Pass 1: Map all compound/multicam clips by their content UUID ---
    content_map = {}
    for item in audio_timeline_items:
        if not item.get("type") or not item.get("nested_clips"):
            continue

        nested_clips_list = item["nested_clips"]
        if nested_clips_list is None:
            continue

        content_uuid = generate_uuid_from_nested_clips(item, nested_clips_list)
        if content_uuid not in content_map:
            content_map[content_uuid] = []
        content_map[content_uuid].append(item)

    # --- Pass 2: Process each unique content group ---
    for content_uuid, items_in_group in content_map.items():
        representative_item = items_in_group[0]
        output_filename = f"{content_uuid}.wav"
        output_wav_path = os.path.join(TEMP_DIR, output_filename)

        needs_render = f"{content_uuid}.wav" not in curr_processed_file_names

        if needs_render:
            print(
                f"Go Mode: Skipping local render for new content ID {content_uuid}. Go will handle it."
            )
        else:
            print(
                f"Content for '{representative_item['name']}' is unchanged. Skipping render."
            )

        # This block runs for all items in Go mode, or only for successful renders in Standalone mode.
        for tl_item in items_in_group:
            tl_item["processed_file_name"] = output_filename
            tl_item["source_file_path"] = output_wav_path


def _build_stream_map(audio_mapping: dict):
    """
    Build a list of streams with channel counts, based on Resolve's audio mapping.
    Returns: [{"id": "embedded", "channels": N}, {"id": "linked_1", "channels": M}, ...]
    """
    streams = []
    if "embedded_audio_channels" in audio_mapping:
        streams.append(
            {"id": "embedded", "channels": audio_mapping["embedded_audio_channels"]}
        )

    for lid, info in audio_mapping.get("linked_audio", {}).items():
        streams.append({"id": f"linked_{lid}", "channels": info["channels"]})

    return streams


def resolve_to_ffmpeg_channel(channel_idx: int, streams: list[dict]):
    """
    Convert Resolve's 1-based flat channel index to (stream_number, ffmpeg_channel_idx).
    stream_number is just the position in streams[] (0-based), to be aligned with ffmpeg’s #0:x
    """
    remaining = channel_idx
    for i, stream in enumerate(
        streams, start=1
    ):  # ffmpeg stream indices typically start at 1
        if remaining <= stream["channels"]:
            return (i, remaining - 1)  # ffmpeg channel idx is 0-based
        remaining -= stream["channels"]

    raise ValueError(f"Channel {channel_idx} not found in streams")


def get_project_data(project, timeline) -> Tuple[bool, str | None]:
    global PROJECT, MEDIA_POOL, TEMP_DIR, PROJECT_DATA

    # --- 1. Initial Data Gathering ---
    timeline_name = timeline.GetName()
    timeline_fps_raw = timeline.GetSetting("timelineFrameRate")
    timeline_fps = float(timeline_fps_raw) if timeline_fps_raw else 30.0
    project_default_fps_raw = project.GetSetting("timelineFrameRate")
    project_default_fps = float(project_default_fps_raw) if project_default_fps_raw else timeline_fps
    video_track_items: list[TimelineItem] = get_items_by_tracktype("video", timeline, timeline_fps)
    audio_track_items: list[TimelineItem] = get_items_by_tracktype("audio", timeline, timeline_fps)

    tl_dict: Timeline = {
        "name": timeline_name,
        "fps": timeline_fps,
        "project_fps": project_default_fps,  # Add project_fps here
        "start_timecode": timeline.GetStartTimecode(),
        "curr_timecode": timeline.GetCurrentTimecode(),
        "video_track_items": video_track_items,
        "audio_track_items": audio_track_items,
    }
    PROJECT_DATA = {
        "project_name": project.GetName(),
        "timeline": tl_dict,
        "files": {},
    }

    if any(item.get("type") for item in audio_track_items):
        print("Complex clips found. Analyzing timeline structure with OTIO...")
        input_otio_path = os.path.join(TEMP_DIR, "temp-timeline.otio")
        export_timeline_to_otio(timeline, file_path=input_otio_path)
        populate_nested_clips(input_otio_path)

    # --- 2. Analyze Mappings & Define Streams (Runs for BOTH modes) ---
    print("Analyzing timeline items and audio channel mappings...")
    for item in audio_track_items:
        if not item.get("source_file_path"):
            continue

        source_path = item["source_file_path"]
        source_uuid = uuid_from_path(source_path).hex

        item["source_channel"] = {
            "stream_idx": 1,
            "channel_idx": 0,
        }  # Default to 0 (mono mixdown)
        item["processed_file_name"] = f"{source_uuid}.wav"

        try:
            mapping_str = item["bmd_item"].GetSourceAudioChannelMapping()
            if mapping_str:
                item["source_audio_mapping"] = mapping_str
                mapping = json.loads(mapping_str)
                track_mappings = mapping.get("track_mapping", {})
                if not track_mappings:
                    raise ValueError("No track mapping found in JSON.")
                # streams = _build_stream_map(mapping)

                first_key = next(iter(track_mappings))
                clip_track_map = track_mappings[first_key]

                clip_type = clip_track_map.get("type")
                channel_indices = clip_track_map.get("channel_idx", [])
                resolve_channel = channel_indices[0]
                ffmpeg_ch = resolve_channel - 1  # 1-based → 0-based
                stream_idx = 0  # only one stream exists

                if clip_type and channel_indices:
                    item["source_channel"] = {
                        "stream_idx": stream_idx,
                        "channel_idx": ffmpeg_ch,
                    }
                    item["processed_file_name"] = f"{source_uuid}_ch{ffmpeg_ch}.wav"
        except Exception as e:
            print(
                f"Warning: Could not get audio mapping for '{item['name']}'. Defaulting to mono mixdown. Error: {e}"
            )

    # --- 3. Populate the 'files' map for data consistency ---
    for item in audio_track_items:
        source_path = item.get("source_file_path")
        if not source_path:
            continue

        # If the file is not yet in our map, add it.
        if source_path not in PROJECT_DATA["files"]:
            PROJECT_DATA["files"][source_path] = {
                "properties": {"FPS": timeline_fps},
                "processed_audio_path": None,  # Added to satisfy TypedDict
                "timelineItems": [],
                "fileSource": {
                    "file_path": source_path,
                    "uuid": uuid_from_path(source_path).hex,
                    "bmd_media_pool_item": item["bmd_mpi"],
                },
                "silenceDetections": None,
            }

    # --- 4. Handle Compound Clips ---
    if any(item.get("type") for item in audio_track_items):
        print("Complex clips found...")
        mixdown_compound_clips(audio_track_items, [])

    return True, None


def apply_edits_from_go(
    target_project: ProjectData, source_project: ProjectData
) -> ProjectData:
    """
    Applies edit instructions and synchronized link_group_id from Go to the
    target project data, matching items by their unique ID.
    """
    print("Applying edit instructions and link groups from Go...")
    source_audio_items = source_project.get("timeline", {}).get("audio_track_items", [])
    source_video_items = source_project.get("timeline", {}).get("video_track_items", [])
    source_items_by_id = {
        item["id"]: item for item in (source_audio_items + source_video_items) if "id" in item
    }

    if not source_items_by_id:
        print(
            "Warning: No items with IDs found in data from Go. No edits applied."
        )
        return source_project

    target_audio_items = target_project.get("timeline", {}).get("audio_track_items", [])
    target_video_items = target_project.get("timeline", {}).get("video_track_items", [])

    items_updated_count = 0
    for target_item in (target_audio_items + target_video_items):
        item_id = target_item.get("id")
        if item_id and item_id in source_items_by_id:
            source_item = source_items_by_id[item_id]
            if "edit_instructions" in source_item:
                target_item["edit_instructions"] = source_item["edit_instructions"]
            # Synchronize link_group_id directly from Go (Go is authoritative from OTIO)
            target_item["link_group_id"] = source_item.get("link_group_id")
            items_updated_count += 1

    print(f"Finished applying edits. Updated {items_updated_count} timeline items.")
    return target_project


def send_result_with_alert(
    alert_title: str,
    alert_message: str,
    task_id: str,
    alert_severity: str = "error",
):
    response_payload = {
        "status": "error",
        "message": alert_message,
        "shouldShowAlert": True,
        "alertTitle": alert_title,
        "alertMessage": alert_message,
        "alertSeverity": alert_severity,
    }

    send_message_to_go(
        "taskResult",
        response_payload,
        task_id=task_id,
    )


def send_progress_update(
    task_id: str,
    progress: float,
    message: str = "error",
):
    response_payload = {"message": message, "progress": progress}

    send_message_to_go(
        "taskUpdate",
        response_payload,
        task_id=task_id,
    )


def set_timecode(timecode: str, task_id: str = "") -> bool:
    global RESOLVE
    global PROJECT
    global TIMELINE
    if not timecode:
        return False

    if not RESOLVE:
        return False
    if not TIMELINE:
        return False

    if not TIMELINE.SetCurrentTimecode(timecode):
        return False

    return True


def main(sync: bool = False, task_id: str = "") -> Optional[bool]:
    global RESOLVE
    global TEMP_DIR
    global PROJECT
    global TIMELINE
    global MEDIA_POOL
    global TRACKER
    global TASKS
    global PROJECT_DATA

    script_start_time: float = time()
    print("running main function...")

    if not sync:
        TRACKER.start_new_run(TASKS, task_id)
        TRACKER.update_task_progress("prepare", 0.1, message="Preparing")

    if not RESOLVE:
        task_id = task_id or ""
        get_resolve(task_id)
    if not RESOLVE:
        print("could not get resolve object")
        PROJECT_DATA = None
        alert_title = "DaVinci Resolve Error"
        message = "Could not connect to DaVinci Resolve. Is it running?"
        send_result_with_alert(alert_title, message, task_id, "warning")
        return False

    if not RESOLVE.GetProjectManager():
        print("no project")
        PROJECT = None
        alert_title = "DaVinci Resolve Error"
        message = "Could not connect to DaVinci Resolve. Is it running?"
        send_result_with_alert(alert_title, message, task_id, "warning")

    PROJECT = RESOLVE.GetProjectManager().GetCurrentProject()

    if not PROJECT:
        PROJECT_DATA = None
        MEDIA_POOL = None
        alert_title = "No open project"
        message = "Please open a project and a timeline."

        response_payload = {
            "status": "error",
            "message": message,
            "shouldShowAlert": True,
            "alertTitle": alert_title,
            "alertMessage": message,
            "alertSeverity": "error",
        }
        send_message_to_go(
            "taskResult",
            response_payload,
            task_id=task_id,
        )
        return False

    TIMELINE = PROJECT.GetCurrentTimeline()
    if not TIMELINE:
        PROJECT_DATA = None
        message = "Please open a timeline."

        response_payload = {
            "status": "error",
            "message": message,
            "data": PROJECT_DATA,
            "shouldShowAlert": True,
            "alertTitle": "No Open Timeline",
            "alertMessage": message,  # Specific message for the alert
            "alertSeverity": "info",
        }

        send_message_to_go("taskResult", response_payload, task_id=task_id)
        return False

    # export state of current timeline to otio, EXPENSIVE
    input_otio_path = os.path.join(TEMP_DIR, "temp-timeline.otio")

    if sync or not PROJECT_DATA:
        success, alert_title = get_project_data(PROJECT, TIMELINE)
        if not alert_title:
            alert_title = "Sync error"
        if not success:
            response_payload = {
                "status": "error",
                "message": alert_title,
                "shouldShowAlert": True,
                "alertTitle": alert_title,
                "alertMessage": "",  # Specific message for the alert
                "alertSeverity": "error",
            }
            print(response_payload)
            send_message_to_go("taskResult", response_payload, task_id=task_id)
            return

    if sync:
        output_dir = os.path.join(TEMP_DIR, "debug_project_data.json")
        print(f"exporting debug json to {output_dir}")
        export_to_json(PROJECT_DATA, output_dir)

        print("just syncing, exiting")
        print(f"it took {time() - script_start_time:.2f} seconds for script to finish")

        otio_exported = False
        try:
            export_timeline_to_otio(TIMELINE, file_path=input_otio_path)
            print(f"Exported timeline to OTIO in {input_otio_path}")
            otio_exported = True
        except Exception as e:
            print(f"Failed to export timeline to OTIO: {e}")

        response_payload = {
            "status": "success",
            "taskID": task_id,
            "message": "Sync successful!",
            "data": PROJECT_DATA,
            "otioPath": input_otio_path if otio_exported else "",
        }

        send_message_to_go(
            message_type="taskResult", payload=response_payload, task_id=task_id
        )
        if otio_exported:
            send_message_to_go(
                message_type="otioExported",
                payload={"status": "success", "otioPath": input_otio_path},
                task_id=task_id,
            )
        else:
            send_message_to_go(
                message_type="otioExported",
                payload={"status": "error", "message": "Failed to export timeline to OTIO", "otioPath": input_otio_path},
                task_id=task_id,
            )
        return

    if not PROJECT_DATA:
        alert_message = "An unexpected error happened during sync. Could not get project data from DaVinci."
        send_result_with_alert("unexpected sync error", alert_message, task_id)
        return

    # safety check: do we have bmd items?
    all_timeline_items = (
        PROJECT_DATA["timeline"]["video_track_items"]
        + PROJECT_DATA["timeline"]["audio_track_items"]
    )

    if not all_timeline_items:
        print("critical error, can't continue")
        alert_message = "An unexpected error happened during sync. Could not get timeline items from DaVinci."
        send_result_with_alert("unexpected sync error", alert_message, task_id)
        return

    some_bmd_item = all_timeline_items[0]["bmd_item"]
    if not some_bmd_item or isinstance(some_bmd_item, str):
        print("critical error, can't continue")
        alert_message = "An unexpected error happened during sync. Could not get timeline items from DaVinci."
        send_result_with_alert("unexpected sync error", alert_message, task_id)

    TRACKER.update_task_progress("prepare", 50.0, message="Preparing")
    unify_linked_items_in_project_data(input_otio_path)
    # print(f"project data after unify: {PROJECT_DATA}")

    TRACKER.complete_task("prepare")
    TRACKER.update_task_progress("append", 1.0, "Adding Clips to Timeline")

    if not append_and_link_timeline_items(MAKE_NEW_TIMELINE, task_id):
        return

    TRACKER.complete_task("append")

    execution_time = time() - script_start_time
    # TODO: send this to the frontend, alongside other statistics like cuts made, total silence duration or silences removed (seconds)
    print(f"it took {round(execution_time, 2)}s to complete")

    response_payload = {
        "status": "success",
        "taskID": task_id,
        "message": "Edit successful!",
    }

    send_message_to_go(
        message_type="taskResult", payload=response_payload, task_id=task_id
    )

    # apply_edits()


def get_item_id(
    item: Any, item_name: str, start_frame: float, track_type: str, track_index: int
) -> str:
    return f"{item_name}-{track_type}-{track_index}--{start_frame}"


class ClipInfo(TypedDict):
    mediaPoolItem: Any
    startFrame: float
    endFrame: float
    recordFrame: float
    mediaType: Optional[int]  # 1 for video only, 2 for audio only
    trackIndex: int


class AppendedClipInfo(TypedDict, total=False):
    clip_info: Dict
    link_key: Tuple[int, int]
    enabled: bool
    auto_linked: bool  # Flag to track optimization
    target_channel: Optional[int]
    source_audio_mapping: Optional[str]


def get_mpi_audio_channels_count(mpi: Any, cache: Dict[str, int]) -> int:
    if not mpi:
        return 0
    try:
        mpi_id = mpi.GetMediaId() if hasattr(mpi, "GetMediaId") else None
        if not mpi_id:
            mpi_id = mpi.GetClipProperty("File Path") or mpi.GetName()
    except Exception:
        mpi_id = str(id(mpi))

    if mpi_id in cache:
        return cache[mpi_id]

    count = 0
    try:
        val = mpi.GetClipProperty("Audio Ch")
        if val and val != "None":
            count = int(val)
    except Exception as e:
        print(f"Could not get Audio Ch property: {e}")

    cache[mpi_id] = count
    return count


def is_group_auto_appendable(
    group: List[AppendedClipInfo], audio_channels_cache: Dict[str, int]
) -> bool:
    if len(group) < 2:
        return False

    first_clip = group[0]["clip_info"]
    mpi = first_clip.get("mediaPoolItem")
    if not mpi:
        return False

    rec_frame = int(round(first_clip.get("recordFrame", 0)))
    start_frame = int(round(first_clip.get("startFrame", 0)))
    end_frame = int(round(first_clip.get("endFrame", 0)))

    for c in group:
        ci = c["clip_info"]
        if ci.get("mediaPoolItem") != mpi:
            return False
        if (
            int(round(ci.get("recordFrame", 0))) != rec_frame
            or int(round(ci.get("startFrame", 0))) != start_frame
            or int(round(ci.get("endFrame", 0))) != end_frame
        ):
            return False

    video_clips = [c for c in group if c["clip_info"].get("mediaType") == 1]
    audio_clips = [c for c in group if c["clip_info"].get("mediaType") == 2]

    # Video check: must be 0 or 1 clip, and if 1 clip, must be track 1
    if len(video_clips) > 1:
        return False
    if len(video_clips) == 1 and video_clips[0]["clip_info"].get("trackIndex") != 1:
        return False

    if not audio_clips:
        return False

    num_channels = get_mpi_audio_channels_count(mpi, audio_channels_cache)
    if num_channels <= 0 or len(audio_clips) != num_channels:
        return False

    # Audio clips must be contiguous on tracks 1..N and mapped to channels 0..N-1
    sorted_audio = sorted(audio_clips, key=lambda c: c["clip_info"].get("trackIndex", 0))
    for idx, c in enumerate(sorted_audio):
        expected_track = idx + 1
        expected_channel = idx  # 0-based
        if c["clip_info"].get("trackIndex") != expected_track:
            return False
        if c.get("target_channel") is not None and c["target_channel"] != expected_channel:
            return False

    return True


def get_audio_item_ids(timeline: Any) -> Set[str]:
    item_ids: Set[str] = set()
    if not timeline:
        return item_ids
    track_count = timeline.GetTrackCount("audio")
    for t in range(1, track_count + 1):
        items = timeline.GetItemListInTrack("audio", t) or []
        for it in items:
            uid = it.GetUniqueId() if hasattr(it, "GetUniqueId") else None
            if uid:
                item_ids.add(uid)
            else:
                item_ids.add(f"{t}_{it.GetStart()}_{it.GetEnd()}")
    return item_ids


def _append_clips_to_timeline(
    timeline: Any,
    media_pool: Any,
    timeline_items: List[TimelineItem],
    tl_needs_clearing: bool = False,
) -> Tuple[List[AppendedClipInfo], List[Any]]:
    """
    Groups clips, prepares optimized auto-linked batches where all natural tracks
    are present, and handles independent tracks track-by-track to prevent
    multi-channel audio spillovers, linking bugs, and collisions.
    """
    global PROJECT_DATA

    if not PROJECT_DATA:
        return [], []

    project_fps = PROJECT_DATA["timeline"]["project_fps"]
    timeline_fps = PROJECT_DATA["timeline"]["fps"]
    fps_ratio = project_fps / timeline_fps
    print(f"FPS RATIO IS {fps_ratio}")

    grouped_clips: Dict[Tuple[int, int], List[AppendedClipInfo]] = {}

    for item in timeline_items:
        if tl_needs_clearing and clip_is_uncut(item, timeline_fps):
            print(
                f"Skipping uncut item '{item.get('name')}' from appending on cleared timeline."
            )
            continue

        edits_to_append = item.get("edit_instructions") or []
        if not tl_needs_clearing and not edits_to_append:
            edits_to_append = [_make_native_uncut_instruction(item, timeline_fps)]

        link_id = item.get("link_group_id")
        if link_id is None:
            link_id = f"unlinked_{item.get('id', id(item))}"
        media_type = 1 if item["track_type"] == "video" else 2
        for edit in edits_to_append:
            record_frame = _round_half_up(edit.get("start_frame", 0))
            end_frame = _round_half_up(edit.get("end_frame", 0))
            duration_frames = end_frame - record_frame
            if duration_frames < 1:
                continue
            source_start = _round_half_up(edit.get("source_start_frame", 0))
            source_end = _round_half_up(edit.get("source_end_frame", 0))
            if source_end <= source_start:
                continue

            if not item.get("bmd_mpi"):
                item["bmd_mpi"] = item["bmd_item"].GetMediaPoolItem()

            clip_info_for_api: Dict = {
                "mediaPoolItem": item["bmd_mpi"],
                "startFrame": source_start,
                "endFrame": source_end,
                "recordFrame": record_frame,
                "trackIndex": item["track_index"],
                "mediaType": media_type,
            }
            link_key = (link_id, record_frame)
            appended_clip: AppendedClipInfo = {
                "clip_info": clip_info_for_api,
                "link_key": link_key,
                "enabled": edit.get("enabled", True),
                "auto_linked": False,
                "target_channel": item.get("source_channel", {}).get("channel_idx", 0) if media_type == 2 else None,
                "source_audio_mapping": item.get("source_audio_mapping"),
            }
            grouped_clips.setdefault(link_key, []).append(appended_clip)

    if not grouped_clips:
        return [], []

    auto_linked_instructions: List[Dict] = []
    independent_video_instructions: List[Dict] = []
    independent_audio_by_track: Dict[int, List[AppendedClipInfo]] = defaultdict(list)
    all_processed_clips: List[AppendedClipInfo] = []
    audio_channels_cache: Dict[str, int] = {}

    for link_key, group in grouped_clips.items():
        if is_group_auto_appendable(group, audio_channels_cache):
            print(f"Optimizing auto-append for link group {link_key}")
            for clip in group:
                clip["auto_linked"] = True

            first_clip_info = group[0]["clip_info"]
            optimized_clip_info = first_clip_info.copy()
            del optimized_clip_info["trackIndex"]
            has_video = any(c["clip_info"].get("mediaType") == 1 for c in group)
            if has_video:
                del optimized_clip_info["mediaType"]
            else:
                optimized_clip_info["mediaType"] = 2

            auto_linked_instructions.append(optimized_clip_info)
        else:
            for clip in group:
                media_type = clip["clip_info"].get("mediaType")
                if media_type == 1:
                    independent_video_instructions.append(clip["clip_info"])
                else:
                    track_idx = clip["clip_info"]["trackIndex"]
                    independent_audio_by_track[track_idx].append(clip)

        all_processed_clips.extend(group)

    all_processed_clips.sort(key=lambda item: item["clip_info"].get("recordFrame", 0))

    BATCH_SIZE = 100
    appended_bmd_items: List[Any] = []

    total_instructions = (
        len(auto_linked_instructions)
        + len(independent_video_instructions)
        + sum(len(v) for v in independent_audio_by_track.values())
    )
    processed_count = 0

    # 1. Execute auto-linked instructions
    if auto_linked_instructions:
        print(f"Appending {len(auto_linked_instructions)} auto-linked clip instructions...")
        for i in range(0, len(auto_linked_instructions), BATCH_SIZE):
            chunk = auto_linked_instructions[i : i + BATCH_SIZE]
            appended = media_pool.AppendToTimeline(chunk) or []
            appended_bmd_items.extend(appended)
            processed_count += len(chunk)
            if total_instructions > 0:
                TRACKER.update_task_progress(
                    "append", 10.0 + (processed_count / total_instructions) * 80.0
                )

    # 2. Execute independent video instructions
    if independent_video_instructions:
        print(f"Appending {len(independent_video_instructions)} independent video instructions...")
        for i in range(0, len(independent_video_instructions), BATCH_SIZE):
            chunk = independent_video_instructions[i : i + BATCH_SIZE]
            appended = media_pool.AppendToTimeline(chunk) or []
            appended_bmd_items.extend(appended)
            processed_count += len(chunk)
            if total_instructions > 0:
                TRACKER.update_task_progress(
                    "append", 10.0 + (processed_count / total_instructions) * 80.0
                )

    # 3. Execute independent audio instructions track by track
    for track_idx in sorted(independent_audio_by_track.keys()):
        clips_for_track = independent_audio_by_track[track_idx]
        if not clips_for_track:
            continue

        print(f"Appending {len(clips_for_track)} independent audio clips on Track {track_idx}...")
        existing_ids = get_audio_item_ids(timeline)
        insts = [c["clip_info"] for c in clips_for_track]

        for i in range(0, len(insts), BATCH_SIZE):
            chunk = insts[i : i + BATCH_SIZE]
            appended = media_pool.AppendToTimeline(chunk) or []
            appended_bmd_items.extend(appended)
            processed_count += len(chunk)
            if total_instructions > 0:
                TRACKER.update_task_progress(
                    "append", 10.0 + (processed_count / total_instructions) * 80.0
                )

        # Collect newly created items across all audio tracks
        new_target_items = []
        spillover_items = []
        all_new_items = []

        track_count = timeline.GetTrackCount("audio")
        for t in range(1, track_count + 1):
            items = timeline.GetItemListInTrack("audio", t) or []
            for it in items:
                uid = it.GetUniqueId() if hasattr(it, "GetUniqueId") else None
                fallback_id = f"{t}_{it.GetStart()}_{it.GetEnd()}"
                if (uid and uid not in existing_ids) or (not uid and fallback_id not in existing_ids):
                    all_new_items.append(it)
                    if t == track_idx:
                        new_target_items.append(it)
                    else:
                        spillover_items.append(it)

        # Unlink all newly created items so spillover deletion doesn't delete target items
        if all_new_items:
            timeline.SetClipsLinked(all_new_items, False)

        # Delete spillovers
        if spillover_items:
            timeline.DeleteClips(spillover_items)

        # Remap target items to desired channel using exact integer start frame
        target_by_start: Dict[int, Any] = {}
        for it in new_target_items:
            target_by_start[_round_half_up(it.GetStart(True))] = it
        for c in clips_for_track:
            rf = _round_half_up(c["clip_info"]["recordFrame"])
            it = target_by_start.get(rf)
            if it is not None:
                mapping_str = c.get("source_audio_mapping")
                if not mapping_str:
                    ch = (c.get("target_channel") or 0) + 1
                    mapping_str = json.dumps({
                        "track_mapping": {
                            "1": {
                                "channel_idx": [ch],
                                "type": "mono",
                                "mute": False,
                            }
                        }
                    })
                it.SetSourceAudioChannelMapping(mapping_str)

    return all_processed_clips, appended_bmd_items


def append_and_link_timeline_items(
    create_new_timeline: bool = True, task_id=""
) -> bool:
    """
    Appends clips to the timeline, using an optimized auto-linking method where
    possible, and then manually links any remaining clips.
    Returns True on success, False if an error/alert was already reported.
    """
    global MEDIA_POOL, TIMELINE, PROJECT, PROJECT_DATA

    if not TIMELINE:
        send_result_with_alert(
            task_id=task_id,
            alert_message="Error initializing current timeline.",
            alert_title="DaVinci Error",
        )
        return False

    if not PROJECT_DATA or not PROJECT_DATA.get("timeline"):
        print("Error: Project data is missing or malformed.")
        send_result_with_alert(
            task_id=task_id,
            alert_message="Project data is missing or malformed.",
            alert_title="DaVinci Error",
        )
        return False

    project_data = PROJECT_DATA

    if not PROJECT:
        print("Error: Could not get current project.")
        send_result_with_alert(
            task_id=task_id,
            alert_message="Could not get current project.",
            alert_title="DaVinci Error",
        )
        return False

    MEDIA_POOL = PROJECT.GetMediaPool()
    media_pool = MEDIA_POOL
    if not media_pool:
        print("Error: MediaPool object not available.")
        send_result_with_alert(
            task_id=task_id,
            alert_message="MediaPool object not available.",
            alert_title="DaVinci Error",
        )
        return False

    timeline_items = project_data["timeline"].get(
        "video_track_items", []
    ) + project_data["timeline"].get("audio_track_items", [])

    max_indices = {"video": 0, "audio": 0}
    for item in timeline_items:
        track_type = item.get("track_type")
        track_index = item.get("track_index", 1)
        if track_type in max_indices:
            max_indices[track_type] = max(max_indices[track_type], track_index)
    og_tl_name = project_data["timeline"]["name"]

    timeline = TIMELINE
    tl_needs_clearing = True
    if create_new_timeline:
        print("Creating a new timeline...")

        if og_tl_name not in created_timelines:
            created_timelines[og_tl_name] = 1

        retries = 0
        valid_empty_timeline = None
        while retries < MAX_RETRIES:
            index = created_timelines[og_tl_name]
            timeline_name = f"{og_tl_name}-hc-{index:02d}"
            valid_empty_timeline = media_pool.CreateEmptyTimeline(timeline_name)

            if (
                valid_empty_timeline
                and project_data["timeline"]["fps"]
                != project_data["timeline"]["project_fps"]
            ):
                deleted_empty = media_pool.DeleteTimelines([valid_empty_timeline])
                if not deleted_empty:
                    send_result_with_alert(
                        alert_title="DaVinci Error",
                        alert_message="Could not create new Timeline",
                        task_id=task_id,
                    )
                    return False
                # we do the dumb switcheroo
                backup_timeline = TIMELINE.DuplicateTimeline()
                if not backup_timeline:
                    send_result_with_alert(
                        alert_title="Davinci Error",
                        alert_message="Could not duplicate current timeline",
                        task_id=task_id,
                    )
                    return False
                final_timeline = timeline.SetName(timeline_name)
                renamed_backup = backup_timeline.SetName(og_tl_name)

                if not renamed_backup or not final_timeline:
                    send_result_with_alert(
                        alert_title="DaVinci Error",
                        alert_message="Could not rename Timeline",
                        task_id=task_id,
                    )
                    return False
                created_timelines[og_tl_name] += 1
                PROJECT.SetCurrentTimeline(timeline)
                break
            elif valid_empty_timeline:
                timeline = valid_empty_timeline
                tl_needs_clearing = False
                timeline.SetStartTimecode(project_data["timeline"]["start_timecode"])
                created_timelines[og_tl_name] += 1
                break
            else:
                created_timelines[og_tl_name] += 1
                retries += 1

        if not timeline:
            send_result_with_alert(
                task_id=task_id,
                alert_message=f"Could not create new timeline after {MAX_RETRIES} attempts.",
                alert_title="DaVinci Error",
            )
            return False

    if timeline and tl_needs_clearing:
        # --- Robustly clear edited tracks on the timeline ---
        print("Clearing edited clips from existing timeline...")
        all_clips_to_delete = []

        for item in timeline_items:
            bmd_item = item.get("bmd_item")
            if not bmd_item:
                print(
                    f"Warning: No bmd_item set for '{item.get('name')}'. Skipping deletion."
                )
                continue

            if not item.get("bmd_mpi"):
                try:
                    item["bmd_mpi"] = bmd_item.GetMediaPoolItem()
                except Exception as e:
                    print(
                        f"Warning getting MediaPoolItem for '{item.get('name')}': {e}"
                    )

            if not item.get("edit_instructions"):
                print(
                    f"Skipping item '{item.get('name')}' with no edit instructions."
                )
                continue

            if clip_is_uncut(item, project_data["timeline"]["fps"]):
                print(f"Skipping uncut item '{item.get('name')}' with no edits.")
                continue

            print(f"Marking '{item.get('name')}' for deletion")
            all_clips_to_delete.append(bmd_item)

        unique_clips_to_delete = []
        seen_clips = set()
        for it in all_clips_to_delete:
            if it and id(it) not in seen_clips:
                seen_clips.add(id(it))
                unique_clips_to_delete.append(it)

        if unique_clips_to_delete:
            print(f"Deleting {len(unique_clips_to_delete)} existing clips...")
            try:
                timeline.SetClipsLinked(unique_clips_to_delete, False)
            except Exception as e:
                print(f"Warning unlinking clips before deletion: {e}")
            timeline.DeleteClips(unique_clips_to_delete)
        else:
            print("No clips marked for deletion.")

    if not timeline:
        print("Error: Could not get a valid timeline. Aborting operation.")
        send_result_with_alert(
            alert_title="DaVinci Error",
            alert_message="Could not get a valid timeline.",
            task_id=task_id,
        )
        return False

    for track_type, required_count in max_indices.items():
        current_count = timeline.GetTrackCount(track_type)
        tracks_to_add = required_count - current_count
        if tracks_to_add > 0:
            print(
                f"Timeline has {current_count} {track_type} tracks, adding {tracks_to_add} more..."
            )
            for _ in range(tracks_to_add):
                timeline.AddTrack(track_type)

    print(f"Operating on timeline: '{timeline.GetName()}'")
    TIMELINE = timeline

    TRACKER.update_task_progress("append", 10.0, "Adding Clips to Timeline")
    # === STEP 4: APPEND, VERIFY, AND LINK CLIPS ===
    success = False
    num_retries = 4
    sleep_time_between = 2.5
    for attempt in range(1, num_retries + 1):
        processed_clips, bmd_items_from_api = _append_clips_to_timeline(
            TIMELINE, media_pool, timeline_items, tl_needs_clearing=tl_needs_clearing
        )
        TRACKER.complete_task("append")
        if not processed_clips:
            success = True
            break

        expected_clip_infos = [item["clip_info"] for item in processed_clips]

        if _verify_timeline_state(TIMELINE, expected_clip_infos, attempt):
            TRACKER.complete_task("verify")
            print("Verification successful. Proceeding to modify and link.")

            auto_linked_keys: set[Tuple[int, int]] = {
                clip["link_key"] for clip in processed_clips if clip.get("auto_linked")
            }
            if auto_linked_keys:
                print(
                    f"Identified {len(auto_linked_keys)} auto-linked groups."
                )

            # Build exact deterministic lookup map by (mediaType, trackIndex, recordFrame)
            exact_lookup: Dict[Tuple[Optional[int], int, int], AppendedClipInfo] = {}
            for appended_clip in processed_clips:
                clip_info = appended_clip["clip_info"]
                mt = clip_info.get("mediaType")
                ti = clip_info["trackIndex"]
                rf = _round_half_up(clip_info["recordFrame"])
                exact_lookup[(mt, ti, rf)] = appended_clip

            actual_items: list[TimelineItem] = []
            actual_items.extend(get_items_by_tracktype("video", TIMELINE))
            actual_items.extend(get_items_by_tracktype("audio", TIMELINE))

            def get_matching_appended_clip(media_type: int, track_index: int, actual_start: float) -> Optional[AppendedClipInfo]:
                return exact_lookup.get((media_type, track_index, _round_half_up(actual_start)))

            disabled_count = 0
            for item_dict in actual_items:
                media_type = 1 if item_dict["track_type"] == "video" else 2
                matched_clip = get_matching_appended_clip(
                    media_type, item_dict["track_index"], item_dict["start_frame"]
                )
                if matched_clip and not matched_clip.get("enabled", True):
                    bmd_item = item_dict["bmd_item"]
                    bmd_item.SetClipColor("Violet")
                    disabled_count += 1
            if disabled_count > 0:
                print(f"Updated status for {disabled_count} clip(s).")

            link_groups: Dict[Tuple[int, int], List[Any]] = {}
            for item_dict in actual_items:
                media_type = 1 if item_dict["track_type"] == "video" else 2
                matched_clip = get_matching_appended_clip(
                    media_type, item_dict["track_index"], item_dict["start_frame"]
                )
                if matched_clip:
                    link_key = matched_clip["link_key"]
                    link_groups.setdefault(link_key, []).append(item_dict["bmd_item"])

            print("Performing manual linking for necessary clips...")
            groups_to_link = {
                k: v
                for k, v in link_groups.items()
                if not str(k[0]).startswith("unlinked_")
            }

            if not groups_to_link:
                print("No clips required manual linking.")
            else:
                length_link_groups = len(groups_to_link)
                index = 1
                for group_key, clips_to_link in groups_to_link.items():
                    if len(clips_to_link) >= 2:
                        print(f"  - Manually linking group: {group_key}")
                        TIMELINE.SetClipsLinked(clips_to_link, True)

                    if index % 10 == 1:
                        percentage = (index / length_link_groups) * 100
                        TRACKER.update_task_progress(
                            "link", percentage, "Linking clips..."
                        )
                    index += 1

            TRACKER.complete_task("link")
            print("✅ Operation completed successfully.")
            if PROJECT and TIMELINE:
                PROJECT.SetCurrentTimeline(TIMELINE)
            success = True
            break
        else:
            print(f"Attempt {attempt} failed.")
            if attempt < num_retries:
                if create_new_timeline:
                    all_current_items = []
                    for t in range(1, TIMELINE.GetTrackCount("video") + 1):
                        all_current_items.extend(TIMELINE.GetItemListInTrack("video", t) or [])
                    for t in range(1, TIMELINE.GetTrackCount("audio") + 1):
                        all_current_items.extend(TIMELINE.GetItemListInTrack("audio", t) or [])
                    if all_current_items:
                        TIMELINE.DeleteClips(all_current_items)
                elif bmd_items_from_api:
                    try:
                        TIMELINE.SetClipsLinked(bmd_items_from_api, False)
                    except Exception:
                        pass
                    TIMELINE.DeleteClips(bmd_items_from_api)
                sleep(sleep_time_between)
                sleep_time_between += 1.5

    if not success:
        print("❌ Operation failed after all retries. Please check the logs.")
        send_result_with_alert(
            task_id=task_id,
            alert_message="Operation failed after all retries.",
            alert_title="Append / Link Error",
        )
        return False
    return True


# Add this new global event
go_server_ready_event = threading.Event()


def wait_for_go_ready(go_server_port: int) -> bool:
    """
    Waits for the Go server to signal its readiness by successfully connecting to its /ready endpoint.
    """
    print("Python Backend: Waiting for Go server to register...")
    # Wait for the event to be set by the /register endpoint
    event_was_set = go_server_ready_event.wait(timeout=25)  # 25 second timeout
    if not event_was_set:
        print("Python Backend: Timed out waiting for Go server to register.")
        return False

    print("Python Backend: Go server has registered.")
    return True


def signal_go_ready(go_server_port: int):
    """
    Sends an HTTP GET request to the Go server to signal readiness.
    Retries a few times in case the Go server isn't immediately available.
    """
    ready_url = f"http://localhost:{go_server_port}/ready"
    parsed_url = urllib.parse.urlparse(ready_url)

    # Ensure hostname and port are not None
    host = parsed_url.hostname or "localhost"
    port = parsed_url.port or 80  # Default to port 80 if none

    max_retries = 5
    retry_delay_seconds = 2

    print(f"Python Backend: Attempting to signal Go server at {ready_url}")

    for attempt in range(max_retries):
        try:
            conn = http.client.HTTPConnection(host, port, timeout=10)
            conn.request("GET", parsed_url.path)
            response = conn.getresponse()
            status = response.status
            body = response.read().decode()

            if 200 <= status < 300:
                print(
                    f"Python Backend: Successfully signaled Go server. Status: {status}"
                )
                print(f"Python Backend: Go server response: {body}")
                conn.close()
                return True
            else:
                raise Exception(f"Unexpected status code: {status}")

        except Exception as e:
            print(
                f"Python Backend: Error signaling Go (attempt {attempt + 1}/{max_retries}): {e}"
            )
            if attempt < max_retries - 1:
                print(f"Python Backend: Retrying in {retry_delay_seconds} seconds...")
                sleep(retry_delay_seconds)  # type: ignore
            else:
                print(
                    f"Python Backend: Failed to signal Go server after {max_retries} attempts."
                )
                return False

    return False


class PythonCommandHandler(BaseHTTPRequestHandler):
    """
    Handles HTTP POST requests for registration, shutdown, and commands from the Go frontend.
    """

    def _send_json_response(self, status_code, data_dict):
        """Sends a JSON response with Content-Length so clients don't wait for EOF."""
        body_bytes = json.dumps(data_dict).encode("utf-8")
        self.send_response(status_code)
        self.send_header("Content-type", "application/json")
        self.send_header("Content-Length", str(len(body_bytes)))
        self.send_header("Connection", "close")
        self.send_header("Authorization", value=AUTH_TOKEN)
        self.end_headers()
        self.wfile.write(body_bytes)
        self.wfile.flush()

    def do_POST(self):
        """Routes POST requests to the appropriate handler based on the URL path."""
        global PROJECT_DATA
        global AUTH_TOKEN
        # --- Route 1: /register ---
        # Handles the initial registration from the Go application.

        auth_header = self.headers.get("Authorization") or ""
        req_token: str = ""
        if "Bearer" in auth_header:
            req_token = auth_header.split("Bearer")[1].strip()

        auth_passed = req_token == AUTH_TOKEN
        if not auth_passed:
            print("unauthorized request received.")
            self._send_json_response(
                401, {"status": "error", "message": "Unauthorized"}
            )
            return

        if self.path == "/register":
            try:
                content_length = int(self.headers["Content-Length"])
                post_data = self.rfile.read(content_length)
                data = json.loads(post_data.decode("utf-8"))
                port = data.get("go_server_port")
                if port:
                    global GO_SERVER_PORT
                    GO_SERVER_PORT = port
                    print(f"Python Command Server: Registered Go server on port {port}")
                    self._send_json_response(
                        200, {"status": "success", "message": "Go server registered."}
                    )
                else:
                    self._send_json_response(
                        400, {"status": "error", "message": "Missing 'go_server_port'."}
                    )
            except (json.JSONDecodeError, ValueError):
                self._send_json_response(
                    400, {"status": "error", "message": "Invalid or missing JSON body."}
                )
            return

        # --- Route 2: /shutdown ---
        # Handles the shutdown signal from the Go application. No request body is expected.
        elif self.path == "/shutdown":
            print("Python Command Server: Received shutdown signal from Go. Exiting.")
            self._send_json_response(
                200, {"status": "success", "message": "Shutdown acknowledged."}
            )

            # Use os.kill to send a SIGINT (Ctrl+C) signal to the current process.
            # This is the most reliable way to interrupt the httpd.serve_forever() loop.
            # It's done in a thread to allow the HTTP response to be sent first.
            threading.Thread(target=lambda: os.kill(os.getpid(), signal.SIGINT)).start()
            return

        # --- Route 3: /command ---
        elif self.path == "/command":
            command = None  # Initialize command here
            task_id = None
            response_sent = False
            # --- Command Processing ---
            try:
                content_length = int(self.headers["Content-Length"])
                post_data_bytes = self.rfile.read(content_length)
                data = json.loads(post_data_bytes.decode("utf-8"))
                command = data.get("command")
                params = data.get("params", {})
                task_id = params.get("taskId")

                if command == "sync":
                    self._send_json_response(200, {"status": "accepted"})
                    response_sent = True
                    send_message_to_go(
                        message_type="taskAck",
                        payload={"message": "started"},
                        task_id=task_id,
                    )
                    main(sync=True, task_id=task_id)
                    return  # Important: return after handling a command

                elif command == "makeFinalTimeline":
                    project_data_from_go_raw = params.get("projectData")
                    global MAKE_NEW_TIMELINE
                    MAKE_NEW_TIMELINE = params.get("makeNewTimeline", False)

                    if not project_data_from_go_raw:
                        self._send_json_response(
                            400, {"status": "error", "message": "Missing projectData."}
                        )
                        response_sent = True
                        return

                    self._send_json_response(200, {"status": "accepted"})
                    response_sent = True
                    send_message_to_go(
                        message_type="taskAck",
                        payload={"message": "started"},
                        task_id=task_id,
                    )
                    project_data_from_go = ProjectData(**project_data_from_go_raw)
                    if PROJECT_DATA:
                        PROJECT_DATA = apply_edits_from_go(
                            PROJECT_DATA, project_data_from_go
                        )
                    else:
                        PROJECT_DATA = project_data_from_go

                    main(sync=False, task_id=task_id)
                    return

                elif command == "saveProject":
                    self._send_json_response(200, {"status": "accepted"})
                    response_sent = True
                    send_message_to_go(
                        message_type="taskAck",
                        payload={"message": "started"},
                        task_id=task_id,
                    )
                    return

                elif command == "setPlayhead":
                    time_value = params.get("time")
                    if time_value is not None and set_timecode(time_value, task_id):
                        self._send_json_response(200, {"status": "accepted"})
                        response_sent = True
                        send_message_to_go(
                            message_type="taskAck",
                            payload={"message": "started"},
                            task_id=task_id,
                        )
                    else:
                        self._send_json_response(
                            400,
                            {"status": "error", "message": "Could not set playhead."},
                        )
                        response_sent = True
                    return

                # IMPORTANT: The shutdown command is now handled by the /shutdown endpoint, not here.
                # It has been removed from this section.

                else:
                    self._send_json_response(
                        400,
                        {"status": "error", "message": f"Unknown command: {command}"},
                    )
                    response_sent = True
                    return

            except (json.JSONDecodeError, ValueError) as e:
                print(
                    f"Python Command Server: Invalid JSON received from Go for /command. for command {command}"
                )
                if not response_sent:
                    self._send_json_response(
                        400, {"status": "error", "message": "Invalid JSON format."}
                    )
                elif task_id:
                    send_result_with_alert("Command Error", str(e), task_id)
            except Exception as e:
                print(f"Python Command Server: Error processing command: {e}")
                print(traceback.format_exc())
                if not response_sent:
                    self._send_json_response(
                        500,
                        {"status": "error", "message": f"Internal server error: {str(e)}"},
                    )
                elif task_id:
                    send_result_with_alert("Internal Error", str(e), task_id)
            return

        # --- Fallback: Not Found ---
        # If the path is not /register, /shutdown, or /command
        else:
            self._send_json_response(
                404, {"status": "error", "message": "Endpoint not found."}
            )
            return


def find_free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("", 0))
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        return s.getsockname()[1]


def read_stdin_nonblocking(timeout=0.1):
    result = []

    def read():
        line = sys.stdin.read()
        result.append(line)

    thread = threading.Thread(target=read)
    thread.daemon = True
    thread.start()
    thread.join(timeout)

    return str(result[0].strip()) if result else ""


def init():
    global GO_SERVER_PORT
    global RESOLVE
    global FFMPEG
    global PYTHON_LISTEN_PORT
    global SERVER_INSTANCE_HOLDER
    global AUTH_TOKEN

    AUTH_TOKEN = read_stdin_nonblocking()
    if AUTH_TOKEN == "":
        print("No token specified, exiting.")
        return

    parser = argparse.ArgumentParser()
    parser.add_argument(
        "-gp", "--go-port", type=int, default=0
    )  # port to communicate with http server
    parser.add_argument(
        "-lp", "--listen-on-port", type=int, default=0
    )  # port to receive commands from go
    parser.add_argument("--auth-token", type=str)  # authorization token
    parser.add_argument("--ffmpeg", default="ffmpeg")
    parser.add_argument("-s", "--sync", action="store_true")
    parser.add_argument("--standalone", action="store_true")
    parser.add_argument(
        "--launch-go",
        action="store_true",
        help="Launch the Go Wails application after Python backend starts.",
    )
    parser.add_argument(
        "--wails-dev",
        action="store_true",
        help="Launch the Go Wails application in development mode (wails dev).",
    )
    args = parser.parse_args()

    GO_SERVER_PORT = args.go_port
    FFMPEG = args.ffmpeg

    print(f"Python Backend: Go's server port: {args.go_port}")

    PYTHON_LISTEN_PORT = args.listen_on_port or find_free_port()
    if not PYTHON_LISTEN_PORT:
        PYTHON_LISTEN_PORT = find_free_port()
        print(
            f"Python Backend: No port specified, dynamically found and using free port: {PYTHON_LISTEN_PORT}"
        )
    else:
        print(
            f"Python Backend: Using specified port for command server: {PYTHON_LISTEN_PORT}"
        )

    if args.standalone:
        global STANDALONE_MODE
        STANDALONE_MODE = True
        main()
        return

    # Initialize the HTTP server for Go commands
    server_address = ("127.0.0.1", PYTHON_LISTEN_PORT)
    httpd = HTTPServer(server_address, PythonCommandHandler)
    SERVER_INSTANCE_HOLDER.append(httpd)
    print(
        f"Python Command Server: Listening for Go commands on http://127.0.0.1:{PYTHON_LISTEN_PORT}"
    )

    # Wait for Go to register, or launch Go if it doesn't register within a timeout.
    if GO_SERVER_PORT == 0:
        print("Python Backend: Go application did not yet start. Starting it...")
        if args.wails_dev:
            print(
                "Python Backend: Launching Go Wails application in development mode..."
            )
            project_root = os.path.abspath(
                os.path.join(os.path.dirname(__file__), "..", "..")
            )

            # Check if 'wails' command is available
            try:
                subprocess.run(["wails", "version"], check=True, capture_output=True)
            except FileNotFoundError:
                print(
                    "Python Backend: Error: 'wails' command not found. Please ensure Wails CLI is installed and in your system's PATH."
                )
                sys.exit(1)
            except subprocess.CalledProcessError as e:
                print(
                    f"Python Backend: Error running 'wails version': {e.stdout.decode()}{e.stderr.decode()}"
                )
                sys.exit(1)

            # Pass the Python command port via an environment variable for wails dev
            env = os.environ.copy()
            env["WAILS_PYTHON_PORT"] = str(PYTHON_LISTEN_PORT)
            if sys.platform.startswith("linux"):
                env["GDK_BACKEND"] = "x11"
            wails_dev_command = ["wails", "dev"]
            try:
                # Use Popen to run in the background and not block the Python script
                # Capture stdout/stderr to help diagnose issues
                process = subprocess.Popen(
                    wails_dev_command,
                    cwd=project_root,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                    env=env,
                )
                print(
                    f"Python Backend: 'wails dev' launched with command: {wails_dev_command} in {project_root}"
                )

                # Read and print output in a non-blocking way (for debugging)
                def read_output(pipe, prefix):
                    for line in pipe:
                        print(f"[{prefix}] {line.strip()}")

                threading.Thread(
                    target=read_output,
                    args=(process.stdout, "WAILS_STDOUT"),
                    daemon=True,
                ).start()
                threading.Thread(
                    target=read_output,
                    args=(process.stderr, "WAILS_STDERR"),
                    daemon=True,
                ).start()

                print(
                    "Python Backend: Go application launch initiated. Waiting for Go to register."
                )

            except Exception as e:
                print(f"Python Backend: Error launching 'wails dev': {e}")
        else:
            print("Python Backend: Launching Go Wails application...")
            go_app_path = ""

            # Define potential paths for the HushCut binary
            # The first existing path found will be used
            potential_paths = []

            if sys.platform.startswith("darwin"):  # macOS
                potential_paths = [
                    # 1. Check current directory (same level as the script)
                    os.path.abspath(
                        os.path.join(
                            SCRIPT_DIR, "HushCut.app", "Contents", "MacOS", "HushCut"
                        )
                    ),
                    # 2. Check the .app bundle path (production)
                    os.path.abspath(
                        os.path.join(
                            SCRIPT_DIR,
                            "..",
                            "..",
                            "build",
                            "bin",
                            "HushCut.app",
                            "Contents",
                            "MacOS",
                            "HushCut",
                        )
                    ),
                    # 3. Check direct executable path (development build)
                    os.path.abspath(
                        os.path.join(SCRIPT_DIR, "..", "..", "build", "bin", "HushCut")
                    ),
                ]
            elif sys.platform.startswith("win"):  # Windows
                potential_paths = [
                    # 1. Check current directory (same level as the script)
                    os.path.abspath(os.path.join(SCRIPT_DIR, "HushCut.exe")),
                    # 2. Check build path
                    os.path.abspath(
                        os.path.join(
                            SCRIPT_DIR, "..", "..", "build", "bin", "HushCut.exe"
                        )
                    ),
                ]
            elif sys.platform.startswith("linux"):  # Linux
                potential_paths = [
                    # 1. Check current directory (same level as the script)
                    os.path.abspath(os.path.join(SCRIPT_DIR, "HushCut")),
                    # 2. Check build path
                    os.path.abspath(
                        os.path.join(SCRIPT_DIR, "..", "..", "build", "bin", "HushCut")
                    ),
                ]

            # Find the first valid path
            for path in potential_paths:
                print(f"Python Backend: Checking for binary at: {path}")
                if os.path.exists(path):
                    go_app_path = path
                    print(f"Python Backend: Found binary at: {go_app_path}")
                    break
                else:
                    print(f"Python Backend: Binary not found at: {path}")

            if not go_app_path:
                print(
                    "Python Backend: Error: Go Wails application 'HushCut' not found in any of the checked paths."
                )
            else:
                go_command = [go_app_path, "--python-port", str(PYTHON_LISTEN_PORT)]
                env = os.environ.copy()
                if sys.platform.startswith("linux"):
                    env["GDK_BACKEND"] = "x11"
                try:
                    subprocess.Popen(go_command, env=env)
                    print(
                        f"Python Backend: Go Wails application launched with command: {go_command} and env GDK_BACKEND={env.get('GDK_BACKEND')}"
                    )
                except Exception as e:
                    print(f"Python Backend: Error launching Go Wails application: {e}")
    else:
        # assume python process has been started by go application, signal readiness
        if not signal_go_ready(args.go_port):
            print(
                "Python Backend: CRITICAL - Could not signal main readiness to Go application."
            )
        # Consider how to handle this - maybe try to stop the command_server_thread or sys.exit(1)
        else:
            print(
                "Python Backend: Successfully signaled main readiness to Go application."
            )

    # The main loop for the Python script to keep running and handling Resolve API calls.
    # This loop will also allow the background HTTP server thread to process requests.
    print("Python Backend: Running. Command server is active in a background thread.")
    try:
        while not SHUTDOWN_EVENT.is_set():
            # Handle any incoming requests. This will block until a request comes in.
            # If no request comes in, it will block indefinitely. This is desired
            # as the script should only process commands when they arrive.
            httpd.handle_request()
            # Small sleep to prevent busy-waiting if no requests are coming in
            # and to allow Resolve's main loop to process other events.
            sleep(0.01)  # type: ignore  # type: ignore
    except KeyboardInterrupt:
        print("Python Backend: Keyboard interrupt detected. Shutting down.")
        SHUTDOWN_EVENT.set()
    except Exception as e:
        print(f"FATAL ERROR in command server loop: {e}", file=sys.stderr)
        traceback.print_exc()
    finally:
        print("Python Backend: Exiting main loop.")
        # Graceful Shutdown
        if SERVER_INSTANCE_HOLDER:
            httpd = SERVER_INSTANCE_HOLDER[0]
            print("Python Backend: Shutting down HTTP server...")
            httpd.server_close()  # Close the server socket

    print("Python Backend: Exiting.")

    # Wait for Go to register, or launch Go if it doesn't register within a timeout.
    go_registered = False
    start_time = time()
    while time() - start_time < 10:  # 10-second timeout for Go registration
        # Handle any incoming requests during the wait period
        httpd.handle_request()
        if GO_SERVER_PORT != 0:  # GO_SERVER_PORT is set by the /register endpoint
            print("Python Backend: Go application registered successfully.")
            go_registered = True
            break
        sleep(0.1)  # Check more frequently during the initial handshake

    if not go_registered:
        print(
            "Python Backend: Go application did not register within timeout. Launching Go Wails application..."
        )
        if args.wails_dev:
            print(
                "Python Backend: Launching Go Wails application in development mode..."
            )
            project_root = os.path.abspath(
                os.path.join(os.path.dirname(__file__), "..", "..")
            )

            # Check if 'wails' command is available
            try:
                subprocess.run(["wails", "version"], check=True, capture_output=True)
            except FileNotFoundError:
                print(
                    "Python Backend: Error: 'wails' command not found. Please ensure Wails CLI is installed and in your system's PATH."
                )
                sys.exit(1)
            except subprocess.CalledProcessError as e:
                print(
                    f"Python Backend: Error running 'wails version': {e.stdout.decode()}{e.stderr.decode()}"
                )
                sys.exit(1)

            # Pass the Python command port via an environment variable for wails dev
            env = os.environ.copy()
            env["WAILS_PYTHON_PORT"] = str(PYTHON_LISTEN_PORT)
            if sys.platform.startswith("linux"):
                env["GDK_BACKEND"] = "x11"
            wails_dev_command = ["wails", "dev"]
            try:
                # Use Popen to run in the background and not block the Python script
                # Capture stdout/stderr to help diagnose issues
                process = subprocess.Popen(
                    wails_dev_command,
                    cwd=project_root,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                    env=env,
                )
                print(
                    f"Python Backend: 'wails dev' launched with command: {wails_dev_command} in {project_root}"
                )

                # Read and print output in a non-blocking way (for debugging)
                def read_output(pipe, prefix):
                    for line in pipe:
                        print(f"[{prefix}] {line.strip()}")

                threading.Thread(
                    target=read_output,
                    args=(process.stdout, "WAILS_STDOUT"),
                    daemon=True,
                ).start()
                threading.Thread(
                    target=read_output,
                    args=(process.stderr, "WAILS_STDERR"),
                    daemon=True,
                ).start()

                print(
                    "Python Backend: Go application launch initiated. Waiting for Go to register."
                )

            except Exception as e:
                print(f"Python Backend: Error launching 'wails dev': {e}")
        else:
            print("Python Backend: Launching Go Wails application...")
            go_app_path = ""

            # Define potential paths for the HushCut binary
            # The first existing path found will be used
            potential_paths = []

            if sys.platform.startswith("darwin"):  # macOS
                potential_paths = [
                    # 1. Check current directory (same level as the script)
                    os.path.abspath(os.path.join(SCRIPT_DIR, "HushCut")),
                    # 2. Check the .app bundle path (production)
                    os.path.abspath(
                        os.path.join(
                            SCRIPT_DIR,
                            "..",
                            "..",
                            "build",
                            "bin",
                            "HushCut.app",
                            "Contents",
                            "MacOS",
                            "HushCut",
                        )
                    ),
                    # 3. Check direct executable path (development build)
                    os.path.abspath(
                        os.path.join(SCRIPT_DIR, "..", "..", "build", "bin", "HushCut")
                    ),
                ]
            elif sys.platform.startswith("win"):  # Windows
                potential_paths = [
                    # 1. Check current directory (same level as the script)
                    os.path.abspath(os.path.join(SCRIPT_DIR, "HushCut.exe")),
                    # 2. Check build path
                    os.path.abspath(
                        os.path.join(
                            SCRIPT_DIR, "..", "..", "build", "bin", "HushCut.exe"
                        )
                    ),
                ]
            elif sys.platform.startswith("linux"):  # Linux
                potential_paths = [
                    # 1. Check current directory (same level as the script)
                    os.path.abspath(os.path.join(SCRIPT_DIR, "HushCut")),
                    # 2. Check build path
                    os.path.abspath(
                        os.path.join(SCRIPT_DIR, "..", "..", "build", "bin", "HushCut")
                    ),
                ]

            # Find the first valid path
            for path in potential_paths:
                print(f"Python Backend: Checking for binary at: {path}")
                if os.path.exists(path):
                    go_app_path = path
                    print(f"Python Backend: Found binary at: {go_app_path}")
                    break
                else:
                    print(f"Python Backend: Binary not found at: {path}")

            if not go_app_path:
                print(
                    "Python Backend: Error: Go Wails application 'HushCut' not found in any of the checked paths."
                )
            else:
                go_command = [go_app_path, "--python-port", str(PYTHON_LISTEN_PORT)]
                env = os.environ.copy()
                if sys.platform.startswith("linux"):
                    env["GDK_BACKEND"] = "x11"
                try:
                    subprocess.Popen(go_command, env=env)
                    print(
                        f"Python Backend: Go Wails application launched with command: {go_command} and env GDK_BACKEND={env.get('GDK_BACKEND')}"
                    )
                except Exception as e:
                    print(f"Python Backend: Error launching Go Wails application: {e}")

    # The main loop for the Python script to keep running and handling Resolve API calls.
    # This loop will also allow the background HTTP server thread to process requests.
    print("Python Backend: Running. Command server is active in a background thread.")
    try:
        while not SHUTDOWN_EVENT.is_set():
            # Handle any incoming requests. This will block until a request comes in.
            # If no request comes in, it will block indefinitely. This is desired
            # as the script should only process commands when they arrive.
            httpd.handle_request()
            # Small sleep to prevent busy-waiting if no requests are coming in
            # and to allow Resolve's main loop to process other events.
            sleep(0.01)  # type: ignore  # type: ignore
    except KeyboardInterrupt:
        print("Python Backend: Keyboard interrupt detected. Shutting down.")
        SHUTDOWN_EVENT.set()
    except Exception as e:
        print(f"FATAL ERROR in command server loop: {e}", file=sys.stderr)
        traceback.print_exc()
    finally:
        print("Python Backend: Exiting main loop.")
        # Graceful Shutdown
        if SERVER_INSTANCE_HOLDER:
            httpd = SERVER_INSTANCE_HOLDER[0]
            print("Python Backend: Shutting down HTTP server...")
            httpd.server_close()  # Close the server socket

    print("Python Backend: Exiting.")


if __name__ == "__main__":
    script_time = time()
    init()
