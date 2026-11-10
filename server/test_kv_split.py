"""全局 kv 拆键存储的回归单测。

跑法：
    python server/test_kv_split.py

背景：kv.json 涨到 4MB 之后，读一个键要把整份解析一遍（实测 105–134ms/次），
一次页面加载读十几个键就吃掉一秒多。现在一个键一份文件，这里锁住的是：

* 读写的键确实落到自己的文件上，不再是"读一个键解析整份"；
* 老的 kv.json 第一次读就被拆开并改名，值一个不丢；
* 拆的时候不拿老文件盖掉已经存在的新值（新值优先）；
* 老文件坏了就改名留证，不要每次读键都去解析一个 4MB 的坏文件。
"""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from store import KV_DIR_NAME, KV_LEGACY_DONE, KV_LEGACY_NAME, Workspace  # noqa: E402


class KvSplitTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="ss-kv-")
        self.root = Path(self._tmp.name).resolve()
        self.ws = Workspace(str(self.root))

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _kv_files(self) -> list[Path]:
        d = self.root / KV_DIR_NAME
        return sorted(d.glob("*.json")) if d.is_dir() else []

    def test_每个键一份文件(self) -> None:
        self.ws.put_kv("currentProjectId", "epi_a")
        self.ws.put_kv("workflowTemplates", [{"id": "t1"}])

        self.assertEqual(len(self._kv_files()), 2)
        # 再写一个键不该把别的键一起重写（以前是整份 kv.json 重写）
        before = {p.name: p.stat().st_mtime_ns for p in self._kv_files()}
        self.ws.put_kv("clip.archivedJobIds", ["job1"])
        after = {p.name: p.stat().st_mtime_ns for p in self._kv_files()}
        for name, mtime in before.items():
            self.assertEqual(after[name], mtime, f"{name} 不该被无关的写操作碰到")

    def test_读写删走同一个键(self) -> None:
        self.assertFalse(self.ws.get_kv("nope")[0])
        self.ws.put_kv("nope", {"a": 1})
        self.assertEqual(self.ws.get_kv("nope"), (True, {"a": 1}))
        self.ws.delete_kv("nope")
        self.assertEqual(self.ws.get_kv("nope"), (False, None))
        # 删不存在的键不该报错
        self.ws.delete_kv("nope")

    def test_键名带冒号中文也不撞车(self) -> None:
        keys = ["imagegen:config", "materials:view:epi_dayjonx2rprd", "当前项目/路径"]
        for i, k in enumerate(keys):
            self.ws.put_kv(k, i)
        for i, k in enumerate(keys):
            self.assertEqual(self.ws.get_kv(k), (True, i))
        self.assertEqual(len(self._kv_files()), len(keys))

    def test_老kv自动拆开且值不丢(self) -> None:
        legacy = {
            "currentProjectId": "epi_a",
            "runConfigs": [{"id": "r1"}],
            "comfyObjectInfo": {"nodes": list(range(50))},
        }
        (self.root / KV_LEGACY_NAME).write_text(
            json.dumps(legacy, ensure_ascii=False, indent=2), encoding="utf-8"
        )

        self.assertEqual(self.ws.get_kv("currentProjectId"), (True, "epi_a"))
        # 第一次读就已经拆完了：老文件改名，三个键各有一份
        self.assertFalse((self.root / KV_LEGACY_NAME).exists())
        self.assertTrue((self.root / KV_LEGACY_DONE).exists())
        self.assertEqual(len(self._kv_files()), 3)
        self.assertEqual(self.ws.get_kv("runConfigs"), (True, [{"id": "r1"}]))
        self.assertEqual(self.ws.get_kv("comfyObjectInfo")[1]["nodes"][0], 0)

    def test_老文件是权威快照_升级那一刻的改动不丢(self) -> None:
        # 先拆过一次（kv/ 里有旧值），之后老版本后端（或从备份还原）整份重写了
        # kv.json —— 那一刻的改动才是最新的，必须按老文件覆盖
        self.ws.put_kv("currentProjectId", "epi_old")
        (self.root / KV_LEGACY_NAME).write_text(
            json.dumps({"currentProjectId": "epi_new", "other": 1}), encoding="utf-8"
        )

        self.assertEqual(self.ws.get_kv("currentProjectId"), (True, "epi_new"))
        # 老文件里独有的键照样搬过来
        self.assertEqual(self.ws.get_kv("other"), (True, 1))

    def test_老文件坏了就改名留证(self) -> None:
        (self.root / KV_LEGACY_NAME).write_text("{ 这不是 json", encoding="utf-8")

        self.assertEqual(self.ws.get_kv("any"), (False, None))
        self.assertFalse((self.root / KV_LEGACY_NAME).exists())
        self.assertTrue((self.root / f"{KV_LEGACY_NAME}.corrupt").exists())
        # 坏文件不再参与：之后写读都正常
        self.ws.put_kv("any", 2)
        self.assertEqual(self.ws.get_kv("any"), (True, 2))

    def test_迁移只做一次(self) -> None:
        (self.root / KV_LEGACY_NAME).write_text(json.dumps({"a": 1}), encoding="utf-8")
        self.ws.get_kv("a")
        # 老文件已经改名带走：之后正常读写都不会再拆一遍
        self.assertTrue((self.root / KV_LEGACY_DONE).exists())
        self.ws.put_kv("a", 5)
        self.assertEqual(self.ws.get_kv("a"), (True, 5))


if __name__ == "__main__":
    unittest.main(verbosity=2)
