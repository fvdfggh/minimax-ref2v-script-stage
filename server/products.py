"""段产物台账：把**多台 ComfyUI** 的分段结果同步一份到剧本台后台。

这不是 ComfyUI 侧的缓存，也不是浏览器内存里的探测结果：

* 前端进交付页/切集时只把「这一集该问哪份时间线、哪几台机器」登记到这里；
* 后台线程盯住两类变化 —— 运行任务有新结果（runwatch 判 done）、以及每台
  ComfyUI 的队列/历史变了 —— **有变化才同步一次**，把一采/二采/二采可用性
  的结果写进 ``segment-products.json``；
* 浏览器从此只读这份台账（带 revision 轮询），不再对每个页签、每一次选段
  都去敲 ComfyUI 的状态端点。关掉浏览器、换一台电脑打开，结果都在。

多台机器是这里的常态而不是兜底：每个 scope 记着一组 ``bases``，变化检测按台
分别做（一台关机不影响别的台），同步时逐台问，挑真正读到缓存的那台，并把
``servedBase`` 记下来 —— 取片/导出就用它。
"""

from __future__ import annotations

import copy
import hashlib
import json
import threading
import time
from pathlib import Path
from typing import Any, Callable

import medialib  # noqa: E402 - 同目录平铺模块，见 app.py 的 sys.path 设置
from store import _atomic_write_json

HttpCall = Callable[..., tuple[int, str, bytes]]

#: 后台轮询间隔。轮询只做「检测变化」（每台两个轻量 GET），不扫缓存槽。
POLL_SEC = 4.0
#: 变化检测的读超时。问不动就当这台此刻不可知，不因此判死任何一段。
GEN_TIMEOUT = 6.0
#: 状态同步的读超时。老节点 284 段实测 60s，给足；新版节点 ≈1.1s。
SYNC_TIMEOUT = 240.0
#: 台账里最多留几份缓存目录（按最近同步时间淘汰）
MAX_SCOPES = 80
STATE_VERSION = 1

#: 每轮同步最多**新排**几条片子给媒资库预取。整集 284 段 × 两遍 = 568 条，
#: 每 4 秒排 12 条 ≈ 两分钟铺满 —— 边渲染边铺，和"一次把 1 GB 全搬一遍"是
#: 两件事。已经收过的不会再排（`warm` 幂等），所以这个数只影响"多久铺满"。
PREFETCH_PER_SYNC = 12

STATUS_PATH = "/minimax/director_opt/segment_export_status"
SAMPLE_PATH = "/minimax/director_opt/second_sample_status"


def now_ms() -> int:
    return int(time.time() * 1000)


def _sha(text: str) -> str:
    return hashlib.sha1(text.encode("utf-8", "replace")).hexdigest()[:16]


def _base(raw: Any) -> str:
    return str(raw or "").strip().rstrip("/")


def _json(payload: bytes) -> Any:
    return json.loads(payload.decode("utf-8", "replace") or "{}")


def _pass(row: dict[str, Any]) -> dict[str, Any]:
    """节点那一行里前端需要的几个布尔，字段名对齐 SegmentExportRow。

    ``clipSize`` / ``clipMtime`` 是这一份片段的身份（导演台的目录快照里现成的，
    多透两个字段不多花一次 syscall）。剧本台拿它跟自己存的那份比 —— "重渲染
    过没有"这件事因此由台账回答，播放时不必再回头问节点一句。
    """
    return {
        "hasClip": bool(row.get("hasClip")),
        "hasFrames": bool(row.get("hasFrames")),
        "hasLatent": bool(row.get("hasLatent")),
        "stale": bool(row.get("stale")),
        "clipSize": int(row.get("clipSize") or 0),
        "clipMtime": int(row.get("clipMtime") or 0),
    }


def _empty_pass() -> dict[str, Any]:
    return {
        "hasClip": False,
        "hasFrames": False,
        "hasLatent": False,
        "stale": False,
        "clipSize": 0,
        "clipMtime": 0,
    }


def _has_anything(rows: list[dict[str, Any]]) -> bool:
    """这台有没有真的读到缓存（有片 / 有帧 / 有 latent 都算）。

    没挂共享 output 的那台会回一份全 false 的正常响应；信了它就等于把整集
    判死，必须继续问下一台。
    """
    return any(
        bool(r.get("hasClip") or r.get("hasFrames") or r.get("hasLatent"))
        for r in rows
    )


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
        self.generations: dict[str, str] = {}
        self.backends: dict[str, dict[str, Any]] = {}
        self._wanted: set[str] = set()
        self._done_seen: set[str] | None = None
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
        rows = data.get("scopes")
        if isinstance(rows, list):
            with self.lock:
                for row in rows:
                    if isinstance(row, dict) and row.get("key"):
                        self.scopes[str(row["key"])] = row
        gens = data.get("generations")
        if isinstance(gens, dict):
            self.generations = {str(k): str(v) for k, v in gens.items()}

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
                "generations": dict(self.generations),
            }
        try:
            _atomic_write_json(path, payload)
            self._dirty = False
        except OSError:
            # 存不下不影响内存里的结果：下轮再试
            pass

    # ------------------------------ 登记 ------------------------------

    def register(self, body: dict[str, Any]) -> dict[str, Any]:
        """登记/更新一份缓存目录，返回它此刻的快照。

        ``bases`` 是**所有可连的 ComfyUI 后端**（服务清单 + 绑定 + 上次任务）。
        同一份缓存目录只存一份 timeline；key 里的 timeline 哈希保证「段被改过」
        会换一份新台账，不会拿旧槽位冒充新段。
        """
        episode = str(body.get("episodeId") or "")
        primary = _base(body.get("baseUrl"))
        timeline = body.get("timeline")
        if isinstance(timeline, (dict, list)):
            timeline_data = json.dumps(timeline, ensure_ascii=False)
        else:
            timeline_data = str(timeline or "")
        node_id = str(body.get("nodeId") or "")
        workflow = str(body.get("workflowName") or "")
        bases: list[str] = []
        for raw in [primary, *(body.get("bases") or [])]:
            u = _base(raw)
            if u and u not in bases:
                bases.append(u)
        if not primary and bases:
            primary = bases[0]
        if not timeline_data or not node_id or not primary:
            raise ValueError("登记段产物台账需要 baseUrl / nodeId / timeline")

        key = _sha("|".join((episode, primary, workflow, node_id, _sha(timeline_data))))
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
                    "timelineHash": _sha(timeline_data),
                    "timeline": timeline_data,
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
                # 新目录：后台下一轮就同步一次（有结果就同步一次）
                self._wanted.add(key)
            else:
                merged = list(scope.get("bases") or [])
                for u in bases:
                    if u not in merged:
                        merged.append(u)
                if merged != scope.get("bases"):
                    scope["bases"] = merged
                    # 多了/换了机器：重问一次，别抱着关机那台的旧结论
                    self._wanted.add(key)
            self._dirty = True
            out = self._scope_view(scope)
        self._save()
        return out

    def register_from_submit(self, meta: dict[str, Any], job: dict[str, Any]) -> dict[str, Any] | None:
        """下单成功时把这一跑的 timeline 交给台账。

        后端是唯一拿到完整 prompt 的地方；把导演节点里的 ``timeline_data``
        抽出来存一份，之后哪怕浏览器关了、换台电脑打开，后台也能自己同步。
        """
        prompt = meta.get("prompt")
        if not isinstance(prompt, dict):
            return None
        want_node = str(job.get("directorNodeId") or "")
        timeline = ""
        node_id = ""
        for nid, node in prompt.items():
            if not isinstance(node, dict):
                continue
            ins = node.get("inputs")
            if not isinstance(ins, dict) or "timeline_data" not in ins:
                continue
            if want_node and str(nid) != want_node:
                continue
            timeline = str(ins.get("timeline_data") or "")
            node_id = str(nid)
            if timeline:
                break
        if not timeline:
            return None
        base = _base(job.get("baseUrl"))
        return self.register(
            {
                "episodeId": str(job.get("episodeId") or ""),
                "baseUrl": base,
                "bases": [base],
                "workflowName": str(job.get("workflowName") or ""),
                "nodeId": node_id or want_node,
                "timeline": timeline,
            }
        )

    def request_sync(self, body: dict[str, Any]) -> dict[str, Any]:
        """用户点「重新探测」：只把这几份台账排进后台队列，不在 HTTP 里干等。"""
        key = str(body.get("key") or "")
        episode = str(body.get("episodeId") or "")
        with self.lock:
            keys = [key] if key else [
                k for k, s in self.scopes.items() if not episode or s.get("episodeId") == episode
            ]
            for k in keys:
                if k in self.scopes:
                    self.scopes[k]["pending"] = True
                    self.scopes[k]["retryAfter"] = 0  # 用户点名要重探：别被退避挡住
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

        浏览器每 4 秒问一次，绝大多数时候答案就是「没变」。原来却在判断之前
        先把每一份 scope 的几百段记录 deepcopy 一遍（整份台账接近 2MB），还都
        在锁里做 —— 等于每隔几秒就让所有 API 请求排队，哪个 tab 都跟着钝一下。
        现在只先取几个整数状态位；真有变化才需要构造给浏览器的完整视图。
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
                "backends": [
                    {"base": b, **copy.deepcopy(v)} for b, v in sorted(self.backends.items())
                ],
                "lastError": self.last_error,
            }

    # ------------------------------ 变化检测 ------------------------------

    def _generation(self, base: str) -> str | None:
        """这台 ComfyUI 此刻的「有没有新动作」指纹。

        用队列长度 + 最新一条 history 的 prompt id：跑完一段、别的机器手工补跑、
        ComfyUI 重启清了 history，都会让它变。问不到就返回 None（不可知 ≠ 没变），
        绝不能因为一次网络抖动就去重扫整集。
        """
        if self.http is None:
            return None
        try:
            st, _ct, payload = self.http(base, "GET", "/queue", timeout=GEN_TIMEOUT)
            if not (200 <= st < 400):
                return None
            q = _json(payload)
            running = len(q.get("queue_running") or []) if isinstance(q, dict) else 0
            pending = len(q.get("queue_pending") or []) if isinstance(q, dict) else 0
        except Exception:  # noqa: BLE001
            return None
        latest = ""
        try:
            st, _ct, payload = self.http(base, "GET", "/history?max_items=1", timeout=GEN_TIMEOUT)
            if 200 <= st < 400:
                h = _json(payload)
                if isinstance(h, dict) and h:
                    latest = str(next(iter(h)))
        except Exception:  # noqa: BLE001
            pass
        return f"{running}:{pending}:{latest}"

    def _done_jobs(self) -> set[str]:
        if self.jobs_provider is None:
            return set()
        try:
            jobs = self.jobs_provider() or []
        except Exception:  # noqa: BLE001
            return self._done_seen or set()
        return {
            str(j.get("promptId") or "")
            for j in jobs
            if isinstance(j, dict) and str(j.get("status") or "") == "done" and j.get("promptId")
        }

    def tick(self) -> None:
        """一轮：检测变化 → 只同步变了的那几份 → 落盘。单测直接调这个。"""
        if self.http is None:
            return
        with self.lock:
            # 只取一层快照：下面长时间的网络请求不能占着锁，但也没必要每 4 秒
            # 把整份台账（含时间线原文 + 几百段结果）deepcopy 一遍。会原地改的
            # 只有 bases 这个 list；segments / errors 在 _sync 里都是整体替换。
            scopes = {
                k: {**s, "bases": list(s.get("bases") or [])}
                for k, s in self.scopes.items()
            }
            wanted = set(self._wanted)
            self._wanted.clear()
        if not scopes:
            return

        # 1) 新跑完的任务：这就是「有结果就同步一次」的触发点。
        done = self._done_jobs()
        fresh = set() if self._done_seen is None else done - self._done_seen
        self._done_seen = done
        new_jobs: list[dict[str, Any]] = []
        if fresh and self.jobs_provider:
            try:
                new_jobs = [
                    j for j in (self.jobs_provider() or [])
                    if isinstance(j, dict) and str(j.get("promptId") or "") in fresh
                ]
            except Exception:  # noqa: BLE001
                new_jobs = []
        for job in new_jobs:
            ep = str(job.get("episodeId") or "")
            base = _base(job.get("baseUrl"))
            matched = False
            for k, s in scopes.items():
                if ep and s.get("episodeId") != ep:
                    continue
                if base and base not in (s.get("bases") or []):
                    # 新机器也出了片：把它记进这台集的所有台账，之后轮询会带上它
                    if base not in s["bases"]:
                        s["bases"].append(base)
                    wanted.add(k)
                    continue
                wanted.add(k)
                matched = True
            if not matched and ep:
                # 集对得上但机器没登过：这一集所有台账重问一次
                wanted.update(k for k, s in scopes.items() if s.get("episodeId") == ep)

        # 2) 每台后端分别检测变化；一台挂了不影响其它台。
        all_bases = sorted({b for s in scopes.values() for b in (s.get("bases") or [])})
        for base in all_bases:
            gen = self._generation(base)
            prev = self.generations.get(base)
            state = self.backends.setdefault(base, {})
            state["lastCheckAt"] = now_ms()
            state["generation"] = gen or ""
            if gen is not None:
                state["lastError"] = ""
                self.generations[base] = gen
                if prev != gen:
                    for k, s in scopes.items():
                        if base in (s.get("bases") or []):
                            wanted.add(k)
            else:
                state["lastError"] = "这台此刻没应答（不判死，也不重扫）"

        # 3) 还没同步过的台账，第一次也要问一次（否则后端刚起来是空的）。
        #    全问不到时退避 30 秒：机器关机不是「变化」，不该每轮都去撞一次门。
        stamp = now_ms()
        for k, s in scopes.items():
            if (
                not int(s.get("syncedAt") or 0)
                and int(s.get("retryAfter") or 0) <= stamp
            ):
                wanted.add(k)

        # 4) 同步：同一份只问一次，串行（状态端点是节点的同步事件循环，并发没用）
        for key in sorted(wanted):
            if key not in scopes:
                continue
            self._sync(key, scopes[key])

        with self.lock:
            dirty = False
            for k, s in scopes.items():
                cur = self.scopes.get(k)
                if cur is None:
                    continue
                patch = {
                    "bases": s.get("bases") or [],
                    "segments": s.get("segments") or [],
                    "revision": s.get("revision", 0),
                    "changedAt": s.get("changedAt", 0),
                    "servedBase": s.get("servedBase", ""),
                    "pending": s.get("pending", True),
                    "errors": s.get("errors") or {},
                    "probeError": s.get("probeError", ""),
                }
                # syncedAt 每轮都会刷新（表示「刚问过」），retryAfter 也带时间戳。
                # 这两个每 4 秒必变，不能拿来判断台账是否真的改了 —— 否则又变成
                # 每轮无条件把接近 2MB 的台账序列化 + 原子写盘，所有 API 跟着排队。
                if any(cur.get(f) != v for f, v in patch.items()):
                    dirty = True
                cur.update(patch)
                cur["syncedAt"] = s.get("syncedAt", 0)
                cur["retryAfter"] = s.get("retryAfter", 0)
            if dirty:
                self._dirty = True
        if dirty:
            self._save()

    # ------------------------------ 同步一次 ------------------------------

    def _call_rows(self, base: str, scope: dict[str, Any], path: str, source: str = "") -> list[dict[str, Any]]:
        body: dict[str, Any] = {
            "node_id": scope.get("nodeId") or "",
            "workflow_name": scope.get("workflowName") or "",
            "timeline_data": scope.get("timeline") or "",
            # 节点按它挑本集的段缓存槽位表。台账本来就是按集存的，这里必须一起
            # 送过去：老时间线里没有 `episodeId`，不补的话节点只能读全剧共用那张
            # 表 —— 那正是「A 集读到 B 集一采二采」的来路。
            "episode_id": scope.get("episodeId") or "",
        }
        if source:
            body["source"] = source
        st, _ct, payload = self.http(  # type: ignore[misc]
            base, "POST", path, body=body, timeout=SYNC_TIMEOUT
        )
        if not (200 <= st < 400):
            raise RuntimeError(f"HTTP {st}")
        data = _json(payload)
        rows = data.get("segments") if isinstance(data, dict) else None
        if not isinstance(rows, list):
            raise RuntimeError("状态端点没返回 segments")
        return [r for r in rows if isinstance(r, dict)]

    def _sync(self, key: str, scope: dict[str, Any]) -> None:
        """把一采 / 二采 / 二采可用性一次性问回来，合并进台账。"""
        bases = [b for b in (scope.get("bases") or []) if b] or [_base(scope.get("baseUrl"))]
        errors: dict[str, str] = {}
        first_hit: tuple[str, list[dict[str, Any]]] | None = None
        for base in bases:
            try:
                rows = self._call_rows(base, scope, STATUS_PATH, "1st")
            except Exception as exc:  # noqa: BLE001
                errors[base] = str(exc) or type(exc).__name__
                continue
            if first_hit is None:
                first_hit = (base, rows)
            if _has_anything(rows):
                first_hit = (base, rows)
                break
        if first_hit is None:
            scope["errors"] = errors
            scope["probeError"] = "所有 ComfyUI 后端都没问到：" + "；".join(
                f"{b}：{e}" for b, e in errors.items()
            )
            scope["pending"] = False
            scope["retryAfter"] = now_ms() + 30_000
            # 已有的结果绝不因为一次问不到就抹掉
            return

        used, first_rows = first_hit
        try:
            second_rows = self._call_rows(used, scope, STATUS_PATH, "2nd")
        except Exception as exc:  # noqa: BLE001
            second_rows = []
            errors[f"{used} 二采"] = str(exc) or type(exc).__name__
        try:
            sample_rows = self._call_rows(used, scope, SAMPLE_PATH)
        except Exception as exc:  # noqa: BLE001
            sample_rows = []
            errors[f"{used} 二采可用性"] = str(exc) or type(exc).__name__

        def by_index(rows: list[dict[str, Any]]) -> dict[int, dict[str, Any]]:
            out: dict[int, dict[str, Any]] = {}
            for r in rows:
                try:
                    out[int(r.get("index"))] = r
                except (TypeError, ValueError):
                    continue
            return out

        f, s, a = by_index(first_rows), by_index(second_rows), by_index(sample_rows)
        count = max([len(first_rows), len(second_rows), len(sample_rows), 0])
        # 行号可能不连续/越界：按出现过的 index 补齐，前端按 index 取
        indices = sorted(set(f) | set(s) | set(a)) or list(range(count))
        segments = [
            {
                "index": i,
                "first": _pass(f.get(i, {})),
                "second": _pass(s.get(i, {})),
                "sample": {
                    "hasLatent": bool((a.get(i) or {}).get("hasLatent")),
                    "hasSecondLatent": bool((a.get(i) or {}).get("hasSecondLatent")),
                    "canSecondSample": bool((a.get(i) or {}).get("canSecondSample")),
                },
            }
            for i in indices
        ]
        changed = segments != (scope.get("segments") or [])
        scope["segments"] = segments
        scope["servedBase"] = used
        scope["errors"] = errors
        scope["probeError"] = ""
        scope["pending"] = False
        scope["retryAfter"] = 0
        scope["syncedAt"] = now_ms()
        if changed:
            scope["revision"] = int(scope.get("revision") or 0) + 1
            scope["changedAt"] = scope["syncedAt"]
        # 预取每轮都问一遍，不只在新片出现时：整集几百段，一次同步排不完，
        # 且收失败的那些要靠下一轮补。`warm` 幂等 —— 本地有、签名又没变，
        # 一次 ``is_file`` 就返回，问几百段的代价是几十毫秒的后台线程时间。
        self._warm_media(used, scope, first_rows, second_rows)

    def _warm_media(
        self,
        base: str,
        scope: dict[str, Any],
        first_rows: list[dict[str, Any]],
        second_rows: list[dict[str, Any]],
    ) -> None:
        """把这一集已经出片的段排进媒资库（后台单线程收，不和渲染抢）。

        每轮同步都走一遍，但绝大多数段的快路只是一次 ``is_file``：真正决定
        "要不要再收一份"的是**签名**（``clipSize`` / ``clipMtime``，导演台的
        目录快照里现成的）。签名变了 = 这一段重渲染过 ⇒ 重收；没变 ⇒ 一份都
        不动。播放路径因此完全不必自己判断新旧（它手上没有台账）。
        """
        node_id = str(scope.get("nodeId") or "")
        if not node_id or not base:
            return
        workflow = str(scope.get("workflowName") or "")
        episode = str(scope.get("episodeId") or "")
        budget = PREFETCH_PER_SYNC
        for rows, variant in ((first_rows, "1st"), (second_rows, "2nd")):
            for row in rows:
                if budget <= 0:
                    return
                if not row.get("hasClip"):
                    continue
                try:
                    index = int(row.get("index"))
                except (TypeError, ValueError):
                    continue
                ident = medialib.clip_ident(base, node_id, workflow, index, variant, episode)
                sig = {
                    "size": int(row.get("clipSize") or 0),
                    "mtime": int(row.get("clipMtime") or 0),
                }
                try:
                    if medialib.warm(
                        "clip",
                        ident,
                        medialib.clip_url(base, ident),
                        ext=".mp4",
                        src=sig if sig["size"] > 0 else None,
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
