"""`/api/llm/models` 的单元测试：归一 baseUrl、只代理回环、解析两种列表形状。

模型列表原来由浏览器直连 8790，会被 CORS / 本机代理挡；转到后端之后，
这里最要紧的不是"能取到"，而是**不能变成一个任意 URL 的探针**。
"""

from __future__ import annotations

import json
import socket
import sys
import unittest
import urllib.error
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))

import app  # noqa: E402


class FakeResp:
    def __init__(self, payload: bytes) -> None:
        self.payload = payload

    def read(self) -> bytes:
        return self.payload

    def __enter__(self) -> "FakeResp":
        return self

    def __exit__(self, *args) -> bool:
        return False


class FakeOpener:
    def __init__(self, payload: bytes) -> None:
        self.payload = payload
        self.requests: list = []

    def open(self, req, timeout=None):
        self.requests.append(req)
        return FakeResp(self.payload)


class HubRootTest(unittest.TestCase):
    def test_从完整接口地址归一出根(self):
        self.assertEqual(
            app.hub_root("http://127.0.0.1:8790/v1/chat/completions"),
            "http://127.0.0.1:8790/v1",
        )

    def test_没有路径时补默认_v1(self):
        self.assertEqual(app.hub_root("127.0.0.1:8790"), "http://127.0.0.1:8790/v1")

    def test_localhost_也认(self):
        self.assertEqual(app.hub_root("http://localhost:8790/v1"), "http://localhost:8790/v1")

    def test_非回环地址直接拒绝(self):
        for raw in ("https://api.deepseek.com", "http://192.168.1.9:8790/v1", ""):
            with self.assertRaises(app.ApiError) as ctx:
                app.hub_root(raw)
            self.assertEqual(ctx.exception.status, 400)


class HubListModelsTest(unittest.TestCase):
    def test_解析_data_形状并带上_key(self):
        opener = FakeOpener(json.dumps({"data": [{"id": "m1"}, {"id": "m2"}]}).encode())
        with patch.object(app, "_LOCAL_OPENER", opener):
            out = app.hub_list_models("http://127.0.0.1:8790/v1", "sk-local")

        self.assertEqual(out, {"models": ["m1", "m2"]})
        req = opener.requests[0]
        self.assertTrue(req.full_url.endswith("/v1/models"))
        self.assertEqual(req.get_header("Authorization"), "Bearer sk-local")

    def test_没给_key_就不发_Authorization(self):
        opener = FakeOpener(json.dumps({"models": [{"name": "m3"}]}).encode())
        with patch.object(app, "_LOCAL_OPENER", opener):
            out = app.hub_list_models("http://127.0.0.1:8790/v1")

        self.assertEqual(out, {"models": ["m3"]})
        self.assertIsNone(opener.requests[0].get_header("Authorization"))

    def test_返回不是_JSON_时给_502(self):
        opener = FakeOpener(b"<html>oops</html>")
        with patch.object(app, "_LOCAL_OPENER", opener):
            with self.assertRaises(app.ApiError) as ctx:
                app.hub_list_models("http://127.0.0.1:8790/v1")
        self.assertEqual(ctx.exception.status, 502)

    def test_连不上时给_502_且带上地址(self):
        class DeadOpener:
            def open(self, req, timeout=None):
                raise OSError("refused")

        with patch.object(app, "_LOCAL_OPENER", DeadOpener()):
            with self.assertRaises(app.ApiError) as ctx:
                app.hub_list_models("http://127.0.0.1:8790/v1")
        self.assertEqual(ctx.exception.status, 502)
        self.assertIn("127.0.0.1:8790", ctx.exception.message)


class LlmModelsRouteTest(unittest.TestCase):
    def test_路由把结果原样交回(self):
        opener = FakeOpener(json.dumps({"data": [{"id": "m1"}]}).encode())
        raw = json.dumps({"baseUrl": "http://127.0.0.1:8790/v1", "apiKey": ""}).encode()
        with patch.object(app, "_LOCAL_OPENER", opener):
            status, result = app.route_post(["llm", "models"], {}, raw)
        self.assertEqual(status, 200)
        self.assertEqual(result, {"models": ["m1"]})

    def test_远端地址在路由层就被挡下(self):
        raw = json.dumps({"baseUrl": "https://example.com/v1"}).encode()
        with self.assertRaises(app.ApiError) as ctx:
            app.route_post(["llm", "models"], {}, raw)
        self.assertEqual(ctx.exception.status, 400)


class RaisingOpener:
    def __init__(self, exc: Exception) -> None:
        self.exc = exc
        self.requests: list = []

    def open(self, req, timeout=None):
        self.requests.append((req, timeout))
        raise self.exc


class HubCallErrorTest(unittest.TestCase):
    """读超时 ≠ 连不上。

    现场故障里 8790 一直在线，只是加载卡死；错误却写成
    「连不上 ComfyUI（http://127.0.0.1:8790/v1/images/generations）」，
    把排查方向直接带偏。这里把服务名和原因都钉死。
    """

    URL = "http://127.0.0.1:8790"
    PATH = "/v1/images/generations"

    def _call(self, exc: Exception, *, fn=None):
        opener = RaisingOpener(exc)
        with patch.object(app, "_LOCAL_OPENER", opener):
            with self.assertRaises(app.ApiError) as ctx:
                (fn or app.hub_call)(self.URL, "POST", self.PATH,
                                     body={"prompt": "x"}, timeout=420)
        return ctx.exception

    def test_裸_TimeoutError_说清是聚合服务没返回(self):
        err = self._call(TimeoutError("timed out"))
        self.assertEqual(err.status, 504)
        self.assertIn("聚合模型服务", err.message)
        self.assertIn("420s", err.message)
        self.assertIn("/v1/status", err.message)
        self.assertNotIn("连不上", err.message)

    def test_URLError_包着_socket_timeout_也按超时算(self):
        err = self._call(urllib.error.URLError(socket.timeout("timed out")))
        self.assertEqual(err.status, 504)
        self.assertIn("没返回", err.message)

    def test_真的连不上仍是_502_且指对服务(self):
        err = self._call(urllib.error.URLError(ConnectionRefusedError()))
        self.assertEqual(err.status, 502)
        self.assertIn("连不上 聚合模型服务", err.message)
        self.assertIn(self.PATH, err.message)

    def test_ComfyUI_那条路仍叫_ComfyUI(self):
        err = self._call(TimeoutError("timed out"), fn=app.comfy_call)
        self.assertEqual(err.status, 504)
        self.assertIn("ComfyUI 等了", err.message)
        self.assertNotIn("聚合模型服务", err.message)


if __name__ == "__main__":
    unittest.main()
