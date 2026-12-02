"""h3svc 原生客户端：时间线翻译 + 素材包上传 + 任务/导出接口。

剧本台不再碰 ComfyUI。以前提交要把时间线编译成一份 ComfyUI API 工作流、
经 ``/prompt`` 下发、再听 WebSocket 和 ``/history`` 回收；现在一切都走
``h3svc`` 自己的 HTTP 协议（``/v1/generations`` 一族），这个模块就是两边
的**唯一翻译层**：

* :func:`build_series` —— 打包时间线（v5）+ 运行配置 → ``kind='series'``
  的请求体。字段名、取值范围、默认值全部按 h3svc ``_validate_series`` 对齐，
  翻译错一处对面就直接 400；
* :func:`stage_pack` / :func:`stage_pack_file` —— 把 ``.mmxpack.zip`` 里的
  二进制**流式**传到 h3svc 的 ``POST /upload/image?subfolder=``，返回真正
  落地的相对路径集合。按目录并发、ZIP 条目边解压边发，整包不再进内存。
  没传上去的素材必须从请求体里剔掉，否则对面会报「material file not found」；
* 提交 / 查询 / 取消 / 导出 / 两个状态接口 —— 薄封装，错误统一成
  :class:`H3Error`（带着能给人看的中文原因）。

只准用标准库 —— 后端其它模块都是这个约定。
"""

from __future__ import annotations

import copy
import functools
import hashlib
import io
import json
import math
import re
import threading
import zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path, PurePosixPath
from typing import Any, Callable, Iterable
from urllib.parse import quote

import transfer

#: ``(base, method, path, body=?, raw=?, content_type=?, timeout=?) -> (status, ct, bytes)``
HttpCall = Callable[..., tuple[int, str, bytes]]

GENERATIONS = "/v1/generations"

CANVAS_MULTIPLE = 32
H3_FPS = 24
MAX_REFERENCE_IMAGES = 9
#: 二采种子：节点侧写死的固定值（`second_sampling_support.py` 的 `SECOND_SEED_FIXED`）
SECOND_SEED_FIXED = 20240
#: 早期从工作流抄进来的老种子，一律当成「没设过」
LEGACY_SECOND_SEED = 156680013701846
SECOND_STAGE_OFF = "off"
SECOND_STAGE_PAIR = "pair"
SECOND_STAGE_DIRECT = "direct"

#: h3svc 只有两个 checkpoint；模型配置里的 unet 文件名由前端折算成这两个之一。
CHECKPOINTS = ("ref2va", "fl2va")
#: extras 里属于「两套模型配置」的键，其余键 h3svc 没有对应字段。
#: ``te_backend`` 是整 job 级的文本编码器（一二采共用），一采写在顶层。
MODEL_EXTRA_KEYS = {"model", "loras", "attention_backend", "te_backend",
                    "second_model", "second_loras", "second_attention_backend"}

_UPSCALE_MODES = {"megapixels", "p", "scale by multiplier", "target dimensions"}
_VIDEO_SUFFIXES = {".mp4", ".mov", ".webm", ".mkv", ".m4v", ".avi", ".mpg", ".mpeg"}
_AUDIO_SUFFIXES = {".wav", ".mp3", ".flac", ".ogg", ".opus", ".m4a", ".aac", ".wma"}
_PICTURE_TAG = re.compile(r"<Picture\s+(\d+)\s*>", re.IGNORECASE)


class H3Error(Exception):
    """给路由层直接翻译成 HTTP 错误。"""

    def __init__(self, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.message = message
        self.status = status


# --------------------------------------------------------------------------- #
# 小工具
# --------------------------------------------------------------------------- #

def _int(value: Any, fallback: int = 0) -> int:
    if isinstance(value, bool):
        return fallback
    try:
        return int(value)
    except (TypeError, ValueError):
        return fallback


def _num(value: Any, fallback: float = 0.0) -> float:
    if isinstance(value, bool):
        return fallback
    try:
        out = float(value)
    except (TypeError, ValueError):
        return fallback
    return out if math.isfinite(out) else fallback


def _clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, value))


def snap_canvas(value: Any, fallback: int) -> int:
    """画布必须是 32 的倍数（h3svc 强校验），同时夹在 [64, 4096]。"""
    n = _int(value, 0) or fallback
    return max(64, min(4096, int(round(n / CANVAS_MULTIPLE)) * CANVAS_MULTIPLE))


def norm_rel(path: Any) -> str:
    """包内相对路径 → posix、去掉开头的 ``./`` 与多余层级。"""
    text = str(path or "").replace("\\", "/").strip()
    parts = [p for p in PurePosixPath(text).parts if p not in ("", ".")]
    if not parts or any(p == ".." for p in parts):
        raise ValueError(f"素材包里有非法路径：{path!r}")
    return "/".join(parts)


def timeline_hash(timeline: Any) -> str:
    """时间线内容的规范化指纹，用来判定两条时间线是不是同一份。

    只取结构、不取排版：解析成对象后按键排序、紧凑序列化再 sha1。
    前端打包时会原样透传 ``timeline_data``，所以这里也接受 JSON 字符串。
    """
    if isinstance(timeline, str):
        try:
            timeline = json.loads(timeline)
        except (TypeError, ValueError):
            return ""
    if not isinstance(timeline, (dict, list)):
        return ""
    blob = json.dumps(
        timeline, sort_keys=True, ensure_ascii=False, separators=(",", ":")
    ).encode("utf-8")
    return hashlib.sha1(blob).hexdigest()[:16]


def stage_of(config: dict[str, Any]) -> str:
    """三态。与前端 ``secondStageOf`` 同一套迁移规则。

    老配置只有两个布尔：只有 ``secondOnly`` 真的会让节点跑二采，所以按它迁移；
    ``secondEnabled`` 单独为 true 在节点上什么都不会发生，一律当「仅一采」。
    """
    raw = str(config.get("secondStage") or "").strip()
    if raw in (SECOND_STAGE_OFF, SECOND_STAGE_PAIR, SECOND_STAGE_DIRECT):
        return raw
    return SECOND_STAGE_PAIR if config.get("secondOnly") is True else SECOND_STAGE_OFF


def second_seed_of(config: dict[str, Any]) -> int:
    value = config.get("secondSeed")
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return SECOND_SEED_FIXED
    seed = int(value)
    if seed == LEGACY_SECOND_SEED:
        return SECOND_SEED_FIXED
    return max(0, min(seed, 2**63 - 1))


def second_sampler_of(config: dict[str, Any]) -> str:
    """``""`` / ``跟随一采`` = 交给节点决定，不写这个字段。"""
    text = str(config.get("secondSampler") or "").strip()
    return "" if text in ("", "跟随一采") else text


def _upscale_of(config: dict[str, Any]) -> dict[str, Any]:
    """运行配置 → 放大节点口径。字符串逐字照抄 ``secondPass.ts``。"""
    mode = str(config.get("secondUpscaleMode") or "megapixels").strip()
    if mode not in _UPSCALE_MODES:
        mode = "megapixels"
    spec: dict[str, Any] = {
        "mode": mode,
        "megapixels": round(_clamp(_num(config.get("secondMegapixels"), 1.0), 0.01, 16.0), 3),
        "p": int(_clamp(_int(config.get("secondPTier"), 720), 16, 4096)),
        "scale": round(_clamp(_num(config.get("secondScale"), 2.0), 1.0, 8.0), 3),
        "width": int(_clamp(_int(config.get("secondWidth"), 1280), 64, 8192)),
        "height": int(_clamp(_int(config.get("secondHeight"), 720), 64, 8192)),
        "align": int(_clamp(_int(config.get("secondAlign"), 32), 1, 128)),
    }
    if mode == "p":
        # p 档的点位定义在 16 网格上（720 = 45×16），h3svc 内部也固定 16
        spec["align"] = 16
    return spec


# --------------------------------------------------------------------------- #
# 时间线 → series 请求体
# --------------------------------------------------------------------------- #

def _frames_of(segment: dict[str, Any]) -> int:
    """段帧数。打包层已经把 ``frameCount`` / ``length`` 对齐过 17k+5 / 17k。"""
    for key in ("frameCount", "length"):
        n = _int(segment.get(key), 0)
        if n > 0:
            return n
    return 0


def _file_row(
    entry: dict[str, Any],
    key: str,
    uploaded: set[str] | None,
) -> dict[str, Any] | None:
    """时间线的一条素材 → h3svc 的一条文件规格；文件没传上去就返回 None。"""
    if not isinstance(entry, dict):
        return None
    rel = entry.get(f"{key}File")
    name = str(entry.get("fileName") or "").strip()
    if not name and rel:
        name = PurePosixPath(norm_rel(rel)).name
    if not name:
        return None
    subfolder = str(entry.get("subfolder") or "").strip()
    rel_path = norm_rel(rel) if rel else norm_rel(f"{subfolder}/{name}" if subfolder else name)
    if uploaded is not None and rel_path not in uploaded:
        return None
    row: dict[str, Any] = {key: name}
    if subfolder:
        row["subfolder"] = subfolder
    return row


def _noise_aug(entry: dict[str, Any], fallback: float = 1.0) -> float:
    value = entry.get("visualNoiseAug")
    if value is None:
        return fallback
    return round(_clamp(_num(value, fallback), 0.0, 1.0), 4)


def _keyframes_of(segment: dict[str, Any], uploaded: set[str] | None) -> list[dict[str, Any]]:
    """段内关键帧：图片 / 视频 / 音频三种锚点，按时间线顺序原样保留。

    时间线的 ``frameIdx`` 是「落在段内第几帧」，对应 h3svc 的 ``frame_index``；
    强度折算过的 ``visualNoiseAug`` 对应 ``noise_aug``。音频没有视觉混噪这条
    软化路径，固定 1.0。
    """
    out: list[dict[str, Any]] = []
    for item in segment.get("kfImages") or []:
        row = _file_row(item, "image", uploaded)
        if row is None:
            continue
        row["index"] = _int(item.get("index"), 0)
        row["frame_index"] = max(0, _int(item.get("frameIdx"), 0))
        row["noise_aug"] = _noise_aug(item)
        row["fit"] = "center"
        out.append(row)
    for item in segment.get("kfVideos") or []:
        row = _file_row(item, "video", uploaded)
        if row is None:
            continue
        row["index"] = _int(item.get("index"), 0)
        row["frame_index"] = max(0, _int(item.get("frameIdx"), 0))
        row["noise_aug"] = _noise_aug(item)
        out.append(row)
    for item in segment.get("kfAudios") or []:
        row = _file_row(item, "audio", uploaded)
        if row is None:
            continue
        row["index"] = _int(item.get("index"), 0)
        row["frame_index"] = max(0, _int(item.get("frameIdx"), 0))
        row["noise_aug"] = 1.0
        out.append(row)
    return out


def _ref_media_of(
    segment: dict[str, Any],
    key: str,
    uploaded: set[str] | None,
) -> list[dict[str, Any]]:
    """参考视频 / 参考音频。``startFrameIdx`` 在这个协议里没有对应字段。"""
    out: list[dict[str, Any]] = []
    bucket = "refVideos" if key == "video" else "refAudios"
    for item in segment.get(bucket) or []:
        row = _file_row(item, key, uploaded)
        if row is not None:
            out.append(row)
    return out


def _shared_references(
    timeline: dict[str, Any],
    uploaded: set[str] | None,
) -> tuple[list[dict[str, Any]], dict[int, int]]:
    """全局参考图 + 旧编号 → 新编号。

    h3svc 的 ``filter_and_renumber`` 只认「列表第 i 个 = ``<Picture i+1>``」，
    而打包层的 ``index`` 是 ``pictureN - 1`` —— 编号被压缩重排过就不一定连续。
    所以这里**先在剧本台这边补齐**：按 index 排好、剔掉没传上去的文件，得到
    位置 → 新编号；再拿这张表改写每段提示词里的 ``<Picture N>``。
    """
    rows = (timeline.get("global") or {}).get("refs")
    if not isinstance(rows, list):
        return [], {}
    ordered = sorted(
        (r for r in rows if isinstance(r, dict)),
        key=lambda r: _int(r.get("index"), 0),
    )
    kept: list[tuple[int, dict[str, Any]]] = []
    for entry in ordered:
        picture_n = _int(entry.get("index"), 0) + 1
        if picture_n <= 0:
            continue
        row = _file_row(entry, "image", uploaded)
        if row is None:
            continue
        kept.append((picture_n, row))
    kept = kept[:MAX_REFERENCE_IMAGES]
    mapping = {old: pos + 1 for pos, (old, _row) in enumerate(kept)}
    return [row for _old, row in kept], mapping


def _rewrite_pictures(prompt: str, mapping: dict[int, int]) -> str:
    if not mapping:
        return prompt

    def repl(match: re.Match[str]) -> str:
        old = int(match.group(1))
        new = mapping.get(old)
        return f"<Picture {new}>" if new is not None else match.group(0)

    return _PICTURE_TAG.sub(repl, prompt)


def _apply_model_extras(
    body: dict[str, Any], extras: dict[str, Any], *, second: bool = True
) -> list[str]:
    """两套模型配置（extras）→ 请求体。

    一采用顶层 ``model`` / ``loras`` / ``attention_backend``，二采用
    ``second.model`` / ``second.loras`` / ``second.attention_backend``。
    ``model`` 就是服务上的 unet 文件名（下拉里选的那个），原样发过去；h3svc
    自己按文件名对到 checkpoint。二采关着时连配置一起收掉：h3svc 会当场校验
    LoRA 文件，二采根本不跑却因为「二采那一路的文件不存在」整跑 400，没有道理。
    ``extras`` 里放不下的键由调用方记进提示。
    """
    model = str(extras.get("model") or "").strip()
    if model:
        body["model"] = model
    loras = extras.get("loras")
    # `[]` 是「这一路显式不加 LoRA」，字段缺省才是「走服务默认（按模型种类）」，
    # 两者不能折叠：以前把空列表丢掉，用户选了"不加"还是会被套上生产 LoRA
    if isinstance(loras, list):
        body["loras"] = loras
    attention = str(extras.get("attention_backend") or "").strip()
    if attention:
        body["attention_backend"] = attention
    # 整 job 级文本编码器（native / pk）：一二采共用，写顶层
    te_backend = str(extras.get("te_backend") or "").strip()
    if te_backend:
        body["te_backend"] = te_backend

    if second:
        block = body.get("second") if isinstance(body.get("second"), dict) else {}
        second_loras = extras.get("second_loras")
        if isinstance(second_loras, list):
            block["loras"] = second_loras
        second_attention = str(extras.get("second_attention_backend") or "").strip()
        if second_attention:
            block["attention_backend"] = second_attention
        second_model = str(extras.get("second_model") or "").strip()
        if second_model:
            block["model"] = second_model
        if block:
            body["second"] = block
    return [key for key in sorted(extras)
            if key not in MODEL_EXTRA_KEYS and extras.get(key) not in (None, "", [], {})]


def build_series(meta: dict[str, Any]) -> tuple[dict[str, Any], list[str]]:
    """打包时间线 + 运行配置 → ``POST /v1/generations`` 的 series 请求体。

    第二个返回值是给人看的提示（字段没法翻过去、素材被剔除等），调用方记进
    任务的 ``skipped``。翻译规则逐条对齐 ``src/domain/run.ts`` 的
    ``applyRunConfigToApi`` 与 ``secondPass.ts``：
    以前写进导演节点 widget 的，现在写进请求体；以前改放大节点的，现在改
    ``upscale`` 对象。
    """
    timeline = meta.get("timeline")
    if not isinstance(timeline, dict):
        raise H3Error("提交里缺少 timeline（时间线）", 400)
    config = meta.get("config")
    if not isinstance(config, dict):
        config = {}

    segments = timeline.get("segments")
    if not isinstance(segments, list) or not segments:
        raise H3Error("时间线里没有可渲染的段", 400)

    output = timeline.get("output") if isinstance(timeline.get("output"), dict) else {}
    fps = _int(timeline.get("frameRate"), 0) or _int(config.get("frameRate"), H3_FPS)
    if fps != H3_FPS:
        raise H3Error(
            f"h3svc 只按 24 fps 出片；当前帧率是 {fps}。"
            "请把运行配置的帧率改成 24 再提交。",
            400,
        )

    width = snap_canvas(config.get("width") or output.get("width"), 864)
    height = snap_canvas(config.get("height") or output.get("height"), 480)

    uploaded_raw = meta.get("uploaded")
    uploaded = set(uploaded_raw) if isinstance(uploaded_raw, (list, set, tuple)) else None
    references, picture_map = _shared_references(timeline, uploaded)

    notes: list[str] = []
    body: dict[str, Any] = {
        "kind": "series",
        "model": "ref2va",
        "width": width,
        "height": height,
        "fps": fps,
        "steps": int(_clamp(_int(config.get("steps"), 25), 1, 200)),
        "seed": max(0, _int(meta.get("seed") if meta.get("seed") is not None
                            else config.get("seed"), 0)),
        "guidance": round(_clamp(_num(config.get("cfg"), 1.0), 0.0, 50.0), 4),
        "sampler": str(config.get("sampler") or "res_multistep"),
        "scheduler": str(config.get("scheduler") or "simple"),
        "shift_video": round(_clamp(_num(config.get("shiftVideo"), 12.0), 0.0001, 100.0), 4),
        "shift_audio": round(_clamp(_num(config.get("shiftAudio"), 3.0), 0.0001, 100.0), 4),
        "ref_max_size": int(_clamp(_int(config.get("refMaxSize"), 1024), 32, 8192)),
    }

    if references:
        body["references"] = references
        if uploaded is not None and len(references) < len(
            [r for r in (timeline.get("global") or {}).get("refs") or []
             if isinstance(r, dict)]
        ):
            notes.append(
                f"有 {len(references)} 张全局参考图随包上传；没传上去的素材已从请求里剔除，"
                "提示词里的编号也按剩余素材重排过。"
            )

    # 一采自定义 sigmas（空 = 交给服务默认调度）。面板上的「用 sigmas」关着时
    # 文本只是留着下次开，不能悄悄生效 —— 和「沿用配方重跑」的 use_sigmas 同口径。
    sigmas = str(config.get("sigmas") or "").strip()
    if sigmas and config.get("useSigmas") is not True:
        notes.append("「用 sigmas」关着，这一次按步数 + 调度器生成调度（文本框内容没发）。")
        sigmas = ""
    if sigmas:
        body["pass1"] = {"sigmas": sigmas}

    stage = stage_of(config)
    body["second_stage"] = stage
    body["second_seed"] = second_seed_of(config)
    sampler2 = second_sampler_of(config)
    if sampler2:
        body["second_sampler"] = sampler2
    sigmas2 = str(config.get("secondSigmas") or "").strip()
    if sigmas2:
        body["second_sigmas"] = sigmas2
    run_model = str(config.get("runModel") or "").strip()
    if run_model:
        body["run_model"] = run_model
    # 二采 checkpoint 走 second.model（extras.second_model）；second_run_model 是
    # 导演台的「模型支路」名，现在两套配置各自带 checkpoint，再发会被当成 same
    # 覆盖掉显式配置，所以这里不再发。
    if stage != SECOND_STAGE_OFF:
        body["upscale"] = _upscale_of(config)

    if any(isinstance(s, dict) and s.get("refVideos") for s in segments):
        notes.append("参考视频的「起帧位」协议里没有对应字段，按从第 0 帧开始处理。")

    # 片段素材：段级关键帧 / 参考视频 / 参考音频
    cleaned: list[dict[str, Any]] = []
    for index, segment in enumerate(segments):
        if not isinstance(segment, dict):
            raise H3Error(f"第 {index + 1} 段不是对象", 400)
        prompt = str(segment.get("prompt") or "").strip()
        prompt = _rewrite_pictures(prompt, picture_map)
        if not prompt:
            raise H3Error(
                f"第 {index + 1} 段没有提示词；h3svc 不接受空段，"
                "请补上画面描述或用「选择运行」跳过节拍。",
                400,
            )
        row: dict[str, Any] = {"prompt": prompt}
        frames = _frames_of(segment)
        if frames > 0:
            row["num_frames"] = max(5, min(frames, 2000))
        # 显式写 false：h3svc 默认对 i>0 的段钉上一段尾帧，转场进入的段不能被误钉
        row["continuity"] = bool(segment.get("continuityFromPrev") is True)
        keyframes = _keyframes_of(segment, uploaded)
        if keyframes:
            row["keyframes"] = keyframes
        videos = _ref_media_of(segment, "video", uploaded)
        if videos:
            row["videos"] = videos
        audios = _ref_media_of(segment, "audio", uploaded)
        if audios:
            row["audios"] = audios
        cleaned.append(row)
    body["segments"] = cleaned

    # 顶层帧数只用于连续性窗口的预检；以最长的一段为准，避免误拦合法配置
    frame_counts = [row["num_frames"] for row in cleaned if row.get("num_frames")]
    if frame_counts:
        body["num_frames"] = max(frame_counts)

    # 打包层的 continuityEnabled 就是「有没有段真的引用上段」；照抄这个判据，
    # 否则「总开关开着、但没有段挂钩」也会让 h3svc 按上下文窗口预检帧长，
    # 把合法短片误拦成「导出不足 34 帧」。
    continuity_on = any(row.get("continuity") is True for row in cleaned)
    overlap = _int(output.get("continuityOverlapFrames"), 22)
    redraw = _num(output.get("continuityRedraw"), 0.1)
    # 导演台（Opt）的判据只看重绘幅度：`continuity_redraw > 0` 走锥形重绘
    # （continue），否则走官方 Guide 锚点（guide）。`continuityMode` 在导演台
    # 里是摆设（剧本台的包恒写 "guide"），照它翻译会让 h3svc 走进导演台从不
    # 走的那条路 —— 锚点和 latent 头同时写 = 两个都做 = 都不做。
    continuity: dict[str, Any] = {
        "enabled": continuity_on,
        "mode": "continue" if redraw > 0 else "guide",
    }
    if overlap >= 22:
        continuity["context_frames"] = overlap
    continuity["seam_min"] = round(_clamp(redraw, 0.0, 0.95), 4)
    # 「引用上段」参考的是上游**成品尾**（整段跑完的终态 x0），不是上游第 1 步的
    # 粗估计。这正是导演台取「上游尾」的语义，也是逐位验收实际证明的那一档
    # （_six_director.py：SIX_X0_LAG=成品）。h3svc 不收到 x0_lag 时默认 1 —— 取
    # 上游第 1 步 x0（σ≈1 的粗头），接缝就会像硬切。这里显式发「成品」。
    if continuity_on:
        continuity["x0_lag"] = "成品"
    body["continuity"] = continuity

    episode = str(meta.get("episodeId") or "").strip()
    if episode:
        body["scope"] = episode

    picks = meta.get("onlySegments")
    if isinstance(picks, (list, tuple)):
        wanted: list[int] = []
        for item in picks:
            if isinstance(item, bool):
                continue
            n = _int(item, -1)
            if 0 <= n < len(cleaned) and n not in wanted:
                wanted.append(n)
        wanted.sort()
        # 全选 / 空选 = 整条时间线，和 h3svc 的 indices=None 等价
        if wanted and len(wanted) < len(cleaned):
            body["indices"] = wanted

    raw_cards = config.get("cards")
    if raw_cards is not None:
        text = raw_cards.strip() if isinstance(raw_cards, str) else raw_cards
        if text != "":
            # 「关闭」= 显式空列表（只跑发起任务的那张卡）；只有省略这个字段
            # 才表示"全部副本"。以前把关闭折叠成不传，等于反向打开了所有卡。
            body["pipeline_cards"] = parse_cards(raw_cards)
    split = str(config.get("split") or "").strip()
    if split:
        body["pipeline_split"] = split

    extras = config.get("extras") if isinstance(config.get("extras"), dict) else {}
    leftovers = _apply_model_extras(body, extras, second=stage != SECOND_STAGE_OFF)
    if leftovers:
        notes.append(
            "运行配置 extras 里除两套模型配置（model / loras / attention_backend / "
            f"second_model / second_loras / second_attention_backend）外的旋钮，"
            f"h3svc 没有对应字段：{', '.join(leftovers)}。")

    return body, notes


def _set_pass1_sigmas(body: dict[str, Any], text: Any) -> None:
    sigmas = str(text or "").strip()
    pass1 = body.get("pass1") if isinstance(body.get("pass1"), dict) else {}
    if sigmas:
        body["pass1"] = {**pass1, "sigmas": sigmas}
    else:
        pass1.pop("sigmas", None)
        if pass1:
            body["pass1"] = pass1
        else:
            body.pop("pass1", None)


def _apply_inputs(body: dict[str, Any], inputs: dict[str, Any]) -> None:
    """导演节点口径的旋钮 → 请求体字段。落不到请求体上的键静默忽略。"""
    if inputs.get("seed") is not None:
        body["seed"] = max(0, _int(inputs.get("seed"), _int(body.get("seed"), 0)))
    if inputs.get("steps") is not None:
        body["steps"] = int(_clamp(_int(inputs["steps"], 25), 1, 200))
    if inputs.get("cfg") is not None:
        body["guidance"] = round(
            _clamp(_num(inputs["cfg"], 1.0), 0.0, 50.0), 4)
    for key in ("sampler", "scheduler"):
        text = str(inputs.get(key) or "").strip()
        if text:
            body[key] = text
    if inputs.get("shift_video") is not None:
        body["shift_video"] = round(
            _clamp(_num(inputs["shift_video"], 12.0), 0.0001, 100.0), 4)
    if inputs.get("shift_audio") is not None:
        body["shift_audio"] = round(
            _clamp(_num(inputs["shift_audio"], 3.0), 0.0001, 100.0), 4)
    if inputs.get("width") is not None:
        body["width"] = snap_canvas(inputs.get("width"), _int(body.get("width"), 864))
    if inputs.get("height") is not None:
        body["height"] = snap_canvas(inputs.get("height"), _int(body.get("height"), 480))
    fps = inputs.get("frame_rate")
    if fps is not None and _int(fps, H3_FPS) != H3_FPS:
        raise H3Error(
            f"h3svc 只按 24 fps 出片；当前帧率是 {_int(fps, 0)}。"
            "请把运行配置的帧率改成 24 再提交。",
            400,
        )
    if inputs.get("ref_max_size") is not None:
        body["ref_max_size"] = int(
            _clamp(_int(inputs["ref_max_size"], 1024), 32, 8192))
    if "pipeline_cards" in inputs:
        raw_cards = inputs.get("pipeline_cards")
        blank = raw_cards is None or (
            isinstance(raw_cards, str) and not raw_cards.strip())
        if blank:
            body.pop("pipeline_cards", None)
        else:
            # 同 build_series：「关闭」要落成 []（单卡），不能当成未指定。
            body["pipeline_cards"] = parse_cards(raw_cards)
    if "pipeline_split" in inputs:
        split = str(inputs.get("pipeline_split") or "").strip()
        if split:
            body["pipeline_split"] = split
        else:
            body.pop("pipeline_split", None)
    run_model = str(inputs.get("run_model") or "").strip()
    if run_model:
        body["run_model"] = run_model
    if inputs.get("second_seed") is not None:
        body["second_seed"] = second_seed_of({"secondSeed": inputs.get("second_seed")})
    if "use_sigmas" in inputs and inputs.get("use_sigmas") is not True:
        # 关掉一采自定义 sigmas：文本没了才真的走服务默认调度
        _set_pass1_sigmas(body, "")
    if "second_only" in inputs:
        body["second_stage"] = (
            SECOND_STAGE_PAIR if inputs.get("second_only") is True else SECOND_STAGE_OFF)
        if body["second_stage"] == SECOND_STAGE_OFF:
            body.pop("upscale", None)


def patch_series(
    body: dict[str, Any],
    patch: dict[str, Any],
) -> tuple[dict[str, Any], list[str]]:
    """在已翻译好的 series 请求体上改几样东西（沿用配方重跑）。

    配方是 h3svc 任务里存的 ``params``（那次提交的成品请求体）。交付页改的是
    "这一跑怎么跑"，不是"重编一份时间线"，所以只允许点名改几个键：

    * ``onlySegments`` —— 这次跑哪几段（0 起；空/全选 = 整条）；
    * ``inputs``       —— ``pipelinePromptInputs`` 的口径（seed/steps/cfg/卡/切分…），
                          落不到请求体上的键静默忽略；
    * ``secondPass``   —— 二采整档（RunConfig 形状）：阶段、种子、采样器、两个
                          sigmas 与放大规格。它比 ``inputs``/``secondOnly`` 更权威；
    * ``secondOnly``   —— 「二采直出」老开关，只在没给 ``secondPass`` 时生效。

    不改传进来的 dict（``params`` 可能正被轮询读着）。
    """
    out = copy.deepcopy(body) if isinstance(body, dict) else {}
    if not isinstance(out, dict) or not out:
        raise H3Error("没有可沿用的配方（这次提交的参数是空的）", 400)
    patch = patch if isinstance(patch, dict) else {}
    notes: list[str] = []

    segments = out.get("segments")
    seg_count = len(segments) if isinstance(segments, list) else 0

    inputs = patch.get("inputs")
    if isinstance(inputs, dict) and inputs:
        _apply_inputs(out, inputs)

    if isinstance(patch.get("secondOnly"), bool) and not isinstance(
            patch.get("secondPass"), dict):
        out["second_stage"] = (
            SECOND_STAGE_PAIR if patch["secondOnly"] else SECOND_STAGE_OFF)
        if out["second_stage"] == SECOND_STAGE_OFF:
            out.pop("upscale", None)
            out.pop("second", None)

    sp = patch.get("secondPass")
    if isinstance(sp, dict) and sp:
        stage = stage_of(sp)
        out["second_stage"] = stage
        out["second_seed"] = second_seed_of(sp)
        sampler2 = second_sampler_of(sp)
        if sampler2:
            out["second_sampler"] = sampler2
        else:
            out.pop("second_sampler", None)
        second_sigmas = str(sp.get("secondSigmas") or "").strip()
        if second_sigmas:
            out["second_sigmas"] = second_sigmas
        else:
            out.pop("second_sigmas", None)
        _set_pass1_sigmas(out, sp.get("sigmas"))
        if stage != SECOND_STAGE_OFF:
            out["upscale"] = _upscale_of(sp)
        else:
            out.pop("upscale", None)
            out.pop("second", None)
        if isinstance(sp.get("extras"), dict):
            # 交付页这次改的模型配置（两套）随 secondPass 一起过来
            _apply_model_extras(out, sp["extras"], second=stage != SECOND_STAGE_OFF)
    knobs = patch.get("modelKnobs")
    if isinstance(knobs, dict):
        _apply_model_extras(
            out, knobs, second=out.get("second_stage") != SECOND_STAGE_OFF)

    picks = patch.get("onlySegments")
    if isinstance(picks, (list, tuple)):
        wanted: list[int] = []
        missing = 0
        for item in picks:
            if isinstance(item, bool):
                continue
            n = _int(item, -1)
            if not 0 <= n < seg_count:
                missing += 1
            elif n not in wanted:
                wanted.append(n)
        wanted.sort()
        if wanted and len(wanted) < seg_count:
            out["indices"] = wanted
        else:
            out.pop("indices", None)
        if missing > 0:
            notes.append(f"勾选里有 {missing} 段已经不在配方的时间线上，已跳过。")

    return out, notes


def parse_cards(value: Any) -> list[int]:
    """选卡文本 → 物理卡下标。规则同前端 ``parseCardList``：提取所有数字段。"""
    if value is None:
        return []
    if isinstance(value, (list, tuple)):
        out: list[int] = []
        for item in value:
            for n in parse_cards(item):
                if n not in out:
                    out.append(n)
        return out
    if isinstance(value, bool):
        return []
    if isinstance(value, int):
        return [value] if value >= 0 else []
    out = []
    for match in re.findall(r"\d+", str(value)):
        n = int(match)
        if n not in out:
            out.append(n)
    return out


# --------------------------------------------------------------------------- #
# 素材包
# --------------------------------------------------------------------------- #

def _zip_source(archive: bytes | str | Path) -> io.BytesIO | str:
    if isinstance(archive, (bytes, bytearray)):
        # BytesIO 不复制底层字节，各线程各持一个读指针
        return io.BytesIO(bytes(archive))
    return str(archive)


_TLS = threading.local()


def _zip_for(archive: bytes | str | Path) -> zipfile.ZipFile:
    """每个上传线程、每次调用各开一份 ZIP：``ZipFile.read`` 共享文件指针，
    多线程并发解压会互相 seek 到错误的位置。"""
    zf = getattr(_TLS, "zip", None)
    if zf is None:
        zf = _TLS.zip = zipfile.ZipFile(_zip_source(archive))
    return zf


def _drop_zip() -> None:
    zf = getattr(_TLS, "zip", None)
    _TLS.zip = None
    if zf is not None:
        try:
            zf.close()
        except Exception:  # noqa: BLE001
            pass


def _pack_plan(archive: bytes | str | Path) -> dict[str, list[tuple[str, zipfile.ZipInfo]]]:
    """按目录分组。只读中央目录，不解压任何条目。"""
    try:
        with zipfile.ZipFile(_zip_source(archive)) as zf:
            infos = zf.infolist()
    except zipfile.BadZipFile:
        raise H3Error("素材包不是有效的 zip（.mmxpack）", 400) from None
    groups: dict[str, list[tuple[str, zipfile.ZipInfo]]] = {}
    for info in infos:
        if info.is_dir() or info.filename.startswith("__MACOSX/"):
            continue
        try:
            rel = norm_rel(info.filename)
        except ValueError:
            continue
        name = PurePosixPath(rel).name
        if not name or name.startswith(".") or name.lower().endswith(".json"):
            continue
        folder = str(PurePosixPath(rel).parent)
        folder = "" if folder == "." else folder
        groups.setdefault(folder, []).append((name, info))
    return groups


def _open_entry(archive: bytes | str | Path, info: zipfile.ZipInfo) -> Any:
    return _zip_for(archive).open(info)


def _upload_group(
    base: str,
    folder: str,
    entries: list[tuple[str, zipfile.ZipInfo]],
    archive: bytes | str | Path,
    timeout: float,
) -> None:
    files = [
        (name, functools.partial(_open_entry, archive, info), info.file_size)
        for name, info in entries
    ]
    try:
        transfer.upload_folder(base, folder, files, timeout=timeout)
    except transfer.TransferError as exc:
        raise H3Error(
            f"上传素材失败（{folder or '根目录'}）：{exc.message}", exc.status
        ) from exc
    finally:
        _drop_zip()


def _upload_pack(
    base: str,
    archive: bytes | str | Path,
    groups: dict[str, list[tuple[str, zipfile.ZipInfo]]],
    timeout: float,
) -> set[str]:
    uploaded = {
        f"{folder}/{name}" if folder else name
        for folder, entries in groups.items()
        for name, _info in entries
    }
    if not groups:
        return uploaded
    errors: list[str] = []

    def one(folder: str) -> None:
        try:
            _upload_group(base, folder, groups[folder], archive, timeout)
        except H3Error as exc:
            errors.append(exc.message)

    # 目录级并发：每个目录一条独立连接、各开一份 ZIP。素材通常按
    # references/keyframes/audio 分目录，正好是能并行的天然单位。
    workers = min(transfer.UPLOAD_WORKERS, len(groups)) or 1
    with ThreadPoolExecutor(max_workers=workers) as pool:
        list(pool.map(one, sorted(groups)))
    if errors:
        raise H3Error("；".join(errors), 502)
    return uploaded


def stage_pack(
    base: str,
    archive: bytes,
    *,
    timeout: float = 300.0,
) -> set[str]:
    """把 ``.mmxpack.zip`` 里的二进制传到 h3svc，返回落地文件的相对路径集合。

    ``*.json``（pack / timeline / group / shared_params）由剧本台自己翻译，
    对面不需要，也不该占上传目录。同名文件重复出现在包里时后者覆盖前者 ——
    与 h3svc 的上传语义一致。
    """
    if not isinstance(archive, (bytes, bytearray)) or not archive:
        raise H3Error("素材包是空的", 400)
    return _upload_pack(base, bytes(archive), _pack_plan(archive), timeout)


def stage_pack_file(base: str, path: str | Path, *, timeout: float = 300.0) -> set[str]:
    """同上，但包已经在磁盘上 —— 后端先溢写，再按需解压，内存只留分块。"""
    source = Path(path)
    try:
        size = source.stat().st_size
    except OSError:
        raise H3Error("素材包是空的", 400) from None
    if size <= 0:
        raise H3Error("素材包是空的", 400)
    return _upload_pack(base, source, _pack_plan(source), timeout)


# --------------------------------------------------------------------------- #
# HTTP 接口
# --------------------------------------------------------------------------- #

def _decode(status: int, payload: bytes) -> tuple[Any, str]:
    text = payload.decode("utf-8", "replace") if payload else ""
    if not text:
        return {}, ""
    try:
        return json.loads(text), text
    except ValueError:
        return {}, text


def _reason(data: Any, text: str, status: int) -> str:
    if isinstance(data, dict):
        detail = data.get("error") or data.get("message")
        if isinstance(detail, str) and detail:
            return detail
        detail = data.get("detail")
        if isinstance(detail, str) and detail:
            return detail
    return text.strip() or f"HTTP {status}"


def _json_request(
    http: HttpCall,
    base: str,
    method: str,
    path: str,
    *,
    body: dict[str, Any] | None = None,
    timeout: float = 60.0,
    action: str = "请求",
) -> dict[str, Any]:
    if http is None:
        raise H3Error("没有可用的 h3svc 转发通道", 500)
    status, _ct, payload = http(base, method, path, body=body, timeout=timeout)
    data, text = _decode(status, payload)
    if not 200 <= status < 400:
        # 404 要保住原语义：轮询侧靠它判断「对面已经没有这个任务了」，
        # 一路折成 502 会被当成可重试的抖动，任务卡永远停在 queued。
        raise H3Error(
            f"h3svc {action}失败：{_reason(data, text, status)}",
            404 if status == 404 else 502,
        )
    return data if isinstance(data, dict) else {}


def _job_of(data: dict[str, Any]) -> dict[str, Any]:
    job = data.get("job")
    return job if isinstance(job, dict) else data


def submit_generation(http: HttpCall, base: str, body: dict[str, Any]) -> dict[str, Any]:
    data = _json_request(
        http, base, "POST", GENERATIONS, body=body, timeout=60.0, action="受理任务")
    job = _job_of(data)
    if not job.get("id"):
        raise H3Error("h3svc 没有返回任务 id（是不是没起服务或版本不匹配？）", 502)
    return job


def get_generation(http: HttpCall, base: str, job_id: str) -> dict[str, Any]:
    job_id = str(job_id or "").strip()
    if not job_id:
        raise H3Error("缺少 h3svc 任务 id", 400)
    data = _json_request(
        http, base, "GET", f"{GENERATIONS}/{quote(job_id)}", timeout=30.0, action="查询任务")
    job = _job_of(data)
    if not job.get("id"):
        raise H3Error(f"h3svc 查不到任务 {job_id}", 404)
    return job


def cancel_generation(http: HttpCall, base: str, job_id: str) -> dict[str, Any]:
    job_id = str(job_id or "").strip()
    if not job_id:
        raise H3Error("缺少 h3svc 任务 id", 400)
    data = _json_request(
        http, base, "POST", f"{GENERATIONS}/{quote(job_id)}/cancel",
        body={}, timeout=30.0, action="取消任务")
    return _job_of(data)


def health(http: HttpCall, base: str, *, timeout: float = 8.0) -> dict[str, Any]:
    return _json_request(http, base, "GET", "/v1/health", timeout=timeout, action="健康检查")


def models(http: HttpCall, base: str, *, timeout: float = 30.0) -> dict[str, Any]:
    """这台 h3svc 自己的清单：可用模型 / LoRA / Star7 加速 / 参数枚举。

    模型配置面板的候选全部来自这里，不再扫本机磁盘、也不再问 ComfyUI ——
    多台服务各自装的东西不一样，面板显示的必须是**这一台**真有的。
    """
    return _json_request(http, base, "GET", "/v1/models", timeout=timeout, action="读取模型清单")


def clear_cache(
    http: HttpCall,
    base: str,
    *,
    clear_all: bool = False,
    timeout: float = 120.0,
) -> dict[str, Any]:
    """清 h3svc 的缓存。

    ``clear_all=False`` 只清瞬态（宿主编码 latent / 临时文件），产物、段与
    已存 latent 都留着 —— 「提交前清缓存」要的就是这个口径。
    """
    return _json_request(
        http, base, "POST", "/v1/cache/clear",
        body={"clear_all": bool(clear_all)}, timeout=timeout, action="清缓存",
    )


def export_status(
    http: HttpCall,
    base: str,
    job_id: str,
    *,
    source: str | None = None,
    indices: Iterable[int] | None = None,
) -> dict[str, Any]:
    path = f"{GENERATIONS}/{quote(str(job_id))}/export/status"
    query = _status_query(source, indices)
    return _json_request(
        http, base, "GET", path + query, timeout=60.0, action="读取导出状态")


def second_sample_status(http: HttpCall, base: str, job_id: str) -> dict[str, Any]:
    path = f"{GENERATIONS}/{quote(str(job_id))}/second_sample_status"
    return _json_request(
        http, base, "GET", path, timeout=60.0, action="读取二采状态")


def run_export(
    http: HttpCall,
    base: str,
    job_id: str,
    *,
    mode: str = "piecewise",
    source: str | None = None,
    indices: Iterable[int] | None = None,
) -> dict[str, Any]:
    body: dict[str, Any] = {"mode": mode}
    if source:
        body["source"] = source
    picks = [int(x) for x in indices or []]
    if picks:
        body["indices"] = picks
    path = f"{GENERATIONS}/{quote(str(job_id))}/export"
    return _json_request(
        http, base, "POST", path, body=body, timeout=300.0, action="导出")


def _status_query(source: str | None, indices: Iterable[int] | None) -> str:
    parts: list[str] = []
    if source:
        parts.append(f"source={quote(str(source))}")
    picks = [str(int(x)) for x in indices or []]
    if picks:
        parts.append(f"indices={quote(','.join(picks))}")
    return ("?" + "&".join(parts)) if parts else ""


def file_path(job_id: str, name: str) -> str:
    return f"{GENERATIONS}/{quote(str(job_id))}/files/{quote(str(name))}"


def export_file_path(job_id: str, name: str) -> str:
    """导出产物在 h3svc 的 ``output/<job>/exports/``，只有这个路由取得到。"""
    return f"{GENERATIONS}/{quote(str(job_id))}/exports/{quote(str(name))}"


# --------------------------------------------------------------------------- #
# 任务 → 剧本台产物
# --------------------------------------------------------------------------- #

def output_kind(name: str) -> str:
    dot = name.rfind(".")
    ext = name[dot:].lower() if dot >= 0 else ""
    if ext in _VIDEO_SUFFIXES:
        return "video"
    if ext in _AUDIO_SUFFIXES:
        return "audio"
    return "image"


def job_outputs(job: dict[str, Any]) -> list[dict[str, Any]]:
    """h3svc 任务结果 → 剧本台的产物清单。

    地址走本后端自己的 ``/api/run/file``（同源、带 Range），前端不用知道
    对面地址；``h3_path`` 留着给后端转发时拼目标。
    """
    job_id = str(job.get("id") or "")
    result = job.get("result") if isinstance(job.get("result"), dict) else {}
    out: list[dict[str, Any]] = []
    for entry in result.get("files") or []:
        if not isinstance(entry, dict):
            continue
        name = str(entry.get("name") or "").strip()
        if not name or not job_id:
            continue
        subfolder = str(entry.get("subfolder") or job_id)
        segments = entry.get("segments")
        out.append({
            "kind": output_kind(name),
            "filename": name,
            "subfolder": subfolder,
            "type": "output",
            "bytes": entry.get("bytes"),
            "segments": [int(x) for x in segments] if isinstance(segments, list) else [],
            "url": f"/api/run/file?job={quote(job_id)}&name={quote(name)}",
            "h3_path": file_path(job_id, name),
        })
    return out
