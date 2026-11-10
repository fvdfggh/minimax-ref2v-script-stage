"""素材文件是「同名覆盖」语义，响应不能让浏览器把旧图缓存下来。

重拼主体参考图写回的还是 Picture1.png。之前 `_send_file` 一个缓存头都没有，
浏览器会按启发式规则缓存，URL 没变的 <img> / fetch 一直拿旧像素：界面上
「别处没变」，出图时参考图也是旧的，重出自然还是老样子。
"""

from __future__ import annotations

import io
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import app  # noqa: E402


class _FakeHandler:
    """只接住 _send_file 用到的几个输出方法，不起真实 HTTP 服务。"""

    def __init__(self) -> None:
        self.status = 0
        self.headers_sent: dict[str, str] = {}
        self.wfile = io.BytesIO()

    def send_response(self, code: int) -> None:
        self.status = code

    def send_header(self, key: str, value: str) -> None:
        self.headers_sent[key] = value

    def end_headers(self) -> None:
        pass

    def _cors(self) -> None:
        pass

    _send_file = app.Handler._send_file


class AssetCacheTest(unittest.TestCase):
    def test_同名覆盖后每次都吐最新像素且禁止缓存(self):
        with tempfile.TemporaryDirectory() as td:
            path = Path(td) / "Picture1.png"
            path.write_bytes(b"OLD")

            first = _FakeHandler()
            first._send_file(path)
            self.assertEqual(first.status, 200)
            self.assertEqual(first.headers_sent.get("Cache-Control"), "no-store")
            self.assertEqual(first.wfile.getvalue(), b"OLD")

            # 重拼覆盖同一个文件名，下一次读取必须拿到新图
            path.write_bytes(b"RECOMPOSED")
            second = _FakeHandler()
            second._send_file(path)
            self.assertEqual(second.wfile.getvalue(), b"RECOMPOSED")


if __name__ == "__main__":
    unittest.main()
