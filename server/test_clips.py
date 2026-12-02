"""成片留档的幂等语义单测。

跑法：
    python server/test_clips.py

只测 ``route_post`` 那段逻辑，不启 HTTP、不连 h3svc：下载函数被换成往临时
目录写一个假 mp4，数据目录也整体指向临时目录，绝不碰用户真实的 clips.json。

产物出处现在是**原生任务表**：条目用 jobId/h3JobId 定位到 runwatch 里的
已完成任务，取片地址由任务输出反推；同一个出处不该反复下载、反复刷 at、
反复重写 clips.json。
"""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))

import app  # noqa: E402
import runwatch  # noqa: E402

PID = "epi_testclips01"
BASE = "http://127.0.0.1:8199"


def _output(index: int, *, filename: str, size: int = 10) -> dict:
    return {
        "kind": "video",
        "filename": filename,
        "bytes": size,
        "segments": [index],
        "url": f"/api/run/file?job=job-1&name={filename}",
    }


def _job(
    job_id: str = "job-1",
    h3_id: str = "h3-1",
    *,
    outputs: list[dict] | None = None,
    status: str = "done",
) -> dict:
    return {
        "id": job_id,
        "promptId": h3_id,
        "h3JobId": h3_id,
        "baseUrl": BASE,
        "status": status,
        "outputs": outputs if outputs is not None else [
            _output(0, filename="seg_0001.mp4"),
            _output(1, filename="seg_0002.mp4"),
        ],
    }


def _source(key: str = "seg01", index: int = 0, *, job_id: str = "job-1",
            h3_id: str = "h3-1") -> dict:
    return {
        "key": key,
        "label": key,
        "kind": "segment",
        "jobId": job_id,
        "h3JobId": h3_id,
        "base": BASE,
        "index": index,
    }


class ClipsIdempotenceTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="ss-clips-")
        root = Path(self._tmp.name).resolve()
        self._saved_ws = app.HOLDER.workspace
        self.ws = app.HOLDER.set_dir(str(root), persist=False)
        self.ws.put_project({"id": PID, "name": "留档测试"})
        self.download_calls: list[str] = []

        self._saved_watcher = runwatch._WATCHER
        self.watcher = runwatch.RunWatcher(http=None)
        self.watcher.jobs = [
            _job(),
            _job("job-2", "h3-2", outputs=[
                _output(0, filename="seg_0001_r2.mp4", size=20),
                _output(1, filename="seg_0002_r2.mp4", size=21),
            ]),
        ]
        self.watcher._loaded = True
        runwatch._WATCHER = self.watcher

    def tearDown(self) -> None:
        runwatch._WATCHER = self._saved_watcher
        app.HOLDER.workspace = self._saved_ws
        self._tmp.cleanup()

    def _download(self, url: str, target: Path) -> int:
        self.download_calls.append(url)
        target.parent.mkdir(parents=True, exist_ok=True)
        payload = b"fake-mp4-bytes" * 64
        target.write_bytes(payload)
        return len(payload)

    def _post(self, items: list[dict], force: bool = False):
        raw = json.dumps({"items": items, "force": force}).encode("utf-8")
        return app.route_post(["projects", PID, "clips"], {}, raw)[1]

    def _archive(self, items: list[dict], force: bool = False):
        with patch.object(app, "download_comfy_media", side_effect=self._download):
            return self._post(items, force)

    def test_first_archive_downloads_and_writes(self) -> None:
        res = self._archive([_source()])
        self.assertEqual(len(res["saved"]), 1)
        self.assertEqual(res["unchanged"], [])
        self.assertEqual(len(self.download_calls), 1)
        self.assertTrue(self.download_calls[0].endswith(
            "/v1/generations/h3-1/files/seg_0001.mp4"))
        self.assertEqual(len(self.ws.get_clips(PID)), 1)
        self.assertTrue((self.ws.assets_dir(PID) / "clip_seg01.mp4").is_file())
        self.assertEqual(
            res["items"][0]["source"],
            {"base": BASE, "job": "h3-1", "filename": "seg_0001.mp4"},
        )

    def test_export_origin_downloads_from_exports_dir(self) -> None:
        # 导出片写在 output/<job>/exports/ 下，文件名带 uuid，/files/ 根本取不到
        res = self._archive([{
            "key": "seg01", "label": "seg01", "kind": "segment",
            "jobId": "job-1", "h3JobId": "h3-1", "base": BASE,
            "filename": "segment_export_seg_01_ab12cd.mp4", "origin": "export",
        }])
        self.assertEqual(len(res["saved"]), 1)
        self.assertTrue(self.download_calls[0].endswith(
            "/v1/generations/h3-1/exports/segment_export_seg_01_ab12cd.mp4"))
        self.assertEqual(res["items"][0]["source"]["origin"], "export")

    def test_same_source_again_is_a_no_op(self) -> None:
        first = self._archive([_source()])
        at = first["saved"][0]["at"]
        clips_path = self.ws.clips_path(PID)
        mtime = clips_path.stat().st_mtime_ns

        with patch.object(self.ws, "put_clips", wraps=self.ws.put_clips) as spy:
            res = self._archive([_source()])
            self.assertEqual(spy.call_count, 0, "全是重复请求时不该写 clips.json")

        self.assertEqual(res["saved"], [])
        self.assertEqual(res["unchanged"], ["seg01"])
        self.assertEqual(len(self.download_calls), 1, "不该重新下载")
        self.assertEqual(res["items"][0]["at"], at, "不该刷新留档时间")
        self.assertEqual(clips_path.stat().st_mtime_ns, mtime)

    def test_force_always_re_downloads(self) -> None:
        self._archive([_source()])
        res = self._archive([_source()], force=True)
        self.assertEqual(len(res["saved"]), 1)
        self.assertEqual(res["unchanged"], [])
        self.assertEqual(len(self.download_calls), 2)

    def test_new_source_re_downloads(self) -> None:
        self._archive([_source()])
        res = self._archive([_source(job_id="job-2", h3_id="h3-2")])
        self.assertEqual(len(res["saved"]), 1)
        self.assertEqual(len(self.download_calls), 2)
        self.assertEqual(
            res["items"][0]["source"]["filename"], "seg_0001_r2.mp4")

    def test_missing_local_file_re_downloads(self) -> None:
        self._archive([_source()])
        (self.ws.assets_dir(PID) / "clip_seg01.mp4").unlink()
        res = self._archive([_source()])
        self.assertEqual(len(res["saved"]), 1)
        self.assertEqual(len(self.download_calls), 2)

    def test_mixed_batch_only_downloads_the_new_one(self) -> None:
        self._archive([_source()])
        res = self._archive([
            _source(),
            _source("seg02", 1, job_id="job-2", h3_id="h3-2"),
        ])
        self.assertEqual(res["unchanged"], ["seg01"])
        self.assertEqual([r["key"] for r in res["saved"]], ["seg02"])
        self.assertEqual(len(self.download_calls), 2)
        self.assertEqual(len(res["items"]), 2)

    def test_item_without_job_id_falls_back_to_recent_done_job(self) -> None:
        # 模板试拍那条路只带 base + 段号 + 文件名：按已完成任务里含该段的最近一条认
        res = self._archive([
            {"key": "seg01", "label": "seg01", "kind": "segment",
             "base": BASE, "index": 0, "filename": "trial_out.mp4"},
        ])
        self.assertEqual(len(res["saved"]), 1)
        self.assertEqual(res["items"][0]["source"]["job"], "h3-1")
        self.assertEqual(res["items"][0]["source"]["filename"], "trial_out.mp4")

    def test_item_with_no_job_and_no_filename_fails(self) -> None:
        res = self._archive([{"key": "seg01", "label": "seg01", "kind": "segment"}])
        self.assertEqual(res["saved"], [])
        self.assertEqual(len(res["failed"]), 1)
        self.assertIn("任务 id", res["failed"][0]["reason"])

    def test_unknown_job_fails(self) -> None:
        res = self._archive([_source(job_id="nope", h3_id="nope")])
        self.assertEqual(res["saved"], [])
        self.assertEqual(len(res["failed"]), 1)
        self.assertIn("找不到", res["failed"][0]["reason"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
