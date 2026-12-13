#!/usr/bin/env python3
"""
Comprehensive End-to-End Test Suite running real HushCut.py + Go edit math
against the 1:1 MockResolve behavioral simulator.
"""

import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "src"))

import HushCut  # type: ignore
from tests.mock_resolve import MockMediaPoolItem, MockResolve
from tests.sim_helpers import (
    run_hushcut_pipeline,
    setup_hushcut_for_resolve,
    strict_audit_timeline,
)


class TestHushCutE2ESimulator(unittest.TestCase):
    def _assert_audit_clean(self, tl, pd, keep_silence: bool) -> dict:
        res = strict_audit_timeline(tl, pd, keep_silence=keep_silence)
        self.assertEqual(res["errors"], [], f"Audit errors on {res['timeline_name']}: {res['errors'][:10]}")
        return res

    def test_01_uncut_linked_clips_preserve_video_and_links(self) -> None:
        resolve = MockResolve("UncutLinked", project_fps=25.0)
        proj = resolve.GetProjectManager().GetCurrentProject()
        mp = proj.GetMediaPool()
        tl = mp.CreateEmptyTimeline("Main")

        mpi50 = MockMediaPoolItem("/media/c50.mov", fps=50.0, total_frames=500, audio_streams=[1])
        mpi25a = MockMediaPoolItem("/media/c25a.mov", fps=25.0, total_frames=250, audio_streams=[1])
        mpi25b = MockMediaPoolItem("/media/c25b.mov", fps=25.0, total_frames=250, audio_streams=[1])

        mp.AppendToTimeline([
            {"mediaPoolItem": mpi50, "startFrame": 0, "endFrame": 500, "recordFrame": 0},
            {"mediaPoolItem": mpi25a, "startFrame": 0, "endFrame": 250, "recordFrame": 250},
            {"mediaPoolItem": mpi25b, "startFrame": 0, "endFrame": 250, "recordFrame": 500},
        ])

        # Cut only clip 0 (50fps) and clip 2 (25fps); leave clip 1 (25fps) completely uncut!
        def select_silences(audio_items, tl_fps):
            return {
                audio_items[0]["id"]: [{"start": 1.0, "end": 2.5}, {"start": 4.0, "end": 6.0}],
                audio_items[2]["id"]: [{"start": 2.0, "end": 4.0}],
            }

        res_tl, pd = run_hushcut_pipeline(resolve, proj, tl, select_silences, keep_silence=False)
        audit = self._assert_audit_clean(res_tl, pd, keep_silence=False)
        self.assertEqual(audit["total_v"], 6)
        self.assertEqual(audit["total_a"], 6)

    def test_02_unlinked_broll_and_in_place_edit(self) -> None:
        resolve = MockResolve("UnlinkedBroll", project_fps=25.0)
        proj = resolve.GetProjectManager().GetCurrentProject()
        mp = proj.GetMediaPool()
        tl = mp.CreateEmptyTimeline("Main")
        tl.AddTrack("video")
        tl.AddTrack("audio")

        cam = MockMediaPoolItem("/media/cam.mov", fps=25.0, total_frames=250, audio_streams=[1])
        broll = MockMediaPoolItem("/media/broll.mov", fps=50.0, total_frames=400, audio_streams=[])
        bgm = MockMediaPoolItem("/media/bgm.wav", fps=25.0, total_frames=None, audio_streams=[1], clip_type="Audio")

        mp.AppendToTimeline([{"mediaPoolItem": cam, "startFrame": 0, "endFrame": 250, "recordFrame": 0}])
        mp.AppendToTimeline([{"mediaPoolItem": broll, "startFrame": 20, "endFrame": 220, "recordFrame": 50, "mediaType": 1, "trackIndex": 2}])
        mp.AppendToTimeline([{"mediaPoolItem": bgm, "startFrame": 0, "endFrame": 250, "recordFrame": 0, "mediaType": 2, "trackIndex": 2}])

        def select_silences(audio_items, tl_fps):
            # Cut cam audio on T1; leave bgm audio on T2 uncut
            t1 = [x for x in audio_items if x["track_index"] == 1][0]
            return {t1["id"]: [{"start": 2.0, "end": 4.0}]}

        # New timeline mode: B-roll video on V2 and BGM on A2 must both survive untouched
        res_new, pd_new = run_hushcut_pipeline(resolve, proj, tl, select_silences, keep_silence=False, create_new_timeline=True)
        audit_new = self._assert_audit_clean(res_new, pd_new, keep_silence=False)
        self.assertEqual(audit_new["total_v"], 3)  # 2 cam cuts + 1 broll
        self.assertEqual(audit_new["total_a"], 3)  # 2 cam cuts + 1 bgm
        v2 = res_new.GetItemListInTrack("video", 2)
        self.assertEqual(len(v2), 1)
        self.assertEqual(v2[0].GetDuration(True), 100.0)
        self.assertEqual(v2[0].GetLeftOffset(True), 10.0)

        # In-place mode: uncut B-roll V2 and BGM A2 stay untouched, cam V1+A1 cut & linked
        proj.SetCurrentTimeline(tl)
        res_inplace, pd_inplace = run_hushcut_pipeline(resolve, proj, tl, select_silences, keep_silence=False, create_new_timeline=False)
        audit_ip = self._assert_audit_clean(res_inplace, pd_inplace, keep_silence=False)
        self.assertEqual(audit_ip["total_v"], 3)
        self.assertEqual(audit_ip["total_a"], 3)

    def test_03_large_600_clip_dense_short_cuts_and_second_pass_otio_roundtrip(self) -> None:
        resolve = MockResolve("LargeStress", project_fps=25.0)
        proj = resolve.GetProjectManager().GetCurrentProject()
        mp = proj.GetMediaPool()
        tl = mp.CreateEmptyTimeline("Stress")

        mpi25 = MockMediaPoolItem("/media/long25.mov", fps=25.0, total_frames=200000, audio_streams=[1])
        mpi50 = MockMediaPoolItem("/media/long50.mov", fps=50.0, total_frames=400000, audio_streams=[1])

        # 6 clips on timeline (mix of 50fps and 25fps)
        cursor = 0
        for idx in range(6):
            mpi = mpi50 if idx % 2 == 0 else mpi25
            dur_src = 10000 if idx % 2 == 0 else 5000
            mp.AppendToTimeline([{"mediaPoolItem": mpi, "startFrame": 0, "endFrame": dur_src, "recordFrame": cursor}])
            cursor += 5000

        # Generate > 100 dense 1..5 frame cuts per clip (~650 clips total!)
        def dense_silences(audio_items, tl_fps):
            out = {}
            pattern_sound = [1, 2, 3, 1, 4, 2, 3, 5, 1, 3]
            pattern_sil = [3, 4, 5, 2, 6, 3, 4, 5, 3, 4]
            for item in audio_items:
                sils = []
                cur_f = 2
                for k in range(110):
                    snd = pattern_sound[k % len(pattern_sound)]
                    sil = pattern_sil[k % len(pattern_sil)]
                    s0 = (cur_f + snd) / tl_fps
                    s1 = (cur_f + snd + sil) / tl_fps
                    sils.append({"start": s0, "end": s1})
                    cur_f += snd + sil
                out[item["id"]] = sils
            return out

        for keep_sil in (False, True):
            proj.SetCurrentTimeline(tl)
            res_tl, pd = run_hushcut_pipeline(
                resolve, proj, tl, dense_silences, keep_silence=keep_sil,
                new_timeline_prefix=f"Stress_{'keep' if keep_sil else 'cut'}"
            )
            audit = self._assert_audit_clean(res_tl, pd, keep_silence=keep_sil)
            expected_min = 600 if not keep_sil else 1200
            self.assertGreater(audit["total_v"], expected_min)
            self.assertEqual(audit["total_v"], audit["total_a"])

            # 2nd-pass OTIO export + re-sync on the dense cut timeline:
            # EVERY single clip must receive its exact OTIO Link Group ID with ZERO collisions/Nones!
            if not keep_sil:
                with tempfile.NamedTemporaryFile(suffix=".otio", delete=False) as f:
                    otio_2 = f.name
                try:
                    setup_hushcut_for_resolve(resolve, proj, res_tl)
                    ok, _ = HushCut.get_project_data(proj, res_tl)
                    self.assertTrue(ok)
                    HushCut.export_timeline_to_otio(res_tl, otio_2)
                    HushCut.unify_linked_items_in_project_data(otio_2)
                    pd2 = HushCut.PROJECT_DATA
                    v2 = pd2["timeline"]["video_track_items"]
                    a2 = pd2["timeline"]["audio_track_items"]
                    self.assertEqual(len(v2), len(a2))
                    for i, (vi, ai) in enumerate(zip(v2, a2)):
                        self.assertIsNotNone(vi["link_group_id"], f"v2[{i}] lost link_group_id")
                        self.assertEqual(vi["link_group_id"], ai["link_group_id"], f"v2[{i}] != a2[{i}] link_group_id")
                finally:
                    os.remove(otio_2)

    def test_04_all_7_fps_rates_on_25_and_24_timelines(self) -> None:
        rates = [
            (23.976, 24000.0 / 1001.0, 2400),
            (24.0, 24.0, 2400),
            (25.0, 25.0, 2500),
            (29.97, 30000.0 / 1001.0, 3000),
            (50.0, 50.0, 5000),
            (59.94, 60000.0 / 1001.0, 6000),
            (60.0, 60.0, 6000),
        ]
        for tl_fps in (25.0, 24.0):
            for keep_sil in (False, True):
                resolve = MockResolve(f"FPS_{tl_fps}", project_fps=tl_fps)
                proj = resolve.GetProjectManager().GetCurrentProject()
                mp = proj.GetMediaPool()
                tl = mp.CreateEmptyTimeline("MatrixTL")

                cursor = 0
                for prop_fps, exact_fps, total_frames in rates:
                    mpi = MockMediaPoolItem(
                        f"/media/{prop_fps}.mov", fps=prop_fps, total_frames=total_frames,
                        audio_streams=[2], exact_fps=exact_fps
                    )
                    src_span = round(5.0 * exact_fps)
                    mp.AppendToTimeline([{"mediaPoolItem": mpi, "startFrame": 0, "endFrame": src_span, "recordFrame": cursor}])
                    cursor = round(tl.GetItemListInTrack("video", 1)[-1].GetEnd(True))

                def silences_fn(audio_items, tfps):
                    out = {}
                    for it in audio_items:
                        out[it["id"]] = [
                            {"start": 0.4, "end": 0.8},
                            {"start": 0.8 + 1.0 / tfps, "end": 1.3},
                            {"start": 1.3 + 2.0 / tfps, "end": 1.9},
                            {"start": 2.5, "end": 3.4},
                        ]
                    return out

                res_tl, pd = run_hushcut_pipeline(resolve, proj, tl, silences_fn, keep_silence=keep_sil)
                self._assert_audit_clean(res_tl, pd, keep_silence=keep_sil)

    def test_05_custom_timeline_fps_mismatch_project_fps(self) -> None:
        resolve = MockResolve("CustomFPS", project_fps=25.0)
        proj = resolve.GetProjectManager().GetCurrentProject()
        mp = proj.GetMediaPool()
        tl = mp.CreateEmptyTimeline("TL24")
        self.assertTrue(tl.SetSetting("useCustomSettings", "1"))
        self.assertTrue(tl.SetSetting("timelineFrameRate", "24"))

        mpi50 = MockMediaPoolItem("/media/c50.mov", fps=50.0, total_frames=500, audio_streams=[1])
        mpi25 = MockMediaPoolItem("/media/c25.mov", fps=25.0, total_frames=250, audio_streams=[1])
        mp.AppendToTimeline([
            {"mediaPoolItem": mpi50, "startFrame": 0, "endFrame": 300, "recordFrame": 0},
            {"mediaPoolItem": mpi25, "startFrame": 0, "endFrame": 125, "recordFrame": 144},
        ])

        # Cut first clip, leave second clip uncut (both must survive on 24fps duplicated timeline!)
        def silences_fn(audio_items, tfps):
            return {audio_items[0]["id"]: [{"start": 1.0, "end": 2.5}]}

        res_tl, pd = run_hushcut_pipeline(resolve, proj, tl, silences_fn, keep_silence=False)
        self.assertEqual(res_tl.GetSetting("timelineFrameRate"), 24.0)
        audit = self._assert_audit_clean(res_tl, pd, keep_silence=False)
        self.assertEqual(audit["total_v"], 3)
        self.assertEqual(audit["total_a"], 3)

    def test_06_compound_clips_different_fps(self) -> None:
        resolve = MockResolve("Compound", project_fps=25.0)
        proj = resolve.GetProjectManager().GetCurrentProject()
        mp = proj.GetMediaPool()
        tl = mp.CreateEmptyTimeline("CompoundTL")

        mpi50 = MockMediaPoolItem("/media/c50.mov", fps=50.0, total_frames=500, audio_streams=[1, 1, 1, 1])
        mp.AppendToTimeline([{"mediaPoolItem": mpi50, "startFrame": 0, "endFrame": 250, "recordFrame": 0}])
        all_items = tl.GetItemListInTrack("video", 1) + [
            it for tr in range(1, tl.GetTrackCount("audio") + 1) for it in tl.GetItemListInTrack("audio", tr)
        ]
        tl.CreateCompoundClip(all_items, {"name": "CC_50fps"})

        def silences_fn(audio_items, tfps):
            return {audio_items[0]["id"]: [{"start": 1.0, "end": 2.0}, {"start": 3.0, "end": 4.0}]}

        res_tl, pd = run_hushcut_pipeline(resolve, proj, tl, silences_fn, keep_silence=False)
        audit = self._assert_audit_clean(res_tl, pd, keep_silence=False)
        self.assertEqual(audit["total_v"], 3)
        self.assertEqual(audit["total_a"], 3)

    def test_07_four_mono_audio_spillover_stays_linked(self) -> None:
        resolve = MockResolve("FourMono", project_fps=25.0)
        proj = resolve.GetProjectManager().GetCurrentProject()
        mp = proj.GetMediaPool()
        tl = mp.CreateEmptyTimeline("FourMonoTL")
        for _ in range(3):
            tl.AddTrack("audio")

        mpi50_4m = MockMediaPoolItem("/media/c50_4m.mov", fps=50.0, total_frames=500, audio_streams=[1, 1, 1, 1])
        mp.AppendToTimeline([{"mediaPoolItem": mpi50_4m, "startFrame": 0, "endFrame": 300, "recordFrame": 0}])

        def silences_fn(audio_items, tfps):
            # Cut only audio track 1; tracks 2, 3, 4 are untouched -> unified across all 5 linked items!
            t1 = [x for x in audio_items if x["track_index"] == 1][0]
            return {t1["id"]: [{"start": 1.0, "end": 2.0}, {"start": 3.5, "end": 4.5}]}

        res_tl, pd = run_hushcut_pipeline(resolve, proj, tl, silences_fn, keep_silence=False)
        audit = self._assert_audit_clean(res_tl, pd, keep_silence=False)
        self.assertEqual(audit["total_v"], 3)
        self.assertEqual(audit["total_a"], 12)  # 3 cuts x 4 audio tracks
        for v_it in res_tl.GetItemListInTrack("video", 1):
            self.assertEqual(len(v_it.GetLinkedItems()), 4)

    def test_08_external_wav_synced_to_24fps_video_preserves_relative_offset(self) -> None:
        resolve = MockResolve("ExtWav", project_fps=25.0)
        proj = resolve.GetProjectManager().GetCurrentProject()
        mp = proj.GetMediaPool()
        tl = mp.CreateEmptyTimeline("ExtWavTL")

        cam24 = MockMediaPoolItem("/media/cam24.mov", fps=24.0, total_frames=240, audio_streams=[1])
        ext_wav = MockMediaPoolItem("/media/ext.wav", fps=25.0, total_frames=None, audio_streams=[1], clip_type="Audio")

        vr = mp.AppendToTimeline([{"mediaPoolItem": cam24, "startFrame": 48, "endFrame": 144, "recordFrame": 0, "mediaType": 1, "trackIndex": 1}])
        ar = mp.AppendToTimeline([{"mediaPoolItem": ext_wav, "startFrame": 125, "endFrame": 225, "recordFrame": 0, "mediaType": 2, "trackIndex": 1}])
        tl.SetClipsLinked(vr + ar, True)

        def silences_fn(audio_items, tfps):
            # External wav starts at source frame 125 (= 5.0s); cut 6.0..7.0s (1.0..2.0s into clip)
            return {audio_items[0]["id"]: [{"start": 6.0, "end": 7.0}]}

        res_tl, pd = run_hushcut_pipeline(resolve, proj, tl, silences_fn, keep_silence=False)
        self._assert_audit_clean(res_tl, pd, keep_silence=False)

        v_items = res_tl.GetItemListInTrack("video", 1)
        a_items = res_tl.GetItemListInTrack("audio", 1)
        self.assertEqual(len(v_items), 2)
        self.assertEqual(len(a_items), 2)
        # Relative offset check: segment 0 starts at V leftOff=50, A leftOff=125;
        # segment 1 starts 2.0s (50 tl frames) into clip -> V leftOff=100, A leftOff=175!
        self.assertAlmostEqual(v_items[0].GetLeftOffset(True), 50.0)
        self.assertAlmostEqual(a_items[0].GetLeftOffset(True), 125.0)
        self.assertAlmostEqual(v_items[1].GetLeftOffset(True), 100.0)
        self.assertAlmostEqual(a_items[1].GetLeftOffset(True), 175.0)

    def test_09_complex_merge_staggered_conflicting_edits_and_nonzero_tc(self) -> None:
        resolve = MockResolve("ComplexMerge", project_fps=25.0)
        proj = resolve.GetProjectManager().GetCurrentProject()
        mp = proj.GetMediaPool()
        tl = mp.CreateEmptyTimeline("StaggeredTL")
        tl.SetStartTimecode("01:00:00:00")
        tl.AddTrack("audio")

        cam = MockMediaPoolItem("/media/cam.mov", fps=25.0, total_frames=500, audio_streams=[1])
        ext = MockMediaPoolItem("/media/ext.wav", fps=25.0, total_frames=None, audio_streams=[1], clip_type="Audio")

        # Timeline starts at 90000 (01:00:00:00 at 25fps)
        vr = mp.AppendToTimeline([{"mediaPoolItem": cam, "startFrame": 0, "endFrame": 200, "recordFrame": 90000, "mediaType": 1, "trackIndex": 1}])
        a1 = mp.AppendToTimeline([{"mediaPoolItem": cam, "startFrame": 0, "endFrame": 200, "recordFrame": 90000, "mediaType": 2, "trackIndex": 1}])
        a2 = mp.AppendToTimeline([{"mediaPoolItem": ext, "startFrame": 50, "endFrame": 250, "recordFrame": 90000, "mediaType": 2, "trackIndex": 2}])
        tl.SetClipsLinked(vr + a1 + a2, True)

        # Conflicting edits between a1 (0..8s) and a2 (2..10s) to trigger Case 2 complex merge
        def silences_fn(audio_items, tfps):
            it1 = [x for x in audio_items if x["track_index"] == 1][0]
            it2 = [x for x in audio_items if x["track_index"] == 2][0]
            return {
                it1["id"]: [{"start": 1.0, "end": 3.0}],   # active 0..1s, 3..8s
                it2["id"]: [{"start": 4.0, "end": 6.0}],   # active 2..4s (0..2s in clip), 6..10s (4..8s in clip)
            }

        res_tl, pd = run_hushcut_pipeline(resolve, proj, tl, silences_fn, keep_silence=True)
        self._assert_audit_clean(res_tl, pd, keep_silence=True)
        v_items = res_tl.GetItemListInTrack("video", 1)
        self.assertEqual(v_items[0].GetStart(True), 90000.0)
        self.assertEqual(v_items[-1].GetEnd(True), 90200.0)

    def test_10_fractional_ffmpeg_silences_4ch_mono_low_min_duration(self) -> None:
        """
        Reproduces the exact hushcut-test failure:
        4-channel mono Canon-style 25fps + 50fps clips with only 1 audio track on the timeline,
        hundreds of sub-frame fractional FFmpeg silences (simulating low minDuration),
        and verifies 0 missing clips, 0 retries, and 0 unlinked clips.
        """
        resolve = MockResolve("Fractional4Mono", project_fps=25.0)
        proj = resolve.GetProjectManager().GetCurrentProject()
        mp = proj.GetMediaPool()
        tl = mp.CreateEmptyTimeline("CanonSingleTrack")

        mpi50 = MockMediaPoolItem("/media/canon50.mov", fps=50.0, total_frames=10000, audio_streams=[1, 1, 1, 1])
        mpi25 = MockMediaPoolItem("/media/canon25.mov", fps=25.0, total_frames=15000, audio_streams=[1, 1, 1, 1])

        # With only 1 audio track on timeline, Resolve places ch1 on A1 without spillover.
        mp.AppendToTimeline([
            {"mediaPoolItem": mpi50, "startFrame": 0, "endFrame": 8000, "recordFrame": 0},
            {"mediaPoolItem": mpi25, "startFrame": 0, "endFrame": 12000, "recordFrame": 4000},
        ])

        def fractional_silences(audio_items, tl_fps):
            out = {}
            for item in audio_items:
                sils = []
                t = 0.037
                max_sec = (item["end_frame"] - item["start_frame"]) / tl_fps - 0.5
                k = 0
                while t + 0.25 < max_sec and k < 350:
                    snd = 0.073 + (k % 7) * 0.031
                    sil = 0.041 + (k % 5) * 0.029
                    sils.append({"start": t + snd, "end": t + snd + sil})
                    t += snd + sil
                    k += 1
                out[item["id"]] = sils
            return out

        for keep_sil in (False, True):
            proj.SetCurrentTimeline(tl)
            orig_verify = HushCut._verify_timeline_state
            verify_calls = []

            def spy_verify(timeline, expected_clips, attempt_num):
                ok = orig_verify(timeline, expected_clips, attempt_num)
                verify_calls.append((attempt_num, ok))
                return ok

            HushCut._verify_timeline_state = spy_verify
            try:
                res_tl, pd = run_hushcut_pipeline(
                    resolve, proj, tl, fractional_silences, keep_silence=keep_sil,
                    new_timeline_prefix=f"Frac_{'keep' if keep_sil else 'cut'}",
                )
            finally:
                HushCut._verify_timeline_state = orig_verify

            self.assertEqual(verify_calls, [(1, True)], f"Expected Attempt 1 pass with 0 retries, got {verify_calls}")
            audit = self._assert_audit_clean(res_tl, pd, keep_silence=keep_sil)
            self.assertGreater(audit["total_v"], 600)
            self.assertEqual(audit["total_v"], audit["total_a"])

    def test_11_24fps_on_25fps_timeline_undeliverable_24_frame_cut(self) -> None:
        resolve = MockResolve("FPS24In25", project_fps=25.0)
        proj = resolve.GetProjectManager().GetCurrentProject()
        mp = proj.GetMediaPool()
        tl = mp.CreateEmptyTimeline("Clip24In25")

        cam24 = MockMediaPoolItem("/media/cam24.mov", fps=24.0, total_frames=480, audio_streams=[1])
        mp.AppendToTimeline([{"mediaPoolItem": cam24, "startFrame": 0, "endFrame": 240, "recordFrame": 0}])

        # 24 timeline frames at 25fps (0.96s) cannot be produced by integer 24fps source frames (23->23, 24->25)
        def silences_24f(audio_items, tl_fps):
            return {
                audio_items[0]["id"]: [
                    {"start": 24.0 / 25.0, "end": 49.0 / 25.0},
                    {"start": 73.0 / 25.0, "end": 98.0 / 25.0},
                ]
            }

        for keep_sil in (False, True):
            proj.SetCurrentTimeline(tl)
            res_tl, pd = run_hushcut_pipeline(
                resolve, proj, tl, silences_24f, keep_silence=keep_sil,
                new_timeline_prefix=f"Clip24_{'keep' if keep_sil else 'cut'}",
            )
            self._assert_audit_clean(res_tl, pd, keep_silence=keep_sil)


if __name__ == "__main__":
    unittest.main()
