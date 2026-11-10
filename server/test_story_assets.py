"""故事素材（图片 / 视频）静态读取的回归单测。

跑法：
    python server/test_story_assets.py

不启 HTTP：直接调 ``route_get``，数据目录指向临时目录。
回归的是「视频素材挂上来以后 <video> 能不能拖进度」：整份 read_bytes 的
``__file__`` 那条路不带 Range，视频必须走 ``__media__`` 交给 _stream_local；
图片不需要 Range，保持原来那条轻量路径。
"""

from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import app  # noqa: E402

PID = "epi_storyassets01"


class StoryAssetsRouteTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="ss-story-assets-")
        root = Path(self._tmp.name).resolve()
        self._saved_ws = app.HOLDER.workspace
        self.ws = app.HOLDER.set_dir(str(root), persist=False)
        self.ws.put_project({"id": PID, "name": "素材测试"})

    def tearDown(self) -> None:
        app.HOLDER.workspace = self._saved_ws
        self._tmp.cleanup()

    def _get(self, filename: str):
        return app.route_get(["projects", PID, "assets", filename], {})[1]

    def test_mime_table_covers_uploadable_video_formats(self) -> None:
        # 和前端 storyMedia.ts 的 VIDEO_EXTS 白名单一一对应
        for ext in (".mp4", ".webm", ".mov", ".m4v"):
            self.assertTrue(app.MIME_BY_EXT[ext].startswith("video/"), ext)
            self.assertIn(ext, app.STORY_VIDEO_EXTS, ext)
        for ext in (".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"):
            self.assertIn(ext, app.MIME_BY_EXT)
            self.assertNotIn(ext, app.STORY_VIDEO_EXTS)

    def test_video_assets_go_through_range_stream(self) -> None:
        for filename in ("story_a.mp4", "story_b.webm", "story_c.mov", "story_d.m4v"):
            self.ws.write_asset(PID, filename, b"fake-video-bytes")
            res = self._get(filename)
            self.assertIn("__media__", res, filename)
            self.assertNotIn("__file__", res, filename)
            self.assertEqual(Path(res["__media__"]).name, filename)

    def test_image_assets_keep_plain_file_path(self) -> None:
        for filename in ("story_a.png", "story_b.webp"):
            self.ws.write_asset(PID, filename, b"fake-image-bytes")
            res = self._get(filename)
            self.assertIn("__file__", res, filename)
            self.assertNotIn("__media__", res, filename)

    def test_missing_asset_reports_clearly(self) -> None:
        with self.assertRaises(Exception) as cm:
            self._get("story_missing.mp4")
        self.assertIn("素材不存在", str(cm.exception))


if __name__ == "__main__":
    unittest.main(verbosity=2)
