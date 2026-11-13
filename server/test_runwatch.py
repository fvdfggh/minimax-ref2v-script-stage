"""运行任务看守的单测。

这个模块是整个「跑片」链路上唯一的状态来源，而它坏起来是**静默**的：
WS 少解一帧、事件挂错任务、history 没落盘就判完成 —— 全都不会抛错，只会让
用户看到「运行中 · 0%」挂到永远，或者跑完了产物是空的。所以这里连的都是真
socket（自己起了个假 ComfyUI 做握手 + 推事件），不靠 mock 出来的事件流。

跑法：python server/test_runwatch.py
"""

from __future__ import annotations

import base64
import hashlib
import json
import socket
import struct
import sys
import threading
import time
import unittest
from pathlib import Path
from typing import Any, Callable
from urllib.parse import parse_qs, urlparse

sys.path.insert(0, str(Path(__file__).resolve().parent))

import runwatch  # noqa: E402

_WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"


def server_frame(payload: bytes, opcode: int = 0x1) -> bytes:
    """服务端 → 客户端的帧：不掩码（掩码是客户端的义务，反过来会 400）。"""
    n = len(payload)
    head = bytearray([0x80 | opcode])
    if n < 126:
        head.append(n)
    elif n < (1 << 16):
        head.append(126)
        head += struct.pack("!H", n)
    else:
        head.append(127)
        head += struct.pack("!Q", n)
    return bytes(head) + payload


class FakeComfyWS:
    """够真的假 ComfyUI：认握手、按 client_id 记录、能推事件、能连着关。"""

    def __init__(self) -> None:
        self.sock = socket.socket()
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(4)
        self.port = self.sock.getsockname()[1]
        self.base = f"http://127.0.0.1:{self.port}"
        self.client_ids: list[str] = []
        self.conns: list[socket.socket] = []
        self.stopped = False
        self._thread = threading.Thread(target=self._serve, daemon=True)
        self._thread.start()

    def _serve(self) -> None:
        while not self.stopped:
            try:
                conn, _ = self.sock.accept()
            except OSError:
                return
            head = b""
            while b"\r\n\r\n" not in head:
                chunk = conn.recv(4096)
                if not chunk:
                    break
                head += chunk
            else:
                text = head.decode("latin-1")
                key = ""
                client_id = ""
                for line in text.split("\r\n"):
                    low = line.lower()
                    if low.startswith("sec-websocket-key:"):
                        key = line.split(":", 1)[1].strip()
                    if low.startswith("get "):
                        query = parse_qs(urlparse(line.split(" ")[1]).query)
                        client_id = (query.get("clientId") or [""])[0]
                self.client_ids.append(client_id)
                accept = base64.b64encode(
                    hashlib.sha1(f"{key}{_WS_GUID}".encode("ascii")).digest()
                ).decode()
                conn.sendall(
                    f"HTTP/1.1 101 Switching Protocols\r\n"
                    f"Upgrade: websocket\r\nConnection: Upgrade\r\n"
                    f"Sec-WebSocket-Accept: {accept}\r\n\r\n".encode("ascii")
                )
                self.conns.append(conn)

    def push(self, event_type: str, data: dict[str, Any]) -> None:
        payload = json.dumps({"type": event_type, "data": data}).encode("utf-8")
        for conn in list(self.conns):
            try:
                conn.sendall(server_frame(payload))
            except OSError:
                pass

    def stop(self) -> None:
        self.stopped = True
        for conn in self.conns:
            try:
                conn.close()
            except OSError:
                pass
        try:
            self.sock.close()
        except OSError:
            pass


class FakeHttp:
    """假的 comfy_call：按 (method, path 前缀) 返回预设 JSON，并记下调用。"""

    def __init__(self) -> None:
        self.routes: dict[tuple[str, str], Any] = {}
        self.calls: list[dict[str, Any]] = []

    def on(self, method: str, path: str, payload: Any) -> None:
        self.routes[(method.upper(), path)] = payload

    def __call__(
        self, base: str, method: str, path: str, *, body: Any = None, timeout: float = 30.0
    ) -> tuple[int, str, bytes]:
        key = method.upper()
        self.calls.append({"method": key, "path": path, "body": body, "base": base})
        for (m, p), payload in self.routes.items():
            if m == key and path.startswith(p):
                if isinstance(payload, tuple):
                    status, value = payload
                else:
                    status, value = 200, payload
                return status, "application/json", json.dumps(value).encode("utf-8")
        return 404, "application/json", b"{}"

    def of(self, method: str, path: str) -> list[dict[str, Any]]:
        return [c for c in self.calls if c["method"] == method and c["path"].startswith(path)]


def make_watcher(http: FakeHttp | None = None, tmp: Path | None = None) -> runwatch.RunWatcher:
    provider = (lambda: tmp / "run-jobs.json") if tmp else None
    return runwatch.RunWatcher(http=http, path_provider=provider)


META: dict[str, Any] = {
    "baseUrl": "http://127.0.0.1:1",
    "prompt": {"1": {"class_type": "MiniMaxDirectorOptNode", "inputs": {"workflow_name": "ep01"}}},
    "episodeId": "ep-1",
    "episodeName": "第 1 集",
    "workflowName": "ep01",
    "directorNodeId": "9",
    "segmentTotal": 4,
    "onlySegments": [0, 2],
    "logs": ["已提交 · 模板「标准」"],
}


def submit_one(w: runwatch.RunWatcher, base: str = "http://127.0.0.1:1") -> dict[str, Any]:
    """下一单并拿到**表里那一份**。

    ``submit`` 返回的是深拷贝（对外的 API 就该给副本），所以要看/改状态必须
    回到 `w.jobs[0]` —— 拿副本断言会永远是 queued。
    """
    meta = dict(META)
    meta["baseUrl"] = base
    w.submit(meta)
    return w.jobs[0]


class CodecTest(unittest.TestCase):
    def test_frame_roundtrip_with_mask(self) -> None:
        raw = runwatch.encode_frame(0x1, b'{"type":"executed"}', mask_key=b"\x01\x02\x03\x04")
        buf = runwatch.FrameBuffer()
        buf.feed(raw)
        frames = buf.take()
        self.assertEqual(len(frames), 1)
        self.assertEqual(json.loads(frames[0][1]), {"type": "executed"})

    def test_split_and_big_frames(self) -> None:
        """半帧是常态；126/127 两种长度前缀都得能读回来。"""
        small = runwatch.encode_frame(0x1, b"x" * 20)
        mid = runwatch.encode_frame(0x1, b"y" * 300)
        big = runwatch.encode_frame(0x1, b"z" * 70000)
        buf = runwatch.FrameBuffer()
        blob = small + mid + big
        # 一字节一字节喂：任何一次 take 都不许吐出残缺帧
        got: list[tuple[int, bytes]] = []
        for i in range(len(blob)):
            buf.feed(blob[i : i + 1])
            got.extend(buf.take())
        self.assertEqual([len(p) for _, p in got], [20, 300, 70000])

    def test_fragmented_message_merges(self) -> None:
        """一条消息被分成多帧（fin=0 首片 + CONT 尾片）时必须拼回去再交出去。"""
        buf = runwatch.FrameBuffer()
        first = bytearray([0x01, len(b'{"a":')]) + b'{"a":'  # opcode=TEXT, fin=0
        second = bytearray([0x80, len(b"1}")]) + b"1}"  # opcode=CONT, fin=1
        buf.feed(bytes(first))
        self.assertEqual(buf.take(), [])  # 没凑齐不许吐
        buf.feed(bytes(second))
        self.assertEqual(buf.take(), [(0x1, b'{"a":1}')])


class OutputsTest(unittest.TestCase):
    """产物识别矩阵。

    锁的是真机踩过的坑：ComfyUI 的 ``SaveVideo`` 把成片放在 history 的**
    ``images``** 键下（不是 ``videos``）。按键名判类型的话 mp4 被标成 image，
    运行台拿它渲染 ``<img>`` —— 一片黑，「产物识别不到、播不了」。
    所以类型只看扩展名，键名一律不信。
    """

    BASE = "http://127.0.0.1:8188"

    def hist(self, outputs: dict[str, Any]) -> dict[str, Any]:
        return {"p1": {"outputs": outputs}}

    def test_kind_by_extension_case_insensitive(self) -> None:
        for name in ("a.mp4", "a.MP4", "a.webm", "a.mkv"):
            self.assertEqual(runwatch.kind_of_file(name), "video", name)

    def test_images_stay_images(self) -> None:
        for name in ("a.png", "a.jpg", "noext"):
            self.assertEqual(runwatch.kind_of_file(name), "image", name)

    def test_audio_goes_to_the_video_element(self) -> None:
        """纯音频也交给 <video>：播得出来，别渲染成破图。"""
        for name in ("a.mp3", "a.wav"):
            self.assertEqual(runwatch.kind_of_file(name), "video", name)

    def test_mp4_under_images_key_is_video(self) -> None:
        out = runwatch.collect_outputs(
            self.hist(
                {
                    "14": {
                        "images": [
                            {
                                "filename": "MiniMaxH3_Director_r2v_00092_.mp4",
                                "subfolder": "video",
                                "type": "output",
                            }
                        ],
                        "animated": [True],
                    }
                }
            ),
            "p1",
            self.BASE,
        )
        self.assertEqual(len(out), 1)
        self.assertEqual(out[0]["kind"], "video")
        self.assertEqual(out[0]["subfolder"], "video")
        self.assertEqual(out[0]["nodeId"], "14")
        self.assertIn("filename=MiniMaxH3_Director_r2v_00092_.mp4", out[0]["url"])

    def test_image_output_unaffected(self) -> None:
        out = runwatch.collect_outputs(
            self.hist({"9": {"images": [{"filename": "ref.png", "subfolder": "", "type": "temp"}]}}),
            "p1",
            self.BASE,
        )
        self.assertEqual(out[0]["kind"], "image")
        self.assertEqual(out[0]["type"], "temp")

    def test_files_under_any_key_name(self) -> None:
        """自定义节点把产物放在哪个键全凭作者心情，都得收得到。"""
        out = runwatch.collect_outputs(
            self.hist(
                {
                    "9": {"files": [{"filename": "x.mp4"}]},
                    "10": {"outputs": {"0": {"filename": "y.png"}}},
                    "11": {"text": ["只是文本，不是文件"]},
                }
            ),
            "p1",
            self.BASE,
        )
        self.assertEqual(sorted(str(o["filename"]) for o in out), ["x.mp4", "y.png"])
        self.assertEqual(next(o for o in out if o["filename"] == "x.mp4")["kind"], "video")

    def test_same_file_listed_twice_counts_once(self) -> None:
        """images + animated 同时出现是常态，只算一条。"""
        f = {"filename": "dup.mp4", "subfolder": "video", "type": "output"}
        out = runwatch.collect_outputs(self.hist({"1": {"images": [f, f]}, "2": {"gifs": [f]}}), "p1", self.BASE)
        self.assertEqual(len(out), 1)

    def test_malformed_inputs_do_not_raise(self) -> None:
        self.assertEqual(runwatch.collect_outputs(None, "p1", self.BASE), [])
        self.assertEqual(runwatch.collect_outputs(self.hist({"1": {}}), "p1", self.BASE), [])
        self.assertEqual(
            runwatch.collect_outputs(self.hist({"1": {"images": [{"subfolder": "video"}]}}), "p1", self.BASE),
            [],
        )
        # history 里没有这个 prompt_id
        self.assertEqual(runwatch.collect_outputs({"other": {}}, "p1", self.BASE), [])


class ProgressTest(unittest.TestCase):
    def test_director_payload_without_prompt_id(self) -> None:
        patch = runwatch.parse_director_progress(
            {"node_id": "9", "overall_value": 42, "overall_max": 100, "phase": "sampling"}
        )
        self.assertIsNotNone(patch)
        assert patch
        self.assertEqual(patch["nodeId"], "9")
        self.assertTrue(patch["overall"])
        self.assertEqual(patch["phaseLabel"], "sampling")

    def test_percent_is_monotonic(self) -> None:
        """实测抖动序列 75% → 38% → 19% → 94%：条子只许往前走。"""
        cur = {"value": 0, "max": 0}
        seen: list[float] = []
        for value, max_ in [(75, 100), (38, 100), (19, 100), (94, 100)]:
            patch = {"overall": True, "value": value, "max": max_}
            cur["value"], cur["max"] = runwatch.merge_progress(cur, patch)
            seen.append(cur["value"] / cur["max"])
        self.assertEqual(seen, [0.75, 0.75, 0.75, 0.94])

    def test_step_progress_does_not_overwrite_overall(self) -> None:
        cur = {"value": 40, "max": 100}
        v, m = runwatch.merge_progress(cur, {"overall": False, "value": 1, "max": 3})
        self.assertEqual((v, m), (40, 100))


class SubmitTest(unittest.TestCase):
    def test_uses_backend_client_id_and_records_job(self) -> None:
        http = FakeHttp()
        http.on("POST", "/prompt", {"prompt_id": "pid-1"})
        w = make_watcher(http)
        job = submit_one(w)
        sent = http.of("POST", "/prompt")[0]
        self.assertEqual(sent["body"]["client_id"], w.client_id)
        self.assertEqual(job["promptId"], "pid-1")
        self.assertEqual(job["status"], "queued")
        self.assertEqual(job["onlySegments"], [0, 2])
        self.assertEqual(w.list_jobs()[0]["id"], job["id"])

    def test_http_error_becomes_runwatch_error(self) -> None:
        http = FakeHttp()
        http.on("POST", "/prompt", (400, {"error": "节点校验失败：缺 seed"}))
        w = make_watcher(http)
        with self.assertRaises(runwatch.RunWatchError) as ctx:
            submit_one(w)
        self.assertEqual(ctx.exception.status, 502)
        self.assertIn("缺 seed", ctx.exception.message)
        self.assertEqual(w.jobs, [])

    def test_requires_prompt_and_base(self) -> None:
        w = make_watcher(FakeHttp())
        with self.assertRaises(runwatch.RunWatchError):
            w.submit({"baseUrl": "", "prompt": {"1": {}}})
        with self.assertRaises(runwatch.RunWatchError):
            w.submit({"baseUrl": "http://x", "prompt": None})


class EventTest(unittest.TestCase):
    def setUp(self) -> None:
        self.http = FakeHttp()
        self.http.on("POST", "/prompt", {"prompt_id": "pid-1"})
        self.w = make_watcher(self.http)
        self.job = submit_one(self.w)

    def _events(self, *pairs: tuple[str, dict[str, Any]]) -> None:
        for etype, data in pairs:
            self.w._on_message({"type": etype, "data": data})

    def test_director_progress_attaches_by_node_id(self) -> None:
        self._events(
            ("execution_start", {"prompt_id": "pid-1"}),
            (
                runwatch.DIRECTOR_PROGRESS_EVENT,
                {"node_id": "9", "overall_value": 30, "overall_max": 100, "segment": 1, "phase_label": "一采"},
            ),
        )
        self.assertEqual(self.job["status"], "running")
        self.assertEqual(self.job["progress"]["value"], 30)
        self.assertEqual(self.job["progress"]["phaseLabel"], "一采")

    def test_director_event_from_other_node_is_ignored(self) -> None:
        self._events(
            (runwatch.DIRECTOR_PROGRESS_EVENT, {"node_id": "77", "overall_value": 5, "overall_max": 100})
        )
        self.assertEqual(self.job["progress"]["value"], 0)

    def test_director_event_goes_to_the_running_job_not_the_newest(self) -> None:
        """沙箱实测到的错归属：导演事件不带 prompt_id，而任务表新的在前。

        上一跑正在出第 2 段时提交下一跑，若按「第一个匹配」分，进度会画到刚提交
        的那条上，真正在跑的那条反而一直停在 0%。
        """
        self._events(("execution_start", {"prompt_id": "pid-1"}))
        self.http.on("POST", "/prompt", {"prompt_id": "pid-2"})
        newer = submit_one(self.w)
        self._events(
            (runwatch.DIRECTOR_PROGRESS_EVENT, {"node_id": "9", "overall_value": 55, "overall_max": 100, "segment": 2})
        )
        self.assertEqual(self.job["progress"]["value"], 55)
        self.assertEqual(newer["progress"]["value"], 0)

    def test_executing_prompt_beats_submission_order(self) -> None:
        """两条都已开跑时（错过前一条的收尾），认「这台现在在跑哪一跑」。"""
        base = "http://127.0.0.1:1"
        self.job["submittedAt"] = 1000
        self._events(("execution_start", {"prompt_id": "pid-1"}))
        self.http.on("POST", "/prompt", {"prompt_id": "pid-2"})
        newer = submit_one(self.w)
        newer["submittedAt"] = 2000
        newer["startedAt"] = 2001
        self.w._on_message(
            {"type": "execution_start", "data": {"prompt_id": "pid-2"}},
            base,
        )
        self.w._on_message(
            {"type": runwatch.DIRECTOR_PROGRESS_EVENT,
             "data": {"node_id": "9", "overall_value": 40, "overall_max": 100, "segment": 1}},
            base,
        )
        self.assertEqual(newer["progress"]["value"], 40)
        self.assertEqual(self.job["progress"]["value"], 0)

    def test_executed_then_history_finishes_and_collects(self) -> None:
        self.http.on(
            "GET",
            "/history/pid-1",
            {
                "pid-1": {
                    "outputs": {
                        "9": {"images": [{"filename": "ep01_final.mp4", "subfolder": "x", "type": "output"}]},
                        "12": {"images": [{"filename": "key_0001.png", "type": "output"}]},
                    }
                }
            },
        )
        self._events(("executed", {"node": "9", "prompt_id": "pid-1"}))
        self.w._tick_finish_retries()
        self.assertEqual(self.job["status"], "done")
        kinds = {o["kind"] for o in self.job["outputs"]}
        self.assertEqual(kinds, {"video", "image"})
        self.assertTrue(self.job["outputs"][0]["url"].startswith("/api/comfy/view?"))

    def test_refresh_with_gone_history_keeps_collected_outputs(self) -> None:
        """「重取产物」绝不能把已经收回来的成品清空。

        两条都会撞到：① ComfyUI 重启过 / history 被清理，`/history/<pid>` 干脆没有
        这一条；② 那条 history 还在，但里面已经列不出文件。两种情况下按原样覆盖
        都等于"这次什么都没出"，而片明明还在盘上 —— 比取不到更糟。
        """
        self.http.on(
            "GET", "/history/pid-1", {"pid-1": {"outputs": {"9": {"images": [{"filename": "a.mp4"}]}}}}
        )
        self._events(("executed", {"prompt_id": "pid-1"}))
        self.w._tick_finish_retries()
        self.assertEqual(len(self.job["outputs"]), 1)

        # ① 整条 history 没了：_history 直接返回 None，这一跑的记录一个字都不该动
        self.http.on("GET", "/history/pid-1", {})
        out = self.w.refresh(self.job["id"])
        self.assertEqual(len(out["outputs"]), 1)
        self.assertEqual(out["status"], "done")

        # ② history 还在但列不出文件：也不许抹掉旧的
        self.http.on("GET", "/history/pid-1", {"pid-1": {"outputs": {}}})
        out = self.w.refresh(self.job["id"])
        self.assertEqual(len(out["outputs"]), 1)
        self.assertIn("保留", out["logs"][-1]["text"])

    def test_finish_retries_until_history_lands(self) -> None:
        self._events(("executing", {"node": None, "prompt_id": "pid-1"}))
        self.w._tick_finish_retries()
        self.assertEqual(self.job["status"], "queued")
        self.http.on("GET", "/history/pid-1", {"pid-1": {"outputs": {}}})
        # 到期后重试一次就收尾
        self.w._finish_due[self.job["id"]] = time.time() - 1
        self.w._tick_finish_retries()
        self.assertEqual(self.job["status"], "done")

    def test_execution_error(self) -> None:
        self._events(("execution_error", {"prompt_id": "pid-1", "exception_message": "CUDA out of memory"}))
        self.assertEqual(self.job["status"], "error")
        self.assertIn("out of memory", self.job["error"])

    def test_interrupt_calls_comfy_and_marks(self) -> None:
        self.http.on("POST", "/interrupt", {})
        out = self.w.interrupt(self.job["id"])
        self.assertEqual(out["status"], "interrupted")
        self.assertEqual(len(self.http.of("POST", "/interrupt")), 1)

    def test_logs_do_not_grow_forever(self) -> None:
        for i in range(runwatch.LOG_KEEP + 50):
            self.w._log(self.job, "info", f"line {i}")
        self.assertEqual(len(self.job["logs"]), runwatch.LOG_KEEP)
        self.assertEqual(self.job["logs"][-1]["text"], f"line {runwatch.LOG_KEEP + 49}")


class ReconcileTest(unittest.TestCase):
    @staticmethod
    def _age(job: dict[str, Any]) -> None:
        """把这条任务变成「两分钟前提交的、之后一条事件都没来过」。"""
        past = runwatch.now_ms() - runwatch.LOST_AFTER_MS - 1
        job["submittedAt"] = past
        job["lastEventAt"] = past

    def test_queue_membership_keeps_waiting_job(self) -> None:
        http = FakeHttp()
        http.on("POST", "/prompt", {"prompt_id": "pid-1"})
        http.on("GET", "/queue", {"queue_pending": [[1, "pid-1", {}, [], []]], "queue_running": []})
        w = make_watcher(http)
        job = submit_one(w)
        self._age(job)
        w.reconcile()
        self.assertEqual(job["status"], "queued")

    def test_gone_from_everywhere_marks_lost(self) -> None:
        http = FakeHttp()
        http.on("POST", "/prompt", {"prompt_id": "pid-1"})
        http.on("GET", "/queue", {"queue_pending": [], "queue_running": []})
        w = make_watcher(http)
        job = submit_one(w)
        self._age(job)
        w.reconcile()
        self.assertEqual(job["status"], "error")
        self.assertIn("查不到", job["error"])

    def test_recent_event_is_not_declared_lost(self) -> None:
        http = FakeHttp()
        http.on("POST", "/prompt", {"prompt_id": "pid-1"})
        http.on("GET", "/queue", {"queue_pending": [], "queue_running": []})
        w = make_watcher(http)
        job = submit_one(w)
        w.reconcile()
        self.assertEqual(job["status"], "queued")

    def test_history_finishes_even_when_browser_never_saw_it(self) -> None:
        """这条就是「搬到后端」的全部理由：页面早关了，产物照样要收回来。"""
        http = FakeHttp()
        http.on("POST", "/prompt", {"prompt_id": "pid-1"})
        http.on("GET", "/queue", {"queue_pending": [], "queue_running": []})
        http.on(
            "GET",
            "/history/pid-1",
            {"pid-1": {"outputs": {"9": {"images": [{"filename": "f.mp4"}]}}}},
        )
        w = make_watcher(http)
        job = submit_one(w)
        self._age(job)
        w.reconcile()
        self.assertEqual(job["status"], "done")
        self.assertEqual(job["outputs"][0]["kind"], "video")

    def test_queue_checked_per_base(self) -> None:
        """两台 ComfyUI：拿第一台的队列判第二台的任务会把还在排队的判死。"""
        http = FakeHttp()
        http.on("POST", "/prompt", {"prompt_id": "pid-x"})
        w = make_watcher(http)
        a = submit_one(w, "http://127.0.0.1:6001")
        b = submit_one(w, "http://127.0.0.1:6002")
        for j in (a, b):
            self._age(j)

        def spy(base: str, method: str, path: str, **kw: Any) -> tuple[int, str, bytes]:
            if path.startswith("/queue"):
                if base.endswith("6001"):
                    return 200, "application/json", json.dumps(
                        {"queue_running": [[1, a["promptId"], {}, [], []]]}
                    ).encode()
                return 200, "application/json", b'{"queue_running":[],"queue_pending":[]}'
            if path.startswith("/history"):
                return 404, "application/json", b"{}"
            return http(base, method, path, **kw)

        w.http = spy  # type: ignore[assignment]
        w.reconcile()
        self.assertEqual(a["status"], "queued")
        self.assertEqual(b["status"], "error")


class FinishRetryTest(unittest.TestCase):
    """收尾重查不能变成永动机：失败的任务和查不到的任务都必须停下来。"""

    def setUp(self) -> None:
        self.http = FakeHttp()
        self.http.on("POST", "/prompt", {"prompt_id": "pid-1"})
        self.w = make_watcher(self.http)

    def test_error_job_stops_being_retried(self) -> None:
        job = submit_one(self.w)
        job["status"] = "error"
        self.w._finish_due[job["id"]] = 0.0
        self.w._tick_finish_retries()
        self.assertNotIn(job["id"], self.w._finish_due, "已经失败的任务不该再去问 history")
        self.assertEqual(job["status"], "error")

    def test_gives_up_after_max_tries(self) -> None:
        job = submit_one(self.w)
        job["status"] = "running"
        # 队列里已经没有这一跑了 + history 也查不到 —— 这才是真没了
        self.http.on("GET", "/queue", {"queue_pending": [], "queue_running": []})
        self.w._finish_due[job["id"]] = 0.0
        self.w._finish_tries[job["id"]] = runwatch.FINISH_RETRY_MAX
        self.w._tick_finish_retries()
        self.assertNotIn(job["id"], self.w._finish_due)
        self.assertEqual(job["status"], "error", "无限重试会让界面永远转圈，得给个结论")
        self.assertIn("history", job["error"])

    def test_still_queued_never_gives_up(self) -> None:
        """真机致命的那个 bug：history 只在整条 prompt 收尾后才写。

        9 段批量跑了 13 分 39 秒，第 60 秒就被判「history 一直为空」置 error，
        成片其实好端端在盘上。所以只要对面队列里还有这一跑，重查次数就一次都
        不许加 —— 跑多久等多久。
        """
        job = submit_one(self.w)
        job["status"] = "running"
        self.http.on(
            "GET", "/queue", {"queue_pending": [], "queue_running": [[0, "pid-1", {}, [], []]]}
        )
        for _ in range(runwatch.FINISH_RETRY_MAX * 3):
            self.w._finish_due[job["id"]] = 0.0
            self.w._tick_finish_retries()
        self.assertEqual(job["status"], "running", "还在跑就绝不许判死")
        self.assertEqual(job["error"], "")
        self.assertNotIn(job["id"], self.w._finish_tries, "在跑的时候不该消耗重查配额")

    def test_queued_then_finished_collects_outputs(self) -> None:
        """跑完那一刻：队列空了、history 有了 —— 正常收尾，产物要收全。"""
        job = submit_one(self.w)
        job["status"] = "running"
        job["progress"]["value"] = 32
        job["progress"]["max"] = 36
        self.http.on("GET", "/queue", {"queue_pending": [], "queue_running": []})
        self.http.on(
            "GET",
            "/history/pid-1",
            {"pid-1": {"outputs": {"14": {"images": [{"filename": "ep01.mp4"}]}}}},
        )
        self.w._finish_due[job["id"]] = 0.0
        self.w._tick_finish_retries()
        self.assertEqual(job["status"], "done")
        self.assertEqual(job["outputs"][0]["kind"], "video")
        # 完成的任务不许停在 89%：批量节点最后一截采样没有事件
        self.assertEqual(job["progress"]["value"], job["progress"]["max"])

    def test_queue_endpoint_flaky_does_not_kill_the_job(self) -> None:
        """队列接口自己抖了（超时 / 502）不该等于「片没了」。"""
        job = submit_one(self.w)
        job["status"] = "running"
        self.http.on("GET", "/queue", (502, {"error": "bad gateway"}))
        for _ in range(5):
            self.w._finish_due[job["id"]] = 0.0
            self.w._tick_finish_retries()
        self.assertEqual(job["status"], "running")

    def test_rescue_collects_history_that_lands_after_the_verdict(self) -> None:
        """已经判死的任务，history 晚到也要把片收回来（这次真机丢的就是这一步）。"""
        job = submit_one(self.w)
        job["status"] = "error"
        job["error"] = "ComfyUI 的队列里已经没有这一跑了，history 里也查不到结果"
        self.w._arm_rescue(job)
        self.assertIn(job["id"], self.w._rescue)

        self.http.on(
            "GET",
            "/history/pid-1",
            {"pid-1": {"outputs": {"14": {"images": [{"filename": "late.mp4"}]}}}},
        )
        self.w._rescue[job["id"]] = 0.0
        self.w._tick_rescue()
        self.assertEqual(job["status"], "done")
        self.assertEqual(job["outputs"][0]["filename"], "late.mp4")
        self.assertEqual(job["error"], "", "补收成功后不该再挂着那条红字错误")
        self.assertNotIn(job["id"], self.w._rescue)

    def test_rescue_stops_after_window(self) -> None:
        job = submit_one(self.w)
        job["status"] = "error"
        self.w._arm_rescue(job)
        self.w._rescue_tries[job["id"]] = runwatch.RESCUE_MAX
        self.w._rescue[job["id"]] = 0.0
        self.w._tick_rescue()
        self.assertNotIn(job["id"], self.w._rescue, "补收窗口用完就停，不能变成永动机")

    def test_done_job_is_dropped_silently(self) -> None:
        job = submit_one(self.w)
        job["status"] = "done"
        self.w._finish_due[job["id"]] = 0.0
        self.w._tick_finish_retries()
        self.assertNotIn(job["id"], self.w._finish_due)
        self.assertEqual(job["status"], "done")


class PersistenceTest(unittest.TestCase):
    def test_save_and_reload(self) -> None:
        import tempfile

        http = FakeHttp()
        http.on("POST", "/prompt", {"prompt_id": "pid-1"})
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            w = make_watcher(http, tmp)
            job = submit_one(w)
            w._save()
            self.assertTrue((tmp / "run-jobs.json").is_file())

            w2 = make_watcher(http, tmp)
            w2.load()
            self.assertEqual([j["id"] for j in w2.jobs], [job["id"]])
            self.assertEqual(w2.list_jobs("ep-1")[0]["promptId"], "pid-1")
            self.assertEqual(w2.list_jobs("nope"), [])

    def test_forget_and_clear_finished(self) -> None:
        http = FakeHttp()
        http.on("POST", "/prompt", {"prompt_id": "pid-1"})
        w = make_watcher(http)
        job = submit_one(w)
        job["status"] = "done"
        self.assertEqual(w.clear_finished(), 1)
        self.assertEqual(w.jobs, [])
        submit_one(w)
        w.forget(w.jobs[0]["id"])
        self.assertEqual(w.jobs, [])

    def test_reload_keeps_rescuing_recent_failures(self) -> None:
        """后端重启（比如换代码）不该把「判死但片其实在盘上」的任务一起埋了。"""
        import tempfile

        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            stale = {
                "id": "job-stale",
                "promptId": "pid-old",
                "baseUrl": "http://127.0.0.1:1",
                "status": "error",
                "submittedAt": runwatch.now_ms() - 10 * 3600 * 1000,
                "endedAt": runwatch.now_ms() - 10 * 3600 * 1000,
            }
            fresh = dict(stale, id="job-fresh", promptId="pid-new", submittedAt=runwatch.now_ms(), endedAt=runwatch.now_ms())
            (tmp / "run-jobs.json").write_text(
                json.dumps({"jobs": [fresh, stale]}), encoding="utf-8"
            )
            w = make_watcher(FakeHttp(), tmp)
            w.load()
            self.assertIn("job-fresh", w._rescue, "几小时内失败的应该继续补收")
            self.assertNotIn("job-stale", w._rescue, "十小时前的老账不该再折腾对面")


class LiveSocketTest(unittest.TestCase):
    """真握手 + 真帧：假到能连上、能推事件、能超时不判死。"""

    def setUp(self) -> None:
        self.server = FakeComfyWS()
        self.watcher: runwatch.RunWatcher | None = None

    def tearDown(self) -> None:
        if self.watcher:
            for conn in list(self.watcher.conns.values()):
                conn.close()
        self.server.stop()

    def _watcher(self) -> tuple[runwatch.RunWatcher, str]:
        http = FakeHttp()
        http.on("POST", "/prompt", {"prompt_id": "pid-live"})
        w = make_watcher(http)
        self.watcher = w
        job = submit_one(w, self.server.base)
        return w, str(job["id"])

    def _wait_conn(self, w: runwatch.RunWatcher, timeout: float = 3.0) -> bool:
        deadline = time.time() + timeout
        while time.time() < deadline:
            if self.server.conns:
                return True
            time.sleep(0.02)
        return False

    def test_submit_opens_ws_with_backend_client_id(self) -> None:
        w, _ = self._watcher()
        self.assertTrue(self._wait_conn(w))
        self.assertEqual(self.server.client_ids, [w.client_id])

    def test_events_driven_end_to_end(self) -> None:
        w, _ = self._watcher()
        assert self._wait_conn(w)
        self.server.push("execution_start", {"prompt_id": "pid-live"})
        self.server.push(
            runwatch.DIRECTOR_PROGRESS_EVENT,
            {"node_id": "9", "overall_value": 10, "overall_max": 100, "phase": "denoise"},
        )
        job = w.jobs[0]
        deadline = time.time() + 3
        while job["progress"]["value"] < 10 and time.time() < deadline:
            w._pump()
            time.sleep(0.02)
        self.assertEqual(job["status"], "running")
        self.assertEqual(job["progress"]["value"], 10)
        self.assertIn("denoise", " ".join(x["text"] for x in job["logs"]))

    def test_idle_poll_does_not_kill_the_connection(self) -> None:
        """空转（超时没数据）绝不能被判成「对面关了」—— 否则连接第一个 tick 就没了。"""
        w, _ = self._watcher()
        assert self._wait_conn(w)
        conn = list(w.conns.values())[0]
        for _ in range(5):
            self.assertEqual(conn.poll(wait=0.05), [])
        self.assertFalse(conn.closed)

    def test_ping_gets_pong(self) -> None:
        w, _ = self._watcher()
        assert self._wait_conn(w)
        c = self.server.conns[0]
        c.settimeout(2.0)
        c.sendall(server_frame(b"hi", opcode=0x9))  # ping
        w._pump()  # 客户端不自己起线程时就靠这一脚把 pong 发出去
        data = c.recv(4096)
        self.assertTrue(data)
        self.assertEqual(data[0] & 0x0F, 0xA)  # pong

    def test_idle_connection_closes(self) -> None:
        w, _ = self._watcher()
        assert self._wait_conn(w)
        w.jobs[0]["status"] = "done"
        w._idle_since[list(w.conns.keys())[0]] = time.time() - runwatch.IDLE_CLOSE_SEC - 1
        w._pump()
        self.assertEqual(w.conns, {})


class LoopTest(unittest.TestCase):
    def test_loop_survives_exceptions(self) -> None:
        """一次抖动不能把看守线程带走：任务表还得继续对账。"""

        def boom() -> None:
            raise RuntimeError("对账炸了")

        w = runwatch.RunWatcher(http=None, path_provider=None)
        w.jobs.append(
            {
                "id": "j1",
                "status": "running",
                "baseUrl": "",
                "promptId": "p",
                "progress": runwatch.empty_progress(),
                "logs": [],
                "outputs": [],
                "lastEventAt": runwatch.now_ms(),
            }
        )
        w.reconcile = boom  # type: ignore[method-assign]
        w.start()
        deadline = time.time() + 3
        while not w.last_error and time.time() < deadline:
            time.sleep(0.05)
        self.assertIn("对账炸了", w.last_error)
        assert w._thread
        self.assertTrue(w._thread.is_alive())
        w.reconcile = lambda: None  # type: ignore[method-assign]
        w.stop()


class HistoryTimingTest(unittest.TestCase):
    """收尾时用 ComfyUI 自己的时间戳校正「用时」。

    这一条专用的理由是 2026-11-12 那跑：推送整条断了，``startedAt`` 一个值都
    没有，任务卡上「用时」只能显示「—」，而用户问的正是"这一跑到底花了多久"。
    ``/history`` 里的 ``timestamp`` 与听没听见事件无关，所以它必须能兜住。
    """

    @staticmethod
    def _history(start: int = 0, end: int = 0) -> dict[str, Any]:
        msgs = []
        if start:
            msgs.append(["execution_start", {"prompt_id": "p1", "timestamp": start}])
        if end:
            msgs.append(["execution_success", {"prompt_id": "p1", "timestamp": end}])
        return {"p1": {"status": {"messages": msgs}, "outputs": {}}}

    def test_reads_both_ends(self):
        self.assertEqual(
            runwatch.history_times(self._history(1000, 54000), "p1"), (1000, 54000)
        )

    def test_unknown_is_zero(self):
        self.assertEqual(runwatch.history_times({}, "p1"), (0, 0))
        self.assertEqual(runwatch.history_times(None, "p1"), (0, 0))

    def test_error_also_closes_the_run(self):
        hist = {
            "p1": {
                "status": {
                    "messages": [
                        ["execution_start", {"timestamp": 1000}],
                        ["execution_error", {"timestamp": 9000}],
                    ]
                },
                "outputs": {},
            }
        }
        self.assertEqual(runwatch.history_times(hist, "p1"), (1000, 9000))

    def test_finish_repairs_missing_started_at(self):
        http = FakeHttp()
        http.on("POST", "/prompt", {"prompt_id": "pid-1"})
        w = make_watcher(http)
        job = submit_one(w)
        job["promptId"] = "p1"
        job["startedAt"] = None
        job["endedAt"] = None
        w._finish(job, self._history(1_700_000_000_000, 1_700_003_256_000))
        self.assertEqual(job["startedAt"], 1_700_000_000_000)
        self.assertEqual(job["endedAt"], 1_700_003_256_000)
        self.assertIn(
            "用时 54:16",
            " ".join(str(x.get("text") or "") for x in job["logs"]),
        )

    def test_duration_format(self):
        self.assertEqual(runwatch.fmt_duration(0), "—")
        self.assertEqual(runwatch.fmt_duration(54_000), "0:54")
        self.assertEqual(runwatch.fmt_duration(3_256_000), "54:16")
        self.assertEqual(runwatch.fmt_duration(3_723_000), "1:02:03")


if __name__ == "__main__":
    unittest.main(verbosity=2)
