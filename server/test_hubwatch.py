"""hubwatch（聚合模型串行队列）的单元测试。

队列的正确性只有两件事值得较真：**一次只让一条占卡**，以及**产物落在盘上而
不是落在某个页面的 await 里**。其余（取消、清档、落盘恢复）都是围着这两条转。
"""

from __future__ import annotations

import base64
import json
import tempfile
import threading
import time
import unittest
from pathlib import Path
from typing import Any

import hubwatch


def png_b64(seed: int = 1) -> str:
    """一张合法得起来的假 png（base64 长度过 4096 才会被当成参考图外置）。"""
    return "data:image/png;base64," + base64.b64encode(bytes([seed]) * 6000).decode()


def real_b64() -> str:
    return base64.b64encode(b"PIXEL" * 2000).decode()


class FakeHub:
    """假聚合服务：记调用、可控耗时、可控返回。"""

    def __init__(self) -> None:
        self.calls: list[tuple[str, str]] = []
        self.inside = 0
        self.max_inside = 0
        self.lock = threading.Lock()
        self.delay = 0.0
        self.responses: dict[str, Any] = {}
        self.default = (200, "application/json",
                        b'{"data":[{"b64_json":"' + real_b64().encode() + b'"}]}')
        self.events: list[dict[str, Any]] = []
        self.fail_path: str | None = None

    def reply(self, path: str, status: int, ct: str, payload: Any) -> None:
        if isinstance(payload, (bytes, bytearray)):
            self.responses[path] = (status, ct, bytes(payload))
        else:
            self.responses[path] = (status, ct, json.dumps(payload, ensure_ascii=False).encode("utf-8"))

    def __call__(self, base: str, method: str, path: str, *, body=None, raw=None,
                 content_type=None, timeout: float = 30.0):
        key = path.split("?")[0]
        # 只有真正提交的生成调用算「占卡」。事件轮询只是看一眼进度，把它也计进
        # 并发，max_inside 永远是 2 —— 那正是这条队列拼命要避免的事，别自己吓自己。
        counts = method == "POST"
        if counts:
            self.calls.append((method, key))
            if self.delay:
                with self.lock:
                    self.inside += 1
                    self.max_inside = max(self.max_inside, self.inside)
        try:
            if counts and self.delay:
                time.sleep(self.delay)
            if key == "/v1/events":
                # 真 hub 按 since 过滤，假的一样要过滤：不然测不出「游标没推进 → 事件重放」
                since = 0
                for pair in path.partition("?")[2].split("&"):
                    if pair.startswith("since=") and pair[6:].isdigit():
                        since = int(pair[6:])
                rows = [e for e in self.events if int(e.get("seq") or 0) > since]
                return 200, "application/json", json.dumps({"ok": True, "events": rows}).encode()
            if self.fail_path and key == self.fail_path:
                return 502, "application/json", json.dumps({"error": "显存不够", "detail": "CUDA OOM"}).encode()
            return self.responses.get(key, self.default)
        finally:
            if counts and self.delay:
                with self.lock:
                    self.inside -= 1


class Space:
    """假数据目录 + 假素材写入。"""

    def __init__(self, tmp: Path) -> None:
        self.root = tmp / "data"
        self.root.mkdir(parents=True, exist_ok=True)
        self.refs = self.root / "hub-refs"
        self.files: dict[str, bytes] = {}

    def save(self, pid: str, name: str, data: bytes) -> str:
        self.files[f"{pid}/{name}"] = data
        return name

    def delete(self, pid: str, name: str) -> None:
        self.files.pop(f"{pid}/{name}", None)


def make_queue(http: FakeHub, tmp: Path, start: bool = False, local=None) -> tuple[hubwatch.HubWatcher, Space]:
    space = Space(tmp)
    q = hubwatch.HubWatcher(
        http=http,
        path_provider=lambda: space.root / "hub-jobs.json",
        save=space.save,
        refs_provider=lambda: space.refs,
        local=local,
        delete=space.delete,
    )
    q.load()
    if start:
        q.start()
    return q, space


def img_meta(**over: Any) -> dict[str, Any]:
    meta = {
        "kind": "image",
        "hubBase": "http://127.0.0.1:8790",
        "path": "/v1/images/generations",
        "projectId": "p1",
        "episodeId": "ep-1",
        "label": "第 1 集 · 场景总图",
        "body": {"prompt": "雨夜巷口", "size": "1280x720", "images": [png_b64()]},
    }
    meta.update(over)
    return meta


class SubmitTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.http = FakeHub()
        self.q, self.space = make_queue(self.http, self.tmp)

    def tearDown(self) -> None:
        self.q.stop()
        self._tmp.cleanup()

    def test_submit_queues_and_externalizes_refs(self) -> None:
        job = self.q.submit(img_meta())
        self.assertEqual(job["status"], "queued")
        self.assertEqual(job["refCount"], 1)
        # 几兆的 base64 绝不能进任务表：只留一个 file: 指针
        stored = json.dumps(self.q.jobs[0]["body"], ensure_ascii=False)
        self.assertNotIn("data:image/png;base64", stored)
        self.assertTrue(stored.startswith("{"))
        pointer = self.q.jobs[0]["body"]["images"][0]
        self.assertTrue(pointer.startswith(hubwatch.REF_MARK))
        self.assertTrue(Path(pointer[len(hubwatch.REF_MARK):]).is_file())

    def test_submit_validates(self) -> None:
        for bad, hint in (
            ({"kind": "nope"}, "不认识"),
            (img_meta(kind="image", hubBase=""), "地址"),
            (img_meta(path="v1/x"), "路径"),
            (img_meta(body={}), "内容"),
            (img_meta(projectId=""), "项目"),
        ):
            with self.assertRaises(hubwatch.HubWatchError) as ctx:
                self.q.submit(bad)
            self.assertIn(hint, ctx.exception.message, str(bad))

    def test_text_job_needs_no_project(self) -> None:
        job = self.q.submit({
            "kind": "text",
            "hubBase": "http://127.0.0.1:8790",
            "path": "/v1/chat/completions",
            "body": {"messages": [{"role": "user", "content": "写一句"}]},
        })
        self.assertEqual(job["status"], "queued")
        self.assertEqual(job["label"], "写文本")


class SerialTest(unittest.TestCase):
    """一次只让一条占卡 —— 这条队列存在的全部理由。"""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.http = FakeHub()
        self.http.delay = 0.25

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_never_two_at_once(self) -> None:
        q, _space = make_queue(self.http, self.tmp, start=True)
        for i in range(3):
            q.submit(img_meta(label=f"第 {i} 条", body={"prompt": f"p{i}"}))
        deadline = time.time() + 12
        while time.time() < deadline:
            s = q.status()
            if s["active"] == 0:
                break
            time.sleep(0.1)
        q.stop()
        self.assertEqual(self.http.max_inside, 1, "并发进了聚合服务，卡上会来回装卸权重")
        self.assertEqual(len(self.http.calls), 3)

    def test_fifo_order(self) -> None:
        q, _space = make_queue(self.http, self.tmp)
        a = q.submit(img_meta(label="早的", body={"prompt": "a"}))
        time.sleep(0.002)
        b = q.submit(img_meta(label="晚的", body={"prompt": "b"}))
        first = q._take_next()
        self.assertEqual(first["id"], a["id"])
        # 已经有一条在跑：第二条绝不能被同时取走
        self.assertIsNone(q._take_next())
        # 排队位置只有在「一条在跑、一条在等」时才看得出意义
        positions = {str(r["id"]): r["queuePosition"] for r in q.list_jobs()}
        self.assertEqual(positions[a["id"]], 0, "在跑的那条不该显示还在排队")
        self.assertEqual(positions[b["id"]], 1)
        q._running_id = ""
        second = q._take_next()
        self.assertEqual(second["id"], b["id"])

    def test_positions_are_the_order_they_actually_run(self) -> None:
        """≥2 条在等时，「第 N 位」必须就是第 N 个上卡的那条。

        任务表是 `insert(0)` 存的（最新在前）。按表里的顺序数位次，显示出来会和
        真实执行顺序正好相反 —— 用户看到「第 3 位」的那条其实马上就好，
        于是以为还要等三张的时间。
        """
        q, _space = make_queue(self.http, self.tmp)
        ids: list[str] = []
        for i in range(3):
            res = q.submit(img_meta(label=f"第 {i} 条", body={"prompt": f"p{i}"}))
            self.assertEqual(res["queuePosition"], i + 1, "下单就该回排位，别让界面空等一轮轮询")
            ids.append(str(res["id"]))
            time.sleep(0.002)
        positions = {str(r["id"]): r["queuePosition"] for r in q.list_jobs()}
        self.assertEqual([positions[i] for i in ids], [1, 2, 3])
        for expected in ids:
            taken = q._take_next()
            self.assertEqual(taken["id"], expected, "排位和取活顺序不是同一条口径")
            q._running_id = ""


class ExecuteTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.http = FakeHub()
        self.q, self.space = make_queue(self.http, self.tmp)

    def tearDown(self) -> None:
        self.q.stop()
        self._tmp.cleanup()

    def _run_one(self, meta: dict) -> dict[str, Any]:
        """走真路径：取任务 → 执行 → 收尾（错误落进 `error`、临时参考图删掉）。

        原来这里直接调 `_execute`，测试绿了但真正跑的线程根本没被验过。
        """
        job = self.q.submit(meta)
        self.q._run_one()
        return self.q.get(job["id"]) or {}

    def test_image_lands_in_assets_and_table_holds_only_url(self) -> None:
        self.http.reply("/v1/images/generations", 200, "application/json",
                        {"data": [{"b64_json": real_b64()}], "meta": {"loadMs": 70000}})
        out = self._run_one(img_meta())
        self.assertEqual(out["status"], "done")
        self.assertEqual(len(out["outputs"]), 1)
        o = out["outputs"][0]
        self.assertEqual(o["kind"], "image")
        self.assertTrue(o["url"].startswith("/api/projects/p1/assets/"), o["url"])
        self.assertEqual(self.space.files[f"p1/{o['filename']}"], base64.b64decode(real_b64()))
        self.assertEqual(out["hubMeta"]["loadMs"], 70000)
        # 跑完删临时参考图
        self.assertEqual(list(self.space.refs.glob("*")), [])

    def test_batch_keys_come_back(self) -> None:
        self.http.reply("/v1/images/generations", 200, "application/json", {
            "data": [
                {"key": "slot-a", "b64_json": real_b64(), "mime": "image/png"},
                {"key": "slot-b", "b64_json": real_b64(), "mime": "image/jpeg"},
            ]
        })
        out = self._run_one({
            "kind": "image-batch", "hubBase": "http://127.0.0.1:8790",
            "path": "/v1/images/generations", "projectId": "p1",
            "body": {"items": [{"key": "slot-a", "prompt": "a"}, {"key": "slot-b", "prompt": "b"}]},
        })
        self.assertEqual([o["key"] for o in out["outputs"]], ["slot-a", "slot-b"])
        self.assertTrue(out["outputs"][1]["filename"].endswith(".jpg"))

    def test_audio_saves_bytes(self) -> None:
        wav = b"RIFF" + b"\x00" * 4000
        self.http.responses["/v1/audio/speech"] = (200, "audio/wav", wav)
        out = self._run_one({
            "kind": "audio", "hubBase": "http://127.0.0.1:8790",
            "path": "/v1/audio/speech", "projectId": "p1", "label": "配音",
            "body": {"input": "台词"},
        })
        self.assertEqual(out["status"], "done")
        self.assertEqual(out["outputs"][0]["kind"], "audio")
        self.assertEqual(self.space.files[f"p1/{out['outputs'][0]['filename']}"], wav)

    def test_text_result_stays_in_job(self) -> None:
        self.http.reply("/v1/chat/completions", 200, "application/json",
                        {"choices": [{"message": {"content": "这是摘要"}}]})
        out = self._run_one({
            "kind": "text", "hubBase": "http://127.0.0.1:8790",
            "path": "/v1/chat/completions", "body": {"messages": []},
        })
        self.assertEqual(out["text"], "这是摘要")
        self.assertEqual(out["outputs"], [])

    def test_text_result_accepts_multimodal_parts(self) -> None:
        # 视觉模型偶尔把 content 回成 parts 数组；不能把 Python 字面量当稿子存下来
        self.http.reply("/v1/chat/completions", 200, "application/json",
                        {"choices": [{"message": {"content": [
                            {"type": "text", "text": "一人退半步。"},
                            {"type": "text", "text": "另一人跟上去。"},
                        ]}}]})
        out = self._run_one({
            "kind": "text", "hubBase": "http://127.0.0.1:8790",
            "path": "/v1/chat/completions", "body": {"messages": []},
        })
        self.assertEqual(out["text"], "一人退半步。另一人跟上去。")

    def test_hub_error_is_readable(self) -> None:
        self.http.fail_path = "/v1/images/generations"
        out = self._run_one(img_meta())
        self.assertEqual(out["status"], "error")
        self.assertIn("显存不够", out["error"])
        self.assertIn("CUDA OOM", out["error"])

    def test_empty_data_is_error_not_silence(self) -> None:
        self.http.reply("/v1/images/generations", 200, "application/json", {"data": []})
        out = self._run_one(img_meta())
        self.assertEqual(out["status"], "error")
        self.assertIn("没返回", out["error"])

    def test_applied_flag_is_the_backends_answer(self) -> None:
        """「进过素材库没有」只有后端说了算：换标签页、清本地存储都不该重记一次。"""
        out = self._run_one(img_meta())
        self.assertEqual(out["applied"], False)
        marked = self.q.mark_applied(out["id"])
        self.assertEqual(marked["applied"], True)
        self.assertTrue(marked["appliedAt"])
        # 排队里的还没有产物，打卡要说清楚
        queued = self.q.submit(img_meta(label="还在排", body={"prompt": "x"}))
        with self.assertRaises(hubwatch.HubWatchError) as ctx:
            self.q.mark_applied(queued["id"])
        self.assertIn("没有产物", ctx.exception.message)


class CancelTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.http = FakeHub()
        self.q, self.space = make_queue(self.http, self.tmp)

    def tearDown(self) -> None:
        self.q.stop()
        self._tmp.cleanup()

    def test_cancel_while_queued(self) -> None:
        job = self.q.submit(img_meta())
        out = self.q.cancel(job["id"])
        self.assertEqual(out["status"], "cancelled")
        self.assertEqual(self.http.calls, [])

    def test_cancel_while_running_drops_result(self) -> None:
        """hub 没有「取消这一次调用」的接口，所以只能等它跑完再丢 —— 界面要说实话。"""
        job = self.q.submit(img_meta())
        live = self.q._take_next()
        assert live is not None
        out = self.q.cancel(job["id"])
        self.assertEqual(out["status"], "running", "已经上卡的不该被标成已取消")
        self.q._execute(live)
        self.q._cleanup_refs(live)
        done = self.q.get(job["id"]) or {}
        self.assertEqual(done["status"], "cancelled")
        self.assertEqual(done["outputs"], [])
        # 「取消」不该留下任何文件：这一跑的结果连解析都不做
        self.assertEqual(self.space.files, {})
        self.assertEqual(list(self.space.refs.glob("*")), [])

    def test_forget_refuses_active(self) -> None:
        job = self.q.submit(img_meta())
        with self.assertRaises(hubwatch.HubWatchError):
            self.q.forget(job["id"])
        self.q.cancel(job["id"])
        self.q.forget(job["id"])
        self.assertIsNone(self.q.get(job["id"]))

    def test_clear_finished_keeps_active(self) -> None:
        a = self.q.submit(img_meta(label="a", body={"prompt": "a"}))
        b = self.q.submit(img_meta(label="b", body={"prompt": "b"}))
        self.q.cancel(a["id"])
        self.assertEqual(self.q.clear_finished(), 1)
        rows = self.q.list_jobs()
        self.assertEqual([r["id"] for r in rows], [b["id"]])


class PersistenceTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.http = FakeHub()

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_saved_and_reloaded(self) -> None:
        q, space = make_queue(self.http, self.tmp)
        job = q.submit(img_meta(body={"prompt": "不带图"}))
        q.mark_dirty()
        q._save()
        self.assertTrue((space.root / "hub-jobs.json").is_file())
        raw = json.loads((space.root / "hub-jobs.json").read_text(encoding="utf-8"))
        self.assertTrue(any(j["id"] == job["id"] for j in raw["jobs"]))

        q2, _s2 = make_queue(FakeHub(), self.tmp)
        self.assertEqual([j["id"] for j in q2.jobs], [job["id"]])
        self.assertEqual(q2.jobs[0]["status"], "queued", "排队中的重启后接着排")

    def test_running_becomes_error_on_load(self) -> None:
        q, space = make_queue(self.http, self.tmp)
        job = q.submit(img_meta())
        q._take_next()
        q._save()
        q2, _s2 = make_queue(FakeHub(), self.tmp)
        reloaded = q2.get(job["id"]) or {}
        self.assertEqual(reloaded["status"], "error")
        self.assertIn("重启", reloaded["error"])


class PhaseTest(unittest.TestCase):
    """装模型那几十秒要说得出来 —— 否则用户只看到「正在生成」不动。"""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.http = FakeHub()
        self.q, self.space = make_queue(self.http, self.tmp)

    def tearDown(self) -> None:
        self.q.stop()
        self._tmp.cleanup()

    def test_events_drive_phase(self) -> None:
        job = self.q.submit(img_meta())
        live = self.q._take_next()
        assert live is not None
        started = int(live["startedAt"])
        self.http.events = [
            {"seq": 5, "at": started, "kind": "load.start", "model": "qwen-t2i"},
            {"seq": 6, "at": started + 1, "kind": "load.ready", "model": "qwen-t2i"},
        ]
        self.q._tick_phase()
        self.assertEqual(live["progress"]["phaseLabel"], hubwatch.PHASE_RUNNING)
        self.assertIn("装模型 qwen-t2i", [l["text"] for l in live["logs"]])
        self.assertIn("模型就位", " ".join(l["text"] for l in live["logs"]))
        # 游标要推进，否则每轮都重放同一批事件
        self.assertEqual(self.q._hub_seq, 6)
        self.q._tick_phase()
        # 排队 1 条 + 装模型 1 条 + 就位 1 条；同一批事件再读一次不该再加行
        self.assertEqual(len(live["logs"]), 3, "游标没推进，事件被重放了")

    def test_上一条任务之前的事件不能当成当前进度(self) -> None:
        """hub 的事件是全量历史：昨天卡住的 load.start 不该说成「今天正在装模型」。"""
        job = self.q.submit(img_meta())
        live = self.q._take_next()
        assert live is not None
        started = int(live["startedAt"])
        self.http.events = [
            {"seq": 3, "at": started - 60_000, "kind": "load.start", "model": "comfy-edit"},
        ]
        self.q._tick_phase()
        self.assertNotIn("装模型 comfy-edit", [l["text"] for l in live["logs"]])
        self.assertEqual(live["progress"]["phaseLabel"], hubwatch.PHASE_RUNNING)
        self.assertEqual(self.q._hub_seq, 3, "老事件也要推进游标，免得每轮重拉")

        # 真正发生在本任务之后的事件照样要认
        self.http.events.append(
            {"seq": 4, "at": started + 1, "kind": "load.start", "model": "comfy-edit"}
        )
        self.q._tick_phase()
        self.assertIn("装模型 comfy-edit", [l["text"] for l in live["logs"]])
        self.assertEqual(live["progress"]["phaseLabel"], hubwatch.PHASE_LOADING)


class FakeVoice:
    """假 voice 模块：返回形状跟一次 HTTP 调用对齐（content_type + 字节）。"""

    WAV = b"RIFF" + b"\x00" * 6000

    def __init__(self) -> None:
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.error: str = ""

    def __call__(self, kind: str, body: dict[str, Any]) -> tuple[str, bytes]:
        self.calls.append((kind, dict(body)))
        if self.error:
            raise hubwatch.HubWatchError(self.error, 400)
        if kind == "voice":
            return "audio/wav", self.WAV
        if kind == "voice-design":
            return "application/json", json.dumps(
                {"name": "cand-1", "seed": body.get("seed"), "seconds": 3.2, "bytes": 4096},
                ensure_ascii=False,
            ).encode("utf-8")
        return "application/json", json.dumps(
            {"id": "pack-1", "desc": body.get("desc") or "", "sample": body.get("sample"), "fixedAt": 1},
            ensure_ascii=False,
        ).encode("utf-8")


class LocalVoiceTest(unittest.TestCase):
    """配音 / 设计音色 / 固化音色也进这条队列：同一张卡，同一个「一次只跑一条」。

    它们和 HTTP 那几种的区别只在**怎么干活**（叫 voice 模块，不 POST body），
    收尾必须共用同一条 —— 否则「切页面就丢产物」只治好了一半。
    """

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.http = FakeHub()
        self.voice = FakeVoice()
        self.q, self.space = make_queue(self.http, self.tmp, local=self.voice)

    def tearDown(self) -> None:
        self.q.stop()
        self._tmp.cleanup()

    def test_local_needs_no_hubbase_or_path(self) -> None:
        """本地任务没有 hubBase/path 也该能下单 —— 强制要求会把配音挡死。"""
        job = self.q.submit({"kind": "voice-design", "body": {"desc": "低沉男声", "seed": 11}})
        self.assertEqual(job["status"], "queued")
        self.assertEqual(job["label"], "设计音色")

    def test_submit_checks_business_fields_not_transport(self) -> None:
        for bad, hint in (
            ({"kind": "voice", "body": {"text": "一句台词"}, "projectId": "p1"}, "音色包"),
            ({"kind": "voice", "body": {"voiceId": "v1"}, "projectId": "p1"}, "文本"),
            ({"kind": "voice", "body": {"voiceId": "v1", "text": "念"}, "projectId": ""}, "项目"),
            ({"kind": "voice-fix", "body": {"desc": "低沉"}, "projectId": "p1"}, "候选音色"),
        ):
            with self.assertRaises(hubwatch.HubWatchError) as ctx:
                self.q.submit(bad)
            self.assertIn(hint, ctx.exception.message, str(bad))

    def test_missing_local_adapter_is_refused(self) -> None:
        q, _space = make_queue(FakeHub(), self.tmp)
        with self.assertRaises(hubwatch.HubWatchError) as ctx:
            q.submit({"kind": "voice", "body": {"voiceId": "v1", "text": "念"}, "projectId": "p1"})
        self.assertIn("音色服务", ctx.exception.message)

    def test_speak_lands_as_audio_asset(self) -> None:
        job = self.q.submit({
            "kind": "voice",
            "projectId": "p1",
            "label": "第 1 集 · 台词配音",
            "body": {"voiceId": "v1", "text": "[平静] 今天先到这里"},
            "bind": {"one": {"to": "voiceover", "beatId": "b1", "voiceId": "v1", "replaceAssetId": "slot-1"}},
        })
        self.assertTrue(self.q._run_one())
        done = self.q.get(job["id"]) or {}
        self.assertEqual(done["status"], "done", done.get("error"))
        outs = done["outputs"]
        self.assertEqual(len(outs), 1)
        self.assertEqual(outs[0]["kind"], "audio")
        self.assertEqual(outs[0]["mime"], "audio/wav")
        self.assertTrue(outs[0]["url"].startswith("/api/projects/p1/assets/"))
        self.assertIn("p1/hub-" + job["id"] + "-0.wav", list(self.space.files))
        # 字节没进任务表：表里只该有 url
        self.assertNotIn("RIFF", json.dumps(self.q.jobs[0]))

    def test_design_result_stays_in_job_row(self) -> None:
        """设计的产物是那份 JSON，不是文件 —— 存进任务行，面板关掉也读得回来。"""
        job = self.q.submit({"kind": "voice-design", "body": {"desc": "低沉男声", "seed": 42}})
        self.assertTrue(self.q._run_one())
        done = self.q.get(job["id"]) or {}
        self.assertEqual(done["status"], "done", done.get("error"))
        self.assertEqual(done["outputs"], [])
        self.assertEqual(done["result"]["name"], "cand-1")
        self.assertEqual(done["result"]["seed"], 42)
        self.assertEqual(self.voice.calls[0][0], "voice-design")

    def test_voice_error_message_reaches_the_user(self) -> None:
        self.voice.error = "连不上 s2 合成服务（http://127.0.0.1:3030）"
        job = self.q.submit({"kind": "voice", "projectId": "p1", "body": {"voiceId": "v1", "text": "念"}})
        self.assertTrue(self.q._run_one())
        done = self.q.get(job["id"]) or {}
        self.assertEqual(done["status"], "error")
        self.assertEqual(done["error"], "连不上 s2 合成服务（http://127.0.0.1:3030）")

    def test_serial_with_image_jobs(self) -> None:
        """配音和图片共用一条串行队列：一次只让一条占卡。"""
        self.http.delay = 0.25
        q, _space = make_queue(self.http, self.tmp, local=self.voice, start=True)
        try:
            q.submit(img_meta(label="一张图"))
            q.submit({"kind": "voice", "projectId": "p1", "body": {"voiceId": "v1", "text": "念"}})
            deadline = time.time() + 12
            while time.time() < deadline and q.status()["active"]:
                time.sleep(0.1)
        finally:
            q.stop()
        self.assertLessEqual(self.voice.calls.__len__(), 2)
        self.assertEqual(self.http.max_inside, 1, "图片和配音同时在卡上，会互相挤权重")


class ApplyProgressTest(unittest.TestCase):
    """登记进度是后台的单点状态：清队列、截断、重启都不能把它弄丢。"""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.http = FakeHub()
        self.q, self.space = make_queue(self.http, self.tmp)

    def tearDown(self) -> None:
        self.q.stop()
        self._tmp.cleanup()

    def _done(self, count: int = 2) -> dict[str, Any]:
        self.http.reply(
            "/v1/images/generations", 200, "application/json",
            {"data": [{"b64_json": real_b64()} for _ in range(count)]},
        )
        meta = img_meta(bind={"one": {"to": "keyframe", "beatId": "b1"}})
        job = self.q.submit(meta)
        self.q._run_one()
        return self.q.get(job["id"]) or {}

    def test_mark_applied_accumulates_per_file(self) -> None:
        """批量里只登记一张时，整条仍是「待登记」，不会假报已入库。"""
        out = self._done()
        files = [o["filename"] for o in out["outputs"]]
        self.assertEqual(len(files), 2)
        self.assertFalse(out["applied"])
        one = self.q.mark_applied(out["id"], [files[0]])
        self.assertFalse(one["applied"])
        self.assertEqual(one["appliedFiles"], [files[0]])
        self.assertTrue(hubwatch.needs_apply(self.q.get(out["id"])))
        two = self.q.mark_applied(out["id"], [files[1]])
        self.assertTrue(two["applied"])
        self.assertFalse(hubwatch.needs_apply(self.q.get(out["id"])))
        # 重复打卡是幂等的
        self.q.mark_applied(out["id"], [files[1]])
        self.assertEqual(len(self.q.get(out["id"])["appliedFiles"]), 2)

    def test_clear_finished_keeps_unapplied_and_drops_orphans(self) -> None:
        out = self._done()
        files = [o["filename"] for o in out["outputs"]]
        self.q.mark_applied(out["id"], [files[0]])
        self.assertEqual(self.q.clear_finished(), 0, "还差一张没登记，记录不能清")
        self.assertIsNotNone(self.q.get(out["id"]))

        self.q.mark_applied(out["id"], [files[1]])
        self.assertEqual(self.q.clear_finished(), 1)
        self.assertIsNone(self.q.get(out["id"]))
        # 已登记的任务被清掉时，队列自己落的那份原始产物也一起删
        for name in files:
            self.assertNotIn(f"p1/{name}", self.space.files)

    def test_trim_never_drops_unapplied(self) -> None:
        keep = hubwatch.JOB_KEEP
        rows: list[dict[str, Any]] = []
        for i in range(keep + 8):
            rows.append({
                "id": f"old-{i}", "status": "done", "projectId": "p1",
                "bind": {"one": {"to": "keyframe", "beatId": "b1"}},
                "outputs": [{"filename": f"hub-old-{i}-0.png"}],
                "applied": True, "appliedFiles": [f"hub-old-{i}-0.png"],
                "appliedResult": False, "result": None,
                "submittedAt": 1000 + i,
            })
        for i in range(3):
            rows.append({
                "id": f"wait-{i}", "status": "done", "projectId": "p1",
                "bind": {"one": {"to": "keyframe", "beatId": "b1"}},
                "outputs": [{"filename": f"hub-wait-{i}-0.png"}],
                "applied": False, "appliedFiles": [],
                "appliedResult": False, "result": None,
                "submittedAt": 1 + i,  # 比上面那些都旧
            })
        self.q.jobs = rows
        self.q._trim()
        ids = {j["id"] for j in self.q.jobs}
        for i in range(3):
            self.assertIn(f"wait-{i}", ids, "跑完没登记的老任务不能被截断丢掉")

    def test_trim_never_drops_active_job(self) -> None:
        """队列满时不能把正在跑 / 刚排队的那条挤出去。

        ``pending_of`` 对 queued/running 返回空（还没有产物可登记），
        只看 needs_apply 的话它就成了"可丢的"，跑完连"我跑完了"都没地方写。
        """
        keep = hubwatch.JOB_KEEP
        rows: list[dict[str, Any]] = []
        for i in range(keep + 8):
            rows.append({
                "id": f"old-{i}", "status": "done", "projectId": "p1",
                "bind": {"one": {"to": "keyframe", "beatId": "b1"}},
                "outputs": [{"filename": f"hub-old-{i}-0.png"}],
                "applied": True, "appliedFiles": [f"hub-old-{i}-0.png"],
                "appliedResult": False, "result": None,
                "submittedAt": 5000 + i,
            })
        # 两条"活的"、submittedAt 最旧 —— 按时间排序的话它们最先被丢
        rows.append({"id": "running-1", "status": "running", "projectId": "p1",
                     "submittedAt": 1, "progress": {}, "bind": {}})
        rows.append({"id": "queued-1", "status": "queued", "projectId": "p1",
                     "submittedAt": 2, "progress": {}, "bind": {}})
        self.q.jobs = rows
        self.q._trim()
        ids = {j["id"] for j in self.q.jobs}
        self.assertIn("running-1", ids)
        self.assertIn("queued-1", ids)
        self.assertLessEqual(len(self.q.jobs), keep)

    def test_take_next_tolerates_legacy_job_without_progress(self) -> None:
        """老记录没有 progress 字段时不能抛 KeyError（那会把队列线程带走）。"""
        self.q.jobs = [{
            "id": "legacy-q", "status": "queued", "projectId": "p1",
            "submittedAt": 1, "bind": {}, "body": {"prompt": "x"},
        }]
        job = self.q._take_next()
        self.assertIsNotNone(job)
        self.assertEqual(job["status"], "running")
        self.assertIn("phaseLabel", job["progress"])

    def test_load_backfills_legacy_applied_flag(self) -> None:
        """老版本只有 applied 布尔，重启后不能把已登记的当成没登记再写一遍。"""
        legacy = {
            "jobs": [{
                "id": "legacy-1", "status": "done", "projectId": "p1",
                "bind": {"one": {"to": "keyframe", "beatId": "b1"}},
                "outputs": [{"filename": "hub-legacy-1-0.png"}],
                "applied": True, "result": None, "submittedAt": 1,
            }]
        }
        (self.space.root / "hub-jobs.json").write_text(
            json.dumps(legacy, ensure_ascii=False), encoding="utf-8"
        )
        fresh, _ = make_queue(self.http, self.tmp)
        row = fresh.get("legacy-1")
        self.assertIsNotNone(row)
        self.assertEqual(row["appliedFiles"], ["hub-legacy-1-0.png"])
        self.assertFalse(hubwatch.needs_apply(row))
        fresh.stop()


if __name__ == "__main__":
    unittest.main()
