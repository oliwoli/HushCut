#!/usr/bin/env python3
"""
Shared test helpers for HushCut E2E tests (both MockResolve and live DaVinci Resolve):
- Exact Python mirror of Go's CalculateAndStoreEditsForTimeline / CreateEditsWithOptionalSilence
- HushCut.py runner harness (no-op Go HTTP callbacks)
- Strict timeline auditor (0-frame tolerance, link integrity, V/A alignment, Violet color check)
"""

from __future__ import annotations

import json
import math
import os
import sys
import tempfile
from typing import Any, Dict, List, Optional, Tuple

TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
BACKEND_DIR = os.path.dirname(TESTS_DIR)
SRC_DIR = os.path.join(BACKEND_DIR, "src")
if SRC_DIR not in sys.path:
    sys.path.insert(0, SRC_DIR)

import HushCut  # type: ignore


def go_round(f: float) -> int:
    if f >= 0:
        return int(math.floor(f + 0.5))
    return -int(math.floor(-f + 0.5))


def source_frames_for_tl_dur(tl_dur: int, source_fps: float, timeline_fps: float) -> int:
    if tl_dur <= 0:
        return 0
    n = int(math.ceil(float(tl_dur) * source_fps / timeline_fps - 1e-9))
    return max(1, n)


def deliverable_timeline_duration(src_dur: int, source_fps: float, timeline_fps: float) -> int:
    if src_dur <= 0:
        return 0
    n = int(math.floor(float(src_dur) * timeline_fps / source_fps + 1e-9))
    return max(1, n)


def merge_intervals(intervals: List[Dict[str, float]]) -> List[Dict[str, float]]:
    eps = 1e-9
    if not intervals:
        return []
    sorted_iv = sorted(intervals, key=lambda x: x["start"])
    merged = [dict(sorted_iv[0])]
    for nxt in sorted_iv[1:]:
        cur = merged[-1]
        if nxt["start"] <= cur["end"] + eps:
            cur["end"] = max(cur["end"], nxt["end"])
        else:
            merged.append(dict(nxt))
    return merged


def create_edits_with_optional_silence_go(
    clip_data: Dict[str, float],
    silences: List[Dict[str, float]],
    source_fps: float,
    timeline_fps: float,
    keep_silence_segments: bool,
) -> List[Dict[str, Any]]:
    eps = 1e-9
    frame_rate_ratio = timeline_fps / source_fps
    clip_start_int = go_round(clip_data["start_frame"])
    clip_src_start_int = go_round(clip_data["source_start_frame"])
    clip_src_end_int = go_round(clip_data["source_end_frame"])

    relevant = []
    for s in silences:
        if s["start"] < clip_data["source_end_frame"] + eps and s["end"] > clip_data["source_start_frame"] - eps:
            start = max(clip_data["source_start_frame"], s["start"])
            end = min(clip_data["source_end_frame"], s["end"])
            if end > start + eps:
                relevant.append({"start": start, "end": end})
    merged = merge_intervals(relevant)

    if not merged:
        tl_start = go_round(clip_data["start_frame"])
        tl_end = go_round(clip_data["end_frame"])
        tl_dur = tl_end - tl_start
        if tl_dur <= 0:
            return []
        min_src = source_frames_for_tl_dur(tl_dur, source_fps, timeline_fps)
        src_end = clip_src_end_int
        if src_end - clip_src_start_int < min_src or deliverable_timeline_duration(src_end - clip_src_start_int, source_fps, timeline_fps) > tl_dur:
            src_end = clip_src_start_int + min_src
        return [{
            "source_start_frame": float(clip_src_start_int),
            "source_end_frame": float(src_end),
            "start_frame": float(tl_start),
            "end_frame": float(tl_end),
            "enabled": True,
        }]

    edits: List[Dict[str, Any]] = []
    source_cursor_f = clip_data["source_start_frame"]
    timeline_cursor_f = clip_data["start_frame"]

    def emit_edit(src_start: float, src_end: float, tl_start: int, tl_end: int, enabled: bool) -> None:
        tl_dur_frames = tl_end - tl_start
        if tl_dur_frames <= 0:
            return
        src_start_int = max(clip_src_start_int, go_round(src_start))
        if src_start_int >= clip_src_end_int:
            return
        min_src = source_frames_for_tl_dur(tl_dur_frames, source_fps, timeline_fps)
        src_end_int = src_start_int + min_src
        if src_end_int > clip_src_end_int:
            src_end_int = clip_src_end_int
            avail_src = src_end_int - src_start_int
            if avail_src <= 0:
                return
            tl_end = tl_start + deliverable_timeline_duration(avail_src, source_fps, timeline_fps)
        else:
            delivered_tl = deliverable_timeline_duration(src_end_int - src_start_int, source_fps, timeline_fps)
            if delivered_tl != tl_dur_frames and not keep_silence_segments:
                tl_end = tl_start + delivered_tl
        if tl_end <= tl_start or src_end_int <= src_start_int:
            return
        edits.append({
            "source_start_frame": float(src_start_int),
            "source_end_frame": float(src_end_int),
            "start_frame": float(tl_start),
            "end_frame": float(tl_end),
            "enabled": enabled,
        })

    for sil in merged:
        sound_src_dur = sil["start"] - source_cursor_f
        if sound_src_dur > eps:
            sound_tl_dur = sound_src_dur * frame_rate_ratio
            start_frame = go_round(timeline_cursor_f)
            next_clip_start = go_round(timeline_cursor_f + sound_tl_dur)
            dur_frames = next_clip_start - start_frame
            end_frame = start_frame + dur_frames
            if dur_frames > 0:
                tl_round_off = float(start_frame) - timeline_cursor_f
                src_round_off = tl_round_off / frame_rate_ratio
                source_start = source_cursor_f + src_round_off
                source_end = min(sil["start"], clip_data["source_end_frame"])
                emit_edit(source_start, source_end, start_frame, end_frame, True)
            timeline_cursor_f += sound_tl_dur

        silence_src_dur = sil["end"] - sil["start"]
        if silence_src_dur > eps and keep_silence_segments:
            silence_tl_dur = silence_src_dur * frame_rate_ratio
            start_frame = go_round(timeline_cursor_f)
            next_clip_start = go_round(timeline_cursor_f + silence_tl_dur)
            dur_frames = next_clip_start - start_frame
            end_frame = start_frame + dur_frames
            if dur_frames > 0:
                tl_round_off = float(start_frame) - timeline_cursor_f
                src_round_off = tl_round_off / frame_rate_ratio
                source_start = sil["start"] + src_round_off
                source_end = sil["end"]
                emit_edit(source_start, source_end, start_frame, end_frame, False)
            timeline_cursor_f += silence_tl_dur

        source_cursor_f = sil["end"]

    final_sound_src_dur = clip_data["source_end_frame"] - source_cursor_f
    if final_sound_src_dur > eps:
        start_frame = go_round(timeline_cursor_f)
        if keep_silence_segments:
            end_frame = go_round(clip_data["end_frame"])
        else:
            final_tl_dur = final_sound_src_dur * frame_rate_ratio
            end_frame = go_round(timeline_cursor_f + final_tl_dur)
        if end_frame > start_frame:
            tl_round_off = float(start_frame) - timeline_cursor_f
            src_round_off = tl_round_off / frame_rate_ratio
            source_start = source_cursor_f + src_round_off
            source_end = clip_data["source_end_frame"]
            emit_edit(source_start, source_end, start_frame, end_frame, True)

    if keep_silence_segments:
        if edits:
            def recompute_src_start(idx: int) -> None:
                tl_offset = int(edits[idx]["start_frame"]) - clip_start_int
                src_start = clip_src_start_int + go_round(float(tl_offset) * source_fps / timeline_fps)
                if src_start < clip_src_start_int:
                    src_start = clip_src_start_int
                if src_start > clip_src_end_int - 1:
                    src_start = clip_src_end_int - 1
                edits[idx]["source_start_frame"] = float(src_start)

            for i in range(len(edits)):
                recompute_src_start(i)

            i = 0
            while i < len(edits) - 1:
                edits[i]["end_frame"] = edits[i + 1]["start_frame"]
                tl_dur = int(edits[i]["end_frame"] - edits[i]["start_frame"])
                if tl_dur <= 0:
                    del edits[i]
                    if i > 0 and i < len(edits):
                        edits[i]["start_frame"] = edits[i - 1]["end_frame"]
                        recompute_src_start(i)
                    continue
                min_src = source_frames_for_tl_dur(tl_dur, source_fps, timeline_fps)
                cur_src_start = int(edits[i]["source_start_frame"])
                next_src_start = int(edits[i + 1]["source_start_frame"])
                src_end = next_src_start
                if src_end - cur_src_start < min_src or deliverable_timeline_duration(src_end - cur_src_start, source_fps, timeline_fps) > tl_dur:
                    src_end = cur_src_start + min_src
                if src_end > clip_src_end_int:
                    src_end = clip_src_end_int
                if src_end <= cur_src_start:
                    del edits[i]
                    if i > 0 and i < len(edits):
                        edits[i]["start_frame"] = edits[i - 1]["end_frame"]
                        recompute_src_start(i)
                    continue
                delivered = deliverable_timeline_duration(src_end - cur_src_start, source_fps, timeline_fps)
                if delivered != tl_dur:
                    if delivered > tl_dur and src_end - 1 > cur_src_start:
                        d2 = deliverable_timeline_duration(src_end - 1 - cur_src_start, source_fps, timeline_fps)
                        if d2 > 0 and d2 <= tl_dur:
                            src_end -= 1
                            delivered = d2
                    edits[i]["end_frame"] = edits[i]["start_frame"] + float(delivered)
                    edits[i + 1]["start_frame"] = edits[i]["end_frame"]
                    if edits[i + 1]["start_frame"] < edits[i + 1]["end_frame"]:
                        recompute_src_start(i + 1)
                    elif i + 1 == len(edits) - 1:
                        edits[i]["source_end_frame"] = float(src_end)
                        edits = edits[: i + 1]
                        break
                    else:
                        edits[i + 2]["start_frame"] = edits[i]["end_frame"]
                        del edits[i + 1]
                        recompute_src_start(i + 1)
                        edits[i]["source_end_frame"] = float(src_end)
                        i += 1
                        continue
                edits[i]["source_end_frame"] = float(src_end)
                i += 1

            if edits:
                last = edits[-1]
                last_tl = int(last["end_frame"] - last["start_frame"])
                if last_tl > 0:
                    last_src_start = int(last["source_start_frame"])
                    min_src = source_frames_for_tl_dur(last_tl, source_fps, timeline_fps)
                    last_src_end = clip_src_end_int
                    avail = last_src_end - last_src_start
                    if avail > min_src or (avail > 0 and deliverable_timeline_duration(avail, source_fps, timeline_fps) > last_tl):
                        cand_end = last_src_start + min_src
                        if cand_end <= clip_src_end_int:
                            last_src_end = cand_end
                    avail = last_src_end - last_src_start
                    if avail > 0:
                        max_tl = deliverable_timeline_duration(avail, source_fps, timeline_fps)
                        if max_tl > last_tl and avail > 1:
                            d2 = deliverable_timeline_duration(avail - 1, source_fps, timeline_fps)
                            if d2 > 0 and d2 <= last_tl:
                                last_src_end -= 1
                                max_tl = d2
                        last["source_end_frame"] = float(last_src_end)
                        last["end_frame"] = last["start_frame"] + float(max_tl)
            edits = [
                e for e in edits
                if e["end_frame"] > e["start_frame"] and e["source_end_frame"] > e["source_start_frame"]
            ]
    else:
        cursor = go_round(clip_data["start_frame"])
        filtered_edits: List[Dict[str, Any]] = []
        for e in edits:
            src_dur = int(e["source_end_frame"] - e["source_start_frame"])
            if src_dur <= 0:
                continue
            tl_dur = deliverable_timeline_duration(src_dur, source_fps, timeline_fps)
            if tl_dur <= 0:
                continue
            e["start_frame"] = float(cursor)
            e["end_frame"] = float(cursor + tl_dur)
            cursor += tl_dur
            filtered_edits.append(e)
        edits = filtered_edits

    return edits


def simulate_go_calculate_edits(
    pd: Dict[str, Any],
    keep_silence_segments: bool,
    all_clip_silences_sec: Dict[str, List[Dict[str, float]]],
) -> Dict[str, Any]:
    pd_copy = json.loads(json.dumps(pd, default=lambda _: None))
    eps = 1e-9
    timeline_fps = pd_copy["timeline"]["fps"]
    for item in pd_copy["timeline"]["audio_track_items"]:
        item_fps = item.get("source_fps") or timeline_fps
        if item_fps <= eps:
            item_fps = timeline_fps
        src_to_tl_ratio = item_fps / timeline_fps
        item_id = item["id"]
        if item_id not in all_clip_silences_sec:
            if not item.get("edit_instructions"):
                tl_start = go_round(item["start_frame"])
                tl_end = go_round(item["end_frame"])
                tl_dur = max(0, tl_end - tl_start)
                if tl_dur > 0:
                    src_start = go_round(item["source_start_frame"] * src_to_tl_ratio)
                    raw_src_end = go_round(item["source_end_frame"] * src_to_tl_ratio)
                    min_src = source_frames_for_tl_dur(tl_dur, item_fps, timeline_fps)
                    src_end = raw_src_end
                    if src_end - src_start < min_src or deliverable_timeline_duration(src_end - src_start, item_fps, timeline_fps) > tl_dur:
                        src_end = src_start + min_src
                    item["edit_instructions"] = [{
                        "source_start_frame": float(src_start),
                        "source_end_frame": float(src_end),
                        "start_frame": float(tl_start),
                        "end_frame": float(tl_end),
                        "enabled": True,
                    }]
            continue

        frame_based_silences = []
        for s in all_clip_silences_sec[item_id]:
            sf = s["start"] * item_fps
            ef = s["end"] * item_fps
            if ef > sf + eps:
                frame_based_silences.append({"start": sf, "end": ef})

        clip_data_item = {
            "source_start_frame": item["source_start_frame"] * src_to_tl_ratio,
            "source_end_frame": item["source_end_frame"] * src_to_tl_ratio,
            "start_frame": item["start_frame"],
            "end_frame": item["end_frame"],
        }
        item["edit_instructions"] = create_edits_with_optional_silence_go(
            clip_data_item, frame_based_silences, item_fps, timeline_fps, keep_silence_segments
        )
    return pd_copy


def setup_hushcut_for_resolve(resolve_obj: Any, proj: Any, tl: Any, logs: Optional[List[str]] = None) -> None:
    HushCut.RESOLVE = resolve_obj
    HushCut.PROJECT = proj
    HushCut.TIMELINE = tl
    HushCut.MEDIA_POOL = proj.GetMediaPool()
    HushCut.PROJECT_DATA = None
    HushCut.created_timelines = {}
    if logs is None:
        logs = []
    HushCut.send_message_to_go = lambda msg_type, payload, task_id=None: logs.append(f"{msg_type}:{payload}") or True
    HushCut.send_result_with_alert = lambda title, msg, task_id="", sev="error": logs.append(f"ALERT:{title}:{msg}")
    HushCut.send_progress_update = lambda task_id, progress, message="": None
    HushCut.TRACKER._report_progress = lambda message, important=False: None


def run_hushcut_pipeline(
    resolve_obj: Any,
    proj: Any,
    tl: Any,
    silences_by_audio_selector: Any,
    keep_silence: bool = False,
    create_new_timeline: bool = True,
    new_timeline_prefix: Optional[str] = None,
    override_pd_mutator: Any = None,
) -> Tuple[Any, Dict[str, Any]]:
    """
    Runs full sync -> Go edit calculation -> unify -> append_and_link_timeline_items.
    `silences_by_audio_selector` can be a callable(audio_items, tl_fps) -> dict[id, silences]
    or a dict[id, silences].
    """
    logs: List[str] = []
    setup_hushcut_for_resolve(resolve_obj, proj, tl, logs)

    ok, err = HushCut.get_project_data(proj, tl)
    if not ok:
        raise RuntimeError(f"get_project_data failed: {err}")
    assert HushCut.PROJECT_DATA is not None

    with tempfile.NamedTemporaryFile(suffix=".otio", delete=False) as f:
        otio_path = f.name
    try:
        HushCut.export_timeline_to_otio(tl, otio_path)

        # Populate link_group_id into PROJECT_DATA just like Go does on sync
        HushCut.unify_linked_items_in_project_data(otio_path)

        if callable(silences_by_audio_selector):
            silences_map = silences_by_audio_selector(
                HushCut.PROJECT_DATA["timeline"]["audio_track_items"],
                HushCut.PROJECT_DATA["timeline"]["fps"],
            )
        else:
            silences_map = silences_by_audio_selector

        pd_with_edits = simulate_go_calculate_edits(
            HushCut.PROJECT_DATA, keep_silence_segments=keep_silence, all_clip_silences_sec=silences_map
        )
        if override_pd_mutator is not None:
            override_pd_mutator(pd_with_edits)

        HushCut.PROJECT_DATA = HushCut.apply_edits_from_go(HushCut.PROJECT_DATA, pd_with_edits)
        HushCut.unify_linked_items_in_project_data(otio_path)

        if new_timeline_prefix:
            HushCut.PROJECT_DATA["timeline"]["name"] = new_timeline_prefix

        HushCut.append_and_link_timeline_items(create_new_timeline=create_new_timeline, task_id="test")
        if any(l.startswith("ALERT:") for l in logs):
            raise RuntimeError(f"HushCut emitted alert: {[l for l in logs if l.startswith('ALERT:')]}")

        res_tl = proj.GetCurrentTimeline()
        return res_tl, HushCut.PROJECT_DATA
    finally:
        if os.path.exists(otio_path):
            os.remove(otio_path)


def strict_audit_timeline(tl: Any, pd: Dict[str, Any], keep_silence: bool) -> Dict[str, Any]:
    """
    Strictly verifies every clip on `tl` against `pd` with 0-frame tolerance.
    Returns summary dict; raises AssertionError on any mismatch if called via assert_strict_audit.
    """
    tl_fps = float(tl.GetSetting("timelineFrameRate"))

    exp_by_track: Dict[Tuple[str, int], List[Dict[str, Any]]] = {}
    for tt, key in [("video", "video_track_items"), ("audio", "audio_track_items")]:
        for item in pd["timeline"][key]:
            src_fps = item.get("source_fps") or tl_fps
            if item.get("type") == "Compound":
                src_fps = tl_fps
            edits = item.get("edit_instructions") or []
            if not edits:
                # Unlinked uncut items on new timelines get materialized in _append_clips_to_timeline
                edits = [{
                    "start_frame": item["start_frame"],
                    "end_frame": item["end_frame"],
                    "source_start_frame": round(item["source_start_frame"] * (src_fps / tl_fps)),
                    "source_end_frame": round(item["source_end_frame"] * (src_fps / tl_fps)),
                    "enabled": True,
                }]
            for e in edits:
                dur = round(e["end_frame"]) - round(e["start_frame"])
                if dur < 1:
                    continue
                is_audio_only = item.get("source_file_path", "").lower().endswith(".wav") or (
                    item.get("bmd_mpi") is not None and item["bmd_mpi"].GetClipProperty("Type") == "Audio"
                )
                eff_fps = tl_fps if is_audio_only else src_fps
                src_start = round(e["source_start_frame"])
                src_end = round(e["source_end_frame"])
                delivered = deliverable_timeline_duration(src_end - src_start, eff_fps, tl_fps)
                if delivered != dur:
                    # Record as a deliverable duration mismatch in exp entry so errors list catches it
                    exp_deliverable_err = (
                        f"{tt} T{item['track_index']} ({item['name']} @ {round(e['start_frame'])}): "
                        f"deliverable={delivered} != tl_dur={dur} (src=[{src_start}..{src_end}), fps={eff_fps}->{tl_fps})"
                    )
                else:
                    exp_deliverable_err = None
                exp_by_track.setdefault((tt, item["track_index"]), []).append({
                    "start": round(e["start_frame"]),
                    "end": round(e["end_frame"]),
                    "dur": dur,
                    "src_start": src_start,
                    "src_end": src_end,
                    "src_fps": src_fps,
                    "link_group_id": item.get("link_group_id"),
                    "enabled": e.get("enabled", True),
                    "name": item["name"],
                    "is_audio_only": is_audio_only,
                    "deliverable_err": exp_deliverable_err,
                })

    errors: List[str] = []
    for exps_list in exp_by_track.values():
        for ex in exps_list:
            if ex.get("deliverable_err"):
                errors.append(ex["deliverable_err"])
    total_v = 0
    total_a = 0

    # Index all items on timeline by uid and check counts + exact placement
    all_actual_by_uid: Dict[str, Tuple[str, int, Any]] = {}
    for tt in ("video", "audio"):
        for tr in range(1, tl.GetTrackCount(tt) + 1):
            acts = tl.GetItemListInTrack(tt, tr) or []
            if tt == "video":
                total_v += len(acts)
            else:
                total_a += len(acts)
            for it in acts:
                all_actual_by_uid[it.GetUniqueId()] = (tt, tr, it)

            exps = sorted(exp_by_track.get((tt, tr), []), key=lambda x: x["start"])
            if len(acts) != len(exps):
                errors.append(f"{tt} T{tr}: count {len(acts)} != expected {len(exps)}")
                continue

            for idx, (act, ex) in enumerate(zip(acts, exps)):
                act_s = act.GetStart(True)
                act_e = act.GetEnd(True)
                act_d = act.GetDuration(True)
                if act_s != ex["start"] or act_e != ex["end"] or act_d != ex["dur"]:
                    errors.append(
                        f"{tt} T{tr}[{idx}] ({ex['name']}): actual ({act_s}..{act_e}, dur={act_d}) "
                        f"!= expected ({ex['start']}..{ex['end']}, dur={ex['dur']})"
                    )
                if keep_silence:
                    want_violet = not ex["enabled"]
                    is_violet = act.GetClipColor() == "Violet"
                    if want_violet != is_violet:
                        errors.append(f"{tt} T{tr}[{idx}] color={act.GetClipColor()!r} != want_violet={want_violet}")

                # Verify LeftOffset matches source_start in timeline domain
                eff_fps = tl_fps if ex["is_audio_only"] else ex["src_fps"]
                expected_lo_tl = ex["src_start"] * (tl_fps / eff_fps)
                if abs(act.GetLeftOffset(True) - expected_lo_tl) > 0.01:
                    errors.append(
                        f"{tt} T{tr}[{idx}] leftOffset={act.GetLeftOffset(True):.4f} != expected={expected_lo_tl:.4f}"
                    )

    # Verify link groups: every linked group in pd has exact matching linked peers on timeline
    # and every unlinked item in pd has 0 linked peers.
    for tt in ("video", "audio"):
        for tr in range(1, tl.GetTrackCount(tt) + 1):
            acts = tl.GetItemListInTrack(tt, tr) or []
            exps = sorted(exp_by_track.get((tt, tr), []), key=lambda x: x["start"])
            if len(acts) != len(exps):
                continue
            for idx, (act, ex) in enumerate(zip(acts, exps)):
                linked = act.GetLinkedItems() or []
                if ex["link_group_id"] is None:
                    if len(linked) != 0:
                        errors.append(f"{tt} T{tr}[{idx}] expected unlinked, got {len(linked)} links")
                else:
                    # Count how many other tracks/items share (link_group_id, start)
                    expected_peers = 0
                    for (ott, otr), oexps in exp_by_track.items():
                        for oex in oexps:
                            if oex["link_group_id"] == ex["link_group_id"] and oex["start"] == ex["start"]:
                                expected_peers += 1
                    expected_peers -= 1  # exclude self
                    if len(linked) != expected_peers:
                        errors.append(
                            f"{tt} T{tr}[{idx}] ({ex['name']} @ {ex['start']}) linked={len(linked)} != expected_peers={expected_peers}"
                        )
                    for peer in linked:
                        if peer.GetStart(True) != act.GetStart(True) or peer.GetDuration(True) != act.GetDuration(True):
                            errors.append(
                                f"{tt} T{tr}[{idx}] linked peer mismatch: self=({act.GetStart(True)},{act.GetDuration(True)}) "
                                f"peer=({peer.GetStart(True)},{peer.GetDuration(True)})"
                            )

    return {
        "timeline_name": tl.GetName(),
        "total_v": total_v,
        "total_a": total_a,
        "errors": errors,
    }
