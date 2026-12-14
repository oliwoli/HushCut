#!/usr/bin/env python3
"""
Tests for HushCut.py's HTTP command server framing and taskResult reporting:
1. POST /command returns Content-Length + Connection: close immediately before long main() finishes,
   so Go's io.ReadAll never blocks and hits the 10s context deadline.
2. Invalid /command requests return 400 cleanly without double-writing HTTP headers/bodies.
3. When append_and_link_timeline_items fails (returns False), main() does NOT emit a duplicate
   status="success" taskResult after the error alert.
"""

from __future__ import annotations

import http.client
import json
import os
import sys
import threading
import time
import unittest
from http.server import HTTPServer
from typing import Any, Dict, List, Tuple

TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
BACKEND_DIR = os.path.dirname(TESTS_DIR)
SRC_DIR = os.path.join(BACKEND_DIR, "src")
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)
if SRC_DIR not in sys.path:
    sys.path.insert(0, SRC_DIR)

import HushCut  # type: ignore
from tests.mock_resolve import MockMediaPoolItem, MockResolve


class TestHTTPCommandServer(unittest.TestCase):
    def test_command_returns_content_length_before_long_main_finishes(self) -> None:
        server = HTTPServer(("127.0.0.1", 0), HushCut.PythonCommandHandler)
        port = server.server_address[1]
        server_thread = threading.Thread(target=server.serve_forever, daemon=True)
        server_thread.start()

        orig_token = HushCut.AUTH_TOKEN
        orig_main = HushCut.main
        orig_send = HushCut.send_message_to_go
        orig_pd = HushCut.PROJECT_DATA
        orig_make_new = HushCut.MAKE_NEW_TIMELINE

        sent_messages: List[Tuple[str, Any, Any]] = []
        main_started = threading.Event()
        main_finished = threading.Event()

        try:
            HushCut.AUTH_TOKEN = "test-auth-token"
            HushCut.PROJECT_DATA = None

            def fake_send(message_type: str, payload: Any, task_id: Any = None) -> bool:
                sent_messages.append((message_type, payload, task_id))
                return True

            def slow_main(sync: bool = False, task_id: str = "") -> None:
                main_started.set()
                time.sleep(0.8)
                sent_messages.append(("taskResult", {"status": "success", "taskID": task_id}, task_id))
                main_finished.set()

            HushCut.send_message_to_go = fake_send
            HushCut.main = slow_main

            payload = json.dumps({
                "command": "makeFinalTimeline",
                "params": {
                    "taskId": "task-123",
                    "makeNewTimeline": True,
                    "projectData": {
                        "project_name": "P",
                        "timeline": {
                            "name": "TL",
                            "fps": 25.0,
                            "project_fps": 25.0,
                            "start_timecode": "00:00:00:00",
                            "curr_timecode": "00:00:00:00",
                            "video_track_items": [],
                            "audio_track_items": [],
                        },
                        "files": {},
                    },
                },
            }).encode("utf-8")

            t0 = time.monotonic()
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5.0)
            conn.request(
                "POST",
                "/command",
                body=payload,
                headers={
                    "Content-Type": "application/json",
                    "Content-Length": str(len(payload)),
                    "Authorization": "Bearer test-auth-token",
                },
            )
            resp = conn.getresponse()
            body = resp.read()
            elapsed_read = time.monotonic() - t0
            conn.close()

            self.assertEqual(resp.status, 200)
            cl = resp.getheader("Content-Length")
            self.assertIsNotNone(cl, "Expected Content-Length header on /command response")
            self.assertEqual(int(cl), len(body))
            self.assertEqual(json.loads(body.decode("utf-8")), {"status": "accepted"})
            self.assertLess(
                elapsed_read,
                0.35,
                f"Expected /command HTTP body read to finish immediately before slow main() (took {elapsed_read:.3f}s)",
            )
            self.assertTrue(main_started.wait(timeout=1.0))
            self.assertFalse(main_finished.is_set(), "main() should still be running after HTTP response completed")
            self.assertTrue(main_finished.wait(timeout=2.0))
            self.assertEqual(sent_messages[0][0], "taskAck")
            self.assertEqual(sent_messages[0][2], "task-123")
        finally:
            HushCut.AUTH_TOKEN = orig_token
            HushCut.main = orig_main
            HushCut.send_message_to_go = orig_send
            HushCut.PROJECT_DATA = orig_pd
            HushCut.MAKE_NEW_TIMELINE = orig_make_new
            server.shutdown()
            server.server_close()

    def test_missing_project_data_returns_400_cleanly(self) -> None:
        server = HTTPServer(("127.0.0.1", 0), HushCut.PythonCommandHandler)
        port = server.server_address[1]
        server_thread = threading.Thread(target=server.serve_forever, daemon=True)
        server_thread.start()

        orig_token = HushCut.AUTH_TOKEN
        try:
            HushCut.AUTH_TOKEN = "test-auth-token"
            payload = json.dumps({
                "command": "makeFinalTimeline",
                "params": {"taskId": "task-bad"},
            }).encode("utf-8")

            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3.0)
            conn.request(
                "POST",
                "/command",
                body=payload,
                headers={
                    "Content-Type": "application/json",
                    "Content-Length": str(len(payload)),
                    "Authorization": "Bearer test-auth-token",
                },
            )
            resp = conn.getresponse()
            body = resp.read()
            conn.close()

            self.assertEqual(resp.status, 400)
            self.assertEqual(json.loads(body.decode("utf-8")).get("status"), "error")
        finally:
            HushCut.AUTH_TOKEN = orig_token
            server.shutdown()
            server.server_close()

    def test_main_does_not_send_success_when_append_returns_false(self) -> None:
        orig_resolve = HushCut.RESOLVE
        orig_proj = HushCut.PROJECT
        orig_tl = HushCut.TIMELINE
        orig_mp = HushCut.MEDIA_POOL
        orig_pd = HushCut.PROJECT_DATA
        orig_send = HushCut.send_message_to_go
        orig_alert = HushCut.send_result_with_alert
        orig_append = HushCut.append_and_link_timeline_items
        orig_unify = HushCut.unify_linked_items_in_project_data

        results: List[Dict[str, Any]] = []
        alerts: List[Tuple[str, str, str]] = []
        try:
            resolve = MockResolve("FailTest", project_fps=25.0)
            proj = resolve.GetProjectManager().GetCurrentProject()
            mp = proj.GetMediaPool()
            tl = mp.CreateEmptyTimeline("Main")
            mpi = MockMediaPoolItem("/media/a.mov", fps=25.0, total_frames=250, audio_streams=[1])
            mp.AppendToTimeline([{"mediaPoolItem": mpi, "startFrame": 0, "endFrame": 100, "recordFrame": 0}])

            HushCut.RESOLVE = resolve
            HushCut.PROJECT = proj
            HushCut.TIMELINE = tl
            HushCut.MEDIA_POOL = mp
            HushCut.get_project_data(proj, tl)

            HushCut.send_message_to_go = lambda mtype, payload, task_id=None: (
                results.append({"type": mtype, "payload": payload, "task_id": task_id}) or True
            )

            def fake_alert(title: str, msg: str, task_id: str = "", sev: str = "error") -> None:
                alerts.append((title, msg, task_id))
                results.append({
                    "type": "taskResult",
                    "payload": {"status": "error", "alertTitle": title, "alertMessage": msg},
                    "task_id": task_id,
                })

            HushCut.send_result_with_alert = fake_alert
            HushCut.unify_linked_items_in_project_data = lambda _p: None

            def fail_append(_create_new: bool = True, task_id: str = "") -> bool:
                HushCut.send_result_with_alert("Append / Link Error", "Operation failed after all retries.", task_id)
                return False

            HushCut.append_and_link_timeline_items = fail_append

            HushCut.main(sync=False, task_id="task-fail")

            task_results = [r for r in results if r["type"] == "taskResult"]
            self.assertEqual(len(alerts), 1)
            self.assertEqual(len(task_results), 1, f"Expected single error taskResult, got: {task_results}")
            self.assertEqual(task_results[0]["payload"]["status"], "error")
        finally:
            HushCut.RESOLVE = orig_resolve
            HushCut.PROJECT = orig_proj
            HushCut.TIMELINE = orig_tl
            HushCut.MEDIA_POOL = orig_mp
            HushCut.PROJECT_DATA = orig_pd
            HushCut.send_message_to_go = orig_send
            HushCut.send_result_with_alert = orig_alert
            HushCut.append_and_link_timeline_items = orig_append
            HushCut.unify_linked_items_in_project_data = orig_unify


if __name__ == "__main__":
    unittest.main()
