"""卡片预览 gif 的单测。

跑法：
    python server/test_preview.py

不启 HTTP、不连 ComfyUI：只用本机 ffmpeg 现造一段 1 秒的测试片，验证
「请求 .gif → 在 mp4 旁边生成一张会动的图 → 再请求就直接复用」。

回归的是三件事：
  ① 请求的从来不是整条 mp4（卡片上不该出现完整视频）；
  ② 同一份留档第二次进页面不重压；
  ③ 留档被换掉（mp4 更新）之后，旧预览不能继续冒充新片。
"""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import app  # noqa: E402
import preview  # noqa: E402

MP4_NAME = "tpl_seed.mp4"


def _make_mp4(path: Path) -> bool:
    """用 ffmpeg 现造一段能解码的小片；没有 ffmpeg 就跳过这一组测试。"""
    exe = preview.ffmpeg_exe()
    if not exe:
        return False
    path.parent.mkdir(parents=True, exist_ok=True)
    proc = subprocess.run(
        [
            exe, "-y", "-v", "error",
            "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=12:duration=1",
            "-pix_fmt", "yuv420p", str(path),
        ],
        capture_output=True,
        timeout=120,
    )
    return proc.returncode == 0 and path.is_file() and path.stat().st_size > 0


class TemplatePreviewTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="ss-gif-")
        self._saved_ws = app.HOLDER.workspace
        self.ws = app.HOLDER.set_dir(str(Path(self._tmp.name).resolve()), persist=False)
        self.mp4 = self.ws.templates_clips_dir() / MP4_NAME
        if not _make_mp4(self.mp4):
            self.skipTest("本机没有可用的 ffmpeg，压不出预览")

    def tearDown(self) -> None:
        app.HOLDER.workspace = self._saved_ws
        self._tmp.cleanup()

    def _get_gif(self) -> Path:
        status, body = app.route_get(["templates", "clips", "tpl_seed.gif"], {})
        self.assertEqual(status, 200)
        path = Path(body["__media__"])
        self.assertTrue(path.is_file())
        return path

    def test_gif_is_made_next_to_the_mp4(self) -> None:
        gif = self._get_gif()
        self.assertEqual(gif, self.mp4.with_suffix(".gif"))
        self.assertEqual(gif.read_bytes()[:6], b"GIF89a")
        # 2.5s × 10fps 封顶：一张卡片图不该比片子还大
        self.assertGreater(gif.stat().st_size, 0)
        self.assertLess(gif.stat().st_size, 4 << 20)

    def test_second_request_reuses_the_file(self) -> None:
        first = self._get_gif()
        stamp = first.stat().st_mtime_ns
        second = self._get_gif()
        self.assertEqual(second, first)
        self.assertEqual(second.stat().st_mtime_ns, stamp, "同一份留档不该重压一遍")

    def test_replaced_clip_gets_a_new_preview(self) -> None:
        gif = self._get_gif()
        old = gif.stat().st_mtime_ns
        # 重收了一份新片：mp4 比 gif 新，旧预览必须作废
        future = self.mp4.stat().st_mtime + 5
        os.utime(self.mp4, (future, future))
        fresh = self._get_gif()
        self.assertGreater(fresh.stat().st_mtime_ns, old)

    def test_missing_clip_is_404(self) -> None:
        self.mp4.unlink()
        with self.assertRaises(app.ApiError) as ctx:
            app.route_get(["templates", "clips", "tpl_seed.gif"], {})
        self.assertEqual(ctx.exception.status, 404)

    def test_mp4_request_does_not_make_a_gif(self) -> None:
        # 要全片就是全片：别顺手压一张出来（用户点的是「原片」）
        status, body = app.route_get(["templates", "clips", MP4_NAME], {})
        self.assertEqual(status, 200)
        self.assertEqual(Path(body["__media__"]), self.mp4)
        self.assertFalse(self.mp4.with_suffix(".gif").exists())

    def test_delete_takes_preview_and_source_with_it(self) -> None:
        self._get_gif()
        meta = self.mp4.with_suffix(".json")
        meta.write_text("{}", encoding="utf-8")
        self.ws.delete_template_clip(MP4_NAME)
        self.assertFalse(self.mp4.exists())
        self.assertFalse(self.mp4.with_suffix(".gif").exists())
        self.assertFalse(meta.exists())

    def test_list_ignores_preview_files(self) -> None:
        self._get_gif()
        self.assertEqual(self.ws.list_template_clips(), [MP4_NAME])


if __name__ == "__main__":
    unittest.main(verbosity=2)
