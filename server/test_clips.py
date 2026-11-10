"""成片留档的幂等语义单测。

跑法：
    python server/test_clips.py

只测 ``route_post`` 那段逻辑，不启 HTTP、不连 ComfyUI：下载函数被换成往临时
目录写一个假 mp4，数据目录也整体指向临时目录，绝不碰用户真实的 clips.json。

回归的是「每次进剧本台都留一次档」：页面刷新后前端会把后端任务表里所有
done 任务重扫一遍，同一个来源不该反复下载、反复刷 at、反复重写 clips.json。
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

PID = "epi_testclips01"
BASE = "http://127.0.0.1:8188"


def _source(filename: str = "MiniMaxH3_Director_r2v_00001_.mp4") -> dict:
    return {
        "key": "seg01",
        "label": "seg01",
        "kind": "segment",
        "base": BASE,
        "filename": filename,
        "subfolder": "video",
        "type": "output",
    }


class ClipsIdempotenceTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="ss-clips-")
        root = Path(self._tmp.name).resolve()
        self._saved_ws = app.HOLDER.workspace
        self.ws = app.HOLDER.set_dir(str(root), persist=False)
        self.ws.put_project({"id": PID, "name": "留档测试"})
        self.download_calls: list[str] = []

    def tearDown(self) -> None:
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
        self.assertEqual(len(self.ws.get_clips(PID)), 1)
        self.assertTrue((self.ws.assets_dir(PID) / "clip_seg01.mp4").is_file())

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
        res = self._archive([_source("MiniMaxH3_Director_r2v_00002_.mp4")])
        self.assertEqual(len(res["saved"]), 1)
        self.assertEqual(len(self.download_calls), 2)
        self.assertEqual(
            res["items"][0]["source"]["filename"],
            "MiniMaxH3_Director_r2v_00002_.mp4",
        )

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
            {
                "key": "seg02", "label": "seg02", "kind": "segment",
                "base": BASE, "filename": "seg02.mp4",
                "subfolder": "video", "type": "output",
            },
        ])
        self.assertEqual(res["unchanged"], ["seg01"])
        self.assertEqual([r["key"] for r in res["saved"]], ["seg02"])
        self.assertEqual(len(self.download_calls), 2)
        self.assertEqual(len(res["items"]), 2)


if __name__ == "__main__":
    unittest.main(verbosity=2)
