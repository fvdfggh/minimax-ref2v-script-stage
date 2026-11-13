"""运行任务看守：下单、连 ComfyUI、记账、回收产物，全在后端这一条线程里。

为什么要把它从浏览器搬进来：

进度原来是浏览器直连 ``ws://127.0.0.1:8188/ws`` 拿的，任务表也存在 Pinia 内存里
（只把一份快照 ``kvSet('runJobs')`` 写回后端）。于是「跑完之后回收产物」这条
**唯一**的路径挂在页面上 —— 页面一关，ComfyUI 明明出了片，剧本台这边却永远停在
「运行中 · 42%、0 个产物」；再过两分钟，兜底对账还会把它判成失联直接置 error，
要用户重新提交一次才能看见产物。

现在浏览器只下单（把编译好的 API 交给这里）和读状态（``GET /api/run/jobs``），
连接与记账由本模块负责，页面关掉、刷新、换标签都不影响任务。

只准用标准库 —— 和后端其它部分一样，少一个依赖就少一个装不上的理由。
"""

from __future__ import annotations

import base64
import copy
import hashlib
import json
import os
import socket
import ssl
import struct
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlencode, urlparse

# Windows 上 os.replace 会偶发 WinError 5（目标被别的句柄开着），
# store 里那个写函数已经带全局锁 + 重试 + 兜底直写，不在这儿重造一遍。
from store import _atomic_write_json

# ------------------------------ 常量 ------------------------------

DIRECTOR_PROGRESS_EVENT = "minimax_director_opt_progress"

JOB_KEEP = 30
LOG_KEEP = 300
RECONCILE_SEC = 7.0
FINISH_RETRY_SEC = 1.5
#: 收尾重查次数上限。1.5s × 40 ≈ 1 分钟，足够覆盖"对面 history 落盘慢"。
#: **只在「这一跑已经不在对面队列里」之后才开始计数** —— 还在跑的时候
#: history 本来就是空的，拿次数去数它等于给长批次判死刑（真机踩过：一条
#: 9 段批量跑了 13 分 39 秒，第 60 秒被判「查不到结果」，片其实出在盘上）。
FINISH_RETRY_MAX = 40
#: 对面还在队列里（running / pending）时的重查间隔。这一跑没结束，
#: history 必然为空，问得再勤也没用，只白占对面的 HTTP 线程。
FINISH_QUEUED_SEC = 15.0
#: 补收窗口：已经写成 error 的任务，history 后来才落盘的（对面卡在收尾、
#: 或多卡流水线最后才写）仍然要收回来 —— 判过死刑不等于片不存在。
RESCUE_EVERY_SEC = 30.0
RESCUE_MAX = 40  # 30s × 40 ≈ 20 分钟
#: 进程重启时，只有这个时间窗内失败过的任务才重新挂补收（老账不碰）
RESCUE_ON_LOAD_SEC = 6 * 3600
LOST_AFTER_MS = 120_000
IDLE_CLOSE_SEC = 60.0
TICK_SEC = 0.4
_CONNECT_RETRY_SEC = 10.0
#: 有活任务却这么久一条事件都没收到 ⇒ 判定这条 ws 是半开死连接，主动重连。
#:
#: 为什么不是「越小越好」：导演节点在 TE 加载 / 收尾这类**纯 CPU 段**里可以
#: 三五分钟不发进度，而那些时段本来就没东西可看。180 s 是「正常最长静默」的
#: 两倍余量 —— 真静默到这个份上，重连一次也只是一次握手，不会打断 ComfyUI。
SILENT_RECONNECT_SEC = 180.0
#: 同一条连接的重连告警最少间隔（日志里别刷屏）
SILENT_WARN_EVERY_SEC = 900.0

ACTIVE_STATUS = ("submitting", "queued", "running")

_WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
_OP_CONT = 0x0
_OP_TEXT = 0x1
_OP_BINARY = 0x2
_OP_CLOSE = 0x8
_OP_PING = 0x9
_OP_PONG = 0xA

#: 能交给 <video> 播的扩展名（含纯音频）。必须按扩展名判、不能按 history 的
#: 键名判：ComfyUI 的 SaveVideo 把 mp4 塞在 `images` 键下，按键名判会渲染成
#: `<img src="....mp4">` —— 一片黑。
VIDEO_EXT = {
    ".mp4", ".webm", ".mov", ".mkv", ".m4v", ".avi", ".flv",
    ".wav", ".mp3", ".flac", ".m4a", ".ogg", ".opus",
}


class RunWatchError(Exception):
    """给路由层直接翻译成 HTTP 错误。"""

    def __init__(self, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.message = message
        self.status = status


def now_ms() -> int:
    return int(time.time() * 1000)


def is_active(job: dict[str, Any]) -> bool:
    return str(job.get("status") or "") in ACTIVE_STATUS


def kind_of_file(filename: str) -> str:
    dot = filename.rfind(".")
    ext = filename[dot:].lower() if dot >= 0 else ""
    return "video" if ext in VIDEO_EXT else "image"


# ------------------------------ 进度解析 ------------------------------


def _num(data: dict[str, Any], key: str, default: float = 0) -> float:
    """照前端那条规矩来：字段缺、不是数、或者等于 0，都算「没报」，保留原值。"""
    try:
        v = float(data.get(key))  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return default
    return v if v != 0 else default


def _str(data: dict[str, Any], key: str, default: str = "") -> str:
    v = data.get(key)
    return v if isinstance(v, str) and v else default


def parse_director_progress(data: dict[str, Any] | None) -> dict[str, Any] | None:
    """导演节点自定义进度事件的载荷 → 进度补丁。

    两个实测坑（和前端同源）：事件名不是标准的 ``progress``；载荷里**没有
    prompt_id**，只有 ``node_id`` —— 只认标准事件的话进度条永远是 0%。
    """
    if not data:
        return None
    value = _num(data, "overall_value", _num(data, "value", 0))
    max_ = _num(data, "overall_max", _num(data, "max", 0))
    if not max_ and not value:
        return None
    return {
        "nodeId": _str(data, "node_id"),
        # 只有带 overall_* 的那条才是整体进度；采样步里的 1/3 会把它打回去
        "overall": ("overall_value" in data) or ("overall_max" in data),
        "value": value,
        "max": max_,
        "segment": _num(data, "segment"),
        "segmentTotal": _num(data, "segment_total", _num(data, "timeline_segment_total")),
        "timelineSegment": _str(data, "timeline_segment"),
        "phase": _str(data, "phase"),
        "phaseLabel": _str(data, "phase_label", _str(data, "phase")),
        "framesLabel": _str(data, "frames_label"),
        "remainingSegments": _num(data, "remaining_segments"),
    }


def merge_progress(cur: dict[str, Any], patch: dict[str, Any]) -> tuple[float, float]:
    """**按百分比单调**合并：4 段并发各报各的口径，直接 max(value) 守不住。

    实测四卡跑时百分比在 75% → 38% → 19% → 94% 之间来回跳，看着就像卡死。
    所以更低的（落后段 / 步内上报）一律丢弃，进度条只许前进。
    """
    if not patch.get("overall"):
        return float(cur.get("value") or 0), float(cur.get("max") or 0)
    p_max = float(patch.get("max") or 0)
    if p_max <= 0:
        return float(cur.get("value") or 0), float(cur.get("max") or 0)
    c_value = float(cur.get("value") or 0)
    c_max = float(cur.get("max") or 0)
    cur_pct = (c_value / c_max) if c_max > 0 else -1
    next_pct = float(patch.get("value") or 0) / p_max
    if cur_pct >= 0 and next_pct < cur_pct:
        return c_value, c_max
    return float(patch.get("value") or 0), p_max


def empty_progress() -> dict[str, Any]:
    return {
        "value": 0,
        "max": 0,
        "segment": 0,
        "segmentTotal": 0,
        "timelineSegment": "",
        "phase": "",
        "phaseLabel": "",
        "framesLabel": "",
        "remainingSegments": 0,
        "updatedAt": 0,
    }


# ------------------------------ 产物收集 ------------------------------


def harvest_files(value: Any, depth: int = 0) -> list[dict[str, Any]]:
    """从任意一层里把形如 ``{filename, subfolder, type}`` 的条目捞出来。

    不写死 images/videos/gifs 三个键：自定义节点把产出放哪个键全凭作者心情。
    """
    if depth > 3 or not value:
        return []
    if isinstance(value, list):
        out: list[dict[str, Any]] = []
        for v in value:
            out.extend(harvest_files(v, depth + 1))
        return out
    if not isinstance(value, dict):
        return []
    fn = value.get("filename")
    if isinstance(fn, str) and fn:
        return [value]
    out = []
    for v in value.values():
        out.extend(harvest_files(v, depth + 1))
    return out


def collect_outputs(history: dict[str, Any] | None, prompt_id: str, base: str) -> list[dict[str, Any]]:
    entry = (history or {}).get(prompt_id) or {}
    outputs = entry.get("outputs") if isinstance(entry, dict) else None
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    if not isinstance(outputs, dict):
        return out
    for node_id, node_out in outputs.items():
        for r in harvest_files(node_out):
            filename = str(r.get("filename") or "")
            if not filename:
                continue
            subfolder = str(r.get("subfolder") or "")
            type_ = str(r.get("type") or "output")
            key = f"{type_}/{subfolder}/{filename}"
            if key in seen:
                continue
            seen.add(key)
            qs = urlencode({"base": base, "filename": filename, "subfolder": subfolder, "type": type_})
            out.append(
                {
                    "kind": kind_of_file(filename),
                    "filename": filename,
                    "subfolder": subfolder,
                    "type": type_,
                    # 相对地址：同源托管直接能用；开发态由前端补后端地址
                    "url": f"/api/comfy/view?{qs}",
                    "nodeId": str(node_id),
                }
            )
    return out


def extract_queue_ids(payload: Any) -> list[str]:
    """ComfyUI 队列项形如 ``[序号, prompt_id, prompt, extra, outputs]``。"""
    out: list[str] = []
    if not isinstance(payload, dict):
        return out
    for name in ("queue_running", "queue_pending"):
        items = payload.get(name)
        if not isinstance(items, list):
            continue
        for item in items:
            if isinstance(item, list) and len(item) > 1 and isinstance(item[1], str):
                out.append(item[1])
    return out


def history_times(history: dict[str, Any] | None, prompt_id: str) -> tuple[int, int]:
    """从 ``/history`` 里抠出这一跑**真实的**开始/结束时刻（毫秒）。

    为什么不能只靠推送：推送会断（网络、ComfyUI 重启、看守线程掉线），断了就
    ``startedAt`` 一个值都没有 —— 任务卡上「用时」那格只能显示「—」，而用户要的
    恰恰就是"这一跑花了多久"。``/history`` 的 ``status.messages`` 里 ComfyUI
    自己记了 ``execution_start`` / ``execution_success`` 的 ``timestamp``，
    这是**对面进程的墙钟**，与我们听没听见事件无关。

    返回 ``(start, end)``，缺的那一端是 0（调用方按"不知道"处理）。
    """
    entry = (history or {}).get(prompt_id) if isinstance(history, dict) else None
    if not isinstance(entry, dict):
        return 0, 0
    msgs = ((entry.get("status") or {}).get("messages") or [])
    start = 0
    end = 0
    for item in msgs:
        if not (isinstance(item, (list, tuple)) and len(item) >= 2):
            continue
        name = str(item[0] or "")
        payload = item[1] if isinstance(item[1], dict) else {}
        ts = payload.get("timestamp")
        if not isinstance(ts, (int, float)) or ts <= 0:
            continue
        if name == "execution_start" and not start:
            start = int(ts)
        elif name in ("execution_success", "execution_error", "execution_interrupted"):
            end = int(ts)
    return start, end


def fmt_duration(ms: int) -> str:
    """``54000`` → ``15:00``；超过一小时给 ``1:02:03``。"""
    if ms <= 0:
        return "—"
    sec = int(round(ms / 1000.0))
    h, rem = divmod(sec, 3600)
    m, s = divmod(rem, 60)
    return f"{h}:{m:02d}:{s:02d}" if h else f"{m}:{s:02d}"


# ------------------------------ WebSocket 客户端 ------------------------------


def ws_url(base: str, client_id: str) -> str:
    raw = (base or "").strip().rstrip("/")
    if raw.startswith("https://"):
        raw = "wss://" + raw[len("https://") :]
    elif raw.startswith("http://"):
        raw = "ws://" + raw[len("http://") :]
    else:
        raw = "ws://" + raw
    return f"{raw}/ws?{urlencode({'clientId': client_id})}"


def encode_frame(opcode: int, payload: bytes, mask_key: bytes | None = None) -> bytes:
    """客户端 → 服务端的帧必须掩码（RFC6455），掩码键随帧随机。"""
    key = mask_key if mask_key is not None else os.urandom(4)
    n = len(payload)
    head = bytearray([0x80 | opcode])
    if n < 126:
        head.append(0x80 | n)
    elif n < (1 << 16):
        head.append(0x80 | 126)
        head += struct.pack("!H", n)
    else:
        head.append(0x80 | 127)
        head += struct.pack("!Q", n)
    head += key
    masked = bytes(b ^ key[i % 4] for i, b in enumerate(payload))
    return bytes(head) + masked


class FrameBuffer:
    """字节流 → 完整帧。

    单独拆出来是因为半帧是常态（一条进度事件被 TCP 切成两包很常见），
    而这正是「用 socket 手写 WS」最容易写错的地方：读到半截就解析，
    轻则丢事件，重则把后面的帧整体错位。
    """

    def __init__(self) -> None:
        self.buf = bytearray()
        self._frag_op = 0
        self._frag = bytearray()

    def feed(self, data: bytes) -> None:
        self.buf.extend(data)

    def take(self) -> list[tuple[int, bytes]]:
        """返回 (opcode, payload) 列表；不完整的部分留在缓冲里等下一包。

        控制帧（ping/close）也照样交出去：调用方要拿 ping 回 pong，漏掉就等于
        对 ComfyUI 的保活不应答，连接迟早被它单方面掐掉。
        """
        out: list[tuple[int, bytes]] = []
        while True:
            frame = self._take_one()
            if frame is None:
                break
            out.append(frame)
        return out

    def _take_one(self) -> tuple[int, bytes] | None:
        buf = self.buf
        if len(buf) < 2:
            return None
        b0, b1 = buf[0], buf[1]
        fin = bool(b0 & 0x80)
        op = b0 & 0x0F
        masked = bool(b1 & 0x80)
        length = b1 & 0x7F
        need = 2
        if length == 126:
            if len(buf) < 4:
                return None
            length = struct.unpack("!H", bytes(buf[2:4]))[0]
            need = 4
        elif length == 127:
            if len(buf) < 10:
                return None
            length = struct.unpack("!Q", bytes(buf[2:10]))[0]
            need = 10
        if masked:
            if len(buf) < need + 4:
                return None
        if len(buf) < need + (4 if masked else 0) + length:
            return None
        off = need
        key = bytes(buf[off : off + 4]) if masked else b""
        if masked:
            off += 4
        raw = bytes(buf[off : off + length])
        del buf[: off + length]
        payload = bytes(b ^ key[i % 4] for i, b in enumerate(raw)) if masked else raw

        if op == _OP_CONT or not fin:
            self._frag += payload
            if op == _OP_CONT and not fin:
                return None
            if not fin:
                # 首片（带 opcode 且 fin=0）：先攒着，等后续片
                if op != _OP_CONT:
                    self._frag_op = op
                return None
            merged_op = self._frag_op or _OP_TEXT
            merged = bytes(self._frag)
            self._frag = bytearray()
            self._frag_op = 0
            return (merged_op, merged)
        return (op, payload)


class WsConn:
    """一条到 ComfyUI /ws 的连接。只读事件，不发消息（顶多回 pong）。"""

    def __init__(self, base: str, client_id: str, timeout: float = 5.0) -> None:
        self.base = base
        self.client_id = client_id
        self.url = ws_url(base, client_id)
        self.timeout = timeout
        self.frames = FrameBuffer()
        self.sock: socket.socket | None = None
        self.closed = False
        self.detail = ""
        #: 最后一次**真的收到消息**的时刻。半开连接（对面被 kill、NAT 掉表）上
        #: ``recv`` 只会一路超时，``closed`` 永远是 False —— 光看 ``closed`` 会把
        #: 一条死连接当成好连接一直用下去（2026-11-12 那跑 54 分钟零事件就是这样）。
        self.last_msg_at = time.time()

    def connect(self) -> None:
        parsed = urlparse(self.url)
        secure = parsed.scheme == "wss"
        host = parsed.hostname or "127.0.0.1"
        port = parsed.port or (443 if secure else 80)
        path = parsed.path or "/ws"
        if parsed.query:
            path = f"{path}?{parsed.query}"
        key = base64.b64encode(os.urandom(16)).decode()
        handshake = (
            f"GET {path} HTTP/1.1\r\n"
            f"Host: {host}:{port}\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            "Sec-WebSocket-Version: 13\r\n"
            "\r\n"
        )
        raw = socket.create_connection((host, port), timeout=self.timeout)
        if secure:
            raw = ssl.create_default_context().wrap_socket(raw, server_hostname=host)
        raw.sendall(handshake.encode("ascii"))
        self.sock = raw
        self._read_handshake(key)

    def _read_handshake(self, key: str) -> None:
        assert self.sock is not None
        head = b""
        deadline = time.time() + self.timeout
        while b"\r\n\r\n" not in head:
            if time.time() > deadline:
                raise OSError("ComfyUI 没在超时内回应 WebSocket 握手")
            chunk = self.sock.recv(4096)
            if not chunk:
                raise OSError("握手期间连接被关掉")
            head += chunk
        status_line = head.split(b"\r\n", 1)[0].decode("latin-1")
        if " 101 " not in f"{status_line} ":
            raise OSError(f"握手被拒：{status_line}")
        want = base64.b64encode(hashlib.sha1(f"{key}{_WS_GUID}".encode("ascii")).digest())
        # 头名不区分大小写，头值区分：Sec-WebSocket-Accept 是 base64，
        # 把整个响应头 lower() 再去比对，大写的真实值永远对不上（实测踩到）。
        got = None
        for line in head.split(b"\r\n")[1:]:
            name, _, value = line.partition(b":")
            if name.strip().lower() == b"sec-websocket-accept":
                got = value.strip()
                break
        if got != want:
            raise OSError("握手的 Sec-WebSocket-Accept 对不上（对面可能不是 WebSocket 服务）")
        # 握手之后紧跟的字节可能已经是第一帧了，别丢
        rest = head.split(b"\r\n\r\n", 1)[1]
        if rest:
            self.frames.feed(rest)

    def poll(self, wait: float = TICK_SEC) -> list[dict[str, Any]]:
        """非阻塞式取事件：最多等 ``wait`` 秒，没有就返回空列表。

        一次 recv 只拿 64KB，而 ComfyUI 在节点开始跑时会把 crumb 事件连着推，
        所以这里读到「没有数据了」为止（上限 32 轮，防止一条刷屏的连接饿死别的）。

        超时和「对面关了」要分开：前者只是这一下没数据，后者才真的不能用了。
        把超时就当 EOF 的话，一条空闲连接第一个 tick 就会被判死。
        """
        if self.sock is None or self.closed:
            return []
        events: list[dict[str, Any]] = []
        for attempt in range(32):
            try:
                self.sock.settimeout(wait if attempt == 0 else 0.05)
                chunk: bytes | None = self.sock.recv(65536)
            except socket.timeout:
                chunk = None
            except (OSError, ssl.SSLError) as exc:
                self.closed = True
                self.detail = f"{type(exc).__name__}: {exc}"
                return events
            if chunk is None:
                break
            if not chunk:
                self.closed = True
                self.detail = "连接被对面关闭"
                return events
            self.frames.feed(chunk)
            for op, payload in self.frames.take():
                if op == _OP_PING:
                    self._send(_OP_PONG, payload)
                    continue
                if op == _OP_CLOSE:
                    self.closed = True
                    self.detail = "收到 close 帧"
                    return events
                if op not in (_OP_TEXT, _OP_BINARY):
                    continue
                try:
                    msg = json.loads(payload.decode("utf-8", "replace"))
                except (json.JSONDecodeError, UnicodeDecodeError):
                    continue
                if isinstance(msg, dict):
                    events.append(msg)
        if events:
            self.last_msg_at = time.time()
        return events

    def _send(self, opcode: int, payload: bytes) -> None:
        if self.sock is None:
            return
        try:
            self.sock.sendall(encode_frame(opcode, payload))
        except OSError:
            self.closed = True

    def close(self) -> None:
        self.closed = True
        if self.sock is not None:
            try:
                self._send(_OP_CLOSE, b"")
            except OSError:
                pass
            try:
                self.sock.close()
            except OSError:
                pass
            self.sock = None


# ------------------------------ 看守 ------------------------------

#: ``(base, method, path, body, timeout) -> (status, content_type, payload)``
HttpCall = Callable[..., tuple[int, str, bytes]]


class RunWatcher:
    """后端侧的运行任务表 + ComfyUI 连接。

    ``http`` 注入进来（默认由 app.py 用 ``comfy_call`` 传），这样单测能塞假的，
    也避免 runwatch 反过来 import app 造成循环。
    """

    def __init__(
        self,
        *,
        http: HttpCall | None = None,
        path_provider: Callable[[], Path] | None = None,
        name: str = "scriptstage-server",
    ) -> None:
        self.http = http
        self.path_provider = path_provider
        self.client_id = f"{name}-{uuid.uuid4().hex[:8]}"
        self.jobs: list[dict[str, Any]] = []
        self.lock = threading.RLock()
        self.conns: dict[str, WsConn] = {}
        self._next_connect_at: dict[str, float] = {}
        self._finish_due: dict[str, float] = {}
        #: 这一跑已经重查了几次 history（没有它就只能无限重试）
        self._finish_tries: dict[str, int] = {}
        #: /queue 连续问不到结论的次数（网关抖了不判死，但也不能永远挂着）
        self._queue_unknown: dict[str, int] = {}
        #: 已判死、等 history 后到的任务：id -> 下次查的时间
        self._rescue: dict[str, float] = {}
        self._rescue_tries: dict[str, int] = {}
        self._phase_keys: dict[str, str] = {}
        self._idle_since: dict[str, float] = {}
        #: 每台 ComfyUI 上次因"静默"重连时写给任务的告警时刻（节流用）
        self._silent_warned_at: dict[str, float] = {}
        # 每台 ComfyUI 当前正在执行哪一跑。导演事件不带 prompt_id，要靠它归属。
        self._executing: dict[str, str] = {}
        self._last_reconcile_at = 0.0
        self._last_save_at = 0.0
        self._dirty = False
        self._loaded = False
        self.last_error = ""
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    # ---------- 生命周期 ----------

    def start(self) -> None:
        if self._thread and self._thread.is_alive():
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._loop, name="run-watch", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        with self.lock:
            for conn in self.conns.values():
                conn.close()
            self.conns.clear()
        self._save()

    def path(self) -> Path | None:
        return self.path_provider() if self.path_provider else None

    def _has_active(self) -> bool:
        with self.lock:
            return any(is_active(j) for j in self.jobs)

    def _loop(self) -> None:
        while not self._stop.wait(TICK_SEC):
            try:
                self._pump()
                self._tick_finish_retries()
                self._tick_rescue()
                # 只对账「还有活着的任务」的时候：没任务还每 7 秒打一次 /queue，
                # 等于剧本台一开机就一直给 ComfyUI 塞请求。
                if self._has_active() and time.time() - self._last_reconcile_at >= RECONCILE_SEC:
                    self._last_reconcile_at = time.time()
                    self.reconcile()
                if self._dirty and time.time() - self._last_save_at >= 1.0:
                    self._save()
            except Exception as exc:  # noqa: BLE001 —— 看守线程绝不能因为一次抖动就死掉
                self.last_error = f"{type(exc).__name__}: {exc}"

    # ---------- 落盘 ----------

    def load(self) -> None:
        path = self.path()
        self._loaded = True
        if not path or not path.is_file():
            return
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return
        rows = data.get("jobs") if isinstance(data, dict) else data
        if isinstance(rows, list):
            with self.lock:
                self.jobs = [j for j in rows if isinstance(j, dict)]
            # 重启不该把「判死但片其实在」的任务一起埋了：最近失败过的重新挂上
            # 补收。老账（几小时前的）不碰 —— 那只会白问对面 40 次。
            for job in self.jobs:
                if str(job.get("status") or "") != "error" or not job.get("promptId"):
                    continue
                ts = int(job.get("endedAt") or job.get("submittedAt") or 0)
                if now_ms() - ts <= RESCUE_ON_LOAD_SEC * 1000:
                    self._arm_rescue(job)

    def _save(self) -> None:
        path = self.path()
        if not path:
            return
        self._last_save_at = time.time()
        with self.lock:
            snapshot = copy.deepcopy(self.jobs[:JOB_KEEP])
        try:
            _atomic_write_json(path, {"jobs": snapshot})
            self._dirty = False
        except OSError:
            # 存不下不影响任务本身：下一次循环再试
            self._dirty = True

    def mark_dirty(self) -> None:
        self._dirty = True

    # ---------- 查询 ----------

    def list_jobs(self, episode_id: str = "") -> list[dict[str, Any]]:
        if not self._loaded:
            self.load()
        with self.lock:
            rows = copy.deepcopy(self.jobs)
        if episode_id:
            rows = [j for j in rows if str(j.get("episodeId") or "") == episode_id]
        return rows

    def get(self, job_id: str) -> dict[str, Any] | None:
        with self.lock:
            for j in self.jobs:
                if j.get("id") == job_id:
                    return copy.deepcopy(j)
        return None

    def status(self) -> dict[str, Any]:
        with self.lock:
            active = [j for j in self.jobs if is_active(j)]
            bases = sorted({str(j.get("baseUrl") or "") for j in active})
            # 连接表同样要在锁内拍快照：_pump 每 1.5 秒都在建/摘连接，
            # 锁外读会在密集重连时撞上 RuntimeError，整个状态接口 500。
            connections = {
                base: {"closed": conn.closed, "detail": conn.detail}
                for base, conn in self.conns.items()
            }
            connected = sorted(self.conns.keys())
        return {
            "ok": True,
            "clientId": self.client_id,
            "connected": connected,
            "waitingFor": bases,
            "active": len(active),
            "total": len(self.jobs),
            "lastError": self.last_error,
            "connections": connections,
        }

    def _find(self, job_id: str) -> dict[str, Any] | None:
        with self.lock:
            for j in self.jobs:
                if j.get("id") == job_id:
                    return j
        return None

    # ---------- 下单 ----------

    def submit(self, meta: dict[str, Any]) -> dict[str, Any]:
        """把编译好的 API 交给 ComfyUI，并立刻在这里记账。

        ``client_id`` 用的是本进程的：ComfyUI 只把事件推给下单时那个 client_id，
        所以「谁下单」和「谁听进度」必须是同一个，否则后端一条事件都收不到。
        """
        if self.http is None:
            raise RunWatchError("看守没接上 ComfyUI 转发", 500)
        base = str(meta.get("baseUrl") or "").strip()
        prompt = meta.get("prompt")
        if not base:
            raise RunWatchError("提交里缺少 ComfyUI 地址", 400)
        if not isinstance(prompt, dict) or not prompt:
            raise RunWatchError("提交里缺少 API 工作流", 400)

        status, _ct, payload = self.http(
            base, "POST", "/prompt", body={"prompt": prompt, "client_id": self.client_id}, timeout=30.0
        )
        if not (200 <= status < 400):
            text = payload.decode("utf-8", "replace") if payload else ""
            try:
                err = json.loads(text)
                detail = err.get("error") if isinstance(err, dict) else None
                text = detail if isinstance(detail, str) else text
            except ValueError:
                pass
            raise RunWatchError(f"ComfyUI 拒绝了这个任务：{text or f'HTTP {status}'}", 502)
        try:
            reply = json.loads(payload.decode("utf-8", "replace")) if payload else {}
        except ValueError:
            reply = {}
        prompt_id = str(reply.get("prompt_id") or "") if isinstance(reply, dict) else ""
        if not prompt_id:
            raise RunWatchError("ComfyUI 没有返回 prompt_id", 502)

        job = self._new_job(meta, prompt_id, base)
        with self.lock:
            self.jobs.insert(0, job)
            self.jobs = self.jobs[:JOB_KEEP]
        self.mark_dirty()
        self._ensure_conn(base)
        return copy.deepcopy(job)

    def _new_job(self, meta: dict[str, Any], prompt_id: str, base: str) -> dict[str, Any]:
        ts = now_ms()
        logs: list[dict[str, Any]] = []
        for line in meta.get("logs") or []:
            if isinstance(line, str) and line:
                logs.append({"t": ts, "level": "info", "text": line})
            elif isinstance(line, dict) and line.get("text"):
                logs.append(
                    {
                        "t": int(line.get("t") or ts),
                        "level": str(line.get("level") or "info"),
                        "text": str(line.get("text")),
                    }
                )
        return {
            "id": f"job-{uuid.uuid4().hex[:12]}",
            "promptId": prompt_id,
            "episodeId": str(meta.get("episodeId") or ""),
            "episodeName": str(meta.get("episodeName") or ""),
            "templateName": str(meta.get("templateName") or ""),
            "configName": str(meta.get("configName") or ""),
            "baseUrl": base,
            "workflowName": str(meta.get("workflowName") or ""),
            "status": "queued",
            "submittedAt": ts,
            "startedAt": None,
            "endedAt": None,
            "progress": empty_progress(),
            "logs": logs,
            "outputs": [],
            "error": "",
            "applied": int(meta.get("applied") or 0),
            "skipped": [str(x) for x in (meta.get("skipped") or [])],
            "directorNodeId": str(meta.get("directorNodeId") or ""),
            "onlySegments": [int(x) for x in (meta.get("onlySegments") or [])],
            "segmentTotal": int(meta.get("segmentTotal") or 0),
            "lastEventAt": ts,
        }

    # ---------- 控制 ----------

    def interrupt(self, job_id: str) -> dict[str, Any]:
        job = self._find(job_id)
        if not job:
            raise RunWatchError("任务不存在", 404)
        if self.http is not None:
            self.http(str(job.get("baseUrl") or ""), "POST", "/interrupt", body={}, timeout=10.0)
        job["status"] = "interrupted"
        job["endedAt"] = now_ms()
        self._log(job, "warn", "已请求中断")
        self.mark_dirty()
        return copy.deepcopy(job)

    def refresh(self, job_id: str) -> dict[str, Any]:
        job = self._find(job_id)
        if not job:
            raise RunWatchError("任务不存在", 404)
        history = self._history(str(job.get("baseUrl") or ""), str(job.get("promptId") or ""))
        if history is not None:
            self._finish(job, history)
        self.mark_dirty()
        return copy.deepcopy(job)

    def forget(self, job_id: str) -> None:
        with self.lock:
            self.jobs = [j for j in self.jobs if j.get("id") != job_id]
        self._finish_due.pop(job_id, None)
        self._finish_tries.pop(job_id, None)
        self._queue_unknown.pop(job_id, None)
        self._rescue.pop(job_id, None)
        self._rescue_tries.pop(job_id, None)
        self.mark_dirty()

    def clear_finished(self) -> int:
        with self.lock:
            before = len(self.jobs)
            self.jobs = [j for j in self.jobs if is_active(j)]
            self.mark_dirty()
            return before - len(self.jobs)

    # ---------- 连接与事件 ----------

    def _ensure_conn(self, base: str) -> None:
        if self.http is None or not base:
            return
        with self.lock:
            conn = self.conns.get(base)
            if conn and not conn.closed:
                return
            connect_at = self._next_connect_at.get(base, 0.0)
        if time.time() < connect_at:
            return
        try:
            fresh = WsConn(base, self.client_id)
            fresh.connect()
        except OSError as exc:
            # ComfyUI 没起时不该刷屏：退避一会儿再试，提交本身已经报过错了
            self._next_connect_at[base] = time.time() + _CONNECT_RETRY_SEC
            self.last_error = f"连不上 ComfyUI 进度通道：{exc}"
            return
        # 换连接和读连接在不同线程：表里那条可能刚被 _pump 判死摘掉/被别的
        # 线程换成新的。旧 socket 不 close 就会一直挂着（WebSocket 的 fd 和
        # 读缓冲都在），重连几次就攒一串僵尸连接。
        with self.lock:
            old = self.conns.get(base)
            self.conns[base] = fresh
            self._next_connect_at[base] = 0.0
        if old is not None and old is not fresh:
            try:
                old.close()
            except Exception:  # noqa: BLE001 —— 关一条已经坏掉的连接，失败无所谓
                pass
        # 连上就对一次账：补上断线期间错过的完成/报错
        self._last_reconcile_at = 0.0

    def _drop_conn(self, base: str, conn: WsConn) -> None:
        """只摘「表里当前那条就是它」的记录，别把刚建好的新连接误删。"""
        with self.lock:
            if self.conns.get(base) is conn:
                del self.conns[base]

    def _note_silent(self, base: str, silent: float) -> None:
        """把「这条连接静默到该重连了」记在**任务**上，而不只写进 last_error。

        以前这类故障只有 ``/run/watch`` 的 ``lastError`` 能看到，而任务卡上只有
        提交那几行 —— 用户看到的就是"跑完了，但剧本台一条日志都没有"。
        """
        self.last_error = "进度通道 %.0f s 没有消息（半开连接）⇒ 已重连 %s" % (silent, base)
        now = time.time()
        if now - self._silent_warned_at.get(base, 0.0) < SILENT_WARN_EVERY_SEC:
            return
        self._silent_warned_at[base] = now
        with self.lock:
            act = [
                j for j in self.jobs
                if is_active(j) and str(j.get("baseUrl") or "") == base
            ]
        for job in act:
            self._log(
                job,
                "warn",
                "进度通道 %.0f s 没收到任何消息（多半是半开连接）⇒ 重连一次；"
                "ComfyUI 那边这一跑不受影响，后面的进度会接着来" % silent,
            )
            self.mark_dirty()

    def _pump(self) -> None:
        with self.lock:
            wanted = {str(j.get("baseUrl") or "") for j in self.jobs if is_active(j)}
        for base in sorted(wanted):
            self._ensure_conn(base)
            self._idle_since.pop(base, None)
        # 快照要在锁内取：别的线程（_ensure_conn / stop）也在改这张表，
        # 遍历时被改会直接 RuntimeError: dictionary changed size during iteration
        with self.lock:
            snapshot = list(self.conns.items())
        for base, conn in snapshot:
            if conn.closed:
                self._drop_conn(base, conn)
                self._next_connect_at[base] = time.time() + _CONNECT_RETRY_SEC
                self._idle_since.pop(base, None)
                continue
            # ★★★ 静默看门狗（2026-11-12）：半开连接上 ``recv`` 只会超时，
            #   ``conn.closed`` 一直是 False ⇒ 旧代码会把一条死连接当好的用到底，
            #   整跑 54 分钟一条事件都收不到（任务卡上只有提交那 7 行）。判据不能
            #   只看"关没关"，还得看"最近说过话没有"：有活任务却长时间收不到
            #   任何消息，就主动重连一次。重连只是"重新订阅"，不动 ComfyUI 那边
            #   正在跑的任务，事件会在下一次推送时恢复。
            if base in wanted:
                silent = time.time() - float(getattr(conn, "last_msg_at", 0.0) or 0.0)
                if silent >= SILENT_RECONNECT_SEC:
                    self._note_silent(base, silent)
                    conn.close()
                    self._drop_conn(base, conn)
                    self._next_connect_at[base] = 0.0
                    self._last_reconcile_at = 0.0
                    continue
            for msg in conn.poll():
                self._on_message(msg, base)
            if base in wanted or conn.closed:
                continue
            # 没有在跑的任务了：留着连接只是白占一个 socket。但要从「变成空闲」
            # 这一刻开始算 —— `_last_reconcile_at` 每 7 秒归零一次，拿它当基准
            # 这条连接就永远关不掉。
            since = self._idle_since.setdefault(base, time.time())
            if time.time() - since >= IDLE_CLOSE_SEC:
                conn.close()
                self._drop_conn(base, conn)
                self._idle_since.pop(base, None)

    def _resolve(self, data: dict[str, Any], base: str = "") -> dict[str, Any] | None:
        """一条事件属于哪个任务：prompt_id → 导演 node_id → 只剩一个活着的就归它。"""
        pid = str(data.get("prompt_id") or "")
        if pid:
            with self.lock:
                for j in self.jobs:
                    if j.get("promptId") == pid:
                        return j
        node = str(data.get("node_id") or data.get("node") or "")
        with self.lock:
            act = [j for j in self.jobs if is_active(j)]
        if node:
            same = [j for j in act if j.get("directorNodeId") == node]
            if same:
                return self._pick_executing(same, base)
            # 报了 node_id 却对不上任何在跑任务的导演节点：这是别人（别的任务、
            # 或者别人在同一个 ComfyUI 上手动跑的）的进度，硬塞给"唯一那个"会把
            # 用户的进度条画成别人的百分比。
            # 只有当没人声明过导演节点（老提交、探测失败）才退回猜测。
            if any(j.get("directorNodeId") for j in act):
                return None
        return act[0] if len(act) == 1 else None

    def _pick_executing(self, cands: list[dict[str, Any]], base: str) -> dict[str, Any]:
        """导演事件不带 prompt_id，而同一套模板编出来的每一跑节点号都是 9。

        任务表新的在前，直接取第一个会把上一跑的进度画到刚提交的新一跑上（沙箱实测
        复现过）。一条 ComfyUI 同一时刻只执行一个 prompt，所以先认「这台现在在跑
        哪一跑」；认不出（错过 execution_start，比如刚重连）再退到「已开跑的优先，
        同档取最早提交的那条」。
        """
        if len(cands) == 1:
            return cands[0]
        pid = self._executing.get(base) if base else ""
        if pid:
            for j in cands:
                if j.get("promptId") == pid:
                    return j
        started = [j for j in cands if j.get("startedAt")]
        pool = started or cands
        return min(pool, key=lambda j: int(j.get("submittedAt") or 0))

    def _on_message(self, msg: dict[str, Any], base: str = "") -> None:
        etype = str(msg.get("type") or "")
        data = msg.get("data") if isinstance(msg.get("data"), dict) else {}
        job = self._resolve(data, base)
        if job is not None:
            job["lastEventAt"] = now_ms()
        self._track_executing(etype, data, base)
        self._apply(etype, data, job)

    def _track_executing(self, etype: str, data: dict[str, Any], base: str) -> None:
        """记住这台 ComfyUI 正在执行哪一跑。带 prompt_id 的事件才有用；
        executing 的 node 为空 = 这一跑收尾，别再拿它认领进度。"""
        if not base:
            return
        pid = str(data.get("prompt_id") or "")
        if not pid:
            return
        if etype in ("execution_start", "executing") and (etype != "executing" or data.get("node")):
            self._executing[base] = pid
        elif etype in ("executed", "execution_success", "execution_error", "execution_interrupted"):
            if self._executing.get(base) == pid:
                self._executing.pop(base, None)

    def _apply(self, etype: str, data: dict[str, Any], job: dict[str, Any] | None) -> None:
        if etype == "execution_start":
            if job:
                job["status"] = "running"
                job["startedAt"] = job.get("startedAt") or now_ms()
                self._log(job, "info", "开始执行")
                self.mark_dirty()
            return
        if etype == "executing":
            if not job:
                return
            node = str(data.get("node") or "")
            if node:
                self._log(job, "info", f"执行节点 {node}")
                return
            # node 为空是 ComfyUI 的「这一跑收尾了」；executed 有时不发，靠它兜住
            self._schedule_finish(job)
            return
        if etype == DIRECTOR_PROGRESS_EVENT:
            self._apply_director(data, job)
            return
        if etype == "progress":
            if not job:
                return
            p = job["progress"]
            p["value"] = _num(data, "value", _num(data, "overall_value", p["value"]))
            p["max"] = _num(data, "max", _num(data, "overall_max", p["max"]))
            p["segment"] = _num(data, "segment", p["segment"])
            p["segmentTotal"] = _num(data, "segment_total", p["segmentTotal"])
            p["timelineSegment"] = _str(data, "timeline_segment", p["timelineSegment"])
            p["phase"] = _str(data, "phase", p["phase"])
            p["phaseLabel"] = _str(data, "phase_label", p["phaseLabel"])
            p["framesLabel"] = _str(data, "frames_label", p["framesLabel"])
            p["remainingSegments"] = _num(data, "remaining_segments", p["remainingSegments"])
            p["updatedAt"] = now_ms()
            label = p["phaseLabel"] or p["phase"]
            if label:
                seg = f" · 第 {int(p['segment'])}/{int(p['segmentTotal']) or '?'} 段" if p["segment"] else ""
                self._log(job, "info", f"{label}{seg}")
            self.mark_dirty()
            return
        if etype == "execution_error":
            if not job:
                return
            job["status"] = "error"
            job["endedAt"] = now_ms()
            job["error"] = str(data.get("exception_message") or data.get("error") or "节点执行出错")
            self._log(job, "error", job["error"])
            self.mark_dirty()
            return
        if etype in ("execution_interrupted", "interrupt"):
            if not job:
                return
            job["status"] = "interrupted"
            job["endedAt"] = now_ms()
            self._log(job, "warn", "已中断")
            self.mark_dirty()
            return
        if etype in ("executed", "execution_success"):
            if job:
                self._schedule_finish(job)
            return

    def _apply_director(self, data: dict[str, Any], job: dict[str, Any] | None) -> None:
        patch = parse_director_progress(data)
        if not job or not patch:
            return
        p = job["progress"]
        value, max_ = merge_progress(p, patch)
        p["value"], p["max"] = value, max_
        if patch["segment"]:
            p["segment"] = max(p["segment"], patch["segment"])
        p["segmentTotal"] = patch["segmentTotal"] or p["segmentTotal"]
        p["timelineSegment"] = patch["timelineSegment"] or p["timelineSegment"]
        p["phase"] = patch["phase"] or p["phase"]
        p["phaseLabel"] = patch["phaseLabel"] or p["phaseLabel"]
        p["framesLabel"] = patch["framesLabel"] or p["framesLabel"]
        if patch["remainingSegments"]:
            p["remainingSegments"] = (
                min(p["remainingSegments"], patch["remainingSegments"])
                if p["remainingSegments"]
                else patch["remainingSegments"]
            )
        p["updatedAt"] = now_ms()
        if job.get("status") == "queued":
            job["status"] = "running"
            job["startedAt"] = job.get("startedAt") or now_ms()
        # 同一阶段每帧都上报，只在阶段/段变化时记一条，免得日志刷爆
        key = f"{patch['phase']}|{patch['segment']}|{patch['timelineSegment']}"
        if self._phase_keys.get(str(job["id"])) != key:
            self._phase_keys[str(job["id"])] = key
            label = p["phaseLabel"] or p["phase"] or "进度"
            seg = f" · 第 {int(p['segment'])}/{int(p['segmentTotal']) or '?'} 段" if p["segment"] else ""
            frames = f" · {p['framesLabel']}" if p["framesLabel"] else ""
            self._log(job, "info", f"{label}{seg}{frames}")
        self.mark_dirty()

    def _log(self, job: dict[str, Any], level: str, text: str) -> None:
        logs = job.setdefault("logs", [])
        logs.append({"t": now_ms(), "level": level, "text": text})
        if len(logs) > LOG_KEEP:
            del logs[: len(logs) - LOG_KEEP]

    # ---------- 收尾与对账 ----------

    def _schedule_finish(self, job: dict[str, Any]) -> None:
        self._finish_due[str(job["id"])] = time.time()
        self._finish_tries.pop(str(job["id"]), None)

    def _tick_finish_retries(self) -> None:
        due = [jid for jid, at in self._finish_due.items() if at <= time.time()]
        for jid in due:
            self._finish_due.pop(jid, None)
            job = self._find(jid)
            if not job or str(job.get("status") or "") not in ACTIVE_STATUS:
                # done 是正常收尾；error / cancel 是任务已经结束了 ——
                # 以前这里只挡 done，于是一个失败任务会每 1.5 秒去对面查一次
                # history，直到进程退出。几十条失败任务就是一条永不停止的
                # 轮询，白占 ComfyUI 的 HTTP 线程。
                self._finish_tries.pop(jid, None)
                self._queue_unknown.pop(jid, None)
                continue
            base = str(job.get("baseUrl") or "")
            pid = str(job.get("promptId") or "")
            history = self._history(base, pid)
            if history is not None:
                self._finish_tries.pop(jid, None)
                self._queue_unknown.pop(jid, None)
                self._finish(job, history)
                self.mark_dirty()
                continue

            # history 是空的 —— 但这不代表没跑成。ComfyUI 只在**整条 prompt
            # 收尾之后**才写 history，跑到一半它当然是空的。所以先问一句
            # 「这一跑还在不在对面队列里」：
            #
            #   还在 running / pending → 好好地跑着，接着等，别计时；
            #   不在队列里 → 才可能是真的没了，这时才允许数次数判死。
            #
            # 老实现不认队列、只数次数（1.5s × 40 ≈ 1 分钟），于是任何跑过
            # 一分钟的批次都会被判「history 一直为空」。真机就是这么丢的：
            # 9 段批量跑了 13 分 39 秒，第 60 秒被判 error，成片却明明在盘上。
            state = self._queue_state(base, pid)
            if state in ("running", "pending"):
                self._finish_tries.pop(jid, None)
                self._queue_unknown.pop(jid, None)
                self._finish_due[jid] = time.time() + FINISH_QUEUED_SEC
                continue
            if state == "unknown":
                # 队列接口自己抖了（超时 / 502 / 对面正在重启）：拿不到结论
                # 就不判死。但连续拿不到也不能永远挂着，超过次数仍按 gone 处理。
                n = int(self._queue_unknown.get(jid, 0)) + 1
                self._queue_unknown[jid] = n
                if n <= FINISH_RETRY_MAX:
                    self._finish_due[jid] = time.time() + FINISH_RETRY_SEC
                    continue
            else:
                self._queue_unknown.pop(jid, None)

            tries = int(self._finish_tries.get(jid, 0)) + 1
            if tries > FINISH_RETRY_MAX:
                # 队列里没有、history 也没有：这才是真的收不到了。
                # 继续留成 running 会让界面永远转圈，界面也永远不敢重提；
                # 明确写成 error，用户能看见原因，也能重新跑一次。
                self._finish_tries.pop(jid, None)
                self._queue_unknown.pop(jid, None)
                job["status"] = "error"
                job["error"] = (
                    "ComfyUI 的队列里已经没有这一跑了，history 里也查不到结果"
                    "（对面重启 / 被清队 / 根本没收到）。它不会再自己跑完；"
                    "若片其实已经在盘上，点「重取产物」就能收回。"
                )
                job["endedAt"] = now_ms()
                self._log(job, "error", "队列与 history 都查不到，已停止重试")
                # 判死之后仍然留一条慢速自愈：history 晚到也能把产物收回。
                self._arm_rescue(job)
                self.mark_dirty()
                continue
            self._finish_tries[jid] = tries
            self._finish_due[jid] = time.time() + FINISH_RETRY_SEC

    def _queue_state(self, base: str, prompt_id: str) -> str:
        """这一跑在对面队列里的状态：running / pending / gone / unknown。

        只回答「在哪」，不做「该不该判死」的决定 —— 那是调用方的事。
        """
        if self.http is None or not base or not prompt_id:
            return "unknown"
        try:
            status, _ct, payload = self.http(base, "GET", "/queue", timeout=10.0)
        except Exception:  # noqa: BLE001 —— 转发抖动，问不到就当不知道
            return "unknown"
        if not (200 <= status < 400):
            return "unknown"
        try:
            data = json.loads(payload.decode("utf-8", "replace")) if payload else {}
        except ValueError:
            return "unknown"
        if not isinstance(data, dict):
            return "unknown"
        for name, label in (("queue_running", "running"), ("queue_pending", "pending")):
            items = data.get(name)
            if not isinstance(items, list):
                continue
            for item in items:
                # ComfyUI 队列项：[序号, prompt_id, prompt, extra, outputs]
                if isinstance(item, list) and len(item) > 1 and item[1] == prompt_id:
                    return label
        return "gone"

    def _arm_rescue(self, job: dict[str, Any]) -> None:
        """给已经判死的任务挂一条慢速补收。

        判死是按「当时查不到」下的结论，不是「这片不存在」。多卡流水线、
        对面收尾卡一下，history 都可能晚到几十秒 —— 真机就是这么丢的：
        界面显示 error / 0 产物，视频其实躺在 output/video 里。
        """
        jid = str(job.get("id") or "")
        if not jid or jid in self._rescue or not job.get("promptId"):
            return
        self._rescue[jid] = time.time() + RESCUE_EVERY_SEC
        self._rescue_tries[jid] = 0

    def _tick_rescue(self) -> None:
        due = [jid for jid, at in self._rescue.items() if at <= time.time()]
        for jid in due:
            self._rescue.pop(jid, None)
            job = self._find(jid)
            if not job or str(job.get("status") or "") != "error":
                self._rescue_tries.pop(jid, None)
                continue
            history = self._history(
                str(job.get("baseUrl") or ""), str(job.get("promptId") or "")
            )
            if history is not None:
                self._rescue_tries.pop(jid, None)
                self._log(job, "warn", "history 后到了，补收这一跑的产物")
                self._finish(job, history)
                self.mark_dirty()
                continue
            n = int(self._rescue_tries.get(jid, 0)) + 1
            if n > RESCUE_MAX:
                self._rescue_tries.pop(jid, None)
                continue
            self._rescue_tries[jid] = n
            self._rescue[jid] = time.time() + RESCUE_EVERY_SEC

    def _history(self, base: str, prompt_id: str) -> dict[str, Any] | None:
        """这次提交的 history 条目；还没落盘返回 None，查不到也返回 None。"""
        if self.http is None or not base or not prompt_id:
            return None
        try:
            status, _ct, payload = self.http(
                base, "GET", f"/history/{prompt_id}", timeout=15.0
            )
        except Exception:  # noqa: BLE001 —— 转发抖动，下一轮再试
            return None
        if not (200 <= status < 400):
            return None
        try:
            data = json.loads(payload.decode("utf-8", "replace")) if payload else {}
        except ValueError:
            return None
        if not isinstance(data, dict):
            return None
        return data if data.get(prompt_id) else None

    def _finish(self, job: dict[str, Any], history: dict[str, Any]) -> None:
        pid = str(job.get("promptId") or "")
        found = collect_outputs(history, pid, str(job.get("baseUrl") or ""))
        if not found and job.get("outputs"):
            # ComfyUI 的 history 已经没有了（重启、被清理、或这次根本没落产物），
            # 但任务表里那几份是当时真收回来的。「重取产物」按下去把成品清空，
            # 比取不到更糟 —— 用户会以为跑废了，其实片还在盘上。
            self._log(job, "warn", f"history 里没查到新的，保留之前收回的 {len(job['outputs'])} 个产物")
        else:
            job["outputs"] = found
            self._log(job, "info", f"完成，回收 {len(found)} 个产物")
        job["status"] = "done"
        # 收尾了就把条子拉满：批量节点只在段边界报进度，最后一截采样没有事件，
        # 不补这一下，跑完的卡片会永远停在 89%（真机就是这样，看着像没跑完）。
        prog = job.get("progress")
        if isinstance(prog, dict) and prog.get("max"):
            prog["value"] = prog["max"]
        # 补收上来的任务可能还挂着当初那句「查不到结果」，不清掉的话界面
        # 一边显示已完成、一边显示红字错误。
        job["error"] = ""
        # ★ 收尾时用 ComfyUI 自己的时间戳校正一遍（见 history_times 的理由）：
        #   推送断了的话 startedAt 是空的、endedAt 是"我发现它跑完"的时刻（比
        #   真实完成晚几十秒）。两个时间都校正过，任务卡上的「用时」才是真的。
        h_start, h_end = history_times(history, pid)
        if h_start:
            job["startedAt"] = h_start
        if h_end:
            job["endedAt"] = h_end
        else:
            job["endedAt"] = job.get("endedAt") or now_ms()
        if h_start and int(job["endedAt"]) > h_start:
            self._log(
                job,
                "info",
                "用时 %s（%s → %s，ComfyUI 记的执行时间）"
                % (
                    fmt_duration(int(job["endedAt"]) - h_start),
                    time.strftime("%H:%M:%S", time.localtime(h_start / 1000)),
                    time.strftime("%H:%M:%S", time.localtime(int(job["endedAt"]) / 1000)),
                ),
            )

    def reconcile(self) -> None:
        """拿 ComfyUI 的 queue / history 校正本地状态。

        推送会断（ComfyUI 重启、看守线程跟着掉线），断了就永远停在最后一眼。
        对账是「拉」，只要对面还活着就能把状态拉回来 —— 也包括浏览器早就关了的情况。
        """
        if self.http is None:
            return
        with self.lock:
            act = [j for j in self.jobs if is_active(j)]
        if not act:
            return
        # 按地址分别查队列：配置里可以指向多台 ComfyUI，拿第一台的队列去判
        # 第二台的任务早就没了，会把还在排队的任务误判成失联。
        queue_ids: dict[str, list[str]] = {}
        queue_ok: dict[str, bool] = {}
        for base in sorted({str(j.get("baseUrl") or "") for j in act}):
            try:
                status, _ct, payload = self.http(base, "GET", "/queue", timeout=10.0)
                queue_ok[base] = 200 <= status < 400
                if queue_ok[base]:
                    queue_ids[base] = extract_queue_ids(
                        json.loads(payload.decode("utf-8", "replace"))
                    )
            except Exception:  # noqa: BLE001
                queue_ok[base] = False

        for job in act:
            base = str(job.get("baseUrl") or "")
            history = self._history(base, str(job.get("promptId") or ""))
            if history is not None:
                self._finish(job, history)
                self.mark_dirty()
                continue
            if not queue_ok.get(base):
                continue
            if job.get("promptId") in queue_ids.get(base, []):
                continue
            since = max(int(job.get("lastEventAt") or 0), int(job.get("submittedAt") or 0))
            if now_ms() - since < LOST_AFTER_MS:
                continue
            job["status"] = "error"
            job["endedAt"] = now_ms()
            job["error"] = (
                "ComfyUI 上已经查不到这个任务了（进程重启、被清队列或执行中崩溃）。"
                "它不会再自己跑完，需重新提交。"
            )
            self._log(job, "error", job["error"])
            self._arm_rescue(job)
            self.mark_dirty()


# ------------------------------ 单例接线 ------------------------------

_WATCHER: RunWatcher | None = None


def init(http: HttpCall, path_provider: Callable[[], Path]) -> RunWatcher:
    """由 app.py 在启动时调用：注入转发能力、落盘位置，并把看守拉起来。"""
    global _WATCHER
    watcher = RunWatcher(http=http, path_provider=path_provider)
    watcher.load()
    watcher.start()
    _WATCHER = watcher
    return watcher


def instance() -> RunWatcher | None:
    return _WATCHER
