#!/usr/bin/env python3
"""
Opt-in Live DaVinci Resolve E2E Verification & 1:1 Simulator Parity Suite.

Uses synthetic FFmpeg media (tests/media_gen.py), runs real HushCut.py + Go edit math
against BOTH the live open DaVinci Resolve project AND MockResolve, and asserts 1:1 parity:
- 0 unlinked clips
- 0 dropped video clips
- 0 frame/duration/leftOffset mismatches
- 0 V!=A mismatches
- 0 OTIO 2nd-pass link_group_id errors

All temporary timelines (`_hc_e2e_*`) and MediaPool subfolder (`_hc_e2e_media`)
are deleted in `finally:` and the original timeline (`hushcut-test`) is restored.
"""

from __future__ import annotations

import os
import shutil
import sys
import tempfile
import traceback
from typing import Any, Dict, List, Tuple

TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
BACKEND_DIR = os.path.dirname(TESTS_DIR)
SRC_DIR = os.path.join(BACKEND_DIR, "src")
RESOLVE_MODULES = "/Library/Application Support/Blackmagic Design/DaVinci Resolve/Developer/Scripting/Modules/"

sys.path.insert(0, RESOLVE_MODULES)
sys.path.insert(0, BACKEND_DIR)
sys.path.insert(0, SRC_DIR)

import DaVinciResolveScript as bmd  # type: ignore
import HushCut  # type: ignore
from tests.media_gen import generate_test_media
from tests.mock_resolve import MockMediaPoolItem, MockResolve
from tests.sim_helpers import (
    run_hushcut_pipeline,
    setup_hushcut_for_resolve,
    strict_audit_timeline,
)

PROTECTED_TIMELINES = {
    "Timeline 1",
    "Timeline 1-hc-01",
    "Timeline 1-hc-01-hc-01",
    "Timeline 1-hc-01-hc-02",
    "hushcut-test",
}


def snapshot_for_parity(tl: Any) -> Dict[str, List[Tuple[str, float, float, float, int, str]]]:
    snap: Dict[str, List[Tuple[str, float, float, float, int, str]]] = {}
    for tt in ("video", "audio"):
        for tr in range(1, tl.GetTrackCount(tt) + 1):
            items = tl.GetItemListInTrack(tt, tr) or []
            if not items:
                continue
            key = f"{tt}_{tr}"
            snap[key] = [
                (
                    it.GetName(),
                    round(float(it.GetStart(True)), 3),
                    round(float(it.GetEnd(True)), 3),
                    round(float(it.GetDuration(True)), 3),
                    len(it.GetLinkedItems() or []),
                    it.GetClipColor() if hasattr(it, "GetClipColor") else "",
                )
                for it in items
            ]
    return snap


def build_main_scenario_on_timeline(proj: Any, mp: Any, tl: Any, mpis: Dict[str, Any]) -> None:
    proj.SetCurrentTimeline(tl)
    for _ in range(max(0, 4 - tl.GetTrackCount("audio"))):
        tl.AddTrack("audio")
    # 1. clip_23976_2ch (0..120 src = ~5s = 125 tl frames)
    mp.AppendToTimeline([{"mediaPoolItem": mpis["clip_23976_2ch"], "startFrame": 0, "endFrame": 120, "recordFrame": 0}])
    cursor = round(tl.GetItemListInTrack("video", 1)[-1].GetEnd(True))

    # 2. clip_25_2ch (uncut linked, 0..100 = 4s)
    mp.AppendToTimeline([{"mediaPoolItem": mpis["clip_25_2ch"], "startFrame": 0, "endFrame": 100, "recordFrame": cursor}])
    cursor = round(tl.GetItemListInTrack("video", 1)[-1].GetEnd(True))

    # 3. clip_2997_2ch (dense 1-5 frame cuts, 0..180 = ~6s)
    mp.AppendToTimeline([{"mediaPoolItem": mpis["clip_2997_2ch"], "startFrame": 0, "endFrame": 180, "recordFrame": cursor}])
    cursor = round(tl.GetItemListInTrack("video", 1)[-1].GetEnd(True))

    # 4. clip_50_4mono (4 separate mono streams, 0..300 = 6s)
    mp.AppendToTimeline([{"mediaPoolItem": mpis["clip_50_4mono"], "startFrame": 0, "endFrame": 300, "recordFrame": cursor}])
    cursor = round(tl.GetItemListInTrack("video", 1)[-1].GetEnd(True))

    # 5. clip_5994_2ch (0..240 = ~4s)
    mp.AppendToTimeline([{"mediaPoolItem": mpis["clip_5994_2ch"], "startFrame": 0, "endFrame": 240, "recordFrame": cursor}])
    cursor = round(tl.GetItemListInTrack("video", 1)[-1].GetEnd(True))

    # 6. clip_60_2ch (uncut linked, 0..180 = 3s)
    mp.AppendToTimeline([{"mediaPoolItem": mpis["clip_60_2ch"], "startFrame": 0, "endFrame": 180, "recordFrame": cursor}])
    cursor = round(tl.GetItemListInTrack("video", 1)[-1].GetEnd(True))

    # 7. Synced External WAV (lo=125) linked to 24fps Camera Video (lo=50)
    vr = mp.AppendToTimeline([{
        "mediaPoolItem": mpis["clip_24_1ch"],
        "startFrame": 48, "endFrame": 144, "recordFrame": cursor, "mediaType": 1, "trackIndex": 1,
    }])
    ar = mp.AppendToTimeline([{
        "mediaPoolItem": mpis["ext_audio_48k"],
        "startFrame": 125, "endFrame": 225, "recordFrame": cursor, "mediaType": 2, "trackIndex": 1,
    }])
    tl.SetClipsLinked(vr + ar, True)
    cursor = round(tl.GetItemListInTrack("video", 1)[-1].GetEnd(True))

    # 8. Compound clip containing 50fps media inside 25fps timeline
    mp.AppendToTimeline([{"mediaPoolItem": mpis["clip_50_4mono"], "startFrame": 0, "endFrame": 250, "recordFrame": cursor}])
    cc_items = [
        it for it in (tl.GetItemListInTrack("video", 1) or []) if it.GetStart(True) >= cursor
    ]
    for tr in range(1, tl.GetTrackCount("audio") + 1):
        cc_items.extend([
            it for it in (tl.GetItemListInTrack("audio", tr) or []) if it.GetStart(True) >= cursor
        ])
    tl.CreateCompoundClip(cc_items, {"name": "_hc_e2e_cc_50"})


def select_main_silences(audio_items: List[Dict[str, Any]], tl_fps: float) -> Dict[str, List[Dict[str, float]]]:
    silences: Dict[str, List[Dict[str, float]]] = {}
    for item in audio_items:
        name = item["name"]
        tr = item["track_index"]
        if "clip_25_2ch" in name or "clip_60_2ch" in name:
            # Leave completely uncut!
            continue
        if "clip_2997_2ch" in name:
            # Dense 1, 2, 3, 4, 5 frame cuts!
            pattern_s = [1, 2, 3, 1, 4, 2, 5, 1, 3, 2, 4, 1]
            pattern_g = [3, 4, 3, 5, 4, 3, 6, 4, 3, 5, 4, 3]
            sils = []
            cur = 2
            for k in range(25):
                snd = pattern_s[k % len(pattern_s)]
                sil = pattern_g[k % len(pattern_g)]
                sils.append({"start": (cur + snd) / tl_fps, "end": (cur + snd + sil) / tl_fps})
                cur += snd + sil
            silences[item["id"]] = sils
        elif "clip_50_4mono" in name:
            if tr == 1:
                silences[item["id"]] = [
                    {"start": 0.4, "end": 0.8},
                    {"start": 0.8 + 1.0 / tl_fps, "end": 1.4},
                    {"start": 1.4 + 2.0 / tl_fps, "end": 2.2},
                    {"start": 3.0, "end": 4.2},
                ]
        elif "ext_audio_48k" in name:
            # Starts at 125 frames (5.0s)
            silences[item["id"]] = [{"start": 6.0, "end": 7.0}]
        elif "_hc_e2e_cc_50" in name:
            silences[item["id"]] = [{"start": 1.0, "end": 2.0}, {"start": 3.0, "end": 4.0}]
        else:
            silences[item["id"]] = [
                {"start": 0.5, "end": 1.1},
                {"start": 1.1 + 3.0 / tl_fps, "end": 2.0},
                {"start": 2.8, "end": 3.5},
            ]
    return silences


def create_mock_mpis(media_paths: Dict[str, str]) -> Dict[str, MockMediaPoolItem]:
    return {
        "clip_23976_2ch": MockMediaPoolItem(media_paths["clip_23976_2ch"], 23.976, 240, [2], exact_fps=24000.0 / 1001.0),
        "clip_24_1ch": MockMediaPoolItem(media_paths["clip_24_1ch"], 24.0, 240, [1]),
        "clip_25_2ch": MockMediaPoolItem(media_paths["clip_25_2ch"], 25.0, 250, [2]),
        "clip_2997_2ch": MockMediaPoolItem(media_paths["clip_2997_2ch"], 29.97, 300, [2], exact_fps=30000.0 / 1001.0),
        "clip_50_4mono": MockMediaPoolItem(media_paths["clip_50_4mono"], 50.0, 500, [1, 1, 1, 1]),
        "clip_5994_2ch": MockMediaPoolItem(media_paths["clip_5994_2ch"], 59.94, 600, [2], exact_fps=60000.0 / 1001.0),
        "clip_60_2ch": MockMediaPoolItem(media_paths["clip_60_2ch"], 60.0, 600, [2]),
        "ext_audio_48k": MockMediaPoolItem(media_paths["ext_audio_48k"], 25.0, None, [1], clip_type="Audio"),
    }


def main() -> None:
    resolve = bmd.scriptapp("Resolve")
    if not resolve:
        raise RuntimeError("Could not connect to live DaVinci Resolve")
    pm = resolve.GetProjectManager()
    proj = pm.GetCurrentProject()
    if not proj:
        raise RuntimeError("No open DaVinci Resolve project")
    mp = proj.GetMediaPool()

    hushcut_test_tl = None
    for i in range(1, proj.GetTimelineCount() + 1):
        t = proj.GetTimelineByIndex(i)
        if t and t.GetName() == "hushcut-test":
            hushcut_test_tl = t
            break
    if not hushcut_test_tl:
        raise RuntimeError("Could not find 'hushcut-test' timeline")

    root_folder = mp.GetRootFolder()
    orig_folder = mp.GetCurrentFolder()
    e2e_folder = mp.AddSubFolder(root_folder, "_hc_e2e_media")
    if not e2e_folder:
        raise RuntimeError("Failed to create _hc_e2e_media subfolder")
    mp.SetCurrentFolder(e2e_folder)

    tmp_dir = tempfile.mkdtemp(prefix="hushcut_live_e2e_")

    try:
        media_paths = generate_test_media(tmp_dir)
        imported = mp.ImportMedia([media_paths[k] for k in sorted(media_paths.keys())]) or []
        live_mpis = {os.path.splitext(m.GetClipProperty("File Name") or m.GetName())[0]: m for m in imported}
        assert len(live_mpis) == len(media_paths), f"Imported {len(live_mpis)} != {len(media_paths)}"

        # Mirror in MockResolve
        mock_resolve = MockResolve(project_name="LiveParityMock", project_fps=25.0)
        mock_proj = mock_resolve.GetProjectManager().GetCurrentProject()
        mock_mp = mock_proj.GetMediaPool()
        mock_mpis = create_mock_mpis(media_paths)

        # Build main timeline on both Live and Mock
        live_tl = mp.CreateEmptyTimeline("_hc_e2e_main")
        live_tl.SetStartTimecode("00:00:00:00")
        build_main_scenario_on_timeline(proj, mp, live_tl, live_mpis)

        mock_tl = mock_mp.CreateEmptyTimeline("_hc_e2e_main")
        mock_tl.SetStartTimecode("00:00:00:00")
        build_main_scenario_on_timeline(mock_proj, mock_mp, mock_tl, mock_mpis)

        # Scenario 1 & 2: keep_silence = False and True
        dense_cut_live_tl = None
        for keep_sil, suffix in [(False, "cut"), (True, "keep")]:
            print(f"\n=== Live E2E Scenario (keep_silence={keep_sil}) ===")
            proj.SetCurrentTimeline(live_tl)
            res_live, pd_live = run_hushcut_pipeline(
                resolve, proj, live_tl, select_main_silences, keep_silence=keep_sil,
                new_timeline_prefix=f"_hc_e2e_out_{suffix}",
            )
            audit_live = strict_audit_timeline(res_live, pd_live, keep_silence=keep_sil)
            assert not audit_live["errors"], f"Live Resolve audit errors ({suffix}): {audit_live['errors']}"

            mock_proj.SetCurrentTimeline(mock_tl)
            res_mock, pd_mock = run_hushcut_pipeline(
                mock_resolve, mock_proj, mock_tl, select_main_silences, keep_silence=keep_sil,
                new_timeline_prefix=f"_hc_e2e_out_{suffix}",
            )
            audit_mock = strict_audit_timeline(res_mock, pd_mock, keep_silence=keep_sil)
            assert not audit_mock["errors"], f"MockResolve audit errors ({suffix}): {audit_mock['errors']}"

            snap_live = snapshot_for_parity(res_live)
            snap_mock = snapshot_for_parity(res_mock)
            assert snap_live == snap_mock, f"1:1 Parity mismatch ({suffix})!\nLIVE={snap_live}\nMOCK={snap_mock}"
            print(f"  PASS ({suffix}): V={audit_live['total_v']}, A={audit_live['total_a']}, 1:1 parity with MockResolve verified!")
            if not keep_sil:
                dense_cut_live_tl = res_live

        # Scenario 3: 2nd-pass OTIO round-trip on the dense cut live timeline
        print("\n=== Live E2E Scenario 3: 2nd-pass OTIO Re-Sync Round-Trip ===")
        assert dense_cut_live_tl is not None
        proj.SetCurrentTimeline(dense_cut_live_tl)
        setup_hushcut_for_resolve(resolve, proj, dense_cut_live_tl)
        ok, err = HushCut.get_project_data(proj, dense_cut_live_tl)
        assert ok, f"2nd-pass get_project_data failed: {err}"
        otio_2 = os.path.join(tmp_dir, "roundtrip.otio")
        HushCut.export_timeline_to_otio(dense_cut_live_tl, otio_2)
        HushCut.unify_linked_items_in_project_data(otio_2)
        pd2 = HushCut.PROJECT_DATA
        v2 = pd2["timeline"]["video_track_items"]
        a2 = pd2["timeline"]["audio_track_items"]
        assert len(v2) > 0 and len(a2) >= len(v2)
        # Every video item must have a non-None link_group_id shared with matching audio items
        a_by_start_gid: Dict[float, set] = {}
        for ai in a2:
            assert ai["link_group_id"] is not None, f"2nd-pass audio item unlinked: {ai}"
            a_by_start_gid.setdefault(round(ai["start_frame"]), set()).add(ai["link_group_id"])
        for vi in v2:
            assert vi["link_group_id"] is not None, f"2nd-pass video item unlinked: {vi}"
            assert vi["link_group_id"] in a_by_start_gid.get(round(vi["start_frame"]), set()), (
                f"2nd-pass V/A link_group_id mismatch at frame {vi['start_frame']}"
            )
        print(f"  PASS: 2nd-pass OTIO round-trip verified across V={len(v2)}, A={len(a2)} items (0 None, 0 mismatches)!")

        # Scenario 4: 24fps custom timeline inside 25fps project (timeline_fps != project_fps)
        print("\n=== Live E2E Scenario 4: Custom 24fps Timeline Inside 25fps Project ===")
        live_tl24 = mp.CreateEmptyTimeline("_hc_e2e_custom24")
        assert live_tl24.SetSetting("useCustomSettings", "1")
        assert live_tl24.SetSetting("timelineFrameRate", "24")
        live_tl24.SetStartTimecode("00:00:00:00")
        mp.AppendToTimeline([
            {"mediaPoolItem": live_mpis["clip_50_4mono"], "startFrame": 0, "endFrame": 300, "recordFrame": 0},
            {"mediaPoolItem": live_mpis["clip_25_2ch"], "startFrame": 0, "endFrame": 125, "recordFrame": 144},
        ])

        mock_tl24 = mock_mp.CreateEmptyTimeline("_hc_e2e_custom24")
        assert mock_tl24.SetSetting("useCustomSettings", "1")
        assert mock_tl24.SetSetting("timelineFrameRate", "24")
        mock_tl24.SetStartTimecode("00:00:00:00")
        mock_mp.AppendToTimeline([
            {"mediaPoolItem": mock_mpis["clip_50_4mono"], "startFrame": 0, "endFrame": 300, "recordFrame": 0},
            {"mediaPoolItem": mock_mpis["clip_25_2ch"], "startFrame": 0, "endFrame": 125, "recordFrame": 144},
        ])

        def custom24_silences(audio_items: List[Dict[str, Any]], tl_fps: float) -> Dict[str, List[Dict[str, float]]]:
            t1_50 = [x for x in audio_items if "clip_50_4mono" in x["name"] and x["track_index"] == 1][0]
            return {t1_50["id"]: [{"start": 1.0, "end": 2.5}]}

        proj.SetCurrentTimeline(live_tl24)
        res_live24, pd_live24 = run_hushcut_pipeline(
            resolve, proj, live_tl24, custom24_silences, keep_silence=False,
            new_timeline_prefix="_hc_e2e_custom24",
        )
        audit_live24 = strict_audit_timeline(res_live24, pd_live24, keep_silence=False)
        assert not audit_live24["errors"], f"Live 24fps audit errors: {audit_live24['errors']}"

        mock_proj.SetCurrentTimeline(mock_tl24)
        res_mock24, pd_mock24 = run_hushcut_pipeline(
            mock_resolve, mock_proj, mock_tl24, custom24_silences, keep_silence=False,
            new_timeline_prefix="_hc_e2e_custom24",
        )
        audit_mock24 = strict_audit_timeline(res_mock24, pd_mock24, keep_silence=False)
        assert not audit_mock24["errors"], f"Mock 24fps audit errors: {audit_mock24['errors']}"

        assert snapshot_for_parity(res_live24) == snapshot_for_parity(res_mock24), "1:1 Parity mismatch on 24fps custom timeline!"
        print(f"  PASS (24fps custom): V={audit_live24['total_v']}, A={audit_live24['total_a']}, 1:1 parity with MockResolve verified!")

        # Scenario 5: Fractional sub-frame dense cuts on 4-mono single-track Canon-like clips (low minDuration repro)
        print("\n=== Live E2E Scenario 5: Fractional Sub-Frame Dense Cuts (4-Mono Single-Track) ===")
        live_tl_frac = mp.CreateEmptyTimeline("_hc_e2e_frac")
        live_tl_frac.SetStartTimecode("00:00:00:00")
        proj.SetCurrentTimeline(live_tl_frac)
        mp.AppendToTimeline([
            {"mediaPoolItem": live_mpis["clip_50_4mono"], "startFrame": 0, "endFrame": 450, "recordFrame": 0},
            {"mediaPoolItem": live_mpis["clip_25_2ch"], "startFrame": 0, "endFrame": 225, "recordFrame": 225},
        ])

        mock_tl_frac = mock_mp.CreateEmptyTimeline("_hc_e2e_frac")
        mock_tl_frac.SetStartTimecode("00:00:00:00")
        mock_proj.SetCurrentTimeline(mock_tl_frac)
        mock_mp.AppendToTimeline([
            {"mediaPoolItem": mock_mpis["clip_50_4mono"], "startFrame": 0, "endFrame": 450, "recordFrame": 0},
            {"mediaPoolItem": mock_mpis["clip_25_2ch"], "startFrame": 0, "endFrame": 225, "recordFrame": 225},
        ])

        def frac_silences(audio_items: List[Dict[str, Any]], tl_fps: float) -> Dict[str, List[Dict[str, float]]]:
            out: Dict[str, List[Dict[str, float]]] = {}
            for item in audio_items:
                if item["track_index"] != 1:
                    continue
                sils = []
                t = 0.037
                max_sec = (item["end_frame"] - item["start_frame"]) / tl_fps - 0.3
                k = 0
                while t + 0.25 < max_sec and k < 60:
                    snd = 0.073 + (k % 7) * 0.031
                    sil = 0.041 + (k % 5) * 0.029
                    sils.append({"start": t + snd, "end": t + snd + sil})
                    t += snd + sil
                    k += 1
                out[item["id"]] = sils
            return out

        for keep_sil, suffix in [(False, "frac_cut"), (True, "frac_keep")]:
            proj.SetCurrentTimeline(live_tl_frac)
            res_live_f, pd_live_f = run_hushcut_pipeline(
                resolve, proj, live_tl_frac, frac_silences, keep_silence=keep_sil,
                new_timeline_prefix=f"_hc_e2e_{suffix}",
            )
            audit_live_f = strict_audit_timeline(res_live_f, pd_live_f, keep_silence=keep_sil)
            assert not audit_live_f["errors"], f"Live fractional audit errors ({suffix}): {audit_live_f['errors']}"

            mock_proj.SetCurrentTimeline(mock_tl_frac)
            res_mock_f, pd_mock_f = run_hushcut_pipeline(
                mock_resolve, mock_proj, mock_tl_frac, frac_silences, keep_silence=keep_sil,
                new_timeline_prefix=f"_hc_e2e_{suffix}",
            )
            audit_mock_f = strict_audit_timeline(res_mock_f, pd_mock_f, keep_silence=keep_sil)
            assert not audit_mock_f["errors"], f"Mock fractional audit errors ({suffix}): {audit_mock_f['errors']}"

            assert snapshot_for_parity(res_live_f) == snapshot_for_parity(res_mock_f), f"1:1 Parity mismatch ({suffix})!"
            print(f"  PASS ({suffix}): V={audit_live_f['total_v']}, A={audit_live_f['total_a']}, 1:1 parity with MockResolve verified!")

        print("\nALL LIVE DAVINCI E2E PARITY TESTS PASSED!")

    except Exception:
        traceback.print_exc()
        raise
    finally:
        to_delete = []
        for i in range(1, proj.GetTimelineCount() + 1):
            t = proj.GetTimelineByIndex(i)
            if t:
                name = t.GetName()
                if name.startswith("_hc_e2e_") and name not in PROTECTED_TIMELINES:
                    to_delete.append(t)
        if to_delete:
            print(f"\nCleaning up {len(to_delete)} temporary _hc_e2e_* timelines...")
            mp.DeleteTimelines(to_delete)

        proj.SetCurrentTimeline(hushcut_test_tl)

        try:
            clips = e2e_folder.GetClipList() or []
            if clips:
                mp.DeleteClips(clips)
            mp.SetCurrentFolder(orig_folder or root_folder)
            mp.DeleteFolders([e2e_folder])
        except Exception as ce:
            print(f"Warning cleaning up _hc_e2e_media: {ce}")

        shutil.rmtree(tmp_dir, ignore_errors=True)
        print("Remaining timelines:", [proj.GetTimelineByIndex(i).GetName() for i in range(1, proj.GetTimelineCount() + 1)])


if __name__ == "__main__":
    main()
