"""聚合模型服务（ModelHub）的后台队列：一次只推一条，产物直接落盘。

为什么要在后端再建一条队列：
    出图原来是浏览器直连 8790 的一个长请求，一次批量十几兆的参考图 base64 也在
    浏览器里攒。人一切页面、一刷新，请求就断了 —— 卡上明明还在跑，结果却没人收，
    界面只能一直转「正在出图」。这里把提交、记账、存图搬进后端，浏览器只下单
    和读状态，任务表还落盘，后端重启后排队中的那几条会接着跑。

为什么必须串行（一次只跑一条）：
    聚合服务是单卡，一次只装得下一份权重。并发提交不会并行，只会让两个模型互相
    把对方挤下去再装回来 —— 实测单张采样 21s，装卸各要 70s。所以「一次一条」不是
    保守，是这张卡唯一的正确用法。

音色为什么也排在同一条队列里：
    配音 / 设计音色 / 固化音色用的还是那张卡（hub 在位时由 hub 装卸 s2、qwen3）。
    但这几种不让后端把 body 直接 POST 给 hub —— 它们各有各的回退与后处理
    （见 LOCAL_KINDS），所以走注入进来的 `local` 执行体。

参考图为什么不进任务表：
    一张 dataURL 就是几兆，落盘一次任务表等于把项目目录塞成几百兆。提交时先写到
    `hub-refs/`，任务表里只留一个 `file:` 指针，跑完删。

只准用标准库 —— 和后端其它部分一样，少一个依赖就少一个装不上的理由。
"""

from __future__ import annotations

import copy
import json
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Callable

# Windows 上 os.replace 会偶发 WinError 5（目标被别的句柄开着），
# store 里那个写函数已经带全局锁 + 重试 + 兜底直写，不在这儿重造一遍。
from store import _atomic_write_json

# ------------------------------ 常量 ------------------------------

JOB_KEEP = 60
LOG_KEEP = 200
TICK_SEC = 0.5

#: 看门狗的节拍。它和 _loop 互相守护：任意一条线程意外退出，另一条把它拉回来。
GUARD_TICK_SEC = 1.0
#: 超过任务自己的 timeoutSec 之后再宽限这么久，才判定「执行体没按约回来」。
#: 判超时也**不清单飞标记**：执行体可能只是慢，放行下一条就是两条同时占卡。
WATCHDOG_GRACE_SEC = 30.0
#: 「有单飞标记、却没有任何执行体在跑」的宽限。取活到执行之间只有几毫秒，
#: 3 秒足够避开这个窗口；超过就说明是残留标记，可以安全释放并重排。
GHOST_GRACE_SEC = 3.0
#: 执行体超过「时限 + 宽限」之后仍然没回来，再等这么久就判定这一跑已经僵死：
#: 标记放弃、释放单飞标记，让队列继续下一条。为什么必须有这一层 —— 网络请求
#: 和子进程各自都有超时，真走到这里说明执行体卡在了超时管不到的地方（比如
#: 解析 / 落盘的死循环、底层调用不返回）。这时继续「等它自己回来」等于整条
#: 队列陪葬：以前 284 段翻译就是这么停在半路的，界面一片空白，日志什么都不写。
#: 单卡上丢这一条是可以接受的代价，永久停摆不是。
WATCHDOG_HARD_SEC = 600.0
#: 后端重启 / 线程意外退出时，同一条任务最多自动重新排队几次。
#: 防止「每次跑它都把进程拖死」变成无限重跑的死循环。
MAX_AUTO_REQUEUE = 2

#: 合并批量任务的上限：一条 HTTP 请求里塞太多参考图会把内存 / 超时拖垮。
#: 合并是为了「TE 只装一次、DiT 只装一次」，不是无限攒单。
MAX_MERGED_BATCH_JOBS = 8
MAX_MERGED_BATCH_ITEMS = 96

ACTIVE_STATUS = ("queued", "running")

#: 每种任务默认等多久。批量出图按「一次装卸 + N 张采样」估，配音按整段估。
#: 单张 420s：qwen21 冷启动 22s + 采样 30~60s，够宽；更重要的是 hub 的
#: load_timeout 是 300s，加载真卡住时那边会先给 503，不该让人干等 15 分钟
#: 才看到一句「连不上」。以前写 900s，正好把一次故障拖成一刻钟的空转。
KIND_TIMEOUT = {
    "image": 420.0,
    "image-batch": 1800.0,
    "audio": 600.0,
    "text": 300.0,
    "voice": 330.0,
    "voice-design": 200.0,
    "voice-fix": 400.0,
}

#: 哪些能力会占住这张卡（文本也占：它和图片模型不是同一份权重，照样要装卸）
KINDS = tuple(KIND_TIMEOUT)

#: 后端本地执行的那几种：不把 body 原样 POST 给聚合服务，而是叫 voice 模块干活。
#: 为什么要留一条本地路 —— speak 要在 hub 在位时用 hub、不在位时退回常驻 s2，
#: 回来的 float32 wav 还得转 PCM16；design/fix 还要碰音色目录和 s2.exe 子进程。
#: 这些 `server/voice.py` 里各有一份，队列这边重抄一遍迟早对不上。
LOCAL_KINDS = ("voice", "voice-design", "voice-fix")

#: 本地任务的必填字段（缺了就直接 400，别等到上卡那一刻才失败）
LOCAL_REQUIRED = {
    "voice": ("voiceId", "text"),
    "voice-design": ("desc",),
    "voice-fix": ("sample",),
}

LOCAL_FIELD_LABEL = {
    "voiceId": "音色包",
    "text": "要念的文本",
    "desc": "声音描述",
    "sample": "候选音色",
}

#: 产物要落进项目素材目录的那些 kind：没有项目就落不下
ASSET_KINDS = ("image", "image-batch", "audio", "voice")

#: 没给 label 时给用户看的一句名字（任务表里存的是 kind，界面不能显示 kind）
KIND_LABEL = {
    "image": "生图",
    "image-batch": "批量出图",
    "audio": "配音",
    "text": "写文本",
    "voice": "配音",
    "voice-design": "设计音色",
    "voice-fix": "固化音色",
}

MIME_EXT = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "audio/wav": "wav",
    "audio/mpeg": "mp3",
    "audio/mp3": "mp3",
    "audio/ogg": "ogg",
}

#: 任务表里代表「图在这个文件里」的指针前缀（真 base64 太长，不落盘）
REF_MARK = "file:"

PHASE_QUEUED = "排队中"
PHASE_LOADING = "正在装模型"
PHASE_RUNNING = "正在生成"


class HubWatchError(Exception):
    """给路由层直接转成 HTTP 状态码的错。message 会说人话，因为要给用户看。"""

    def __init__(self, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.message = message
        self.status = status


HttpCall = Callable[..., tuple[int, str, bytes]]
SaveAsset = Callable[[str, str, bytes], str]
#: 删掉队列自己落的那份原始产物（前端登记时会另存一份正式素材）
DeleteAsset = Callable[[str, str], None]
#: 本地任务（LOCAL_KINDS）的执行体：kind + body → (content_type, payload)
LocalCall = Callable[[str, dict], tuple[str, bytes]]


def now_ms() -> int:
    return int(time.time() * 1000)


def has_landing_point(job: dict[str, Any]) -> bool:
    """这条任务有没有写明「产物该进哪儿」。

    后端对没给 bind 的任务写的是 `{}` —— 空意图不等于有落点。
    没有落点的任务不该被算作「待登记」，否则清队列时会被永远留着，
    界面也会一直显示一句假的「还没登记进素材库」。
    """
    bind = job.get("bind")
    if not isinstance(bind, dict):
        return False
    return bool(bind.get("one")) or bool(bind.get("byKey"))


def pending_of(job: dict[str, Any]) -> list[str]:
    """还没被登记进素材库的产物（用落盘文件名当标识，跨重启稳定且唯一）。

    登记状态由后端这份记录单点维护：浏览器只是执行写入，哪张写过了、
    哪张还没写，重启 / 多标签页 / 刷新之后看到的都是同一份答案。
    """
    if str(job.get("status") or "") != "done" or job.get("applied"):
        return []
    if not has_landing_point(job):
        return []
    done = {str(f) for f in (job.get("appliedFiles") or []) if isinstance(f, str)}
    pending = [
        str(o.get("filename") or "")
        for o in (job.get("outputs") or [])
        if isinstance(o, dict) and str(o.get("filename") or "") not in done
    ]
    if job.get("result") and not job.get("appliedResult"):
        pending.append("__result__")
    return pending


def needs_apply(job: dict[str, Any]) -> bool:
    """这条任务还要不要浏览器来补一次登记。"""
    return bool(pending_of(job))


def is_active(job: dict[str, Any]) -> bool:
    return str(job.get("status") or "") in ACTIVE_STATUS


def _fifo_key(job: dict[str, Any]) -> tuple[int, str]:
    return (int(job.get("submittedAt") or 0), str(job.get("id") or ""))


def queue_positions(rows: list[dict[str, Any]]) -> dict[str, int]:
    """排队位次（第几条等卡），和 `_take_next` 的取活顺序共用同一个口径。

    踩过的坑：任务表是 `insert(0)` 存的（最新在前），按表里的顺序数位次会和实际
    执行顺序正好相反 —— 界面写「第 3 位」的那条其实下一个就上卡。同毫秒提交时
    用 id 定序，两边同一条 key，至少显示和发生的不会各说各话。
    """
    queued = sorted((j for j in rows if j.get("status") == "queued"), key=_fifo_key)
    return {str(j.get("id")): i + 1 for i, j in enumerate(queued)}


def _short_error(payload: bytes, status: int) -> str:
    """把 hub 的错误响应压成一句能给人看的话。

    聚合服务的错误体里 `error` 是短句、`detail` 才是堆栈；只回 "HTTP 502"
    用户什么也看不出来，整份贴出来又太长。
    """
    text = payload.decode("utf-8", "replace") if payload else ""
    try:
        data = json.loads(text)
    except ValueError:
        return f"HTTP {status}：{text[:200]}"
    if isinstance(data, dict):
        head = str(data.get("error") or "").strip()
        detail = str(data.get("detail") or "").strip()
        if head and detail:
            return f"{head}（{detail[:200]}）"
        if head:
            return head[:300]
    return f"HTTP {status}"


def _ext_of(mime: str, fallback: str = "png") -> str:
    return MIME_EXT.get((mime or "").split(";")[0].strip().lower(), fallback)


# ------------------------------------------------------------------ 参考图外置

def _externalize_refs(value: Any, refs_dir: Path, job_id: str, counter: list[int]) -> Any:
    """把 body 里的 base64 图换成 `file:` 指针，原样写回结构。

    只认「长字符串」：dataURL 和裸 base64 都是几百 KB 起，短串（url、文件名）
    不动它 —— 聚合服务两种都收。
    """
    if isinstance(value, str):
        if len(value) < 4096 or value.startswith(REF_MARK) or value.startswith("http"):
            return value
        counter[0] += 1
        path = refs_dir / f"{job_id}-{counter[0]}.bin"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(value.encode("utf-8"))
        return f"{REF_MARK}{path}"
    if isinstance(value, list):
        return [_externalize_refs(v, refs_dir, job_id, counter) for v in value]
    if isinstance(value, dict):
        return {k: _externalize_refs(v, refs_dir, job_id, counter) for k, v in value.items()}
    return value


def _rehydrate_refs(value: Any) -> Any:
    if isinstance(value, str) and value.startswith(REF_MARK):
        path = Path(value[len(REF_MARK):])
        if not path.is_file():
            raise HubWatchError(f"参考图临时文件没了：{path.name}（后端重启清掉了？重提交一次）", 400)
        return path.read_text(encoding="utf-8")
    if isinstance(value, list):
        return [_rehydrate_refs(v) for v in value]
    if isinstance(value, dict):
        return {k: _rehydrate_refs(v) for k, v in value.items()}
    return value


def _drop_refs(value: Any) -> list[str]:
    """收集任务表里那些 `file:` 指针指向的文件，跑完删掉。"""
    out: list[str] = []
    if isinstance(value, str) and value.startswith(REF_MARK):
        out.append(value[len(REF_MARK):])
    elif isinstance(value, list):
        for v in value:
            out.extend(_drop_refs(v))
    elif isinstance(value, dict):
        for v in value.values():
            out.extend(_drop_refs(v))
    return out


def _count_refs(value: Any) -> int:
    return len(_drop_refs(value))


def _batch_signature(body: dict[str, Any]) -> str:
    """能不能合成同一跑：除 items / 尺寸 / 超时以外的顶层参数要完全一致。

    尺寸故意不算进签名 —— 每个任务的顶层 size 会写进它自己的每一条 item，
    于是不同版式（基模头 / 三视图）照样能在同一次 TE、同一次 DiT 里出完。
    """
    ignored = {"items", "size", "width", "height", "waitSec", "timeoutSec"}
    rest = {k: v for k, v in body.items() if k not in ignored}
    try:
        return json.dumps(rest, sort_keys=True, ensure_ascii=False, default=str)
    except (TypeError, ValueError):
        return ""


# ------------------------------------------------------------------ 队列本体

class HubWatcher:
    """一条 runner 线程按 FIFO 取任务，一次只让一条占着卡。"""

    def __init__(
        self,
        http: HttpCall | None = None,
        path_provider: Callable[[], Path] | None = None,
        save: SaveAsset | None = None,
        refs_provider: Callable[[], Path] | None = None,
        local: LocalCall | None = None,
        delete: DeleteAsset | None = None,
    ) -> None:
        self.http = http
        self.path_provider = path_provider
        self.save = save
        self.refs_provider = refs_provider
        self.local = local
        self.delete = delete
        self.client_id = f"scriptstage-hub-{uuid.uuid4().hex[:8]}"
        self.jobs: list[dict[str, Any]] = []
        self.lock = threading.RLock()
        self.last_error = ""
        self._dirty = False
        self._loaded = False
        self._last_save_at = 0.0
        self._stop = threading.Event()
        self._loop_thread: threading.Thread | None = None
        self._runner_thread: threading.Thread | None = None
        self._guard_thread: threading.Thread | None = None
        self._running_id = ""
        # 单飞标记的「租约」：token + 上卡时刻。看门狗和 runner 收尾都靠它对账，
        # 免得一个迟到的收尾把**下一条**任务的标记清掉，造成两条同时占卡。
        self._running_token = ""
        self._running_since = 0.0
        # 执行体是否真的在跑。看门狗靠它区分「任务慢」和「标记成了幽灵」：
        # 前者必须继续等（单卡），后者几秒内就能安全释放。
        self._in_execute = False
        self._ghost_since = 0.0
        self._stalled = False
        self._recoveries = 0
        self._abandoned = 0
        self._runner_restarts = 0
        self._last_recovery = ""
        self._cancel_requested: set[str] = set()
        # hub 事件的游标：只有 runner 线程读，重启一条任务归零
        self._hub_seq = 0

    # ---------- 生命周期 ----------

    def start(self) -> None:
        with self.lock:
            self._stop.clear()
            self._ensure_threads_locked()

    def stop(self) -> None:
        self._stop.set()
        self._save()

    def _ensure_threads_locked(self) -> None:
        """三条线程互相守护：任意一条意外退出，剩下的那条把它拉回来。

        以前只有 loop + runner 两条，且 `start()` 只看 loop 活着就直接 return：
        runner 一旦被 SystemExit / BaseException 带走，队列就**永远**空转 ——
        接口照样回 200、lastError 一片空白、界面只显示「排队中」。现场那次
        停摆就是这样，快照里 0 条 running、2 条 queued、没有任何错误。

        重建 runner 前必须先释放它留下的单飞标记，并把它手上那条任务重新排队：
        线程没了，执行体也随它消失了，这时候放下一心上卡是安全的。
        """
        if not (self._loop_thread and self._loop_thread.is_alive()):
            self._loop_thread = threading.Thread(target=self._loop, name="hub-watch", daemon=True)
            self._loop_thread.start()
        if not (self._runner_thread and self._runner_thread.is_alive()):
            if self._runner_thread is not None and self._running_id:
                job = self._find(self._running_id)
                self._recover_locked(
                    "执行线程意外退出，已释放它留下的单飞标记", requeue=job
                )
            self._runner_thread = threading.Thread(
                target=self._runner, name="hub-runner", daemon=True
            )
            self._runner_thread.start()
            self._runner_restarts += 1
        if not (self._guard_thread and self._guard_thread.is_alive()):
            self._guard_thread = threading.Thread(
                target=self._guard, name="hub-guard", daemon=True
            )
            self._guard_thread.start()

    def _guard(self) -> None:
        """极简守护：只检查线程还在不在，别的一律交给 _loop / _watchdog。

        自己不碰任务表、不发 HTTP、不写盘 —— 这段代码能抛的异常越少，
        「守护者自己先死了」的概率就越低。
        """
        while not self._stop.is_set():
            try:
                with self.lock:
                    self._ensure_threads_locked()
            except BaseException as exc:  # noqa: BLE001
                self.last_error = f"守护线程异常：{type(exc).__name__}: {exc}"
            self._stop.wait(GUARD_TICK_SEC)

    def path(self) -> Path | None:
        if not self.path_provider:
            return None
        try:
            return self.path_provider()
        except Exception:  # noqa: BLE001 —— 没接数据目录时不该把队列带崩
            return None

    def refs_dir(self) -> Path | None:
        if not self.refs_provider:
            return None
        try:
            return self.refs_provider()
        except Exception:  # noqa: BLE001
            return None

    def _loop(self) -> None:
        while not self._stop.wait(TICK_SEC):
            try:
                # 与 guard 互为备份：guard 死了这里能复活它，反之亦然。
                with self.lock:
                    self._ensure_threads_locked()
                self._tick_phase()
                self._watchdog()
                if self._dirty and time.time() - self._last_save_at >= 1.0:
                    self._save()
            except Exception as exc:  # noqa: BLE001 —— 记账线程绝不能因为一次抖动就死掉
                self.last_error = f"{type(exc).__name__}: {exc}"
            except BaseException as exc:  # noqa: BLE001
                self.last_error = f"记账线程异常：{type(exc).__name__}: {exc}"

    def _runner(self) -> None:
        while not self._stop.is_set():
            try:
                ran = self._run_one()
            except Exception as exc:  # noqa: BLE001
                # 队列线程一旦抛出去就永久死了，而接口还在正常回 200 ——
                # 用户看到的是"任务一直排队"，日志里什么都没有。这里兜住，
                # 歇一拍继续，至少不会整条队列停摆。
                self.last_error = f"{type(exc).__name__}: {exc}"
                ran = False
            except BaseException as exc:  # noqa: BLE001
                # SystemExit / KeyboardInterrupt 不继承 Exception。少了这一层，
                # 某次执行体里一句 sys.exit() 就能把整条 runner 悄悄带走。
                self.last_error = f"执行线程被 {type(exc).__name__} 打断：{exc}"
                ran = False
            if not ran:
                self._stop.wait(TICK_SEC)

    def _run_one(self) -> bool:
        """取一条跑到收尾；没有可跑的直接返回 False。

        单独成一步（而不是埋在循环里）：取消时不落盘、错误要写进 `error`、
        临时参考图要删 —— 这些收尾只在这一条路上，测试驱动的也得是同一条。
        """
        try:
            job = self._take_next()
        except Exception as exc:  # noqa: BLE001
            self.last_error = f"取任务失败：{type(exc).__name__}: {exc}"
            return False
        if job is None:
            return False
        with self.lock:
            token = self._running_token
            self._in_execute = True
            self._ghost_since = 0.0
        try:
            self._execute(job)
        except HubWatchError as exc:
            self._fail(job, exc.message)
        except Exception as exc:  # noqa: BLE001
            self._fail(job, f"{type(exc).__name__}: {exc}")
        except BaseException as exc:  # noqa: BLE001
            # 执行体里冒出 SystemExit / KeyboardInterrupt 时，也必须给这条任务
            # 一个终态：否则它永远停在 running，浏览器那个 await 一直挂着，
            # 界面看起来就是「生成卡死了」。收尾之后让 _runner 继续下一轮。
            self._fail(job, f"执行被 {type(exc).__name__} 打断：{exc}")
        finally:
            self._finish_run(token, job)
        return True

    def _finish_run(self, token: str, job: dict[str, Any]) -> None:
        """一条执行体真正结束了，才允许放下一心上卡。

        用 token 对账是硬要求：看门狗可能已经因为「线程死了」释放过标记、
        新 runner 也取了新任务，这时候一个迟到的收尾不能把新任务的标记清掉。
        """
        with self.lock:
            self._in_execute = False
            self._ghost_since = 0.0
            if self._running_token == token:
                self._running_id = ""
                self._running_token = ""
                self._running_since = 0.0
                self._stalled = False
                # 归零是必要的：hub 重启后事件 seq 从 1 重新计数，留着旧游标
                # 会把新事件全过滤掉。历史重放由 _tick_phase 按时间戳挡掉。
                self._hub_seq = 0
        self._cleanup_refs(job)

    def _take_next(self) -> dict[str, Any] | None:
        """FIFO：最早提交的那条先上卡。"""
        with self.lock:
            if self._running_id:
                cur = self._find(self._running_id)
                if cur is None or cur.get("status") != "running":
                    # 单飞标记指向一条已经收尾 / 已被清掉的任务：以前会一直
                    # return None，队列从此再也不取活。就地清掉继续取。
                    self._recover_locked(
                        f"单飞标记 {self._running_id[:10]} 指向的任务已不在运行"
                    )
                else:
                    return None
            queued = [j for j in self.jobs if j.get("status") == "queued"]
            if not queued:
                return None
            job = min(queued, key=_fifo_key)
            job["status"] = "running"
            job["startedAt"] = now_ms()
            # 老版本写下的任务行没有 progress（字段后来才加）。直接下标会
            # KeyError，而这里在锁内、又在取消/完成之外 —— 抛出去就把整条
            # 队列线程带走了，之后所有任务永远停在 queued。补齐即可。
            progress = job.get("progress")
            if not isinstance(progress, dict):
                progress = {}
                job["progress"] = progress
            progress["phaseLabel"] = PHASE_RUNNING
            self._running_id = str(job["id"])
            self._running_token = uuid.uuid4().hex[:10]
            self._running_since = time.monotonic()
            self._in_execute = False
            self._ghost_since = 0.0
            self._stalled = False
            self.mark_dirty()
            return job

    # ---------- 看门狗 ----------

    def _watchdog(self) -> None:
        """每拍对一次账：标记是不是幽灵、执行体是不是超时没回来。

        分三种情况，判据是「有没有执行体真的在跑」：
          * 标记指向一条不在 running 的任务 → 立刻释放；
          * 标记还在、但没有执行体 → 3 秒后释放并把任务重新排队（卡是空的，安全）；
          * 执行体确实在跑 → 超过时限只标 stalled + 写清原因，**不放行下一条**。
        铁律是单卡：宁可明说「这一跑卡住了」，也不能让两条任务同时上卡。
        等执行体自己返回、_finish_run 清标记，队列自然继续。
        """
        with self.lock:
            rid = self._running_id
            if not rid:
                self._stalled = False
                return
            job = self._find(rid)
            if job is None or job.get("status") != "running":
                self._recover_locked(f"看门狗发现单飞标记指向幽灵任务 {rid[:10]}")
                return
            if not self._in_execute:
                # 卡上空着、标记却还挂着：上一次收尾没走完留下的残留。
                # 这跟「任务慢」是两回事 —— 没有执行体，放行完全安全。
                # 只给 3 秒，避开 _take_next → _execute 之间那几毫秒的窗口。
                now = time.monotonic()
                if not self._ghost_since:
                    self._ghost_since = now
                    return
                if now - self._ghost_since <= GHOST_GRACE_SEC:
                    return
                self._recover_locked(
                    "有单飞标记但没有执行体在跑（残留标记）", requeue=job
                )
                return
            self._ghost_since = 0.0
            age = time.monotonic() - self._running_since if self._running_since else 0.0
            kind = str(job.get("kind") or "")
            limit = float(job.get("timeoutSec") or KIND_TIMEOUT.get(kind, 300.0))
            if age <= limit + WATCHDOG_GRACE_SEC:
                return
            if age > limit + WATCHDOG_GRACE_SEC + WATCHDOG_HARD_SEC:
                # 最后一层：等也等过了，执行体仍然没有任何回应。这一跑按失败
                # 结清并释放标记，队列继续 —— 不重排，因为它极可能再卡一次。
                job["status"] = "error"
                job["endedAt"] = now_ms()
                job["abandoned"] = True
                job["error"] = (
                    f"这一跑已 {age:.0f}s 没有任何回应，判定僵死并放弃；"
                    "队列已继续下一条。检查聚合服务后重提交一次"
                )
                progress = job.get("progress")
                if not isinstance(progress, dict):
                    progress = {}
                    job["progress"] = progress
                progress["phaseLabel"] = "失败"
                progress["updatedAt"] = now_ms()
                self._log(job, "error", job["error"])
                self._abandoned += 1
                self._recover_locked(
                    f"执行体 {age:.0f}s 无回应，放弃这一跑让队列继续"
                )
                # _recover_locked 会清 lastError（自愈后不该挂红字），但这一次
                # 是真失败，得让界面上看得见。
                self.last_error = f"「{job.get('label') or rid[:10]}」{job['error']}"
                return
            if self._stalled:
                return  # 已经报过一次，别每 0.5s 刷一条日志
            self._stalled = True
            text = (
                f"「{job.get('label') or rid[:10]}」已跑 {age:.0f}s，超过时限 "
                f"{limit:.0f}s 仍未返回。为避免两条任务同时占卡，队列暂不放行下一条；"
                "请查看聚合服务 /v1/status，必要时重启后端"
            )
            self.last_error = text
            self._log(job, "warn", text)
            self.mark_dirty()

    def _recover_locked(
        self, reason: str, requeue: dict[str, Any] | None = None
    ) -> None:
        """释放单飞标记，必要时把被打断的任务重新排队（调用方持锁）。"""
        rid = self._running_id
        self._running_id = ""
        self._running_token = ""
        self._running_since = 0.0
        self._in_execute = False
        self._ghost_since = 0.0
        self._hub_seq = 0
        self._stalled = False
        self._recoveries += 1
        self._last_recovery = f"{time.strftime('%H:%M:%S')} · {reason}"
        self.last_error = ""  # 已经自愈，别让界面一直挂着旧的红字
        if requeue is not None and requeue.get("status") == "running":
            self._requeue_or_fail_locked(requeue, reason)
        # 合并跑的跟随者：领队都被放弃了，不能让它们永远挂在 running 等人收尾
        for peer in self.jobs:
            if (
                rid
                and peer.get("mergedInto") == rid
                and peer.get("status") == "running"
                and peer is not requeue
            ):
                peer.pop("mergedInto", None)
                self._requeue_or_fail_locked(peer, reason)
        self.mark_dirty()

    def _requeue_or_fail_locked(self, job: dict[str, Any], reason: str) -> None:
        """执行线程没了 = 执行体也没了，这一条可以安全地再跑一次。

        带次数上限：如果同一条任务每次都把线程拖死，重排两次后就明确标错，
        别做成无限重跑的死循环。
        """
        attempts = int(job.get("requeueCount") or 0) + 1
        job["requeueCount"] = attempts
        progress = job.get("progress")
        if not isinstance(progress, dict):
            progress = {}
            job["progress"] = progress
        if attempts > MAX_AUTO_REQUEUE:
            job["status"] = "error"
            job["error"] = "多次意外中断，已停止自动重排；检查聚合服务后重提交一次"
            job["endedAt"] = now_ms()
            progress["phaseLabel"] = "失败"
            self._log(job, "error", job["error"])
            return
        job["status"] = "queued"
        job["startedAt"] = None
        job["endedAt"] = None
        progress["phaseLabel"] = PHASE_QUEUED
        self._log(job, "warn", f"队列自愈：{reason}，自动重新排队（{attempts}/{MAX_AUTO_REQUEUE}）")
        self.mark_dirty()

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
        if not isinstance(rows, list):
            return
        with self.lock:
            self.jobs = [j for j in rows if isinstance(j, dict)]
            for j in self.jobs:
                # 老版本任务只有 applied 一个布尔。已经打过勾的，把所有产物
                # 一并算作登记过 —— 否则重启后会当成「还没入库」再写一遍素材。
                files = [
                    str(o.get("filename") or "")
                    for o in (j.get("outputs") or [])
                    if isinstance(o, dict)
                ]
                if j.get("applied"):
                    j["appliedFiles"] = files
                    j["appliedResult"] = bool(j.get("result"))
                else:
                    j.setdefault("appliedFiles", [])
                    j.setdefault("appliedResult", False)
                # 进程被打断时正在跑的那条：旧进程已经没了，执行体不可能还占着卡，
                # 所以自动重新排队，而不是标个 error 让人手动重提交 —— 以前这么
                # 做，284 段翻译一旦重启就得从头点一遍，界面还一直停在「正在生成」。
                if j.get("status") == "running":
                    self._requeue_or_fail_locked(j, "后端重启打断了这一跑")
                # 排队中的留着：重启前没轮到它，卡上什么都没发生，接着跑是对的。

    def _save(self) -> None:
        path = self.path()
        if not path:
            return
        self._last_save_at = time.time()
        with self.lock:
            # 不再在这里按 JOB_KEEP 截一刀：截断统一由 _trim 做，它会保住
            # 「跑完了但还没登记」的任务。落盘少一条 = 那份产物永远没人认领。
            snapshot = copy.deepcopy(self.jobs)
        try:
            _atomic_write_json(path, {"jobs": snapshot})
            self._dirty = False
        except OSError:
            self._dirty = True

    def mark_dirty(self) -> None:
        self._dirty = True

    def _drop_outputs(self, job: dict[str, Any]) -> None:
        """任务记录要被清掉时，顺手删掉它落的那份 hub-* 原始产物。

        前端登记成正式素材时会另传一份文件，所以已登记的任务这里删掉的是
        重复的那一份。没登记过的不删 —— 字节还在盘上，人还能手工救回来。
        """
        if not self.delete or not job.get("applied"):
            return
        pid = str(job.get("projectId") or "")
        prefix = f"hub-{job.get('id')}-"
        if not pid:
            return
        for o in job.get("outputs") or []:
            if not isinstance(o, dict):
                continue
            name = str(o.get("filename") or "")
            if name.startswith(prefix):
                try:
                    self.delete(pid, name)
                except OSError:
                    pass

    def _trim(self) -> None:
        """把队列压回 JOB_KEEP 条，但绝不丢掉**还在跑**和**还没登记**的任务。

        从最旧的、已经收尾且已登记的记录开始丢。

        为什么运行中也要保护：``pending_of()`` 对 queued/running 返回空（还没有
        产物可登记），只看 ``needs_apply`` 的话，队列一满 60 条就会把正在上卡的
        那条一起挤出任务表 —— 它跑完后连"我跑完了"都没地方写，前端永远等不到。
        """
        if len(self.jobs) <= JOB_KEEP:
            return
        protected = [j for j in self.jobs if is_active(j) or needs_apply(j)]
        rest = [j for j in self.jobs if not (is_active(j) or needs_apply(j))]
        while len(protected) + len(rest) > JOB_KEEP and rest:
            self._drop_outputs(rest.pop())
        # 列表原本是「新 → 旧」，保住老任务不能把这顺序弄反
        self.jobs = sorted(
            protected + rest,
            key=lambda j: int(j.get("submittedAt") or 0),
            reverse=True,
        )

    # ---------- 查询 ----------

    def list_jobs(self, episode_id: str = "") -> list[dict[str, Any]]:
        if not self._loaded:
            self.load()
        with self.lock:
            rows = copy.deepcopy(self.jobs)
            running = self._running_id
        # 排队位置是算出来的（表里不存）：第几条等卡，用户最关心这个数
        order = queue_positions(rows)
        for j in rows:
            j["queuePosition"] = 0 if str(j.get("id")) == running else order.get(str(j.get("id")), 0)
        if episode_id:
            rows = [j for j in rows if str(j.get("episodeId") or "") == episode_id]
        return rows

    def get(self, job_id: str) -> dict[str, Any] | None:
        for j in self.list_jobs():
            if j.get("id") == job_id:
                return j
        return None

    def status(self) -> dict[str, Any]:
        with self.lock:
            active = [j for j in self.jobs if is_active(j)]
            running = next((j for j in active if j.get("status") == "running"), None)
            pending = sum(1 for j in active if j.get("status") == "queued")
            runner_alive = bool(self._runner_thread and self._runner_thread.is_alive())
            loop_alive = bool(self._loop_thread and self._loop_thread.is_alive())
            guard_alive = bool(self._guard_thread and self._guard_thread.is_alive())
            age = time.monotonic() - self._running_since if self._running_since else 0.0
            limit = float(
                (running or {}).get("timeoutSec")
                or KIND_TIMEOUT.get(str((running or {}).get("kind") or ""), 300.0)
            )
            stalled = self._stalled
            recoveries = self._recoveries
            abandoned = self._abandoned
            runner_restarts = self._runner_restarts
            last_recovery = self._last_recovery
            last_error = self.last_error
        return {
            "ok": True,
            "singleFlight": True,
            "clientId": self.client_id,
            "running": (running or {}).get("id") or "",
            "runningLabel": (running or {}).get("label") or "",
            "runningKind": (running or {}).get("kind") or "",
            "hubBase": (running or {}).get("hubBase") or "",
            "phaseLabel": ((running or {}).get("progress") or {}).get("phaseLabel") or "",
            "pending": pending,
            "active": len(active),
            "total": len(self.jobs),
            "lastError": last_error,
            # 下面几个是「队列还活着吗」的答案。以前停摆时这些全是空的，
            # 接口回 200、界面只显示排队中，连排查都无从下手。
            "runnerAlive": runner_alive,
            "loopAlive": loop_alive,
            "guardAlive": guard_alive,
            "runningAgeSec": round(age, 1),
            "runningTimeoutSec": limit,
            "stalled": stalled,
            "recoveries": recoveries,
            "abandoned": abandoned,
            "runnerRestarts": runner_restarts,
            "lastRecovery": last_recovery,
        }

    def _find(self, job_id: str) -> dict[str, Any] | None:
        with self.lock:
            for j in self.jobs:
                if j.get("id") == job_id:
                    return j
        return None

    # ---------- 下单 ----------

    def submit(self, meta: dict[str, Any]) -> dict[str, Any]:
        """把一次模型调用挂进队列，立刻返回任务（不等它跑完）。

        `body` 就是原来浏览器要直发给 hub 的那份 —— 后端不重新拼参数，
        免得「前端一套口径、后端一套口径」对不上（比如带图就是编辑这件事）。

        本地任务（LOCAL_KINDS，音色那三种）反过来：body 是给 `voice.py` 的入参，
        所以不要求 hubBase/path，改要求业务字段齐（缺音色包这种错要在下单时就响）。
        """
        kind = str(meta.get("kind") or "").strip()
        if kind not in KINDS:
            raise HubWatchError(f"不认识的任务类型：{kind or '（空）'}", 400)
        is_local = kind in LOCAL_KINDS
        if not is_local and self.http is None:
            raise HubWatchError("队列没接上聚合服务转发", 500)
        if is_local and self.local is None:
            raise HubWatchError("队列没接上音色服务", 500)
        hub_base = str(meta.get("hubBase") or "").strip()
        path = str(meta.get("path") or "").strip()
        body = meta.get("body")
        # 本地任务允许带 hubBase：只用来轮 /v1/events 拿「装模型 / 模型就位」那句进度
        if not is_local and not hub_base:
            raise HubWatchError("缺少聚合服务地址", 400)
        if not is_local and not path.startswith("/"):
            raise HubWatchError("缺少请求路径（要以 / 开头）", 400)
        if not isinstance(body, dict) or not body:
            raise HubWatchError("缺少请求内容", 400)
        if is_local:
            for field in LOCAL_REQUIRED[kind]:
                if not str(body.get(field) or "").strip():
                    raise HubWatchError(f"缺少{LOCAL_FIELD_LABEL.get(field, field)}，这一跑没法开始", 400)
        project_id = str(meta.get("projectId") or "").strip()
        if kind in ASSET_KINDS and not project_id:
            # 这几类要落盘成素材，没有项目就没地方放
            raise HubWatchError("缺少项目 id，产物没地方存", 400)
        if kind in ASSET_KINDS and self.save is None:
            raise HubWatchError("队列没接上素材写入", 500)

        job_id = uuid.uuid4().hex[:10]
        refs = self.refs_dir()
        counter = [0]
        if refs is not None:
            stored = _externalize_refs(body, refs, job_id, counter)
        else:
            # 没给临时目录（比如测试里根本没图）：原样存，任务表会变大但有比没有强
            stored = copy.deepcopy(body)

        job: dict[str, Any] = {
            "id": job_id,
            "kind": kind,
            "label": str(meta.get("label") or KIND_LABEL.get(kind, kind)),
            "hubBase": hub_base,
            "path": path,
            "body": stored,
            "refCount": _count_refs(stored),
            "projectId": project_id,
            "episodeId": str(meta.get("episodeId") or ""),
            "episodeName": str(meta.get("episodeName") or ""),
            "bind": meta.get("bind") if isinstance(meta.get("bind"), dict) else {},
            "status": "queued",
            "error": "",
            "outputs": [],
            "text": "",
            # 本地音色任务（设计 / 固化）的产物就是那份 JSON 元数据，不是文件
            "result": None,
            # 登记进度记在后端而不是浏览器本地：换标签页、清 localStorage
            # 都不该让同一张图再进一次素材库。逐个产物打卡（不是整条布尔），
            # 批量里有一张失败时只重试那一张，成功的不会重跑出重复素材。
            "appliedFiles": [],
            "appliedResult": False,
            "applied": False,
            "appliedAt": None,
            "progress": {"phaseLabel": PHASE_QUEUED, "updatedAt": 0},
            "logs": [],
            "submittedAt": now_ms(),
            "startedAt": None,
            "endedAt": None,
            "ms": 0,
            "timeoutSec": float(meta.get("timeoutSec") or KIND_TIMEOUT[kind]),
        }
        for line in meta.get("logs") or []:
            if isinstance(line, str) and line:
                self._log(job, "info", line)
        self._log(job, "info", f"排队中 · {job['label']}" + (f"（带 {job['refCount']} 张参考图）" if job["refCount"] else ""))
        with self.lock:
            self.jobs.insert(0, job)
            self._trim()
            self.mark_dirty()
            created = copy.deepcopy(job)
            # 下单那一刻就回排位：等前端下一轮轮询才补上，界面会先显示「排队中」空着，
            # 一次提交十几张时看着像没进队列。位次不落盘（它是算出来的）。
            created["queuePosition"] = queue_positions(self.jobs).get(job_id, 0)
        return created

    # ---------- 干预 ----------

    def cancel(self, job_id: str) -> dict[str, Any]:
        """排队里的直接取消；已经上卡的只能等它跑完再丢结果。

        hub 没有「取消某一次调用」的接口（`/v1/unload` 撤的是模型，会把别人的
        活也打断），所以这里不假装能立刻停下。
        """
        job = self._find(job_id)
        if not job:
            raise HubWatchError("没有这条任务", 404)
        if not is_active(job):
            raise HubWatchError("这一跑已经结束了", 400)
        with self.lock:
            # 合并跑的跟随者也是「已经上卡」，只是单飞标记挂在领队身上：
            # 它同样停不下来，得等这一跑回来再把它那几张丢掉。
            running = self._running_id == job_id or bool(job.get("mergedInto"))
            if running:
                self._cancel_requested.add(job_id)
                self._log(job, "warn", "已请求取消：卡上的这一跑停不下来，跑完就把结果丢掉")
                self.mark_dirty()
                return copy.deepcopy(job)
            job["status"] = "cancelled"
            job["endedAt"] = now_ms()
            progress = job.get("progress")
            if not isinstance(progress, dict):
                progress = {}
                job["progress"] = progress
            progress["phaseLabel"] = "已取消"
            self._log(job, "warn", "排队时取消")
            # 取消一条状态为 running、但单飞标记已经不在它身上的任务时，
            # 顺手把残留标记清掉 —— 否则接下来谁都上不了卡。
            if self._running_id:
                cur = self._find(self._running_id)
                if cur is None or cur.get("status") != "running":
                    self._recover_locked("取消时发现残留的单飞标记")
            self.mark_dirty()
            return copy.deepcopy(job)

    def mark_applied(
        self,
        job_id: str,
        files: list[str] | None = None,
        result: bool = False,
    ) -> dict[str, Any]:
        """前端每登记成功一份产物就回来打一次勾，后端累计到全部完成才置 applied。

        「哪张写过了」由后端单点说了算，浏览器只是执行写入：批量里第 3 张
        失败时只重试第 3 张；刷新、换标签页、后端重启之后看到的都是同一份进度，
        不会出现「一个都没写却显示已登记」或者「重跑出一堆重复素材」。

        files=None 是老接口：整条一次性打勾（兼容旧前端与现有调用）。
        """
        job = self._find(job_id)
        if not job:
            raise HubWatchError("没有这条任务", 404)
        if job.get("status") != "done":
            raise HubWatchError("这一跑还没有产物可登记", 400)
        job.setdefault("appliedFiles", [])
        job.setdefault("appliedResult", False)
        if files is None:
            job["appliedFiles"] = [
                str(o.get("filename") or "")
                for o in (job.get("outputs") or [])
                if isinstance(o, dict)
            ]
            if job.get("result"):
                job["appliedResult"] = True
        else:
            done = {str(f) for f in job["appliedFiles"] if isinstance(f, str)}
            known = {
                str(o.get("filename") or "")
                for o in (job.get("outputs") or [])
                if isinstance(o, dict)
            }
            # 只认这条任务自己的产物，别让一次误报把进度写成别的任务的文件
            done.update(str(f) for f in files if isinstance(f, str) and f in known)
            job["appliedFiles"] = sorted(done)
            if result and job.get("result"):
                job["appliedResult"] = True
        pending = pending_of(job)
        if not pending and not job.get("applied"):
            job["applied"] = True
            job["appliedAt"] = now_ms()
            self._log(job, "info", "已登记进素材库")
        elif pending:
            self._log(job, "info", f"登记中 · 还有 {len(pending)} 份产物待入库")
        # 登记进度不能等 1 秒节流窗口：前端写完素材到打勾之间进程崩了，
        # 重启后会拿旧进度把同一张图再写一次。这一步直接落盘。
        self._save()
        return copy.deepcopy(job)

    def forget(self, job_id: str) -> None:
        with self.lock:
            job = self._find(job_id)
            if job and is_active(job):
                raise HubWatchError("这一跑还在进行，先取消再去掉", 400)
            if job:
                self._drop_outputs(job)
            self.jobs = [j for j in self.jobs if j.get("id") != job_id]
            self.mark_dirty()

    def clear_finished(self) -> int:
        """清掉已结束的，但「跑完了还没登记」的任务必须留着。

        任务记录是那份产物唯一的归属说明：清掉它，盘上的图就再也没人
        知道该写回哪个主体/哪一拍 —— 只能永远当孤儿躺着。
        """
        with self.lock:
            before = len(self.jobs)
            kept: list[dict[str, Any]] = []
            for job in self.jobs:
                if is_active(job) or needs_apply(job):
                    kept.append(job)
                    continue
                self._drop_outputs(job)
            self.jobs = kept
            self.mark_dirty()
            return before - len(self.jobs)

    # ---------- 执行 ----------

    def _execute(self, job: dict[str, Any]) -> None:
        kind = str(job["kind"])
        if kind in LOCAL_KINDS:
            self._execute_local(job, kind)
            return
        # 排队里还有别的批量出图？合成一次请求再上卡。分开跑 = 每批都要把
        # TE（CLIP）和 DiT（UNet）互相挤下卡再装回来，那是把装卸成本乘以批数。
        # 合并后仍是单飞一条、同一张卡：全部 prompt 统一编码 → 全部图统一采样。
        if kind == "image-batch":
            peers = self._batch_peers(job)
            if len(peers) > 1:
                self._execute_merged_images(peers)
                return
        assert self.http is not None
        body = _rehydrate_refs(job["body"])
        path = str(job["path"])
        timeout = float(job.get("timeoutSec") or KIND_TIMEOUT[kind])
        self._log(job, "info", f"上卡 · {job['label']}")
        status, content_type, payload = self.http(
            str(job["hubBase"]), "POST", path, body=body, timeout=timeout
        )
        if str(job["id"]) in self._cancel_requested:
            # 卡上的这一跑停不下来，但结果连解析都不做、一个文件都不写 ——
            # 否则用户取消完，素材目录里悄悄多出一张没人认领的图。
            self._settle(job, "done")
            return
        if not 200 <= status < 400:
            raise HubWatchError(_short_error(payload, status), 502)
        if kind == "text":
            self._finish_text(job, payload)
            return
        if kind == "audio":
            self._finish_audio(job, content_type, payload)
            return
        self._finish_images(job, payload)

    # ---------- 批量任务合并（统一 TE → 统一 DiT） ----------

    def _batch_peers(self, leader: dict[str, Any]) -> list[dict[str, Any]]:
        """找出能和领队合成一次请求的、还排在队里的批量出图任务。

        只挑「同一台聚合服务、同一条路径、同样的模型/工作流参数」；尺寸不设限
        （逐条尺寸会随 item 带过去）。被取消过的不并 —— 它马上就该被丢掉。
        """
        body = leader.get("body")
        sig = _batch_signature(body) if isinstance(body, dict) else ""
        if not sig:
            return [leader]
        out: list[dict[str, Any]] = [leader]
        total = len(body.get("items") or []) if isinstance(body, dict) else 0
        with self.lock:
            for j in self.jobs:
                if j is leader or j.get("status") != "queued":
                    continue
                if str(j.get("kind")) != "image-batch":
                    continue
                if str(j.get("hubBase")) != str(leader.get("hubBase")):
                    continue
                if str(j.get("path")) != str(leader.get("path")):
                    continue
                if str(j.get("id")) in self._cancel_requested:
                    continue
                other = j.get("body")
                if not isinstance(other, dict) or not isinstance(other.get("items"), list):
                    continue
                if _batch_signature(other) != sig:
                    continue
                n = len(other["items"])
                if total + n > MAX_MERGED_BATCH_ITEMS:
                    continue
                out.append(j)
                total += n
                if len(out) >= MAX_MERGED_BATCH_JOBS:
                    break
        return out

    def _execute_merged_images(self, peers: list[dict[str, Any]]) -> None:
        """把几条批量任务合成一次 POST，回来按 key 前缀分给各自的任务行。

        产物仍然各自写各自的项目目录、各自按原来的 bind 落库；合并只发生在
        「上卡那一次」。任一条在跑的过程中被取消，就只丢它那几张，不写盘。
        """
        leader = peers[0]
        self._log(leader, "info", f"合并 {len(peers)} 个批量任务上卡 · 统一 TE 再统一 DiT")
        tags: list[str] = []
        try:
            bodies: list[dict[str, Any]] = []
            items: list[dict[str, Any]] = []
            for i, j in enumerate(peers):
                body = _rehydrate_refs(j.get("body"))
                if not isinstance(body, dict) or not isinstance(body.get("items"), list):
                    raise HubWatchError(f"批量任务的请求体不对：{j.get('label')}", 400)
                # 每个任务原本的顶层尺寸写进它自己的每一条：合并后不能被领队盖掉
                fallback = {
                    k: body[k]
                    for k in ("size", "width", "height")
                    if body.get(k) is not None
                }
                tag = f"m{i}~"  # `~` 在 Windows 文件名里合法（key 会进产物名）
                tags.append(tag)
                for raw in body["items"]:
                    row = dict(raw) if isinstance(raw, dict) else {"key": str(raw)}
                    for k, v in fallback.items():
                        if row.get(k) is None:
                            row[k] = v
                    row["key"] = tag + str(row.get("key") or "")
                    items.append(row)
                bodies.append(body)
                if i:
                    # 跟随者也标 running：单飞标记只认领队，得靠这个状态让
                    # _take_next 别把还没收尾的它们又取一遍。
                    j["mergedInto"] = str(leader["id"])
                    j["status"] = "running"
                    j["startedAt"] = now_ms()
                    progress = j.get("progress")
                    if not isinstance(progress, dict):
                        progress = {}
                        j["progress"] = progress
                    progress["phaseLabel"] = PHASE_RUNNING
                    self._log(j, "info", "并入同一跑（统一编码 / 统一采样）")

            merged = dict(bodies[0])
            merged["items"] = items
            merged["waitSec"] = max(
                float(bodies[0].get("waitSec") or 0.0),
                120.0 * len(items) + 300.0,
            )
            n_all = len(items)
            status, _content_type, payload = self.http(
                str(leader["hubBase"]),
                "POST",
                str(leader["path"]),
                body=merged,
                timeout=max(KIND_TIMEOUT["image-batch"], 120.0 * n_all + 300.0),
            )
            if not 200 <= status < 400:
                raise HubWatchError(_short_error(payload, status), 502)
            data = json.loads(payload.decode("utf-8", "replace")) if payload else {}
            rows = data.get("data") if isinstance(data.get("data"), list) else []
            if not rows:
                raise HubWatchError("服务没返回任何一张图", 502)
            for i, j in enumerate(peers):
                if j.get("status") == "cancelled":
                    continue
                if str(j["id"]) in self._cancel_requested:
                    self._settle(j, "done")
                    continue
                mine: list[dict[str, Any]] = []
                for row in rows:
                    if not isinstance(row, dict):
                        continue
                    key = str(row.get("key") or "")
                    if key.startswith(tags[i]):
                        part = dict(row)
                        part["key"] = key[len(tags[i]):]
                        mine.append(part)
                if not mine:
                    self._settle(j, "error", error="合并出图后没拿回这一组的图")
                    continue
                self._finish_images_rows(j, mine, data.get("meta"))
        except HubWatchError as exc:
            message = f"批量合并这一跑失败：{exc.message}"
            for j in peers:
                if j.get("status") in ("done", "error", "cancelled"):
                    continue
                self._settle(j, "error", error=message)
        except Exception as exc:  # noqa: BLE001 —— 一条都不能留在 running
            message = f"批量合并这一跑失败：{type(exc).__name__}: {exc}"
            for j in peers:
                if j.get("status") in ("done", "error", "cancelled"):
                    continue
                self._settle(j, "error", error=message)
        finally:
            # 每条任务的 file: 指针都要清；领队那份 _finish_run 还会再清一遍，无妨
            for j in peers:
                self._cleanup_refs(j)

    def _execute_local(self, job: dict[str, Any], kind: str) -> None:
        """音色那三种由后端本地干活的任务。

        和 HTTP 那一条共用 `_finish_audio` / 取消判断：语音合成一样占卡，
        跑完那一刻用户也可能已经按了取消 —— 收尾只该有一套。
        """
        assert self.local is not None
        self._log(job, "info", f"上卡 · {job['label']}")
        content_type, payload = self.local(kind, _rehydrate_refs(job["body"]))
        if str(job["id"]) in self._cancel_requested:
            self._settle(job, "done")
            return
        if kind == "voice":
            self._finish_audio(job, content_type, payload)
            return
        self._finish_meta(job, payload)

    def _finish_meta(self, job: dict[str, Any], payload: bytes) -> None:
        """设计 / 固化音色：产物是那份 JSON（音色文件在 C:/s2/voices 下，不进素材库）。

        必须存进任务行而不是留在浏览器的那次 await —— 面板一关，候选就该没了，
        而这一跑其实已经花掉两分钟把文件写在盘上。
        """
        try:
            data = json.loads(payload.decode("utf-8", "replace")) if payload else {}
        except ValueError:
            raise HubWatchError("音色服务返回的不是 JSON，读不回结果", 502) from None
        if not isinstance(data, dict) or not data:
            raise HubWatchError("音色服务没返回结果", 502)
        job["result"] = data
        self._settle(job, "done")

    def _finish_images(self, job: dict[str, Any], payload: bytes) -> None:
        try:
            data = json.loads(payload.decode("utf-8", "replace")) if payload else {}
        except ValueError:
            raise HubWatchError("出图响应不是 JSON，收不到图", 502) from None
        rows = data.get("data") if isinstance(data.get("data"), list) else []
        if not rows:
            raise HubWatchError("服务没返回任何一张图", 502)
        self._finish_images_rows(job, rows, data.get("meta"))

    def _finish_images_rows(
        self, job: dict[str, Any], rows: list[dict[str, Any]], meta: Any = None
    ) -> None:
        """单跑和合并跑共用的收尾：写盘 + 结清这一条任务。"""
        outputs = self._save_outputs(job, rows)
        if not outputs:
            raise HubWatchError("返回的图里一张都没解出字节", 502)
        self._settle(job, "done", outputs=outputs, extra=meta)

    def _finish_audio(self, job: dict[str, Any], content_type: str, payload: bytes) -> None:
        if len(payload) < 1024:
            raise HubWatchError(f"返回的内容不像音频（{len(payload)} 字节）", 502)
        mime = (content_type or "audio/wav").split(";")[0].strip()
        outputs = self._save_outputs(job, [{"raw": payload, "mime": mime}])
        if not outputs:
            raise HubWatchError("音频存不下来", 502)
        self._settle(job, "done", outputs=outputs)

    def _finish_text(self, job: dict[str, Any], payload: bytes) -> None:
        try:
            data = json.loads(payload.decode("utf-8", "replace")) if payload else {}
        except ValueError:
            raise HubWatchError("文本响应不是 JSON", 502) from None
        choices = data.get("choices") if isinstance(data.get("choices"), list) else []
        first = choices[0] if choices and isinstance(choices[0], dict) else {}
        message = first.get("message") if isinstance(first.get("message"), dict) else {}
        content = message.get("content")
        # 少数视觉模型把 content 回成 [{"type":"text","text":"…"}]，
        # 直接 str() 会把这段 Python 字面量当成稿子写回故事原文。
        if isinstance(content, list):
            content = "".join(
                str(part.get("text") or "")
                for part in content
                if isinstance(part, dict)
            )
        text = str(content or first.get("text") or "").strip()
        if not text:
            raise HubWatchError("服务没返回文本内容", 502)
        job["text"] = text
        self._settle(job, "done")

    def _save_outputs(self, job: dict[str, Any], rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """把字节写进项目素材目录，任务表里只留文件名与 url。

        浏览器不再经手 base64：切页面、刷新都不影响这一跑，结果也已经在盘上。
        """
        import base64

        assert self.save is not None
        pid = str(job["projectId"])
        out: list[dict[str, Any]] = []
        for i, row in enumerate(rows):
            if not isinstance(row, dict):
                continue
            key = str(row.get("key") or "")
            mime = str(row.get("mime") or row.get("type") or "").strip()
            raw = row.get("raw")
            if isinstance(raw, (bytes, bytearray)):
                blob = bytes(raw)
                mime = mime or "audio/wav"
            else:
                b64 = str(row.get("b64_json") or row.get("image") or row.get("data") or "")
                if not b64:
                    continue
                if b64.startswith("data:"):
                    head, _, b64 = b64.partition(",")
                    mime = mime or head.split(":", 1)[1].split(";")[0]
                try:
                    blob = base64.b64decode(b64)
                except (ValueError, TypeError):
                    continue
            if not blob:
                continue
            kind = "audio" if str(job.get("kind")) in ("audio", "voice") else "image"
            mime = mime or ("audio/wav" if kind == "audio" else "image/png")
            ext = _ext_of(mime, "wav" if kind == "audio" else "png")
            name = f"hub-{job['id']}-{key or i}.{ext}"
            filename = self.save(pid, name, blob)
            out.append({
                "key": key,
                "kind": kind,
                "filename": filename,
                "mime": mime,
                "bytes": len(blob),
                "url": f"/api/projects/{pid}/assets/{filename}",
            })
            self._log(job, "info", f"存下 {key or '第 ' + str(i + 1) + ' 张'} · {len(blob) // 1024} KB")
        return out

    def _settle(self, job: dict[str, Any], status: str, outputs: list[dict[str, Any]] | None = None,
                extra: Any = None, error: str = "") -> None:
        """一条任务的唯一收尾：状态、耗时、取消请求都在这里结清。"""
        if job.get("abandoned"):
            # 看门狗已经判定这一跑僵死并按失败结清过了。执行体此时才返回，
            # 结果一律丢掉：状态不能从「失败」翻回「完成」，产物也不再写盘
            # （那份图没有任务认领，只会变成素材目录里的孤儿文件）。
            with self.lock:
                self._cancel_requested.discard(str(job["id"]))
            return
        job_id = str(job["id"])
        cancelled = job_id in self._cancel_requested
        with self.lock:
            self._cancel_requested.discard(job_id)
        if cancelled:
            job["status"] = "cancelled"
            job["error"] = ""
            self._log(job, "warn", "跑完了，但按取消请求把结果丢掉了")
        else:
            job["status"] = status
            if outputs is not None:
                job["outputs"] = outputs
            if status == "error":
                job["error"] = error[:400]
                self._log(job, "error", error)
                self.last_error = error
        job["endedAt"] = now_ms()
        job["ms"] = int(job["endedAt"]) - int(job.get("startedAt") or job["endedAt"])
        progress = job.get("progress")
        if not isinstance(progress, dict):
            # 老版本任务没有这个字段；直接下标会 KeyError，而这里已经在收尾
            # 路上 —— 抛出去就等于这一条永远停在 running。
            progress = {}
            job["progress"] = progress
        progress["phaseLabel"] = "已取消" if cancelled else ("完成" if status == "done" else "失败")
        progress["updatedAt"] = now_ms()
        if isinstance(extra, dict):
            # 装卸模型的耗时对用户解释「为什么这次特别慢」很关键，留在表里
            for k in ("loadMs", "totalMs", "swap"):
                if extra.get(k) is not None:
                    job.setdefault("hubMeta", {})[k] = extra[k]
        if status == "done" and not cancelled:
            n = len(job.get("outputs") or [])
            self._log(job, "info", f"完成 · {job['ms'] // 1000}s" + (f" · {n} 个产物" if n else ""))
        self.mark_dirty()

    def _fail(self, job: dict[str, Any], message: str) -> None:
        self._settle(job, "error", error=message)

    def _cleanup_refs(self, job: dict[str, Any]) -> None:
        """跑完就删临时参考图：那是几百兆量级的东西，留着只会堆。"""
        for raw in _drop_refs(job.get("body")):
            try:
                Path(raw).unlink()
            except (OSError, ValueError):
                # 这个 finally 一旦抛出去，_runner 就再也走不到下一轮。
                # 临时文件路径再怎么脏，都不该拿整条队列陪葬。
                pass

    # ---------- 阶段与日志 ----------

    def _tick_phase(self) -> None:
        """读 hub 的事件流，把「装模型 / 生成中」标到当前那条上。

        聚合服务的调用是同步的（一次 HTTP 请求跑到完），中间没有百分比可看，
        但 `load.start` / `load.ready` 能告诉用户这几十秒花在哪 —— 装卸模型
        比采样还慢，不写这一句只会让人以为卡住了。
        """
        job_id = self._running_id
        if not job_id or self.http is None:
            return
        job = self._find(job_id)
        if not job:
            return
        base = str(job.get("hubBase") or "")
        if not base:
            return
        try:
            status, _ct, payload = self.http(
                base, "GET", f"/v1/events?since={self._hub_seq}&limit=40", timeout=3.0
            )
        except Exception:  # noqa: BLE001 —— hub 没起 / 正在重启：下一轮再试
            return
        if status != 200:
            return
        try:
            data = json.loads(payload.decode("utf-8", "replace"))
        except ValueError:
            return
        started = int(job.get("startedAt") or 0)
        # 老数据 / 手工改过的任务行可能没有 progress。这里在记账线程里，
        # 一次 KeyError 会让 _loop 这一拍整个跳过（连落盘都不做），补齐即可。
        progress = job.get("progress")
        if not isinstance(progress, dict):
            progress = {}
            job["progress"] = progress
        for ev in data.get("events") or []:
            if not isinstance(ev, dict):
                continue
            self._hub_seq = max(self._hub_seq, int(ev.get("seq") or 0))
            # /v1/events 是 hub **进程内**的全量历史，不是这一条任务的日志。
            # 每条任务开始时游标归零（hub 重启会把 seq 重新从 1 开始），
            # 于是昨天那条 load.start 会被当成「今天正在装模型」写进日志 ——
            # 排查时极具误导性。只认本任务开始之后发生的事件；老事件仍要
            # 推进游标，免得每 0.5s 反复拉同一批。
            if int(ev.get("at") or 0) < started:
                continue
            kind = str(ev.get("kind") or "")
            if kind == "load.start":
                progress["phaseLabel"] = PHASE_LOADING
                self._log(job, "info", f"装模型 {ev.get('model') or ''}".strip())
            elif kind == "load.ready":
                progress["phaseLabel"] = PHASE_RUNNING
                self._log(job, "info", f"模型就位 · {ev.get('model') or ''}".strip())
            elif kind == "load.error":
                self._log(job, "warn", f"装模型失败：{str(ev.get('error') or '')[:160]}")
        progress["updatedAt"] = now_ms()
        self.mark_dirty()

    def _log(self, job: dict[str, Any], level: str, text: str) -> None:
        logs = job.setdefault("logs", [])
        logs.append({"t": now_ms(), "level": level, "text": text})
        if len(logs) > LOG_KEEP:
            del logs[: len(logs) - LOG_KEEP]


# ------------------------------------------------------------------ 进程级单例

_WATCHER: HubWatcher | None = None


def init(http: HttpCall, path_provider: Callable[[], Path], save: SaveAsset | None = None,
         refs_provider: Callable[[], Path] | None = None,
         local: LocalCall | None = None,
         delete: DeleteAsset | None = None) -> HubWatcher:
    """由 app.py 在启动时调用：注入转发、落盘位置、素材写入，并把队列拉起来。

    `local` 是音色那几种本地任务的执行体（见 LOCAL_KINDS）—— 没注入也行，
    只是下单本地任务会被挡在「队列没接上音色服务」。
    """
    global _WATCHER
    watcher = HubWatcher(
        http=http, path_provider=path_provider, save=save, refs_provider=refs_provider,
        local=local, delete=delete
    )
    watcher.load()
    watcher.start()
    _WATCHER = watcher
    return watcher


def instance() -> HubWatcher | None:
    return _WATCHER
