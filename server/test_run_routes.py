"""运行路由的路径契约：前端调的 URL 必须真的落到后端某个分支上。

导出这条曾经写成 ``len(parts) == 5``，而前端调的是
``/api/run/jobs/{job}/export``（4 段）—— 请求一路走到「未知路径」，
交付页点导出永远失败，且单测都不碰路由，谁也发现不了。
"""
from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))

import app  # noqa: E402
import runwatch  # noqa: E402

BASE = "http://127.0.0.1:8199"


class ExportRouteTest(unittest.TestCase):
    def setUp(self) -> None:
        self.calls: list[tuple[str, str, dict | None]] = []
        self._saved = runwatch._WATCHER
        watcher = runwatch.RunWatcher(http=None)
        watcher.jobs = [{
            "id": "job-1", "promptId": "h3-1", "h3JobId": "h3-1",
            "baseUrl": BASE, "status": "done", "outputs": [],
        }]
        watcher._loaded = True
        runwatch._WATCHER = watcher

    def tearDown(self) -> None:
        runwatch._WATCHER = self._saved

    def _fake_call(self, base, method, path, body=None, timeout=None, **_kw):
        self.calls.append((method, path, body))
        return 200, "application/json", json.dumps(
            {"files": [{"name": "ep01.mp4", "segments": [0, 1]}], "skipped": []}
        ).encode()

    def test_export_route_matches_four_part_path(self) -> None:
        raw = json.dumps({"mode": "continuous", "indices": [0, 1]}).encode()
        with patch.object(app, "comfy_call", side_effect=self._fake_call):
            status, data = app.route_post(["run", "jobs", "job-1", "export"], {}, raw)
        self.assertEqual(status, 200)
        # 导出结果不带播放地址：h3svc 目录里的原件不给浏览器播，
        # 要播就先把文件留档进剧本台（交付页导出后自动做）。
        self.assertNotIn("url", data["files"][0])
        self.assertEqual(data["files"][0]["segments"], [0, 1])
        method, path, body = self.calls[-1]
        self.assertEqual(method, "POST")
        self.assertEqual(path, "/v1/generations/h3-1/export")
        self.assertEqual(body["mode"], "continuous")
        self.assertEqual(body["indices"], [0, 1])


if __name__ == "__main__":
    unittest.main(verbosity=2)
