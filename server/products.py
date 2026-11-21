"""段产物台账：把 h3svc 已经跑完的**段产物**汇总成剧本台自己的真相源。

剧本台不接 ComfyUI，产物也不再「去问节点扫盘」：

* 每一跑的任务结果都落在 ``runwatch`` 的任务表里（``outputs[]`` 带
  ``segments: [index]`` 与同源取片地址 ``/api/run/file``）；
* 本模块只把「这一集、这一版时间线」登记进来，然后按任务表倒推每一段
  的一采/二采片段、播放地址、以及与 ``h3svc.second_sample_status`` 对齐的
  「还能不能仅二采」；
* 浏览器按 revision 读这份台账，不再对每个页签、每一次选段都去敲远端。

按「集 + 时间线指纹 + 段数」认任务，而不是只比段数：时间线被改过以后，
旧任务的同号段不能冒充新段。`timelineHash` 由 ``h3svc.timeline_hash`` 生成，
和提交时写进任务记录的是同一个函数，两边永远同口径。

h3svc 每段只保留**一份**最终片段：跑了二采（pair / direct）的那一跑，段文件
就是二采结果；只有 ``off`` 的那一跑才是纯一采。因此一遍的归属由任务的
``secondStage`` 决定，而不是靠猜文件名。
"""

from __future__ import annotations

import copy
import hashlib
import json
import threading
import time
from pathlib import Path
from typing import Any, Callable

import h3svc
import medialib  # noqa: E402 - 同目录平铺模块，见 app.py 的 sys.path 设置
from store import _atomic_write_json

HttpCall = Callable[..., tuple[int, str, bytes]]

#: 台账重算间隔。任务是进程内数据，重算只做几次 list/dict 拷贝。
POLL_SEC = 4.0
#: ``second_sample_status`` 的读超时
SAMPLE_TIMEOUT = 30.0
#: 同一条任务的二采可用性缓存多久（秒）
SAMPLE_TTL_MS = 20_000
#: 台账里最多留几份缓存目录（按最近同步时间淘汰）
MAX_SCOPES = 80
STATE_VERSION = 2

#: 每轮最多新排几条片子给媒资库预取（整集几百段，慢慢铺，不和渲染抢）
PREFETCH_PER_SYNC = 12


def now_ms() -> int:
    return int(time.time() * 1000)


def _sha(text: str) -> str:
    return hashlib.sha1(text.encode("utf-8", "replace")).hexdigest()[:16]


def _base(raw: Any) -> str:
    return str(raw or "").strip().rstrip("/")


def _empty_pass() -> dict[str, Any]:
    return {
        "hasClip": False,
        "hasFrames": False,
        "hasLatent": False,
        "stale": False,
        "clipSize": 0,
        "clipMtime": 0,
        # 原生链路：这一段该从哪取、取谁的
        "url": "",
        "filename": "",
        "bytes": 0,
        # 这一遍（一采/二采）出自哪次任务 —— 导出要按任务分组，不能按段号猜
        "jobId": "",
        "h3JobId": "",
        "base": "",
    }


def _timeline_of(value: Any) -> tuple[str, int]:
    """登记进来的 timeline → ``(JSON 原文, 段数)``。

    前端传的是 JSON 字符串；这里统一解析一次拿段数，原文留给 key 与指纹。
    """
    if isinstance(value, str):
        text = value
        try:
            parsed = json.loads(text) if text.strip() else None
        except (TypeError, ValueError):
            parsed = None
    elif isinstance(value, (dict, list)):
        parsed = value
        text = json.dumps(value, ensure_ascii=False)
    else:
        return "", 0
    segments = parsed.get("segments") if isinstance(parsed, dict) else None
    return text, len(segments) if isinstance(segments, list) else 0


class ProductsHub:
    def __init__(
        self,
        *,
        http: HttpCall | None = None,
        path_provider: Callable[[], Path] | None = None,
        jobs_provider: Callable[[], list[dict[str, Any]]] | None = None,
    ) -> None:
        self.http = http
        self.path_provider = path_provider
        self.jobs_provider = jobs_provider
        self.lock = threading.RLock()
        self.scopes: dict[str, dict[str, Any]] = {}
        #: h3 任务 id → ``{"at": ms, "rows": {index: row}, "error": ""}``
        self.samples: dict[str, dict[str, Any]] = {}
        self._wanted: set[str] = set()
        self._dirty = False
        self.last_error = ""
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self.load()

    # ------------------------------ 生命周期 ------------------------------

    def start(self) -> None:
        if self._thread and self._thread.is_alive():
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._loop, name="segment-products", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        self._save()

    def _loop(self) -> None:
        while not self._stop.wait(POLL_SEC):
            try:
                self.tick()
            except Exception as exc:  # noqa: BLE001 —— 后台线程不能因一次抖动死掉
                self.last_error = f"{type(exc).__name__}: {exc}"

    def path(self) -> Path | None:
        return self.path_provider() if self.path_provider else None

    def load(self) -> None:
        path = self.path()
        if not path or not path.is_file():
            return
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return
        if not isinstance(data, dict):
            return
        # v1 是 ComfyUI 时代的台账，行里没有原生取片地址；直接丢，等重算
        if int(data.get("version") or 0) != STATE_VERSION:
            return
        rows = data.get("scopes")
        if isinstance(rows, list):
            with self.lock:
                for row in rows:
                    if isinstance(row, dict) and row.get("key"):
                        self.scopes[str(row["key"])] = row

    def _save(self) -> None:
        path = self.path()
        if not path or not self._dirty:
            return
        with self.lock:
            scopes = sorted(
                (copy.deepcopy(s) for s in self.scopes.values()),
                key=lambda s: int(s.get("syncedAt") or 0),
                reverse=True,
            )[:MAX_SCOPES]
            payload = {
                "version": STATE_VERSION,
                "scopes": scopes,
            }
            self.scopes = {str(s.get("key")): s for s in scopes}
        try:
            _atomic_write_json(path, payload)
            self._dirty = False
        except OSError:
            # 存不下不影响内存里的结果：下轮再试
            pass

    # ------------------------------ 登记 ------------------------------

    def register(self, body: dict[str, Any]) -> dict[str, Any]:
        """登记/更新一份时间线，返回它此刻的快照。"""
        episode = str(body.get("episodeId") or "")
        primary = _base(body.get("baseUrl"))
        timeline, total = _timeline_of(body.get("timeline"))
        timeline_hash = h3svc.timeline_hash(timeline)
        if not timeline or not primary:
            raise ValueError("登记段产物台账需要 baseUrl / timeline")
        workflow = str(body.get("workflowName") or "")
        node_id = str(body.get("nodeId") or "")

        bases: list[str] = []
        for raw in [primary, *(body.get("bases") or [])]:
            u = _base(raw)
            if u and u not in bases:
                bases.append(u)

        key = _sha("|".join((episode, primary, workflow, node_id, timeline_hash or _sha(timeline))))
        with self.lock:
            scope = self.scopes.get(key)
            if scope is None:
                scope = {
                    "key": key,
                    "episodeId": episode,
                    "baseUrl": primary,
                    "bases": bases,
                    "workflowName": workflow,
                    "nodeId": node_id,
                    "timelineHash": timeline_hash,
                    "timeline": timeline,
                    "segmentTotal": total,
                    "segments": [],
                    "revision": 0,
                    "syncedAt": 0,
                    "changedAt": 0,
                    "servedBase": "",
                    "pending": True,
                    "errors": {},
                    "probeError": "",
                    "retryAfter": 0,
                }
                self.scopes[key] = scope
            else:
                merged = list(scope.get("bases") or [])
                for u in bases:
                    if u not in merged:
                        merged.append(u)
                scope["bases"] = merged
                scope["segmentTotal"] = total or scope.get("segmentTotal") or 0
            self._wanted.add(key)
            self._dirty = True
            out = self._scope_view(scope)
        # 立刻先按任务表算一遍（纯内存），让首屏就有结果；二采可用性由后台补
        self._sync(key, scope, fresh=False, warm=False, allow_sample=False)
        self._save()
        return self._scope_view(self.scopes.get(key, scope))

    def register_from_submit(self, meta: dict[str, Any], job: dict[str, Any]) -> dict[str, Any] | None:
        """下单成功时把这一跑的 timeline 交给台账。

        后端是唯一拿到完整时间线的地方；存一份之后，浏览器关掉、换台电脑
        打开，台账也能自己按任务表算出结果。
        """
        timeline = meta.get("timeline")
        if not isinstance(timeline, (dict, list, str)) or not timeline:
            return None
        base = _base(job.get("baseUrl"))
        if not base:
            return None
        return self.register(
            {
                "episodeId": str(job.get("episodeId") or ""),
                "baseUrl": base,
                "bases": [base],
                "workflowName": str(job.get("workflowName") or ""),
                "nodeId": str(job.get("directorNodeId") or ""),
                "timeline": timeline,
            }
        )

    def request_sync(self, body: dict[str, Any]) -> dict[str, Any]:
        """用户点「重新探测」：排进后台队列，下一次 tick 无视缓存重问二采可用性。"""
        key = str(body.get("key") or "")
        episode = str(body.get("episodeId") or "")
        with self.lock:
            keys = [key] if key else [
                k for k, s in self.scopes.items() if not episode or s.get("episodeId") == episode
            ]
            for k in keys:
                if k in self.scopes:
                    self.scopes[k]["pending"] = True
                    self.scopes[k]["retryAfter"] = 0
                    self._wanted.add(k)
            self._dirty = True
        self._save()
        return {"queued": len(keys), "keys": keys}

    # ------------------------------ 查询 ------------------------------

    @staticmethod
    def _scope_view(scope: dict[str, Any]) -> dict[str, Any]:
        """给浏览器的那一份（不含 timeline 原文，几百 KB 没必要来回搬）。"""
        return {
            "key": scope.get("key", ""),
            "episodeId": scope.get("episodeId", ""),
            "baseUrl": scope.get("baseUrl", ""),
            "bases": list(scope.get("bases") or []),
            "workflowName": scope.get("workflowName", ""),
            "nodeId": scope.get("nodeId", ""),
            "timelineHash": scope.get("timelineHash", ""),
            "segmentTotal": int(scope.get("segmentTotal") or 0),
            "segments": copy.deepcopy(scope.get("segments") or []),
            "revision": int(scope.get("revision") or 0),
            "syncedAt": int(scope.get("syncedAt") or 0),
            "changedAt": int(scope.get("changedAt") or 0),
            "servedBase": str(scope.get("servedBase") or ""),
            "pending": bool(scope.get("pending")),
            "retryAfter": int(scope.get("retryAfter") or 0),
            "errors": dict(scope.get("errors") or {}),
            "probeError": str(scope.get("probeError") or ""),
        }

    def snapshot(self, episode: str = "", since: int = -1, key: str = "") -> dict[str, Any]:
        """
        读台账。``since`` 命中且没有新修订时只回一个几十字节的 changed=false。
        """
        with self.lock:
            matching = [
                s
                for s in self.scopes.values()
                if (not key or s.get("key") == key)
                and (not episode or s.get("episodeId") == episode)
            ]
            revision = max((int(s.get("revision") or 0) for s in matching), default=0)
            synced_at = max((int(s.get("syncedAt") or 0) for s in matching), default=0)
            out: dict[str, Any] = {
                "revision": revision,
                "syncedAt": synced_at,
                "syncing": any(bool(s.get("pending")) for s in matching),
                "changed": True,
            }
            if since >= 0 and revision <= since:
                out["changed"] = False
                return out
            scopes = [self._scope_view(s) for s in matching]
        scopes.sort(key=lambda s: int(s.get("syncedAt") or 0), reverse=True)
        out["scopes"] = scopes
        return out

    def status(self) -> dict[str, Any]:
        with self.lock:
            return {
                "scopes": len(self.scopes),
                "wanted": len(self._wanted),
                "samples": len(self.samples),
                "lastError": self.last_error,
            }

    # ------------------------------ 任务表 ------------------------------

    def _jobs(self) -> list[dict[str, Any]]:
        if self.jobs_provider is None:
            return []
        try:
            rows = self.jobs_provider() or []
        except Exception:  # noqa: BLE001
            return []
        return [j for j in rows if isinstance(j, dict)]

    @staticmethod
    def _matches(scope: dict[str, Any], job: dict[str, Any]) -> bool:
        """这条任务算不算「这一集、这一版时间线」的产物。"""
        if str(job.get("status") or "") != "done":
            return False
        episode = str(scope.get("episodeId") or "")
        if not episode or str(job.get("episodeId") or "") != episode:
            return False
        total = int(scope.get("segmentTotal") or 0)
        job_total = int(job.get("segmentTotal") or 0)
        if total and job_total and job_total != total:
            return False
        own = str(scope.get("timelineHash") or "")
        theirs = str(job.get("timelineHash") or "")
        if own and theirs:
            return own == theirs
        # 老任务没有指纹（升级前提交的）：只按集 + 段数兜底
        return bool(total and job_total == total)

    def _sample_of(
        self,
        base: str,
        job_id: str,
        *,
        fresh: bool,
        allow_fetch: bool = True,
    ) -> dict[int, dict[str, Any]]:
        """一条任务的二采可用性（按 index），带 TTL 缓存。"""
        if not base or not job_id:
            return {}
        cur = self.samples.get(job_id)
        if cur and not fresh and now_ms() - int(cur.get("at") or 0) < SAMPLE_TTL_MS:
            return cur.get("rows") or {}
        if self.http is None or not allow_fetch:
            return (cur or {}).get("rows") or {}
        try:
            data = h3svc.second_sample_status(self.http, base, job_id)
        except Exception as exc:  # noqa: BLE001 —— 问不到就保留上一次的结论
            if cur is not None:
                cur["error"] = str(exc) or type(exc).__name__
                return cur.get("rows") or {}
            self.samples[job_id] = {"at": now_ms(), "rows": {}, "error": str(exc)}
            return {}
        rows: dict[int, dict[str, Any]] = {}
        for row in data.get("segments") or []:
            if not isinstance(row, dict):
                continue
            try:
                rows[int(row.get("index"))] = row
            except (TypeError, ValueError):
                continue
        self.samples[job_id] = {"at": now_ms(), "rows": rows, "error": ""}
        return rows

    # ------------------------------ 重算 ------------------------------

    def tick(self) -> None:
        """一轮：任务表 → 每份登记的时间线重算一次 → 落盘。"""
        with self.lock:
            scopes = {k: {**s, "bases": list(s.get("bases") or [])} for k, s in self.scopes.items()}
            wanted = set(self._wanted)
            self._wanted.clear()
        if not scopes:
            return
        for key, scope in scopes.items():
            try:
                self._sync(key, scope, fresh=key in wanted, warm=True)
            except Exception as exc:  # noqa: BLE001
                scope["errors"] = {"*": f"{type(exc).__name__}: {exc}"}
                self.last_error = scope["errors"]["*"]
        with self.lock:
            dirty = False
            for k, s in scopes.items():
                cur = self.scopes.get(k)
                if cur is None:
                    continue
                patch = {
                    "bases": s.get("bases") or [],
                    "segments": s.get("segments") or [],
                    "segmentTotal": int(s.get("segmentTotal") or 0),
                    "revision": s.get("revision", 0),
                    "changedAt": s.get("changedAt", 0),
                    "servedBase": s.get("servedBase", ""),
                    "pending": s.get("pending", True),
                    "errors": s.get("errors") or {},
                    "probeError": s.get("probeError", ""),
                }
                # syncedAt / retryAfter 每轮都会变，不能拿来判断台账是否真的改了
                if any(cur.get(f) != v for f, v in patch.items()):
                    dirty = True
                cur.update(patch)
                cur["syncedAt"] = s.get("syncedAt", 0)
                cur["retryAfter"] = s.get("retryAfter", 0)
            if dirty:
                self._dirty = True
        if dirty:
            self._save()

    def _sync(
        self,
        key: str,
        scope: dict[str, Any],
        *,
        fresh: bool,
        warm: bool,
        allow_sample: bool = True,
    ) -> None:
        """把这一集所有已完成任务倒推成段行，合并进台账。"""
        episode = str(scope.get("episodeId") or "")
        if not episode:
            scope["segments"] = []
            scope["servedBase"] = ""
            scope["errors"] = {}
            scope["probeError"] = "台账没绑剧集：交付页的产物必须按集归属。"
            scope["pending"] = False
            scope["syncedAt"] = now_ms()
            return

        jobs = [j for j in self._jobs() if self._matches(scope, j)]
        jobs.sort(
            key=lambda j: (
                int(j.get("endedAt") or j.get("submittedAt") or 0),
                str(j.get("id") or ""),
            )
        )
        errors: dict[str, str] = {}
        rows: dict[int, dict[str, Any]] = {}
        served = ""
        latest_job: dict[str, Any] | None = None

        for job in jobs:
            base = _base(job.get("baseUrl"))
            hid = str(job.get("h3JobId") or job.get("promptId") or "")
            if not base or not hid:
                continue
            stage = str(job.get("secondStage") or "")
            second_pass = stage in (h3svc.SECOND_STAGE_PAIR, h3svc.SECOND_STAGE_DIRECT)
            clips = self._clips_of(job)
            if not clips:
                continue
            for index, out in clips.items():
                row = rows.get(index)
                if row is None:
                    row = {
                        "index": index,
                        "first": _empty_pass(),
                        "second": _empty_pass(),
                        "sample": {
                            "hasLatent": False,
                            "hasSecondLatent": False,
                            "canSecondSample": False,
                        },
                        "jobId": "",
                        "h3JobId": "",
                        "base": "",
                        # 这一跑实际走的二采档（off / pair / direct）
                        "secondStage": "",
                    }
                    rows[index] = row
                state = row["second"] if second_pass else row["first"]
                name = str(out.get("filename") or "")
                size = int(out.get("bytes") or 0)
                state.update(
                    {
                        "hasClip": True,
                        "hasLatent": True,
                        "hasFrames": False,
                        "stale": False,
                        "clipSize": size,
                        "bytes": size,
                        "filename": name,
                        "url": str(out.get("url") or ""),
                        "jobId": str(job.get("id") or ""),
                        "h3JobId": hid,
                        "base": base,
                    }
                )
                row["jobId"] = str(job.get("id") or "")
                row["h3JobId"] = hid
                row["base"] = base
                row["secondStage"] = stage
                served = base
            latest_job = job

        # 二采可用性以**最新一条**任务的结论为准（内容键 latent 在盘上就成立），
        # 旧任务没跑到 / 被裁掉的段也一并补上。
        if latest_job is not None and rows:
            base = _base(latest_job.get("baseUrl"))
            hid = str(latest_job.get("h3JobId") or latest_job.get("promptId") or "")
            samples = self._sample_of(base, hid, fresh=fresh, allow_fetch=allow_sample)
            for row in rows.values():
                sample = samples.get(int(row["index"]))
                if not sample:
                    continue
                row["sample"] = {
                    "hasLatent": bool(sample.get("hasLatent")),
                    "hasSecondLatent": bool(sample.get("hasSecondLatent")),
                    "canSecondSample": bool(sample.get("canSecondSample")),
                }
                if not row["first"]["hasClip"]:
                    row["first"]["hasLatent"] = bool(sample.get("hasLatent"))
                if not row["second"]["hasClip"]:
                    row["second"]["hasLatent"] = bool(sample.get("hasSecondLatent"))

        segments = [rows[i] for i in sorted(rows)]
        changed = segments != (scope.get("segments") or [])
        scope["segments"] = segments
        scope["servedBase"] = served or scope.get("servedBase") or ""
        scope["errors"] = errors
        scope["probeError"] = ""
        scope["pending"] = False
        scope["retryAfter"] = 0
        scope["syncedAt"] = now_ms()
        if changed:
            scope["revision"] = int(scope.get("revision") or 0) + 1
            scope["changedAt"] = scope["syncedAt"]
        if warm:
            self._warm_media(segments)
        # 缓存别无限长：只保留还在用的一部分
        if len(self.samples) > 240:
            alive = {str(j.get("h3JobId") or j.get("promptId") or "") for j in jobs}
            with self.lock:
                self.samples = {
                    k: v for k, v in self.samples.items() if k in alive
                }

    @staticmethod
    def _clips_of(job: dict[str, Any]) -> dict[int, dict[str, Any]]:
        """这一段任务里「一个文件只覆盖一段」的视频产物（整片/连段不算）。"""
        out: dict[int, dict[str, Any]] = {}
        for entry in job.get("outputs") or []:
            if not isinstance(entry, dict):
                continue
            if str(entry.get("kind") or "") != "video":
                continue
            segments = entry.get("segments")
            if not isinstance(segments, list) or len(segments) != 1:
                continue
            try:
                index = int(segments[0])
            except (TypeError, ValueError):
                continue
            if index < 0:
                continue
            out[index] = entry
        return out

    def _warm_media(self, segments: list[dict[str, Any]]) -> None:
        """把这一集已经出片的段排进媒资库（后台单线程收，不和渲染抢）。"""
        budget = PREFETCH_PER_SYNC
        for row in segments:
            for state in (row.get("first") or {}, row.get("second") or {}):
                if budget <= 0:
                    return
                if not state.get("hasClip"):
                    continue
                base = str(row.get("base") or "")
                hid = str(row.get("h3JobId") or "")
                name = str(state.get("filename") or "")
                if not base or not hid or not name:
                    continue
                ident = {"base": base, "job": hid, "name": name}
                url = base + h3svc.file_path(hid, name)
                src = {"size": int(state.get("bytes") or 0)}
                try:
                    if medialib.warm(
                        "clip",
                        ident,
                        url,
                        ext=".mp4",
                        src=src if src["size"] > 0 else None,
                    ):
                        budget -= 1
                except Exception:  # noqa: BLE001 —— 预取是锦上添花，不能拖垮同步
                    return


# ------------------------------ 单例接线 ------------------------------

_HUB: ProductsHub | None = None


def init(
    http: HttpCall,
    path_provider: Callable[[], Path],
    jobs_provider: Callable[[], list[dict[str, Any]]] | None = None,
) -> ProductsHub:
    global _HUB
    hub = ProductsHub(http=http, path_provider=path_provider, jobs_provider=jobs_provider)
    hub.start()
    _HUB = hub
    return hub


def instance() -> ProductsHub | None:
    return _HUB
