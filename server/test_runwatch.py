"""runwatch：原生 h3svc 任务表、进度搬运与收尾。

这里锁住的是「剧本台不接 ComfyUI」之后的合同：
  · 提交只打 ``POST /v1/generations``，请求体原样留给「沿用配方」；
  · 轮询只读 ``GET /v1/generations/{id}``，阶段 / 段号 / 步数原样搬进任务卡，
    百分比只许前进；
  · 404 一次就判死；连续连不上到阈值才判失联；
  · 收尾按 ``result.files[].segments`` 回收产物，地址走 ``/api/run/file``。
"""
from __future__ import annotations

import json
import tempfile
import time
import unittest
from pathlib import Path

import runwatch
from runwatch import RunWatchError, RunWatcher


BASE = "http://127.0.0.1:8199"


class FakeH3:
    """最小的 h3svc：按路径返回预置快照，顺手记下每次调用。"""

    def __init__(self) -> None:
        self.calls: list[tuple[str, str, dict | None]] = []
        self.remote: dict = {"id": "h3-1", "status": "queued", "progress": {}}
        self.submit: dict = {"id": "h3-1", "status": "queued", "progress": {}}
        self.submit_status = 200
        self.get_status = 200
        self.get_body: bytes | None = None

    def __call__(self, base, method, path, body=None, timeout=None, **_kw):
        self.calls.append((method, path, body))
        if method == "POST" and path == "/v1/generations":
            if self.submit_status != 200:
                return self.submit_status, "application/json", b'{"error":"bad body"}'
            return 200, "application/json", json.dumps(self.submit).encode()
        if method == "GET" and path.startswith("/v1/generations/"):
            if self.get_status != 200:
                return self.get_status, "application/json", self.get_body or b'{"error":"nope"}'
            return 200, "application/json", json.dumps(self.remote).encode()
        if method == "POST" and path.endswith("/cancel"):
            return 200, "application/json", json.dumps(self.remote).encode()
        return 404, "application/json", b'{"error":"unexpected"}'

    def paths(self) -> list[str]:
        return [p for _m, p, _b in self.calls]


def body_of(*, segments=3, indices=None, upscale=None, second_stage=None) -> dict:
    body: dict = {
        "kind": "series",
        "segments": [{"prompt": f"p{i}"} for i in range(segments)],
        "params": {"width": 768, "height": 1344, "frames": 121},
    }
    if indices is not None:
        body["indices"] = indices
    if upscale:
        body["upscale"] = upscale
    if second_stage:
        body["second_stage"] = second_stage
    return body


def meta(**over) -> dict:
    base = {
        "baseUrl": BASE,
        "episodeId": "ep1",
        "episodeName": "第 01 集",
        "templateName": "tpl",
        "configName": "c1",
        "workflowName": "ep1",
        "body": body_of(),
        "timeline": {"segments": [{"id": "seg01"}, {"id": "seg02"}, {"id": "seg03"}]},
    }
    base.update(over)
    return base


class HelperTest(unittest.TestCase):
    def test_second_stage_from_body(self) -> None:
        self.assertEqual(runwatch.second_stage_of_body(body_of()), "off")
        self.assertEqual(runwatch.second_stage_of_body(body_of(upscale={"scale": 2})), "pair")
        self.assertEqual(
            runwatch.second_stage_of_body(body_of(second_stage="direct")), "direct")

    def test_kind_and_duration(self) -> None:
        self.assertEqual(runwatch.kind_of_file("a.mp4"), "video")
        self.assertEqual(runwatch.kind_of_file("a.wav"), "audio")
        self.assertEqual(runwatch.kind_of_file("a.png"), "image")
        self.assertEqual(runwatch.fmt_duration(54000), "0:54")
        self.assertEqual(runwatch.fmt_duration(3_723_000), "1:02:03")
        self.assertEqual(runwatch.fmt_duration(0), "—")

    def test_empty_progress_shape(self) -> None:
        p = runwatch.empty_progress()
        for key in ("value", "max", "stage", "stagePercent", "phaseLabel",
                    "segment", "segmentTotal", "segmentsDone", "remainingSegments",
                    "activeSegments", "step", "stepTotal"):
            self.assertIn(key, p)
        self.assertEqual(p["value"], 0)
        self.assertEqual(p["activeSegments"], [])


class SubmitTest(unittest.TestCase):
    def setUp(self) -> None:
        self.h3 = FakeH3()
        self.w = RunWatcher(http=self.h3)

    def test_submit_records_and_posts_the_body(self) -> None:
        job = self.w.submit(meta())
        self.assertEqual(job["promptId"], "h3-1")
        self.assertEqual(job["h3JobId"], "h3-1")
        self.assertEqual(job["status"], "queued")
        self.assertEqual(job["segmentTotal"], 3)
        self.assertEqual(job["baseUrl"], BASE)
        self.assertEqual(self.h3.calls[0][0], "POST")
        self.assertEqual(self.h3.calls[0][1], "/v1/generations")
        self.assertEqual(self.h3.calls[0][2]["kind"], "series")
        # 配方留下来了：沿用配方重跑靠它，不靠 h3svc 校验后的 params
        self.assertEqual(self.w.recipe(job["id"])["kind"], "series")

    def test_timeline_hash_and_second_stage_are_recorded(self) -> None:
        job = self.w.submit(meta(body=body_of(upscale={"scale": 2})))
        self.assertTrue(job["timelineHash"])
        self.assertEqual(job["secondStage"], "pair")

    def test_only_segments_come_from_the_body(self) -> None:
        job = self.w.submit(meta(body=body_of(indices=[1, 2])))
        self.assertEqual(job["onlySegments"], [1, 2])

    def test_missing_base_is_a_400(self) -> None:
        with self.assertRaises(RunWatchError) as ctx:
            self.w.submit(meta(baseUrl=""))
        self.assertEqual(ctx.exception.status, 400)

    def test_http_failure_becomes_502(self) -> None:
        self.h3.submit_status = 500
        with self.assertRaises(RunWatchError) as ctx:
            self.w.submit(meta())
        self.assertEqual(ctx.exception.status, 502)
        self.assertIn("h3svc", str(ctx.exception))

    def test_interrupt_posts_cancel_and_marks(self) -> None:
        job = self.w.submit(meta())
        self.h3.remote = {"id": "h3-1", "status": "cancelled"}
        out = self.w.interrupt(job["id"])
        self.assertEqual(out["status"], "interrupted")
        self.assertIn("POST", [c[0] for c in self.h3.calls])
        self.assertTrue(any(p.endswith("/cancel") for p in self.h3.paths()))

    def test_interrupt_unknown_is_404(self) -> None:
        with self.assertRaises(RunWatchError) as ctx:
            self.w.interrupt("nope")
        self.assertEqual(ctx.exception.status, 404)


class ProgressTest(unittest.TestCase):
    def setUp(self) -> None:
        self.h3 = FakeH3()
        self.w = RunWatcher(http=self.h3)
        self.job = self.w.submit(meta())

    def test_percent_is_monotonic_and_stage_is_mapped(self) -> None:
        self.h3.remote = {
            "id": "h3-1",
            "status": "running",
            "progress": {"percent": 75, "stage": "seg 2/3 sample", "phase": "sample",
                         "stage_percent": 40, "segment": 2, "segment_total": 3},
        }
        self.w.refresh(self.job["id"])
        self.h3.remote = {
            "id": "h3-1",
            "status": "running",
            "progress": {"percent": 38, "phase": "decode", "stage_percent": 10},
        }
        job = self.w.refresh(self.job["id"])
        p = job["progress"]
        self.assertEqual(p["value"], 75)  # 只许前进
        self.assertEqual(p["max"], 100)
        self.assertEqual(p["phase"], "decode")
        self.assertEqual(p["phaseLabel"], "解码")
        self.assertEqual(p["segment"], 2)
        self.assertEqual(p["segmentTotal"], 3)
        self.assertEqual(p["stagePercent"], 10)

    def test_step_and_remaining_counts(self) -> None:
        self.h3.remote = {
            "id": "h3-1",
            "status": "running",
            "progress": {"percent": 50, "phase": "first_pass", "segment": 1,
                         "segment_total": 3, "segments_done": 0,
                         "remaining_segments": 2, "step": 2, "step_total": 4},
        }
        p = self.w.refresh(self.job["id"])["progress"]
        self.assertEqual((p["step"], p["stepTotal"]), (2, 4))
        self.assertEqual(p["segmentsDone"], 0)
        self.assertEqual(p["remainingSegments"], 2)
        self.assertEqual(p["phaseLabel"], "一采采样")

    def test_queued_turns_running_when_progress_starts(self) -> None:
        self.h3.remote = {
            "id": "h3-1", "status": "queued",
            "progress": {"percent": 3, "phase": "mapping"},
        }
        job = self.w.refresh(self.job["id"])
        self.assertEqual(job["status"], "running")
        self.assertTrue(job["startedAt"])

    def test_progress_line_carries_counts(self) -> None:
        p = runwatch.empty_progress()
        p.update({"phaseLabel": "一采采样", "segment": 2, "segmentTotal": 4,
                  "step": 3, "stepTotal": 5, "segmentsDone": 1,
                  "remainingSegments": 2, "stagePercent": 12.5})
        line = runwatch.RunWatcher._progress_line(p)
        self.assertIn("第 2/4 段", line)
        self.assertIn("采样 3/5 步", line)
        self.assertIn("已完成 1 段", line)
        self.assertIn("剩余 2 段", line)
        self.assertIn("本阶段 12.5%", line)

    def test_pre_sampling_report_does_not_latch_the_segment(self) -> None:
        """编码阶段六段各报一次自己的段号；不能把它钉在最后报的那一段上。"""
        self.h3.remote = {
            "id": "h3-1", "status": "running",
            "progress": {"percent": 20, "phase": "encode_text", "segment": 6,
                         "segment_total": 6, "segments_done": 0,
                         "remaining_segments": 6},
        }
        self.assertEqual(self.w.refresh(self.job["id"])["progress"]["segment"], 6)
        self.h3.remote = {
            "id": "h3-1", "status": "running",
            "progress": {"percent": 40, "phase": "sample", "segment": 2,
                         "segment_total": 6, "segments_done": 1,
                         "remaining_segments": 4},
        }
        p = self.w.refresh(self.job["id"])["progress"]
        self.assertEqual(p["segment"], 2)
        self.assertEqual(p["segmentsDone"], 1)

    def test_parallel_segments_are_a_set_not_one_number(self) -> None:
        self.h3.remote = {
            "id": "h3-1", "status": "running",
            "progress": {"percent": 50, "phase": "sample", "segment": 6,
                         "segment_total": 6, "segments_done": 1,
                         "remaining_segments": 3, "step": 4, "step_total": 30,
                         "active_segments": [1, 3, 5]},
        }
        p = self.w.refresh(self.job["id"])["progress"]
        self.assertEqual(p["activeSegments"], [1, 3, 5])
        # 三段并行时「第几段」是假话，不能挑其中一个冒充
        self.assertEqual(p["segment"], 0)
        line = runwatch.RunWatcher._progress_line(p)
        self.assertIn("3 段并行（第 1/3/5 段）", line)
        self.assertNotIn("第 6/6 段", line)
        self.assertIn("采样 4/30 步", line)

    def test_one_active_segment_is_the_current_segment(self) -> None:
        self.h3.remote = {
            "id": "h3-1", "status": "running",
            "progress": {"percent": 60, "phase": "sample", "segment": 2,
                         "segment_total": 6, "active_segments": [4]},
        }
        p = self.w.refresh(self.job["id"])["progress"]
        self.assertEqual(p["activeSegments"], [4])
        self.assertEqual(p["segment"], 4)
        self.assertIn("第 4/6 段", runwatch.RunWatcher._progress_line(p))

    def test_empty_active_segments_clears_the_segment(self) -> None:
        """编码 / 收尾阶段没有段占卡，空集要真的把「当前段」清掉。"""
        self.h3.remote = {
            "id": "h3-1", "status": "running",
            "progress": {"percent": 60, "phase": "sample", "segment": 4,
                         "segment_total": 6, "active_segments": [4]},
        }
        self.assertEqual(self.w.refresh(self.job["id"])["progress"]["segment"], 4)
        self.h3.remote = {
            "id": "h3-1", "status": "running",
            "progress": {"percent": 91, "phase": "encode", "segment": 4,
                         "segment_total": 6, "segments_done": 6,
                         "remaining_segments": 0, "active_segments": []},
        }
        p = self.w.refresh(self.job["id"])["progress"]
        self.assertEqual(p["activeSegments"], [])
        self.assertEqual(p["segment"], 0)
        self.assertNotIn("第 4/6 段", runwatch.RunWatcher._progress_line(p))


class FinishTest(unittest.TestCase):
    def setUp(self) -> None:
        self.h3 = FakeH3()
        self.w = RunWatcher(http=self.h3)
        self.job = self.w.submit(meta())

    def test_done_collects_segment_clips(self) -> None:
        self.h3.remote = {
            "id": "h3-1",
            "status": "succeeded",
            "finished_at": "2026-11-21T10:00:00Z",
            "progress": {"percent": 100, "phase": "done", "segment_total": 3},
            "result": {
                "files": [
                    {"name": "seg_0001.mp4", "bytes": 10, "segments": [0]},
                    {"name": "seg_0002.mp4", "bytes": 11, "segments": [1]},
                ]
            },
        }
        job = self.w.refresh(self.job["id"])
        self.assertEqual(job["status"], "done")
        self.assertEqual(len(job["outputs"]), 2)
        self.assertEqual(job["outputs"][0]["kind"], "video")
        self.assertEqual(job["outputs"][1]["segments"], [1])
        self.assertTrue(job["outputs"][0]["url"].startswith("/api/run/file?"))
        self.assertEqual(job["progress"]["value"], 100)
        self.assertEqual(job["progress"]["remainingSegments"], 0)

    def test_failed_maps_to_error_with_reason(self) -> None:
        self.h3.remote = {
            "id": "h3-1",
            "status": "failed",
            "finished_at": "2026-11-21T10:00:00Z",
            "error": "CUDA OOM",
            "error_detail": {"message": "第 2 段装不下"},
        }
        job = self.w.refresh(self.job["id"])
        self.assertEqual(job["status"], "error")
        self.assertIn("CUDA OOM", job["error"])
        self.assertIn("第 2 段", job["error"])

    def test_404_marks_lost_immediately(self) -> None:
        self.h3.get_status = 404
        self.h3.get_body = b'{"error":"no such job"}'
        job = self.w.refresh(self.job["id"])
        self.assertEqual(job["status"], "error")
        self.assertIn("查不到", job["error"])

    def test_misses_need_a_streak_before_losing_the_job(self) -> None:
        self.h3.get_status = 500
        self.h3.get_body = b'{"error":"busy"}'
        job = self.w.refresh(self.job["id"])
        self.assertEqual(job["status"], "queued")  # 一次抖动不算失联
        for _ in range(runwatch.POLL_MISS_MAX):
            self.w.refresh(self.job["id"])
        job = self.w.get(self.job["id"])
        self.assertEqual(job["status"], "error")
        self.assertIn("连续", job["error"])

    def test_status_reports_connections_by_base(self) -> None:
        self.h3.remote = {"id": "h3-1", "status": "running", "progress": {"percent": 5}}
        self.w.refresh(self.job["id"])
        st = self.w.status()
        self.assertTrue(st["ok"])
        self.assertEqual(st["active"], 1)
        self.assertIn(BASE, st["connections"])


class TickTest(unittest.TestCase):
    def test_tick_updates_the_tracked_job_not_a_copy(self) -> None:
        """后台轮询必须落在表里那一条上：状态和产物不能写进副本。"""
        h3 = FakeH3()
        w = RunWatcher(http=h3)
        job = w.submit(meta())
        h3.remote = {
            "id": "h3-1",
            "status": "succeeded",
            "finished_at": "2026-11-21T10:00:00Z",
            "progress": {"percent": 100, "phase": "done", "segment_total": 3},
            "result": {"files": [
                {"name": "seg_0001.mp4", "bytes": 10, "segments": [0]},
            ]},
        }
        w._tick()
        cur = w.get(job["id"])
        self.assertEqual(cur["status"], "done")
        self.assertEqual(len(cur["outputs"]), 1)
        self.assertEqual(cur["progress"]["value"], 100)

    def test_reconcile_also_polls_the_tracked_job(self) -> None:
        """reconcile 是同一个坑：对着副本写回，任务会永远停在 queued。"""
        h3 = FakeH3()
        w = RunWatcher(http=h3)
        job = w.submit(meta())
        h3.remote = {
            "id": "h3-1",
            "status": "succeeded",
            "finished_at": "2026-11-21T10:00:00Z",
            "progress": {"percent": 100, "phase": "done", "segment_total": 1},
            "result": {"files": [
                {"name": "seg_0001.mp4", "bytes": 10, "segments": [0]},
            ]},
        }
        w.reconcile()
        cur = w.get(job["id"])
        self.assertEqual(cur["status"], "done")
        self.assertEqual(len(cur["outputs"]), 1)


class PersistenceTest(unittest.TestCase):
    def test_save_reload_keeps_jobs_and_backfills_stage(self) -> None:
        h3 = FakeH3()
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "jobs.json"
            w = RunWatcher(http=h3, path_provider=lambda: path)
            job = w.submit(meta(body=body_of(upscale={"scale": 2})))
            w._save()

            raw = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(len(raw["jobs"]), 1)
            self.assertIn(job["id"], raw["recipes"])

            # 模拟旧档：secondStage 丢了，load 时从配方反推
            raw["jobs"][0].pop("secondStage", None)
            path.write_text(json.dumps(raw), encoding="utf-8")

            w2 = RunWatcher(http=h3, path_provider=lambda: path)
            w2.load()
            self.assertEqual(len(w2.jobs), 1)
            self.assertEqual(w2.jobs[0]["secondStage"], "pair")
            self.assertEqual(w2.recipe(job["id"])["kind"], "series")

    def test_forget_and_clear_finished(self) -> None:
        h3 = FakeH3()
        w = RunWatcher(http=h3)
        a = w.submit(meta())
        b = w.submit(meta())
        h3.remote = {"id": "h3-1", "status": "succeeded", "result": {"files": []}}
        w.refresh(a["id"])
        self.assertEqual(w.clear_finished(), 1)
        self.assertEqual([j["id"] for j in w.list_jobs()], [b["id"]])
        w.forget(b["id"])
        self.assertEqual(w.list_jobs(), [])

    def test_list_jobs_filters_by_episode(self) -> None:
        h3 = FakeH3()
        w = RunWatcher(http=h3)
        w.submit(meta(episodeId="ep1"))
        w.submit(meta(episodeId="ep2"))
        self.assertEqual(len(w.list_jobs("ep2")), 1)
        self.assertEqual(w.list_jobs("ep2")[0]["episodeId"], "ep2")


class LoopTest(unittest.TestCase):
    def test_loop_swallows_exceptions(self) -> None:
        def boom(*_a, **_kw):
            raise RuntimeError("炸了")

        h3 = FakeH3()
        w = RunWatcher(http=h3)
        w.submit(meta())
        # 提交成功后再让转发层炸：看守线程只能把错记进 last_error，不能死掉
        w.http = boom
        w._tick()
        self.assertIn("炸了", w.last_error)


if __name__ == "__main__":
    unittest.main()
