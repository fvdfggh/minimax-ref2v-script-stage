"""传输层单测：连接复用、流式上传、原子下载、请求体溢写。

这些行为错了不会惊动任何业务单测 —— 只会表现为「提交前卡很久」「播放黑屏」
「留档留下半截 mp4」。所以底部起一个真 HTTP 服务，走真实 socket：

* 同一个线程里两次 GET 必须复用同一条 TCP；
* 不可重放的 POST（提交任务）必须现开连接，不能在别人的连接上重发；
* multipart 上传是 chunked、边解压边发，且每个字节都到齐；
* 收片先写 ``.part``，短了宁可报错也不能留一个"看起来完整"的文件。

h3svc 那侧的 ``parse_range`` / ``save_part`` 也在这里守着（装在哪由
``H3SVC_HOME`` 指定，找不到就跳过）。
"""

from __future__ import annotations

import asyncio
import io
import os
import sys
import tempfile
import threading
import unittest
import urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import transfer  # noqa: E402


class _Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args) -> None:  # noqa: D401 —— 测试里不要日志
        pass

    def _reply(self, status: int, body: bytes, ctype: str = "application/json") -> None:
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_chunked(self) -> bytes:
        out = bytearray()
        while True:
            line = self.rfile.readline().strip()
            size = int(line.split(b";")[0] or b"0", 16)
            if size == 0:
                self.rfile.readline()
                break
            out += self.rfile.read(size)
            self.rfile.read(2)
        return bytes(out)

    def do_GET(self) -> None:
        server = self.server
        server.clients.add(self.client_address)
        server.calls.append(("GET", self.path, dict(self.headers)))
        if self.path.startswith("/missing"):
            self._reply(404, b'{"error": "nope"}')
            return
        if self.path.startswith("/short"):
            # 声明 4 KiB，只给 10 字节就断 —— 模拟对端中途掉线
            self.send_response(200)
            self.send_header("Content-Type", "video/mp4")
            self.send_header("Content-Length", "4096")
            self.end_headers()
            self.wfile.write(b"x" * 10)
            self.close_connection = True
            return
        body = server.body
        self.send_response(200)
        self.send_header("Content-Type", "video/mp4")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self) -> None:
        server = self.server
        server.clients.add(self.client_address)
        if self.headers.get("Transfer-Encoding", "").lower() == "chunked":
            body = self._read_chunked()
        else:
            length = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(length) if length else b""
        server.calls.append(("POST", self.path, body, dict(self.headers)))
        self._reply(200, b'{"name": "ok.bin"}')


class _Stub(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, body: bytes = b"") -> None:
        super().__init__(("127.0.0.1", 0), _Handler)
        self.body = body
        self.calls: list = []
        self.clients: set[tuple] = set()
        self.thread = threading.Thread(target=self.serve_forever, daemon=True)
        self.thread.start()

    @property
    def base(self) -> str:
        return f"http://127.0.0.1:{self.server_address[1]}"

    def stop(self) -> None:
        self.shutdown()
        self.server_close()


class TransferTest(unittest.TestCase):
    def setUp(self) -> None:
        self.stub = _Stub(body=b"media-bytes" * 1024)
        self.addCleanup(self.stub.stop)
        self._tmp = tempfile.TemporaryDirectory(prefix="ss-transfer-")
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)

    # ------------------------------------------------------------- 连接

    def test_get_reuses_one_connection(self) -> None:
        for _ in range(3):
            status, _ct, payload = transfer.request(self.stub.base, "GET", "/media")
            self.assertEqual(status, 200)
            self.assertEqual(payload, self.stub.body)
        self.assertEqual(len(self.stub.clients), 1, "同一线程的连续 GET 该复用连接")

    def test_non_replayable_post_uses_a_fresh_connection(self) -> None:
        for _ in range(2):
            status, _ct, _payload = transfer.request(
                self.stub.base, "POST", "/submit", body={"prompt": "x"})
            self.assertEqual(status, 200)
        self.assertEqual(len(self.stub.clients), 2, "提交任务不能借池里的连接重发")
        gets = [c for c in self.stub.calls if c[0] == "POST"]
        self.assertTrue(all(c[3].get("Connection") == "close" for c in gets))

    def test_http_error_status_is_returned_not_raised(self) -> None:
        status, _ct, payload = transfer.request(self.stub.base, "GET", "/missing")
        self.assertEqual(status, 404)
        self.assertIn(b"nope", payload)

    def test_open_stream_keeps_status_in_http_error(self) -> None:
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            transfer.open_stream(self.stub.base + "/missing")
        self.assertEqual(ctx.exception.code, 404)

    # ------------------------------------------------------------- 上传

    def test_upload_with_known_sizes_sends_content_length(self) -> None:
        small = b"small-entry" * 10
        big = os.urandom(5 * 1024 * 1024 + 7)

        def opener(data: bytes):
            return lambda: io.BytesIO(data)

        result = transfer.upload_folder(
            self.stub.base, "refs",
            [("a.bin", opener(small), len(small)),
             ("b.bin", opener(big), len(big))],
        )
        self.assertEqual(result.get("name"), "ok.bin")
        call = self.stub.calls[-1]
        self.assertEqual(call[0], "POST")
        self.assertIn("/upload/image?subfolder=refs", call[1])
        # 长度已知就不走 chunked：aiohttp 的 part 解析才能直读而不扫边界
        self.assertNotIn("Transfer-Encoding", call[3])
        self.assertEqual(int(call[3]["Content-Length"]), len(call[2]))
        body = call[2]
        self.assertIn(small, body)
        self.assertIn(big, body)
        self.assertIn(f"Content-Length: {len(small)}".encode(), body)
        self.assertIn(f"Content-Length: {len(big)}".encode(), body)
        self.assertIn(b'filename="a.bin"', body)
        self.assertIn(b'filename="b.bin"', body)

    def test_upload_without_sizes_falls_back_to_chunked(self) -> None:
        payload = b"unknown-length" * 5

        def opener():
            return io.BytesIO(payload)

        transfer.upload_folder(self.stub.base, "", [("a.bin", opener)])
        call = self.stub.calls[-1]
        self.assertEqual(call[3].get("Transfer-Encoding"), "chunked")
        self.assertNotIn("Content-Length", call[3])
        self.assertIn(payload, call[2])

    # ------------------------------------------------------------- 下载

    def test_stream_to_file_writes_then_renames(self) -> None:
        target = self.root / "out.mp4"
        size = transfer.stream_to_file(self.stub.base + "/media", target)
        self.assertEqual(size, len(self.stub.body))
        self.assertEqual(target.read_bytes(), self.stub.body)
        self.assertFalse(target.with_suffix(".mp4.part").exists())

    def test_truncated_download_leaves_nothing_behind(self) -> None:
        target = self.root / "out.mp4"
        with self.assertRaises(transfer.TransferError):
            transfer.stream_to_file(self.stub.base + "/short", target)
        self.assertFalse(target.exists(), "短了就不能留一个看起来完整的文件")
        self.assertFalse(target.with_suffix(".mp4.part").exists())

    # ------------------------------------------------------------- 溢写

    def test_spool_writes_exact_bytes(self) -> None:
        path = transfer.spool(io.BytesIO(b"zip-bytes" * 100), 900)
        self.addCleanup(path.unlink, missing_ok=True)
        self.assertEqual(path.read_bytes(), b"zip-bytes" * 100)

    def test_spool_rejects_short_and_oversized(self) -> None:
        with self.assertRaises(transfer.TransferError) as short:
            transfer.spool(io.BytesIO(b"ab"), 5)
        self.assertEqual(short.exception.status, 400)
        with self.assertRaises(transfer.TransferError) as big:
            transfer.spool(io.BytesIO(b"abcdef"), 6, limit=5)
        self.assertEqual(big.exception.status, 413)

    # --------------------------------------------------------- 错误分类

    def test_timeout_is_504_and_refused_is_502(self) -> None:
        self.assertEqual(transfer._net_error(TimeoutError("timed out"), 30).status, 504)
        self.assertEqual(
            transfer._net_error(ConnectionRefusedError(), 30).status, 502)


# --------------------------------------------------------------- h3svc 侧

def _video_service_dir() -> Path:
    """独立视频服务现在和剧本台一样摆在桌面；老机器上可能还在 comfyui 里。"""
    env = os.environ.get("H3SVC_HOME")
    if env:
        return Path(env)
    desktop = Path.home() / "Desktop"
    for cand in (desktop / "video_service", desktop / "comfyui" / "video_service"):
        if (cand / "h3svc" / "transfer.py").is_file():
            return cand
    return desktop / "video_service"


_VIDEO_SERVICE = _video_service_dir()
_H3_TRANSFER = _VIDEO_SERVICE / "h3svc" / "transfer.py"
if _H3_TRANSFER.is_file():
    # 不能 ``from h3svc import transfer``：服务器目录里的 ``h3svc.py`` 会先把
    # ``h3svc`` 这个名字占成模块，拿到的属性其实是本包自己的 ``transfer``。
    import importlib.util

    _spec = importlib.util.spec_from_file_location("h3svc_transfer", _H3_TRANSFER)
    h3_transfer = importlib.util.module_from_spec(_spec)
    _spec.loader.exec_module(h3_transfer)  # type: ignore[union-attr]
else:  # pragma: no cover —— 换机器时这组直接跳过
    h3_transfer = None


@unittest.skipUnless(h3_transfer is not None, "本机没有独立视频服务（h3svc）")
class H3RangeTest(unittest.TestCase):
    def test_full_range_and_suffix(self) -> None:
        self.assertEqual(h3_transfer.parse_range(None, 100), (0, 99, False))
        self.assertEqual(h3_transfer.parse_range("bytes=0-9", 100), (0, 9, True))
        self.assertEqual(h3_transfer.parse_range("bytes=10-", 100), (10, 99, True))
        self.assertEqual(h3_transfer.parse_range("bytes=-5", 100), (95, 99, True))

    def test_bad_range_raises(self) -> None:
        for header in ("items=0-1", "bytes=200-300", "bytes=9-3"):
            with self.assertRaises(h3_transfer.RangeError):
                h3_transfer.parse_range(header, 100)

    def test_empty_file(self) -> None:
        self.assertEqual(h3_transfer.parse_range(None, 0), (0, 0, False))


class _Part:
    def __init__(self, data: bytes, fail_after: int | None = None) -> None:
        self.data = data
        self.pos = 0
        self.fail_after = fail_after

    async def read_chunk(self, size: int) -> bytes:
        if self.fail_after is not None and self.pos >= self.fail_after:
            raise OSError("connection dropped")
        chunk = self.data[self.pos:self.pos + size]
        self.pos += len(chunk)
        return chunk


@unittest.skipUnless(h3_transfer is not None, "本机没有独立视频服务（h3svc）")
class H3SavePartTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="ss-h3-part-")
        self.root = Path(self._tmp.name)
        self.addCleanup(self._tmp.cleanup)

    def test_success_replaces_atomically(self) -> None:
        dest = self.root / "refs" / "a.png"
        dest.parent.mkdir(parents=True)
        dest.write_bytes(b"old")
        size = asyncio.run(h3_transfer.save_part(_Part(b"new-bytes"), dest))
        self.assertEqual(size, 9)
        self.assertEqual(dest.read_bytes(), b"new-bytes")
        self.assertFalse(dest.with_name("a.png.part").exists())

    def test_failure_keeps_old_file_and_no_partial(self) -> None:
        dest = self.root / "a.png"
        dest.write_bytes(b"old")
        with self.assertRaises(OSError):
            asyncio.run(h3_transfer.save_part(_Part(b"0123456789", fail_after=4), dest))
        self.assertEqual(dest.read_bytes(), b"old", "失败不该动已经有的那份")
        self.assertFalse(dest.with_name("a.png.part").exists())


if __name__ == "__main__":
    unittest.main(verbosity=2)
