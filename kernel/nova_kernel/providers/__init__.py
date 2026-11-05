"""Provider 实现

只保留 OpenAI 兼容协议一种实现：DeepSeek / Qwen / Kimi / vLLM / OpenAI 全部
走同一套接口，靠 base_url + model 区分。原版的 anthropic / gemini / bedrock /
azure / openrouter / ollama 分支从 ACP 入口根本走不到，属于死代码。
"""

from nova_kernel.providers.openai_provider import OpenAIProvider

__all__ = ["OpenAIProvider"]
