#!/usr/bin/env python3
"""
Tests verifying that MockResolve matches DaVinci Resolve 21.1.0.14 empirically
measured behavior (Probes 1A-1D and E1-E5) 1:1.
"""

import json
import math
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from tests.mock_resolve import MockMediaPoolItem, MockResolve


class TestMockResolveParity(unittest.TestCase):
    def setUp(self) -> None:
        self.resolve = MockResolve(project_name="Test Project", project_fps=25.0)
        self.proj = self.resolve.GetProjectManager().GetCurrentProject()
        self.mp = self.proj.GetMediaPool()
        self.mpi_25 = MockMediaPoolItem("/media/clip25.mov", fps=25.0, total_frames=250, audio_streams=[2])
        self.mpi_50 = MockMediaPoolItem("/media/clip50.mov", fps=50.0, total_frames=500, audio_streams=[1, 1, 1, 1])

    def test_probe_1a_exclusive_bounds_and_rounding(self) -> None:
        tl = self.mp.CreateEmptyTimeline("probe_1a")
        self.proj.SetCurrentTimeline(tl)

        # (10, 10) -> skipped
        ret = self.mp.AppendToTimeline([
            {"mediaPoolItem": self.mpi_25, "startFrame": 10, "endFrame": 10, "recordFrame": 0, "mediaType": 1, "trackIndex": 1}
        ])
        self.assertEqual(len(ret), 0)

        # (10, 11) -> 1 frame
        ret = self.mp.AppendToTimeline([
            {"mediaPoolItem": self.mpi_25, "startFrame": 10, "endFrame": 11, "recordFrame": 0, "mediaType": 1, "trackIndex": 1}
        ])
        self.assertEqual(len(ret), 1)
        self.assertEqual(ret[0].GetDuration(True), 1.0)
        self.assertEqual(ret[0].GetLeftOffset(True), 10.0)

        # (10.4, 35.4) -> 10..35 -> 25 frames, lo=10
        ret = self.mp.AppendToTimeline([
            {"mediaPoolItem": self.mpi_25, "startFrame": 10.4, "endFrame": 35.4, "recordFrame": 100, "mediaType": 1, "trackIndex": 1}
        ])
        self.assertEqual(ret[0].GetDuration(True), 25.0)
        self.assertEqual(ret[0].GetLeftOffset(True), 10.0)

        # (10.6, 35.6) -> 11..36 -> 25 frames, lo=11
        ret = self.mp.AppendToTimeline([
            {"mediaPoolItem": self.mpi_25, "startFrame": 10.6, "endFrame": 35.6, "recordFrame": 200, "mediaType": 1, "trackIndex": 1}
        ])
        self.assertEqual(ret[0].GetDuration(True), 25.0)
        self.assertEqual(ret[0].GetLeftOffset(True), 11.0)

        # 50fps: (1, 50) -> dur=24, lo=0.5; (1, 51) -> dur=25, lo=0.5; (100, 101) -> dur=1, lo=50.0
        ret = self.mp.AppendToTimeline([
            {"mediaPoolItem": self.mpi_50, "startFrame": 1, "endFrame": 50, "recordFrame": 300, "mediaType": 1, "trackIndex": 1},
            {"mediaPoolItem": self.mpi_50, "startFrame": 1, "endFrame": 51, "recordFrame": 400, "mediaType": 1, "trackIndex": 1},
            {"mediaPoolItem": self.mpi_50, "startFrame": 100, "endFrame": 101, "recordFrame": 500, "mediaType": 1, "trackIndex": 1},
        ])
        self.assertEqual([x.GetDuration(True) for x in ret], [24.0, 25.0, 1.0])
        self.assertAlmostEqual(ret[0].GetLeftOffset(True), 0.5)
        self.assertAlmostEqual(ret[2].GetLeftOffset(True), 50.0)
        self.assertEqual(ret[0].GetLeftOffset(False), 0)

    def test_probe_e1_ceil_dur_all_7_framerates(self) -> None:
        tl = self.mp.CreateEmptyTimeline("probe_e1")
        self.proj.SetCurrentTimeline(tl)
        tl_fps = 25.0
        target_durs = [1, 2, 3, 5, 7, 13, 25]

        rates = [
            (23.976, 24000.0 / 1001.0, 240),
            (24.0, 24.0, 240),
            (25.0, 25.0, 250),
            (29.97, 30000.0 / 1001.0, 300),
            (50.0, 50.0, 500),
            (59.94, 60000.0 / 1001.0, 600),
            (60.0, 60.0, 600),
        ]

        for prop_fps, exact_fps, total_frames in rates:
            mpi = MockMediaPoolItem(f"/media/{prop_fps}.mov", fps=prop_fps, total_frames=total_frames, exact_fps=exact_fps)
            tl.DeleteClips(tl.GetItemListInTrack("video", 1) + tl.GetItemListInTrack("audio", 1))
            batch = []
            cum_tl = 0
            for d in target_durs:
                sf = round((10 + cum_tl) * exact_fps / tl_fps)
                ef = sf + math.ceil(d * exact_fps / tl_fps)
                batch.append({"mediaPoolItem": mpi, "startFrame": sf, "endFrame": ef, "recordFrame": cum_tl, "mediaType": 1, "trackIndex": 1})
                cum_tl += d
            ret = self.mp.AppendToTimeline(batch)
            self.assertEqual(len(ret), len(target_durs), f"Failed count for {prop_fps}")
            self.assertEqual([x.GetDuration(True) for x in ret], [float(d) for d in target_durs], f"Failed durs for {prop_fps}")

    def test_probe_e3_4mono_spillover_and_collision(self) -> None:
        tl = self.mp.CreateEmptyTimeline("probe_e3")
        self.proj.SetCurrentTimeline(tl)
        for _ in range(3):
            tl.AddTrack("audio")

        # Append 4-mono on Track 1 -> returns 1 item, populates Tracks 1..4
        ret = self.mp.AppendToTimeline([
            {"mediaPoolItem": self.mpi_50, "startFrame": 0, "endFrame": 100, "recordFrame": 0, "mediaType": 2, "trackIndex": 1}
        ])
        self.assertEqual(len(ret), 1)
        for tr in range(1, 5):
            items = tl.GetItemListInTrack("audio", tr)
            self.assertEqual(len(items), 1)
            mapping = json.loads(items[0].GetSourceAudioChannelMapping())
            self.assertEqual(mapping["track_mapping"]["1"]["channel_idx"], [tr])

        # Collision on Track 2 blocks spillover append on Track 1
        tl.SetClipsLinked(
            tl.GetItemListInTrack("audio", 1) + tl.GetItemListInTrack("audio", 2) + tl.GetItemListInTrack("audio", 3) + tl.GetItemListInTrack("audio", 4),
            False,
        )
        tl.DeleteClips(tl.GetItemListInTrack("audio", 1) + tl.GetItemListInTrack("audio", 3) + tl.GetItemListInTrack("audio", 4))
        ret2 = self.mp.AppendToTimeline([
            {"mediaPoolItem": self.mpi_50, "startFrame": 0, "endFrame": 100, "recordFrame": 0, "mediaType": 2, "trackIndex": 1}
        ])
        self.assertEqual(len(ret2), 0)
        self.assertEqual(len(tl.GetItemListInTrack("audio", 1)), 0)
        self.assertEqual(len(tl.GetItemListInTrack("audio", 2)), 1)

    def test_probe_e2_e4_e5_compound_custom_fps_and_extwav(self) -> None:
        # Compound clip returns None and exports OTIO Stack.1
        tl = self.mp.CreateEmptyTimeline("probe_cc")
        self.proj.SetCurrentTimeline(tl)
        self.mp.AppendToTimeline([{"mediaPoolItem": self.mpi_50, "startFrame": 0, "endFrame": 250, "recordFrame": 0}])
        all_items = tl.GetItemListInTrack("video", 1) + [
            it for tr in range(1, tl.GetTrackCount("audio") + 1) for it in tl.GetItemListInTrack("audio", tr)
        ]
        cc_ret = tl.CreateCompoundClip(all_items, {"name": "CC_50"})
        self.assertIsNone(cc_ret)
        self.assertEqual(len(tl.GetItemListInTrack("video", 1)), 1)
        self.assertEqual(tl.GetItemListInTrack("video", 1)[0].GetMediaPoolItem().GetClipProperty("Type"), "Compound")

        with tempfile.NamedTemporaryFile(suffix=".otio", delete=False) as f:
            otio_path = f.name
        try:
            self.assertTrue(tl.Export(otio_path, self.resolve.EXPORT_OTIO))
            with open(otio_path, encoding="utf-8") as f:
                otio = json.load(f)
            a1 = [t for t in otio["tracks"]["children"] if t["kind"] == "Audio"][0]
            self.assertEqual(a1["children"][0]["OTIO_SCHEMA"], "Stack.1")
            self.assertEqual(a1["children"][0]["metadata"]["Resolve_OTIO"]["Sequence Type"], "Compound Clip")
        finally:
            os.remove(otio_path)

        # Custom FPS 24 in 25fps project
        tl24 = self.mp.CreateEmptyTimeline("probe_24")
        self.assertTrue(tl24.SetSetting("useCustomSettings", "1"))
        self.assertFalse(tl24.SetSetting("timelineFrameRate", "29.97"))
        self.assertTrue(tl24.SetSetting("timelineFrameRate", "24"))
        self.assertEqual(tl24.GetSetting("timelineFrameRate"), 24.0)

        # External WAV linked to 24fps video
        tl25 = self.mp.CreateEmptyTimeline("probe_ext")
        tl25.SetStartTimecode("01:00:00:00")
        mpi24 = MockMediaPoolItem("/media/cam24.mov", fps=24.0, total_frames=240, audio_streams=[1])
        ext_wav = MockMediaPoolItem("/media/ext.wav", fps=25.0, total_frames=None, audio_streams=[1], clip_type="Audio")
        vr = self.mp.AppendToTimeline([{"mediaPoolItem": mpi24, "startFrame": 48, "endFrame": 144, "recordFrame": 90000, "mediaType": 1, "trackIndex": 1}])
        ar = self.mp.AppendToTimeline([{"mediaPoolItem": ext_wav, "startFrame": 125, "endFrame": 225, "recordFrame": 90000, "mediaType": 2, "trackIndex": 1}])
        tl25.SetClipsLinked(vr + ar, True)
        self.assertEqual(vr[0].GetDuration(True), 100.0)
        self.assertEqual(ar[0].GetDuration(True), 100.0)
        self.assertEqual(vr[0].GetLeftOffset(True), 50.0)
        self.assertEqual(ar[0].GetLeftOffset(True), 125.0)
        self.assertEqual(len(vr[0].GetLinkedItems()), 1)

    def test_probe_overlap_preserves_prior_clip_and_trims_incoming_left(self) -> None:
        tl = self.mp.CreateEmptyTimeline("probe_overlap")
        self.proj.SetCurrentTimeline(tl)
        self.mp.AppendToTimeline([
            {"mediaPoolItem": self.mpi_25, "startFrame": 10, "endFrame": 35, "recordFrame": 0, "mediaType": 2, "trackIndex": 1},
            {"mediaPoolItem": self.mpi_25, "startFrame": 50, "endFrame": 60, "recordFrame": 24, "mediaType": 2, "trackIndex": 1},
        ])
        items = tl.GetItemListInTrack("audio", 1)
        self.assertEqual(len(items), 2)
        self.assertEqual((items[0].GetStart(True), items[0].GetEnd(True), items[0].GetDuration(True), items[0].GetLeftOffset(True)), (0.0, 25.0, 25.0, 10.0))
        self.assertEqual((items[1].GetStart(True), items[1].GetEnd(True), items[1].GetDuration(True), items[1].GetLeftOffset(True)), (25.0, 34.0, 9.0, 51.0))


if __name__ == "__main__":
    unittest.main()
