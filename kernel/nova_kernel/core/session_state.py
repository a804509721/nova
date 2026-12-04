"""会话状态分层：单轮临时态 / 任务态 / 长期态。

与 MemoryManager 的分工（别混）：
- MemoryManager 管「事实文本」——偏好、教训、约束，进 system prompt，跨会话注入。
- SessionState 管「运行变量」——当前任务断点、本轮中间结论、会话级开关，
  不进 prompt，按作用域自动淘汰，只有长期层可落盘。

三层语义（近层覆盖远层）：
- TURN：单轮内有效。`end_turn()` 一律清空，**永不落盘**。
- TASK：一个任务跨度内有效。任务结束清空，可显式 `promote()` 升长期。
- DURABLE：跨会话有效。随会话快照持久化。

设计取舍：
- 不做「同 key 写入即删旧层」，只做读取时优先级。这样 turn 里临时改的值
  在 end_turn 后自然回落到 task 里的原值，不需要回滚栈。
- 每层有 items 上限，超了淘汰最久未更新的（防长跑把内存吃穿）。
"""

from __future__ import annotations

import time
from dataclasses import dataclass, field
from enum import Enum
from typing import Any, Iterable


class Scope(str, Enum):
    TURN = "turn"
    TASK = "task"
    DURABLE = "durable"


# 读取优先级：近层先命中
_LOOKUP_ORDER = (Scope.TURN, Scope.TASK, Scope.DURABLE)
_PERSIST_SCOPES = (Scope.TASK, Scope.DURABLE)
_FLOOR_SCOPES = (Scope.DURABLE,)


@dataclass
class StateItem:
    value: Any
    scope: Scope
    created_at: float
    updated_at: float
    expires_at: float | None = None
    origin: str | None = None

    def expired(self, now: float) -> bool:
        return self.expires_at is not None and self.expires_at <= now

    def to_dict(self) -> dict[str, Any]:
        return {
            "value": self.value,
            "scope": self.scope.value,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
            "expires_at": self.expires_at,
            "origin": self.origin,
        }

    @classmethod
    def from_dict(cls, key: str, raw: dict[str, Any]) -> "StateItem":
        return cls(
            value=raw.get("value"),
            scope=Scope(raw.get("scope", Scope.TASK.value)),
            created_at=float(raw.get("created_at") or 0.0),
            updated_at=float(raw.get("updated_at") or 0.0),
            expires_at=raw.get("expires_at"),
            origin=raw.get("origin"),
        )


@dataclass
class SessionState:
    """三层会话状态。纯内存对象，落盘由调用方通过 snapshot()/restore() 负责。"""

    max_items_per_scope: int = 256
    _layers: dict[Scope, dict[str, StateItem]] = field(default_factory=dict)

    def __post_init__(self) -> None:
        if not self._layers:
            self._layers = {s: {} for s in Scope}

    # ── 读写 ────────────────────────────────────────────────────────────
    def set(
        self,
        key: str,
        value: Any,
        scope: Scope = Scope.TURN,
        ttl: float | None = None,
        origin: str | None = None,
        now: float | None = None,
    ) -> None:
        ts = time.time() if now is None else now
        layer = self._layers[scope]
        prev = layer.get(key)
        created = prev.created_at if prev else ts
        layer[key] = StateItem(
            value=value,
            scope=scope,
            created_at=created,
            updated_at=ts,
            expires_at=(ts + ttl) if ttl else (prev.expires_at if prev else None),
            origin=origin if origin is not None else (prev.origin if prev else None),
        )
        self._evict_scope(scope)

    def get(self, key: str, default: Any = None, now: float | None = None) -> Any:
        ts = time.time() if now is None else now
        for scope in _LOOKUP_ORDER:
            item = self._layers[scope].get(key)
            if item is None:
                continue
            if item.expired(ts):
                self._layers[scope].pop(key, None)
                continue
            return item.value
        return default

    def get_item(self, key: str, now: float | None = None) -> StateItem | None:
        ts = time.time() if now is None else now
        for scope in _LOOKUP_ORDER:
            item = self._layers[scope].get(key)
            if item and not item.expired(ts):
                return item
        return None

    def scope_of(self, key: str, now: float | None = None) -> Scope | None:
        item = self.get_item(key, now=now)
        return item.scope if item else None

    def delete(self, key: str, scope: Scope | None = None) -> bool:
        targets = [scope] if scope else list(_LOOKUP_ORDER)
        hit = False
        for s in targets:
            if self._layers[s].pop(key, None) is not None:
                hit = True
        return hit

    def keys(self, scope: Scope) -> list[str]:
        return sorted(self._layers[scope].keys())

    # ── 生命周期 ────────────────────────────────────────────────────────
    def begin_turn(self) -> None:
        """开新一轮。上一轮残留的 TURN 状态一律作废。"""
        self._layers[Scope.TURN].clear()

    def end_turn(self, keep: Iterable[str] = ()) -> None:
        """收轮：清 TURN 层，keep 里的键除外（想带进任务态的请用 promote）。"""
        keep_set = set(keep)
        turn = self._layers[Scope.TURN]
        for k in list(turn):
            if k not in keep_set:
                turn.pop(k, None)

    def begin_task(self, task_id: str) -> None:
        """进任务：TASK 层清空并打上任务标识，避免上一任务的断点串味。"""
        self._layers[Scope.TASK].clear()
        self.set("__task_id__", task_id, Scope.TASK, origin="begin_task")

    def end_task(self, promote: dict[str, Scope] | None = None, now: float | None = None) -> None:
        """出任务：按 promote 把指定键升层，其余 TASK 状态丢弃。"""
        promote = promote or {}
        for key, target in promote.items():
            item = self._layers[Scope.TASK].get(key)
            if item is None:
                continue
            self.set(
                key,
                item.value,
                target,
                ttl=None,
                origin=item.origin,
                now=now,
            )
        self._layers[Scope.TASK].clear()

    def promote(self, key: str, target: Scope, now: float | None = None) -> bool:
        """把当前命中的值显式搬到目标层，并删掉源层。"""
        item = self.get_item(key, now=now)
        if item is None or item.scope == target:
            return False
        self.set(key, item.value, target, ttl=None, origin=item.origin, now=now)
        self._layers[item.scope].pop(key, None)
        return True

    def prune(self, now: float | None = None) -> int:
        """清掉所有已过期的条目，返回删除数。"""
        ts = time.time() if now is None else now
        removed = 0
        for scope in Scope:
            layer = self._layers[scope]
            for k in [k for k, it in layer.items() if it.expired(ts)]:
                layer.pop(k, None)
                removed += 1
        return removed

    # ── 持久化 ──────────────────────────────────────────────────────────
    def snapshot(self, now: float | None = None) -> dict[str, dict[str, Any]]:
        """导出可落盘部分。TURN 层永不出现在结果里。"""
        ts = time.time() if now is None else now
        out: dict[str, dict[str, Any]] = {}
        for scope in _PERSIST_SCOPES:
            layer = {
                k: it.to_dict()
                for k, it in self._layers[scope].items()
                if not it.expired(ts)
            }
            if layer:
                out[scope.value] = layer
        return out

    def restore(self, data: dict[str, Any] | None, now: float | None = None) -> None:
        """从 snapshot 恢复。只接受可落盘层，脏数据跳过而不是抛。"""
        self._layers = {s: {} for s in Scope}
        if not isinstance(data, dict):
            return
        ts = time.time() if now is None else now
        for scope in _PERSIST_SCOPES:
            raw_layer = data.get(scope.value)
            if not isinstance(raw_layer, dict):
                continue
            for k, raw in raw_layer.items():
                if not isinstance(raw, dict):
                    continue
                try:
                    item = StateItem.from_dict(k, raw)
                except (TypeError, ValueError):
                    continue
                if item.expired(ts):
                    continue
                self._layers[scope][k] = item

    def has_content(self) -> bool:
        return any(self._layers[s] for s in _PERSIST_SCOPES)

    def stats(self) -> dict[str, int]:
        return {s.value: len(self._layers[s]) for s in Scope}

    # ── 内部 ────────────────────────────────────────────────────────────
    def _evict_scope(self, scope: Scope) -> None:
        """单层超过上限时淘汰最久未更新的条目；DURABLE 不做上限。"""
        if scope in _FLOOR_SCOPES:
            return
        layer = self._layers[scope]
        overflow = len(layer) - self.max_items_per_scope
        if overflow <= 0:
            return
        victims = sorted(layer.items(), key=lambda kv: kv[1].updated_at)[:overflow]
        for k, _ in victims:
            layer.pop(k, None)


def sync_plan_to_task_state(state: "SessionState", steps: list[dict]) -> None:
    """把 update_plan 的快照映射进 TASK 层（agent_loop 与测试共用的纯逻辑）。

    契约：
    - 首个清单开启任务（``begin_task(首个标题)``），此后沿用同一任务标识；
    - 每份清单都刷新 ``plan`` 与 ``current_step``（断点就靠它）；
    - 清单全部 completed → ``end_task()`` 清空 TASK 层，不留跨任务残渣。
    """
    if state is None or not steps:
        return
    items = [s for s in steps if isinstance(s, dict)]
    titles = [str(s.get("title") or "") for s in items]
    statuses = [s.get("status") for s in items]
    if not titles:
        return
    if state.get("__task_id__") is None:
        state.begin_task(titles[0] or "task")
    state.set("plan", titles, Scope.TASK)
    current = next((t for t, s in zip(titles, statuses) if s == "in_progress"), None)
    if current:
        state.set("current_step", current, Scope.TASK)
    if statuses and all(s == "completed" for s in statuses):
        state.end_task()
