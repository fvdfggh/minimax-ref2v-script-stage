"""剧本台 ↔ h3svc 的唯一传输层。

以前传输散在三个地方：``comfy_call`` 每次新建 TCP、``h3svc.stage_pack`` 把
整包读进内存再拼 multipart、收片按 1 MiB 串行搬。素材包动辄几百兆，这几项
叠起来就是「提交前先卡几分钟」。

这一层只做四件事，且只用标准库：

* **连接复用** —— 每个线程按 (scheme, host, port) 保住一条 keep-alive 连接。
  提交后每秒一次的轮询不再重新握手；
* **流式上传** —— ZIP 条目按需解压、边读边发（chunked multipart），不再
  把整包和整份请求体拼成 bytes；多个目录并行上传；
* **流式下载** —— 4 MiB 一块写 ``.part``，收完才 ``os.replace``；按任务并发；
* **请求体溢写** —— 浏览器上传的素材包先落临时文件，后端内存里不再压着
  几百兆的 zip。

所有分块都走 :data:`CHUNK`。本地回环上 1 MiB 太小（系统调用占掉可观比例），
再大又会和采样进程抢页缓存，4 MiB 是折中值。
"""

from __future__ import annotations

import http.client
import io
import json
import os
import tempfile
import threading
import urllib.error
import uuid
from pathlib import Path
from typing import Any, BinaryIO, Callable, Iterable
from urllib.parse import quote, urlsplit

#: 读写分块。请求体、响应体、ZIP 条目都按这个粒度搬。
CHUNK = 4 << 20
#: 素材包通常按目录分组；目录级并行就够，再多只是让磁盘磁头来回跳。
UPLOAD_WORKERS = 4
#: 收片并发。段片段几兆一个，并发主要省的是往返等待。
DOWNLOAD_WORKERS = 4
TIMEOUT = 60.0
UPLOAD_TIMEOUT = 600.0
DOWNLOAD_TIMEOUT = 180.0


class TransferError(Exception):
    """一次传输失败。``status`` 沿用 HTTP 语义，调用方直接映射成 API 错误。"""

    def __init__(self, message: str, status: int = 502):
        super().__init__(message)
        self.message = message
        self.status = status


_LOCAL = threading.local()
#: 每个 part 的头。条目长度已知时再补一行 ``Content-Length``：aiohttp 的
#: multipart 解析在「part 未知长度」时只能逐块扫描边界（每块拼窗口再 find），
#: 上传因此慢一倍；给了长度就走直读。
_PART_HEAD = (
    "--{boundary}\r\n"
    'Content-Disposition: form-data; name="image"; filename="{name}"\r\n'
    "Content-Type: application/octet-stream\r\n"
)


# --------------------------------------------------------------------------- #
# 连接池
# --------------------------------------------------------------------------- #

def _pool() -> dict[tuple[str, str, int], http.client.HTTPConnection]:
    pool = getattr(_LOCAL, "pool", None)
    if pool is None:
        pool = {}
        _LOCAL.pool = pool
    return pool


def _drop(key: tuple[str, str, int]) -> None:
    conn = _pool().pop(key, None)
    if conn is not None:
        try:
            conn.close()
        except Exception:  # noqa: BLE001 —— 关一条坏连接失败没有补救动作
            pass


def _connect(url: str, timeout: float) -> tuple[tuple[str, str, int], http.client.HTTPConnection]:
    parts = urlsplit(url)
    scheme = (parts.scheme or "http").lower()
    host = parts.hostname or "127.0.0.1"
    port = parts.port or (443 if scheme == "https" else 80)
    key = (scheme, host, port)
    conn = _pool().get(key)
    if conn is None:
        cls = http.client.HTTPSConnection if scheme == "https" else http.client.HTTPConnection
        conn = cls(host, port, timeout=timeout)
        _pool()[key] = conn
    # keep-alive 连接上的超时是建连时定的；每次请求都要按本次的时限重设，
    # 否则长下载会把后续轮询的 socket 也拖成 600 秒
    conn.timeout = timeout
    if conn.sock is not None:
        try:
            conn.sock.settimeout(timeout)
        except OSError:
            _drop(key)
            conn = _pool().get(key)
            if conn is None:
                cls = http.client.HTTPSConnection if scheme == "https" else http.client.HTTPConnection
                conn = _pool()[key] = cls(host, port, timeout=timeout)
    return key, conn


def _fresh(
    url: str, timeout: float
) -> tuple[tuple[str, str, int] | None, http.client.HTTPConnection]:
    """现开一条不进池的连接（不可重放的请求用），返回 ``(None, conn)``。"""
    parts = urlsplit(url)
    scheme = (parts.scheme or "http").lower()
    cls = http.client.HTTPSConnection if scheme == "https" else http.client.HTTPConnection
    host = parts.hostname or "127.0.0.1"
    port = parts.port or (443 if scheme == "https" else 80)
    return None, cls(host, port, timeout=timeout)


def _target(url: str) -> str:
    """``http://h:1/v1/x?y=2`` → ``/v1/x?y=2``（保留 query）。"""
    parts = urlsplit(url)
    target = parts.path or "/"
    if parts.query:
        target += "?" + parts.query
    return target


def _base_of(url: str) -> str:
    parts = urlsplit(url)
    return f"{parts.scheme or 'http'}://{parts.netloc}"


def join(base: str, path: str) -> str:
    if path.startswith(("http://", "https://")):
        return path
    base = base.rstrip("/")
    return base + (path if path.startswith("/") else "/" + path)


def _replayable(data: Any) -> bool:
    return data is None or isinstance(data, (bytes, bytearray))


def _reason(payload: bytes) -> str:
    text = payload.decode("utf-8", "replace") if payload else ""
    try:
        data = json.loads(text)
    except ValueError:
        return text[:300]
    if isinstance(data, dict):
        for key in ("error", "message", "detail"):
            value = data.get(key)
            if isinstance(value, str) and value:
                return value[:300]
    return text[:300]


def _net_error(exc: OSError, timeout: float) -> TransferError:
    """连接层异常 → 对外的传输错误。

    超时是 504（服务在线、这次没在时限内回来），其它一律 502（没连上）。
    两者混成一种，排障时会把人往"网络断了"上带。
    """
    if isinstance(exc, TimeoutError):
        return TransferError(f"等待超时（{timeout:.0f}s）：{type(exc).__name__}: {exc}", 504)
    return TransferError(f"连接失败（{type(exc).__name__}: {exc}）", 502)


# --------------------------------------------------------------------------- #
# 普通请求（JSON / 小响应）
# --------------------------------------------------------------------------- #

def request(
    base: str,
    method: str,
    path: str,
    *,
    body: Any = None,
    raw: Any = None,
    content_type: str | None = None,
    content_length: int | None = None,
    timeout: float = TIMEOUT,
    idempotent: bool = False,
) -> tuple[int, str, bytes]:
    """发一次请求，返回 ``(status, content_type, payload)``。

    HTTP 4xx/5xx 不算异常：对面用它们报"队列满""参数不对"，状态码和响应体
    要原样带回去。连接层面的问题才抛 :class:`TransferError`。

    ``content_length`` 只对流式请求体有意义：给了它就不走 chunked，对面能按
    长度直读（aiohttp 的 multipart 在未知长度时只能逐块扫边界，慢一倍）。

    ``idempotent=True`` 才允许在 keep-alive 连接被对面关掉时重发一次 ——
    素材上传是"同名覆盖"，可以安全重发；提交任务不行。
    """
    url = join(base, path)
    target = _target(url)
    headers = {"Connection": "keep-alive"}
    # 流式上传传的是「重新生成请求体的函数」：keep-alive 连接被对面关掉时，
    # 只有照着函数再拼一份才能重发；一个已消费的生成器没救
    factory: Callable[[], Any] | None = raw if callable(raw) else None
    data: Any = factory() if factory is not None else raw
    if factory is not None or raw is not None:
        headers["Content-Type"] = content_type or "application/octet-stream"
        if content_length is not None:
            headers["Content-Length"] = str(content_length)
    elif body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    replay = (_replayable(data) or factory is not None) and (
        method.upper() in ("GET", "HEAD") or idempotent
    )

    for attempt in (0, 1):
        if attempt and factory is not None:
            data = factory()
        if replay:
            key, conn = _connect(url, timeout)
        else:
            # 不可重放（提交任务）：不借池里的连接 —— 对面可能刚把它关了，
            # 而重发一次等于重复下单。现开一条，用完即弃。
            headers["Connection"] = "close"
            key, conn = _fresh(url, timeout)
        try:
            conn.request(method.upper(), target, body=data, headers=headers)
            resp = conn.getresponse()
            payload = resp.read()
            ctype = resp.getheader("Content-Type") or "application/octet-stream"
            if replay and resp.will_close:
                _drop(key)
            return resp.status, ctype, payload
        except (http.client.RemoteDisconnected, ConnectionResetError, BrokenPipeError) as exc:
            if key is not None:
                _drop(key)
            if attempt or not replay:
                raise TransferError(f"连接中断（{type(exc).__name__}: {exc}）") from exc
        except OSError as exc:
            # 超时不能重发：对面可能已经收下并开始在跑
            if key is not None:
                _drop(key)
            raise _net_error(exc, timeout) from exc
        finally:
            if not replay:
                try:
                    conn.close()
                except Exception:  # noqa: BLE001
                    pass
    raise TransferError("连接中断")  # pragma: no cover —— 循环内必然返回或抛出


# --------------------------------------------------------------------------- #
# 流式读取（转发给浏览器）
# --------------------------------------------------------------------------- #

class Stream:
    """一条已建立、尚未读完的响应。

    退出时如果没读到 EOF（用户拖进度条掐断了），这条连接不能还回池子 ——
    剩下的字节会污染下一个请求，必须直接扔掉。
    """

    def __init__(self, key: tuple[str, str, int], conn: http.client.HTTPConnection,
                 resp: http.client.HTTPResponse):
        self._key = key
        self._conn = conn
        self._resp = resp
        self._done = False

    @property
    def status(self) -> int:
        return self._resp.status

    @property
    def headers(self) -> Any:
        return self._resp.headers

    def read(self, size: int = CHUNK) -> bytes:
        chunk = self._resp.read(size)
        if not chunk:
            self._done = True
        return chunk

    def abort(self) -> None:
        """调用方主动放弃：整条连接作废。"""
        self._done = False

    def __enter__(self) -> "Stream":
        return self

    def __exit__(self, *_exc: Any) -> None:
        try:
            if self._done and not self._resp.will_close:
                self._resp.close()
            else:
                self._resp.close()
                _drop(self._key)
        except Exception:  # noqa: BLE001
            _drop(self._key)


def open_stream(url: str, *, headers: dict[str, str] | None = None,
                timeout: float = TIMEOUT) -> Stream:
    """打开一个流式 GET。4xx/5xx 抛 :class:`urllib.error.HTTPError`（原样带状态码）。"""
    merged = {"Connection": "keep-alive"}
    if headers:
        merged.update(headers)
    for attempt in (0, 1):
        key, conn = _connect(url, timeout)
        try:
            conn.request("GET", _target(url), headers=merged)
            resp = conn.getresponse()
        except (http.client.RemoteDisconnected, ConnectionResetError, BrokenPipeError) as exc:
            _drop(key)
            # GET 可以放心重放；池里那条多半是服务端刚掐掉的空闲连接
            if attempt:
                raise TransferError(f"连接中断（{type(exc).__name__}: {exc}）") from exc
            continue
        except OSError as exc:
            _drop(key)
            raise _net_error(exc, timeout) from exc
        if resp.status >= 400:
            payload = resp.read()
            will_close = resp.will_close
            resp.close()
            if will_close:
                _drop(key)
            raise urllib.error.HTTPError(
                url, resp.status, _reason(payload) or f"HTTP {resp.status}", resp.headers,
                io.BytesIO(payload),
            )
        return Stream(key, conn, resp)
    raise TransferError("连接中断")  # pragma: no cover


def stream_to_file(url: str, target: Path, *, timeout: float = DOWNLOAD_TIMEOUT) -> int:
    """把远端文件流到本地，返回字节数。先写 ``.part``，收完才改名。

    读一半失败绝不能留下"看起来完整"的文件：留档层会把它当成已经收好，
    之后再也不会重收。
    """
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_suffix(target.suffix + ".part")
    total = 0
    try:
        with open_stream(url, timeout=timeout) as stream, open(tmp, "wb", buffering=CHUNK) as fh:
            expected = stream.headers.get("Content-Length")
            while True:
                chunk = stream.read(CHUNK)
                if not chunk:
                    break
                fh.write(chunk)
                total += len(chunk)
            if expected is not None and expected.isdigit() and total != int(expected):
                # 对面中途断流时 http.client 会正常返回 EOF；拿声明长度兜一下
                stream.abort()
                raise TransferError(
                    f"传输不完整：收到 {total} / {int(expected)} 字节", 502
                )
        if total <= 0:
            raise TransferError("对方返回了 0 字节", 502)
        os.replace(tmp, target)
        return total
    except BaseException:
        try:
            tmp.unlink()
        except OSError:
            pass
        raise


# --------------------------------------------------------------------------- #
# 上传
# --------------------------------------------------------------------------- #

def spool(rfile: BinaryIO, length: int, *, limit: int = 512 * 1024 * 1024,
          chunk: int = CHUNK, suffix: str = ".pack") -> Path:
    """把请求体按块写到临时文件，返回路径（调用方负责删除）。

    浏览器传来的素材包可能有几百兆；先整份读进 memory 再解压，等于同时压着
    两份。溢写到盘上后，ZIP 按需 seek/解压，内存只留一个分块。
    """
    if length <= 0:
        raise TransferError("请求体是空的", 400)
    if length > limit:
        raise TransferError("文件过大", 413)
    handle = tempfile.NamedTemporaryFile(delete=False, suffix=suffix)
    path = Path(handle.name)
    try:
        left = length
        while left > 0:
            data = rfile.read(min(chunk, left))
            if not data:
                break
            handle.write(data)
            left -= len(data)
        handle.close()
        if left:
            raise TransferError("请求体不完整（连接提前断开）", 400)
        return path
    except BaseException:
        try:
            handle.close()
        except Exception:  # noqa: BLE001
            pass
        try:
            path.unlink()
        except OSError:
            pass
        raise


#: 一个文件名 + 打开它的函数（ZIP 条目按需解压，不能提前读成 bytes）；第三个
#: 元素是长度，给了就能把 part 和整份请求体都标上 Content-Length。
Entry = (
    tuple[str, Callable[[], BinaryIO]]
    | tuple[str, Callable[[], BinaryIO], int]
)


def _entry_parts(entry: Entry) -> tuple[str, Callable[[], BinaryIO], int | None]:
    if len(entry) == 3:
        name, opener, size = entry  # type: ignore[misc]
        return name, opener, int(size) if isinstance(size, int) and size >= 0 else None
    name, opener = entry  # type: ignore[misc]
    return name, opener, None


def upload_folder(
    base: str,
    subfolder: str,
    files: list[Entry],
    *,
    timeout: float = UPLOAD_TIMEOUT,
) -> dict[str, Any]:
    """把一个目录下的文件流式 multipart 上传到 h3svc 的 ``/upload/image``。

    ``files`` 里的 opener 在发送过程中才被调用，一次只解压一个条目。条目长度
    已知（ZIP 中央目录里有）时同时给出：part 头带 ``Content-Length``、整份请求
    也带总长度 —— 对面不用逐块扫边界，上传快一倍；未知长度才退回 chunked。
    """
    if not files:
        return {}
    boundary = "----ssp" + uuid.uuid4().hex
    query = f"?subfolder={quote(subfolder, safe='/')}" if subfolder else ""
    parts = [_entry_parts(entry) for entry in files]

    def head(name: str, size: int | None) -> bytes:
        line = _PART_HEAD.format(boundary=boundary, name=name.replace('"', "_"))
        if size is not None:
            line += f"Content-Length: {size}\r\n"
        return (line + "\r\n").encode("utf-8")

    tail = f"--{boundary}--\r\n".encode("utf-8")
    total: int | None = None
    if all(size is not None for _name, _opener, size in parts):
        total = sum(len(head(name, size)) + int(size) + 2
                    for name, _opener, size in parts) + len(tail)

    def body() -> Iterable[bytes]:
        for name, opener, size in parts:
            yield head(name, size)
            with opener() as handle:
                while True:
                    chunk = handle.read(CHUNK)
                    if not chunk:
                        break
                    yield chunk
            yield b"\r\n"
        yield tail

    status, _ctype, payload = request(
        base, "POST", f"/upload/image{query}",
        raw=body,
        content_type=f"multipart/form-data; boundary={boundary}",
        content_length=total,
        timeout=timeout,
        idempotent=True,
    )
    if not 200 <= status < 300:
        raise TransferError(f"HTTP {status}：{_reason(payload) or '上传失败'}", 502)
    try:
        data = json.loads(payload.decode("utf-8")) if payload else {}
    except ValueError:
        data = {}
    return data if isinstance(data, dict) else {}
