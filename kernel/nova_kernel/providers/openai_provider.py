"""
OpenAI-compatible provider — works with OpenAI, DeepSeek, Qwen, mimo, vLLM,
Together, Groq, Fireworks, Cerebras, SambaNova, and any OpenAI-compatible API.

Features:
  - Connection pool reuse (httpx.AsyncClient instance variable)
  - Full error handling with exponential backoff retry
  - reasoning_content (chain-of-thought) support
  - Complete function calling format
  - Vision (image input) support
  - Dynamic model list fetching (GET /v1/models)
  - Custom base_url for all OpenAI-compatible APIs
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import time
from typing import Any, AsyncIterator

import httpx

from nova_kernel.core.interfaces import (
    Provider, Message, Role, StreamChunk, ModelInfo, ToolCall, AgentConfig,
)

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Well-known model metadata  (id-prefix → context_length, vision, reasoning)
# ---------------------------------------------------------------------------
_KNOWN_MODELS: dict[str, dict[str, Any]] = {
    "gpt-4o":            {"ctx": 128_000, "vision": True,  "reasoning": False, "cost_in": 2.50,  "cost_out": 10.00},
    "gpt-4o-mini":       {"ctx": 128_000, "vision": True,  "reasoning": False, "cost_in": 0.15,  "cost_out": 0.60},
    "gpt-4-turbo":       {"ctx": 128_000, "vision": True,  "reasoning": False, "cost_in": 10.00, "cost_out": 30.00},
    "gpt-4":             {"ctx": 8_192,   "vision": False, "reasoning": False, "cost_in": 30.00, "cost_out": 60.00},
    "gpt-3.5-turbo":     {"ctx": 16_385,  "vision": False, "reasoning": False, "cost_in": 0.50,  "cost_out": 1.50},
    "o1":                {"ctx": 200_000, "vision": True,  "reasoning": True,  "cost_in": 15.00, "cost_out": 60.00},
    "o1-mini":           {"ctx": 128_000, "vision": False, "reasoning": True,  "cost_in": 3.00,  "cost_out": 12.00},
    "o1-preview":        {"ctx": 128_000, "vision": False, "reasoning": True,  "cost_in": 15.00, "cost_out": 60.00},
    "o3":                {"ctx": 200_000, "vision": True,  "reasoning": True,  "cost_in": 10.00, "cost_out": 40.00},
    "o3-mini":           {"ctx": 200_000, "vision": False, "reasoning": True,  "cost_in": 1.10,  "cost_out": 4.40},
    "o4-mini":           {"ctx": 200_000, "vision": True,  "reasoning": True,  "cost_in": 1.10,  "cost_out": 4.40},
    # 线上内核实际用的模型：实测支持图片理解（image_url 多模态），1M 上下文、带推理。
    "deepseek-v4.1-flash": {"ctx": 1_000_000, "vision": True, "reasoning": True, "cost_in": 0.0, "cost_out": 0.0},
    "deepseek-chat":     {"ctx": 64_000,  "vision": False, "reasoning": False, "cost_in": 0.14,  "cost_out": 0.28},
    "deepseek-coder":    {"ctx": 128_000, "vision": False, "reasoning": False, "cost_in": 0.14,  "cost_out": 0.28},
    "deepseek-reasoner": {"ctx": 64_000,  "vision": False, "reasoning": True,  "cost_in": 0.55,  "cost_out": 2.19},
    "qwen-max":          {"ctx": 32_000,  "vision": False, "reasoning": False, "cost_in": 1.60,  "cost_out": 6.40},
    "qwen-plus":         {"ctx": 131_072, "vision": False, "reasoning": False, "cost_in": 0.40,  "cost_out": 1.20},
    "qwen-turbo":        {"ctx": 131_072, "vision": False, "reasoning": False, "cost_in": 0.05,  "cost_out": 0.20},
    "qwen-vl-max":       {"ctx": 32_000,  "vision": True,  "reasoning": False, "cost_in": 1.60,  "cost_out": 6.40},
    "glm-4":             {"ctx": 128_000, "vision": False, "reasoning": False, "cost_in": 0.72,  "cost_out": 0.72},
    "glm-4v":            {"ctx": 2_000,   "vision": True,  "reasoning": False, "cost_in": 0.72,  "cost_out": 0.72},
}

# Default retry configuration
_MAX_RETRIES = 4
_BASE_DELAY = 1.0  # seconds


def _match_known_model(model_id: str) -> dict[str, Any] | None:
    """Find the best matching known-model entry for a given model id."""
    mid = model_id.lower()
    # Exact match first
    if mid in _KNOWN_MODELS:
        return _KNOWN_MODELS[mid]
    # Prefix match (longest prefix wins)
    best_key = ""
    for key in _KNOWN_MODELS:
        if mid.startswith(key) and len(key) > len(best_key):
            best_key = key
    if best_key:
        return _KNOWN_MODELS[best_key]
    return None


def _billed_usage(data: dict[str, Any]) -> dict[str, Any]:
    """把网关回的实付金额并进 usage，供上游直接累加。

    中转站/网关（tokenrhythm 这类）会在响应顶层给 cost_cny，且已经算好
    缓存折扣和峰谷价——比本地价目表估得准。缺了就原样透传，不编造。
    """
    usage = data.get("usage") or {}
    cost = data.get("cost_cny")
    if cost is None:
        cost = data.get("cost")
    if cost is not None and "cost_cny" not in usage:
        try:
            usage = dict(usage)
            usage["cost_cny"] = float(cost)
        except (TypeError, ValueError):
            pass
    return usage


class OpenAIProvider(Provider):
    """
    Provider for any OpenAI-compatible chat completions API.

    Works with: OpenAI, DeepSeek, Qwen, mimo, vLLM, Together, Groq,
    Fireworks, Cerebras, SambaNova, LiteLLM, etc.
    """

    def __init__(
        self,
        api_key: str | None = None,
        base_url: str = "https://api.openai.com/v1",
        name: str = "openai",
        timeout: float = 180.0,
        max_retries: int = _MAX_RETRIES,
    ):
        self._name = name
        self.api_key = api_key or os.environ.get("OPENAI_API_KEY", "")
        if self.api_key and not self.api_key.isascii():
            raise ValueError(
                "API key 含非 ASCII 字符（形如 '••••dd46'，说明拿到的是打码后的"
                "展示值而非真实密钥）。请改用未脱敏的配置来源，"
                "例如 models-service.findModel() 而不是 listConfig()。"
            )
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self.max_retries = max_retries

        # Persistent connection pool — reused across all requests
        self._client: httpx.AsyncClient | None = None
        self._model_cache: list[ModelInfo] | None = None
        self._model_cache_ts: float = 0.0

    def _temperature_for(self, model: str, config: AgentConfig | None) -> float:
        """Resolve request temperature.

        火山方舟 coding 系模型（ark-code-*）与部分思考模型只接受
        temperature=1，传其他值会被 400 InvalidParameter 直接拒绝。
        """
        m = (model or "").lower()
        if m.startswith("ark-code") or "/api/coding" in (self.base_url or ""):
            return 1.0
        return config.temperature if config else 0.0

    # ------------------------------------------------------------------
    # Lifecycle — ensure the httpx client is alive
    # ------------------------------------------------------------------

    async def _get_client(self) -> httpx.AsyncClient:
        """Return (and lazily create) the shared httpx.AsyncClient."""
        if self._client is None or self._client.is_closed:
            self._client = httpx.AsyncClient(
                timeout=httpx.Timeout(self.timeout, connect=10.0),
                limits=httpx.Limits(
                    max_connections=32,
                    max_keepalive_connections=16,
                    keepalive_expiry=120,
                ),
                headers={
                    "Authorization": f"Bearer {self.api_key}",
                    "Content-Type": "application/json",
                },
            )
        return self._client

    async def close(self) -> None:
        """Gracefully close the HTTP client."""
        if self._client and not self._client.is_closed:
            await self._client.aclose()
            self._client = None

    # ------------------------------------------------------------------
    # Provider interface
    # ------------------------------------------------------------------

    def name(self) -> str:
        return self._name

    def models(self) -> list[ModelInfo]:
        """Return cached models (or placeholder until discover_models is called)."""
        if self._model_cache:
            return self._model_cache
        return [
            ModelInfo(
                id="default",
                name="Default (from config)",
                provider=self._name,
                context_length=128_000,
                cost_per_1k_input=0,
                cost_per_1k_output=0,
            ),
        ]

    async def discover_models(self) -> list[ModelInfo]:
        """
        Fetch model list from GET /v1/models and enrich with known metadata.
        Caches for 5 minutes.
        """
        now = time.monotonic()
        if self._model_cache and (now - self._model_cache_ts) < 300:
            return self._model_cache

        try:
            client = await self._get_client()
            resp = await self._request_with_retry(
                client.get, f"{self.base_url}/models"
            )
            resp.raise_for_status()
            data = resp.json()

            models_list: list[dict] = data.get("data", [])
            result: list[ModelInfo] = []
            for item in models_list:
                mid = item.get("id", "")
                if not mid:
                    continue
                known = _match_known_model(mid)
                result.append(ModelInfo(
                    id=mid,
                    name=mid,
                    provider=self._name,
                    context_length=known["ctx"] if known else 128_000,
                    supports_tools=True,
                    supports_streaming=True,
                    supports_reasoning=known["reasoning"] if known else False,
                    supports_vision=known["vision"] if known else False,
                    cost_per_1k_input=known["cost_in"] if known else 0.0,
                    cost_per_1k_output=known["cost_out"] if known else 0.0,
                ))

            if result:
                self._model_cache = result
                self._model_cache_ts = now
                logger.info("Discovered %d models from %s", len(result), self.base_url)
            return result

        except Exception as exc:
            logger.warning("Failed to discover models from %s: %s", self.base_url, exc)
            return self._model_cache or []

    # ------------------------------------------------------------------
    # Message formatting
    # ------------------------------------------------------------------

    def _format_content(self, msg: Message) -> str | list[dict]:
        """
        Build the ``content`` field for an API message.

        Supports three cases:
          1. Plain text → str
          2. Message already has multimodal content → pass through
          3. Text + images (msg.images) → multimodal list
        """
        # Already multimodal (list of content blocks)
        if isinstance(msg.content, list):
            return msg.content

        text = msg.content or ""

        # Attach images if present
        if msg.images:
            parts: list[dict] = [{"type": "text", "text": text}]
            for img in msg.images:
                # 三种形态都要认，且绝不能重复加前缀：
                #   1. http(s)://  → 原样给
                #   2. data:image/…;base64,…  → 原样给（view_image / screenshot 注入的就是这种）
                #   3. 裸 base64   → 补上 png 前缀
                # 之前只判 http(s)，于是 data URL 又被套了一层
                # "data:image/png;base64,data:image/png;base64,…"，LiteLLM 报
                # 400 Invalid base64 image_url，整个回合直接死。
                if not isinstance(img, str) or not img:
                    continue
                if img.startswith(("http://", "https://", "data:")):
                    url = img
                else:
                    url = f"data:image/png;base64,{img}"
                parts.append({"type": "image_url", "image_url": {"url": url}})
            return parts

        return text

    def _format_messages(self, messages: list[Message]) -> list[dict]:
        result: list[dict] = []
        for m in messages:
            msg: dict[str, Any] = {
                "role": m.role.value,
                "content": self._format_content(m),
            }
            # Assistant tool calls
            if m.tool_calls:
                msg["tool_calls"] = [
                    {
                        "id": tc.id,
                        "type": "function",
                        "function": {
                            "name": tc.name,
                            "arguments": json.dumps(tc.arguments, ensure_ascii=False),
                        },
                    }
                    for tc in m.tool_calls
                ]
                # If assistant only has tool_calls and empty content, set to None
                if not msg["content"]:
                    msg["content"] = None
            # Reasoning content — must be passed back for reasoning models (DeepSeek, o1, etc.)
            if m.reasoning and m.role == Role.ASSISTANT:
                msg["reasoning_content"] = m.reasoning
            # Tool result messages
            if m.tool_call_id:
                msg["tool_call_id"] = m.tool_call_id
            if m.name:
                msg["name"] = m.name
            result.append(msg)
        return result

    # ------------------------------------------------------------------
    # Request helpers with retry
    # ------------------------------------------------------------------

    async def _request_with_retry(self, method, url: str, **kwargs) -> httpx.Response:
        """Execute an HTTP request with exponential backoff retry."""
        last_exc: Exception | None = None
        for attempt in range(self.max_retries):
            try:
                resp = await method(url, **kwargs)
                # Retry on rate-limit / server errors
                if resp.status_code == 429 or resp.status_code >= 500:
                    if attempt < self.max_retries - 1:
                        delay = _BASE_DELAY * (2 ** attempt)
                        # Respect Retry-After header
                        retry_after = resp.headers.get("retry-after")
                        if retry_after:
                            try:
                                delay = max(delay, float(retry_after))
                            except ValueError:
                                pass
                        logger.warning(
                            "HTTP %d on %s, retrying in %.1fs (attempt %d/%d)",
                            resp.status_code, url, delay, attempt + 1, self.max_retries,
                        )
                        await asyncio.sleep(delay)
                        continue
                return resp
            except (httpx.ConnectError, httpx.ReadTimeout, httpx.WriteTimeout,
                    httpx.RemoteProtocolError, UnicodeError) as exc:
                last_exc = exc
                if attempt < self.max_retries - 1:
                    delay = _BASE_DELAY * (2 ** attempt)
                    logger.warning(
                        "%s on %s, retrying in %.1fs (attempt %d/%d)",
                        type(exc).__name__, url, delay, attempt + 1, self.max_retries,
                    )
                    await asyncio.sleep(delay)
                    continue
                raise

        # All retries exhausted
        if last_exc:
            raise last_exc
        # Return last response (e.g. 429 after all retries)
        return resp  # type: ignore[possibly-unbound]

    # ------------------------------------------------------------------
    # Non-streaming chat
    # ------------------------------------------------------------------

    async def chat(
        self,
        messages: list[Message],
        tools: list[dict] | None = None,
        config: AgentConfig | None = None,
    ) -> Message:
        model = (config.model if config and config.model != "auto" else None) or "gpt-4o-mini"
        body: dict[str, Any] = {
            "model": model,
            "messages": self._format_messages(messages),
            "max_tokens": (config.max_tokens if config else 16384) or 16384,
            "temperature": self._temperature_for(model, config),
        }
        if tools:
            body["tools"] = tools
            body["tool_choice"] = "auto"

        client = await self._get_client()
        resp = await self._request_with_retry(
            client.post,
            f"{self.base_url}/chat/completions",
            json=body,
        )

        if resp.status_code >= 400:
            error_text = resp.text
            raise RuntimeError(
                f"OpenAI API error {resp.status_code}: {error_text}"
            )

        try:
            data = resp.json()
        except Exception:
            raise RuntimeError(f"OpenAI API returned non-JSON ({resp.status_code}): {resp.text[:300]}")

        choices = data.get("choices")
        if not choices:
            raise RuntimeError(f"OpenAI API returned empty choices: {json.dumps(data, ensure_ascii=False)[:300]}")
        choice = choices[0]
        msg_data = choice.get("message", {})

        # --- Tool calls ---
        tool_calls: list[ToolCall] = []
        for tc in msg_data.get("tool_calls") or []:
            try:
                fn = tc.get("function", {})
                args = json.loads(fn.get("arguments", "{}"))
                tool_calls.append(ToolCall(
                    id=tc.get("id", ""),
                    name=fn.get("name", ""),
                    arguments=args,
                ))
            except (json.JSONDecodeError, KeyError, TypeError) as exc:
                logger.warning("Skipping malformed tool call: %s", exc)
                args = {}

        # --- Reasoning / thinking content ---
        reasoning_text: str | None = None
        # Some providers put reasoning in message.reasoning_content
        if "reasoning_content" in msg_data and msg_data["reasoning_content"]:
            reasoning_text = msg_data["reasoning_content"]
        # o1/o3 style: reasoning in a separate field
        if not reasoning_text and "reasoning" in msg_data:
            reasoning_text = msg_data["reasoning"]

        content = msg_data.get("content") or ""

        # --- Usage ---
        usage = _billed_usage(data)

        result = Message(
            role=Role.ASSISTANT,
            content=content,
            tool_calls=tool_calls,
            reasoning=reasoning_text,
            metadata={"usage": usage} if usage else {},
        )
        return result

    # ------------------------------------------------------------------
    # Streaming chat
    # ------------------------------------------------------------------

    async def stream(
        self,
        messages: list[Message],
        tools: list[dict] | None = None,
        config: AgentConfig | None = None,
    ) -> AsyncIterator[StreamChunk]:
        model = (config.model if config and config.model != "auto" else None) or "gpt-4o-mini"
        body: dict[str, Any] = {
            "model": model,
            "messages": self._format_messages(messages),
            "max_tokens": (config.max_tokens if config else 16384) or 16384,
            "temperature": self._temperature_for(model, config),
            "stream": True,
        }
        if tools:
            body["tools"] = tools
            body["tool_choice"] = "auto"

        # —— 现场取证（临时）：NOVA_DUMP_BODY=1 时把本轮请求体落盘。
        # 排查 461 这类网关拦截时，日志里只有截断后的半截 HTML，看不出是被什么规则拦的；
        # 请求体里才有线索（哪段内容命中了 WAF）。用完记得关掉，body 会含会话内容。
        if os.environ.get("NOVA_DUMP_BODY"):
            try:
                _p = f"/tmp/nova-body-{int(time.time() * 1000)}.json"
                with open(_p, "w", encoding="utf-8") as _f:
                    json.dump(body, _f, ensure_ascii=False)
            except Exception:
                pass

        client = await self._get_client()

        last_exc: Exception | None = None
        content_yielded = False
        last_finish: str | None = None  # 跨 chunk 记住 finish_reason（可能在 [DONE] 前的 chunk 出现）
        for attempt in range(self.max_retries):
            try:
                last_finish = None
                async with client.stream(
                    "POST",
                    f"{self.base_url}/chat/completions",
                    json=body,
                ) as resp:
                    if resp.status_code >= 400:
                        error_bytes = await resp.aread()
                        error_text = error_bytes.decode("utf-8", errors="replace")
                        # 非 JSON 的错误正文基本都是网关/WAF 拦截页：完整落盘，别只留 200 字
                        if not error_text.lstrip().startswith("{"):
                            try:
                                with open(f"/tmp/nova-gw-{resp.status_code}.html", "w", encoding="utf-8") as _f:
                                    _f.write(error_text)
                                    _f.write("\n\n--- headers ---\n")
                                    _f.write(str(dict(resp.headers)))
                            except Exception:
                                pass
                        # Non-retriable client errors — 直接抛出，别假装是一段回答
                        if resp.status_code != 429 and resp.status_code < 500:
                            raise RuntimeError(
                                f"OpenAI API error {resp.status_code}: {error_text[:200]}"
                            )
                        if (resp.status_code == 429 or resp.status_code >= 500) and attempt < self.max_retries - 1:
                            delay = _BASE_DELAY * (2 ** attempt)
                            retry_after = resp.headers.get("retry-after")
                            if retry_after:
                                try:
                                    delay = max(delay, float(retry_after))
                                except ValueError:
                                    pass
                            logger.warning(
                                "Stream HTTP %d, retrying in %.1fs", resp.status_code, delay
                            )
                            await asyncio.sleep(delay)
                            continue
                        raise RuntimeError(
                            f"OpenAI API error {resp.status_code}: {error_text}"
                        )

                    # Successfully connected — process stream
                    tool_calls_buf: dict[int, dict[str, str]] = {}
                    async for line in resp.aiter_lines():
                        line = line.strip()
                        if not line:
                            continue
                        if line == "data: [DONE]":
                            # 正常收尾也要带 finish_reason：length 表示正文被 max_tokens 截断，
                            # 上层据此提示用户，不能当"完整回答"静默落库。
                            yield StreamChunk(done=True, finish_reason=last_finish or "stop")
                            return
                        if not line.startswith("data: "):
                            continue

                        try:
                            data = json.loads(line[6:])
                        except json.JSONDecodeError:
                            continue

                        choices = data.get("choices", [])
                        if not choices:
                            # No choices (e.g., usage-only chunk before [DONE])
                            if data.get("usage") or data.get("cost_cny") is not None:
                                chunk = StreamChunk()
                                chunk.usage = _billed_usage(data)
                                yield chunk
                            continue
                        choice = choices[0]
                        delta = choice.get("delta", {})
                        chunk = StreamChunk()

                        # --- Content ---
                        if delta.get("content"):
                            chunk.delta = delta["content"]

                        # --- Reasoning content (DeepSeek, o1, etc.) ---
                        if delta.get("reasoning_content"):
                            chunk.reasoning_delta = delta["reasoning_content"]
                        # o1/o3 style reasoning delta
                        if not chunk.reasoning_delta and delta.get("reasoning"):
                            chunk.reasoning_delta = delta["reasoning"]

                        # --- Tool calls (incremental) ---
                        if delta.get("tool_calls") is not None:
                            for tc in delta["tool_calls"]:
                                idx = tc.get("index", 0)
                                if idx not in tool_calls_buf:
                                    tool_calls_buf[idx] = {
                                        "id": "",
                                        "name": "",
                                        "arguments": "",
                                    }
                                buf = tool_calls_buf[idx]
                                if tc.get("id"):
                                    buf["id"] = tc["id"]
                                fn = tc.get("function", {})
                                if fn.get("name"):
                                    buf["name"] = fn["name"]
                                if fn.get("arguments"):
                                    buf["arguments"] += fn["arguments"]

                        # --- Finish reason ---
                        finish = choice.get("finish_reason")
                        if finish:
                            last_finish = finish
                        if finish == "tool_calls":
                            for buf in tool_calls_buf.values():
                                if buf["id"] and buf["name"]:
                                    try:
                                        args = json.loads(buf["arguments"]) if buf["arguments"] else {}
                                    except json.JSONDecodeError:
                                        args = {}
                                    chunk.tool_calls.append(
                                        ToolCall(id=buf["id"], name=buf["name"], arguments=args)
                                    )
                            tool_calls_buf = {}

                        # --- Usage (usually in the last chunk) ---
                        if data.get("usage") or data.get("cost_cny") is not None:
                            chunk.usage = _billed_usage(data)

                        if chunk.delta or chunk.reasoning_delta or chunk.tool_calls or chunk.usage:
                            content_yielded = True
                            yield chunk

                    # 上游流没发 [DONE] 就断了——这是"被掐断"，不是"正常说完"。
                    # 以前一律当成功，半截正文被当成完整回答落库、run 报 ok=true，
                    # 用户看到断在半个 CSS 选择器上的源码还不自知。标记 incomplete
                    # 交给上层收尾提示（不重发，避免重复计费）。
                    logger.warning(
                        "[llm] 流未收到 [DONE] 即结束（疑似上游掐断），是否出过内容=%s finish=%s",
                        content_yielded, last_finish,
                    )
                    yield StreamChunk(done=True, finish_reason=last_finish or "incomplete")
                    return

            except (httpx.ConnectError, httpx.ReadTimeout, httpx.WriteTimeout) as exc:
                last_exc = exc
                if attempt < self.max_retries - 1:
                    delay = _BASE_DELAY * (2 ** attempt)
                    logger.warning(
                        "Stream %s, retrying in %.1fs (attempt %d/%d)",
                        type(exc).__name__, delay, attempt + 1, self.max_retries,
                    )
                    await asyncio.sleep(delay)
                    continue
                break
            except (httpx.RemoteProtocolError, UnicodeError) as exc:
                # RemoteProtocolError: 代理/对端中途掐断连接（间歇性）。
                # UnicodeError: 偶发的 'ascii' codec 编码失败（疑似本地代理
                # 波动期间 httpcore 拼请求时报错，原始串见 agent_loop 诊断日志）。
                # 两者都是瞬态，按连接错误同一路径重试。
                last_exc = exc
                if attempt < self.max_retries - 1:
                    delay = _BASE_DELAY * (2 ** attempt)
                    logger.warning(
                        "Stream %s: %s, retrying in %.1fs (attempt %d/%d)",
                        type(exc).__name__, exc, delay, attempt + 1, self.max_retries,
                    )
                    await asyncio.sleep(delay)
                    continue
                break
            except RuntimeError:
                raise  # API errors already formatted — don't retry

        # All retries exhausted
        if last_exc:
            # 抛出去让上层（agent_loop）统一重试/收尾：
            # 早先是 yield 一段错误文本当 delta，上层会当成"模型正常说完了"，
            # 于是 run 以空回答结束，用户只看到一句 [Error after N retries]。
            raise RuntimeError(f"模型连接失败（{self.max_retries} 次重试后）：{last_exc}") from last_exc
