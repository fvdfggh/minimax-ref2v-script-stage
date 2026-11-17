"""剧本台本地媒资库：页面上播的视频，剧本台自己存一份。

在此之前，``/api/comfy/clip``（段片段）与 ``/api/comfy/view``（整片）每次都是
现去 ComfyUI 取字节再转发。后果很具体：

* ComfyUI 没起、缓存被清、或者换了一版工作流 ⇒ 剧本台里那些预览全黑，
  明明"这一集是我在这儿剪的"，片子却不归这儿管；
* 每拖一次进度条就再跨一次进程取一遍，远端在渲染时还要多分一份 I/O 给它。

这一层做三件事：

1. **收**：取到的片子落一份到 ``<数据目录>/media/``，按**来源**寻址
   （同一段一采只存一份，重复播放不重复落盘）；
2. **给**：播放先读本地这一份（支持 Range，ComfyUI 关着也能播、能拖）；
3. **换**：本地这份过期了（这一段重渲染过）就重收一份。

第 3 条的判据**不来自播放请求**。早先的实现是在播放时对来源发一条 ``HEAD``
问 ``ETag``（外加 ``PROBE_TTL`` 合并窗口），那是把"变了没有"这个只有台账
知道的事，摊到每一次播放上去问 —— 拖一次进度条就是一条 HEAD，ComfyUI 在
渲染时还要分一份响应给它。现在改由**台账**回答：导演台的段状态行里带着
``clipSize`` / ``clipMtime``（目录快照里本来就有，多透两个字段不多花一次
syscall），剧本台拿它跟收片时记下的那份比。播放路径因此**一句网络请求都
没有**：本地有就给，没有才去收。

有意不做的事：

* **不进项目导出包**。导出包里的成片是 ``clips`` 留档（用户点"留档/导出"
  才收的那一份，键是 seg01 / full）：那是交付物，这一层只是播放缓存。
* **不缓存图片/帧序列**。它们数量大、单张小，现取比落盘便宜。
* **不猜内容**。来源没给签名就不重收（没法判），给了且对不上才重收 ——
  重收只有一个理由：有人明确说"这段换过了"。
"""

from __future__ import annotations

import hashlib
import json
import os
import queue
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlencode

#: 数据目录下的子目录名。和 ``projects/`` 平级：一个是项目数据，一个是播放缓存。
MEDIA_DIRNAME = "media"

#: 磁盘占用上限（字节）。超出后按最近使用时间（文件 mtime，播放时会 touch）淘汰。
#: 一集 284 段的片段约 1~1.5 GB，整片 100~300 MB —— 8 GB 大约够两集在翻看。
MAX_BYTES = int(float(os.environ.get("SCRIPTSTAGE_MEDIA_GB") or 8) * (1024**3))

#: 后台预取队列。渲染时每出一段就排一条，单线程慢慢收，不和渲染抢 CPU。
QUEUE_MAX = 4096


_ROOT: Callable[[], Path] | None = None
_DOWNLOAD: Callable[[str, Path], int] | None = None

_LOCK = threading.RLock()
_LOCKS: dict[str, threading.Lock] = {}
_TOUCHED: dict[str, float] = {}

_QUEUE: "queue.Queue[tuple[str, str, str, str]] | None" = None
_PENDING: set[str] = set()
_WORKER: threading.Thread | None = None
_STOP = threading.Event()


# ----------------------------------------------------------------- 接 线


def configure(root: Callable[[], Path], download: Callable[[str, Path], int]) -> None:
    """由 ``app.py`` 在启动时调用：本地库放哪、怎么把一个 URL 收下来。"""
    global _ROOT, _DOWNLOAD
    _ROOT = root
    _DOWNLOAD = download


def reset() -> None:
    """丢掉所有进程内状态（测试切数据目录时用；不动磁盘）。"""
    global _QUEUE, _WORKER, _STOP
    _STOP.set()
    # 换一个新 Event：老的工作线程手里还是"已停"那只，跑完手里的活就退出。
    _STOP = threading.Event()
    with _LOCK:
        _LOCKS.clear()
        _TOUCHED.clear()
        _PENDING.clear()
        _QUEUE = None
        _WORKER = None


def configured() -> bool:
    return _ROOT is not None


def root() -> Path:
    if _ROOT is None:
        raise RuntimeError("媒资库还没接线（medialib.configure）")
    path = Path(_ROOT())
    path.mkdir(parents=True, exist_ok=True)
    return path


# ----------------------------------------------------------------- 寻 址
#
# 键 = 来源的身份。这里刻意**不带**文件名以外的时间/大小：同一段重新渲染后
# 来源身份不变（地址一样），内容变没变由校验头回答；把时间塞进键里会让每次
# 重渲染都多存一份旧片，磁盘只会涨。


def key_of(kind: str, ident: dict[str, Any]) -> str:
    raw = json.dumps(
        {"k": kind, "i": {str(k): str(v) for k, v in sorted(ident.items())}},
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    )
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()


def clip_ident(
    base: str,
    node_id: str,
    workflow_name: str,
    index: int | str,
    variant: str,
    episode_id: str = "",
) -> dict[str, str]:
    """一段片段的身份。**播放与预取必须走同一个函数**，否则两边存的不是一份。

    参数与前端 ``comfySegmentClipUrl`` 的查询串一一对应（``variant`` 是
    ``1st`` / ``2nd``，不是 ``first`` / ``second``）。
    """
    return {
        "base": str(base or "").strip().rstrip("/"),
        "node_id": str(node_id or ""),
        "workflow_name": str(workflow_name or ""),
        "index": str(index),
        "variant": str(variant or "1st"),
        "episode_id": str(episode_id or ""),
    }


def clip_url(base: str, ident: dict[str, str]) -> str:
    """把身份还原成 ComfyUI 上的取片地址（预取用）。"""
    qs = urlencode(
        {k: ident.get(k, "") for k in ("node_id", "workflow_name", "index", "variant", "episode_id") if ident.get(k)}
    )
    return f"{str(base or '').strip().rstrip('/')}/minimax/director_opt/segment_clip?{qs}"


def view_ident(base: str, filename: str, subfolder: str = "", type_: str = "output") -> dict[str, str]:
    """整片 / 单张产物的身份（``/view`` 那三个参数）。"""
    return {
        "base": str(base or "").strip().rstrip("/"),
        "filename": str(filename or ""),
        "subfolder": str(subfolder or ""),
        "type": str(type_ or "output"),
    }


def view_url(base: str, ident: dict[str, str]) -> str:
    qs = urlencode(
        {k: ident.get(k, "") for k in ("filename", "subfolder", "type") if ident.get(k)}
    )
    return f"{str(base or '').strip().rstrip('/')}/view?{qs}"


# ----------------------------------------------------------------- 落 盘


def entry_path(key: str, ext: str) -> Path:
    return root() / key[:2] / f"{key}{ext or '.mp4'}"


def _meta_path(key: str) -> Path:
    return root() / key[:2] / f"{key}.json"


def _read_meta(key: str) -> dict[str, Any] | None:
    try:
        data = json.loads(_meta_path(key).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _write_meta(key: str, meta: dict[str, Any]) -> None:
    path = _meta_path(key)
    tmp = path.with_suffix(".json.part")
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp.write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, path)
    except OSError:
        try:
            tmp.unlink()
        except OSError:
            pass


def _load(key: str) -> dict[str, Any] | None:
    """本地这一份（不在 / 不完整 / 登记对不上都算没有）。"""
    meta = _read_meta(key)
    if not meta:
        return None
    path = entry_path(key, str(meta.get("ext") or ".mp4"))
    try:
        size = path.stat().st_size
    except OSError:
        return None
    if size <= 0 or size != int(meta.get("size") or -1):
        # 半写 / 被手工改过：不留着骗人，删了重新收
        try:
            path.unlink()
        except OSError:
            pass
        try:
            _meta_path(key).unlink()
        except OSError:
            pass
        return None
    return {"path": path, "size": size, "ext": str(meta.get("ext") or ".mp4"), "meta": meta}


def _lock_for(key: str) -> threading.Lock:
    with _LOCK:
        lock = _LOCKS.get(key)
        if lock is None:
            lock = _LOCKS[key] = threading.Lock()
        return lock


# ----------------------------------------------------------------- 签 名
#
# 来源那一份的身份 = (大小, 微秒级 mtime)，由导演台的段状态行给出（见
# director/cache_files.py 的 `_clip_sig`：目录快照里本来就有这两个数）。
# 收片时记进 meta，台账每轮拿到新的就跟它比 —— "变了没有"因此由那份本来就
# 要发的状态回答，播放路径不必再回头问来源一句。


def _same_src(recorded: Any, current: Any) -> bool | None:
    """本地这份是不是来源现在那一份。``None`` = 判不了（缺一边 / 没给签名）。

    ``False`` 才是"换过了，该重收"。判不了就当同一份：宁可多留一份旧片，
    也不为一句猜疑把几百兆再搬一遍。
    """
    a = recorded if isinstance(recorded, dict) else {}
    b = current if isinstance(current, dict) else {}
    try:
        sa, sb = int(a.get("size") or 0), int(b.get("size") or 0)
        ma, mb = int(a.get("mtime") or 0), int(b.get("mtime") or 0)
    except (TypeError, ValueError):
        return None
    if sa <= 0 or sb <= 0:
        return None
    if sa != sb:
        return False
    if ma <= 0 or mb <= 0:
        return True
    return ma == mb


# ----------------------------------------------------------------- 收 片


def _download_into(key: str, url: str, ext: str, src: Any = None) -> dict[str, Any] | None:
    """真去收一次。收不下来返回 ``None``（调用方退回现取，不影响播放）。

    ``src`` 是收这一刻来源的身份（上面那个签名）。收完就写进 meta：之后拿它
    跟台账对，就知道本地这份还算不算新鲜。收的时候拿不到签名（列表页没给）
    就存空 —— 空签名永远判"一样"，也就是不会为此重复收片。
    """
    if _DOWNLOAD is None:
        return None
    target = entry_path(key, ext)
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        size = int(_DOWNLOAD(url, target))
    except Exception as exc:  # noqa: BLE001
        print(f"[media] 收片失败（{key[:8]}）：{type(exc).__name__}: {exc}")
        return None
    if size <= 0 or not target.is_file():
        return None
    meta = {
        "url": url,
        "ext": ext,
        "size": int(target.stat().st_size),
        "src": dict(src) if isinstance(src, dict) else {},
        "at": int(time.time()),
    }
    _write_meta(key, meta)
    _enforce_cap(keep=target)
    return {"path": target, "size": int(target.stat().st_size), "ext": ext, "meta": meta}


def _materialize(
    key: str, url: str, ext: str, *, force: bool = False, src: Any = None
) -> dict[str, Any] | None:
    """收一份到本地（并发同一来源只收一次）。

    已有就不动，除非 ``force``，或者 ``src`` 明确说"来源那一份换过了"——
    后一种正是重渲染的来路：台账给了新签名，这里才真的重搬一次。
    """
    with _lock_for(key):
        if not force:
            entry = _load(key)
            if entry is not None and (
                src is None or _same_src(entry["meta"].get("src"), src) is not False
            ):
                return entry
        return _download_into(key, url, ext, src)


def _touch(key: str, path: Path, now: float) -> None:
    """标记"最近用过"（淘汰按这个顺序）。一分钟最多碰一次，别为播一帧写一次盘。"""
    last = _TOUCHED.get(key, 0.0)
    if now - last < 60.0:
        return
    _TOUCHED[key] = now
    try:
        os.utime(path, None)
    except OSError:
        pass


# ----------------------------------------------------------------- 淘汰


def _entries() -> list[tuple[float, int, Path]]:
    base = root()
    out: list[tuple[float, int, Path]] = []
    try:
        for folder in base.iterdir():
            if not folder.is_dir():
                continue
            for item in folder.iterdir():
                if item.suffix == ".json" or item.name.endswith(".part"):
                    continue
                try:
                    st = item.stat()
                except OSError:
                    continue
                out.append((st.st_mtime, st.st_size, item))
    except OSError:
        return []
    return out


def _enforce_cap(keep: Path | None = None) -> None:
    if MAX_BYTES <= 0:
        return
    rows = _entries()
    total = sum(size for _m, size, _p in rows)
    if total <= MAX_BYTES:
        return
    target = int(MAX_BYTES * 0.9)
    dropped = 0
    for _mtime, size, path in sorted(rows, key=lambda r: r[0]):
        if path == keep:
            continue
        try:
            path.unlink()
        except OSError:
            continue
        try:
            path.with_suffix(".json").unlink()
        except OSError:
            pass
        total -= size
        dropped += 1
        if total <= target:
            break
    if dropped:
        cap = f"{MAX_BYTES / (1024**3):.1f} GiB" if MAX_BYTES >= 1024**3 else f"{MAX_BYTES / 1024:.0f} KiB"
        print(f"[media] 磁盘上限 {cap}：淘汰 {dropped} 份旧片，现 {total / (1024**2):.0f} MiB")


def stats() -> dict[str, Any]:
    if not configured():
        return {"count": 0, "bytes": 0, "capBytes": MAX_BYTES, "dir": ""}
    rows = _entries()
    total = sum(size for _m, size, _p in rows)
    return {
        "count": len(rows),
        "bytes": total,
        "capBytes": MAX_BYTES,
        "dir": str(root()),
    }


def clear() -> int:
    """清空播放缓存（不动项目数据、不动留档）。返回删掉的份数。"""
    if not configured():
        return 0
    removed = 0
    for _mtime, _size, path in _entries():
        try:
            path.unlink()
            removed += 1
        except OSError:
            pass
        try:
            path.with_suffix(".json").unlink()
        except OSError:
            pass
    with _LOCK:
        _TOUCHED.clear()
    return removed


# ----------------------------------------------------------------- 读 取


def resolve(
    kind: str,
    ident: dict[str, Any],
    url: str,
    *,
    ext: str = ".mp4",
    fetch: bool = True,
    src: Any = None,
) -> Path | None:
    """要一份能在本机播的片子。**这里不对来源发任何请求**，只读本地。

    本地有 → 给本地的。``src``（台账给的来源签名）说明这一份已经换过了，
    就重收一份：``fetch=True`` 当场收（段片段几兆，等一下换来之后全是本地秒播），
    ``fetch=False`` 先播旧的、后台慢慢收新的（整片几百兆，不能让首帧干等）。

    本地没有 → ``fetch=True`` 现收一份；``fetch=False`` 回 ``None``，调用方去
    转发、后台再收 —— 播放不能因为缓存层出问题而变黑。

    ``src`` 为 ``None`` 就是不判新鲜度：没有"换过了"的证据，一份都不重收。
    """
    key = key_of(kind, ident)
    entry = _load(key)

    if entry is None:
        if not fetch:
            return None
        fresh = _materialize(key, url, ext, src=src)
        return fresh["path"] if fresh else None

    if src is not None and _same_src(entry["meta"].get("src"), src) is False:
        if fetch:
            fresh = _materialize(key, url, ext, force=True, src=src)
            if fresh is not None:
                entry = fresh
        else:
            warm(kind, ident, url, ext=ext, force=True, src=src)

    _touch(key, entry["path"], time.monotonic())
    return entry["path"]


# ----------------------------------------------------------------- 预 取
#
# 边渲染边出片：每出一段就排一条，单线程慢慢收。这样用户点开某一段时它已经在
# 本地了（"剧本台显示的视频都来自剧本台"），也不用等播放时那一次下载。


def _worker(stop: threading.Event, q: "queue.Queue[tuple[str, str, str, str, bool]]") -> None:
    while not stop.is_set():
        try:
            _kind, key, url, ext, force, src = q.get(timeout=0.5)
        except queue.Empty:
            continue
        try:
            # 要不要真搬，交给 `_materialize` 自己判：本地有、签名又没变就返回
            # 已有那份，什么都不写。
            _materialize(key, url, ext, force=force, src=src)
        except Exception as exc:  # noqa: BLE001 —— 后台线程不能死
            print(f"[media] 预取失败（{key[:8]}）：{type(exc).__name__}: {exc}")
        finally:
            with _LOCK:
                _PENDING.discard(key)
            q.task_done()


def _ensure_worker() -> "queue.Queue[tuple[str, str, str, str, bool, Any]]":
    global _QUEUE, _WORKER
    with _LOCK:
        if _QUEUE is None:
            _QUEUE = queue.Queue(maxsize=QUEUE_MAX)
        if _WORKER is None or not _WORKER.is_alive():
            _WORKER = threading.Thread(
                target=_worker, args=(_STOP, _QUEUE), name="media-prefetch", daemon=True
            )
            _WORKER.start()
        return _QUEUE


def warm(
    kind: str,
    ident: dict[str, Any],
    url: str,
    *,
    ext: str = ".mp4",
    force: bool = False,
    src: Any = None,
) -> bool:
    """排一份到预取队列。已经在本地且没换过 / 已经在队列里 → 不重复排。

    调用方是每轮同步台账的后台线程，一次要问几百段，所以快路只有一次
    ``is_file``：文件在、又没给签名，就直接跳过，不读 meta。给了签名才读一次
    登记跟它对 —— 那是"这一段重渲染过"的唯一凭据。

    ``force=True`` 是明知过期（签名对不上），本地有文件也不能短路。
    """
    if not configured():
        return False
    key = key_of(kind, ident)
    with _LOCK:
        if key in _PENDING:
            return False
    if not force:
        try:
            if entry_path(key, ext).is_file():
                # 本地有：只有签名明确说"换过了"才继续往下排
                if src is None or _same_src((_read_meta(key) or {}).get("src"), src) is not False:
                    return False
        except OSError:
            return False
    with _LOCK:
        if key in _PENDING:
            return False
        _PENDING.add(key)
    q = _ensure_worker()
    try:
        q.put_nowait((kind, key, url, ext, force, src))
        return True
    except queue.Full:
        with _LOCK:
            _PENDING.discard(key)
        return False
