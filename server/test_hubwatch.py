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

    def test_running_requeues_on_load(self) -> None:
        """后端重启不该把正在跑的那条变成一句「请重提交」——自动接着跑。

        以前标 error，284 段翻译一旦重启就得从头点一遍，界面还一直挂在
        「正在生成」。现在重启后自动重新排队，并记次数防止无限重跑。
        """
        q, space = make_queue(self.http, self.tmp)
        job = q.submit(img_meta())
        q._take_next()
        q._save()
        q2, _s2 = make_queue(FakeHub(), self.tmp)
        reloaded = q2.get(job["id"]) or {}
        self.assertEqual(reloaded["status"], "queued")
        self.assertEqual(reloaded["requeueCount"], 1)
        self.assertIsNone(reloaded["startedAt"])
        q2.stop()

    def test_requeue_stops_after_limit(self) -> None:
        """同一条任务反复把线程拖死时，不能无限自动重跑。"""
        legacy = {"jobs": [{
            "id": "loop-1", "status": "running", "kind": "image", "label": "老是死",
            "projectId": "p1", "bind": {}, "outputs": [], "submittedAt": 1,
            "startedAt": 1, "requeueCount": hubwatch.MAX_AUTO_REQUEUE,
            "progress": {"phaseLabel": "正在生成"},
        }]}
        space = Space(self.tmp)
        (space.root / "hub-jobs.json").write_text(
            json.dumps(legacy, ensure_ascii=False), encoding="utf-8"
        )
        fresh, _ = make_queue(FakeHub(), self.tmp)
        row = fresh.get("loop-1") or {}
        self.assertEqual(row["status"], "error")
        self.assertIn("停止自动重排", row["error"])
        fresh.stop()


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


class WatchdogTest(unittest.TestCase):
    """队列停摆的回归测试。

    现场那次的状态是：任务表里 0 条 running、2 条 queued、lastError 为空、
    接口一直回 200 —— 浏览器只会转「正在生成」。这里逐个堵住能造成
    这种「静默空转」的口子。
    """

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.http = FakeHub()
        self.queues: list[hubwatch.HubWatcher] = []

    def tearDown(self) -> None:
        for q in self.queues:
            q.stop()
        self._tmp.cleanup()

    def queue(self, start: bool = False) -> tuple[hubwatch.HubWatcher, Space]:
        q, space = make_queue(self.http, self.tmp, start=start)
        self.queues.append(q)
        return q, space

    def test_stale_running_id_never_blocks_the_queue(self) -> None:
        """单飞标记指向一条已经收尾的任务 → 取活时就地自愈。"""
        q, _ = self.queue()
        done = q.submit(img_meta(label="已完成", body={"prompt": "a"}))
        (q._find(done["id"]) or {})["status"] = "done"  # 它真的收尾了，标记却没清
        q._running_id = str(done["id"])
        q._running_token = "zombie"
        waiting = q.submit(img_meta(label="等的", body={"prompt": "b"}))
        taken = q._take_next()
        self.assertIsNotNone(taken, "残留标记不能再把整条队列挡死")
        self.assertEqual(taken["id"], waiting["id"])
        self.assertEqual(q.status()["recoveries"], 1)
        self.assertIn("单飞标记", q.status()["lastRecovery"])

    def test_watchdog_clears_ghost_marker(self) -> None:
        """标记指向的任务已经被清掉 → 看门狗负责释放。"""
        q, _ = self.queue()
        q._running_id = "not-there"
        q._running_token = "ghost"
        q._running_since = time.monotonic()
        q._watchdog()
        self.assertEqual(q._running_id, "")
        self.assertEqual(q.status()["recoveries"], 1)

    def test_stalled_is_visible_and_never_releases_single_flight(self) -> None:
        """执行体超时没回来：要报得出来，但绝不能放行下一条上卡。"""
        q, _ = self.queue()
        first = q.submit(img_meta(label="卡住的那条", body={"prompt": "a"}))
        q.submit(img_meta(label="等着的那条", body={"prompt": "b"}))
        job = q._take_next()
        q._in_execute = True  # 模拟执行体真的占着卡（手工取活不会自动置位）
        # 停在「刚过时限、还没到硬放弃」的区间里
        q._running_since = time.monotonic() - 500.0
        q._watchdog()
        s = q.status()
        self.assertTrue(s["stalled"])
        self.assertIn("超过时限", s["lastError"])
        self.assertIsNone(q._take_next(), "旧执行体可能还占着卡，放行就是两条同时上卡")
        # 执行体终于返回并正常收尾 → 标记释放 → 队列继续
        q._settle(job, "done")
        token = q._running_token
        q._finish_run(token, job)
        self.assertFalse(q.status()["stalled"])
        second = q._take_next()
        self.assertIsNotNone(second)
        self.assertNotEqual(second["id"], job["id"], "下一条不能是刚收尾的那条")
        self.assertEqual((q.get(job["id"]) or {}).get("status"), "done")

    def test_wedged_executor_is_abandoned_so_queue_never_dies(self) -> None:
        """执行体永远不回来（卡在超时管不到的地方）：这一跑必须被放弃。

        这是现场停摆最难缠的一种形态 —— 线程还活着、卡上一直不空、日志
        一个字不写。宁可丢这一条，也不能让整条队列陪葬。
        """
        q, _ = self.queue()
        first = q.submit(img_meta(label="僵死的那条", body={"prompt": "a"}))
        nxt = q.submit(img_meta(label="后面那条", body={"prompt": "b"}))
        # 两条常落在同一毫秒，FIFO 会用 id 兜底；这里把先后钉死，
        # 测的才是「放弃之后队列能继续」，而不是「谁的 id 更小」
        (q._find(first["id"]) or {})["submittedAt"] = 1_000
        (q._find(nxt["id"]) or {})["submittedAt"] = 1_001
        running = q._take_next()
        stuck = q.get(running["id"]) or running
        q._in_execute = True
        limit = hubwatch.KIND_TIMEOUT["image"]
        q._running_since = time.monotonic() - (
            limit + hubwatch.WATCHDOG_GRACE_SEC + hubwatch.WATCHDOG_HARD_SEC + 5
        )
        q._watchdog()
        row = q.get(stuck["id"]) or {}
        self.assertEqual(row["status"], "error")
        self.assertIn("僵死", row["error"])
        self.assertTrue(row.get("abandoned"))
        self.assertEqual(q._running_id, "", "放弃之后必须把单飞标记交出来")
        self.assertEqual(q.status()["abandoned"], 1)
        # 队列继续：后面那条能上卡
        taken = q._take_next()
        self.assertIsNotNone(taken)
        self.assertEqual(taken["id"], nxt["id"])
        # 迟到的执行体再回来也不能把「失败」翻成「完成」
        q._settle(stuck, "done")
        self.assertEqual((q.get(stuck["id"]) or {}).get("status"), "error")

    def test_base_exception_settles_job_and_keeps_runner_alive(self) -> None:
        """执行体抛 SystemExit：任务必须给终态，否则前端 await 永远挂着。"""
        q, _ = self.queue()
        job = q.submit(img_meta(body={"prompt": "a"}))

        def boom(*_a: Any, **_kw: Any) -> Any:
            raise SystemExit("worker died")

        q.http = boom
        self.assertTrue(q._run_one())
        row = q.get(job["id"]) or {}
        self.assertEqual(row["status"], "error")
        self.assertIn("SystemExit", row["error"])
        self.assertEqual(q._running_id, "")

    def test_dead_runner_is_restarted_and_its_job_requeued(self) -> None:
        """执行线程无声退出：释放标记 + 自动重排 + 拉起新线程并跑完。"""
        q, _ = self.queue()
        job = q.submit(img_meta(body={"prompt": "a"}))
        q._take_next()  # 模拟「已经上卡」
        dead = threading.Thread(target=lambda: None)
        dead.start()
        dead.join()
        with q.lock:
            q._runner_thread = dead
            q._ensure_threads_locked()
        row = q.get(job["id"]) or {}
        self.assertEqual(row["status"], "queued", "线程没了，执行体也没了，可以安全重跑")
        self.assertEqual(row["requeueCount"], 1)
        self.assertEqual(q.status()["recoveries"], 1)
        self.assertTrue(q.status()["runnerAlive"])
        deadline = time.time() + 8
        while time.time() < deadline and (q.get(job["id"]) or {}).get("status") != "done":
            time.sleep(0.05)
        self.assertEqual((q.get(job["id"]) or {}).get("status"), "done")
        self.assertEqual(len(self.http.calls), 1)

    def test_threads_revive_each_other(self) -> None:
        """守护线程被换成一条死线程后，记账线程要在几拍内把它拉回来。"""
        q, _ = self.queue(start=True)
        dead = threading.Thread(target=lambda: None)
        dead.start()
        dead.join()
        with q.lock:
            q._guard_thread = dead
        deadline = time.time() + 4
        while time.time() < deadline and not q.status()["guardAlive"]:
            time.sleep(0.05)
        s = q.status()
        self.assertTrue(s["guardAlive"])
        self.assertTrue(s["loopAlive"])
        self.assertTrue(s["runnerAlive"])

    def test_status_exposes_queue_health(self) -> None:
        """停摆时不能再「接口 200、一片空白」，健康字段必须直接可读。"""
        q, _ = self.queue()
        s = q.status()
        for key in ("runnerAlive", "loopAlive", "guardAlive", "runningAgeSec",
                    "runningTimeoutSec", "stalled", "recoveries",
                    "runnerRestarts", "lastRecovery"):
            self.assertIn(key, s)

    def test_ghost_marker_heals_in_seconds_not_after_timeout(self) -> None:
        """标记还在、执行体却已经没了：不用等 300s 超时，几秒内自愈并重排。"""
        q, _ = self.queue()
        job = q.submit(img_meta(label="被丢下的那条", body={"prompt": "a"}))
        q.submit(img_meta(label="等着的那条", body={"prompt": "b"}))
        running = q._take_next()
        q._in_execute = False  # 模拟收尾没把标记清干净
        q._watchdog()  # 第一拍只记下时间，避开取活→执行的窗口
        self.assertEqual(q._running_id, running["id"])
        q._ghost_since = time.monotonic() - (hubwatch.GHOST_GRACE_SEC + 1)
        q._watchdog()
        self.assertEqual(q._running_id, "")
        self.assertEqual((q.get(job["id"]) or {}).get("status"), "queued")
        self.assertGreaterEqual(q.status()["recoveries"], 1)
        self.assertIsNotNone(q._take_next())

    def test_real_stall_snapshot_drains_itself(self) -> None:
        """复刻现场那份快照：残留标记 + 2 条 queued，启动后必须自己跑完。"""
        q, _ = self.queue()
        q.submit(img_meta(label="第 53 段", body={"prompt": "a"}))
        q.submit(img_meta(label="第 54 段", body={"prompt": "b"}))
        q._running_id = "ghost-job"
        q._running_token = "ghost"
        q._running_since = time.monotonic()
        q.start()
        deadline = time.time() + 10
        while time.time() < deadline and q.status()["active"] > 0:
            time.sleep(0.05)
        self.assertEqual(q.status()["active"], 0)
        self.assertEqual(len(self.http.calls), 2)
        self.assertGreaterEqual(q.status()["recoveries"], 1)

    def test_cancel_tolerates_legacy_job_and_heals_marker(self) -> None:
        """老任务行没有 progress 时不该 500；顺手清掉残留标记。"""
        q, _ = self.queue()
        job = q.submit(img_meta(body={"prompt": "a"}))
        (q._find(job["id"]) or {}).pop("progress", None)
        q._running_id = "ghost-job"
        q._running_token = "ghost"
        q.cancel(job["id"])
        self.assertEqual((q.get(job["id"]) or {}).get("status"), "cancelled")
        self.assertEqual(q._running_id, "")


if __name__ == "__main__":
    unittest.main()
