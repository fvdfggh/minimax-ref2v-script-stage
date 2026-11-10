"""qwen21 常驻 worker：长任务与「空闲 90s 卸模型」不能互相踩。

这个 bug 的表现藏在显存日志里：

    [qwen21] 装 UNet+LoRA 1.2s，可用 9806 MiB
    [qwen21] 模型已卸载（空闲 90s），可用 3187 MiB     ← 采样还没结束
    ... OOM ...
    RuntimeError: Input type (torch.cuda.HalfTensor) and weight type
    (torch.HalfTensor) should be the same                 ← VAE 权重在 CPU

老实现只在 run() 收工时刷新 `_last_use`，而带参考图的请求 TE 编码就能跑
50s、采样再 50s，超过 90s 阈值；看守线程于是把正在用的模型搬下卡。

这些用例不碰显卡：用 `object.__new__` 造一个不 import ComfyUI 的 Engine，
把模型装卸换成记录调用的桩，只验并发语义与 decode 的落卡动作。
"""

from __future__ import annotations

import sys
import threading
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from qwen21_inproc import Engine  # noqa: E402


class _MM:
    """只提供 Engine 会摸到的那几个 model_management 函数。"""

    def __init__(self) -> None:
        self.loads: list[dict] = []

    def get_torch_device(self):
        return "cuda:0"

    def get_free_memory(self, device):
        return 16 * 1024 ** 3

    def load_models_gpu(self, models, **kwargs):
        self.loads.append({"models": models, "kwargs": kwargs})


def _engine() -> Engine:
    eng = object.__new__(Engine)  # 绕开 __init__（它会 import torch / ComfyUI）
    eng._lock = threading.RLock()
    eng._busy = False
    eng._last_use = time.time() - 1000
    eng._clip = object()
    eng._unet = None
    eng._vae = None
    eng._clip_key = eng._unet_key = eng._vae_key = ""
    eng.mm = _MM()
    eng.dropped: list[tuple] = []

    def drop(*names):
        eng.dropped.append(names)
        for n in names:
            setattr(eng, f"_{n}", None)
            setattr(eng, f"_{n}_key", "")

    eng._drop = drop
    return eng


class IdleUnloadTest(unittest.TestCase):
    def test_long_run_is_not_interrupted_by_idle_watch(self):
        started = threading.Event()
        release = threading.Event()
        eng = _engine()

        def fake_run(req):
            # 模拟长请求：故意把时间戳推旧，就像 TE 编码跑了 100s
            eng._last_use = time.time() - 1000
            started.set()
            release.wait(5)
            return {"ok": True}

        eng._run = fake_run
        result = {}

        def do_run():
            result.update(eng.run({"prompt": "雨夜巷口"}))

        t = threading.Thread(target=do_run)
        t.start()
        self.assertTrue(started.wait(2))
        self.assertTrue(eng._busy)

        # 看守在任务中途醒来：既不排队、也不许卸
        eng.try_idle_unload(0.001)
        self.assertEqual(eng.dropped, [])
        self.assertIsNotNone(eng._clip)

        release.set()
        t.join(5)
        self.assertFalse(t.is_alive())
        self.assertEqual(result, {"ok": True})
        self.assertFalse(eng._busy)

        # 收工后再把时间戳推旧，看守才真的卸
        eng._last_use = time.time() - 1000
        eng.try_idle_unload(0.001)
        self.assertEqual(len(eng.dropped), 1)
        self.assertIsNone(eng._clip)

    def test_unload_respects_busy_flag(self):
        eng = _engine()
        eng._busy = True
        eng.unload_all("空闲 90s")
        self.assertEqual(eng.dropped, [])
        eng._busy = False
        eng.unload_all("空闲 90s")
        self.assertEqual(len(eng.dropped), 1)

    def test_busy_and_timestamp_reset_after_failure(self):
        eng = _engine()

        def boom(req):
            eng._last_use = time.time() - 1000
            raise RuntimeError("模拟 VAE 解码失败")

        eng._run = boom
        with self.assertRaisesRegex(RuntimeError, "模拟 VAE 解码失败"):
            eng.run({"prompt": "x"})
        self.assertFalse(eng._busy)
        self.assertLess(time.time() - eng._last_use, 2)
        # 失败也刷新了时间戳，紧接着的空闲判定不该卸
        eng.try_idle_unload(90)
        self.assertEqual(eng.dropped, [])

    def test_idle_disabled_and_nothing_loaded(self):
        eng = _engine()
        eng.try_idle_unload(0)
        self.assertEqual(eng.dropped, [])
        eng._clip = None
        eng.try_idle_unload(0.001)
        self.assertEqual(eng.dropped, [])


class DecodeLoadsVaeTest(unittest.TestCase):
    def test_tiled_decode_puts_vae_back_on_gpu(self):
        """tiled 解码不走 VAE.decode() 的 load_models_gpu，必须自己补上。"""
        eng = _engine()
        patcher = object()
        vae = type("VAE", (), {"patcher": patcher, "device": "cuda:0",
                               "vae_dtype": "fp16", "first_stage_model": None})()
        eng._ensure_vae = lambda name: vae
        eng._vae_name = "qwen_image_2.1_vae_bf16.safetensors"
        eng.tile_size, eng.tile_overlap = 1536, 64

        class _Stop(Exception):
            pass

        class _Tiled:
            def decode(self, **kwargs):
                raise _Stop()

        eng.N = type("N", (), {"VAEDecodeTiled": _Tiled})()

        with self.assertRaises(_Stop):
            eng.decode({"samples": object()})

        self.assertEqual(len(eng.mm.loads), 1)
        self.assertEqual(eng.mm.loads[0]["models"], [patcher])
        self.assertTrue(eng.mm.loads[0]["kwargs"]["force_full_load"])

    def test_falls_back_to_manual_move_without_patcher(self):
        eng = _engine()
        moved: list[dict] = []

        class _Model:
            def to(self, **kwargs):
                moved.append(kwargs)

        vae = type("VAE", (), {"patcher": None, "device": "cuda:0",
                               "vae_dtype": "fp16", "first_stage_model": _Model()})()
        eng._ensure_vae = lambda name: vae
        eng._vae_name = "x"
        eng.tile_size, eng.tile_overlap = 1536, 64

        class _Stop(Exception):
            pass

        class _Tiled:
            def decode(self, **kwargs):
                raise _Stop()

        eng.N = type("N", (), {"VAEDecodeTiled": _Tiled})()
        with self.assertRaises(_Stop):
            eng.decode({"samples": object()})
        self.assertEqual(moved, [{"device": "cuda:0", "dtype": "fp16"}])
        self.assertEqual(eng.mm.loads, [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
