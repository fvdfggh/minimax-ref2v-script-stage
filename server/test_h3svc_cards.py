"""选卡翻译单测：``关闭`` 必须落成 ``pipeline_cards: []``。

h3svc 的口径是「省略 = 全部副本，空列表 = 只跑发起任务的那张卡」。
前端把「关闭」编码成空列表，以前后端把它折叠成"不传"，语义正好反过来：
勾了单卡结果四张卡一起跑，显存不够就 OOM。这里把两边三条入口都钉住。
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import h3svc  # noqa: E402


_ABSENT = object()


def _meta(cards: object) -> dict:
    config: dict = {"cards": cards} if cards is not _ABSENT else {}
    return {
        "timeline": {
            "frameRate": 24,
            "segments": [{"prompt": "a shot"}],
        },
        "config": config,
    }


class BuildSeriesCardsTest(unittest.TestCase):
    def test_off_becomes_explicit_empty_list(self) -> None:
        body, _ = h3svc.build_series(_meta("关闭"))
        self.assertEqual(body.get("pipeline_cards"), [])

    def test_list_is_passed_through(self) -> None:
        body, _ = h3svc.build_series(_meta("0,1,3"))
        self.assertEqual(body.get("pipeline_cards"), [0, 1, 3])

    def test_absent_key_means_every_replica(self) -> None:
        body, _ = h3svc.build_series(_meta(_ABSENT))
        self.assertNotIn("pipeline_cards", body)

    def test_blank_text_means_every_replica(self) -> None:
        body, _ = h3svc.build_series(_meta("   "))
        self.assertNotIn("pipeline_cards", body)


class BuildSeriesGuardsTest(unittest.TestCase):
    """服务端只支持一档的旋钮要在翻译阶段就说清楚；段数不再设上限。"""

    @staticmethod
    def _timeline(count: int) -> dict:
        return {
            "frameRate": 24,
            "segments": [{"prompt": f"shot {i}"} for i in range(count)],
        }

    def test_long_series_is_passed_through(self) -> None:
        body, _ = h3svc.build_series({"timeline": self._timeline(200), "config": {}})
        self.assertEqual(len(body["segments"]), 200)

    def test_sigmas_ignored_when_switch_is_off(self) -> None:
        meta = {
            "timeline": self._timeline(1),
            "config": {"sigmas": "0.85, 0.5", "useSigmas": False},
        }
        body, notes = h3svc.build_series(meta)
        self.assertNotIn("pass1", body)
        self.assertTrue(any("sigmas" in n for n in notes))

    def test_sigmas_applied_when_switch_is_on(self) -> None:
        meta = {
            "timeline": self._timeline(1),
            "config": {"sigmas": "0.85, 0.5", "useSigmas": True},
        }
        body, _ = h3svc.build_series(meta)
        self.assertEqual(body.get("pass1"), {"sigmas": "0.85, 0.5"})


class ApplyInputsCardsTest(unittest.TestCase):
    def test_off_overrides_existing_list(self) -> None:
        body = {"pipeline_cards": [0, 1, 2]}
        h3svc._apply_inputs(body, {"pipeline_cards": "关闭"})
        self.assertEqual(body.get("pipeline_cards"), [])

    def test_list_overrides_existing_off(self) -> None:
        body = {"pipeline_cards": []}
        h3svc._apply_inputs(body, {"pipeline_cards": "0,1,3"})
        self.assertEqual(body.get("pipeline_cards"), [0, 1, 3])

    def test_blank_drops_to_recipe_default(self) -> None:
        body = {"pipeline_cards": [0, 1]}
        h3svc._apply_inputs(body, {"pipeline_cards": ""})
        self.assertNotIn("pipeline_cards", body)

    def test_absent_input_keeps_recipe_value(self) -> None:
        body = {"pipeline_cards": [2]}
        h3svc._apply_inputs(body, {})
        self.assertEqual(body.get("pipeline_cards"), [2])


class ModelExtrasTest(unittest.TestCase):
    """两套模型配置：一采顶层、二采 ``second``，不再有主/副模型口。"""

    @staticmethod
    def _meta(extras: dict, stage: str = "pair") -> dict:
        return {
            "timeline": {"frameRate": 24, "segments": [{"prompt": "a shot"}]},
            "config": {"extras": extras, "secondStage": stage},
        }

    def test_two_configs_land_on_their_own_fields(self) -> None:
        body, notes = h3svc.build_series(self._meta({
            "model": "fl2va",
            "loras": [{"name": "a.safetensors", "strength": 0.6}],
            "attention_backend": "sol_sm75_all_int8",
            "second_model": "ref2va",
            "second_loras": [],
            "second_attention_backend": "sol_sm75_all_int8_local",
        }))
        self.assertEqual(body["model"], "fl2va")
        self.assertEqual(body["loras"], [{"name": "a.safetensors", "strength": 0.6}])
        self.assertEqual(body["attention_backend"], "sol_sm75_all_int8")
        # 二采显式 [] = 这一路不带 LoRA（不是"跟随一采"）
        self.assertEqual(body["second"], {
            "model": "ref2va",
            "loras": [],
            "attention_backend": "sol_sm75_all_int8_local",
        })
        self.assertEqual(notes, [])

    def test_first_loras_explicit_empty_is_kept(self) -> None:
        # 一采 [] = 显式不加 LoRA（不是"走服务默认"），必须原样发出去
        body, notes = h3svc.build_series(self._meta({"model": "ref2va", "loras": []}))
        self.assertEqual(body["loras"], [])
        self.assertEqual(notes, [])

    def test_first_loras_absent_means_service_default(self) -> None:
        # 字段缺省才是"走服务默认（按模型种类套生产 LoRA）"，别补成 []
        body, _ = h3svc.build_series(self._meta({"model": "ref2va"}))
        self.assertNotIn("loras", body)

    def test_te_backend_lands_on_top_level(self) -> None:
        body, notes = h3svc.build_series(self._meta({
            "model": "ref2va",
            "te_backend": "pk",
        }))
        # 整 job 级文本编码器写在顶层，不是 second 里
        self.assertEqual(body["te_backend"], "pk")
        self.assertNotIn("te_backend", (body.get("second") or {}))
        self.assertEqual(notes, [])

    def test_only_pass1_config_sends_no_second(self) -> None:
        body, _ = h3svc.build_series(self._meta({
            "model": "ref2va",
            "loras": [{"name": "a.safetensors", "strength": 0.6}],
        }))
        self.assertEqual(body["model"], "ref2va")
        self.assertNotIn("second", body)
        # 旧的 second_run_model 不再由翻译层发出
        self.assertNotIn("second_run_model", body)

    def test_unknown_extras_are_reported(self) -> None:
        _, notes = h3svc.build_series(self._meta({
            "model": "ref2va",
            "second_model": "fl2va",
            "mystery": 1,
        }))
        self.assertEqual(len(notes), 1)
        self.assertIn("mystery", notes[0])

    def test_second_config_is_dropped_when_second_pass_is_off(self) -> None:
        # 二采不跑时它的 LoRA 不该被服务当场校验（文件可能根本不在对面）
        body, _ = h3svc.build_series(self._meta({
            "model": "ref2va",
            "second_model": "fl2va",
            "second_loras": [{"name": "not-there.safetensors", "strength": 1}],
        }, stage="off"))
        self.assertEqual(body["model"], "ref2va")
        self.assertNotIn("second", body)

    def test_patch_to_off_drops_the_second_config(self) -> None:
        body, _ = h3svc.build_series(self._meta({"model": "ref2va", "second_model": "fl2va"}))
        self.assertIn("second", body)
        out, _ = h3svc.patch_series(body, {"secondOnly": False})
        self.assertNotIn("second", out)

    def test_patch_model_knobs_update_both_passes(self) -> None:
        body, _ = h3svc.build_series(self._meta({"model": "ref2va"}))
        out, _ = h3svc.patch_series(body, {
            "modelKnobs": {
                "model": "fl2va",
                "second_model": "ref2va",
                "second_attention_backend": "sol_sm75_all_int8",
            }
        })
        self.assertEqual(out["model"], "fl2va")
        self.assertEqual(out["second"]["model"], "ref2va")
        self.assertEqual(out["second"]["attention_backend"], "sol_sm75_all_int8")

    def test_patch_inputs_do_not_emit_second_run_model(self) -> None:
        body, _ = h3svc.build_series(self._meta({}))
        out, _ = h3svc.patch_series(body, {"inputs": {"second_run_model": "主模型 (model)"}})
        self.assertNotIn("second_run_model", out)


if __name__ == "__main__":
    unittest.main()
