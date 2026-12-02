"""运行任务看守：下单、轮询 h3svc、记账、回收产物，全在后端这一条线程里。

剧本台不再连 ComfyUI。提交时把打包时间线 + 运行配置交给 :mod:`h3svc`
翻译成原生 ``kind='series'`` 请求体，``POST /v1/generations`` 受理；之后
本模块按固定节奏 ``GET /v1/generations/{id}`` 取任务快照，把对面的
``percent / stage / segment / step`` 原样搬进任务卡，并在收尾时用
``result.files`` 回收产物。

浏览器仍然只下单和读状态（``GET /api/run/jobs``），页面关掉、刷新、换标签
都不影响任务 —— 和以前一样，只是「对面」从 ComfyUI 换成了 h3svc。

只准用标准库 —— 和后端其它部分一样，少一个依赖就少一个装不上的理由。
"""

from __future__ import annotations

import copy
import json
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

import h3svc

# Windows 上 os.replace 会偶发 WinError 5（目标被别的句柄开着），
# store 里那个写函数已经带全局锁 + 重试 + 兜底直写，不在这儿重造一遍。
from store import _atomic_write_json

# ------------------------------ 常量 ------------------------------

JOB_KEEP = 30
LOG_KEEP = 300
#: 每条活任务最短查询间隔。h3svc 的进度是按阶段分摊过的，1 秒足够细。
POLL_SEC = 1.0
#: 看守线程的节拍。比 POLL_SEC 小，保证到期的那次查询不会太晚。
TICK_SEC = 0.4
_POLL_TIMEOUT = 15.0
#: 有活任务却连续这么多次连不上/查不到（非 404），才判失联。
#: 404 是「对面真的没有这个任务」，一次就判死，不等。
POLL_MISS_MAX = 40

ACTIVE_STATUS = ("submitting", "queued", "running")

#: h3svc 任务状态 → 剧本台任务状态。
H3_STATUS = {
    "queued": "queued",
    "pending": "queued",
    "running": "running",
    "succeeded": "done",
    "success": "done",
    "done": "done",
    "completed": "done",
    "failed": "error",
    "failure": "error",
    "error": "error",
    "cancelled": "interrupted",
    "canceled": "interrupted",
    "interrupted": "interrupted",
    # 正在取消：还没落地，先按「运行中」显示，等对面给 cancelled
    "cancelling": "running",
}

#: 阶段英文键 → 中文名。对面报的是稳定的键，不认识就原样显示。
PHASE_LABELS = {
    "starting": "启动",
    "queued": "排队",
    "mapping": "素材映射",
    "load": "加载模型",
    "loading": "加载模型",
    "load_models": "加载模型",
    "encode": "导出编码",
    "audio": "音频编码",
    "encode_audio": "音频编码",
    "encode_materials": "素材编码",
    "encode_text": "文本编码",
    "first": "一采采样",
    "first_pass": "一采采样",
    "pass1": "一采采样",
    "base": "复用一采",
    "sample": "采样",
    "sampling": "采样",
    "second": "二采采样",
    "second_pass": "二采采样",
    "sample_second": "二采采样",
    "pass2": "二采采样",
    "decode": "解码",
    "decode_video": "解码画面",
    "decode_audio": "解码音频",
    "vae_decode": "解码",
    "upscale": "放大",
    "join": "合流",
    "concat": "合流",
    "export": "导出",
    "saving": "导出",
    "done": "完成",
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


def second_stage_of_body(body: dict[str, Any]) -> str:
    """从翻译好的请求体反推这一跑是哪种二采档。

    产品台账要回答「这段有没有二采片」—— 请求体里有没有 ``upscale`` 决定了
    服务会不会写二采产物，比配置面板上的开关更可信。
    """
    if str(body.get("second_stage") or "") == h3svc.SECOND_STAGE_DIRECT:
        return h3svc.SECOND_STAGE_DIRECT
    return h3svc.SECOND_STAGE_PAIR if body.get("upscale") else h3svc.SECOND_STAGE_OFF


def kind_of_file(filename: str) -> str:
    return h3svc.output_kind(filename)


def fmt_duration(ms: int) -> str:
    """``54000`` → ``15:00``；超过一小时给 ``1:02:03``。"""
    if ms <= 0:
        return "—"
    sec = int(round(ms / 1000.0))
    h, rem = divmod(sec, 3600)
    m, s = divmod(rem, 60)
    return f"{h}:{m:02d}:{s:02d}" if h else f"{m}:{s:02d}"


def _num(data: dict[str, Any], key: str, default: float = 0) -> float:
    """字段缺 / 不是数 / 等于 0 都算「没报」，保留原值。"""
    try:
        v = float(data.get(key))  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return default
    return v if v != 0 else default


def _first_num(data: dict[str, Any], keys: tuple[str, ...], default: float = 0) -> float:
    for key in keys:
        v = _num(data, key, 0)
        if v:
            return v
    return default


def _str(data: dict[str, Any], key: str, default: str = "") -> str:
    v = data.get(key)
    return v if isinstance(v, str) and v else default


def _int_list(data: dict[str, Any], *keys: str) -> list[int] | None:
    """取一组段号；键在但为空也算「报了」（空集 = 眼下没有段在采样）。"""
    for key in keys:
        if key not in data:
            continue
        raw = data.get(key)
        if not isinstance(raw, (list, tuple)):
            continue
        out: list[int] = []
        for item in raw:
            try:
                out.append(int(item))
            except (TypeError, ValueError):
                continue
        return sorted(set(out))
    return None


def _iso_ms(value: Any) -> int:
    """h3svc 的 ISO-8601 时间 → 毫秒；解析不了返回 0。"""
    if not isinstance(value, str) or not value.strip():
        return 0
    text = value.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return 0
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return int(dt.timestamp() * 1000)


def empty_progress() -> dict[str, Any]:
    return {
        "value": 0,
        "max": 0,
        # 阶段与分摊进度
        "stage": "",
        "stagePercent": 0,
        "phase": "",
        "phaseLabel": "",
        # 个数：第几段 / 共几段 / 已完成 / 剩余 / 采样第几步
        "segment": 0,
        "segmentTotal": 0,
        "segmentsDone": 0,
        "remainingSegments": 0,
        # 眼下真正占着卡在采样的段号。多卡波前时是三个段同时在跑，
        # 「第几段」这个单值说不清，界面要按这个集合显示并行。
        "activeSegments": [],
        "step": 0,
        "stepTotal": 0,
        "timelineSegment": "",
        "framesLabel": "",
        "message": "",
        "updatedAt": 0,
    }


# ------------------------------ 看守 ------------------------------

#: ``(base, method, path, body=?, raw=?, content_type=?, timeout=?) -> (status, ct, bytes)``
HttpCall = Callable[..., tuple[int, str, bytes]]


class RunWatcher:
    """后端侧的运行任务表 + h3svc 轮询器。

    ``http`` 注入进来（app.py 用 ``comfy_call`` 传），这样单测能塞假的，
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
        #: 每条活任务下一次查询的时刻（monotonic 秒）
        self._due: dict[str, float] = {}
        #: 连续查询失败次数（非 404）；成功一次就清零
        self._misses: dict[str, int] = {}
        #: 最近一次拿到的对面快照，取消/导出要用
        self._remote: dict[str, dict[str, Any]] = {}
        #: 每条任务提交时**翻译好的原始请求体**（沿用配方重跑用）。
        #: 不能拿 h3svc 的 `params` 顶替：那是校验后的成品（多了 reference_drops
        #: 这类只给渲染看的键），原样再交回去会 `unsupported field(s)`。
        self._recipes: dict[str, dict[str, Any]] = {}
        #: 阶段日志去重键（阶段/段/步一变才记一条）
        self._phase_keys: dict[str, str] = {}
        #: 每台 h3svc 最近一次查询成功没有，给 /status 用
        self._reachable: dict[str, bool] = {}
        self._detail: dict[str, str] = {}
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
        self._save()

    def path(self) -> Path | None:
        return self.path_provider() if self.path_provider else None

    def _loop(self) -> None:
        while not self._stop.wait(TICK_SEC):
            try:
                self._tick()
                if self._dirty and time.time() - self._last_save_at >= 1.0:
                    self._save()
            except Exception as exc:  # noqa: BLE001 —— 看守线程不能因为一次抖动就死掉
                self.last_error = f"{type(exc).__name__}: {exc}"

    def _tick(self) -> None:
        now = time.monotonic()
        with self.lock:
            # 只把 id 带出锁外；轮询必须落在**表里那一条**上。
            # 以前这里带的是 copy.copy(job)，顶层字段（status/outputs/endedAt）
            # 写进副本就丢了，只有浅层的 progress 字典碰巧被看到 ——
            # 表现就是进度条在动、状态永远停在 queued，跑完也收不到产物。
            act = [str(j.get("id") or "") for j in self.jobs if is_active(j)]
        for jid in act:
            if now < self._due.get(jid, 0.0):
                continue
            self._due[jid] = now + POLL_SEC
            job = self._find(jid)
            if job is not None:
                self._poll_job(job)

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
            kept = {str(j.get("id") or "") for j in self.jobs}
            recipes = data.get("recipes") if isinstance(data, dict) else None
            if isinstance(recipes, dict):
                self._recipes = {
                    str(k): v for k, v in recipes.items()
                    if str(k) in kept and isinstance(v, dict)
                }
            # h3svc 的任务是持久的：重启后接着按 id 轮询，跑着的会自动续上
            for job in self.jobs:
                if not job.get("secondStage"):
                    rec = self._recipes.get(str(job.get("id") or ""))
                    if isinstance(rec, dict):
                        job["secondStage"] = second_stage_of_body(rec)
                if is_active(job) and job.get("promptId"):
                    self._due[str(job.get("id") or "")] = 0.0

    def _save(self) -> None:
        path = self.path()
        if not path:
            return
        self._last_save_at = time.time()
        with self.lock:
            snapshot = copy.deepcopy(self.jobs[:JOB_KEEP])
            kept = {str(j.get("id") or "") for j in snapshot}
            recipes = {
                k: copy.deepcopy(v) for k, v in self._recipes.items() if k in kept
            }
            self._recipes = recipes
        try:
            _atomic_write_json(path, {"jobs": snapshot, "recipes": recipes})
            self._dirty = False
        except OSError:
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

    def remote(self, job_id: str) -> dict[str, Any] | None:
        """最近一次拿到的 h3svc 任务快照（导出/二采状态要用）。"""
        with self.lock:
            snap = self._remote.get(job_id)
            return copy.deepcopy(snap) if snap else None

    def recipe(self, job_id: str) -> dict[str, Any] | None:
        """这次提交翻译好的 series 请求体（「沿用配方」重跑用）。"""
        with self.lock:
            body = self._recipes.get(job_id)
            return copy.deepcopy(body) if body else None

    def status(self) -> dict[str, Any]:
        with self.lock:
            active = [j for j in self.jobs if is_active(j)]
            bases = sorted({str(j.get("baseUrl") or "") for j in active})
            connections = {
                base: {"closed": not self._reachable.get(base, True),
                       "detail": self._detail.get(base, "")}
                for base in bases
            }
            connected = [b for b in bases if self._reachable.get(b, True)]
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
        """翻译并提交一次 series 任务，立刻在这里记账。"""
        if self.http is None:
            raise RunWatchError("看守没接上 h3svc 转发", 500)
        base = str(meta.get("baseUrl") or "").strip()
        if not base:
            raise RunWatchError("提交里缺少 h3svc 地址", 400)

        notes: list[str] = []
        body = meta.get("body")
        if not isinstance(body, dict) or not body:
            try:
                body, notes = h3svc.build_series(meta)
            except h3svc.H3Error as exc:
                raise RunWatchError(exc.message, exc.status) from None
        elif isinstance(meta.get("patch"), dict) and meta["patch"]:
            # 沿用配方：在历史请求体上改几个旋钮，其余（模型/参考图/时间线）照旧
            try:
                body, notes = h3svc.patch_series(body, meta["patch"])
            except h3svc.H3Error as exc:
                raise RunWatchError(exc.message, exc.status) from None
        try:
            remote = h3svc.submit_generation(self.http, base, body)
        except h3svc.H3Error as exc:
            raise RunWatchError(exc.message, exc.status) from None
        except Exception as exc:  # noqa: BLE001 —— 转发层抛的是 app 的 ApiError，不是 H3Error
            raise RunWatchError(f"提交 h3svc 失败：{exc}", 502) from None

        job = self._new_job(meta, str(remote["id"]), base)
        # 时间线指纹：产物归哪一集、哪一版时间线，靠它而不是「段数相同」来认。
        # 重跑走的是历史请求体，meta 里没有 timeline，由调用方带上原任务的 hash。
        if not job["timelineHash"]:
            job["timelineHash"] = h3svc.timeline_hash(meta.get("timeline"))
        if not job["timelineHash"]:
            job["timelineHash"] = str(meta.get("timelineHash") or "")
        if not job["secondStage"]:
            job["secondStage"] = second_stage_of_body(body)
        if not job["segmentTotal"]:
            segments = body.get("segments")
            job["segmentTotal"] = len(segments) if isinstance(segments, list) else 0
        picks = body.get("indices")
        if not job["onlySegments"] and isinstance(picks, list):
            job["onlySegments"] = [int(x) for x in picks if isinstance(x, int)]
        if notes:
            job["skipped"] = list(job["skipped"]) + notes
            for note in notes:
                self._log(job, "warn", note)
        if meta.get("logs"):
            pass  # _new_job 已经把提交日志带上
        with self.lock:
            self.jobs.insert(0, job)
            self.jobs = self.jobs[:JOB_KEEP]
            self._remote[job["id"]] = remote
            self._recipes[job["id"]] = body
            self._due[job["id"]] = 0.0
        self._apply_remote(job, remote)
        self.mark_dirty()
        return copy.deepcopy(job)

    def _new_job(self, meta: dict[str, Any], remote_id: str, base: str) -> dict[str, Any]:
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
            # promptId 保留旧键名：产物/媒体库等模块按它索引，换成 h3 任务 id
            "promptId": remote_id,
            "h3JobId": remote_id,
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
            # 产物台账按这两项认「哪一集、哪版时间线、哪种二采档」；空值见 load()
            "timelineHash": str(meta.get("timelineHash") or ""),
            "secondStage": str(meta.get("secondStage") or ""),
            "lastEventAt": ts,
        }

    # ---------- 控制 ----------

    def interrupt(self, job_id: str) -> dict[str, Any]:
        job = self._find(job_id)
        if not job:
            raise RunWatchError("任务不存在", 404)
        if not is_active(job):
            return copy.deepcopy(job)
        base = str(job.get("baseUrl") or "")
        remote_id = str(job.get("promptId") or "")
        try:
            remote = h3svc.cancel_generation(self.http, base, remote_id)
        except h3svc.H3Error as exc:
            raise RunWatchError(f"取消失败：{exc.message}", 502) from None
        except Exception as exc:  # noqa: BLE001
            raise RunWatchError(f"取消失败：{exc}", 502) from None
        self._log(job, "warn", "已请求取消")
        if isinstance(remote, dict) and remote.get("id"):
            with self.lock:
                self._remote[job["id"]] = remote
            self._apply_remote(job, remote)
        else:
            job["status"] = "interrupted"
            job["endedAt"] = now_ms()
        self.mark_dirty()
        return copy.deepcopy(job)

    def refresh(self, job_id: str) -> dict[str, Any]:
        job = self._find(job_id)
        if not job:
            raise RunWatchError("任务不存在", 404)
        self._poll_job(job)
        self.mark_dirty()
        return copy.deepcopy(job)

    def forget(self, job_id: str) -> None:
        with self.lock:
            self.jobs = [j for j in self.jobs if j.get("id") != job_id]
        self._due.pop(job_id, None)
        self._misses.pop(job_id, None)
        self._remote.pop(job_id, None)
        self._recipes.pop(job_id, None)
        self._phase_keys.pop(job_id, None)
        self.mark_dirty()

    def clear_finished(self) -> int:
        with self.lock:
            before = len(self.jobs)
            self.jobs = [j for j in self.jobs if is_active(j)]
            kept = {str(j.get("id") or "") for j in self.jobs}
            self._recipes = {k: v for k, v in self._recipes.items() if k in kept}
            self.mark_dirty()
            return before - len(self.jobs)

    # ---------- 轮询与状态映射 ----------

    def _poll_job(self, job: dict[str, Any]) -> None:
        if self.http is None:
            return
        base = str(job.get("baseUrl") or "")
        remote_id = str(job.get("promptId") or "")
        if not base or not remote_id:
            return
        try:
            remote = h3svc.get_generation(self.http, base, remote_id)
        except h3svc.H3Error as exc:
            if exc.status == 404:
                # h3svc 明确说没有这个任务：不会再有结果了
                self._fail_lost(job)
            else:
                self._miss(job, exc.message, base)
            return
        except Exception as exc:  # noqa: BLE001 —— 网络/转发层任何抖动都只算一次 miss
            self._miss(job, f"{type(exc).__name__}: {exc}", base)
            return
        self._misses.pop(job["id"], None)
        self._reachable[base] = True
        self._detail[base] = "轮询中"
        with self.lock:
            self._remote[job["id"]] = remote
        self._apply_remote(job, remote)

    def _miss(self, job: dict[str, Any], reason: str, base: str) -> None:
        self._reachable[base] = False
        self._detail[base] = reason
        self.last_error = f"查询 h3svc 失败：{reason}"
        jid = str(job.get("id") or "")
        n = int(self._misses.get(jid, 0)) + 1
        self._misses[jid] = n
        if n < POLL_MISS_MAX:
            return
        self._misses.pop(jid, None)
        if not is_active(job):
            return
        job["status"] = "error"
        job["endedAt"] = now_ms()
        job["error"] = (
            f"连续 {POLL_MISS_MAX} 次查不到 h3svc 的任务状态（{reason}）。"
            "服务可能已停止或任务被清理；重启服务后可点「重取产物」再查一次。"
        )
        self._log(job, "error", job["error"])
        self.mark_dirty()

    def _fail_lost(self, job: dict[str, Any]) -> None:
        job["status"] = "error"
        job["endedAt"] = job.get("endedAt") or now_ms()
        job["error"] = "h3svc 上查不到这个任务（服务重启或任务记录被清理），它不会自己跑完了。"
        self._log(job, "error", job["error"])
        self.mark_dirty()

    def _apply_remote(self, job: dict[str, Any], remote: dict[str, Any]) -> None:
        mapped = H3_STATUS.get(str(remote.get("status") or "").lower())
        if not mapped:
            mapped = str(job.get("status") or "queued")
        started = _iso_ms(remote.get("started_at")) or _iso_ms(remote.get("queued_at"))
        if started and not job.get("startedAt"):
            job["startedAt"] = started
        finished = _iso_ms(remote.get("finished_at"))
        progress = remote.get("progress")

        if mapped in ("queued", "running"):
            if job.get("status") != "running" and mapped == "running":
                job["startedAt"] = job.get("startedAt") or started or now_ms()
                self._log(job, "info", "h3svc 开始执行")
            job["status"] = mapped
            job["lastEventAt"] = now_ms()
            if isinstance(progress, dict):
                self._apply_progress(job, progress)
            self.mark_dirty()
            return

        if mapped == "done":
            if isinstance(progress, dict):
                self._apply_progress(job, progress)
            self._finish(job, remote, finished)
            return

        if mapped == "error":
            if isinstance(progress, dict):
                self._apply_progress(job, progress)
            job["status"] = "error"
            job["endedAt"] = finished or now_ms()
            job["error"] = self._error_text(remote)
            self._log(job, "error", job["error"])
            self.mark_dirty()
            return

        # cancelled / interrupted
        job["status"] = "interrupted"
        job["endedAt"] = finished or now_ms()
        self._log(job, "warn", "已取消")
        self.mark_dirty()

    def _error_text(self, remote: dict[str, Any]) -> str:
        err = remote.get("error")
        detail = remote.get("error_detail")
        if isinstance(err, str) and err:
            if isinstance(detail, dict):
                msg = detail.get("message") or detail.get("error")
                if isinstance(msg, str) and msg:
                    return f"{err}：{msg}"
            return err
        if isinstance(detail, str) and detail:
            return detail
        if isinstance(detail, dict):
            msg = detail.get("message") or detail.get("error")
            if isinstance(msg, str) and msg:
                return msg
        return "h3svc 任务失败（对面没有给出原因）"

    def _apply_progress(self, job: dict[str, Any], snap: dict[str, Any]) -> None:
        """把 h3svc 的进度载荷搬进任务卡，百分比只许前进。"""
        p = job.setdefault("progress", empty_progress())
        pct = _num(snap, "percent", float(p.get("value") or 0))
        pct = max(0.0, min(100.0, pct))
        p["value"] = max(float(p.get("value") or 0), pct)
        p["max"] = 100

        # 系列任务把 stage 写成「seg 2/4 sample」（给人看的），干净的阶段键
        # 在 phase 里；单段任务只有 stage。取名优先 phase，stage 原文留给日志。
        raw_stage = _str(snap, "stage")
        phase = _str(snap, "phase") or raw_stage
        if raw_stage:
            p["stage"] = raw_stage
        if phase:
            p["phase"] = phase
            p["phaseLabel"] = PHASE_LABELS.get(phase, PHASE_LABELS.get(raw_stage, phase))

        p["stagePercent"] = _first_num(snap, ("stage_percent", "stagePercent"), p["stagePercent"])
        # 「第几段」是**这条上报**说的段，不是「现在是第几段」。多卡波前时三段
        # 同时采样，六条上报各带自己的段号；以前取 max 想让数字只前进，结果
        # 采样前的编码阶段第 6 段先报了一次，就把它钉死在 6/6 上再也回不来。
        # 现在照抄当前上报，并行宽度交给 activeSegments 表达。
        active = _int_list(snap, "active_segments", "activeSegments")
        seg = _first_num(snap, ("segment",), 0)
        if active is not None:
            p["activeSegments"] = active
            # 只有一段在跑时它就是「第几段」；几段并行或没有段在跑时留空，
            # 免得随手挑一个段号去冒充「当前段」
            p["segment"] = float(active[0]) if len(active) == 1 else 0
        elif seg:
            p["segment"] = seg
        p["segmentTotal"] = _first_num(
            snap, ("segment_total", "segmentTotal"), float(p.get("segmentTotal") or 0))
        p["segmentsDone"] = max(
            float(p.get("segmentsDone") or 0),
            _first_num(snap, ("segments_done", "segmentsDone"), 0),
        )
        remaining = _first_num(snap, ("remaining_segments", "remainingSegments"), 0)
        if remaining:
            cur = float(p.get("remainingSegments") or 0)
            p["remainingSegments"] = min(cur, remaining) if cur else remaining
        p["step"] = _first_num(snap, ("step",), float(p.get("step") or 0))
        p["stepTotal"] = _first_num(snap, ("step_total", "stepTotal"), float(p.get("stepTotal") or 0))
        p["timelineSegment"] = _str(snap, "timeline_segment", p.get("timelineSegment") or "")
        p["framesLabel"] = _str(snap, "frames_label", p.get("framesLabel") or "")
        p["message"] = _str(snap, "message", p.get("message") or "")
        p["updatedAt"] = now_ms()

        if job.get("status") == "queued" and p["value"] > 0:
            job["status"] = "running"
            job["startedAt"] = job.get("startedAt") or now_ms()
        job["lastEventAt"] = now_ms()

        key = "|".join(
            str(int(float(p.get(k) or 0))) for k in ("segment", "step", "segmentsDone")
        ) + "|" + str(p.get("stage") or "")
        if p.get("stage") and self._phase_keys.get(str(job["id"])) != key:
            self._phase_keys[str(job["id"])] = key
            self._log(job, "info", self._progress_line(p))

    @staticmethod
    def _progress_line(p: dict[str, Any]) -> str:
        label = p.get("phaseLabel") or p.get("stage") or "进度"
        parts: list[str] = []
        seg = int(float(p.get("segment") or 0))
        total = int(float(p.get("segmentTotal") or 0))
        active = [int(v) for v in (p.get("activeSegments") or []) if int(v) > 0]
        if len(active) > 1:
            # 多卡波前：三段同时在采样，报一个「第几段」是假话
            parts.append(f"{len(active)} 段并行（第 {'/'.join(str(v) for v in active)} 段）")
        elif seg:
            parts.append(f"第 {seg}/{total or '?'} 段")
        step = int(float(p.get("step") or 0))
        step_total = int(float(p.get("stepTotal") or 0))
        if step:
            parts.append(f"采样 {step}/{step_total or '?'} 步")
        done = int(float(p.get("segmentsDone") or 0))
        if done:
            parts.append(f"已完成 {done} 段")
        remaining = int(float(p.get("remainingSegments") or 0))
        if remaining:
            parts.append(f"剩余 {remaining} 段")
        stage_pct = float(p.get("stagePercent") or 0)
        if stage_pct:
            parts.append(f"本阶段 {stage_pct:.1f}%")
        text = f"{label} · {' · '.join(parts)}" if parts else str(label)
        message = str(p.get("message") or "")
        if message and message != label:
            text += f" — {message}"
        return text

    def _log(self, job: dict[str, Any], level: str, text: str) -> None:
        logs = job.setdefault("logs", [])
        logs.append({"t": now_ms(), "level": level, "text": text})
        if len(logs) > LOG_KEEP:
            del logs[: len(logs) - LOG_KEEP]

    # ---------- 收尾 ----------

    def _finish(self, job: dict[str, Any], remote: dict[str, Any], finished: int) -> None:
        found = h3svc.job_outputs(remote)
        if not found and job.get("outputs"):
            self._log(
                job, "warn",
                f"这次结果里没查到新的产物，保留之前收回的 {len(job['outputs'])} 个")
        else:
            job["outputs"] = found
            self._log(job, "info", f"完成，回收 {len(found)} 个产物")
        job["status"] = "done"
        job["error"] = ""
        job["endedAt"] = finished or job.get("endedAt") or now_ms()
        prog = job.get("progress")
        if isinstance(prog, dict):
            prog["value"] = prog.get("max") or 100
            prog["max"] = prog.get("max") or 100
            prog["stage"] = "done"
            prog["phase"] = "done"
            prog["phaseLabel"] = PHASE_LABELS["done"]
            prog["stagePercent"] = 100
            prog["segmentsDone"] = prog.get("segmentTotal") or prog.get("segmentsDone") or 0
            prog["remainingSegments"] = 0
            # 跑完了就没有「眼下在采样的段」，留着会显示成还在一段上
            prog["activeSegments"] = []
            prog["segment"] = 0
            prog["updatedAt"] = now_ms()
        started = job.get("startedAt")
        if started and int(job["endedAt"]) > int(started):
            self._log(
                job, "info",
                "用时 %s（%s → %s）" % (
                    fmt_duration(int(job["endedAt"]) - int(started)),
                    time.strftime("%H:%M:%S", time.localtime(int(started) / 1000)),
                    time.strftime("%H:%M:%S", time.localtime(int(job["endedAt"]) / 1000)),
                ),
            )
        self.mark_dirty()

    def reconcile(self) -> None:
        """立即对一次账：所有活任务各查一遍（对外接口与旧实现同名）。"""
        with self.lock:
            # 与 _tick 同理：轮询必须写到表里的那一条上，副本写回会丢字段
            act = [str(j.get("id") or "") for j in self.jobs if is_active(j)]
        for jid in act:
            job = self._find(jid)
            if job is not None:
                self._poll_job(job)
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
