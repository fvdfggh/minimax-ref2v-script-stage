"""剧本台本地媒资库（`medialib`）的测试。

要守住的是一条产品承诺：**剧本台里播的视频，字节来自剧本台自己**。
所以这里除了常规的单次收片 / 幂等 / 淘汰，还专门起了一个假的 ComfyUI，
用真实 HTTP 走一遍：

1. 第一次点开段片段 ⇒ 落一份到 ``<数据目录>/media/``，响应头 ``X-Media-Source: media``；
2. **把假 ComfyUI 关掉**（模拟"ComfyUI 没起 / 缓存被清"）⇒ 还是能播，
   体一致、头还是 ``media``；
3. 对面重渲染（台账给的 ``clipSize`` / ``clipMtime`` 变了）⇒ 重收，播的是新片；
4. 台账没给签名 ⇒ 一次都不重收（判不了新旧，就不搬第二遍）。

第 3 条的判据刻意**不来自播放请求**：播放路径不问来源任何一句（早先那条
每条 Range 一次 HEAD 的路已经拆了，见 medialib 的模块文档）。

跑法：python server/test_medialib.py
"""

from __future__ import annotations

import json
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import app  # noqa: E402
import medialib  # noqa: E402

#: 绕过本机 HTTPS_PROXY —— 和 app 内部那条「本机服务不走代理」一致。
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


# --------------------------------------------------------------- 假 ComfyUI


class _StubHandler(BaseHTTPRequestHandler):
    """只认段片段那一条路：GET 给 body。

    没有 ``do_HEAD`` —— 剧本台不再对来源发 HEAD 了（重不重收由台账的签名回答），
    这里也就不必假装支持它。
    """

    payload: bytes = b""
    etag: str = '"v1"'

    def do_GET(self) -> None:  # noqa: N802
        body = self.payload
        self.send_response(200)
        self.send_header("Content-Type", "video/mp4")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("ETag", self.etag)
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt: str, *args) -> None:  # noqa: D401 - 静音
        return


class ComfyStub:
    def __init__(self, payload: bytes = b"fake-mp4-v1" * 32, etag: str = '"v1"'):
        handler = type("H", (_StubHandler,), {"payload": payload, "etag": etag})
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.port = self.server.server_address[1]
        self.body = payload

    def set_body(self, payload: bytes, etag: str = "") -> None:
        """换一份内容 —— 模拟"同一段重渲染了，地址没变"。"""
        handler = self.server.RequestHandlerClass
        handler.payload = payload
        if etag:
            handler.etag = etag
        self.body = payload

    @property
    def base(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def stop(self) -> None:
        self.server.shutdown()
        self.server.server_close()


# --------------------------------------------------------------- 单元：收片


class MediaLibUnitTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="ss-media-")
        self.root = Path(self._tmp.name) / "media"
        medialib.reset()
        self.downloads: list[str] = []
        self.counter = 0
        medialib.configure(lambda: self.root, self._download)
        self.addCleanup(self._tmp.cleanup)
        self.addCleanup(medialib.reset)

    def _download(self, url: str, target: Path) -> int:
        self.downloads.append(url)
        self.counter += 1
        blob = f"clip-{self.counter}".encode("utf-8") * 64
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(blob)
        return len(blob)

    def _ident(self, index: int = 0, variant: str = "1st") -> dict[str, str]:
        return medialib.clip_ident("http://127.0.0.1:9", "39", "ep1", index, variant, "epi_a")

    def test_identity_is_order_insensitive_and_distinct_per_segment(self) -> None:
        a = self._ident(0)
        b = dict(reversed(list(a.items())))
        self.assertEqual(medialib.key_of("clip", a), medialib.key_of("clip", b))
        self.assertNotEqual(medialib.key_of("clip", a), medialib.key_of("clip", self._ident(1)))
        self.assertNotEqual(medialib.key_of("clip", a), medialib.key_of("clip", self._ident(0, "2nd")))
        # 换一台机器 = 另一份片（同名文件在两个 ComfyUI 上不同内容）
        other = dict(a, base="http://10.0.0.5:8188")
        self.assertNotEqual(medialib.key_of("clip", a), medialib.key_of("clip", other))

    def test_first_read_downloads_then_serves_local(self) -> None:
        ident = self._ident()
        url = medialib.clip_url("http://127.0.0.1:9", ident)
        path = medialib.resolve("clip", ident, url, ext=".mp4")
        self.assertIsNotNone(path)
        assert path is not None
        self.assertTrue(path.is_file())
        self.assertEqual(len(self.downloads), 1)
        # 地址探不动（这里根本没有服务）⇒ 继续用本地这份，不再下载
        again = medialib.resolve("clip", ident, url, ext=".mp4")
        self.assertEqual(again, path)
        self.assertEqual(len(self.downloads), 1)

    def test_truncated_local_file_is_refetched(self) -> None:
        ident = self._ident()
        url = medialib.clip_url("http://127.0.0.1:9", ident)
        path = medialib.resolve("clip", ident, url, ext=".mp4")
        assert path is not None
        path.write_bytes(b"x")  # 半写 / 被手工改过
        again = medialib.resolve("clip", ident, url, ext=".mp4")
        self.assertIsNotNone(again)
        self.assertEqual(len(self.downloads), 2)
        assert again is not None
        self.assertGreater(again.stat().st_size, 1)

    def test_broken_meta_is_refetched(self) -> None:
        ident = self._ident()
        url = medialib.clip_url("http://127.0.0.1:9", ident)
        path = medialib.resolve("clip", ident, url, ext=".mp4")
        assert path is not None
        path.with_suffix(".json").unlink()
        again = medialib.resolve("clip", ident, url, ext=".mp4")
        self.assertIsNotNone(again)
        self.assertEqual(len(self.downloads), 2)

    def test_download_failure_returns_none(self) -> None:
        """收不下来必须明确回 None —— 调用方据此退回原来的转发，而不是黑屏。"""

        def boom(url: str, target: Path) -> int:
            raise OSError("连不上")

        medialib.configure(lambda: self.root, boom)
        path = medialib.resolve("clip", self._ident(), "http://127.0.0.1:9/x", ext=".mp4")
        self.assertIsNone(path)

    def test_concurrent_reads_download_once(self) -> None:
        gate = threading.Barrier(3)
        calls: list[str] = []

        def slow(url: str, target: Path) -> int:
            calls.append(url)
            time.sleep(0.2)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(b"z" * 4096)
            return 4096

        medialib.configure(lambda: self.root, slow)
        ident = self._ident()
        url = medialib.clip_url("http://127.0.0.1:9", ident)
        out: list[Path | None] = []

        def worker() -> None:
            gate.wait()
            out.append(medialib.resolve("clip", ident, url, ext=".mp4"))

        threads = [threading.Thread(target=worker) for _ in range(2)]
        for t in threads:
            t.start()
        gate.wait()
        for t in threads:
            t.join(5)
        self.assertEqual(len(calls), 1)
        self.assertEqual(len(out), 2)
        self.assertTrue(all(p is not None for p in out))

    def test_warm_prefetches_in_background(self) -> None:
        ident = self._ident(7)
        url = medialib.clip_url("http://127.0.0.1:9", ident)
        self.assertTrue(medialib.warm("clip", ident, url, ext=".mp4"))
        deadline = time.time() + 5
        key = medialib.key_of("clip", ident)
        while time.time() < deadline:
            pending = key in medialib._PENDING
            if medialib.entry_path(key, ".mp4").is_file() and not pending:
                break
            time.sleep(0.02)
        self.assertTrue(medialib.entry_path(key, ".mp4").is_file())
        # 已经在本地了：再排一次不排
        self.assertFalse(medialib.warm("clip", ident, url, ext=".mp4"))

    def test_warm_refetches_only_when_signature_changed(self) -> None:
        """台账驱动的重收：签名没变一条都不排，变了才排一条。"""
        ident = self._ident(3)
        url = medialib.clip_url("http://127.0.0.1:9", ident)
        sig = {"size": 384, "mtime": 1000}
        self.assertTrue(medialib.warm("clip", ident, url, ext=".mp4", src=sig))
        self._wait_local(ident)
        self.assertEqual(len(self.downloads), 1)

        self.assertFalse(
            medialib.warm("clip", ident, url, ext=".mp4", src=dict(sig)),
            "签名没变不该再排一条",
        )
        self.assertTrue(
            medialib.warm("clip", ident, url, ext=".mp4", src={"size": 384, "mtime": 2000}),
            "签名变了要排一条重收",
        )
        deadline = time.time() + 5
        while time.time() < deadline and len(self.downloads) < 2:
            time.sleep(0.02)
        self.assertEqual(len(self.downloads), 2)

    def _wait_local(self, ident: dict[str, str]) -> None:
        key = medialib.key_of("clip", ident)
        deadline = time.time() + 5
        while time.time() < deadline:
            if medialib.entry_path(key, ".mp4").is_file() and key not in medialib._PENDING:
                return
            time.sleep(0.02)
        self.fail("预取没有落盘")

    def test_cap_evicts_oldest_first_and_keeps_the_new_one(self) -> None:
        old_cap = medialib.MAX_BYTES
        medialib.MAX_BYTES = 800  # 每份 384 字节：第四份落地时必须开始淘汰
        try:
            paths = []
            for i in range(4):
                ident = self._ident(i)
                url = medialib.clip_url("http://127.0.0.1:9", ident)
                path = medialib.resolve("clip", ident, url, ext=".mp4")
                assert path is not None
                paths.append(path)
                time.sleep(0.01)  # 让 mtime 拉开，淘汰顺序确定
            self.assertTrue(paths[-1].is_file())
            total = sum(size for _m, size, _p in medialib._entries())
            self.assertLessEqual(total, 800)
            self.assertFalse(paths[0].is_file(), "最旧的一份应该先被淘汰")
        finally:
            medialib.MAX_BYTES = old_cap

    def test_stats_and_clear(self) -> None:
        ident = self._ident()
        medialib.resolve("clip", ident, medialib.clip_url("http://127.0.0.1:9", ident), ext=".mp4")
        info = medialib.stats()
        self.assertEqual(info["count"], 1)
        self.assertGreater(info["bytes"], 0)
        self.assertEqual(medialib.clear(), 1)
        self.assertEqual(medialib.stats()["count"], 0)


# --------------------------------------------------------------- 单元：校验


class RevalidateTest(unittest.TestCase):
    """重渲染与「没给签名」两种情况。

    判据只有一条：台账给的签名（``clipSize`` / ``clipMtime``）。播放路径不再
    问来源任何一句，所以这里的断言全部落在"收了几次"上。
    """

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="ss-media2-")
        self.root = Path(self._tmp.name) / "media"
        medialib.reset()
        self.downloads = 0
        medialib.configure(lambda: self.root, self._download)
        self.stub = ComfyStub()
        self.addCleanup(self._tmp.cleanup)
        self.addCleanup(medialib.reset)
        self.addCleanup(self.stub.stop)

    def _download(self, url: str, target: Path) -> int:
        self.downloads += 1
        with OPENER.open(url, timeout=10) as resp:
            blob = resp.read()
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(blob)
        return len(blob)

    def _ident(self) -> dict[str, str]:
        return medialib.clip_ident(self.stub.base, "39", "ep1", 0, "1st", "epi_a")

    def _sig(self, mtime: int) -> dict[str, int]:
        return {"size": len(self.stub.body), "mtime": mtime}

    def test_changed_source_is_refetched(self) -> None:
        ident = self._ident()
        url = medialib.clip_url(self.stub.base, ident)
        first = medialib.resolve("clip", ident, url, ext=".mp4", src=self._sig(1000))
        assert first is not None
        self.assertEqual(first.read_bytes(), self.stub.body)
        self.assertEqual(self.downloads, 1)

        # 重渲染：地址不变，台账给的签名变了
        self.stub.set_body(b"fake-mp4-v2" * 40, etag='"v2"')
        second = medialib.resolve("clip", ident, url, ext=".mp4", src=self._sig(2000))
        assert second is not None
        self.assertEqual(second.read_bytes(), self.stub.body)
        self.assertEqual(self.downloads, 2)

    def test_unchanged_signature_is_never_refetched(self) -> None:
        ident = self._ident()
        url = medialib.clip_url(self.stub.base, ident)
        sig = self._sig(1000)
        first = medialib.resolve("clip", ident, url, ext=".mp4", src=sig)
        assert first is not None
        for _ in range(5):
            self.assertEqual(medialib.resolve("clip", ident, url, ext=".mp4", src=dict(sig)), first)
        self.assertEqual(self.downloads, 1, "签名没变就不该再收一份")

    def test_no_signature_never_refetches(self) -> None:
        """老节点不报签名：判不了新旧，就一直用本地这份。

        这条守的是"别退化成每次重收"——一次播放会连着来好几个 Range 请求。
        """
        ident = self._ident()
        url = medialib.clip_url(self.stub.base, ident)
        first = medialib.resolve("clip", ident, url, ext=".mp4")
        self.assertIsNotNone(first)
        for _ in range(3):
            self.assertEqual(medialib.resolve("clip", ident, url, ext=".mp4"), first)
        self.assertEqual(self.downloads, 1)


# --------------------------------------------------------------- 端到端


class ServeFromStoreTest(unittest.TestCase):
    """真起一个后端 + 一个假 ComfyUI，走真实 HTTP。"""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="ss-media3-")
        base = Path(self._tmp.name)
        self._saved_ws = app.HOLDER.workspace
        self._saved_auth = app.AUTH_REQUIRED
        ws = app.HOLDER.set_dir(str(base / "data"), persist=False)
        app.AUTH_REQUIRED = False
        medialib.reset()
        medialib.configure(lambda: ws.root / "media", app.download_comfy_media)
        self.stub = ComfyStub(b"segment-bytes" * 128)
        self.httpd = app._Server(("127.0.0.1", 0), app.Handler)
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

        self.addCleanup(self._tmp.cleanup)
        self.addCleanup(medialib.reset)
        self.addCleanup(self.stub.stop)
        self.addCleanup(self.httpd.server_close)
        self.addCleanup(self.httpd.shutdown)
        self.addCleanup(setattr, app, "AUTH_REQUIRED", self._saved_auth)
        self.addCleanup(setattr, app.HOLDER, "workspace", self._saved_ws)

    def _clip_url(self, base: str, index: int = 0) -> str:
        ident = medialib.clip_ident(base, "39", "ep1", index, "1st", "epi_a")
        qs = urllib.parse.urlencode(
            {
                "base": base,
                "node_id": "39",
                "workflow_name": "ep1",
                "index": str(index),
                "variant": "1st",
                "episode_id": "epi_a",
            }
        )
        return f"http://127.0.0.1:{self.port}/api/comfy/clip?{qs}"

    def _get(self, url: str) -> tuple[int, bytes, dict[str, str]]:
        with OPENER.open(url, timeout=20) as resp:
            return resp.status, resp.read(), dict(resp.headers)

    def test_playback_survives_comfyui_going_away(self) -> None:
        url = self._clip_url(self.stub.base)
        status, body, headers = self._get(url)
        self.assertEqual(status, 200)
        self.assertEqual(body, self.stub.body)
        self.assertEqual(headers.get("X-Media-Source"), "media")
        # 落盘了：<数据目录>/media/
        stored = list((app.HOLDER.ws.root / "media").rglob("*.mp4"))
        self.assertEqual(len(stored), 1)

        # ComfyUI 关掉（缓存被清 / 没起）：照样能播，字节还是剧本台自己那份
        self.stub.stop()
        status2, body2, headers2 = self._get(url)
        self.assertEqual(status2, 200)
        self.assertEqual(body2, self.stub.body)
        self.assertEqual(headers2.get("X-Media-Source"), "media")

        # 收不到片时仍要退回转发（不能让缓存层把播放打死）
        other = self._clip_url("http://127.0.0.1:9", index=5)
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            self._get(other)
        self.assertEqual(ctx.exception.code, 502)

    def test_image_is_not_cached(self) -> None:
        qs = urllib.parse.urlencode(
            {"base": self.stub.base, "filename": "a.png", "subfolder": "video", "type": "output"}
        )
        url = f"http://127.0.0.1:{self.port}/api/comfy/view?{qs}"
        status, body, headers = self._get(url)
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("X-Media-Source"), "comfy")
        self.assertFalse((app.HOLDER.ws.root / "media").exists())

    def test_full_film_streams_first_then_local(self) -> None:
        """整片几百兆：第一次先转发（不让页面为看一眼等下完），后台收完就本地化。"""
        qs = urllib.parse.urlencode(
            {
                "base": self.stub.base,
                "filename": "film_00001_.mp4",
                "subfolder": "video",
                "type": "output",
            }
        )
        url = f"http://127.0.0.1:{self.port}/api/comfy/view?{qs}"
        _status, body, headers = self._get(url)
        self.assertEqual(body, self.stub.body)
        self.assertEqual(headers.get("X-Media-Source"), "comfy")

        deadline = time.time() + 5
        while time.time() < deadline and medialib.stats()["count"] < 1:
            time.sleep(0.02)
        self.assertEqual(medialib.stats()["count"], 1, "整片应该已经收到本地")

        _status, body2, headers2 = self._get(url)
        self.assertEqual(body2, self.stub.body)
        self.assertEqual(headers2.get("X-Media-Source"), "media")

    def test_media_stats_and_clear(self) -> None:
        self._get(self._clip_url(self.stub.base))
        stats_url = f"http://127.0.0.1:{self.port}/api/media"
        with OPENER.open(stats_url, timeout=10) as resp:
            info = json.loads(resp.read().decode("utf-8"))
        self.assertEqual(info["count"], 1)
        req = urllib.request.Request(stats_url, method="DELETE")
        with OPENER.open(req, timeout=10) as resp:
            out = json.loads(resp.read().decode("utf-8"))
        self.assertEqual(out["removed"], 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
