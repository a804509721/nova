"""成本核算必须真的算出非零金额，并区分"实价"与"估算"。

现场事故（2026-11-18 评审）：
- `AgentRunLoop.cost_per_1k_input/output` 在构造函数里写死 0.0，全仓无赋值点，
  于是 `AGENT_END.estimated_cost` 永远是 0 —— 564 行的 cost_tracker 成了摆设。
- 更糟的是单位错配：provider 单价表是 USD/1M，却被当 USD/1k 用，放大 1000 倍。

现在的契约：
- 单价统一 USD / 1M tokens，唯一事实源 = cost_tracker.MODEL_PRICING。
- 价目表里的模型 → price_known=True，算实价。
- 表里没有的模型 → 走同族兜底估算，price_known=False、cost_estimated=True，
  账本明确标注"这是估算"，不伪装成实价。
"""

import unittest
from unittest.mock import MagicMock

from nova_kernel.core.agent_loop import AgentRunLoop


def _make_loop() -> AgentRunLoop:
    return AgentRunLoop(MagicMock(), MagicMock(), MagicMock(), MagicMock(), MagicMock())


class CostAccountingTest(unittest.TestCase):
    def test_known_model_exact_price(self):
        """gpt-4o-mini 1000 in + 1000 out = 0.00075 USD（USD/1M 口径）。"""
        loop = _make_loop()
        loop.set_model_pricing("gpt-4o-mini")
        loop.usage.update({"prompt_tokens": 1000, "completion_tokens": 1000})

        self.assertTrue(loop.price_known, "gpt-4o-mini 在价目表里，应判为实价")
        self.assertFalse(loop.cost_estimated)
        # 1000*0.15/1e6 + 1000*0.60/1e6 = 0.00075
        self.assertAlmostEqual(loop.estimate_cost(), 0.00075, places=9)

    def test_unknown_model_falls_back_and_flags_estimate(self):
        """零单价模型不能算成 0：走同族兜底，并明确标记为估算。"""
        loop = _make_loop()
        loop.set_model_pricing("deepseek-v4.1-flash")
        loop.usage.update({"prompt_tokens": 1000, "completion_tokens": 1000})

        self.assertFalse(loop.price_known, "价目表里 0/0 的模型应判为未知单价")
        self.assertTrue(loop.cost_estimated, "未知单价必须标记为估算")
        # fallback = deepseek-chat 0.27/1.10 → 1000*0.27/1e6 + 1000*1.10/1e6 = 0.00137
        self.assertAlmostEqual(loop.estimate_cost(), 0.00137, places=6)

    def test_cost_info_shape(self):
        """get_cost_info 是三件套，跨进程契约依赖这个形状。"""
        loop = _make_loop()
        loop.set_model_pricing("gpt-4o-mini")
        info = loop.get_cost_info()

        self.assertEqual(
            set(info.keys()),
            {"estimated_cost", "price_known", "cost_estimated",
             "cost_billed", "cost_currency"},
        )
        self.assertIsInstance(info["estimated_cost"], float)
        self.assertIsInstance(info["price_known"], bool)
        self.assertIsInstance(info["cost_estimated"], bool)
        # 没拿到网关实付金额时，金额口径仍是本地价目表的美元估算
        self.assertEqual(info["cost_currency"], "USD")
        self.assertEqual(info["cost_billed"], 0.0)

    def test_billed_cost_wins_over_estimate(self):
        """网关给了 cost_cny 就用实付：缓存折扣、峰谷价本地算不出来。"""
        loop = _make_loop()
        loop.set_model_pricing("gpt-4o-mini")
        loop.usage.update({"prompt_tokens": 2_000_000, "completion_tokens": 20_000,
                           "cost_cny": 0.9123})
        info = loop.get_cost_info()
        self.assertAlmostEqual(info["estimated_cost"], 0.9123, places=6)
        self.assertAlmostEqual(info["cost_billed"], 0.9123, places=6)
        self.assertEqual(info["cost_currency"], "CNY")
        # 实付金额已经在网关侧算好，不该再标成"估算"
        self.assertFalse(info["cost_estimated"])

    def test_cost_is_not_always_zero(self):
        """回归护栏：只要 token 不为零，金额就不该是 0（这正是原来的病）。"""
        loop = _make_loop()
        loop.set_model_pricing("gpt-4o-mini")
        loop.usage.update({"prompt_tokens": 150000, "completion_tokens": 50000})
        self.assertGreater(loop.estimate_cost(), 0.0)


if __name__ == "__main__":
    unittest.main()
