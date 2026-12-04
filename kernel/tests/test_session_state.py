"""SessionState 分层迁移测试（S2 验收）。

零依赖，可直接 `python3 tests/test_session_state.py`（venv 里没装 pytest）。
保持 ``test_*`` 命名，装了 pytest 的环境同样能自动发现。
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from nova_kernel.core.session_state import Scope, SessionState, sync_plan_to_task_state


def test_near_layer_overrides_far_and_falls_back_after_turn():
    st = SessionState()
    st.set("goal", "task-level", Scope.TASK, now=1000.0)
    st.set("goal", "turn-level", Scope.TURN, now=1001.0)

    assert st.get("goal") == "turn-level"
    assert st.scope_of("goal") == Scope.TURN

    st.end_turn()
    assert st.get("goal") == "task-level"
    assert st.scope_of("goal") == Scope.TASK


def test_end_turn_clears_except_keep():
    st = SessionState()
    st.set("a", 1, Scope.TURN)
    st.set("b", 2, Scope.TURN)

    st.end_turn(keep=["b"])

    assert st.get("a") is None
    assert st.get("b") == 2


def test_begin_turn_wipes_previous_turn_residue():
    st = SessionState()
    st.set("tmp", "x", Scope.TURN)
    st.begin_turn()
    assert st.get("tmp") is None


def test_promote_moves_value_and_drops_source():
    st = SessionState()
    st.set("path", "/home/ubuntu/nova", Scope.TURN, now=1000.0)

    assert st.promote("path", Scope.DURABLE, now=1001.0) is True
    assert st.get("path") == "/home/ubuntu/nova"
    assert st.scope_of("path") == Scope.DURABLE
    assert st.keys(Scope.TURN) == []


def test_promote_into_same_scope_is_noop():
    st = SessionState()
    st.set("k", 1, Scope.DURABLE)
    assert st.promote("k", Scope.DURABLE) is False
    assert st.get("k") == 1


def test_promote_missing_key_returns_false():
    st = SessionState()
    assert st.promote("nope", Scope.DURABLE) is False


def test_end_task_clears_task_and_promotes_selected():
    st = SessionState()
    st.begin_task("S2")
    st.set("checkpoint", "session_state.py 已写", Scope.TASK)
    st.set("scratch", "临时", Scope.TASK)

    st.end_task(promote={"checkpoint": Scope.DURABLE})

    assert st.get("scratch") is None
    assert st.get("__task_id__") is None
    assert st.get("checkpoint") == "session_state.py 已写"
    assert st.scope_of("checkpoint") == Scope.DURABLE


def test_begin_task_wipes_previous_task_state():
    st = SessionState()
    st.begin_task("S2")
    st.set("step", "读源码", Scope.TASK)
    st.begin_task("S3")
    assert st.get("step") is None
    assert st.get("__task_id__") == "S3"


def test_snapshot_never_persists_turn_layer():
    st = SessionState()
    st.set("turn_only", 1, Scope.TURN)
    st.set("task_v", 2, Scope.TASK)
    st.set("durable_v", 3, Scope.DURABLE)

    snap = st.snapshot()

    assert "turn" not in snap
    assert list(snap) == ["task", "durable"]
    assert snap["task"]["task_v"]["value"] == 2


def test_snapshot_skips_expired_entries():
    st = SessionState()
    st.set("short", "x", Scope.TASK, ttl=10, now=1000.0)
    st.set("long", "y", Scope.TASK, now=1000.0)

    snap = st.snapshot(now=1005.0)
    assert "short" in snap["task"]

    snap_later = st.snapshot(now=1011.0)
    assert "short" not in snap_later["task"]
    assert "long" in snap_later["task"]


def test_restore_roundtrip_keeps_task_and_durable():
    st = SessionState()
    st.set("task_v", {"step": 2}, Scope.TASK, now=1000.0)
    st.set("durable_v", ["a", "b"], Scope.DURABLE, now=1000.0)
    st.set("turn_only", "gone", Scope.TURN, now=1000.0)

    snap = st.snapshot(now=1000.0)

    st2 = SessionState()
    st2.restore(snap, now=1000.0)

    assert st2.get("task_v") == {"step": 2}
    assert st2.get("durable_v") == ["a", "b"]
    assert st2.get("turn_only") is None
    assert st2.stats() == {"turn": 0, "task": 1, "durable": 1}


def test_restore_ignores_dirty_and_expired_payloads():
    st = SessionState()
    st.restore(
        {
            "task": {
                "ok": {"value": 1, "scope": "task", "created_at": 1, "updated_at": 1},
                "bad_scope": {"value": 1, "scope": "nope", "created_at": 1, "updated_at": 1},
                "not_dict": 42,
                "stale": {
                    "value": 1,
                    "scope": "task",
                    "created_at": 1,
                    "updated_at": 1,
                    "expires_at": 5,
                },
            },
            "turn": {"should_be_ignored": {"value": 1, "scope": "turn"}},
        },
        now=100,
    )

    assert st.get("ok") == 1
    assert st.get("bad_scope") is None
    assert st.get("not_dict") is None
    assert st.get("stale") is None
    assert st.get("should_be_ignored") is None


def test_restore_accepts_none_and_garbage():
    st = SessionState()
    st.set("k", 1, Scope.DURABLE)
    st.restore(None)
    assert st.get("k") is None
    st.restore(["not", "a", "dict"])
    assert st.get("k") is None


def test_prune_removes_expired_across_scopes():
    st = SessionState()
    st.set("t", 1, Scope.TURN, ttl=5, now=1000.0)
    st.set("k", 2, Scope.TASK, ttl=5, now=1000.0)
    st.set("d", 3, Scope.DURABLE, ttl=5, now=1000.0)
    st.set("forever", 4, Scope.DURABLE, now=1000.0)

    assert st.prune(now=1002.0) == 0
    assert st.prune(now=1006.0) == 3
    assert st.get("forever", now=1006.0) == 4


def test_expired_value_is_invisible_on_read():
    st = SessionState()
    st.set("k", "v", Scope.TASK, ttl=5, now=1000.0)
    assert st.get("k", now=1004.0) == "v"
    assert st.get("k", now=1005.0) is None


def test_scope_capacity_evicts_oldest_first_but_keeps_durable():
    st = SessionState(max_items_per_scope=2)
    st.set("a", 1, Scope.TASK, now=1000.0)
    st.set("b", 2, Scope.TASK, now=1001.0)
    st.set("c", 3, Scope.TASK, now=1002.0)
    assert st.keys(Scope.TASK) == ["b", "c"]

    for i in range(5):
        st.set(f"d{i}", i, Scope.DURABLE, now=2000.0 + i)
    assert len(st.keys(Scope.DURABLE)) == 5


def test_delete_removes_across_all_layers():
    st = SessionState()
    st.set("k", 1, Scope.TURN)
    st.set("k", 2, Scope.TASK)

    assert st.delete("k") is True
    assert st.get("k") is None
    assert st.delete("k") is False


def test_has_content_ignores_turn_only():
    st = SessionState()
    st.set("x", 1, Scope.TURN)
    assert st.has_content() is False
    st.set("y", 2, Scope.TASK)
    assert st.has_content() is True


def test_sync_plan_opens_task_and_tracks_current_step():
    st = SessionState()
    sync_plan_to_task_state(
        st,
        [
            {"title": "读源码", "status": "completed"},
            {"title": "写笔记", "status": "in_progress"},
            {"title": "落 kernel", "status": "pending"},
        ],
    )
    assert st.get("__task_id__") == "读源码"
    assert st.get("current_step") == "写笔记"
    assert st.get("plan") == ["读源码", "写笔记", "落 kernel"]
    assert st.scope_of("current_step") == Scope.TASK


def test_sync_plan_keeps_task_across_updates():
    st = SessionState()
    sync_plan_to_task_state(st, [{"title": "T1", "status": "in_progress"}])
    tid = st.get("__task_id__")
    sync_plan_to_task_state(
        st, [{"title": "T1", "status": "completed"}, {"title": "T2", "status": "in_progress"}]
    )
    assert st.get("__task_id__") == tid
    assert st.get("current_step") == "T2"


def test_sync_plan_all_completed_clears_task_layer():
    st = SessionState()
    st.set("durable_keep", "x", Scope.DURABLE)
    sync_plan_to_task_state(
        st, [{"title": "A", "status": "completed"}, {"title": "B", "status": "completed"}]
    )
    assert st.stats()["task"] == 0
    assert st.get("current_step") is None
    assert st.get("durable_keep") == "x"


def test_sync_plan_is_noop_on_garbage():
    st = SessionState()
    sync_plan_to_task_state(st, [])
    sync_plan_to_task_state(st, ["not a dict"])
    sync_plan_to_task_state(None, [{"title": "x", "status": "in_progress"}])
    assert st.stats() == {"turn": 0, "task": 0, "durable": 0}


def main() -> int:
    tests = [(n, f) for n, f in sorted(globals().items()) if n.startswith("test_") and callable(f)]
    failed = 0
    for name, fn in tests:
        try:
            fn()
            print(f"  PASS  {name}")
        except AssertionError as exc:
            failed += 1
            print(f"  FAIL  {name}\n        {exc}")
        except Exception as exc:  # noqa: BLE001
            failed += 1
            print(f"  ERROR {name}\n        {type(exc).__name__}: {exc}")
    print(f"\n{len(tests) - failed}/{len(tests)} passed")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
