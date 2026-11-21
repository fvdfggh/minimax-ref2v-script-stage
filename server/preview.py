"""留档 mp4 → 卡片预览 gif。

为什么不直接把 `<video>` 放进试次卡：卡片要的是「一眼看出这条动没动、往哪动」，
而挂一个带控制条的播放器会撑高整行、一次挂十几个还会把列表拖住。gif 是同样的
信息量，但没有音量、没有进度条、不会自己抢焦点 —— 它只是一张会动的图。

为什么要后端做：浏览器里没有能做 gif 的编码器（canvas 只能出静态帧），
而 ffmpeg 一行滤镜就能解决。这里用本机的 ffmpeg，没有就明说没有，不假装。

产物落在 mp4 旁边、同名 `.gif`：删留档的时候一起删，重新收的时候一起过期。
"""

from __future__ import annotations

import os
import shutil
import subprocess
import threading
from pathlib import Path

#: 允许用户显式指定：装了 ffmpeg 但不在 PATH 里，或者想用某个特定版本
ENV_KEYS = ("SCRIPTSTAGE_FFMPEG", "FFMPEG_PATH")

#: 预览参数。320 宽足够卡片放大看，10fps × 2.5s 大概 300~600KB ——
#: 再高就是拿磁盘换肉眼看不出的差别。
PREVIEW_WIDTH = 320
PREVIEW_FPS = 10
PREVIEW_SECONDS = 2.5

#: 同时最多两个 ffmpeg：一批 30 条试次同时进页面时，不能一次起 30 个进程
_SLOTS = threading.BoundedSemaphore(2)
#: 同一条片子被两个请求同时要 → 只压一次，另一个等它压完
_LOCKS: dict[str, threading.Lock] = {}
_LOCKS_GUARD = threading.Lock()

_found: str | None = None
_searched = False
#: 卡墙一次进页面会并发要好几张 gif：只让一个线程去找 ffmpeg，
#: 其余等它 —— 先置 `_searched` 再找会让输的那一路误判「本机没有 ffmpeg」。
_SEARCH_LOCK = threading.Lock()


def _candidates() -> list[Path]:
    """找 ffmpeg 的地方，按「最可能是这台机器的」排序。

    只查标准库能做的那点事：PATH、环境变量、以及 ComfyUI 便携包里自带的那个
    （`imageio-ffmpeg` 会在 `python_embeded/Lib/site-packages/imageio_ffmpeg/binaries`
    下放一份 ffmpeg 并在运行时用，它不需要进 PATH，所以 which() 找不到它）。
    """
    out: list[Path] = []
    exe = shutil.which("ffmpeg")
    if exe:
        out.append(Path(exe))

    home = Path.home()
    # ComfyUI 便携版的几种摆法：<任意>/python_embeded/... 或 <任意>/ComfyUI/python_embeded/...
    patterns = (
        "python_embeded/Lib/site-packages/imageio_ffmpeg/binaries/ffmpeg*.exe",
        "*/python_embeded/Lib/site-packages/imageio_ffmpeg/binaries/ffmpeg*.exe",
        "ComfyUI/python_embeded/Lib/site-packages/imageio_ffmpeg/binaries/ffmpeg*.exe",
    )
    bases = [home, home / "Desktop", Path.cwd(), Path.cwd().parent]
    for drive in ("C:/", "D:/", "E:/"):
        bases.append(Path(drive))
    for base in bases:
        try:
            if not base.is_dir():
                continue
        except OSError:
            continue
        for pattern in patterns:
            try:
                out.extend(sorted(base.glob(pattern)))
            except (OSError, ValueError):
                continue
    return out


def ffmpeg_exe() -> str | None:
    """本机能不能压 gif。找不到返回 None（调用方据此给一句人话，而不是 500）。"""
    global _found, _searched
    if _searched:
        return _found
    with _SEARCH_LOCK:
        if _searched:
            return _found
        for key in ENV_KEYS:
            p = os.environ.get(key)
            if p and Path(p).is_file():
                _found = str(Path(p))
                break
        else:
            for p in _candidates():
                if p.is_file():
                    _found = str(p)
                    break
        _searched = True
        return _found


def _lock_for(key: str) -> threading.Lock:
    with _LOCKS_GUARD:
        lock = _LOCKS.get(key)
        if lock is None:
            lock = threading.Lock()
            _LOCKS[key] = lock
        return lock


class NoFFmpeg(RuntimeError):
    """本机找不到 ffmpeg —— 预览图做不出来，但片子本身是好的。"""


class PreviewFailed(RuntimeError):
    """ffmpeg 跑挂了：源文件坏了、或者编解码器不支持。"""


def _fresh(gif: Path, src: Path) -> bool:
    try:
        return gif.is_file() and gif.stat().st_size > 0 and gif.stat().st_mtime >= src.stat().st_mtime
    except OSError:
        return False


def ensure_gif(src: Path, *, force: bool = False) -> Path:
    """给定 mp4，返回它旁边的 gif（需要就现压一张）。已存在且比 mp4 新就复用。"""
    gif = src.with_suffix(".gif")
    if not force and _fresh(gif, src):
        return gif

    exe = ffmpeg_exe()
    if not exe:
        raise NoFFmpeg("没找到 ffmpeg")

    key = str(gif)
    with _lock_for(key):
        if not force and _fresh(gif, src):
            return gif
        # `.tmp` + rename：正在压的 gif 不能被浏览器当成完整文件读走
        tmp = gif.with_name(f"{gif.stem}.{os.getpid()}.tmp.gif")
        filt = (
            f"fps={PREVIEW_FPS},scale={PREVIEW_WIDTH}:-2:flags=lanczos,"
            "split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];"
            "[b][p]paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle"
        )
        cmd = [
            exe, "-y", "-v", "error",
            "-i", str(src),
            "-t", f"{PREVIEW_SECONDS:g}",
            "-vf", filt,
            "-loop", "0",
            str(tmp),
        ]
        with _SLOTS:
            try:
                proc = subprocess.run(cmd, capture_output=True, timeout=180)
            except subprocess.TimeoutExpired as exc:  # noqa: UP041
                tmp.unlink(missing_ok=True)
                raise PreviewFailed("压预览超时（180s）") from exc
        try:
            if proc.returncode != 0 or not tmp.is_file() or tmp.stat().st_size == 0:
                msg = (proc.stderr or b"").decode("utf-8", "replace").strip().splitlines()
                raise PreviewFailed(msg[-1] if msg else f"ffmpeg 退出码 {proc.returncode}")
            os.replace(tmp, gif)
        finally:
            tmp.unlink(missing_ok=True)
        return gif
