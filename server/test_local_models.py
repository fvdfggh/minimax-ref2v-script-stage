"""本机模型扫描：候选值必须是相对**类别目录**的路径（ComfyUI Combo 口径）。

以前返回 `vae/xxx.safetensors`（相对 models/ 根），下拉里就会同时出现
`vae/xxx.safetensors` 和 `xxx.safetensors`，且前者选了根本加载不到文件。
"""

from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import app  # noqa: E402


class LocalModelsTest(unittest.TestCase):
    def test_不带类别目录名_子目录保留_同名文件只留一份(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            vae = root / "models" / "vae"
            (vae / "sub").mkdir(parents=True)
            (vae / "a.safetensors").write_bytes(b"")
            (vae / "sub" / "b.safetensors").write_bytes(b"")
            (vae / "note.txt").write_text("不是模型")

            # clip / text_encoders 归同一类别，同名文件不能列两次
            (root / "models" / "clip").mkdir(parents=True)
            (root / "models" / "clip" / "t5.safetensors").write_bytes(b"")
            (root / "models" / "text_encoders").mkdir(parents=True)
            (root / "models" / "text_encoders" / "t5.safetensors").write_bytes(b"")

            res = app.local_models(str(root))

            self.assertTrue(res["ok"])
            self.assertEqual(
                res["dirs"]["vae"],
                ["a.safetensors", "sub/b.safetensors"],
            )
            self.assertEqual(res["dirs"]["clip"], ["t5.safetensors"])
            self.assertEqual(res["counts"]["clip"], 1)
            self.assertEqual(res["counts"]["vae"], 2)


if __name__ == "__main__":
    unittest.main()
