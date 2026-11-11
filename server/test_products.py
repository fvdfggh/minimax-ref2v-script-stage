"""段产物台账的单测：多后端、只同步一次、变化才同步。

跑法：python server/test_products.py
"""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))

import products  # noqa: E402

A = "http://10.0.0.2:8188"
B = "http://127.0.0.1:8188"

TL = {"segments": [{"id": "seg01"}, {"id": "seg02"}]}


def _reply(obj: Any, status: int = 200) -> tuple[int, str, bytes]:
    return status, "application/json", json.dumps(obj).encode("utf-8")


class FakeComfy:
    """两台假 ComfyUI：A 可以关机 / 回空缓存，B 有片。

    `latest` 模拟 history 最新一条 prompt id —— 改它就算「对面有变化」。
    """

    def __init__(self) -> None:
        self.latest = "prompt-1"
        self.down: set[str] = set()
        self.empty: set[str] = set()
        self.calls: list[tuple[str, str, str]] = []
        self.jobs: list[dict[str, Any]] = []

    def http(self, base: str, method: str, path: str, *, body: Any = None, timeout: float = 1.0):
        self.calls.append((base, method, path))
        if base in self.down:
            raise OSError("connection refused")
        if method == "GET" and path == "/queue":
            return _reply({"queue_running": [], "queue_pending": []})
        if method == "GET" and path.startswith("/history"):
            return _reply({self.latest: {}} if self.latest else {})
        if method == "POST" and path == products.STATUS_PATH:
            if base in self.empty:
                return _reply({"segments": []})
            src = (body or {}).get("source")
            rows = [
                {"index": 0, "hasClip": src == "1st", "hasFrames": False, "hasLatent": True, "stale": False},
                {"index": 1, "hasClip": False, "hasFrames": False, "hasLatent": False, "stale": False},
            ]
            return _reply({"segments": rows})
        if method == "POST" and path == products.SAMPLE_PATH:
            return _reply({"segments": [{"index": 0, "hasSecondLatent": True}]})
        return _reply({"error": "unknown"}, 404)

    def status_calls(self) -> list[tuple[str, str, str]]:
        return [c for c in self.calls if c[2] in (products.STATUS_PATH, products.SAMPLE_PATH)]


def make_hub(fake: FakeComfy, tmp: Path) -> products.ProductsHub:
    return products.ProductsHub(
        http=fake.http,
        path_provider=lambda: tmp / "segment-products.json",
        jobs_provider=lambda: list(fake.jobs),
    )


def register(hub: products.ProductsHub, **patch: Any) -> dict[str, Any]:
    body: dict[str, Any] = {
        "episodeId": "ep1",
        "baseUrl": A,
        "bases": [A, B],
        "workflowName": "ep1",
        "nodeId": "39",
        "timeline": TL,
    }
    body.update(patch)
    return hub.register(body)


class ProductsTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.fake = FakeComfy()
        self.hub = make_hub(self.fake, self.root)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_register_is_idempotent_and_bases_merge(self) -> None:
        first = register(self.hub)
        again = register(self.hub, bases=[A, B, "http://10.0.0.9:8188"])
        self.assertEqual(first["key"], again["key"])
        self.assertEqual(len(self.hub.scopes), 1)
        self.assertEqual(len(self.hub.scopes[first["key"]]["bases"]), 3)

    def test_timeline_change_is_a_new_scope(self) -> None:
        first = register(self.hub)
        second = register(self.hub, timeline={"segments": [{"id": "seg01"}]})
        self.assertNotEqual(first["key"], second["key"])
        self.assertEqual(len(self.hub.scopes), 2)

    def test_sync_once_then_only_on_change(self) -> None:
        key = register(self.hub)["key"]
        self.hub.tick()
        scope = self.hub.scopes[key]
        self.assertEqual(scope["revision"], 1)
        self.assertTrue(scope["syncedAt"])
        self.assertEqual(scope["servedBase"], A)
        self.assertEqual(scope["segments"][0]["first"]["hasClip"], True)
        self.assertEqual(scope["segments"][0]["sample"]["hasSecondLatent"], True)
        calls = len(self.fake.status_calls())
        self.assertEqual(calls, 3)  # 1st + 2nd + sample，一次就够

        self.hub.tick()  # 什么都没变
        self.assertEqual(len(self.fake.status_calls()), calls)

        self.fake.latest = "prompt-2"  # 对面跑完一条新任务
        self.hub.tick()
        self.assertEqual(len(self.fake.status_calls()), calls + 3)
        # 结果没变就不该刷 revision：前端不会白重绘 284 行
        self.assertEqual(self.hub.scopes[key]["revision"], 1)

    def test_new_done_job_triggers_one_sync(self) -> None:
        key = register(self.hub)["key"]
        self.hub.tick()
        before = len(self.fake.status_calls())
        self.fake.jobs = [
            {"promptId": "p-new", "status": "done", "episodeId": "ep1", "baseUrl": A}
        ]
        self.hub.tick()
        self.assertEqual(len(self.fake.status_calls()), before + 3)
        self.hub.tick()
        self.assertEqual(len(self.fake.status_calls()), before + 3)
        self.assertEqual(self.hub.scopes[key]["revision"], 1)

    def test_unknown_generation_never_rescans(self) -> None:
        key = register(self.hub)["key"]
        self.hub.tick()
        before = len(self.fake.status_calls())
        self.fake.down = {A, B}
        self.hub.tick()
        self.assertEqual(len(self.fake.status_calls()), before)
        self.assertIn("没应答", self.hub.backends[A]["lastError"])

    def test_primary_down_uses_second_backend(self) -> None:
        self.fake.down = {A}
        key = register(self.hub)["key"]
        self.hub.tick()
        self.assertEqual(self.hub.scopes[key]["servedBase"], B)
        self.assertEqual(self.hub.scopes[key]["segments"][0]["first"]["hasClip"], True)

    def test_online_but_empty_backend_does_not_win(self) -> None:
        """全 false 的正常响应不等于「整集没有片」，要继续问下一台。"""
        self.fake.empty = {A}
        key = register(self.hub)["key"]
        self.hub.tick()
        self.assertEqual(self.hub.scopes[key]["servedBase"], B)

    def test_all_down_keeps_last_known_result(self) -> None:
        key = register(self.hub)["key"]
        self.hub.tick()
        before = self.hub.scopes[key]["segments"]
        self.fake.down = {A, B}
        self.hub.request_sync({"key": key})
        self.hub.tick()
        self.assertEqual(self.hub.scopes[key]["segments"], before)
        self.assertTrue(self.hub.scopes[key]["probeError"])

    def test_snapshot_since_is_cheap(self) -> None:
        key = register(self.hub)["key"]
        self.hub.tick()
        snap = self.hub.snapshot("ep1")
        self.assertTrue(snap["changed"])
        self.assertEqual(snap["scopes"][0]["key"], key)
        unchanged = self.hub.snapshot("ep1", since=snap["revision"])
        self.assertFalse(unchanged["changed"])
        self.assertNotIn("scopes", unchanged)
        # 别集读不到这一集的台账
        self.assertEqual(self.hub.snapshot("other")["scopes"], [])

    def test_pending_scope_is_not_reported_as_no_clips(self) -> None:
        view = register(self.hub)
        self.assertTrue(view["pending"])
        self.assertEqual(view["syncedAt"], 0)
        self.assertEqual(self.hub.snapshot("ep1")["syncing"], True)

    def test_register_from_submit_picks_timeline(self) -> None:
        prompt = {
            "39": {"class_type": "MiniMaxH3DirectorOpt", "inputs": {"timeline_data": json.dumps(TL)}},
            "7": {"class_type": "SaveVideo", "inputs": {}},
        }
        job = {
            "episodeId": "ep1", "baseUrl": B, "workflowName": "ep1", "directorNodeId": "39",
        }
        view = self.hub.register_from_submit({"prompt": prompt}, job)
        self.assertTrue(view)
        self.assertEqual(self.hub.scopes[view["key"]]["nodeId"], "39")
        self.assertEqual(self.hub.scopes[view["key"]]["baseUrl"], B)
        self.assertIn("segments", self.hub.scopes[view["key"]]["timeline"])

    def test_persists_across_restart(self) -> None:
        key = register(self.hub)["key"]
        self.hub.tick()
        reopened = make_hub(self.fake, self.root)
        self.assertIn(key, reopened.scopes)
        self.assertEqual(reopened.scopes[key]["segments"][0]["first"]["hasClip"], True)


if __name__ == "__main__":
    unittest.main(verbosity=2)
