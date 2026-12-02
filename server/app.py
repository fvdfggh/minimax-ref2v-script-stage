"""剧本台后端：把数据目录暴露成前端能用的 REST 接口。

只用标准库。理由很实际：目标机器上是 Python 3.14，fastapi/pydantic 这类
带 C 扩展的包在新版本上随时可能装不上，而这个服务干的事就是读写 JSON
和素材文件，http.server 完全够。少一个依赖，就少一个装不上的理由。

接口形状是照着前端 Dexie 的用法反推的（见 src/core/backend.ts），
所以前端七个 store 基本不用改。
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import tempfile
import time
import urllib.error
import urllib.request
import uuid
import zipfile
from concurrent.futures import ThreadPoolExecutor
from http.cookies import CookieError, SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, quote, unquote, urlencode, urlparse
sys.path.insert(0, str(Path(__file__).resolve().parent))

from store import COLLECTIONS, Workspace, WorkspaceError  # noqa: E402
import auth as auth_service  # noqa: E402
import h3svc  # noqa: E402
import hubwatch  # noqa: E402
import medialib  # noqa: E402
import preview  # noqa: E402
import products  # noqa: E402
import runwatch  # noqa: E402
import sheet as sheet_service  # noqa: E402
import transfer  # noqa: E402
import voice as voice_service  # noqa: E402

CONFIG_DIR = Path(os.environ.get("SCRIPTSTAGE_HOME") or (Path.home() / ".scriptstage"))
CONFIG_PATH = CONFIG_DIR / "config.json"
DEFAULT_PORT = 8787
#: 前端构建产物（`npm run build` 的输出）。存在就由本服务一起托管 ——
#: 这样"前后台一起起"是一个进程一个端口，不用再开 vite。
DEFAULT_STATIC_DIR = Path(__file__).resolve().parent.parent / "dist"

#: 会话 cookie 名。用 cookie 而不是只认 Authorization 头，是为了让
#: `<img src>` / `<video src>` 这些浏览器直连的地址也能过鉴权 ——
#: 前端有几十处素材是直接塞进标签的，改造成 fetch+blob 得不偿失。
SESSION_COOKIE = "ss_session"

#: 全局鉴权开关。``--no-auth`` 只给集成测试和本机排障用。
AUTH_REQUIRED = True

#: 实际生效的静态目录（main 里按 --static-dir 覆盖）
STATIC_DIR: Path | None = DEFAULT_STATIC_DIR


def load_config() -> dict:
    try:
        return json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return {}


def save_config(patch: dict) -> dict:
    CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    current = load_config()
    current.update(patch)
    CONFIG_PATH.write_text(
        json.dumps(current, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    return current


def default_data_dir() -> str:
    return str(Path.home() / "scriptstage-data")


class WorkspaceHolder:
    """运行期可切换的数据目录。"""

    def __init__(self) -> None:
        cfg = load_config()
        # 音色包不在数据目录里（两个语音引擎共用 C:/s2/voices/packs），
        # 导出要把它一起打进去，导入要往这里落 —— 所以显式传进去。
        self.workspace = Workspace(
            cfg.get("dataDir") or default_data_dir(), pack_dir=voice_service.PACK_DIR
        )

    @property
    def ws(self) -> Workspace:
        return self.workspace

    def set_dir(self, data_dir: str, *, persist: bool = True) -> Workspace:
        """切换数据目录。

        ``persist=False`` 用于 ``--data-dir`` 这种**一次性覆盖**：
        命令行参数只对本次进程生效，写进全局配置会让下次不带参数启动
        的后端也跑到那个目录上（集成测试用临时目录时就踩过：跑完测试，
        用户再启动后端看到的是空库）。
        """
        path = Path(data_dir).expanduser()
        if not path.is_absolute():
            raise WorkspaceError("数据目录必须是绝对路径")
        path.mkdir(parents=True, exist_ok=True)
        if not path.is_dir():
            raise WorkspaceError(f"不是目录：{path}")
        ws = Workspace(path, pack_dir=voice_service.PACK_DIR)
        ws.ensure()
        if persist:
            save_config({"dataDir": str(path)})
        self.workspace = ws
        return ws


HOLDER = WorkspaceHolder()


class ApiError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


#: JSON 请求体上限。素材/视频走 `_raw_body`（另有 512MB 上限），这里只服务
#: 「改几行 JSON」这类请求 —— 正常最大的是整份项目导入，几十兆足够。
#: 不设限的话，一个 Content-Length: 9999999999 的请求就能把后端内存顶爆
#: （rfile.read 会一直分配到长度为止）。
_JSON_LIMIT = 64 * 1024 * 1024


def _json_body(handler: BaseHTTPRequestHandler) -> dict:
    length = int(handler.headers.get("Content-Length") or 0)
    if length <= 0:
        return {}
    if length > _JSON_LIMIT:
        raise ApiError(413, "请求体过大")
    raw = handler.rfile.read(length)
    try:
        return json.loads(raw.decode("utf-8"))
    except json.JSONDecodeError as exc:
        raise ApiError(400, f"请求体不是合法 JSON：{exc}") from exc


def _raw_body(handler: BaseHTTPRequestHandler, limit: int = 512 * 1024 * 1024) -> bytes:
    length = int(handler.headers.get("Content-Length") or 0)
    if length <= 0:
        return b""
    if length > limit:
        raise ApiError(413, "文件过大")
    return handler.rfile.read(length)


def _session_cookie(token: str, max_age: int) -> str:
    """会话 cookie。

    HttpOnly：JS 读不到，XSS 也偷不走。
    SameSite=Lax：跨站 POST 不带 cookie，顺手挡掉 CSRF；同站（含不同端口）的
    `<img>` / `<video>` 直连照常带，素材才显示得出来。
    """
    return f"{SESSION_COOKIE}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={max_age}"


# ------------------------------ 文件系统浏览 ------------------------------


def fs_roots() -> list[dict]:
    """Windows 给盘符，其它系统给 /。"""
    out: list[dict] = []
    if os.name == "nt":
        import string

        for letter in string.ascii_uppercase:
            path = Path(f"{letter}:\\")
            if path.exists():
                out.append({"name": f"{letter}:", "path": str(path)})
    if not out:
        out.append({"name": "/", "path": "/"})
    home = Path.home()
    out.insert(0, {"name": f"主目录（{home.name}）", "path": str(home)})
    return out


def fs_children(path: str) -> dict:
    base = Path(path).expanduser()
    if not base.is_dir():
        raise ApiError(404, f"目录不存在：{base}")
    dirs = []
    try:
        for entry in sorted(base.iterdir(), key=lambda p: p.name.lower()):
            if entry.name.startswith("."):
                continue
            try:
                if entry.is_dir():
                    dirs.append({"name": entry.name, "path": str(entry)})
            except OSError:
                continue
    except PermissionError as exc:
        raise ApiError(403, f"没有权限读取：{base}") from exc
    parent = base.parent
    return {
        "path": str(base),
        "parent": str(parent) if str(parent) != str(base) else None,
        "dirs": dirs,
    }


# ------------------------------ ComfyUI 转发 ------------------------------

DEFAULT_COMFY = "http://127.0.0.1:8188"
#: 独立视频服务 h3svc 的默认监听地址（它的 `--port` 默认就是 8190）。
DEFAULT_H3 = "http://127.0.0.1:8190"
_COMFY_TIMEOUT = 30.0

# ★ 本机设了 HTTPS_PROXY=127.0.0.1:60155，urllib 默认会读环境变量，
#   把 127.0.0.1 的请求也送去代理 → 502。这里显式挂一个空代理的 opener。
#   本机服务（ComfyUI / 聚合模型）一律走它；名字不叫 comfy 是因为两边共用。
_LOCAL_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _blocked_target(host: str) -> str | None:
    """这个主机名/地址是不是"绝对不该由后端替用户去访问"的。返回原因或 None。

    为什么只挡这几类而不是一刀切只准回环：ComfyUI 可能就在隔壁工位那台机器上
    （局域网），一刀切会把正常用法也禁掉。真正的风险是**链路本地地址** ——
    云主机的元数据服务（169.254.169.254）就在那儿，一个带鉴权的用户可以让
    后端去取它并把内容原样返回，凭据就到手了。0.0.0.0/组播/保留地址同理，
    没有任何合法的 ComfyUI 会挂在上面。
    """
    import ipaddress
    import socket

    name = (host or "").strip().strip("[]").lower()
    if not name:
        return "地址里没有主机名"

    def verdict(ip: ipaddress._BaseAddress) -> str | None:
        # 回环优先放行：::1 在 ipaddress 里同时被标成 reserved（::/8 整段保留），
        # 先判 reserved 会把 localhost 一起毙掉 —— 而那正是最常用的地址。
        if ip.is_loopback:
            return None
        if ip.is_link_local:
            return "链路本地地址（云主机元数据服务在这段，禁止访问）"
        if ip.is_multicast or ip.is_unspecified or ip.is_reserved:
            return "保留/组播/未指定地址"
        return None

    # 字面量 IP 直接判；域名先解析 —— 否则 `evil.example.com` 指到
    # 169.254.169.254 就绕过去了。
    try:
        return verdict(ipaddress.ip_address(name))
    except ValueError:
        pass

    try:
        infos = socket.getaddrinfo(name, None)
    except OSError:
        # 解析不了：让后面的连接去报错，别把它当成安全结论
        return None
    for info in infos:
        try:
            ip = ipaddress.ip_address(str(info[4][0]).split("%")[0])
        except ValueError:
            continue
        reason = verdict(ip)
        if reason:
            return f"{name} 解析到 {ip}：{reason}"
    return None


def comfy_base(raw: str, label: str = "ComfyUI") -> str:
    base = (raw or DEFAULT_COMFY).strip().rstrip("/")
    if not base.lower().startswith(("http://", "https://")):
        base = "http://" + base
    reason = _blocked_target(urlparse(base).hostname or "")
    if reason:
        raise ApiError(400, f"不接受这个 {label} 地址：{reason}")
    return base


def h3_base(raw: str) -> str:
    """h3svc 地址：留空就用 8190，其余校验同 ComfyUI（只准本机）。"""
    return comfy_base((raw or "").strip() or DEFAULT_H3, label="h3svc")


def comfy_call(
    base: str,
    method: str,
    path: str,
    *,
    body: Any = None,
    raw: bytes | None = None,
    content_type: str | None = None,
    timeout: float = _COMFY_TIMEOUT,
    label: str = "ComfyUI",
) -> tuple[int, str, bytes]:
    """转发一次本机服务请求，返回 `(status, content_type, payload)`。

    ComfyUI 和聚合模型服务共用这个出口，`label` 只改错误里那句人话 ——
    以前不管打到谁都写「连不上 ComfyUI」，把 8790 卡在装模型的故障
    误导成「ComfyUI 没起」。

    HTTPError 不是异常场景 —— 对面用它报"队列已满""节点校验失败"，
    状态码和响应体都要原样带回给前端，否则用户只看到一句 502。
    """
    base = comfy_base(base)
    url = base + (path if path.startswith(("/")) else "/" + path)
    try:
        return transfer.request(
            base, method, path, body=body, raw=raw,
            content_type=content_type, timeout=timeout,
        )
    except transfer.TransferError as exc:
        if exc.status == 504:
            # 读超时 ≠ 连不上：服务在线，只是这一跑没在时限内回来。
            # 说清楚「还在执行 / 多半卡在装模型」，比让人去检查网线有用。
            raise ApiError(
                504,
                f"{label} 等了 {timeout:.0f}s 没返回（{url}）：请求可能仍在执行，"
                "多半卡在装模型或 worker 没响应。先查 /v1/status，不是网络断开",
            ) from exc
        raise ApiError(502, f"连不上 {label}（{url}）：{exc.message}") from exc


def hub_call(
    base: str,
    method: str,
    path: str,
    *,
    body: Any = None,
    raw: bytes | None = None,
    content_type: str | None = None,
    timeout: float = _COMFY_TIMEOUT,
) -> tuple[int, str, bytes]:
    """聚合模型队列专用出口：报错要说「聚合模型服务」，不要冒充 ComfyUI。"""
    return comfy_call(
        base, method, path, body=body, raw=raw,
        content_type=content_type, timeout=timeout, label="聚合模型服务",
    )


def _comfy_json_result(status: int, ct: str, payload: bytes) -> dict:
    text = payload.decode("utf-8", "replace")
    out: dict = {"status": status, "ok": 200 <= status < 400, "contentType": ct, "text": text}
    try:
        out["json"] = json.loads(text)
    except (json.JSONDecodeError, ValueError):
        pass
    return out


# ------------------------------ 聚合模型服务：模型列表 ------------------------------

#: 只代理回环地址。前端会把 baseUrl 一起带上来（会话 Key 不落盘，后端查不到），
#: 所以这里必须自己把关：不然任何登录用户都能拿这个接口去探内网 / 任意端口。
_LOCAL_HOSTS = ("127.0.0.1", "localhost", "::1")


def hub_root(raw: str) -> str:
    """把供应商的 baseUrl 归一成聚合服务的根（`…/v1`），不是回环地址就拒绝。"""
    base = (raw or "").strip().rstrip("/")
    if not base.lower().startswith(("http://", "https://")):
        base = "http://" + base
    parsed = urlparse(base)
    if (parsed.hostname or "").lower() not in _LOCAL_HOSTS:
        raise ApiError(400, "只代理本机聚合服务：这个地址不是回环地址")
    root = re.match(r"^.*?/v\d+", parsed.path or "")
    return f"{parsed.scheme}://{parsed.netloc}{root.group(0) if root else '/v1'}"


def hub_list_models(raw_base: str, api_key: str = "") -> dict:
    """`GET {root}/models` 由后端发。

    为什么不让浏览器直连：聚合服务和其余几条队列走的是同一个出口，
    浏览器直连会被 CORS / 本机代理挡；模型列表和真正的调用还必须对得上，
    否则用户在下拉里选得出一个发不出去的模型。
    """
    root = hub_root(raw_base)
    url = root + "/models"
    headers = {"Accept": "application/json"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    req = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with _LOCAL_OPENER.open(req, timeout=20) as resp:
            payload = resp.read()
    except urllib.error.HTTPError as exc:
        detail = ""
        try:
            detail = exc.read().decode("utf-8", "replace")[:300]
        except Exception:  # noqa: BLE001
            detail = ""
        raise ApiError(502, f"聚合服务回 {exc.code}{('：' + detail) if detail else ''}") from exc
    except Exception as exc:  # noqa: BLE001
        raise ApiError(502, f"连不上聚合服务（{root}）：{type(exc).__name__}: {exc}") from exc

    try:
        data = json.loads(payload.decode("utf-8", "replace")) if payload else {}
    except ValueError as exc:
        raise ApiError(502, "聚合服务返回的不是 JSON") from exc

    rows = data.get("data") if isinstance(data, dict) else None
    if not isinstance(rows, list) and isinstance(data, dict):
        rows = data.get("models")
    models: list[str] = []
    for row in rows if isinstance(rows, list) else []:
        if isinstance(row, str):
            models.append(row)
        elif isinstance(row, dict):
            mid = row.get("id") or row.get("name")
            if mid:
                models.append(str(mid))
    return {"models": models}


# ------------------------------ 成片留档 ------------------------------

#: 留档视频的键 → 磁盘文件名。键只保留 ASCII，因为要拼进 SAFE_FILE_RE 校验的
#: 文件名；中文段名（"结尾"之类）在键里统一折成 `-`。
_CLIP_KEY_RE = re.compile(r"[^A-Za-z0-9_-]+")


def clip_key(raw: str) -> str:
    key = _CLIP_KEY_RE.sub("-", str(raw or "")).strip("-")[:48]
    return key or "clip"


def clip_filename(key: str) -> str:
    return f"clip_{clip_key(key)}.mp4"


def stored_clips(ws: Any, pid: str) -> list[dict]:
    """留档清单里**磁盘上真有文件**的那些。

    `clips.json` 只是登记：文件可能被手工删掉，上一次也可能没收全。列表一旦
    把这种条目摆出去，面板上就是一个永远播不了的播放器 —— 剧本台里能播的，
    必须是剧本台里存着的。
    """
    out: list[dict] = []
    for row in ws.get_clips(pid):
        key = str(row.get("key") or "")
        if not key:
            continue
        if ws.asset_path(pid, clip_filename(key)).is_file():
            out.append(row)
    return out


# --------------------------- 模板试拍留档 ---------------------------

#: 试次 id → 磁盘文件名。id 本来就只有 `tr_` + 时间戳 + 随机尾，这里仍然过一遍：
#: 前端传什么都不能决定磁盘路径。
_TPL_TRIAL_RE = re.compile(r"[^A-Za-z0-9_-]+")


def template_clip_name(trial_id: str) -> str:
    safe = _TPL_TRIAL_RE.sub("-", str(trial_id or "")).strip("-")[:72]
    return f"tpl_{safe or 'trial'}.mp4"


def looks_like_mp4(path: Path) -> bool:
    """粗检它到底是不是一段视频。

    为什么要这一步：`/minimax/director_opt/segment_clip` 在片段还没出、或者
    节点报错时，可能回一个 200 的 JSON 错误体。不校验的话，这份 JSON 会被
    当成 mp4 存进 `templates/clips/`，试次从此指着一个永远播不了的文件 ——
    而界面上「已收进剧本台」的标记还是绿的。宁可当次报失败，下轮再收。
    """
    try:
        with path.open("rb") as fh:
            head = fh.read(16)
    except OSError:
        return False
    if len(head) < 12:
        return False
    # ISO BMFF：前 4 字节是 box 长度，紧跟 `ftyp`（少数片段是 `moov` / `free`）
    return head[4:8] in (b"ftyp", b"moov", b"free", b"mdat")


def download_comfy_media(url: str, target: Path) -> int:
    """把远端的一个产物**流式**落到本地文件，返回字节数。

    为什么不用 `comfy_call` 再 `write_bytes`：整片动辄几百兆，读进内存再落盘
    在这台机器上会直接把后端顶到内存峰值；而且它一旦超时，写了一半的文件会
    留在目录里被当成"已经留好了"。`transfer.stream_to_file` 先写 `.part`，
    完整收完才 `os.replace`，中途失败就把临时文件删掉 —— 留档这件事不能有
    "看起来有"的中间态。
    """
    return transfer.stream_to_file(url, target, timeout=transfer.DOWNLOAD_TIMEOUT)


def _download_many(tasks: list[tuple[str, str, Path]],
                   *, workers: int = transfer.DOWNLOAD_WORKERS) -> dict[str, dict]:
    """并发收片：``(key, url, target)`` → ``key`` 对应的结果。

    段片段几兆一个，串行收是一段一段等往返；并发收齐再一次性入库。
    结果里要么 ``{"size": n}``，要么 ``{"error": exc}`` —— 分类交给调用方，
    这里不吞错误，也不替调用方决定哪个失败算哪种状态。
    """
    out: dict[str, dict] = {}
    if not tasks:
        return out

    def one(job: tuple[str, str, Path]) -> tuple[str, dict]:
        key, url, target = job
        try:
            return key, {"size": download_comfy_media(url, target)}
        except Exception as exc:  # noqa: BLE001 —— 交给调用方分拣
            return key, {"error": exc}

    if len(tasks) == 1:
        key, result = one(tasks[0])
        out[key] = result
        return out
    with ThreadPoolExecutor(max_workers=min(workers, len(tasks))) as pool:
        for key, result in pool.map(one, tasks):
            out[key] = result
    return out


# ------------------------------ 本机目录扫描 ------------------------------

# 模型子目录 → 逻辑类别。多个子目录可以归到同一类别（前端下拉会合并），
# 因为自定义节点常常自己开一个目录（latent_upscale_models 就是 H3 自己加的）。
MODEL_DIR_KINDS: dict[str, str] = {
    "checkpoints": "model",
    "unet": "model",
    "diffusion_models": "model",
    "loras": "lora",
    "vae": "vae",
    "clip": "clip",
    "text_encoders": "clip",
    "clip_vision": "clip_vision",
    "latent_upscale_models": "upscale",
    "upscale_models": "upscale",
    "controlnet": "controlnet",
    "model_patches": "patch",
    "audio_encoders": "audio",
    "moss_transcribe_diarize": "audio",
}

MODEL_EXTS = {".safetensors", ".ckpt", ".pt", ".pth", ".bin", ".gguf", ".sft", ".onnx"}

# 常见安装位置。用户没填 root 时按这个顺序探测，命中第一个存在的即可。
COMFY_ROOT_HINTS = [
    "C:/Users/于玉宇/Desktop/comfyui/ComfyUI",
    "C:/Users/于玉宇/Desktop/ComfyUI",
    "D:/ComfyUI",
    "C:/ComfyUI",
]


def guess_comfy_root() -> str:
    for p in COMFY_ROOT_HINTS:
        if Path(p).is_dir():
            return p
    return ""


def _safe_under(root: Path, target: Path) -> bool:
    """target 必须在 root 之内 —— 这个接口会读盘上的任意 json，不能让人传绝对路径。"""
    try:
        target.resolve().relative_to(root.resolve())
        return True
    except ValueError:
        return False


def local_models(root_raw: str) -> dict:
    raw = (root_raw or "").strip()
    if not raw:
        raw = guess_comfy_root()
    root = Path(raw)
    exists = root.is_dir()
    if not exists:
        return {
            "ok": False,
            "root": str(root),
            "exists": False,
            "reason": f"目录不存在：{root}",
            "dirs": {},
            "counts": {},
        }

    mdir = root / "models"
    dirs: dict[str, list[str]] = {}
    seen: dict[str, set[str]] = {}
    if mdir.is_dir():
        for child in sorted(mdir.iterdir()):
            if not child.is_dir():
                continue
            kind = MODEL_DIR_KINDS.get(child.name)
            if not kind:
                continue
            bucket = dirs.setdefault(kind, [])
            names = seen.setdefault(kind, set())
            for f in sorted(child.rglob("*")):
                if f.is_file() and f.suffix.lower() in MODEL_EXTS:
                    # ComfyUI 的 Combo 值相对的是**类别目录**（models/vae/），不是
                    # models/ 根：填 "vae/xxx.safetensors" 节点会找不到文件。
                    # 真正的子目录要留着（"sub/xxx.safetensors" 才是合法值）。
                    name = f.relative_to(child).as_posix()
                    # clip / text_encoders 等多个目录归同一类别，同名文件只留一份
                    if name not in names:
                        names.add(name)
                        bucket.append(name)

    return {
        "ok": True,
        "root": str(root),
        "exists": True,
        "dirs": dirs,
        "counts": {k: len(v) for k, v in sorted(dirs.items())},
    }


def _workflow_format(doc: Any) -> str:
    """区分界面格式和 API 格式。

    界面格式顶层有 `nodes`（list）和 `links`；API 格式是 `{id: {class_type, inputs}}`。
    这个判断必须准 —— 用界面格式去注入参数会整体错位。
    """
    if isinstance(doc, dict):
        if isinstance(doc.get("nodes"), list):
            return "ui"
        if doc and all(isinstance(v, dict) and "class_type" in v for v in doc.values()):
            return "api"
    return "unknown"


def local_workflows(root_raw: str) -> dict:
    root = Path((root_raw or "").strip() or guess_comfy_root())
    if not root.is_dir():
        return {"ok": False, "root": str(root), "exists": False, "items": []}

    wdir = root / "user" / "default" / "workflows"
    items = []
    if wdir.is_dir():
        for f in sorted(wdir.rglob("*.json")):
            fmt = "unknown"
            nodes = 0
            try:
                doc = json.loads(f.read_text(encoding="utf-8", errors="replace"))
                fmt = _workflow_format(doc)
                nodes = len(doc) if fmt == "api" else len(doc.get("nodes", []))
            except (json.JSONDecodeError, ValueError, OSError):
                fmt = "broken"
            items.append(
                {
                    "name": f.stem,
                    "path": str(f.relative_to(root)).replace("\\", "/"),
                    "abs": str(f),
                    "format": fmt,
                    "nodes": nodes,
                    "size": f.stat().st_size,
                }
            )
    return {"ok": True, "root": str(root), "exists": True, "dir": str(wdir), "items": items}


def local_read(root_raw: str, rel: str) -> dict:
    root = Path((root_raw or "").strip() or guess_comfy_root())
    if not root.is_dir():
        raise ApiError(400, f"根目录不存在：{root}")
    target = (root / rel).resolve()
    if not _safe_under(root, target):
        raise ApiError(403, "只能读 ComfyUI 根目录内的文件")
    if not target.is_file():
        raise ApiError(404, f"文件不存在：{target}")
    if target.stat().st_size > 32 * 1024 * 1024:
        raise ApiError(413, "文件超过 32MB，不像工作流")
    return {"ok": True, "path": rel, "text": target.read_text(encoding="utf-8", errors="replace")}


# ------------------------------ 显卡 ------------------------------

#: 导演节点的两个历史 class_type —— 选卡枚举挂在其中之一上
_DIRECTOR_NODE_TYPES = ("ComfyMiniMaxH3DirectorOpt", "MiniMaxH3DirectorOpt")


def local_gpus() -> dict:
    """本机物理卡（nvidia-smi 直读）。

    ComfyUI 没起也给得出来 —— 用户是先想好"我要用哪几张卡"，才去起
    ComfyUI 的。所以这一半必须独立于 ComfyUI 进程。
    """
    import shutil
    import subprocess

    out: dict[str, Any] = {"ok": False, "gpus": [], "reason": ""}
    exe = shutil.which("nvidia-smi")
    if not exe:
        out["reason"] = "PATH 里找不到 nvidia-smi，读不到显卡列表"
        return out
    try:
        proc = subprocess.run(
            [
                exe,
                "--query-gpu=index,name,memory.total,memory.used,utilization.gpu",
                "--format=csv,noheader,nounits",
            ],
            capture_output=True,
            text=True,
            timeout=20,
        )
    except Exception as exc:  # noqa: BLE001 - 探测失败要如实报，不能让前端白等
        out["reason"] = f"nvidia-smi 执行失败：{exc}"
        return out
    if proc.returncode != 0:
        out["reason"] = (proc.stderr or proc.stdout or "nvidia-smi 返回非零").strip()[:300]
        return out

    gpus = []
    for line in (proc.stdout or "").splitlines():
        parts = [p.strip() for p in line.split(",")]
        if len(parts) < 5:
            continue
        try:
            gpus.append(
                {
                    "index": int(parts[0]),
                    "name": parts[1],
                    "memoryTotal": int(float(parts[2])),
                    "memoryUsed": int(float(parts[3])),
                    "util": int(float(parts[4])),
                }
            )
        except ValueError:
            continue
    out["ok"] = True
    out["gpus"] = gpus
    if not gpus:
        out["reason"] = "nvidia-smi 没列出任何显卡"
    return out


def h3_gpu_view(base: str) -> dict:
    """h3svc 侧：副本明细（选中号 = 副本号，名字取目标机自己的显卡）。

    ``/v1/health`` 现在直接给 ``gpus``（每副本的物理卡号 / 名字 / 已加载）以及
    ``cuda_devices``（目标机全部可见卡）。旧服务只给设备串，按 ``devices`` 兜底；
    两者都没有时才返回空壳，前端退化成手填。
    """
    info: dict[str, Any] = {
        "online": False,
        "visible": 0,
        "devices": [],
        "physical": [],
        "exposed": 0,
    }
    try:
        status, _, data = comfy_call(base, "GET", "/v1/health", timeout=8)
        if status >= 400:
            return info
        snapshot = json.loads(data.decode("utf-8", "replace"))
    except Exception:  # noqa: BLE001
        return info
    if not isinstance(snapshot, dict):
        return info
    gpus = snapshot.get("gpus")
    devices = snapshot.get("devices")
    replicas = snapshot.get("replicas")
    rows: list[dict[str, Any]] = []
    if isinstance(gpus, list) and gpus:
        for i, raw in enumerate(gpus):
            row = raw if isinstance(raw, dict) else {}
            index = row.get("index")
            free = row.get("vramFree")
            rows.append(
                {
                    "index": int(index) if isinstance(index, int) else i,
                    "replica": int(row.get("replica", i) or 0),
                    "device": str(row.get("device") or f"cuda:{i}"),
                    "name": str(row.get("name") or row.get("device") or f"cuda:{i}"),
                    "vramTotal": int(row.get("vramTotal") or 0),
                    "vramFree": int(free) if isinstance(free, (int, float)) else None,
                    "loaded": bool(row.get("loaded")),
                }
            )
    elif isinstance(devices, list) and devices:
        rows = [
            {
                "index": i,
                "replica": i,
                "device": str(d),
                "name": str(d),
                "vramTotal": 0,
                "loaded": bool(
                    (replicas[i] or {}).get("models_loaded")
                    if isinstance(replicas, list) and i < len(replicas)
                    else False
                ),
            }
            for i, d in enumerate(devices)
        ]
    elif isinstance(replicas, list):
        rows = [
            {
                "index": i,
                "replica": i,
                "device": str((r or {}).get("device") or f"cuda:{i}"),
                "name": str((r or {}).get("device") or f"cuda:{i}"),
                "vramTotal": 0,
                "loaded": bool((r or {}).get("models_loaded")),
            }
            for i, r in enumerate(replicas)
            if isinstance(r, dict)
        ]
    physical = [
        {
            "index": int((row or {}).get("index", i)),
            "name": str((row or {}).get("name") or f"cuda:{i}"),
            "vramTotal": int((row or {}).get("vramTotal") or 0),
            "vramFree": (
                int((row or {}).get("vramFree"))
                if isinstance((row or {}).get("vramFree"), (int, float))
                else None
            ),
        }
        for i, row in enumerate(snapshot.get("cuda_devices") or [])
        if isinstance(row, dict)
    ]
    info["online"] = True
    info["devices"] = rows
    info["visible"] = len(rows)
    info["exposed"] = len(rows)
    info["physical"] = physical
    return info


def comfy_gpu_view(base: str) -> dict:
    """ComfyUI 侧：可见了几张卡，以及节点此刻真实的选卡枚举。

    枚举是从 ``/object_info`` 现取的，不是前端猜的固定预设 —— 节点那边用
    ``itertools.combinations`` 枚举可见卡的全部子集，所以可见 4 张就是
    ``关闭 + 15 种组合``。ComfyUI 没起时返回 online=False，前端退化成自由输入。
    """
    info: dict[str, Any] = {"online": False, "visible": 0, "options": [], "devices": []}
    try:
        status, _, data = comfy_call(base, "GET", "/system_stats", timeout=8)
    except Exception:  # noqa: BLE001
        return info
    if status >= 400:
        return info
    try:
        stats = json.loads(data.decode("utf-8", "replace"))
    except Exception:  # noqa: BLE001
        stats = {}
    devices = stats.get("devices") or []
    info["online"] = True
    info["devices"] = [
        {
            "index": i,
            "name": str(d.get("name") or ""),
            "vramTotal": int(d.get("vram_total") or 0),
        }
        for i, d in enumerate(devices)
    ]
    info["visible"] = len(devices)

    for node_type in _DIRECTOR_NODE_TYPES:
        try:
            status, _, data = comfy_call(
                base, "GET", f"/object_info/{node_type}", timeout=25
            )
        except Exception:  # noqa: BLE001
            continue
        if status >= 400:
            continue
        try:
            node = json.loads(data.decode("utf-8", "replace"))
        except Exception:  # noqa: BLE001
            continue
        node = (node or {}).get(node_type) or {}
        inputs = node.get("input") or {}
        for bucket in ("optional", "required"):
            entry = (inputs.get(bucket) or {}).get("pipeline_cards")
            if not entry:
                continue
            opts = entry[0] if isinstance(entry, (list, tuple)) and entry else None
            if isinstance(opts, list) and opts:
                info["options"] = [str(o) for o in opts]
                return info
    return info


# ------------------------------ 节点源码扫描（带缓存） ------------------------------

_NODE_SCAN_CACHE: dict[str, tuple[float, dict]] = {}
_NODE_SCAN_TTL = 300.0


def cached_node_scan(root_raw: str) -> dict:
    import time

    from nodes_scan import scan_node_sources

    raw = (root_raw or "").strip() or guess_comfy_root()
    now = time.time()
    hit = _NODE_SCAN_CACHE.get(raw)
    if hit and now - hit[0] < _NODE_SCAN_TTL:
        out = dict(hit[1])
        out["cached"] = True
        return out
    result = scan_node_sources(raw)
    result["cached"] = False
    _NODE_SCAN_CACHE[raw] = (now, result)
    return result


# ------------------------------ 路由实现 ------------------------------


def _watcher() -> runwatch.RunWatcher:
    """拿到进程内那个看守；没初始化就是启动没接上，不该静默返回空表。"""
    watcher = runwatch.instance()
    if watcher is None:
        raise ApiError(503, "后端运行看守还没起来（重启剧本台后端即可）")
    return watcher


def _h3_target(job_id: str, query: dict) -> tuple[str, str]:
    """剧本台任务 / h3svc 任务 id → ``(h3svc 地址, h3svc 任务 id)``。

    产物地址里记的是 h3svc 的任务 id；任务表还在就用它带出地址，任务被清档
    了就得带 ``?base=``（导出/取片的 URL 里已经带上）。
    """
    wanted = str(job_id or "").strip()
    if not wanted:
        raise ApiError(400, "缺少任务 id")
    watcher = _watcher()
    rows = watcher.list_jobs()
    for row in rows:
        if row.get("id") == wanted:
            return h3_base(str(row.get("baseUrl") or "")), str(row.get("promptId") or wanted)
    for row in rows:
        if wanted in (row.get("promptId"), row.get("h3JobId")):
            return h3_base(str(row.get("baseUrl") or "")), str(row.get("promptId") or wanted)
    raw = query.get("base", [""])[0]
    if raw:
        return h3_base(raw), wanted
    raise ApiError(404, f"找不到任务 {job_id} 对应的 h3svc 地址（可带 base 参数）")


def _h3_clip_source(item: dict) -> dict[str, Any]:
    """把一条「要收的产物」解析成 h3svc 上的取片地址。

    优先按任务 id（``jobId`` / ``h3JobId``）定位；模板试拍这类只给了
    「base + 段号」的调用，退回到已完成任务里找最近一条含该段的。

    ``origin='export'`` 的条目来自「导出」：h3svc 把导出片写在
    ``output/<job>/exports/``，只有 ``/exports/{name}`` 取得到；
    任务自身的段片段/整片仍在 ``/files/{name}``。
    """
    base = h3_base(str(item.get("base") or ""))
    index = int(item.get("index") or 0)
    watcher = runwatch.instance()
    rows = watcher.list_jobs() if watcher else []
    job_id = str(item.get("jobId") or "").strip()
    h3id = str(item.get("h3JobId") or "").strip()
    origin = "export" if str(item.get("origin") or "") == "export" else "output"

    job: dict[str, Any] | None = None
    for row in rows:
        if job_id and row.get("id") == job_id:
            job = row
            break
        if h3id and h3id in (row.get("promptId"), row.get("h3JobId")):
            job = row
            break
    if job is None and not job_id and not h3id:
        for row in rows:
            if str(row.get("status") or "") != "done":
                continue
            if base and h3_base(str(row.get("baseUrl") or "")) != base:
                continue
            if any(
                isinstance(entry, dict)
                and isinstance(entry.get("segments"), list)
                and index in [int(x) for x in entry["segments"] if str(x).lstrip("-").isdigit()]
                for entry in row.get("outputs") or []
            ):
                job = row
                break
    if job is None:
        raise ApiError(404, "找不到这条产物对应的 h3svc 任务（可能任务已被清理）")

    hid = str(job.get("h3JobId") or job.get("promptId") or "")
    base = h3_base(str(job.get("baseUrl") or "")) or base
    filename = str(item.get("filename") or "").strip()
    if not filename:
        # 从任务产物反查出来的名字永远在 /files/ 下，不是导出目录
        origin = "output"
        for entry in job.get("outputs") or []:
            if not isinstance(entry, dict) or str(entry.get("kind") or "") != "video":
                continue
            segs = entry.get("segments")
            if isinstance(segs, list) and index in [int(x) for x in segs if str(x).lstrip("-").isdigit()]:
                filename = str(entry.get("filename") or "")
                break
    if not filename:
        raise ApiError(404, f"这次任务还没有第 {index + 1} 段的片段")
    path = (h3svc.export_file_path if origin == "export" else h3svc.file_path)
    source = {"base": base, "job": hid, "filename": filename}
    if origin == "export":
        # 只给导出条目加 origin：任务产物沿用旧出处串，已留档的不会因改动重搬一遍
        source["origin"] = "export"
    return {
        "base": base,
        "h3JobId": hid,
        "filename": filename,
        "url": base + path(hid, filename),
        "source": source,
    }


def _indices_of(value: Any) -> list[int]:
    if isinstance(value, str):
        parts: list[Any] = [p for p in value.split(",") if p.strip()]
    elif isinstance(value, (list, tuple)):
        parts = list(value)
    else:
        return []
    out: list[int] = []
    for item in parts:
        try:
            n = int(str(item).strip())
        except (TypeError, ValueError):
            continue
        if n >= 0 and n not in out:
            out.append(n)
    return out


def _products() -> products.ProductsHub:
    """段产物台账（后台同步多台 ComfyUI 的结果）。"""
    hub = products.instance()
    if hub is None:
        raise ApiError(503, "后端段产物台账还没起来（重启剧本台后端即可）")
    return hub


def _hub_queue() -> hubwatch.HubWatcher:
    """聚合模型队列的进程内单例，口径同 _watcher()。"""
    queue = hubwatch.instance()
    if queue is None:
        raise ApiError(503, "后端聚合模型队列还没起来（重启剧本台后端即可）")
    return queue


#: 固化音色走队列时，这个 HTTP 请求最多等多久。
#: 前端给这条请求的超时是 360s，这里留足余量；排队排不上就如实说"还在排队"，
#: 比假装失败让用户再点一次（又多一个排队任务）好。
VOICE_FIX_WAIT_SEC = 300.0


def _voice_fix_queued(body: dict) -> dict:
    """固化音色：走 hub 单卡队列，不再自己起第二个 s2.exe。

    固化是一次性进程，自己就要一份 5GB 权重（见 voice.fix）。以前这个接口直接
    同步调 voice_service.fix()：用户点两下「固化」就是两个 5GB 进程同时上卡，
    加上常驻模型三个一起抢同一张显卡 —— 结果是全都变慢、显存不够就 OOM。
    队列是单线程串行的，扔进去就天然排队；顺带还能和生图/生视频共享同一套
    「谁先上卡」的秩序。

    队列没起来（命令行 / 测试）时退回直连，行为跟以前一致，不给这类环境添麻烦。
    """
    queue = hubwatch.instance()
    if queue is None:
        return voice_service.fix(
            str(body.get("sample") or ""),
            str(body.get("desc") or ""),
            int(body.get("seed") or 0),
            body.get("text"),
            force=bool(body.get("force")),
        )
    job = queue.submit(
        {
            "kind": "voice-fix",
            "label": "固化音色",
            "body": {
                "sample": str(body.get("sample") or ""),
                "desc": str(body.get("desc") or ""),
                "seed": int(body.get("seed") or 0),
                "text": body.get("text"),
                "force": bool(body.get("force")),
            },
        }
    )
    job_id = str(job.get("id") or "")
    deadline = time.time() + VOICE_FIX_WAIT_SEC
    while time.time() < deadline:
        current = queue.get(job_id)
        if current:
            status = str(current.get("status") or "")
            if status == "done":
                result = current.get("result")
                if not isinstance(result, dict) or not result:
                    raise ApiError(502, "固化完成但没拿到音色信息")
                try:
                    # 结果已经交回调用方，队列里这份就不用再等浏览器来认领
                    # —— 否则它会一直显示「跑完还没登记」，永远不肯被清理。
                    queue.mark_applied(job_id, files=[], result=True)
                except hubwatch.HubWatchError:
                    pass
                return result
            if status in ("error", "cancel"):
                raise ApiError(400, str(current.get("error") or "固化失败"))
        time.sleep(0.2)
    raise ApiError(
        504,
        "固化还在排队（前面还有任务在跑），稍后到「运行状态」看结果；"
        "这一跑不会丢，跑完会留在队列里",
    )


def _hub_local(kind: str, body: dict) -> tuple[str, bytes]:
    """队列里那几条本地音色任务（配音 / 设计音色 / 固化音色）的执行体。

    叫 voice 模块干活而不是直连聚合服务：speak 要在 hub 在位时用 hub、不在位时
    退回常驻 s2，回来的 float32 wav 还得转成 PCM16（浏览器放不了 fmtTag 3）；
    固化还要起 s2.exe 子进程。这些 `voice.py` 里各有一份，抄第二遍迟早对不上。

    返回形状特意跟一次 HTTP 调用对齐（content_type + 字节），这样音频落素材、
    JSON 进任务行这两条收尾就能和别的 kind 共用。
    """
    try:
        if kind == "voice":
            audio = voice_service.speak(str(body.get("voiceId") or ""), str(body.get("text") or ""))
            return "audio/wav", audio
        if kind == "voice-design":
            meta = voice_service.design(
                str(body.get("desc") or ""), int(body.get("seed") or 0), body.get("text")
            )
        else:
            meta = voice_service.fix(
                str(body.get("sample") or ""),
                str(body.get("desc") or ""),
                int(body.get("seed") or 0),
                body.get("text"),
                force=bool(body.get("force")),
            )
        return "application/json", json.dumps(meta, ensure_ascii=False).encode("utf-8")
    except voice_service.VoiceError as exc:
        # VoiceError 的 message 本来就是一句人话（"连不上 s2 合成服务…"），直接给界面
        raise hubwatch.HubWatchError(str(exc), 400) from exc
    except (TypeError, ValueError) as exc:
        raise hubwatch.HubWatchError(f"参数不对：{exc}", 400) from exc


def _json_of(raw: bytes) -> dict:
    try:
        body = json.loads(raw.decode("utf-8")) if raw else {}
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ApiError(400, f"请求体不是合法 JSON：{exc}") from exc
    if not isinstance(body, dict):
        raise ApiError(400, "请求体必须是一个 JSON 对象")
    return body


def route_get(parts: list[str], query: dict) -> tuple[int, Any]:
    ws = HOLDER.ws

    if parts == ["health"]:
        return 200, {"ok": True, "dataDir": str(ws.root)}

    if parts == ["config"]:
        return 200, {"dataDir": str(ws.root), "default": default_data_dir()}

    if parts == ["fs", "roots"]:
        return 200, {"roots": fs_roots()}

    if parts == ["fs", "children"]:
        return 200, fs_children(query.get("path", [""])[0] or str(Path.home()))

    if len(parts) == 2 and parts[0] == "all" and parts[1] in COLLECTIONS:
        # 全库查询（前端 db.<table>.toArray() 会用到）
        out: list[dict] = []
        for row in ws.list_index():
            pid = str(row.get("id") or "")
            if pid:
                out.extend(ws.get_collection(pid, parts[1]))
        return 200, out

    if parts == ["projects"]:
        ids = [r.get("id") for r in ws.list_index()]
        out = []
        for pid in ids:
            project = ws.get_project(str(pid or ""))
            if project:
                out.append(project)
        out.sort(key=lambda p: p.get("updatedAt") or 0, reverse=True)
        return 200, out

    if len(parts) == 2 and parts[0] == "projects":
        project = ws.get_project(parts[1])
        if project is None:
            raise ApiError(404, "项目不存在")
        return 200, project

    if len(parts) == 3 and parts[0] == "projects" and parts[2] in COLLECTIONS:
        return 200, ws.get_collection(parts[1], parts[2])

    if len(parts) == 3 and parts[0] == "projects" and parts[2] == "meta":
        return 200, ws.get_meta(parts[1])

    if len(parts) == 3 and parts[0] == "projects" and parts[2] == "revs":
        # 变更指纹：前端每几秒比一次，别处（另一个窗口 / 另一个人）改过就同步。
        # 只 stat 文件、不读内容，几十字节的响应，轮询也压得住。
        if ws.get_project(parts[1]) is None:
            raise ApiError(404, "项目不存在")
        return 200, ws.collection_revs(parts[1])

    if len(parts) == 3 and parts[0] == "projects" and parts[2] == "files":
        # 素材文件名列表。刻意不挂在 /assets 上：那个路径是 assets 集合本身
        return 200, {"files": ws.list_assets(parts[1])}

    if len(parts) == 4 and parts[0] == "projects" and parts[2] == "assets":
        path = ws.asset_path(parts[1], unquote(parts[3]))
        if not path.is_file():
            raise ApiError(404, "素材不存在")
        # 视频素材走 __media__（_stream_local 支持 Range）：__file__ 是整份
        # read_bytes 吐出去，<video> 既拖不了进度，也要先下完才出第一帧。
        # 图片不需要 Range，仍走原来那条轻量的路。
        if path.suffix.lower() in STORY_VIDEO_EXTS:
            return 200, {"__media__": str(path)}
        return 200, {"__file__": str(path)}

    # ---- 成片留档 ----
    #
    # 视频本体放在 `assets/` 下（打包项目时会被一起带走），元数据单独一份
    # `clips.json`。这里按**键**取，不按文件名：键是稳定的（seg01 / full），
    # 而文件名带 clip_ 前缀与固定扩展名，属于实现细节，别让前端记住它。
    if len(parts) == 3 and parts[0] == "projects" and parts[2] == "clips":
        return 200, {"items": stored_clips(ws, parts[1])}

    if len(parts) == 4 and parts[0] == "projects" and parts[2] == "clips":
        key = clip_key(unquote(parts[3]))
        row = next((r for r in ws.get_clips(parts[1]) if r.get("key") == key), None)
        if row is None:
            raise ApiError(404, "没有这条留档")
        path = ws.asset_path(parts[1], clip_filename(key))
        if not path.is_file():
            # 登记还在、文件被人手工删了：明说，别回一个空视频让人以为没声
            raise ApiError(404, "留档文件已经不在了（可能被手工删掉），重新留一份即可")
        # 走 __media__ 而不是 __file__：视频要 Range，__file__ 那条路是整份吐
        return 200, {"__media__": str(path)}

    if len(parts) == 3 and parts[0] == "projects" and parts[2] == "export":
        project = ws.get_project(parts[1])
        if project is None:
            raise ApiError(404, "项目不存在")
        # dry=1：只回装箱单（有几个集 / 多少素材 / 几个音色包 / 哪些包本机就没有），
        # 前端先把它摆给用户看，再决定要不要真的下载一个几百兆的包。
        if query.get("dry", [""])[0] in ("1", "true", "yes"):
            try:
                return 200, ws.bundle_manifest(parts[1])
            except WorkspaceError as exc:
                raise ApiError(400, str(exc)) from exc
        try:
            payload = ws.export_project(parts[1], str(project.get("name") or ""))
        except WorkspaceError as exc:
            raise ApiError(400, str(exc)) from exc
        name = "".join(c if c not in '\\/:*?"<>|' else "_" for c in str(project.get("name") or "project"))
        return 200, {"__download__": payload, "__name__": f"{name}.剧本台项目.zip"}

    if parts == ["export-all"]:
        return 200, {"__download__": ws.export_all(), "__name__": "剧本台-全部数据.zip"}

    if parts == ["providers"]:
        return 200, ws.get_providers()

    if parts == ["media"]:
        # 播放缓存（剧本台自己存的视频）的占用情况。给设置页显示一句
        # "媒资 X 份 / Y GB"，也方便用户看清楚磁盘被谁占着。
        return 200, medialib.stats()

    if len(parts) == 2 and parts[0] == "kv":
        found, value = ws.get_kv(unquote(parts[1]))
        return 200, {"found": found, "value": value}

    if parts == ["voice", "status"]:
        # 两个引擎是否活着、音色包目录在哪、设计用的参考文本是什么。
        # 前端拿它决定"能不能点设计"，也拿 designText 保证固化时文本逐字一致。
        return 200, voice_service.status()

    if parts == ["voice", "wav"]:
        # 候选音色的试听：<audio src> 直接挂这个 URL。
        # 只认 design 目录里的文件名，不接受任意路径。
        path = voice_service.design_path(query.get("name", [""])[0])
        return 200, {"__raw__": path.read_bytes(), "__type__": "audio/wav"}

    if parts == ["comfy", "local"]:
        # 本机扫描：模型目录 / 工作流文件 / 读文件内容 / 节点源码。
        # 这一组不碰 ComfyUI 进程 —— ComfyUI 没起时模型和参数也该能看见。
        root = query.get("root", [""])[0]
        kind = query.get("kind", ["models"])[0]
        if kind == "workflows":
            return 200, local_workflows(root)
        if kind == "read":
            rel = query.get("path", [""])[0]
            if not rel:
                raise ApiError(400, "缺少 path")
            return 200, local_read(root, unquote(rel))
        if kind == "guess":
            return 200, {"root": guess_comfy_root()}
        if kind == "nodes":
            # 静态扫节点源码。一次要 5~6 秒，必须缓存，否则前端每翻一页都卡一下。
            return 200, cached_node_scan(root)
        return 200, local_models(root)

    if parts == ["comfy", "gpus"]:
        # 选卡：本机物理卡（nvidia-smi）+ ComfyUI 此刻可见的卡与节点枚举。
        # 三者给全，前端才能让用户**任意**勾卡，并在不可选时说清楚为什么。
        base = comfy_base(query.get("base", [""])[0])
        payload = local_gpus()
        payload["comfy"] = comfy_gpu_view(base)
        payload["base"] = base
        return 200, payload

    if parts == ["comfy", "view"]:
        # 产物回收：图片/视频直接透传，前端 <img>/<video> 可以挂这个 URL
        base = comfy_base(query.get("base", [""])[0])
        qs = urlencode(
            {k: query.get(k, [""])[0] for k in ("filename", "subfolder", "type") if query.get(k)}
        )
        status, ct, data = comfy_call(base, "GET", "/view?" + qs, timeout=60)
        if status >= 400:
            raise ApiError(502, f"ComfyUI 取回产物失败（HTTP {status}）")
        return 200, {"__raw__": data, "__type__": ct}

    # ---- 运行任务（后端看守）----
    #
    # 任务表归后端：浏览器关掉也照样收进度、照样回收产物。前端只做展示。
    if parts == ["run", "jobs"]:
        return 200, {"jobs": _watcher().list_jobs(query.get("episode", [""])[0])}

    if len(parts) == 3 and parts[:2] == ["run", "jobs"]:
        job = _watcher().get(unquote(parts[2]))
        if job is None:
            raise ApiError(404, f"没有这个运行任务：{parts[2]}")
        return 200, job

    if parts == ["run", "watch"]:
        # 控制台要显示"后端到底连没连上 ComfyUI"，光看任务状态看不出来
        return 200, _watcher().status()

    if parts == ["run", "health"]:
        # h3svc 探活：前端连点前先确认服务在线，报错也直说
        base = h3_base(query.get("base", [""])[0])
        try:
            return 200, h3svc.health(comfy_call, base)
        except h3svc.H3Error as exc:
            raise ApiError(exc.status, exc.message) from exc

    if parts == ["run", "gpus"]:
        # 选卡：本机物理卡（nvidia-smi）+ h3svc 此刻看得见的副本。
        # 不再问 ComfyUI —— 剧本台只连 h3svc。
        base = h3_base(query.get("base", [""])[0])
        payload = local_gpus()
        payload["h3"] = h3_gpu_view(base)
        payload["base"] = base
        return 200, payload

    if parts == ["run", "models"]:
        # 模型配置面板的候选：这台 h3svc 自己装的模型 / LoRA / 加速 / 参数枚举。
        # 多台服务各报各的，前端切服务就换一张候选表。
        base = h3_base(query.get("base", [""])[0])
        try:
            return 200, h3svc.models(comfy_call, base)
        except h3svc.H3Error as exc:
            raise ApiError(exc.status, exc.message) from exc

    if len(parts) == 5 and parts[:2] == ["run", "jobs"] and parts[3:5] == ["export", "status"]:
        base, remote = _h3_target(unquote(parts[2]), query)
        try:
            return 200, h3svc.export_status(
                comfy_call, base, remote,
                source=query.get("source", [""])[0] or None,
                indices=_indices_of(query.get("indices", [""])[0]),
            )
        except h3svc.H3Error as exc:
            raise ApiError(exc.status, exc.message) from exc

    if len(parts) == 4 and parts[:2] == ["run", "jobs"] and parts[3] == "second-sample":
        base, remote = _h3_target(unquote(parts[2]), query)
        try:
            return 200, h3svc.second_sample_status(comfy_call, base, remote)
        except h3svc.H3Error as exc:
            raise ApiError(exc.status, exc.message) from exc

    if len(parts) == 4 and parts[:2] == ["run", "jobs"] and parts[3] == "recipe":
        # 「沿用配方」的真相源：**提交时翻译好的那份 series 请求体**。
        # 不用 h3svc 的 `params`：那是校验后的成品（带 reference_drops 这类
        # 只给渲染看的键），原样再交回去会 unsupported field(s)。
        job = _watcher().get(unquote(parts[2]))
        if job is None:
            raise ApiError(404, f"没有这个运行任务：{parts[2]}")
        recipe = _watcher().recipe(str(job.get("id") or ""))
        if not recipe:
            raise ApiError(404, "这次提交的配方已经不在了（任务被清理过）")
        return 200, {
            "baseUrl": job.get("baseUrl") or "",
            "h3JobId": job.get("promptId") or "",
            "params": recipe,
        }

    # ---- 段产物台账 ----
    #
    # 结果由后台同步（多台 ComfyUI 各自检测变化），浏览器只读这里。
    # `since` 是前端上次看到的 revision：没变就回一个几十字节的 changed=false，
    # 别把几百段的行来回搬，更别让浏览器自己去敲 ComfyUI 的状态端点。
    if parts == ["segment-products"]:
        try:
            since = int(query.get("since", ["-1"])[0] or -1)
        except (TypeError, ValueError):
            since = -1
        return 200, _products().snapshot(
            query.get("episode", [""])[0],
            since=since,
            key=query.get("key", [""])[0],
        )

    if parts == ["segment-products", "status"]:
        return 200, _products().status()

    # ---- 聚合模型队列（后端串行跑）----
    #
    # 出图/配音/写文本原来是浏览器直连 8790 的长请求：切页面就断，结果没人收。
    # 现在浏览器只下单，跑与存都在后端。
    if parts == ["hub", "jobs"]:
        return 200, {"jobs": _hub_queue().list_jobs(query.get("episode", [""])[0])}

    if len(parts) == 3 and parts[:2] == ["hub", "jobs"]:
        job = _hub_queue().get(unquote(parts[2]))
        if job is None:
            raise ApiError(404, f"没有这个队列任务：{parts[2]}")
        return 200, job

    if parts == ["hub", "watch"]:
        return 200, _hub_queue().status()

    # ---- 模板资产：测试班子的参考图、试拍产物 ----
    #
    # 挂在 /templates 下而不是某个项目里：镜头模板跨集复用，班子不能随着
    # 某一集被删而消失。图片（参考图 / 首帧 / 白模抽帧）直接收字节。
    #
    # 试拍产物另有「留档」一条：视频不在前端转 base64 传，由后端从 ComfyUI
    # 流式收一份到 `<数据目录>/templates/clips/`，试次只记**本地文件名**。
    # 存坐标不行 —— 那段缓存归 ComfyUI 管，清一次缓存、换一版工作流、
    # 换台机器打开，试次就只剩一个 404。试次是实验记录，它指向的东西要能
    # 长期躺着。
    if parts == ["templates", "assets"]:
        return 200, {"files": ws.list_template_assets()}

    if len(parts) == 3 and parts[:2] == ["templates", "assets"]:
        path = ws.template_asset_path(unquote(parts[2]))
        # 白模预演录像的卡片动图：请求 `xxx.gif` 时从同名的 mp4 / webm 现压一张。
        # 与试拍成片（templates/clips）同一条规矩 —— 动图只给卡片看，原片另走一条，
        # 压不出来时前端退回首帧静图。录像可能是 webm（浏览器录屏），所以不写死 mp4。
        if path.suffix.lower() == ".gif":
            if not path.is_file():
                src = next(
                    (p for ext in STORY_VIDEO_EXTS if (p := path.with_suffix(ext)).is_file()),
                    None,
                )
                if src is None:
                    raise ApiError(404, "这条白模预演还没有录像")
                try:
                    path = preview.ensure_gif(src)
                except preview.NoFFmpeg as exc:
                    raise ApiError(
                        503,
                        "压不出预览图：本机没找到 ffmpeg。装一份、或用 SCRIPTSTAGE_FFMPEG "
                        "指到 ffmpeg.exe 之后刷新即可 —— 录像本身已经存好了，不缺东西。",
                    ) from exc
                except preview.PreviewFailed as exc:
                    raise ApiError(502, f"压预览失败：{exc}") from exc
            return 200, {"__media__": str(path)}
        if not path.is_file():
            raise ApiError(404, "模板资产不存在")
        # 预演录像（白模自己演的那一段）也落在这个目录里。视频要走 __media__：
        # 只有它支持 Range，`<video>` 才拖得动进度、不用等整段下完才出第一帧。
        if path.suffix.lower() in STORY_VIDEO_EXTS:
            return 200, {"__media__": str(path)}
        return 200, {"__file__": str(path)}

    if parts == ["templates", "clips"]:
        return 200, {"files": ws.list_template_clips()}

    if len(parts) == 3 and parts[:2] == ["templates", "clips"]:
        name = unquote(parts[2])
        # 卡片预览：`<试次>.gif` 和 `<试次>.mp4` 是同一份片子的两个形态。
        # 请求 .gif 就是「给我一张能动的小图」——第一次现压，之后直接复用；
        # 片子本身不经过这里，整条 mp4 只在用户真要看全片时才会被下载。
        if name.lower().endswith(".gif"):
            src = ws.template_clip_path(f"{name[:-4]}.mp4")
            if not src.is_file():
                raise ApiError(404, "这份试拍产物还没收进剧本台")
            try:
                gif = preview.ensure_gif(src)
            except preview.NoFFmpeg as exc:
                raise ApiError(
                    503,
                    "压不出预览图：本机没找到 ffmpeg。装一份、或用 SCRIPTSTAGE_FFMPEG "
                    "指到 ffmpeg.exe 之后刷新即可 —— 片子本身已经存好了，不缺东西。",
                ) from exc
            except preview.PreviewFailed as exc:
                raise ApiError(502, f"压预览失败：{exc}") from exc
            return 200, {"__media__": str(gif)}
        path = ws.template_clip_path(name)
        if not path.is_file():
            raise ApiError(404, "这份试拍产物还没收进剧本台")
        # 视频要支持 Range，`__file__` 会整份读进内存
        return 200, {"__media__": str(path)}

    raise ApiError(404, f"未知路径：/{'/'.join(parts)}")


def route_put(parts: list[str], body: dict) -> tuple[int, Any]:
    ws = HOLDER.ws

    if parts == ["config"]:
        data_dir = str(body.get("dataDir") or "").strip()
        if not data_dir:
            raise ApiError(400, "dataDir 不能为空")
        ws = HOLDER.set_dir(data_dir)
        return 200, {"dataDir": str(ws.root)}

    if parts == ["projects"]:
        row = body.get("row")
        if not isinstance(row, dict):
            raise ApiError(400, "缺少 row")
        ws.put_project(row)
        return 200, {"ok": True}

    if len(parts) == 3 and parts[0] == "projects" and parts[2] in COLLECTIONS:
        rows = body.get("rows")
        if not isinstance(rows, list):
            raise ApiError(400, "缺少 rows")
        ws.put_rows(parts[1], parts[2], rows)
        return 200, {"ok": True}

    if len(parts) == 3 and parts[0] == "projects" and parts[2] == "meta":
        patch = body.get("patch")
        if not isinstance(patch, dict):
            raise ApiError(400, "缺少 patch")
        ws.put_meta(parts[1], patch)
        return 200, {"ok": True}

    if parts == ["providers"]:
        rows = body.get("rows")
        if not isinstance(rows, list):
            raise ApiError(400, "缺少 rows")
        ws.put_providers(rows)
        return 200, {"ok": True}

    if len(parts) == 2 and parts[0] == "kv":
        if "value" not in body:
            raise ApiError(400, "缺少 value")
        ws.put_kv(unquote(parts[1]), body.get("value"))
        return 200, {"ok": True}

    raise ApiError(404, f"未知路径：/{'/'.join(parts)}")


def route_post(parts: list[str], query: dict, raw: bytes) -> tuple[int, Any]:
    ws = HOLDER.ws

    if parts == ["templates", "assets"]:
        filename = query.get("filename", [""])[0]
        if not filename:
            raise ApiError(400, "缺少 filename")
        if not raw:
            raise ApiError(400, "空文件")
        name = ws.write_template_asset(filename, raw)
        return 200, {"fileName": name}

    # ---- 模板试拍留档：把这一段从 ComfyUI 收一份进剧本台 ----
    #
    # 与项目成片留档的差别只有「归属」：那边按项目键（seg01 / full），这边按
    # 试次 id。相同的是三件事：
    #   ① 覆盖语义：同一条试次重收就替换，不堆版本（每收一次几百 MB 会炸盘）；
    #   ② 幂等：出处没变且本地文件还在就跳过，进页面重扫不会反复搬；
    #   ③ 先写 `.part` 再改名，且收完检查真的是 mp4 才认账。
    #
    # 前端只给「这一段在哪」（段号 / 节点 / 工作流 / 运行台地址），不给文件名：
    # 目录结构是 ComfyUI 的实现细节，让前端猜它，换一版节点就全错。
    if parts == ["templates", "clips"]:
        try:
            body = json.loads(raw.decode("utf-8")) if raw else {}
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ApiError(400, f"请求体不是合法 JSON：{exc}") from exc
        items = body.get("items") if isinstance(body, dict) else None
        if not isinstance(items, list) or not items:
            raise ApiError(400, "缺少 items（要收的试拍产物）")
        force = bool(body.get("force")) if isinstance(body, dict) else False

        saved: list[dict] = []
        failed: list[dict] = []
        unchanged: list[str] = []
        for item in items:
            if not isinstance(item, dict):
                continue
            trial_id = str(item.get("id") or "").strip()
            if not trial_id:
                failed.append({"key": "", "reason": "没有试次 id，收了也无处挂"})
                continue
            try:
                src = _h3_clip_source(item)
            except ApiError as exc:
                failed.append({"id": trial_id, "key": "", "reason": exc.message})
                continue
            ident = src["source"]
            name = template_clip_name(trial_id)
            target = ws.templates_clips_dir() / name
            meta_path = target.with_suffix(".json")

            # 幂等：这条试次的出处没变、文件还在 → 不重搬
            prev: dict = {}
            if meta_path.is_file():
                try:
                    prev = json.loads(meta_path.read_text(encoding="utf-8"))
                except (OSError, json.JSONDecodeError):
                    prev = {}
            if (
                not force
                and target.is_file()
                and target.stat().st_size > 0
                and isinstance(prev.get("source"), dict)
                and prev["source"] == ident
            ):
                # 带上 id + 文件名：前端可能丢了 video 记的只是没写回去
                unchanged.append({"id": trial_id, "fileName": name})
                continue

            url = src["url"]
            try:
                size = download_comfy_media(url, target)
                if not looks_like_mp4(target):
                    target.unlink(missing_ok=True)
                    failed.append({"id": trial_id, "key": name, "reason": "对方回的不是视频（片段可能还没出）"})
                    continue
            except urllib.error.HTTPError as exc:
                failed.append({"id": trial_id, "key": name, "reason": f"h3svc 回 {exc.code}"})
                continue
            except ApiError as exc:
                failed.append({"id": trial_id, "key": name, "reason": exc.message})
                continue
            except Exception as exc:  # noqa: BLE001
                failed.append({"id": trial_id, "key": name, "reason": f"{type(exc).__name__}: {exc}"})
                continue

            row = {"source": ident, "bytes": size, "at": int(time.time() * 1000)}
            # 换了新片子，旧预览图立刻作废 —— 否则卡片上还是上一版的样子
            target.with_suffix(".gif").unlink(missing_ok=True)
            try:
                meta_path.write_text(json.dumps(row, ensure_ascii=False), encoding="utf-8")
            except OSError:
                pass
            # 把试次 id 原样带回去：文件名经过清洗，前端反推不可靠
            saved.append({"id": trial_id, "fileName": name, **row})

        return 200, {"saved": saved, "failed": failed, "unchanged": unchanged}

    if len(parts) == 3 and parts[0] == "projects" and parts[2] == "assets":
        filename = query.get("filename", [""])[0]
        if not filename:
            raise ApiError(400, "缺少 filename")
        if not raw:
            raise ApiError(400, "空文件")
        name = ws.write_asset(parts[1], filename, raw)
        return 200, {"fileName": name}

    # ---- 成片留档：把 ComfyUI 上的产物拉一份到本机 ----
    #
    # 为什么要留：ComfyUI 的缓存与 output 目录都不归剧本台管 —— 换一版工作流、
    # 清一次缓存、或者只是重跑改了段时间线，那些 mp4 就"被顶成 stale"甚至删掉。
    # 而"这一集的成片"是这一集的交付物，不能在剧本台里只是一个指向别人磁盘的链接。
    #
    # 键是覆盖语义：同一个 key 再存一次就替换旧文件（"保留一份最新"），
    # 不是每次导出都往目录里堆一份新的。
    #
    # 但"同一个来源原样再存一次"是幂等的：出处没变且本地文件还在就不下载、
    # 不刷 at、不写 clips.json。自动留档每次进页面都会重扫历史任务，靠这条
    # 才不会每进一次就搬一遍几百 MB。要强制重留（用户点的按钮）传 force。
    if len(parts) == 3 and parts[0] == "projects" and parts[2] == "clips":
        try:
            body = json.loads(raw.decode("utf-8")) if raw else {}
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ApiError(400, f"请求体不是合法 JSON：{exc}") from exc
        items = body.get("items") if isinstance(body, dict) else None
        if not isinstance(items, list) or not items:
            raise ApiError(400, "缺少 items（要留档的视频列表）")
        # 用户显式点「留档 / 导出」时带 force=True：那是要把这一版重新收进来，
        # 不能被幂等挡掉。自动留档（进页面重扫历史任务）不带，走幂等。
        force = bool(body.get("force")) if isinstance(body, dict) else False

        pid = parts[1]
        if ws.get_project(pid) is None:
            raise ApiError(404, "项目不存在")

        # 以 key 为唯一身份 upsert：旧文件同名，直接覆盖
        rows = {str(r.get("key")): r for r in ws.get_clips(pid) if r.get("key")}
        saved: list[dict] = []
        failed: list[dict] = []
        unchanged: list[str] = []
        # 先把「不用下的」和「要下的」分拣开，再并发收。单个请求里可能有十来个
        # 段，串行收就是十来次往返排队；幂等判断仍是逐条做的，语义不变。
        prepared: list[tuple[dict, str, dict, Path]] = []
        for item in items:
            if not isinstance(item, dict):
                continue
            key = clip_key(str(item.get("key") or item.get("label") or ""))
            if not str(item.get("jobId") or item.get("h3JobId") or "").strip() and not item.get("filename"):
                failed.append({"key": key, "reason": "没有 h3svc 任务 id（不知道去哪个任务取片）"})
                continue
            try:
                src = _h3_clip_source(item)
            except ApiError as exc:
                failed.append({"key": key, "reason": exc.message})
                continue
            source = src["source"]
            target = ws.assets_dir(pid) / clip_filename(key)

            # ---- 幂等：这份已经留过了就别再搬一次 ----
            #
            # 前端每次重新加载页面都会把后端任务表里 status=done 的历史任务
            # 重新扫一遍（自动留档）。以前每个任务都会重新下载一遍 mp4、把 at
            # 刷成当前时间、重写 clips.json —— 用户看到的「每次进入都留一次档」。
            # 键相同 + 出处相同 + 本地文件还在，就说明这一份没变过：直接跳过。
            #
            # 只看 key 不够：ComfyUI 那边同名文件的重渲染 / 换音轨，用户显式
            # 点留档时要用 force 覆盖；只看文件名也不够，不同 base（换机器）
            # 是另一份片。所以拿完整的 source 比。
            prev = rows.get(key)
            if (
                not force
                and isinstance(prev, dict)
                and prev.get("source") == source
                and target.is_file()
                and target.stat().st_size > 0
            ):
                unchanged.append(key)
                continue
            prepared.append((item, key, src, target))

        # 同一 key 在一批里出现多次只收一次，再按原顺序逐条入库
        jobs: dict[str, tuple[str, Path]] = {}
        for _item, key, src, target in prepared:
            jobs.setdefault(key, (src["url"], target))
        results = _download_many([(key, url, target) for key, (url, target) in jobs.items()])

        for item, key, src, target in prepared:
            outcome = results.get(key) or {}
            exc = outcome.get("error")
            if exc is not None:
                if isinstance(exc, urllib.error.HTTPError):
                    failed.append({"key": key, "reason": f"h3svc 回 {exc.code}：{src['filename']}"})
                elif isinstance(exc, (ApiError, transfer.TransferError)):
                    failed.append({"key": key, "reason": exc.message})
                else:
                    failed.append({"key": key, "reason": f"{type(exc).__name__}: {exc}"})
                continue
            row = {
                "key": key,
                "label": str(item.get("label") or key),
                "kind": str(item.get("kind") or "segment"),
                "filename": clip_filename(key),
                "bytes": outcome["size"],
                "at": int(time.time() * 1000),
                # 留个出处：以后要"去 ComfyUI 找原件"还知道原文件名
                "source": src["source"],
                "note": str(item.get("note") or ""),
            }
            rows[key] = row
            saved.append(row)

        ordered = sorted(rows.values(), key=lambda r: str(r.get("key") or ""))
        # 只有真的新增 / 替换了才写盘。全是重复请求时连 clips.json 都不碰，
        # 免得每进一次页面就把所有条目的 mtime 和 at 全刷一遍。
        if saved:
            ws.put_clips(pid, ordered)
        return 200, {
            "saved": saved,
            "failed": failed,
            "unchanged": unchanged,
            # 和列表接口同口径：登记里已经被删掉文件的旧条目不再摆给前端
            "items": stored_clips(ws, pid),
        }

    # 设定图拼接：组头 + 三视图 → 1376×768 的 16:9 参考图（直接回 PNG 字节）
    #
    # 为什么不回 JSON：这张图马上要作为 <Picture N> 落进项目素材，前端接到
    # Blob 走 updateAsset 就完事；转 base64 只是让 700KB 的图多绕一圈。
    if parts == ["sheet", "compose"]:
        try:
            body = json.loads(raw.decode("utf-8")) if raw else {}
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ApiError(400, f"请求体不是合法 JSON：{exc}") from exc
        if not isinstance(body, dict):
            raise ApiError(400, "请求体必须是一个 JSON 对象")

        pid = str(body.get("projectId") or "")
        head = str(body.get("head") or "")
        views = body.get("views")
        # 拼接版式：前端 sheetComposeLayout() 算好传过来（宽/高 + 头左三视图右 或 头上三视图下）
        layout = body.get("layout")
        if not pid:
            raise ApiError(400, "缺少 projectId")
        if not head:
            raise ApiError(400, "缺少组头 head")
        if not isinstance(views, list) or not views:
            raise ApiError(400, "缺少三视图 views（至少一张）")

        def _asset_bytes(name: str) -> bytes:
            path = ws.asset_path(pid, str(name))
            if not path.is_file():
                raise ApiError(404, f"素材不存在：{name}")
            return path.read_bytes()

        try:
            png = sheet_service.compose(_asset_bytes(head), [_asset_bytes(v) for v in views], layout)
        except sheet_service.SheetError as exc:
            raise ApiError(400, str(exc)) from exc
        return 200, {"__raw__": png, "__type__": "image/png"}

    if parts == ["sheet", "layout"]:
        return 200, sheet_service.layout()

    if parts == ["import"]:
        if not raw:
            raise ApiError(400, "空文件")
        mode = query.get("mode", ["new"])[0]
        if mode not in ("new", "replace"):
            mode = "new"
        try:
            result = ws.import_bytes(raw, mode=mode)
        except WorkspaceError as exc:
            raise ApiError(400, str(exc)) from exc
        return 200, result

    # ---- 音色：设计 → 固定 → 合成 ----
    #
    # 三个动作都很慢（3s / 12s / 3s），而且失败原因大多是"服务没起"，
    # 所以统一把 VoiceError 翻成 400 + 人话，别让前端只看到 500。

    if parts == ["voice", "design"]:
        try:
            body = json.loads(raw.decode("utf-8")) if raw else {}
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ApiError(400, f"请求体不是合法 JSON：{exc}") from exc
        try:
            return 200, voice_service.design(
                str(body.get("desc") or ""),
                int(body.get("seed") or 0),
                body.get("text"),
            )
        except voice_service.VoiceError as exc:
            raise ApiError(400, str(exc)) from exc

    if parts == ["voice", "fix"]:
        try:
            body = json.loads(raw.decode("utf-8")) if raw else {}
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ApiError(400, f"请求体不是合法 JSON：{exc}") from exc
        try:
            return 200, _voice_fix_queued(body)
        except voice_service.VoiceError as exc:
            raise ApiError(400, str(exc)) from exc
        except hubwatch.HubWatchError as exc:
            # 下单就失败（缺 sample 之类）是参数问题，不是服务器错了
            raise ApiError(exc.status or 400, exc.message) from exc

    if parts == ["voice", "speak"]:
        try:
            body = json.loads(raw.decode("utf-8")) if raw else {}
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ApiError(400, f"请求体不是合法 JSON：{exc}") from exc
        try:
            audio = voice_service.speak(str(body.get("voiceId") or ""), str(body.get("text") or ""))
        except voice_service.VoiceError as exc:
            raise ApiError(400, str(exc)) from exc
        return 200, {"__raw__": audio, "__type__": "audio/wav"}

    # ---- ComfyUI 转发 ----

    if parts == ["comfy", "proxy"]:
        # 通用 JSON 转发：/system_stats、/queue、/history、/prompt、/interrupt、
        # /minimax/director_opt/* 全走这一条，前端不必为每个接口加后端代码。
        #
        # 注意：POST 分支拿到的是原始字节（素材上传和 pack 导入需要字节流），
        # 所以这里自己解一次 JSON，不能复用只走 JSON 的那些分支。
        try:
            body = json.loads(raw.decode("utf-8")) if raw else {}
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ApiError(400, f"请求体不是合法 JSON：{exc}") from exc
        if not isinstance(body, dict):
            raise ApiError(400, "请求体必须是一个 JSON 对象")
        method = str(body.get("method") or "GET").upper()
        if method not in ("GET", "POST", "PUT", "DELETE"):
            raise ApiError(400, f"不支持的方法：{method}")
        path = str(body.get("path") or "/")
        base = comfy_base(str(body.get("base") or ""))
        try:
            timeout = float(body.get("timeout") or _COMFY_TIMEOUT)
        except (TypeError, ValueError):
            timeout = _COMFY_TIMEOUT
        status, ct, data = comfy_call(
            base, method, path, body=body.get("body"), timeout=timeout
        )
        return 200, _comfy_json_result(status, ct, data)

    if parts == ["comfy", "import_pack"]:
        # pack.zip 必须以 multipart 字段名 `pack` 提交，这里自己拼一次 multipart
        base = comfy_base(query.get("base", [""])[0])
        filename = query.get("filename", [""])[0] or "pack.zip"
        if not raw:
            raise ApiError(400, "空的 pack 文件")
        boundary = "----scriptstage" + uuid.uuid4().hex
        head = (
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="pack"; filename="{filename}"\r\n'
            f"Content-Type: application/zip\r\n\r\n"
        ).encode("utf-8")
        tail = f"\r\n--{boundary}--\r\n".encode("utf-8")
        status, ct, data = comfy_call(
            base,
            "POST",
            "/minimax/director_opt/import_pack",
            raw=head + raw + tail,
            content_type=f"multipart/form-data; boundary={boundary}",
            timeout=120,
        )
        return 200, _comfy_json_result(status, ct, data)

    # ---- 段产物台账：登记 / 手动重同步 ----
    if parts == ["segment-products", "register"]:
        try:
            return 200, _products().register(_json_of(raw))
        except (ValueError, TypeError) as exc:
            raise ApiError(400, str(exc)) from exc

    if parts == ["segment-products", "sync"]:
        return 200, _products().request_sync(_json_of(raw))

    # ---- 运行任务：下单也归后端 ----
    #
    # 浏览器把「打包时间线 + 运行配置」交给这里，由后端翻译成 h3svc 的
    # series 请求体并 POST /v1/generations。提交和轮询必须同一个人做：
    # 页面一关，前端就没法再收产物。
    #
    # 素材包上传（`/api/run/pack`）不在这里：它要先溢写到磁盘再流式转发，
    # 走 `Handler._stage_pack`，不经过「整份请求体读进 bytes」这条路。

    if parts == ["run", "cache", "clear"]:
        # 「提交前清缓存」：只清 h3svc 的临时缓存（宿主编码 latent / 临时文件），
        # 不碰产物、段与已存 latent —— 那几样是这一集的交付物，不能顺手抹掉。
        base = h3_base(query.get("base", [""])[0])
        try:
            return 200, h3svc.clear_cache(comfy_call, base, clear_all=False)
        except h3svc.H3Error as exc:
            raise ApiError(exc.status, exc.message) from exc

    if parts == ["run", "jobs"]:
        body = _json_of(raw)
        meta = dict(body)
        meta["baseUrl"] = h3_base(str(body.get("baseUrl") or ""))
        try:
            job = _watcher().submit(meta)
        except runwatch.RunWatchError as exc:
            raise ApiError(exc.status, exc.message) from exc
        # 下单成功就把这一跑的 timeline 交给台账：后台从此能自己同步结果，
        # 不必等某个浏览器打开交付页。登记失败不能让已经下单的任务回滚。
        try:
            _products().register_from_submit(meta, job)
        except Exception as exc:  # noqa: BLE001
            print(f"[products] 提交登记失败（不影响本次运行）：{type(exc).__name__}: {exc}")
        return 200, job

    if len(parts) == 4 and parts[:2] == ["run", "jobs"] and parts[3] == "export":
        # 导出是 h3svc 自己的活（分段 / 整条直拼）。产物落在 h3svc 的导出目录里，
        # **不给浏览器播**：要播就先把文件留档进剧本台的 assets/（交付页导出后
        # 会自动做这一步），播放器只认那一份。
        body = _json_of(raw)
        base, remote = _h3_target(unquote(parts[2]), body)
        mode = str(body.get("mode") or "piecewise")
        try:
            data = h3svc.run_export(
                comfy_call, base, remote, mode=mode,
                source=str(body.get("source") or "") or None,
                indices=_indices_of(body.get("indices")),
            )
        except h3svc.H3Error as exc:
            raise ApiError(exc.status, exc.message) from exc
        return 200, data

    if len(parts) == 4 and parts[:2] == ["run", "jobs"] and parts[3] == "interrupt":
        try:
            return 200, _watcher().interrupt(unquote(parts[2]))
        except runwatch.RunWatchError as exc:
            raise ApiError(exc.status, exc.message) from exc

    if len(parts) == 4 and parts[:2] == ["run", "jobs"] and parts[3] == "refresh":
        try:
            return 200, _watcher().refresh(unquote(parts[2]))
        except runwatch.RunWatchError as exc:
            raise ApiError(exc.status, exc.message) from exc

    if parts == ["run", "clear-finished"]:
        return 200, {"removed": _watcher().clear_finished()}

    # ---- 聚合模型队列：下单 / 取消 / 清档 ----
    if parts == ["hub", "jobs"]:
        try:
            return 200, _hub_queue().submit(_json_of(raw))
        except hubwatch.HubWatchError as exc:
            raise ApiError(exc.status, exc.message) from exc

    if parts == ["llm", "models"]:
        # 模型列表也由后端去连：浏览器直连本机聚合服务会被 CORS / 本机代理挡，
        # 而且列表和真正发起的那条调用必须走同一个出口。
        body = _json_of(raw)
        return 200, hub_list_models(str(body.get("baseUrl") or ""), str(body.get("apiKey") or ""))

    if len(parts) == 4 and parts[:2] == ["hub", "jobs"] and parts[3] == "cancel":
        try:
            return 200, _hub_queue().cancel(unquote(parts[2]))
        except hubwatch.HubWatchError as exc:
            raise ApiError(exc.status, exc.message) from exc

    if len(parts) == 4 and parts[:2] == ["hub", "jobs"] and parts[3] == "applied":
        # 前端每登记成功一份产物就来打一次勾，后端按文件累计到整条完成。
        # 老前端不带 body，files=None 仍按「整条打勾」处理。
        body = _json_of(raw)
        files = body.get("files")
        try:
            return 200, _hub_queue().mark_applied(
                unquote(parts[2]),
                files=[str(f) for f in files] if isinstance(files, list) else None,
                result=bool(body.get("result")),
            )
        except hubwatch.HubWatchError as exc:
            raise ApiError(exc.status, exc.message) from exc

    if parts == ["hub", "clear-finished"]:
        return 200, {"removed": _hub_queue().clear_finished()}

    raise ApiError(404, f"未知路径：/{'/'.join(parts)}")


def route_delete(parts: list[str], body: dict) -> tuple[int, Any]:
    ws = HOLDER.ws

    if parts == ["projects"]:
        ids = body.get("ids")
        if not isinstance(ids, list) or not ids:
            raise ApiError(400, "缺少 ids")
        for pid in ids:
            ws.delete_project(str(pid))
        return 200, {"ok": True}

    if len(parts) == 3 and parts[0] == "projects" and parts[2] in COLLECTIONS:
        ids = body.get("ids")
        if isinstance(ids, list):
            ws.delete_rows(parts[1], parts[2], [str(i) for i in ids])
        else:
            # 不带 ids = 清空该项目的整个集合（对应 where(...).delete()）
            ws.delete_rows(
                parts[1],
                parts[2],
                [str(r.get("id")) for r in ws.get_collection(parts[1], parts[2])],
            )
        return 200, {"ok": True}

    if len(parts) == 4 and parts[0] == "projects" and parts[2] == "assets":
        ws.delete_asset(parts[1], unquote(parts[3]))
        return 200, {"ok": True}

    if len(parts) == 3 and parts[:2] == ["templates", "assets"]:
        ws.delete_template_asset(unquote(parts[2]))
        return 200, {"ok": True}

    if len(parts) == 3 and parts[:2] == ["templates", "clips"]:
        ws.delete_template_clip(unquote(parts[2]))
        return 200, {"ok": True}

    if len(parts) == 4 and parts[0] == "projects" and parts[2] == "clips":
        key = clip_key(unquote(parts[3]))
        ws.delete_asset(parts[1], clip_filename(key))
        rows = [r for r in ws.get_clips(parts[1]) if r.get("key") != key]
        ws.put_clips(parts[1], rows)
        return 200, {"ok": True, "items": rows}

    if len(parts) == 3 and parts[0] == "projects" and parts[2] == "meta":
        keys = body.get("keys")
        if not isinstance(keys, list):
            raise ApiError(400, "缺少 keys")
        ws.delete_meta_keys(parts[1], keys)
        return 200, {"ok": True}

    if len(parts) == 2 and parts[0] == "kv":
        ws.delete_kv(unquote(parts[1]))
        return 200, {"ok": True}

    if parts == ["media"]:
        # 清播放缓存。只删 `<数据目录>/media/`，项目数据、留档、素材一个不动。
        return 200, {"ok": True, "removed": medialib.clear()}

    if len(parts) == 3 and parts[:2] == ["run", "jobs"]:
        # 只是把这条记录从列表里去掉 —— 不碰 ComfyUI，队列该跑还跑
        _watcher().forget(unquote(parts[2]))
        return 200, {"ok": True}

    if len(parts) == 3 and parts[:2] == ["hub", "jobs"]:
        # 同上：只删剧本台的记录。已经在卡上跑的那条要先取消（跑完会丢结果）
        try:
            _hub_queue().forget(unquote(parts[2]))
        except hubwatch.HubWatchError as exc:
            raise ApiError(exc.status, exc.message) from exc
        return 200, {"ok": True}

    raise ApiError(404, f"未知路径：/{'/'.join(parts)}")


# ------------------------------ Handler ------------------------------

MIME_BY_EXT = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".bmp": "image/bmp",
    ".mp4": "video/mp4",
    # 故事素材能传上来的视频格式：浏览器录屏常出 webm，手机常出 mov / m4v。
    # 浏览器能不能解码是另一回事，但 MIME 至少要给对，否则 <video> 直接不播。
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".m4v": "video/x-m4v",
    ".wav": "audio/wav",
    ".mp3": "audio/mpeg",
    # 前端构建产物
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".map": "application/json; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
}

#: 素材静态读取时要走 Range 流式的后缀（和前端 storyMedia.ts 的白名单一致）
STORY_VIDEO_EXTS = {".mp4", ".webm", ".mov", ".m4v"}


def _origin_allowed(origin: str, host_header: str) -> bool:
    """回显 Origin 前的白名单。

    带 ``Allow-Credentials: true`` 时**绝不能**回 ``*``：那等于允许任意网站
    拿着用户的 cookie 读剧本台的数据。这里只放行两类来源 ——
    与请求 Host 同主机（含局域网 IP 直接访问），以及本机回环别名
    （localhost / 127.0.0.1 混用是开发时的常态）。
    """
    try:
        origin_host = urlparse(origin).netloc.rsplit(":", 1)[0].strip("[]")
    except ValueError:
        return False
    if not origin_host:
        return False
    host = (host_header or "").rsplit(":", 1)[0].strip("[]")
    if origin_host == host:
        return True
    return origin_host in {"127.0.0.1", "localhost", "::1"} and host in {
        "127.0.0.1",
        "localhost",
        "::1",
    }


class Handler(BaseHTTPRequestHandler):
    server_version = "ScriptStage/0.1"

    def _cors(self) -> None:
        origin = self.headers.get("Origin") or ""
        if origin and _origin_allowed(origin, self.headers.get("Host") or ""):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Credentials", "true")
        self.send_header("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
        self.send_header("Access-Control-Max-Age", "86400")

    def _send_json(self, status: int, payload: Any) -> None:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        for cookie in getattr(self, "_cookies", []):
            self.send_header("Set-Cookie", cookie)
        self._cors()
        self.end_headers()
        self.wfile.write(raw)

    def _send_bytes(self, status: int, payload: bytes, content_type: str, filename: str = "") -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(payload)))
        if filename:
            from urllib.parse import quote

            self.send_header(
                "Content-Disposition", f"attachment; filename*=UTF-8''{quote(filename)}"
            )
        self._cors()
        self.end_headers()
        self.wfile.write(payload)

    def _send_file(self, path: Path) -> None:
        mime = MIME_BY_EXT.get(path.suffix.lower(), "application/octet-stream")
        data = path.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        # 素材是「同名覆盖」语义：重拼主体参考图、就地补图都是把新像素写回
        # 同一个 PictureN.png。没有缓存头时浏览器会做启发式缓存，URL 没变的
        # <img> / fetch 会一直拿旧图 —— 连带出图用的参考图也是旧的，于是
        # 「重拼了但别处没变」「重出也是老样子」。前端 assetUrl 会挂 ?v=
        # 主动破缓存，这里兜住 F5 之后以及不带版本号的直连读取。
        self.send_header("Cache-Control", "no-store")
        self._cors()
        self.end_headers()
        self.wfile.write(data)

    # --------------------------- 前端静态托管 ---------------------------

    def _serve_static(self, path: str) -> bool:
        """把 dist/ 吐给浏览器（前后台共用一个端口）。

        返回 False 表示没启用静态托管，交给调用方回 404。
        """
        root = STATIC_DIR
        if root is None or not (root / "index.html").is_file():
            return False
        rel = unquote(path).lstrip("/")
        target = (root / rel).resolve() if rel else (root / "index.html").resolve()
        try:
            target.relative_to(root.resolve())
        except ValueError:
            # 目录穿越（../..）一律当没找到
            return False
        if target.is_dir():
            target = target / "index.html"
        if not target.is_file():
            # 前端用的是 hash 路由，正常情况下不会命中这里；兜底回首页
            target = root / "index.html"
            if not target.is_file():
                return False
        try:
            data = target.read_bytes()
        except OSError:
            return False

        suffix = target.suffix.lower()
        self.send_response(200)
        self.send_header("Content-Type", MIME_BY_EXT.get(suffix, "application/octet-stream"))
        self.send_header("Content-Length", str(len(data)))
        # vite 产物里 assets/ 下带内容哈希，可以长缓存；
        # index.html 必须每次回源，否则改完前端刷新看到的还是旧包。
        if "/assets/" in target.as_posix():
            self.send_header("Cache-Control", "public, max-age=31536000, immutable")
        else:
            self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(data)
        return True

    # ------------------------------ 鉴权 ------------------------------

    def _client_ip(self) -> str:
        return self.client_address[0] if self.client_address else ""

    def _token(self) -> str:
        raw = self.headers.get("Cookie") or ""
        if raw:
            jar = SimpleCookie()
            try:
                jar.load(raw)
            except CookieError:
                jar = None  # type: ignore[assignment]
            morsel = jar.get(SESSION_COOKIE) if jar else None
            if morsel:
                return morsel.value
        header = self.headers.get("Authorization") or ""
        if header.lower().startswith("bearer "):
            return header[7:].strip()
        return ""

    def _resolve_user(self) -> str | None:
        if not AUTH_REQUIRED:
            return None
        token = self._token()
        return auth_service.verify_token(token) if token else None

    def _route_auth(self, method: str, parts: list[str]) -> tuple[int, Any]:
        if method == "GET" and parts == ["auth", "me"]:
            if not AUTH_REQUIRED:
                # --no-auth 排障模式下没有"是谁"，但前端得能进得去，
                # 否则会一直卡在登录页（登录接口又真的会校验账号）。
                return 200, {"user": {"username": "local", "displayName": "本机（免登录）"}}
            name = self._resolve_user()
            return 200, {"user": auth_service.get_user(name) if name else None}

        if method == "POST" and parts == ["auth", "login"]:
            body = _json_body(self)
            user, token = auth_service.login(
                str(body.get("username") or ""),
                str(body.get("password") or ""),
                self._client_ip(),
            )
            self._cookies.append(_session_cookie(token, auth_service.TOKEN_TTL))
            return 200, {"user": user, "expiresIn": auth_service.TOKEN_TTL}

        if method == "POST" and parts == ["auth", "logout"]:
            self._cookies.append(_session_cookie("", 0))
            return 200, {"ok": True}

        if method == "POST" and parts == ["auth", "password"]:
            name = self._resolve_user()
            if not name:
                raise auth_service.AuthError(401, "未登录")
            body = _json_body(self)
            token = auth_service.change_password(
                name,
                str(body.get("oldPassword") or ""),
                str(body.get("newPassword") or ""),
                self._client_ip(),
            )
            self._cookies.append(_session_cookie(token, auth_service.TOKEN_TTL))
            return 200, {"ok": True}

        raise ApiError(404, "未知的鉴权接口")

    def _stage_pack(self, query: dict[str, list[str]]) -> None:
        """把浏览器传来的素材包溢写到临时文件，再流式传给 h3svc。

        素材包动辄几百兆：以前是整份读进内存、再把每个条目解压成 bytes、
        最后拼一份完整 multipart 请求体 —— 峰值内存是包体积的好几倍。
        现在内存里只有一个分块，ZIP 条目按需解压。
        """
        length = int(self.headers.get("Content-Length") or 0)
        try:
            base = h3_base(query.get("base", [""])[0])
            tmp = transfer.spool(self.rfile, length)
        except ApiError as exc:
            self._send_json(exc.status, {"error": exc.message})
            return
        except transfer.TransferError as exc:
            self._send_json(exc.status, {"error": exc.message})
            return
        try:
            uploaded = h3svc.stage_pack_file(base, tmp, timeout=transfer.UPLOAD_TIMEOUT)
        except h3svc.H3Error as exc:
            self._send_json(exc.status, {"error": exc.message})
            return
        except Exception as exc:  # noqa: BLE001
            self._send_json(500, {"error": f"{type(exc).__name__}: {exc}"})
            return
        finally:
            try:
                tmp.unlink()
            except OSError:
                pass
        self._send_json(200, {"ok": True, "base": base, "count": len(uploaded),
                              "uploaded": sorted(uploaded)})

    def _proxy_run_file(self, query: dict[str, list[str]]) -> None:
        """h3svc 的段片段 / 整片：流式转发并透传 Range。

        ``job`` 是 h3svc 的任务 id（产物 URL 里记的就是它），地址优先从任务表
        反查，任务被清档了就靠 URL 里的 ``base``。
        """
        job_id = query.get("job", [""])[0]
        name = query.get("name", [""])[0]
        if not job_id or not name:
            self._send_json(400, {"error": "缺少 job / name"})
            return
        try:
            base, remote = _h3_target(job_id, query)
        except ApiError as exc:
            self._send_json(exc.status, {"error": exc.message})
            return
        url = base + h3svc.file_path(remote, name)
        # 交付页会反复拖同一段：先给媒资库那一份，没有才现收（h3svc 渲染时
        # 后台已经预取过一轮）。导出的成片不走这里，它们要先留档进剧本台。
        ident = {"base": base, "job": remote, "name": name}
        self._serve_media("clip", ident, url, Path(name).suffix.lower() or ".mp4")

    def _proxy_comfy_media(self, query: dict[str, list[str]]) -> None:
        """把 ComfyUI 的 `/view`（整片/图片产物）转给浏览器。

        视频（整片）走剧本台自己那份媒资库：收进本地之后才播 —— ComfyUI 关掉、
        缓存被清都不影响预览，拖进度条也不用再跨进程；收不到就报错，不转发。
        图片不走缓存（数量大、单张小，现取更划算），仍按原来的转发。
        """
        base = comfy_base(query.get("base", [""])[0])
        filename = query.get("filename", [""])[0]
        subfolder = query.get("subfolder", [""])[0]
        type_ = query.get("type", [""])[0] or "output"
        qs = urlencode(
            {k: v for k, v in (("filename", filename), ("subfolder", subfolder), ("type", type_)) if v}
        )
        url = f"{base}/view?{qs}"
        ext = Path(filename).suffix.lower()
        if ext in STORY_VIDEO_EXTS:
            self._serve_media("view", medialib.view_ident(base, filename, subfolder, type_), url, ext)
            return
        self._stream_from_comfy(url)

    def _proxy_comfy_clip(self, query: dict[str, list[str]]) -> None:
        """导演台的「段片段」转发（`/minimax/director_opt/segment_clip`）。

        为什么不能像以前那样让 `<video>` 直连 8188：跨源媒体在页面里会被浏览器
        直接判 `MEDIA_ERR_SRC_NOT_SUPPORTED`（ComfyUI 默认不带 CORS 头），
        地址栏单独打开却是好的 —— 表现为"链接能播、页面上是黑块"。整片产物
        早就走后端转发了，段片段也得走同一条路。

        现在多一步：**段片段一律先落到剧本台自己的媒资库**（`medialib`），
        播放读本地文件。渲染时后台已经预取过一遍（见 `products._sync`），
        所以正常点开就是本地秒开；没预取到的，这一下现收一次，收不下来就
        明确报错 —— 不退回转发。
        """
        base = comfy_base(query.get("base", [""])[0])
        ident = medialib.clip_ident(
            base,
            query.get("node_id", [""])[0],
            query.get("workflow_name", [""])[0],
            query.get("index", [""])[0],
            query.get("variant", [""])[0] or "1st",
            query.get("episode_id", [""])[0],
        )
        self._serve_media("clip", ident, medialib.clip_url(base, ident), ".mp4")

    def _serve_media(self, kind: str, ident: dict[str, str], url: str, ext: str) -> None:
        """只给剧本台自己那一份；收不下来就明确报错，**不把远端流**转给播放器。

        规矩：页面里能播的片子，字节一定来自剧本台自己的磁盘（``media/`` 或
        项目的 ``assets/``）。以前收不到时会退回「现转发对方那份」—— 那样播的
        是别人磁盘上的片：换台机器、对面清缓存、改一版工作流，这个播放器就
        变黑，而用户看到的仍是"剧本台里的成片"。宁可这次播放失败并说清楚，
        也不偷偷播远端。

        收的时候等：段片段几兆，整片几百兆，首帧都要等一下 —— 换来的是
        "能播就是本地的"。
        """
        try:
            path = medialib.resolve(kind, ident, url, ext=ext, fetch=True)
        except Exception as exc:  # noqa: BLE001 —— 缓存层的任何问题都不该露出栈
            print(f"[media] 取本地片子失败（{kind}）：{type(exc).__name__}: {exc}")
            path = None
        if path is None:
            self._send_json(
                502,
                {"error": "还没收进剧本台：从 h3svc 取这一份失败（片子仍在对面的磁盘上）"},
            )
            return
        self._stream_local(path, source="media")

    def _stream_local(self, path: Path, *, source: str = "local") -> None:
        """把磁盘上的留档视频流给浏览器，支持 Range。

        和 `_stream_from_comfy` 是同一件事的两端：那边转发远端、这边读本地。
        为什么不能直接 `_send_file`：那条路一次 `read_bytes()` 把整片读进内存，
        而且不带 Accept-Ranges —— 交付页里点开一个 200MB 的整片，浏览器既不能
        拖进度，也要先把整份下完才出第一帧。
        """
        if not path.is_file():
            self._send_json(404, {"error": "文件不存在"})
            return
        size = path.stat().st_size
        ctype = MIME_BY_EXT.get(path.suffix.lower(), "application/octet-stream")

        start, end = 0, size - 1
        partial = False
        raw_range = self.headers.get("Range") or ""
        if raw_range.startswith("bytes="):
            spec = raw_range[6:].split(",")[0].strip()
            first, _, last = spec.partition("-")
            try:
                if not first:
                    # `bytes=-N`：最后 N 字节
                    start, end = max(0, size - int(last)), size - 1
                else:
                    start = int(first)
                    end = int(last) if last else size - 1
            except ValueError:
                start, end = 0, size - 1
            if start >= size or start > end:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{size}")
                self.send_header("Content-Length", "0")
                self._cors()
                self.end_headers()
                return
            end = min(end, size - 1)
            partial = True

        length = end - start + 1
        self.send_response(206 if partial else 200)
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(length))
        if partial:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        # 这一份是谁给的：`media` = 剧本台自己的媒资库（`<数据目录>/media/`），
        # `local` = 项目素材/留档。排障时一眼能看出"播的到底是不是本地的"。
        self.send_header("X-Media-Source", source)
        self._cors()
        self.end_headers()

        try:
            with path.open("rb") as fh:
                fh.seek(start)
                left = length
                while left > 0:
                    chunk = fh.read(min(transfer.CHUNK, left))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    left -= len(chunk)
        except (BrokenPipeError, ConnectionResetError):
            # 用户拖进度条 = 主动掐断上一个响应，不是错误
            return

    def _stream_from_comfy(self, url: str, label: str = "ComfyUI", source: str = "comfy") -> None:
        """把 ComfyUI 的媒体流式转给浏览器，并原样透传 Range。

        为什么要专门做这一层（而不是走通用 ``comfy_call``）：那条路会把整个
        响应体读进内存再一次性吐出，并且**丢掉 Range / Accept-Ranges**。结果是
        ``<video>`` 拿不到分段响应 —— 不能拖进度、不能边下边播，某些浏览器
        （Chrome）连首帧都不放，表现为"产物认出来了但播不了"。

        这里改成边读边写：支持 206、Content-Range、Accept-Ranges，
        文件多大都不占后端内存。
        """
        headers: dict[str, str] = {}
        want_range = self.headers.get("Range")
        if want_range:
            headers["Range"] = want_range

        try:
            stream = transfer.open_stream(url, headers=headers, timeout=60)
        except urllib.error.HTTPError as exc:
            # 404 / 416 这类要原样回传状态码：416 是"你请求的区间不存在"，
            # 浏览器据此重新协商，伪装成 200 反而会把它带进死路。
            body = b""
            try:
                body = exc.read()
            except Exception:  # noqa: BLE001
                body = b""
            self.send_response(exc.code)
            self.send_header("Content-Type", exc.headers.get("Content-Type") or "text/plain")
            self.send_header("Content-Length", str(len(body)))
            self._cors()
            self.end_headers()
            self.wfile.write(body)
            return
        except transfer.TransferError as exc:
            self._send_json(502, {"error": f"连不上 {label}（{url}）：{exc.message}"})
            return
        except Exception as exc:  # noqa: BLE001
            self._send_json(502, {"error": f"连不上 {label}（{url}）：{type(exc).__name__}: {exc}"})
            return

        with stream:
            self.send_response(stream.status)
            self.send_header("Content-Type", stream.headers.get("Content-Type") or "application/octet-stream")
            for name in ("Content-Length", "Content-Range", "Last-Modified", "ETag"):
                value = stream.headers.get(name)
                if value:
                    self.send_header(name, value)
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Cache-Control", "private, max-age=60")
            # 退路：这一份是现从远端取的（媒资库没收到 / 不是视频）。
            self.send_header("X-Media-Source", source)
            self._cors()
            self.end_headers()
            try:
                while True:
                    chunk = stream.read(transfer.CHUNK)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
            except (BrokenPipeError, ConnectionResetError):
                # 用户拖进度条会主动断开上一个请求，这是正常现象，不是错误
                stream.abort()
            except OSError:
                # 远端中途断流：头已经发出去了，只能截断，连接池里那条作废
                stream.abort()

    def _dispatch(self, method: str) -> None:
        self._cookies = []
        parsed = urlparse(self.path)
        head = [unquote(p) for p in parsed.path.strip("/").split("/") if p]
        is_api = bool(head) and head[0] == "api"
        parts = head[1:] if is_api else head

        # 非 /api 一律当静态资源：前端构建产物就挂在同一个端口上
        if not is_api:
            if method == "GET" and self._serve_static(parsed.path):
                return
            self._send_json(
                404,
                {
                    "error": "没有前端构建产物（dist/）。开发用 `npm run dev`，"
                    "或者先 `npm run build` 再启动。"
                },
            )
            return

        if not parts:
            self._send_json(200, {"ok": True})
            return

        query = parse_qs(parsed.query)

        # 探活免登录：前端要靠它判断"后端起没起"，登录页本身也要用。
        if method == "GET" and parts == ["health"]:
            user = self._resolve_user()
            # --no-auth 下等同于"永远已登录"，否则存储探测拿不到数据目录
            authenticated = bool(user) or not AUTH_REQUIRED
            payload: dict[str, Any] = {
                "ok": True,
                "authRequired": AUTH_REQUIRED,
                "authenticated": authenticated,
            }
            if authenticated:
                payload["dataDir"] = str(HOLDER.ws.root)
                if user:
                    payload["user"] = auth_service.get_user(user)
            self._send_json(200, payload)
            return

        if parts[0] == "auth":
            try:
                status, result = self._route_auth(method, parts)
            except auth_service.AuthError as exc:
                self._send_json(exc.status, {"error": exc.message})
                return
            except ApiError as exc:
                self._send_json(exc.status, {"error": exc.message})
                return
            except Exception as exc:  # noqa: BLE001
                self._send_json(500, {"error": f"{type(exc).__name__}: {exc}"})
                return
            self._send_json(status, result)
            return

        if AUTH_REQUIRED and not self._resolve_user():
            # 前端收到 401 就跳登录页；带上 authRequired 让登录页知道要弹框
            self._send_json(401, {"error": "未登录或登录已过期", "authRequired": True})
            return

        # 产物（图/视频）走专用转发：要支持 Range 分段，通用路由做不到
        if method == "GET" and parts[:2] == ["comfy", "view"]:
            self._proxy_comfy_media(query)
            return
        # 导演台的段片段（一采/二采）同样要流式 + Range
        if method == "GET" and parts[:2] == ["comfy", "clip"]:
            self._proxy_comfy_clip(query)
            return
        # h3svc 的段片段 / 整片：同一条 Range 转发
        if method == "GET" and parts[:2] == ["run", "file"]:
            self._proxy_run_file(query)
            return
        # 素材包上传：几百兆的 zip 先溢写到临时文件，不能整份读进内存
        if method == "POST" and parts == ["run", "pack"]:
            self._stage_pack(query)
            return
        try:
            if method == "GET":
                status, result = route_get(parts, query)
            elif method == "PUT":
                status, result = route_put(parts, _json_body(self))
            elif method == "POST":
                status, result = route_post(parts, query, _raw_body(self))
            else:
                status, result = route_delete(parts, _json_body(self))

            if isinstance(result, dict) and "__raw__" in result:
                self._send_bytes(200, result["__raw__"], str(result.get("__type__") or "application/octet-stream"))
                return
            if isinstance(result, dict) and "__file__" in result:
                self._send_file(Path(result["__file__"]))
                return
            if isinstance(result, dict) and "__media__" in result:
                self._stream_local(Path(result["__media__"]))
                return
            if isinstance(result, dict) and "__download__" in result:
                self._send_bytes(
                    200,
                    result["__download__"],
                    "application/zip",
                    str(result.get("__name__") or "export.zip"),
                )
                return
            self._send_json(status, result)
        except ApiError as exc:
            self._send_json(exc.status, {"error": exc.message})
        except WorkspaceError as exc:
            self._send_json(400, {"error": str(exc)})
        except Exception as exc:  # noqa: BLE001
            self._send_json(500, {"error": f"{type(exc).__name__}: {exc}"})

    def do_GET(self) -> None:
        self._dispatch("GET")

    def do_PUT(self) -> None:
        self._dispatch("PUT")

    def do_POST(self) -> None:
        self._dispatch("POST")

    def do_DELETE(self) -> None:
        self._dispatch("DELETE")

    def do_OPTIONS(self) -> None:
        self.send_response(204)
        self._cors()
        self.end_headers()

    def log_message(self, fmt: str, *args: Any) -> None:
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))


class _Server(ThreadingHTTPServer):
    """
    ``request_queue_size`` 默认是 5 —— 前端一次刷新会并发打过来十几个请求，
    队列打满后内核直接拒绝连接，前端就报「连不上后端」。
    这里放大到 128；daemon_threads 保证 Ctrl-C 时工作线程不拖住退出。
    """

    daemon_threads = True
    request_queue_size = 128


def _cli_users(argv: list[str]) -> int:
    """`python server/app.py user ...` —— 账号只能从这里创建。

    没有注册入口是有意的：这是工作台，不是网站。加人要管理员在本机命令行做。
    """
    parser = argparse.ArgumentParser(
        prog="app.py user", description="剧本台账号管理（本系统不提供注册）"
    )
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_add = sub.add_parser("add", help="新建账号")
    p_add.add_argument("username")
    p_add.add_argument("--password", default="", help="留空则随机生成并打印")
    p_add.add_argument("--display", default="", help="显示名")

    p_pw = sub.add_parser("passwd", help="重置密码")
    p_pw.add_argument("username")
    p_pw.add_argument("--password", default="", help="留空则随机生成并打印")

    p_del = sub.add_parser("del", help="删除账号")
    p_del.add_argument("username")

    sub.add_parser("list", help="列出账号")

    args = parser.parse_args(argv)
    try:
        if args.cmd == "add":
            user, plain = auth_service.create_user(args.username, args.password or None, args.display)
            print(f"已创建账号 {user['username']}（{user['displayName']}）")
            print(f"密码：{plain}")
            print("请把密码交给本人，登录后可在右上角用户菜单里改掉。")
        elif args.cmd == "passwd":
            user, plain = auth_service.set_password(args.username, args.password or None)
            print(f"已重置 {user['username']} 的密码")
            print(f"新密码：{plain}")
        elif args.cmd == "del":
            auth_service.delete_user(args.username)
            print(f"已删除账号 {args.username}")
        else:
            users = auth_service.list_users()
            if not users:
                print("还没有任何账号。")
            for u in users:
                last = (
                    time.strftime("%Y-%m-%d %H:%M", time.localtime(u["lastLoginAt"]))
                    if u.get("lastLoginAt")
                    else "从未登录"
                )
                print(f"  {u['username']:<20} {u['displayName']:<12} 最近登录：{last}")
    except auth_service.AuthError as exc:
        print(f"失败：{exc.message}")
        return 1
    return 0


def main(argv: list[str] | None = None) -> int:
    global AUTH_REQUIRED, STATIC_DIR

    # 行缓冲：启动横幅里有「首次启动的初始密码」，被 stdout 缓冲吞掉的话
    # 用户就永远看不到它（双击 bat 时父进程不是终端就会这样）。
    # errors="replace"：横幅里有 ⚠ 这类 cp936 编不出来的字符。一旦输出被重定向
    # 到文件（`python server/app.py > log.txt`），Python 改用本地编码写它，
    # UnicodeEncodeError 会把整个后端挡在启动那一步 —— 警告不该有这种威力。
    try:
        sys.stdout.reconfigure(line_buffering=True, errors="replace")
    except (AttributeError, ValueError):
        pass

    argv = list(sys.argv[1:] if argv is None else argv)
    if argv and argv[0] == "user":
        return _cli_users(argv[1:])

    parser = argparse.ArgumentParser(description="剧本台后端")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--data-dir", default="", help="数据目录；缺省用上次配置的目录")
    parser.add_argument(
        "--static-dir",
        default=str(DEFAULT_STATIC_DIR),
        help="前端构建产物目录；存在就一起托管（默认 ./dist）",
    )
    parser.add_argument(
        "--no-auth",
        action="store_true",
        help="关闭登录校验。只给集成测试和本机排障用，别在共用机器上这么起",
    )
    args = parser.parse_args(argv)

    AUTH_REQUIRED = not args.no_auth
    STATIC_DIR = Path(args.static_dir).expanduser() if args.static_dir else None

    if args.data_dir:
        # 一次性覆盖：不写全局配置，免得临时目录（集成测试用）被记住
        HOLDER.set_dir(args.data_dir, persist=False)
    else:
        HOLDER.ws.ensure()
        save_config({"dataDir": str(HOLDER.ws.root)})

    first = None
    if AUTH_REQUIRED:
        try:
            first = auth_service.ensure_initial_account()
        except auth_service.AuthError as exc:
            print(f"账号库初始化失败：{exc.message}")

    # 运行任务看守在这里起来：它自己连 ComfyUI 的 /ws、自己记账、自己回收产物。
    # 路径用 lambda 现取，因为数据目录可以在运行中被 /api/config 改走。
    watcher = runwatch.init(comfy_call, lambda: HOLDER.ws.root / "run-jobs.json")

    # 播放缓存（剧本台自己存视频）：放数据目录下的 media/，收片走 download_comfy_media。
    # 路径同样用 lambda 现取 —— 数据目录可以在运行中被 /api/config 改走。
    medialib.configure(
        lambda: HOLDER.ws.root / medialib.MEDIA_DIRNAME,
        download_comfy_media,
    )

    # 段产物台账：它自己盯住 runwatch 的任务表与每台 ComfyUI 的队列/历史，
    # 有变化才把分段结果同步一次到 segment-products.json。浏览器只读台账。
    products.init(
        comfy_call,
        lambda: HOLDER.ws.root / "segment-products.json",
        jobs_provider=lambda: watcher.list_jobs(),
    )

    # 聚合模型队列：一次只让一条占卡（单卡装卸权重比采样还贵），产物直接写进
    # 项目素材目录。参考图先落到 hub-refs/，任务表里只留 file: 指针。
    # local=_hub_local：配音 / 设计音色 / 固化音色也排进同一条队列（还是那张卡），
    # 但由后端 voice 模块干活，浏览器不再挂着一条三分钟请求。
    hub_queue = hubwatch.init(
        hub_call,
        lambda: HOLDER.ws.root / "hub-jobs.json",
        save=lambda pid, name, data: HOLDER.ws.write_asset(pid, name, data),
        refs_provider=lambda: HOLDER.ws.root / "hub-refs",
        local=_hub_local,
        delete=lambda pid, name: HOLDER.ws.delete_asset(pid, name),
    )

    server = _Server((args.host, args.port), Handler)
    print(f"剧本台已启动: http://{args.host}:{args.port}")
    if STATIC_DIR and (STATIC_DIR / "index.html").is_file():
        print(f"前端: 已托管 {STATIC_DIR}（浏览器直接打开上面这个地址）")
    else:
        print(f"前端: 没找到 {STATIC_DIR}/index.html —— 先 `npm run build`，或开发时用 `npm run dev`")
    print(f"数据目录: {HOLDER.ws.root}")
    if not sheet_service.has_pillow():
        # 不阻断启动：只有"把一组设定图拼成参考图"用得到它，其它功能都是标准库
        print(
            "⚠ 没装 Pillow：设定图拼接（/api/sheet/compose）不可用。"
            "装一下就好：python -m pip install -r server/requirements.txt"
        )
    if not AUTH_REQUIRED:
        print("⚠ 已关闭登录校验（--no-auth）")
    elif first:
        user, plain = first
        print("")
        print("=" * 46)
        print("  首次启动，已创建管理员账号")
        print(f"  用户名：{user['username']}")
        print(f"  密  码：{plain}")
        print(f"（也写在 {auth_service.INITIAL_ACCOUNT_PATH}）")
        print("=" * 46)
        print("")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止")
    finally:
        watcher.stop()
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
