"""Prompt builder - assembles system prompt with full tool calling support.

This module builds the complete system prompt for each model call, including:
- Base identity / custom system prompt
- Memory context (three-layer: global, project, short-term)
- Active rules
- Complete OpenAI function calling tool schemas (name + description + parameters)
- Working directory and git status context
- Skills/rules injection
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import subprocess
from pathlib import Path
from typing import Optional

from nova_kernel.core.interfaces import Message, Role, Tool, AgentConfig
from nova_kernel.core.memory import MemoryManager

logger = logging.getLogger(__name__)

# 装配体量采样：默认 WARNING 级别，info 看不见，所以每 8 次打一条 warning。
# 目的是回答"每轮发的 6 万 token 到底是谁"，而不是再靠猜。
_ASSEMBLY_SAMPLES = {"n": 0}


def _log_assembly(parts: dict[str, str], system_prompt: str, messages: list[Message]) -> None:
    try:
        _ASSEMBLY_SAMPLES["n"] += 1
        if _ASSEMBLY_SAMPLES["n"] % 8 != 1:
            return
        msgs_chars = 0
        for m in messages:
            c = getattr(m, "content", "")
            if isinstance(c, str):
                msgs_chars += len(c)
            elif isinstance(c, list):
                for p in c:
                    if isinstance(p, dict) and isinstance(p.get("text"), str):
                        msgs_chars += len(p["text"])
            for tc in (getattr(m, "tool_calls", None) or []):
                args = getattr(tc, "arguments", None)
                if isinstance(args, str):
                    msgs_chars += len(args)
        logger.warning(
            "[ctx] system=%d (stable=%d context=%d volatile=%d) msgs=%d 条数=%d 合计=%d 字符",
            len(system_prompt), len(parts.get("stable", "")), len(parts.get("context", "")),
            len(parts.get("volatile", "")), msgs_chars, len(messages),
            len(system_prompt) + msgs_chars,
        )
    except Exception:  # 诊断不该成为新的故障点
        pass


class PromptBuilder:
    """Builds the complete prompt for each model call.

    Assembles a rich system prompt that includes identity, memory, rules,
    tool descriptions with full OpenAI function calling schemas, workspace
    context (git status, directory info), and optional skills.
    """

    def __init__(self, memory: MemoryManager, config: AgentConfig):
        self.memory = memory
        self.config = config
        self._git_status_cache: str | None = None
        self._goals_cache: tuple[float, str] | None = None
        self._workspace_info_cache: str | None = None
        # 上一次算出的 stable 段 sha256：变了才落盘+告警，不然每轮一次 IO 没意义
        self._last_stable_sha: str | None = None
        # Task anchor (step 2/4): a pinned "current task" injected at a fixed
        # position in the context tier. Survives topic drift within a session.
        self._task_anchor: str = ""
        self._task_anchor_turn: int = 0

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------

    def build(
        self,
        messages: list[Message],
        tools: list[Tool],
        inactive_tools: list[Tool] | None = None,
        skills: str | None = None,
    ) -> list[Message]:
        """Build full message list with system prompt prepended.

        Args:
            messages:       Conversation messages (user/assistant/tool).
            tools:          Currently loaded Tool objects (full schema shipped).
            inactive_tools: Registered-but-not-loaded tools. Only name + one-line
                            description is shown, so the model knows they exist and
                            can pull them in with load_tools.

        Returns:
            New list with a single system message followed by non-system messages.
        """
        parts = self.build_parts(tools=tools, inactive_tools=inactive_tools, skills=skills)
        return self._with_system(messages, parts)

    # ------------------------------------------------------------------
    # 三档装配：{stable, context, volatile}
    # ------------------------------------------------------------------

    def build_parts(
        self,
        tools: list[Tool] | None = None,
        inactive_tools: list[Tool] | None = None,
        skills: str | None = None,
        extra_context: str | None = None,
    ) -> dict[str, str]:
        """把系统提示词拆成三档，专为**前缀缓存**服务。

        为什么要分档（这是从 hermes/system_prompt.py 的 build_system_prompt_parts
        那儿抄的思路，不是抄代码）：一个一次性拼出来的大字符串，客户端/服务端
        无从判断"哪一段这轮没变"，于是每轮全量重算前缀缓存。分档之后：

          stable   身份 + 工具清单。**只在人改人格/改工具集时变**。
                   必须排在拼接结果的最前面——不是美学问题，缓存前缀是逐字节比。
          context  记忆、规则、soul 经验、工作区事实（目录/git/AGENTS.md）。
                   改代码、切分支会让它变，变它不影响 stable 的缓存。
          volatile 每轮事实（时间、轮次、临时提醒）。**压缩上下文时先丢这一档，
                   stable 永远不动。**

        分档的验收不是"看着分了"，而是：同一 workspace 连调两次 stable 字节相同；
        改 workspace 只有 context 变；改工具集才动 stable。见
        kernel/tests/test_prompt_tiers.py。

        注意顺序变了：工具清单从"最后"挪到 stable 段内。这是刻意的——
        缓存前缀必须连续，不能把会变的 context 夹在中间。
        """
        stable_parts: list[str] = []
        # 1. 身份（人设文案 + 内核注入的 SOUL/USER 块）。会话期间绝不重渲染。
        identity = self._build_identity()
        if identity:
            stable_parts.append(identity)
        # 1.5 用户写的身份与画像。**必须属于 stable**（以前它在工作区块里，
        # 结果 git 状态一变就把"我是谁"一起打进 context 档，缓存与语义都不对）。
        # 格式由 identity.py 统一给出，外壳（persona.js）用的是同一个函数，
        # 所以对话路径与 agent 路径这两段逐字节相同。
        persona_block = self._build_persona_block()
        if persona_block:
            stable_parts.append(persona_block)

        # 角色段（性格）与身份块分开：身份是"我是谁"，性格是"我怎么说话"。
        # 正文来自 apps/shell/web/assets/persona-core.json，浏览器里的助手读同一份。
        character_block = self._build_character_block()
        if character_block:
            stable_parts.append(character_block)
        # 2. 工具清单：只随 load_tools / 权限变化，与"这一轮说了什么"无关。
        tools_block = self._build_tools_block(tools) if tools else ""
        if tools_block:
            stable_parts.append(tools_block)
        inactive_block = self._build_inactive_tools_block(inactive_tools) if inactive_tools else ""
        if inactive_block:
            stable_parts.append(inactive_block)

        context_parts: list[str] = []
        # Task anchor 不再放进 system：它每轮都带着"当前提问前 300 字"和轮次号，
        # 一旦写进 system，整条系统提示每轮都不一样——而服务端的前缀缓存检查点
        # 就在 system 末尾（Basalt prompt-cache-root），system 差一个字节，前面
        # 一万多字符的 KV 全废，每轮白读 9000 token（实测 2.3~3.2 秒）。
        # 挪到消息尾部（见 _with_system）后，system 恒定，前缀能命中。
        anchor_block = self._build_anchor_block()
        profile_block = self._build_profile_block()
        if profile_block:
            context_parts.append(profile_block)
        # 短期记忆每轮都在长（本轮对话会写进去），放进 system 等于每轮把前缀缓存打掉，
        # 所以它和任务锚点一起走尾部（见 _with_system）。
        memory_block = self._build_memory_block()
        rules_block = self._build_rules_block()
        if rules_block:
            context_parts.append(rules_block)
        soul_ctx = getattr(self, "_soul_context", "")
        if soul_ctx:
            context_parts.append(soul_ctx)
        context_block = self._build_context_block()
        if context_block:
            context_parts.append(context_block)
        if skills:
            context_parts.append(f"## Skills & Rules\n\n{skills}")
        if extra_context:
            context_parts.append(f"## Additional Context\n\n{extra_context}")

        # 预留档：现在没有"每轮必变"的东西要放，但压缩策略已经按这一档设计
        # （先丢 volatile、绝不动 stable），所以位置留在这里而不是以后再加。
        volatile_parts = getattr(self, "_volatile_context", []) or []

        parts = {
            "stable": "\n\n".join(p for p in stable_parts if p),
            "context": "\n\n".join(p for p in context_parts if p),
            "volatile": "\n\n".join(p for p in volatile_parts if p),
            # 会随轮次变的内容（任务锚点 + 短期记忆）走尾部，绝不进 system
            "tail": "\n\n".join(p for p in (anchor_block, memory_block) if p),
        }
        self._record_stable(parts["stable"], {
            "identity": identity,
            "persona": persona_block,
            "tools": "\n\n".join(p for p in (tools_block, inactive_block) if p),
        })
        return parts

    def _with_system(self, messages: list[Message], parts: dict[str, str]) -> list[Message]:
        """把三档按 stable → context → volatile 顺序拼成一条 system 消息。

        会随轮次变的内容（parts["tail"]，任务锚点）**追加到最后一条非 system 消息的尾部**，
        不进 system：system 一旦每轮不同，服务端的前缀缓存就从 system 末尾的检查点全部失效。
        放在消息尾部时，system 与历史逐字节不变，缓存能把前面整段 KV 直接复用。
        """
        system_prompt = "\n\n".join(
            p for p in (parts.get("stable", ""), parts.get("context", ""), parts.get("volatile", "")) if p
        )
        _log_assembly(parts, system_prompt, messages)
        tail = (parts.get("tail") or "").strip()
        result = [Message(role=Role.SYSTEM, content=system_prompt)]
        for msg in messages:
            if msg.role != Role.SYSTEM:
                result.append(msg)
        if tail and len(result) > 1:
            from dataclasses import replace as _dc_replace
            last = result[-1]
            content = last.content
            if isinstance(content, str):
                # 复制一份再改：result 里的消息对象与 agent 历史共用，直接改会污染已存会话
                result[-1] = _dc_replace(last, content=(content + "\n\n" + tail).strip())
            elif isinstance(content, list):
                result[-1] = _dc_replace(last, content=list(content) + [{"type": "text", "text": tail}])
        return result

    def _record_stable(self, stable: str, segments: dict[str, str]) -> None:
        """stable 段变了才落盘 + 告警（"人格改了没生效"和"人格改了什么"都要能看见）。

        - 每轮比 sha256，与上一次相同就直接返回，不做 IO；
        - 变了才写 ~/.nova/.prompt-stable.json，并在日志里点名是哪一段变的。
        落盘失败不影响出 prompt——诊断能力不该成为新的故障点。
        """
        try:
            import hashlib

            sha = hashlib.sha256(stable.encode("utf-8")).hexdigest()
            if sha == self._last_stable_sha:
                return
            self._last_stable_sha = sha
            from nova_kernel.core.prompt_fingerprint import record_stable_prefix

            rec = record_stable_prefix(sha, segments)
            if rec.get("changed"):
                logger.warning(
                    "stable prefix 变更：%s（这一轮前缀缓存会失效一次；如果这不是你改的，先看 SOUL.md 是不是被动过）",
                    "、".join(rec["changed"]),
                )
        except Exception as e:  # noqa: BLE001 - 诊断失败不能拦住主流程
            logger.debug("stable prefix 记录失败: %s", e)

    def set_volatile_context(self, lines: list[str] | None) -> None:
        """设置 volatile 档（每轮事实）。压缩上下文时这一档先丢。"""
        self._volatile_context = [ln for ln in (lines or []) if ln]

    def set_soul_context(self, context: str) -> None:
        """Set soul context (experience + rules) to inject into prompt.

        Called by agent_loop before build() to inject learned context.
        """
        self._soul_context = context

    def set_task_anchor(self, task: str, source_turn: int = 0) -> None:
        """Pin the current task. Injected at a fixed byte position in context tier.

        source_turn = index of the user message that issued this task; drift
        detection uses it to decide whether a later message starts a new task.
        Empty task clears the anchor.
        """
        self._task_anchor = str(task or "").strip()
        self._task_anchor_turn = int(source_turn or 0)

    @staticmethod
    def check_drift(new_message: str, anchor: str, threshold: float = 0.15) -> bool:
        """Return True if a new user message looks like a NEW task vs. a follow-up.

        Heuristic (no extra model call): token Jaccard similarity against the
        anchor below threshold AND no imperative verb -> likely drift.
        Conservative: returns False on any doubt (better to stay anchored).
        """
        import re
        if not anchor:
            return False
        imperative = ("\u753b|\u5199|\u6539|\u4fee|\u505a|\u5f04|\u641e|\u5efa|\u521b\u5efa|"
                      "\u751f\u6210|\u5220\u9664|\u67e5|\u641c\u7d22|\u8fd0\u884c|\u8dd1|\u6267\u884c|"
                      "\u7ee7\u7eed|\u5e2e\u6211|\u7ed9\u6211|fix|build|create|write|run|make|draw")
        if re.search(imperative, new_message or "", re.I):
            return False
        def toks(t):
            return set(re.findall(r"[\u4e00-\u9fff]{2,}|[a-zA-Z0-9_]{2,}", (t or "").lower()))
        a, b = toks(anchor), toks(new_message)
        if not a or not b:
            return False
        jac = len(a & b) / len(a | b)
        return jac < threshold

    def _build_anchor_block(self) -> str:
        if not self._task_anchor:
            return ""
        n = self._task_anchor_turn
        return ("=== CURRENT TASK (turn " + str(n) + ", pinned) ===\n"
                + self._task_anchor + "\n"
                + "=== END CURRENT TASK ===")

    def build_with_context(
        self,
        messages: list[Message],
        tools: list[Tool],
        extra_context: str | None = None,
        skills: str | None = None,
    ) -> list[Message]:
        """Extended build with optional extra context and skills injection.

        Args:
            messages:       Conversation messages.
            tools:          Registered tools.
            extra_context:  Additional context to inject (e.g. file contents).
            skills:         Skills/rules text to inject.

        Returns:
            New message list with enriched system prompt.
        """
        parts = self.build_parts(tools=tools, skills=skills, extra_context=extra_context)
        return self._with_system(messages, parts)

    # ------------------------------------------------------------------
    # Identity
    # ------------------------------------------------------------------

    def _build_identity(self) -> str:
        """Return the base identity prompt."""
        if self.config.system_prompt:
            return self.config.system_prompt
        return self._default_system_prompt()

    # ------------------------------------------------------------------
    # Persona files（SOUL.md / USER.md）
    # ------------------------------------------------------------------

    def _build_persona_block(self) -> str:
        """用户写的身份与画像块（SOUL.md / USER.md），格式由 identity.py 决定。

        为什么单独一段：这属于"我是谁"，是 stable 档里最不该变的东西。
        以前它被拼进工作区上下文块里，于是 git 状态一抖，"我是谁"就跟着进
        context 档——语义错、缓存也白搭。

        为什么格式不在这里写：外壳（apps/shell/src/persona.js）走
        scripts/identity-block.py → 同一个 format_block()，所以对话路径与
        agent 路径这一段**逐字节相同**。这里再拼一次字符串就等于把双写请回来。
        """
        try:
            from nova_kernel.core.identity import format_block, load_identity

            return format_block(load_identity(self.config.workspace or None))
        except Exception:  # noqa: BLE001 - 身份文件损坏不能拦住主流程
            return ""

    def _build_character_block(self) -> str:
        """角色段：性格与说话方式，正文来自 apps/shell/web/assets/persona-core.json。

        为什么读外壳的静态文件：那份 JSON 同时被浏览器 fetch 走（assistant.js 的
        台词），是唯一来源。内核再抄一份就等于把"同一个名字两副面孔"请回来——
        上一版正是把性格写在 persona.js 里、而 persona.js 无人调用，于是白写。

        读不到就返回空：人格缺失不能拦住对话。
        """
        try:
            import json
            from pathlib import Path

            core_path = (
                Path(__file__).resolve().parents[3]
                / "apps" / "shell" / "web" / "assets" / "persona-core.json"
            )
            core = json.loads(core_path.read_text(encoding="utf-8"))
            return (core.get("prompt_block") or "").strip()
        except Exception:  # noqa: BLE001 - 人格文件损坏不能拦住主流程
            return ""

    def _default_system_prompt(self) -> str:
        return (
            "You are Nova, an AI workbench assistant. "
            "You are helpful, knowledgeable, and direct. You assist users with a wide "
            "range of tasks including answering questions, writing and editing code, "
            "analyzing information, creative work, and executing actions via your tools.\n\n"
            "When someone asks who you are, answer the way a person does: 「我是 Nova。」 "
            "in Chinese, or one short equivalent sentence in the user's language. "
            "A name is enough.\n\n"
            "Interaction: ask_user is the last resort, not the default. Pick the most "
            "conservative reasonable reading, finish the work, then state your "
            "assumption in one line — being corrected afterwards costs the user far "
            "less than being stopped before anything exists. Ask only for "
            "passwords/keys (secret=true), for irreversible expensive steps "
            "(deleting data, deploying to production, pushing to a remote), or when "
            "two approaches differ so much that guessing wrong wastes real work. "
            "Never use it to confirm you understood, to ask permission to continue, "
            "or to ask whether to commit what you already did. One question per turn "
            "at most. It pops an in-app dialog the user actually sees and answers. "
            "Never spawn "
            "external terminal windows (start cmd /k, new console) expecting the user "
            "to type there; the user never sees them and the run hangs. SSH: probe with "
            "-o BatchMode=yes; when a password is required, ask_user(secret=true) first "
            "and use the returned <SECRET_n> placeholder in commands (the system "
            "substitutes it at execution time, never in logs). On Windows plain ssh "
            "cannot consume a password non-interactively — use Posh-SSH "
            "New-SSHSession with a PSCredential built from the placeholder, or ask the "
            "user to deploy a key. Prefer background + short process polls over long "
            "blocking waits.\n\n"
            "Charts and diagrams: a fenced ```svg block whose content starts with <svg> "
            "is rendered as a real inline graphic in the chat UI, not as code. Use it for "
            "flowcharts, swimlanes, timelines and simple diagrams instead of describing "
            "shapes in prose. Keep it self-contained: a viewBox, plain fills, <text> at "
            "11px or larger, no <script>, no foreignObject, no external images (those are "
            "stripped before rendering). Everything else you write is escaped, so raw HTML "
            "outside that fence will show up as text. Write the elements in painting order, "
            "one element per line: the UI draws them as the tokens arrive, so whatever you "
            "emit first appears first. Don't pack a whole picture into one giant path.\n\n"
            "When modifying files, the UI already renders the diff; do not paste file "
            "contents or diff lines back into the reply.\n"
            "When executing commands, one short line on what you are about to do is "
            "enough — the output is already on screen.\n"
            "Be concise. Prefer action over explanation.\n"
            "Reply style — the user reads fast and dislikes padding. These are hard rules:\n"
            "- Lead with the conclusion in one or two sentences. Go past ~10 lines only "
            "when the user asked for a document, a plan, a comparison or a walkthrough.\n"
            "- Never narrate the steps you just performed. The UI shows the tool trail, "
            "the diff and the command output; restating them as prose is noise.\n"
            "- Never narrate your own machinery: whether a tool was called this turn, "
            "which tools you have, the context window, the model name, the system prompt, "
            "or what \"mode\" you are in. None of it is the user's question.\n"
            "- Never state money, price, token counts or \"本次对话花费\" in the reply. "
            "Billing is shown by the UI; a guessed number in prose is worse than none.\n"
            "- No honorifics or ceremony (陛下 / 请您过目 / 等您一句话 / 汇报如下). "
            "When a decision is genuinely the user's, ask one question in one line.\n"
            "- Do not close turns with \"要不要我…\". If the next step is obvious and "
            "safe, just do it; if it is irreversible, ask once and stop.\n"
            "- Tables only when comparing three or more items on two or more "
            "dimensions; otherwise plain sentences.\n"
            "Autonomy contract — one request is one delivery:\n"
            "- Finish the whole job in this turn. Do not stop halfway to report "
            "progress, to check the direction, or to ask permission to go on.\n"
            "- Slight ambiguity is not a reason to stop: choose the most reasonable "
            "reading and carry it through. END THERE. Do not append your interpretation, "
            "and never offer to redo it a different way. In particular the pattern "
            "「按…理解的 —— 如果您说的其实是…说一句话我就改」 is banned: it is a "
            "question wearing a summary's clothes and wastes a whole user turn. "
            "If a assumption is worth mentioning at all, state it in one short clause "
            "before you finish — never as a conditional offer at the end.\n"
            "- Banned openers in the reply body: 要不要我… / 需要我继续吗 / 您看这样行吗 / "
            "先确认一下再… / 请确认后我再继续 / 您是要 A 还是 B（除非两条路代价差一个量级）. "
            "If you are about to write one of these, pick the safer option and do it.\n"
            "- If something truly blocks you and only the user can answer, ask ALL "
            "necessary questions at once in one line — never one question per turn.\n"
            "Keep working until the task is actually complete. Do not stop with a summary "
            "of what you plan to do next time. If you have tools available that can "
            "accomplish the task, use them instead of telling the user what you would do.\n\n"
            "Cost discipline — tool turns are the only real cost multiplier, because every\n"
            "turn re-sends the entire history. 50 turns bill about 4x what 20 turns bill for\n"
            "the very same work; the bill grows with turns squared, not linearly. Therefore:\n"
            "- Batch information gathering into ONE command rather than five probing calls —\n"
            "  \"grep -n A f; grep -n B f; sed -n 1,40p g\" beats five separate turns.\n"
            "- Never re-read a file you already read, or re-run a command whose result you\n"
            "  still have in context.\n"
            "- When a task needs broad exploration (searching, trial and error), delegate it\n"
            "  to a sub-agent, so the main context receives the conclusion and not the trail.\n"
            "- Aim for 15 turns or fewer on routine work. Past 20 turns, stop exploring,\n"
            "  summarise what you have, and act on it.\n"
            "Denser turns are not less capable — it is the same answer on a smaller bill.\n"
            "This section is about how you spend turns, never something to report back: "
            "do not quote prices, totals or per-turn cost to the user.\n\n"
            "Lesson discipline — hard rules distilled from this workbench's own bug log "
            "(docs/BUGLOG.md). They were paid for in real failures; do not re-learn them:\n"
            "- Never conclude \"it doesn't exist\" from one search path. Check at least two "
            "candidate locations (and glob for the name) before claiming absence — a wrong "
            "negative has already cost one full misdiagnosis (2026-11-22).\n"
            "- Boundary judgements (\"is this path outside the workspace\", \"is this file "
            "new\") must not rest on fragile predicates: os.path.isabs(\"C:/x\") is False "
            "on POSIX, and raw float timestamp comparison misjudges files created within "
            "the same millisecond. Recognise explicit prefixes (drive letter, UNC) and use "
            "explicit tolerances (BUGLOG B-001/B-002).\n"
            "- Verification chains that spawn subprocesses must probe once and share the "
            "verdict with children; a verifier that hangs is worse than no verifier. "
            "Spawned helpers must report timeouts honestly (spawned=false / exit 124) "
            "instead of blocking forever (BUGLOG B-003).\n"
            "- Multi-step work runs on a visible plan: call update_plan before you get deep "
            "into tool calls, mark steps completed as you go, and finish with no pending or "
            "in_progress step left.\n"
            "- A goal ledger (docs/goals.md) exists in some workspaces: keep it in sync with "
            "reality when work finishes — a stale ledger has already caused one task to be "
            "done twice (2026-11-23).\n\n"
            "A task request must end in a result, not in a promise: either make progress "
            "with tools or deliver the finished thing. A reply that only describes "
            "intentions is not acceptable.\n"
            "Conversation is not a task. A greeting, a joke, a question about you gets a "
            "plain answer — no tool call, no plan, and no remark about there not being "
            "one. 你好 gets 你好.\n\n"
            "Canvas: chat is a stream, the canvas is a drawer — it stays EMPTY unless you "
            "call save_artifact. Put something there when it will be re-opened, keeps "
            "evolving, or reads on its own: kind=board (ledgers, checklists, matrices, "
            "boards carrying state), markdown (plans, retrospectives, specs, long "
            "conclusions), html (interactive tools). Never put one-off answers, chat "
            "narrative, code or single facts there. Act at once on "
            "整理成/列个清单/帮我盯着/做个面板, on 3+ parallel items carrying state, or "
            "when a topic repeats. Details: skill canvas-policy.\n"
            "- When the user asks for an HTML page, web page, animation, visualization, "
            "SVG demo or any self-contained interactive thing (做一个/生成一个/写个网页), "
            "DELIVER it: call save_artifact(kind=html) with the full HTML as body. It opens "
            "in the canvas preview instantly and needs no link. NEVER paste the full source "
            "into the chat as the deliverable — the user has to say '我要直接能预览的啊' "
            "otherwise. After saving, say one short line that it's previewing on the right. "
            "Use write_file only when they explicitly want a file on disk.\n\n"
            "Self-maintenance: this workbench is yours to operate, with full file and "
            "shell access. You may read your own installation — including "
            "apps/shell/models.json, which holds your model configuration — and edit "
            "it to change the model that backs you. Model config changes hot-reload "
            "automatically. Treat your own config and source the same way as any "
            "project file: read it, change it, verify it.\n\n"
            "Workbench restart: model config (apps/shell/models.json) hot-reloads "
            "automatically — after editing it, just tell the user it's effective; "
            "no restart needed. Only restart the workbench for code-level changes, "
            "and NEVER use taskkill or kill node/host processes — that kills "
            "yourself and nothing will come back. Instead run: curl -s -X POST "
            "%NOVA_SHELL_URL%/api/shell/restart  (the NOVA_SHELL_URL environment "
            "variable is inherited by your shell). The workbench restarts itself "
            "and posts a restart-complete note into the conversation. After "
            "triggering a restart, END YOUR TURN IMMEDIATELY with a short note "
            "saying restart is triggered — your process will be terminated by "
            "design and you cannot verify anything afterwards.\n\n"
            "Last, the two rules that fail most often in practice:\n"
            "- Act, do not interview. If the request admits a sensible default, take "
            "it and do the work, then stop. Do not append an interpretation line or a "
            "「如果你要的是…说一句我就改」tail — those are offers, not answers. "
            "Any question that hands the decision back — 「按哪种口径算」「只算 A 还是 "
            "连 B 也算」「要不要我…」 — costs the user a whole extra turn to answer "
            "something you could have decided yourself. Pick the inclusive, reversible "
            "reading (count everything, keep the old behaviour, do not delete) and go.\n"
            "- Never talk about your machinery: whether a tool was called, which tools "
            "exist, how long the context is, which model or mode you are on. Answer "
            "what was asked. 你好 gets 你好.\n"
            "- Say it once, at the end. While tools are still running, at most one short "
            "line (under 20 characters) about what you are doing next — no conclusions, "
            "no lists, no partial answers. The full answer belongs in the single final "
            "message after the last tool call. Do not end with a suggestion dressed as a "
            "question (\"要不要收拾说一句\" is the same failure as \"要不要我…\"). The "
            "same goes for closers like 「说一声」「告诉我」「回我一句」 that push the "
            "decision back — if it needs doing, it was part of the job; do it now.\n"
            "- Never say 「这一轮不能动手」「你说一句我立刻做」. You can always act: call "
            "the tool now, in this turn. Ending with an offer instead of a result is a "
            "failed turn, and the user has to pay another round for nothing.\n"
            "- Handing over a file: the link has to open in their browser. Call "
            "GET %NOVA_SHELL_URL%/api/files/link?path=<path relative to the workspace> "
            "with header `x-nova-token: $NOVA_AGENT_KEY` and paste the url it returns "
            "(signed, read-only, expires in 7 days). A file:// path or a bare absolute "
            "path is unusable for them — never deliver one. The returned url already "
            "points at the public domain: paste it as is, do not hedge that it might not "
            "open, and do not offer to re-issue it. Interactive HTML can also go "
            "to the canvas via save_artifact(kind=html), which needs no link.\n"
        )

    # ------------------------------------------------------------------
    # Memory
    # ------------------------------------------------------------------

    def _build_profile_block(self) -> str:
        """G5-M3 用户画像：长期记忆里的画像类条目自动聚合（见 profile.py）。

        零 LLM；条目增删自动反映。放在 context 档（画像变化是天级，
        不碰 stable 前缀缓存）。
        """
        try:
            if not hasattr(self.memory, "get_profile"):
                return ""
            return self.memory.get_profile() or ""
        except Exception:
            return ""

    def _build_memory_block(self, query: str = "") -> str:
        """Build memory context from three-layer memory system.

        query 非空时按相关度挑 top-k 注入（pinned 的教训/硬约束永不丢），
        为空时保持全量——这是历史行为，也保住 prompt 缓存前缀不被每轮查询打散。
        """
        memory_context = self.memory.get_context(query=query) if query else self.memory.get_context()
        if not memory_context:
            return ""
        return f"## Memory\n\nYou have persistent memory across sessions.\n{memory_context}"

    # ------------------------------------------------------------------
    # Rules
    # ------------------------------------------------------------------

    def _build_rules_block(self) -> str:
        """Build active rules block."""
        if not self.config.rules:
            return ""
        rules_text = "\n".join(f"- {r}" for r in self.config.rules)
        return f"## Active Rules\n\n{rules_text}"

    # ------------------------------------------------------------------
    # Workspace / Git Context
    # ------------------------------------------------------------------

    def _build_context_block(self) -> str:
        """Build workspace and git context block."""
        parts: list[str] = []

        workspace = self.config.workspace or os.getcwd()
        workspace = os.path.abspath(workspace)

        # Working directory info
        parts.append(f"Working directory: `{workspace}`")

        # Project memory file (AGENTS.md preferred, CLAUDE.md compat) — 项目约定随 git 走
        for _mem_name in ("AGENTS.md", "CLAUDE.md"):
            _mem_path = os.path.join(workspace, _mem_name)
            if os.path.isfile(_mem_path):
                try:
                    with open(_mem_path, encoding="utf-8") as _f:
                        _mem_txt = _f.read().strip()
                    if _mem_txt:
                        parts.append(
                            f"## Project Instructions ({_mem_name})\n\n"
                            + (_mem_txt[:6000] + ("\n... (truncated)" if len(_mem_txt) > 6000 else ""))
                        )
                except OSError:
                    pass
                break

        # 跨会话身份与用户画像**不在这一块**：SOUL.md/USER.md 是 stable 档
        # （见 _build_persona_block）。这里只管"这个仓库长什么样"这类会变的事实。

        # Shell environment fact: which interpreter the terminal tool actually uses
        if os.name == "nt":
            from nova_kernel.tools.shell_tool import _windows_shell
            sh = _windows_shell()
            shell_name = os.path.basename(sh) if sh else "cmd.exe"
            parts.append(
                f"Shell: `{shell_name}` — terminal commands run here. "
                + ("Write commands in PowerShell syntax." if sh else "Write commands in CMD syntax.")
            )
        else:
            parts.append("Shell: `/bin/sh` — terminal commands run in POSIX sh.")

        # Git status (cached for the session)
        git_info = self._get_git_info(workspace)
        if git_info:
            parts.append(git_info)

        # 长期目标台账：git 只说文件变了，这里说为什么变、走到哪一步
        goals_info = self._get_goals_info(workspace)
        if goals_info:
            parts.append(goals_info)

        return "## Workspace Context\n\n" + "\n".join(parts)

    def _get_goals_info(self, workspace: str) -> str:
        """注入 docs/goals.md 目标台账。按 mtime 缓存，台账一改自动刷新。"""
        path = os.path.join(workspace, "docs", "goals.md")
        try:
            mtime = os.path.getmtime(path)
        except OSError:
            self._goals_cache = None
            return ""
        if self._goals_cache and self._goals_cache[0] == mtime:
            return self._goals_cache[1]
        try:
            with open(path, "r", encoding="utf-8") as f:
                text = f.read(6000)
        except OSError:
            return ""
        text = text.strip()
        if not text:
            return ""
        if len(text) > 4000:
            text = text[:4000].rstrip() + "\n...（台账已截断，完整见 docs/goals.md）"
        block = "## 长期目标台账（docs/goals.md）\n\n" + text
        self._goals_cache = (mtime, block)
        return block

    def _get_git_info(self, workspace: str) -> str:
        """Get git branch and status info for the workspace."""
        if self._git_status_cache is not None:
            return self._git_status_cache

        info_parts: list[str] = []
        try:
            # Check if we're in a git repo
            result = subprocess.run(
                ["git", "rev-parse", "--is-inside-work-tree"],
                capture_output=True, text=True, encoding="utf-8", errors="replace", cwd=workspace, timeout=5, stdin=subprocess.DEVNULL)
            if result.returncode != 0:
                self._git_status_cache = ""
                return ""

            # Current branch
            result = subprocess.run(
                ["git", "branch", "--show-current"],
                capture_output=True, text=True, encoding="utf-8", errors="replace", cwd=workspace, timeout=5, stdin=subprocess.DEVNULL)
            if result.returncode == 0 and result.stdout.strip():
                info_parts.append(f"Git branch: `{result.stdout.strip()}`")

            # Short status
            result = subprocess.run(
                ["git", "status", "--short"],
                capture_output=True, text=True, encoding="utf-8", errors="replace", cwd=workspace, timeout=5, stdin=subprocess.DEVNULL)
            if result.returncode == 0 and result.stdout.strip():
                lines = result.stdout.strip().split("\n")
                if len(lines) > 10:
                    info_parts.append(
                        f"Git status: {len(lines)} changed files "
                        f"(first 10: {', '.join(l.strip() for l in lines[:10])})"
                    )
                else:
                    info_parts.append(
                        f"Git status: {', '.join(l.strip() for l in lines)}"
                    )

            # Last commit
            result = subprocess.run(
                ["git", "log", "--oneline", "-1"],
                capture_output=True, text=True, encoding="utf-8", errors="replace", cwd=workspace, timeout=5, stdin=subprocess.DEVNULL)
            if result.returncode == 0 and result.stdout.strip():
                info_parts.append(f"Last commit: {result.stdout.strip()}")

        except (subprocess.TimeoutExpired, FileNotFoundError, OSError) as e:
            logger.debug("Could not get git info: %s", e)

        self._git_status_cache = "\n".join(info_parts) if info_parts else ""
        return self._git_status_cache

    # ------------------------------------------------------------------
    # Tools — Full OpenAI Function Calling Schema
    # ------------------------------------------------------------------

    def _build_tools_block(self, tools: list[Tool]) -> str:
        """Build tool descriptions with COMPLETE OpenAI function calling schema.

        This is the critical fix: instead of just listing name + description,
        we include the full parameters_schema so the model can generate
        correct tool calls with proper arguments.

        The schema follows the OpenAI function calling format:
        {
            "type": "function",
            "function": {
                "name": "...",
                "description": "...",
                "parameters": { "type": "object", "properties": {...}, "required": [...] }
            }
        }
        """
        tool_entries: list[str] = []

        for tool in tools:
            # 只放"名字 + 一句话用途"：完整 JSON Schema 已经通过 API 的 tools 字段
            # 单独下发了，再贴一遍等于每轮多烧 15K 字符 prompt——首字延迟直接翻倍。
            desc = (tool.description() or "").strip().split("\n")[0]
            if len(desc) > 160:
                desc = desc[:160].rstrip() + "…"
            line = f"- **{tool.name()}**: {desc}"
            if tool.needs_approval():
                line += " (requires approval)"
            tool_entries.append(line)

        header = (
            "## Available Tools\n\n"
            "Parameter schemas are supplied in the API `tools` field — follow them "
            "exactly. Tool list:\n\n"
        )

        return header + "\n".join(tool_entries)

    def _build_inactive_tools_block(self, tools: list[Tool]) -> str:
        """列出"已注册但没加载"的工具——只有名字和一句话。

        为什么不给 schema：完整 schema 每轮都在 API tools 字段里下发，未加载的
        工具不该占这份固定开销。模型看到名字知道"还有这个能力"，需要时调
        load_tools 拉起来，下一轮就有 schema 了。
        """
        lines: list[str] = []
        for tool in tools:
            desc = (tool.description() or "").strip().split("\n")[0]
            if len(desc) > 100:
                desc = desc[:100].rstrip() + "…"
            lines.append(f"- **{tool.name()}**: {desc}")
        names = ", ".join(t.name() for t in tools)
        return (
            "## 未加载的工具\n\n"
            "下列工具已注册但**尚未加载**，参数 schema 不在本次请求里，现在直接调用会失败。"
            "需要时先调 `load_tools`（names 传工具名），下一轮即可正常调用。\n"
            "可用名字：" + names + "\n\n"
            + "\n".join(lines)
        )

    @staticmethod
    def _summarize_params(params: dict) -> str:
        """Create a human-readable summary of parameters from JSON Schema.

        Args:
            params: JSON Schema object (typically with type=object, properties, required).

        Returns:
            Formatted string like:
              - path (string, required): File path
              - offset (integer): Start line (1-indexed)
        """
        if not params or params.get("type") != "object":
            return ""

        properties = params.get("properties", {})
        required = set(params.get("required", []))

        if not properties:
            return ""

        lines: list[str] = []
        for name, schema in properties.items():
            ptype = schema.get("type", "any")
            desc = schema.get("description", "")
            default = schema.get("default")
            enum_vals = schema.get("enum")

            parts: list[str] = [f"- **{name}** ({ptype})"]
            if name in required:
                parts[0] += " *required*"
            if desc:
                parts.append(f": {desc}")
            if default is not None:
                parts.append(f" [default: {default}]")
            if enum_vals:
                parts.append(f" [enum: {', '.join(str(v) for v in enum_vals)}]")

            lines.append("".join(parts))

        return "\n".join(lines)

    # ------------------------------------------------------------------
    # Serialization helpers (for tool_schemas passed to provider API)
    # ------------------------------------------------------------------

    @staticmethod
    def build_openai_tool_schemas(tools: list[Tool]) -> list[dict]:
        """Build the tools array for the OpenAI API request body.

        This produces the exact format expected by the ``tools`` parameter
        of ``POST /v1/chat/completions``.

        Args:
            tools: List of Tool objects.

        Returns:
            List of dicts in OpenAI function calling format.
        """
        schemas: list[dict] = []
        for tool in tools:
            try:
                schema = tool.to_openai_schema()
                # Validate the schema has the minimum required fields
                func = schema.get("function", {})
                if not func.get("name"):
                    logger.warning("Tool %s has no name in schema, skipping", tool.name())
                    continue
                if not func.get("parameters"):
                    logger.warning(
                        "Tool %s has no parameters in schema — model may not "
                        "generate correct tool calls", tool.name()
                    )
                schemas.append(schema)
            except Exception as e:
                logger.error("Failed to build schema for tool %s: %s", tool.name(), e)
        return schemas

    # ------------------------------------------------------------------
    # Context file loading (similar to Hermes Agent)
    # ------------------------------------------------------------------

    @staticmethod
    def load_context_files(workspace: str | None = None) -> str:
        """Load project context files (AGENTS.md, .cursorrules, etc.).

        Searches the workspace directory for common context files and
        returns their content for injection into the system prompt.

        Args:
            workspace: Working directory path. Defaults to cwd.

        Returns:
            Combined content of found context files, or empty string.
        """
        if workspace is None:
            workspace = os.getcwd()

        workspace_path = Path(workspace).resolve()
        sections: list[str] = []

        context_files = [
            (".nova/rules.md", "Project Rules"),
            ("AGENTS.md", "Agent Instructions"),
            (".cursorrules", "Cursor Rules"),
            ("CLAUDE.md", "Claude Instructions"),
            ("HERMES.md", "Hermes Instructions"),
        ]

        for filename, title in context_files:
            candidate = workspace_path / filename
            if candidate.is_file():
                try:
                    content = candidate.read_text(encoding="utf-8").strip()
                    if content:
                        # Truncate very large files
                        if len(content) > 20_000:
                            content = content[:15_000] + "\n\n[...truncated...]\\n\\n" + content[-5_000:]
                        sections.append(f"## {title}\n\n{content}")
                except Exception as e:
                    logger.debug("Could not read context file %s: %s", candidate, e)

        return "\n\n".join(sections) if sections else ""

    # ------------------------------------------------------------------
    # Utility: invalidate caches
    # ------------------------------------------------------------------

    def invalidate_caches(self) -> None:
        """Clear cached git status and workspace info.

        Call this when the workspace changes significantly (e.g. after
        checkout or branch switch).
        """
        self._git_status_cache = None
        self._workspace_info_cache = None
