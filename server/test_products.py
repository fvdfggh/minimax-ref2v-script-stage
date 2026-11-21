"""段产物台账的单测（原生 h3svc 版）：任务表倒推段行、二采可用性、revision。

跑法：python server/test_products.py

台账不再对 ComfyUI 扫盘：已完成任务（``runwatch`` 任务表）里的
``outputs[]`` 是唯一产物来源，一采/二采归属由任务的 ``secondStage`` 决定。
"""
from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))

import h3svc  # noqa: E402
import products  # noqa: E402

BASE = "http://127.0.0.1:8199"
OTHER = "http://10.0.0.2:8199"

TL = {"segments": [{"id": "seg01"}, {"id": "seg02"}]}
TL_HASH = h3svc.timeline_hash(TL)


def _reply(obj: Any, status: int = 200) -> tuple[int, str, bytes]:
    return status, "application/json", json.dumps(obj).encode("utf-8")


class FakeH3:
    """只应答 ``second_sample_status``；其余路径一律 404。"""

    def __init__(self) -> None:
        self.calls: list[tuple[str, str, str]] = []
        self.down = False
        self.rows = [
            {"index": 0, "hasLatent": True, "hasSecondLatent": False,
             "canSecondSample": True},
            {"index": 1, "hasLatent": True, "hasSecondLatent": True,
             "canSecondSample": False},
        ]

    def http(self, base: str, method: str, path: str, *, body: Any = None,
             timeout: float = 1.0):
        self.calls.append((base, method, path))
        if self.down:
            raise OSError("connection refused")
        if method == "GET" and path.endswith("/second_sample_status"):
            return _reply({"segments": self.rows})
        return _reply({"error": "unknown"}, 404)

    def status_calls(self) -> list[tuple[str, str, str]]:
        return [c for c in self.calls if c[2].endswith("/second_sample_status")]


def clip(index: int, *, job_id: str = "job-1") -> dict[str, Any]:
    name = f"seg_{index + 1:04d}.mp4"
    return {
        "kind": "video",
        "filename": name,
        "bytes": 100 + index,
        "segments": [index],
        "url": f"/api/run/file?job={job_id}&name={name}",
    }


def job(
    *,
    job_id: str = "job-1",
    h3_id: str = "h3-1",
    stage: str = "off",
    indices: tuple[int, ...] = (0, 1),
    episode: str = "ep1",
    timeline_hash: str = TL_HASH,
    total: int = 2,
    base: str = BASE,
    ended: int = 1_000,
    status: str = "done",
    outputs: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    return {
        "id": job_id,
        "promptId": h3_id,
        "h3JobId": h3_id,
        "episodeId": episode,
        "baseUrl": base,
        "status": status,
        "secondStage": stage,
        "timelineHash": timeline_hash,
        "segmentTotal": total,
        "submittedAt": ended - 10,
        "endedAt": ended,
        "outputs": outputs if outputs is not None else [
            clip(i, job_id=job_id) for i in indices
        ],
    }


def make_hub(fake: FakeH3, tmp: Path,
             jobs: list[dict[str, Any]] | None = None) -> products.ProductsHub:
    box = {"jobs": jobs or []}
    return products.ProductsHub(
        http=fake.http,
        path_provider=lambda: tmp / "segment-products.json",
        jobs_provider=lambda: list(box["jobs"]),
    ), box


def register(hub: products.ProductsHub, **patch: Any) -> dict[str, Any]:
    body: dict[str, Any] = {
        "episodeId": "ep1",
        "baseUrl": BASE,
        "bases": [BASE],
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
        self.fake = FakeH3()
        self.hub, self.box = make_hub(self.fake, self.root)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_register_is_idempotent_and_bases_merge(self) -> None:
        first = register(self.hub)
        again = register(self.hub, bases=[BASE, OTHER])
        self.assertEqual(first["key"], again["key"])
        self.assertEqual(len(self.hub.scopes), 1)
        self.assertEqual(self.hub.scopes[first["key"]]["bases"], [BASE, OTHER])

    def test_timeline_change_is_a_new_scope(self) -> None:
        first = register(self.hub)
        second = register(self.hub, timeline={"segments": [{"id": "seg01"}]})
        self.assertNotEqual(first["key"], second["key"])
        self.assertEqual(len(self.hub.scopes), 2)

    def test_done_job_fills_first_slot(self) -> None:
        key = register(self.hub)["key"]
        self.assertEqual(self.hub.scopes[key]["segments"], [])

        self.box["jobs"] = [job()]
        self.hub.tick()

        scope = self.hub.scopes[key]
        self.assertEqual(scope["revision"], 1)
        self.assertEqual(scope["servedBase"], BASE)
        self.assertEqual(len(scope["segments"]), 2)
        first = scope["segments"][0]["first"]
        self.assertTrue(first["hasClip"])
        self.assertEqual(first["filename"], "seg_0001.mp4")
        self.assertEqual(first["bytes"], 100)
        self.assertEqual(first["jobId"], "job-1")
        self.assertEqual(first["h3JobId"], "h3-1")
        self.assertTrue(first["url"].startswith("/api/run/file?"))
        self.assertFalse(scope["segments"][0]["second"]["hasClip"])

        self.hub.tick()  # 任务没变：revision 不该再涨
        self.assertEqual(self.hub.scopes[key]["revision"], 1)

    def test_second_pass_job_lands_in_second_slot(self) -> None:
        key = register(self.hub)["key"]
        self.box["jobs"] = [
            job(job_id="job-1", stage="off", ended=1000),
            job(job_id="job-2", h3_id="h3-2", stage="pair", indices=(0,), ended=2000),
        ]
        self.hub.tick()

        row0 = self.hub.scopes[key]["segments"][0]
        self.assertEqual(row0["first"]["jobId"], "job-1")
        self.assertEqual(row0["second"]["jobId"], "job-2")
        self.assertEqual(row0["second"]["filename"], "seg_0001.mp4")
        self.assertEqual(row0["jobId"], "job-2")
        self.assertEqual(row0["secondStage"], "pair")
        # 第二段只有一采
        self.assertFalse(self.hub.scopes[key]["segments"][1]["second"]["hasClip"])

    def test_jobs_from_other_episode_or_timeline_are_ignored(self) -> None:
        key = register(self.hub)["key"]
        self.box["jobs"] = [
            job(episode="ep2"),
            job(job_id="job-x", timeline_hash="deadbeef"),
            job(job_id="job-y", status="running"),
        ]
        self.hub.tick()
        self.assertEqual(self.hub.scopes[key]["segments"], [])

    def test_sample_status_fills_can_second(self) -> None:
        key = register(self.hub)["key"]
        self.box["jobs"] = [job(indices=(0, 1))]
        self.hub.tick()

        rows = self.hub.scopes[key]["segments"]
        self.assertTrue(rows[0]["sample"]["canSecondSample"])
        self.assertFalse(rows[1]["sample"]["canSecondSample"])
        self.assertTrue(rows[1]["sample"]["hasSecondLatent"])
        self.assertEqual(len(self.fake.status_calls()), 1)
        self.assertTrue(self.fake.status_calls()[0][2].endswith(
            "/v1/generations/h3-1/second_sample_status"))

        self.hub.tick()  # TTL 内不重复问
        self.assertEqual(len(self.fake.status_calls()), 1)

    def test_sample_probe_failure_keeps_last_known(self) -> None:
        key = register(self.hub)["key"]
        self.box["jobs"] = [job()]
        self.hub.tick()
        before = self.hub.scopes[key]["segments"]

        self.fake.down = True
        self.hub.request_sync({"key": key})
        self.hub.tick()

        self.assertEqual(self.hub.scopes[key]["segments"], before)
        self.assertTrue(self.hub.samples["h3-1"]["error"])

    def test_snapshot_since_is_cheap(self) -> None:
        key = register(self.hub)["key"]
        self.box["jobs"] = [job()]
        self.hub.tick()

        snap = self.hub.snapshot("ep1")
        self.assertTrue(snap["changed"])
        self.assertEqual(snap["scopes"][0]["key"], key)
        unchanged = self.hub.snapshot("ep1", since=snap["revision"])
        self.assertFalse(unchanged["changed"])
        self.assertNotIn("scopes", unchanged)
        self.assertEqual(self.hub.snapshot("other")["scopes"], [])

    def test_request_sync_marks_pending_until_next_tick(self) -> None:
        key = register(self.hub)["key"]
        self.box["jobs"] = [job()]
        self.hub.tick()
        self.assertFalse(self.hub.scopes[key]["pending"])

        queued = self.hub.request_sync({"key": key})
        self.assertEqual(queued["queued"], 1)
        self.assertTrue(self.hub.snapshot("ep1")["syncing"])
        self.hub.tick()
        self.assertFalse(self.hub.snapshot("ep1")["syncing"])

    def test_register_from_submit_picks_timeline(self) -> None:
        meta = {"timeline": TL}
        j = job(episode="ep1", base=BASE)
        j["workflowName"] = "ep1"
        j["directorNodeId"] = "39"
        view = self.hub.register_from_submit(meta, j)
        self.assertTrue(view)
        scope = self.hub.scopes[view["key"]]
        self.assertEqual(scope["nodeId"], "39")
        self.assertEqual(scope["baseUrl"], BASE)
        self.assertEqual(scope["segmentTotal"], 2)

    def test_persists_across_restart(self) -> None:
        key = register(self.hub)["key"]
        self.box["jobs"] = [job()]
        self.hub.tick()

        reopened, _box = make_hub(self.fake, self.root, jobs=self.box["jobs"])
        self.assertIn(key, reopened.scopes)
        self.assertTrue(reopened.scopes[key]["segments"][0]["first"]["hasClip"])

    def test_v1_ledger_is_dropped(self) -> None:
        path = self.root / "segment-products.json"
        path.write_text(json.dumps({"version": 1, "scopes": [{"key": "old"}]}),
                        encoding="utf-8")
        hub, _box = make_hub(self.fake, self.root)
        self.assertNotIn("old", hub.scopes)


if __name__ == "__main__":
    unittest.main(verbosity=2)
