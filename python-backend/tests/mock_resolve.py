#!/usr/bin/env python3
"""
1:1 Behavioral Simulator for DaVinci Resolve 21.1 Scripting API.

Models empirically measured Resolve semantics:
- Exclusive source frame range [startFrame, endFrame) in source FPS domain
- Round-half-away-from-zero on source frame boundaries
- Timeline duration: max(1, floor((ef - sf) * tl_fps / src_fps + 1e-9))
- TimelineItem getters (GetStart, GetEnd, GetDuration, GetLeftOffset) in timeline FPS domain
- Multi-stream mono audio spillover and spillover-collision refusal
- Same-track overwrite/trim on AppendToTimeline
- SetClipsLinked / GetLinkedItems, DeleteClips, SetClipColor, DuplicateTimeline
- CreateCompoundClip (returns None while creating Compound MPI + OTIO Stack)
- Export(..., EXPORT_OTIO) with Link Group IDs, AudioMapping, Gap.1, Clip.2, Stack.1
"""

from __future__ import annotations

import copy
import json
import math
import uuid
from typing import Any, Dict, List, Optional, Tuple


def _round_half_up(val: float) -> int:
    if val >= 0:
        return int(math.floor(val + 0.5))
    return -int(math.floor(-val + 0.5))


def _tc_to_frames(tc: str, fps: float) -> int:
    parts = [int(p) for p in tc.replace(";", ":").split(":")]
    if len(parts) != 4:
        return 0
    hh, mm, ss, ff = parts
    fps_int = max(1, _round_half_up(fps))
    return ((hh * 3600) + (mm * 60) + ss) * fps_int + ff


def _frames_to_tc(frames: int, fps: float) -> str:
    fps_int = max(1, _round_half_up(fps))
    frames = max(0, int(frames))
    ff = frames % fps_int
    total_sec = frames // fps_int
    ss = total_sec % 60
    total_min = total_sec // 60
    mm = total_min % 60
    hh = total_min // 60
    return f"{hh:02d}:{mm:02d}:{ss:02d}:{ff:02d}"


class MockMediaPoolItem:
    def __init__(
        self,
        file_path: str,
        fps: float,
        total_frames: Optional[int],
        audio_streams: Optional[List[int]] = None,
        clip_type: str = "Video + Audio",
        name: Optional[str] = None,
        proxy_path: str = "",
        exact_fps: Optional[float] = None,
        nested_otio_tracks: Optional[List[Dict[str, Any]]] = None,
    ) -> None:
        self._id = str(uuid.uuid4())
        self.file_path = file_path
        self.proxy_path = proxy_path
        self.fps = float(fps)
        self.exact_fps = float(exact_fps) if exact_fps is not None else float(fps)
        self.total_frames = total_frames
        self.audio_streams = list(audio_streams) if audio_streams is not None else ([2] if "Audio" in clip_type else [])
        self.clip_type = clip_type
        self._name = name or (file_path.split("/")[-1] if file_path else "Clip")
        self.nested_otio_tracks = nested_otio_tracks

    def GetMediaId(self) -> str:
        return self._id

    def GetUniqueId(self) -> str:
        return self._id

    def GetName(self) -> str:
        return self._name

    def GetClipProperty(self, prop: str) -> Any:
        if prop == "File Path":
            return self.file_path
        if prop == "Proxy Media Path":
            return self.proxy_path
        if prop == "File Name":
            return self._name
        if prop == "FPS":
            return self.fps
        if prop == "Frames":
            return str(self.total_frames) if self.total_frames is not None else ""
        if prop == "Audio Ch":
            total_ch = sum(self.audio_streams)
            return str(total_ch) if total_ch > 0 else "0"
        if prop == "Type":
            return self.clip_type
        if prop == "Start":
            return "0"
        if prop == "Start TC":
            return "00:00:00:00"
        if prop == "Duration":
            if self.total_frames is None:
                return ""
            return _frames_to_tc(self.total_frames, self.fps)
        return ""


class MockTimelineItem:
    def __init__(
        self,
        mpi: MockMediaPoolItem,
        track_type: str,
        track_index: int,
        start_frame: float,
        dur_frames: float,
        left_offset_tl: float,
        timeline: "MockTimeline",
        audio_mapping: Optional[str] = None,
        link_group_id: Optional[int] = None,
    ) -> None:
        self._uid = str(uuid.uuid4())
        self._mpi = mpi
        self.track_type = track_type
        self.track_index = track_index
        self._start = float(start_frame)
        self._dur = float(dur_frames)
        self._left_offset = float(left_offset_tl)
        self._timeline = timeline
        self._color = ""
        self._link_group_id = link_group_id
        self._audio_mapping = audio_mapping

    def GetUniqueId(self) -> str:
        return self._uid

    def GetName(self) -> str:
        return self._mpi.GetName()

    def GetMediaPoolItem(self) -> MockMediaPoolItem:
        return self._mpi

    def GetStart(self, subframe: bool = False) -> float | int:
        return float(self._start) if subframe else int(math.floor(self._start))

    def GetEnd(self, subframe: bool = False) -> float | int:
        end = self._start + self._dur
        return float(end) if subframe else int(math.floor(end))

    def GetDuration(self, subframe: bool = False) -> float | int:
        return float(self._dur) if subframe else int(math.floor(self._dur))

    def GetLeftOffset(self, subframe: bool = False) -> float | int:
        return float(self._left_offset) if subframe else int(math.floor(self._left_offset))

    def GetLinkedItems(self) -> List["MockTimelineItem"]:
        if self._link_group_id is None:
            return []
        peers: List[MockTimelineItem] = []
        for tt in ("video", "audio"):
            for tr in range(1, self._timeline.GetTrackCount(tt) + 1):
                for it in self._timeline.GetItemListInTrack(tt, tr):
                    if it is not self and it._link_group_id == self._link_group_id:
                        peers.append(it)
        return peers

    def SetClipColor(self, color: str) -> bool:
        self._color = color
        return True

    def GetClipColor(self) -> str:
        return self._color

    def GetSourceAudioChannelMapping(self) -> str:
        return self._audio_mapping or ""

    def SetSourceAudioChannelMapping(self, mapping_str: str) -> bool:
        self._audio_mapping = mapping_str
        return True


class MockTimeline:
    def __init__(
        self,
        name: str,
        fps: float,
        project: "MockProject",
        start_tc: str = "00:00:00:00",
    ) -> None:
        self._name = name
        self._fps = float(fps)
        self._project = project
        self._use_custom_settings = False
        self._start_tc = start_tc
        self._curr_tc = start_tc
        self._tracks: Dict[str, List[List[MockTimelineItem]]] = {
            "video": [[]],
            "audio": [[]],
        }
        self._next_link_group_id = 1

    def _alloc_link_group_id(self) -> int:
        gid = self._next_link_group_id
        self._next_link_group_id += 1
        return gid

    def GetName(self) -> str:
        return self._name

    def SetName(self, name: str) -> bool:
        # Refuse duplicate name in same project
        for t in self._project._timelines:
            if t is not self and t._name == name:
                return False
        self._name = name
        return True

    def GetSetting(self, key: str) -> Any:
        if key == "timelineFrameRate":
            return self._fps
        if key == "useCustomSettings":
            return "1" if self._use_custom_settings else "0"
        return ""

    def SetSetting(self, key: str, value: str) -> bool:
        if key == "useCustomSettings":
            self._use_custom_settings = str(value) == "1"
            return True
        if key == "timelineFrameRate":
            if not self._use_custom_settings:
                return False
            try:
                val = float(value)
            except (TypeError, ValueError):
                return False
            # Match Probe E4: integer FPS changes succeed; NTSC strings on non-NTSC project fail unless exact match
            if abs(val - round(val)) > 1e-6 and abs(val - self._project.fps) > 1e-6:
                return False
            self._fps = val
            return True
        return False

    def GetStartTimecode(self) -> str:
        return self._start_tc

    def SetStartTimecode(self, tc: str) -> bool:
        self._start_tc = tc
        self._curr_tc = tc
        return True

    def GetCurrentTimecode(self) -> str:
        return self._curr_tc

    def SetCurrentTimecode(self, tc: str) -> bool:
        self._curr_tc = tc
        return True

    def GetTrackCount(self, track_type: str) -> int:
        return len(self._tracks.get(track_type, []))

    def AddTrack(self, track_type: str) -> bool:
        if track_type not in self._tracks:
            return False
        self._tracks[track_type].append([])
        return True

    def GetItemListInTrack(self, track_type: str, track_index: int) -> List[MockTimelineItem]:
        tracks = self._tracks.get(track_type, [])
        if track_index < 1 or track_index > len(tracks):
            return []
        return sorted(tracks[track_index - 1], key=lambda it: it._start)

    def _ensure_track(self, track_type: str, track_index: int) -> None:
        while self.GetTrackCount(track_type) < track_index:
            self.AddTrack(track_type)

    def _has_overlap(self, track_type: str, track_index: int, start: float, end: float) -> bool:
        for it in self.GetItemListInTrack(track_type, track_index):
            if it._start < end and (it._start + it._dur) > start:
                return True
        return False

    def _place_with_overwrite(self, item: MockTimelineItem) -> None:
        self._ensure_track(item.track_type, item.track_index)
        new_s = item._start
        new_e = item._start + item._dur
        track = self._tracks[item.track_type][item.track_index - 1]

        # Match empirically measured Resolve behavior: if an existing clip covers new_s
        # (ex_s <= new_s < ex_e), Resolve preserves the existing clip and trims the
        # incoming clip's left edge forward to ex_e.
        for ex in sorted(track, key=lambda it: it._start):
            ex_s = ex._start
            ex_e = ex._start + ex._dur
            if ex_s <= new_s < ex_e:
                delta = ex_e - new_s
                new_s = ex_e
                item._start = new_s
                item._dur -= delta
                item._left_offset += delta
                if item._dur <= 0:
                    return
                new_e = new_s + item._dur

        updated: List[MockTimelineItem] = []

        for ex in track:
            ex_s = ex._start
            ex_e = ex._start + ex._dur
            # No overlap
            if ex_e <= new_s or ex_s >= new_e:
                updated.append(ex)
                continue
            # Right remnant
            if ex_e > new_e:
                delta = new_e - ex_s
                right = MockTimelineItem(
                    mpi=ex._mpi,
                    track_type=ex.track_type,
                    track_index=ex.track_index,
                    start_frame=new_e,
                    dur_frames=ex_e - new_e,
                    left_offset_tl=ex._left_offset + delta,
                    timeline=self,
                    audio_mapping=ex._audio_mapping,
                    link_group_id=ex._link_group_id,
                )
                right._color = ex._color
                updated.append(right)

        updated.append(item)
        updated.sort(key=lambda it: it._start)
        self._tracks[item.track_type][item.track_index - 1] = updated

    def SetClipsLinked(self, items: List[MockTimelineItem], linked: bool) -> bool:
        if not items:
            return True
        if not linked:
            for it in items:
                it._link_group_id = None
            return True
        if len(items) < 2:
            return True
        gid = self._alloc_link_group_id()
        for it in items:
            it._link_group_id = gid
        return True

    def DeleteClips(self, items: List[MockTimelineItem], _ripple: bool = False) -> bool:
        target_ids = {id(it) for it in items}
        # Also remove linked peers if linked (Resolve deletes linked clips unless unlinked first)
        linked_gids = {it._link_group_id for it in items if it._link_group_id is not None}
        for tt in ("video", "audio"):
            for idx in range(len(self._tracks[tt])):
                self._tracks[tt][idx] = [
                    it for it in self._tracks[tt][idx]
                    if id(it) not in target_ids and (it._link_group_id is None or it._link_group_id not in linked_gids)
                ]
        return True

    def DuplicateTimeline(self) -> "MockTimeline":
        dup = MockTimeline(f"{self._name} Copy", self._fps, self._project, self._start_tc)
        dup._use_custom_settings = self._use_custom_settings
        dup._curr_tc = self._curr_tc
        dup._next_link_group_id = self._next_link_group_id
        dup._tracks = {"video": [], "audio": []}
        for tt in ("video", "audio"):
            for tr in self._tracks[tt]:
                new_tr = []
                for it in tr:
                    cloned = MockTimelineItem(
                        mpi=it._mpi,
                        track_type=it.track_type,
                        track_index=it.track_index,
                        start_frame=it._start,
                        dur_frames=it._dur,
                        left_offset_tl=it._left_offset,
                        timeline=dup,
                        audio_mapping=it._audio_mapping,
                        link_group_id=it._link_group_id,
                    )
                    cloned._color = it._color
                    new_tr.append(cloned)
                dup._tracks[tt].append(new_tr)
        self._project._timelines.append(dup)
        return dup

    def CreateCompoundClip(self, items: List[MockTimelineItem], clip_info: Optional[Dict[str, Any]] = None) -> None:
        """
        Matches Resolve behavior (Probe E2):
        Creates a Compound MPI + replaces items on timeline with linked V+A Stack items,
        and returns None.
        """
        if not items:
            return None
        name = (clip_info or {}).get("name") or "Compound Clip"
        min_start = min(it._start for it in items)
        max_end = max(it._start + it._dur for it in items)
        total_dur = max(1, int(round(max_end - min_start)))

        # Build nested OTIO tracks for audio items inside the compound clip
        nested_audio_children: List[Dict[str, Any]] = []
        audio_items = sorted([it for it in items if it.track_type == "audio"], key=lambda x: (x.track_index, x._start))
        for a_it in audio_items:
            mpi = a_it._mpi
            src_fps = mpi.exact_fps
            src_start_sec = a_it._left_offset / self._fps
            dur_sec = a_it._dur / self._fps
            ch_idx = 1
            if a_it._audio_mapping:
                try:
                    m = json.loads(a_it._audio_mapping)
                    tm = m.get("track_mapping", {})
                    if tm:
                        first_k = next(iter(tm))
                        ch_idx = tm[first_k].get("channel_idx", [1])[0]
                except Exception:
                    pass
            nested_audio_children.append({
                "OTIO_SCHEMA": "Clip.2",
                "name": mpi.GetName(),
                "media_references": {
                    "DEFAULT_MEDIA": {
                        "OTIO_SCHEMA": "ExternalReference.1",
                        "target_url": f"file://{mpi.file_path}",
                        "available_range": {
                            "OTIO_SCHEMA": "TimeRange.1",
                            "start_time": {"OTIO_SCHEMA": "RationalTime.1", "rate": src_fps, "value": 0.0},
                            "duration": {"OTIO_SCHEMA": "RationalTime.1", "rate": src_fps, "value": float(mpi.total_frames or 10000)},
                        },
                    }
                },
                "active_media_reference_key": "DEFAULT_MEDIA",
                "source_range": {
                    "OTIO_SCHEMA": "TimeRange.1",
                    "start_time": {"OTIO_SCHEMA": "RationalTime.1", "rate": src_fps, "value": src_start_sec * src_fps},
                    "duration": {"OTIO_SCHEMA": "RationalTime.1", "rate": src_fps, "value": dur_sec * src_fps},
                },
                "metadata": {
                    "Resolve_OTIO": {
                        "AudioMapping": json.dumps({
                            "track_mapping": {"1": {"channel_idx": [ch_idx], "type": "mono", "mute": False}}
                        })
                    }
                },
            })

        nested_tracks = [{
            "OTIO_SCHEMA": "Track.1",
            "kind": "Audio",
            "name": "Audio 1",
            "children": nested_audio_children,
        }]

        cc_mpi = MockMediaPoolItem(
            file_path="",
            fps=self._fps,
            total_frames=total_dur,
            audio_streams=[2],
            clip_type="Compound",
            name=name,
            nested_otio_tracks=nested_tracks,
        )

        # Remove original items directly without link cascade
        id_set = {id(it) for it in items}
        for tt in ("video", "audio"):
            for idx in range(len(self._tracks[tt])):
                self._tracks[tt][idx] = [it for it in self._tracks[tt][idx] if id(it) not in id_set]

        gid = self._alloc_link_group_id()
        v_cc = MockTimelineItem(cc_mpi, "video", 1, min_start, total_dur, 0.0, self, link_group_id=gid)
        a_cc = MockTimelineItem(cc_mpi, "audio", 1, min_start, total_dur, 0.0, self, link_group_id=gid)
        self._place_with_overwrite(v_cc)
        self._place_with_overwrite(a_cc)
        return None

    def Export(self, file_path: str, export_type: Any = "EXPORT_OTIO") -> bool:
        if export_type != "EXPORT_OTIO":
            return False
        global_start_frames = float(_tc_to_frames(self._start_tc, self._fps))
        tracks_children: List[Dict[str, Any]] = []

        for tt, kind_name in [("video", "Video"), ("audio", "Audio")]:
            for idx in range(1, self.GetTrackCount(tt) + 1):
                items = self.GetItemListInTrack(tt, idx)
                children: List[Dict[str, Any]] = []
                cursor = global_start_frames
                for it in items:
                    if it._start > cursor + 1e-6:
                        children.append({
                            "OTIO_SCHEMA": "Gap.1",
                            "name": "",
                            "source_range": {
                                "OTIO_SCHEMA": "TimeRange.1",
                                "start_time": {"OTIO_SCHEMA": "RationalTime.1", "rate": self._fps, "value": 0.0},
                                "duration": {"OTIO_SCHEMA": "RationalTime.1", "rate": self._fps, "value": float(it._start - cursor)},
                            },
                        })
                    resolve_meta: Dict[str, Any] = {}
                    if it._link_group_id is not None:
                        resolve_meta["Link Group ID"] = it._link_group_id
                    if it._audio_mapping:
                        resolve_meta["AudioMapping"] = it._audio_mapping

                    mpi = it._mpi
                    if mpi.clip_type == "Compound":
                        resolve_meta["Sequence Type"] = "Compound Clip"
                        resolve_meta["Sequence Fps"] = self._fps
                        children.append({
                            "OTIO_SCHEMA": "Stack.1",
                            "name": mpi.GetName(),
                            "source_range": {
                                "OTIO_SCHEMA": "TimeRange.1",
                                "start_time": {"OTIO_SCHEMA": "RationalTime.1", "rate": self._fps, "value": float(it._left_offset)},
                                "duration": {"OTIO_SCHEMA": "RationalTime.1", "rate": self._fps, "value": float(it._dur)},
                            },
                            "children": mpi.nested_otio_tracks or [],
                            "metadata": {"Resolve_OTIO": resolve_meta},
                        })
                    else:
                        children.append({
                            "OTIO_SCHEMA": "Clip.2",
                            "name": mpi.GetName(),
                            "source_range": {
                                "OTIO_SCHEMA": "TimeRange.1",
                                "start_time": {"OTIO_SCHEMA": "RationalTime.1", "rate": self._fps, "value": float(it._left_offset)},
                                "duration": {"OTIO_SCHEMA": "RationalTime.1", "rate": self._fps, "value": float(it._dur)},
                            },
                            "metadata": {"Resolve_OTIO": resolve_meta},
                        })
                    cursor = it._start + it._dur

                tracks_children.append({
                    "OTIO_SCHEMA": "Track.1",
                    "kind": kind_name,
                    "name": f"{kind_name} {idx}",
                    "children": children,
                })

        otio_doc = {
            "OTIO_SCHEMA": "Timeline.1",
            "name": self._name,
            "global_start_time": {
                "OTIO_SCHEMA": "RationalTime.1",
                "rate": self._fps,
                "value": global_start_frames,
            },
            "tracks": {
                "OTIO_SCHEMA": "Stack.1",
                "children": tracks_children,
            },
        }
        with open(file_path, "w", encoding="utf-8") as f:
            json.dump(otio_doc, f, indent=2)
        return True


class MockMediaPool:
    def __init__(self, project: "MockProject") -> None:
        self._project = project

    def CreateEmptyTimeline(self, name: str) -> Optional[MockTimeline]:
        for t in self._project._timelines:
            if t._name == name:
                return None
        tl = MockTimeline(name=name, fps=self._project.fps, project=self._project)
        self._project._timelines.append(tl)
        self._project._current_timeline = tl
        return tl

    def DeleteTimelines(self, timelines: List[MockTimeline]) -> bool:
        del_ids = {id(t) for t in timelines}
        self._project._timelines = [t for t in self._project._timelines if id(t) not in del_ids]
        if self._project._current_timeline and id(self._project._current_timeline) in del_ids:
            self._project._current_timeline = self._project._timelines[0] if self._project._timelines else None
        return True

    def AppendToTimeline(self, clip_infos: List[Dict[str, Any]]) -> List[MockTimelineItem]:
        tl = self._project.GetCurrentTimeline()
        if not tl:
            return []

        created_items: List[MockTimelineItem] = []
        tl_fps = float(tl.GetSetting("timelineFrameRate"))

        for ci in clip_infos:
            mpi: Optional[MockMediaPoolItem] = ci.get("mediaPoolItem")
            if mpi is None:
                continue

            src_fps = mpi.exact_fps if mpi.clip_type != "Audio" else tl_fps
            sf = _round_half_up(float(ci.get("startFrame", 0.0)))
            ef = _round_half_up(float(ci.get("endFrame", 0.0)))
            if mpi.total_frames is not None:
                ef = min(ef, mpi.total_frames)
            if ef <= sf:
                continue

            rf = float(_round_half_up(float(ci.get("recordFrame", 0.0))))
            tl_dur = float(max(1, int(math.floor((ef - sf) * tl_fps / src_fps + 1e-9))))
            left_off_tl = float(sf) * (tl_fps / src_fps)

            mt = ci.get("mediaType")
            ti = int(ci.get("trackIndex", 1))

            if mt == 1:
                # Video only
                if "Video" not in mpi.clip_type and mpi.clip_type != "Compound":
                    continue
                v_item = MockTimelineItem(mpi, "video", ti, rf, tl_dur, left_off_tl, tl)
                tl._place_with_overwrite(v_item)
                created_items.append(v_item)

            elif mt == 2:
                # Audio only
                if not mpi.audio_streams:
                    continue
                num_streams = len(mpi.audio_streams)
                max_audio_tracks = tl.GetTrackCount("audio")
                # Resolve only spills onto existing audio tracks (does not auto-create tracks during AppendToTimeline).
                placed_offsets = [offset for offset in range(num_streams) if (ti + offset) <= max_audio_tracks]
                if not placed_offsets:
                    continue
                # Check spillover collision on tracks ti+1 ..
                collision = False
                for offset in placed_offsets:
                    if offset > 0 and tl._has_overlap("audio", ti + offset, rf, rf + tl_dur):
                        collision = True
                        break
                if collision:
                    continue

                gid = tl._alloc_link_group_id() if len(placed_offsets) > 1 else None
                primary_item: Optional[MockTimelineItem] = None
                ch_cursor = 1
                for offset, ch_count in enumerate(mpi.audio_streams):
                    target_tr = ti + offset
                    ch_list = list(range(ch_cursor, ch_cursor + ch_count))
                    ch_cursor += ch_count
                    if target_tr > max_audio_tracks:
                        continue
                    mapping = json.dumps({
                        "embedded_audio_channels": sum(mpi.audio_streams),
                        "linked_audio": {},
                        "track_mapping": {
                            "1": {
                                "channel_idx": ch_list,
                                "mute": False,
                                "type": "mono" if ch_count == 1 else "stereo",
                            }
                        },
                    })
                    a_item = MockTimelineItem(
                        mpi, "audio", target_tr, rf, tl_dur, left_off_tl, tl,
                        audio_mapping=mapping,
                        link_group_id=gid,
                    )
                    tl._place_with_overwrite(a_item)
                    if offset == 0:
                        primary_item = a_item
                if primary_item is not None:
                    created_items.append(primary_item)

            else:
                # Combined auto-linked (mediaType omitted)
                has_video = "Video" in mpi.clip_type or mpi.clip_type == "Compound"
                streams = mpi.audio_streams or []
                max_audio_tracks = tl.GetTrackCount("audio")
                placed_audio_count = sum(1 for offset in range(len(streams)) if (1 + offset) <= max_audio_tracks)
                gid = tl._alloc_link_group_id() if (has_video and placed_audio_count > 0) or placed_audio_count > 1 else None
                primary_ret: Optional[MockTimelineItem] = None

                if has_video:
                    v_item = MockTimelineItem(mpi, "video", ti, rf, tl_dur, left_off_tl, tl, link_group_id=gid)
                    tl._place_with_overwrite(v_item)
                    primary_ret = v_item

                ch_cursor = 1
                for offset, ch_count in enumerate(streams):
                    target_tr = 1 + offset
                    ch_list = list(range(ch_cursor, ch_cursor + ch_count))
                    ch_cursor += ch_count
                    if target_tr > max_audio_tracks:
                        continue
                    mapping = json.dumps({
                        "embedded_audio_channels": sum(streams),
                        "linked_audio": {},
                        "track_mapping": {
                            "1": {
                                "channel_idx": ch_list,
                                "mute": False,
                                "type": "mono" if ch_count == 1 else "stereo",
                            }
                        },
                    })
                    a_item = MockTimelineItem(
                        mpi, "audio", target_tr, rf, tl_dur, left_off_tl, tl,
                        audio_mapping=mapping,
                        link_group_id=gid,
                    )
                    tl._place_with_overwrite(a_item)
                    if primary_ret is None and offset == 0:
                        primary_ret = a_item

                if primary_ret is not None:
                    created_items.append(primary_ret)

        return created_items


class MockProject:
    def __init__(self, name: str = "Mock Project", fps: float = 25.0) -> None:
        self._name = name
        self.fps = float(fps)
        self._timelines: List[MockTimeline] = []
        self._current_timeline: Optional[MockTimeline] = None
        self._media_pool = MockMediaPool(self)

    def GetName(self) -> str:
        return self._name

    def GetSetting(self, key: str) -> Any:
        if key == "timelineFrameRate":
            return self.fps
        return ""

    def GetMediaPool(self) -> MockMediaPool:
        return self._media_pool

    def GetTimelineCount(self) -> int:
        return len(self._timelines)

    def GetTimelineByIndex(self, index: int) -> Optional[MockTimeline]:
        if 1 <= index <= len(self._timelines):
            return self._timelines[index - 1]
        return None

    def GetCurrentTimeline(self) -> Optional[MockTimeline]:
        return self._current_timeline

    def SetCurrentTimeline(self, tl: MockTimeline) -> bool:
        if tl in self._timelines:
            self._current_timeline = tl
            return True
        return False


class MockProjectManager:
    def __init__(self, project: MockProject) -> None:
        self._project = project

    def GetCurrentProject(self) -> MockProject:
        return self._project


class MockResolve:
    EXPORT_OTIO = "EXPORT_OTIO"

    def __init__(self, project_name: str = "Mock Project", project_fps: float = 25.0) -> None:
        self._project = MockProject(name=project_name, fps=project_fps)
        self._pm = MockProjectManager(self._project)

    def GetVersionString(self) -> str:
        return "21.1.0.14-mock"

    def GetProjectManager(self) -> MockProjectManager:
        return self._pm

    def GetCurrentPage(self) -> str:
        return "edit"

    def OpenPage(self, page: str) -> bool:
        return True
