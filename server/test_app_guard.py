"""后端入口的几条边界：转发地址白名单、请求体上限。

这两条都是"平时看不出问题、出事就是大事"的地方：
* 代理地址不校验 → 后端替任何人去访问云主机元数据服务（SSRF）；
* 请求体不设上限 → 一个 Content-Length 就能把进程内存顶爆。

跑法：python server/test_app_guard.py
"""

from __future__ import annotations

import io
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import app  # noqa: E402


class ComfyBaseTest(unittest.TestCase):
    def test_loopback_is_allowed(self) -> None:
        self.assertEqual(app.comfy_base("127.0.0.1:8188"), "http://127.0.0.1:8188")
        self.assertEqual(app.comfy_base("http://localhost:8188/"), "http://localhost:8188")

    def test_lan_is_allowed(self) -> None:
        """ComfyUI 可能在隔壁工位那台机器上，局域网地址不能一刀切禁掉。"""
        self.assertEqual(app.comfy_base("192.168.1.20:8188"), "http://192.168.1.20:8188")
        self.assertEqual(app.comfy_base("10.0.0.5:8188"), "http://10.0.0.5:8188")

    def test_cloud_metadata_is_refused(self) -> None:
        """169.254.169.254 是云主机凭据的入口，绝不能由后端代取。"""
        with self.assertRaises(app.ApiError) as ctx:
            app.comfy_base("http://169.254.169.254/latest/meta-data/")
        self.assertIn("链路本地", str(ctx.exception))

    def test_unspecified_and_reserved_are_refused(self) -> None:
        for bad in ("http://0.0.0.0:8188", "http://224.0.0.1:8188"):
            with self.assertRaises(app.ApiError):
                app.comfy_base(bad)

    def test_default_when_empty(self) -> None:
        self.assertEqual(app.comfy_base(""), app.DEFAULT_COMFY)


class FakeHandler:
    """只凑 _json_body 需要的两个属性。"""

    def __init__(self, body: bytes, length: int | None = None) -> None:
        self.headers = {"Content-Length": str(len(body) if length is None else length)}
        self.rfile = io.BytesIO(body)


class JsonBodyTest(unittest.TestCase):
    def test_parses_object(self) -> None:
        self.assertEqual(app._json_body(FakeHandler(b'{"a":1}')), {"a": 1})  # type: ignore[arg-type]

    def test_empty_body_is_empty_object(self) -> None:
        self.assertEqual(app._json_body(FakeHandler(b"")), {})  # type: ignore[arg-type]

    def test_oversized_is_refused_before_reading(self) -> None:
        """超限要在 read 之前就拒：否则 rfile.read(length) 会照单全收。"""
        handler = FakeHandler(b"{}", length=app._JSON_LIMIT + 1)
        with self.assertRaises(app.ApiError) as ctx:
            app._json_body(handler)  # type: ignore[arg-type]
        self.assertEqual(ctx.exception.status, 413)

    def test_bad_json_is_400(self) -> None:
        with self.assertRaises(app.ApiError) as ctx:
            app._json_body(FakeHandler(b"{oops"))  # type: ignore[arg-type]
        self.assertEqual(ctx.exception.status, 400)


class VoiceFixQueueTest(unittest.TestCase):
    def test_falls_back_to_direct_call_without_queue(self) -> None:
        """队列没起来（命令行/测试）时仍走直连，不把这条接口弄坏。"""
        original_instance = app.hubwatch.instance
        original_fix = app.voice_service.fix
        calls: list[tuple[str, str]] = []

        def fake_fix(sample: str, desc: str = "", seed: int = 0, text=None, force: bool = False):
            calls.append((sample, desc))
            return {"id": "pack-1", "sample": sample}

        app.hubwatch.instance = lambda: None  # type: ignore[assignment]
        app.voice_service.fix = fake_fix  # type: ignore[assignment]
        try:
            out = app._voice_fix_queued({"sample": "a.wav", "desc": "少年音", "seed": 3})
        finally:
            app.hubwatch.instance = original_instance  # type: ignore[assignment]
            app.voice_service.fix = original_fix  # type: ignore[assignment]
        self.assertEqual(out["id"], "pack-1")
        self.assertEqual(calls, [("a.wav", "少年音")])


if __name__ == "__main__":
    unittest.main()
