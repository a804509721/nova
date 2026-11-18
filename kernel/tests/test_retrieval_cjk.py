"""中文检索必须真的能命中（两条独立缺陷，缺一条仍半边空转）。

现场事故（2026-11-18 评审）：
1. `experience_engine.extract_keywords` 用 r"\\b[a-zA-Z_]\\w{2,}\\b"，只提 ASCII 词，
   纯中文任务的 keywords 恒为空 → 相似经验检索从未生效。
2. `semantic_memory` 的 TfidfVectorizer 没设 token_pattern，默认要求 ≥2 字符，
   把 _tokenize_cjk 产出的中文单字全滤掉 → fit_transform 抛 ValueError 被吞，
   `_vectorizer=None` → 走子串兜底 → 中文查询恒空。
   这一条还影响 MemoryManager 的三层记忆（global/project/short_term）检索。
"""

import unittest

from nova_kernel.core.experience_engine import extract_keywords, compute_similarity


class ChineseKeywordTest(unittest.TestCase):
    def test_extract_keywords_from_pure_chinese(self):
        kws = extract_keywords("修复登录接口的中文报错")
        self.assertTrue(kws, "纯中文任务必须能提出关键词")
        # 至少应该出现中文 token（单字或词）
        self.assertTrue(any(ord(c) > 0x2E80 for kw in kws for c in kw),
                        "关键词里必须含中文")

    def test_extract_keywords_still_handles_english(self):
        kws = extract_keywords("fix login handler NullPointerException")
        self.assertIn("login", kws)
        # camelCase 会被拆开是设计意图（NullPointerException → null/pointer/exception）
        self.assertIn("pointer", kws)
        self.assertIn("exception", kws)

    def test_similarity_between_chinese_keywords(self):
        a = extract_keywords("修复登录接口报错")
        b = extract_keywords("登录接口报错修复")
        self.assertGreater(compute_similarity(a, b), 0.0, "中文关键词集合不该完全不相交")


class SemanticMemoryCjkTest(unittest.TestCase):
    def test_chinese_semantic_search_hits(self):
        """TF-IDF 索引必须能建立，且中文查询能命中。"""
        try:
            from nova_kernel.core.semantic_memory import SemanticMemoryIndex
        except Exception as e:  # pragma: no cover
            self.skipTest(f"semantic_memory 不可用: {e}")

        idx = SemanticMemoryIndex()
        idx.add("修复登录接口的空指针异常", source="test")
        idx.add("调整首页配色方案", source="test")

        hits = idx.search("登录空指针")
        self.assertTrue(hits, "中文查询必须能检索到中文记忆")
        self.assertIn("登录", hits[0]["text"] if isinstance(hits[0], dict) else str(hits[0]))


if __name__ == "__main__":
    unittest.main()
